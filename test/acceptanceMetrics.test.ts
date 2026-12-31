import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  buildAcceptanceMetrics,
  createAcceptanceMetrics,
} from '../src/functions/d2c/run/agent/acceptanceMetrics';
import type { ModelActivity } from '../src/functions/d2c/run/agent/modelActivity';

const usage = { input_tokens: 11, output_tokens: 3, total_tokens: 14 };

/** 一次真实尝试独占 operationId，重试另计。 */
function request(fields: Partial<ModelActivity> = {}): ModelActivity {
  return {
    operationId: randomUUID(),
    scope: 'generation',
    agentId: null,
    status: 'started',
    ...fields,
  };
}

/** 只模拟时间线公开投影，测试不装配执行器或调用外部服务。 */
function row(
  seq: number,
  kind: string | undefined,
  displayPayload: Record<string, unknown>,
  ms: number | null,
) {
  return { seq, kind, displayPayload, createdAt: ms === null ? null : new Date(ms) };
}

test('生成、并行验收、修复按回执切换，模型与工具重叠时只计一次，等待空档不计', () => {
  const metrics = createAcceptanceMetrics();
  const first = request();
  metrics.recordModel(first, undefined, 0);
  metrics.recordModel(
    { ...first, status: 'completed', durationMs: 10, tokenUsage: usage },
    undefined,
    10,
  );
  const check = { name: 'check_rules', callId: 'check' };
  const inspect = { name: 'inspect_preview', callId: 'inspect' };
  metrics.recordTool({ ...check, status: 'started' }, 20);
  metrics.recordTool({ ...inspect, status: 'started' }, 30);
  metrics.recordTool({ ...check, status: 'completed' }, 50);
  metrics.recordTool({ ...inspect, status: 'completed' }, 70);
  const review = request();
  metrics.recordModel(review, undefined, 100);
  const edit = { name: 'edit_file', callId: 'fix' };
  metrics.recordTool({ ...edit, status: 'started' }, 110);
  metrics.recordTool({ ...edit, status: 'completed' }, 120);
  metrics.recordModel(
    { ...review, status: 'completed', durationMs: 25, tokenUsage: usage },
    undefined,
    125,
  );
  const repair = request();
  metrics.recordModel(repair, undefined, 130);
  metrics.recordModel(
    { ...repair, status: 'completed', durationMs: 10, tokenUsage: usage },
    undefined,
    140,
  );
  const { generation, acceptance } = metrics.snapshot();
  assert.equal(generation.modelCalls, 2);
  assert.equal(generation.durationMs, 30);
  assert.equal(generation.totalTokens, 28);
  assert.equal(acceptance.toolCalls, 2);
  assert.equal(acceptance.toolDurationMs, 50);
  assert.equal(acceptance.modelDurationMs, 25);
  assert.equal(acceptance.durationMs, 75);
  assert.equal(acceptance.modelCalls, 1);
  assert.equal(acceptance.inputTokens, 11);
  assert.equal(acceptance.outputTokens, 3);
  assert.equal(acceptance.totalTokens, 14);
  assert.equal(acceptance.usageComplete, true);
});

test('显式验收按发起时归属，失败、重试和在途分别计数，重复回执不重复累计', () => {
  const metrics = createAcceptanceMetrics();
  const failed = request();
  metrics.recordModel(failed, 'acceptance', 1);
  metrics.recordModel(
    { ...failed, status: 'failed', interrupted: true, durationMs: 9 },
    undefined,
    10,
  );
  const retry = request({ retryIndex: 1 });
  const result = { ...retry, status: 'completed', durationMs: 12, tokenUsage: usage } as const;
  metrics.recordModel(retry, 'acceptance', 20);
  metrics.recordModel(result, undefined, 32);
  metrics.recordModel(result, undefined, 50);
  metrics.recordModel(retry, 'generation', 51);
  metrics.recordModel(request(), 'acceptance', 55);
  const { acceptance } = metrics.snapshot();
  assert.equal(acceptance.modelCalls, 3);
  assert.equal(acceptance.reportedRequests, 1);
  assert.equal(acceptance.totalTokens, 14);
  assert.equal(acceptance.usageComplete, false);
  assert.equal(acceptance.durationMs, 21);
  assert.equal(acceptance.timingComplete, false);
});

test('同角色子图隔离，主子同 callId 分开配对，旧子图和摘要不按时间猜测', () => {
  const agentId = randomUUID();
  const child = { stage: 'subagent', role: 'ui', agentId, tool: 'check_rules', callId: 'shared' };
  const review = request({ scope: 'ui', agentId });
  const parallel = request({ scope: 'ui', agentId: randomUUID() });
  const main = request({ agentId: undefined });
  const legacy = request({ scope: 'ui', agentId: undefined });
  const summary = request({ scope: 'summary', agentId: undefined });
  const rows = [
    row(1, 'tool_call', { name: 'build_preview', callId: 'shared' }, 5),
    row(2, 'stage', { ...child, status: 'tool_started' }, 10),
    row(3, undefined, { ...child, status: 'tool_completed' }, 30),
    row(4, 'tool_result', { callId: 'shared', status: 'completed' }, 40),
    ...[main, review, parallel, legacy, summary].flatMap((event, index) => [
      row(5 + index, undefined, event, 45),
      row(
        10 + index,
        'model_status',
        { ...event, status: 'completed', durationMs: 5, tokenUsage: usage },
        50,
      ),
    ]),
  ];
  const { acceptance, unattributed } = buildAcceptanceMetrics(rows.reverse());
  assert.equal(acceptance.modelCalls, 2);
  assert.equal(acceptance.toolDurationMs, 35);
  assert.equal(acceptance.modelDurationMs, 5);
  assert.equal(acceptance.durationMs, 40);
  assert.equal(acceptance.totalTokens, 28);
  assert.equal(unattributed.modelCalls, 3);
  assert.equal(unattributed.totalTokens, 42);
});

test('旧记录、缺端点、非法计数及截断窗口保持未统计，明确零用量正常展示', () => {
  const empty = buildAcceptanceMetrics([]).acceptance;
  assert.equal(empty.modelCalls, null);
  assert.equal(empty.totalTokens, null);
  assert.equal(empty.durationMs, null);
  const next = request();
  const partial = buildAcceptanceMetrics(
    [
      row(1, 'tool_call', { name: 'check_rules', callId: 'a' }, null),
      row(2, 'tool_result', { status: 'completed', callId: 'a' }, 100),
      row(3, 'model_status', next, 101),
      row(
        4,
        'model_status',
        { ...next, status: 'completed', tokenUsage: { ...usage, input_tokens: -1 } },
        105,
      ),
    ],
    { complete: false },
  );
  assert.equal(partial.acceptance.modelCalls, 1);
  assert.equal(partial.acceptance.durationMs, null);
  assert.equal(partial.acceptance.usageComplete, false);
  assert.equal(partial.acceptance.totalTokens, null);
  assert.equal(partial.generation.modelCalls, null);
  const zero = buildAcceptanceMetrics([
    row(1, 'model_status', next, 0),
    row(
      2,
      'model_status',
      {
        ...next,
        status: 'completed',
        durationMs: 0,
        tokenUsage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
      },
      0,
    ),
  ]);
  assert.equal(zero.generation.durationMs, 0);
  assert.equal(zero.generation.totalTokens, 0);
  assert.equal(zero.generation.usageComplete, true);
});

test('混合批次、孤立回执、补写及错误反馈均不能把后续模型归为验收', () => {
  const check = { name: 'check_rules', callId: 'r' };
  for (const prior of [
    [
      row(1, 'tool_call', check, 0),
      row(2, 'tool_call', { name: 'write_file', callId: 'w' }, 1),
      row(3, 'tool_result', { callId: 'w', status: 'completed' }, 10),
      row(4, 'tool_result', { ...check, status: 'completed' }, 20),
    ],
    [row(1, 'tool_result', { ...check, status: 'completed' }, 10)],
    [
      row(1, 'tool_call', check, 0),
      row(2, 'tool_result', { ...check, status: 'completed', recovered: true }, 10),
    ],
    [
      row(1, 'tool_call', check, 0),
      row(
        2,
        'tool_result',
        { ...check, status: 'completed', feedback: { code: 'INVALID_ARGUMENT' } },
        10,
      ),
    ],
  ]) {
    const result = buildAcceptanceMetrics([...prior, row(5, 'model_status', request(), 30)]);
    assert.equal(result.acceptance.modelCalls, null);
    assert.equal(result.unattributed.modelCalls, 1);
  }
});

test('历史仅使用白名单元数据，缺失开头的模型回执不能归为验收', () => {
  const event = request({ status: 'completed', tokenUsage: usage, durationMs: 12 });
  const data = buildAcceptanceMetrics([
    row(1, 'tool_call', { name: 'inspect_preview', callId: 'secret', detail: 'secret' }, 0),
    row(
      2,
      'tool_result',
      { callId: 'secret', status: 'completed', timing: { captureMs: 5, browserMs: 4 } },
      10,
    ),
    row(3, 'model_status', { ...event, text: 'secret' }, 35),
  ]);
  assert.equal(data.acceptance.durationMs, 10);
  assert.equal(data.unattributed.totalTokens, 14);
  assert.equal(data.acceptance.totalTokens, null);
  assert.doesNotMatch(JSON.stringify(data), /secret|operationId|agentId/);
});

test('同一子图恢复或收到新指令后，必须重新取得阶段证据', () => {
  const agentId = randomUUID();
  const child = { stage: 'subagent', agentId, role: 'ui' };
  const check = { ...child, tool: 'check_rules', callId: 'block' };
  for (const event of [{ status: 'started' }, { status: 'message', message: { role: 'user' } }]) {
    const result = buildAcceptanceMetrics([
      row(1, 'stage', { ...check, status: 'tool_started' }, 1),
      row(2, 'stage', { ...check, status: 'tool_completed' }, 5),
      row(3, 'stage', { ...child, ...event }, 10),
      row(4, 'model_status', request({ scope: 'ui', agentId }), 11),
    ]);
    assert.equal(result.acceptance.durationMs, 4);
    assert.equal(result.acceptance.modelCalls, null);
    assert.equal(result.unattributed.modelCalls, 1);
  }
});
