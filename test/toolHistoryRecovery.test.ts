import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeToolCallingModel } from 'langchain';
import { ChatOpenAI } from '@langchain/openai';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { runAgent } from '../src/functions/d2c/run/agent/agent';
import { storedHistoryToMessages } from '../src/functions/d2c/run/agent/history';
import { diagnoseRunFailure, RunExecutionError } from '../src/functions/d2c/run/errors';
import { replayHistory as replayFromHistory } from '../src/functions/d2c/run/history';
import { createRunLeases, type RunLease } from '../src/functions/d2c/run/leases';
import { createRunPersistence, replayHistory } from '../src/functions/d2c/run/persistence';
import { messageFixture } from './helpers/messages';

/** 所有服务仅使用离线事务替身；时钟由测试推进，不装配 Worker 或网络客户端。 */
async function fixture() {
  const f = await messageFixture();
  let time = 1700000000000;
  const hints: Array<{ sessionId: string; seq: number }> = [];
  const notify = (sessionId: string, seq: number) => hints.push({ sessionId, seq });
  const leases = createRunLeases(f.mysql, { leaseMs: 60000, now: async () => time, notify });
  const persistence = (lease: RunLease) =>
    createRunPersistence(f.mysql, leases, lease, {
      limits: f.runtime.d2c.limits,
      notify,
      redact: (text) => text,
    });
  const start = async (clientRequestId: string, content = '继续生成') => {
    const queued = await f.messages.enqueue('employee-a', f.id, { clientRequestId, content });
    const lease = await leases.claim(queued.runId, 'offline-worker');
    assert.ok(lease);
    return { lease, p: persistence(lease) };
  };
  const first = await start('first', '生成页面');
  return { ...f, ...first, leases, hints, persistence, start, advance: () => (time += 60001) };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** 用正式 record 形状预置已持久化调用；不执行 prepare_slices 或任何工具。 */
async function recordCall(p: Fixture['p'], callId = 'slices-a') {
  await p.record({
    kind: 'tool_call',
    sdkItem: {
      type: 'function_call',
      callId,
      id: `fc-${callId}`,
      name: 'prepare_slices',
      arguments: '{}',
    },
    name: 'prepare_slices',
    callId,
  });
}

/** 完整成功结果必须原样保留，不能被 unknown 补记覆盖。 */
async function recordSuccess(p: Fixture['p'], callId: string) {
  await p.record({
    kind: 'tool_result',
    callId,
    name: 'prepare_slices',
    sdkItem: {
      type: 'function_call_result',
      callId,
      status: 'completed',
      output: { type: 'text', text: JSON.stringify({ success: true, manifest: 'saved' }) },
    },
  });
}

/** 旧版本故障快照没有结果；直接设置终态，避免用新版 settle 提前修好被测数据。 */
function legacyFinish(f: Fixture, status: 'failed' | 'interrupted' | 'succeeded') {
  Object.assign(f.tables.D2cRun[0], {
    status,
    stage: status,
    leaseOwner: null,
    leaseExpiresAt: null,
  });
  /** interrupted 正式流程仍占用会话；此处仅模拟旧记录已结束占用后的后续轮次。 */
  f.tables.D2cSession[0].activeRunId = null;
}

/** 结果记录 completed 只表示可回放，不能把工具未知副作用描述成成功。 */
function recovered(f: Fixture, callId: string, status: 'failed' | 'interrupted') {
  const rows = f.tables.D2cTimeline.filter(
    (row) => row.kind === 'tool_result' && row.sdkItem?.callId === callId,
  );
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.runId, f.lease.runId);
  assert.equal(row.toolCallId, callId);
  assert.equal(row.completed, true);
  assert.deepEqual(row.displayPayload, { callId, name: 'prepare_slices', status, recovered: true });
  const converted = storedHistoryToMessages([
    { type: 'function_call', callId, name: 'prepare_slices', arguments: '{}' },
    row.sdkItem,
  ]);
  assert.ok(ToolMessage.isInstance(converted[1]));
  assert.equal(converted[1].status, 'error');
  assert.equal(row.sdkItem.type, 'function_call_result');
  assert.equal(row.sdkItem.status, 'completed');
  assert.equal(row.sdkItem.output.type, 'text');
  const output = JSON.parse(row.sdkItem.output.text);
  assert.deepEqual(Object.keys(output).sort(), ['message', 'outcome', 'success']);
  assert.equal(output.success, false);
  assert.equal(output.outcome, 'unknown');
  assert.equal(typeof output.message, 'string');
  assert.equal(
    output.message,
    '工具执行未正常完成，结果未知。可能已产生部分产物，请先检查已保存文件，再决定是否重试；本记录不表示工具成功，也没有重新执行工具。',
  );
  assert.doesNotMatch(output.message, /private-upstream|secret-token/);
  return row;
}

/** 检查错误分类，防止把任意准备失败误当成严格历史校验通过。 */
function historyInvalid(error: unknown) {
  assert.ok(error instanceof RunExecutionError);
  assert.equal(diagnoseRunFailure(error).failure.code, 'HISTORY_INVALID');
  return true;
}

test('failed settle 原子补齐缺失结果，保留原 call/files/成功结果且重复结算不重复补记', async () => {
  const f = await fixture();
  await f.p.load();
  await f.p.write('pages/App.tsx', 'export default () => null;');
  await recordCall(f.p, 'success');
  await recordSuccess(f.p, 'success');
  await recordCall(f.p);
  await recordCall(f.p, 'slices-b');
  const originals = structuredClone(f.tables.D2cTimeline);
  const files = structuredClone(f.tables.D2cFile);
  const failure = diagnoseRunFailure(new Error('private-upstream secret-token')).failure;
  assert.equal(await f.leases.settle(f.lease, 'failed', failure), true);
  const a = recovered(f, 'slices-a', 'failed');
  const b = recovered(f, 'slices-b', 'failed');
  assert.equal(a.sdkItem.output.text, b.sdkItem.output.text);
  for (const row of originals)
    assert.deepEqual(
      f.tables.D2cTimeline.find((entry) => entry.entryId === row.entryId),
      row,
    );
  assert.deepEqual(f.tables.D2cFile, files);
  assert.equal(f.tables.D2cRun[0].status, 'failed');
  assert.deepEqual(f.tables.D2cRun[0].error.failure, failure);
  assert.equal(f.tables.D2cSession[0].activeRunId, null);
  assert.doesNotThrow(() =>
    replayHistory(f.tables.D2cTimeline as Parameters<typeof replayHistory>[0]),
  );
  const snapshot = structuredClone(f.tables);
  const hints = f.hints.length;
  assert.equal(await f.leases.settle(f.lease, 'failed', failure), false);
  assert.deepEqual(f.tables, snapshot);
  assert.equal(f.hints.length, hints);
});

for (const failTable of ['D2cTimeline', 'D2cRun', 'D2cSession']) {
  test(`补记与 failed 诊断/终态同事务，${failTable} 失败全部回滚且不通知`, async () => {
    const f = await fixture();
    await recordCall(f.p);
    const before = structuredClone(f.tables);
    const hints = f.hints.length;
    const failure = diagnoseRunFailure(new Error('private-upstream')).failure;
    f.failNext(failTable);
    await assert.rejects(f.leases.settle(f.lease, 'failed', failure));
    assert.deepEqual(f.tables, before);
    assert.equal(f.hints.length, hints);
    assert.equal(await f.leases.settle(f.lease, 'failed', failure), true);
    const row = recovered(f, 'slices-a', 'failed');
    assert.ok(f.hints.some((hint) => hint.sessionId === f.id && hint.seq >= row.seq));
    const event = f.tables.D2cTimeline.find(
      (entry) => entry.kind === 'run_status' && entry.displayPayload?.status === 'failed',
    );
    assert.deepEqual(event?.displayPayload.failure, failure);
  });
}

for (const status of ['failed', 'interrupted'] as const) {
  test(`load 补旧 ${status} 缺口，回放放在同组调用后和新用户前，并发/重复 load 幂等`, async () => {
    const f = await fixture();
    await recordCall(f.p);
    await recordCall(f.p, 'slices-b');
    await recordSuccess(f.p, 'slices-b');
    legacyFinish(f, 'failed');
    const next = await f.start('next', '修改页面');
    f.tables.D2cRun[0].status = status;
    const before = structuredClone(f.tables.D2cTimeline);
    const [loaded, again] = await Promise.all([next.p.load(), f.persistence(next.lease).load()]);
    assert.deepEqual(loaded.history, again.history);
    const row = recovered(f, 'slices-a', status);
    const newUser = before.find(
      (entry) => entry.runId === next.lease.runId && entry.kind === 'message',
    )!;
    assert.ok(row.seq > newUser.seq, '时间线保持真实追加顺序');
    const items = loaded.history as Array<Record<string, unknown>>;
    assert.equal(items[0].content, '生成页面');
    assert.equal(items.at(-1)!.content, '修改页面');
    assert.deepEqual(
      items.slice(1, 3).map((item) => item.callId),
      ['slices-a', 'slices-b'],
    );
    assert.deepEqual(
      items
        .slice(3, 5)
        .map((item) => item.callId)
        .sort(),
      ['slices-a', 'slices-b'],
    );
    assert.ok(items.slice(3, 5).every((item) => item.type === 'function_call_result'));
    const saved = structuredClone(f.tables);
    const hints = f.hints.length;
    assert.deepEqual((await next.p.load()).history, loaded.history);
    assert.deepEqual(f.tables, saved);
    assert.equal(f.hints.length, hints);
    for (const original of before)
      assert.deepEqual(
        f.tables.D2cTimeline.find((entry) => entry.entryId === original.entryId),
        original,
      );
  });
}

test('load 补旧缺口写入失败回滚，租约 commit 后置复查失败也不能遗留补记/通知', async () => {
  for (const loseLease of [false, true]) {
    const f = await fixture();
    await recordCall(f.p);
    legacyFinish(f, 'failed');
    const next = await f.start('next');
    const before = structuredClone(f.tables);
    const hints = f.hints.length;
    let reachedWrite = false;
    if (loseLease) {
      const create = f.mysql.models.D2cTimeline.create;
      f.mysql.models.D2cTimeline.create = (async (...args: Parameters<typeof create>) => {
        const row = await create.apply(f.mysql.models.D2cTimeline, args);
        reachedWrite = true;
        f.advance();
        return row;
      }) as typeof create;
    } else f.failNext('D2cTimeline');
    if (loseLease) {
      await assert.rejects(next.p.load(), { reason: 'LEASE_LOST' });
      assert.equal(reachedWrite, true);
    } else {
      await assert.rejects(next.p.load(), /injected confidential DB detail/);
    }
    assert.deepEqual(f.tables, before);
    assert.equal(f.hints.length, hints);
  }
});

for (const corruption of [
  'orphan',
  'forged-recovery',
  'duplicate-result',
  'duplicate-call',
  'cross-run',
  'missing-run',
  'unknown-run',
  'active',
  'succeeded',
] as const) {
  test(`不可信历史 ${corruption} 保持 HISTORY_INVALID 且不补记`, async () => {
    const f = await fixture();
    if (corruption === 'orphan' || corruption === 'forged-recovery') {
      await recordSuccess(f.p, 'orphan');
      if (corruption === 'forged-recovery')
        Object.assign(f.tables.D2cTimeline.at(-1)!.displayPayload, {
          recovered: true,
          status: 'failed',
        });
    } else {
      await recordCall(f.p);
      if (corruption === 'duplicate-call') await recordCall(f.p);
      if (corruption === 'duplicate-result') {
        await recordSuccess(f.p, 'slices-a');
        await recordSuccess(f.p, 'slices-a');
      }
    }
    if (corruption === 'active') {
      const before = structuredClone(f.tables);
      await assert.rejects(f.p.load(), historyInvalid);
      assert.deepEqual(f.tables, before);
      return;
    }
    legacyFinish(f, corruption === 'succeeded' ? 'succeeded' : 'failed');
    const next = await f.start('next');
    const call = f.tables.D2cTimeline.find((row) => row.kind === 'tool_call');
    if (corruption === 'missing-run') call!.runId = null;
    if (corruption === 'unknown-run') call!.runId = 'unconfirmed-run';
    if (corruption === 'cross-run') await recordSuccess(next.p, 'slices-a');
    const before = structuredClone(f.tables);
    const hints = f.hints.length;
    await assert.rejects(next.p.load(), historyInvalid);
    assert.deepEqual(f.tables, before);
    assert.equal(f.hints.length, hints);
  });
}

test('过期回收原子补记 interrupted，旧 owner 不能写；新需求安全切换为独立轮次', async () => {
  const f = await fixture();
  await recordCall(f.p);
  f.advance();
  const before = structuredClone(f.tables);
  const hints = f.hints.length;
  assert.equal(await f.leases.settle(f.lease, 'failed'), false);
  await assert.rejects(recordSuccess(f.p, 'slices-a'), { reason: 'LEASE_LOST' });
  assert.deepEqual(f.tables, before);
  f.failNext('D2cTimeline');
  await assert.rejects(f.leases.recoverExpired());
  assert.deepEqual(f.tables, before);
  assert.equal(f.hints.length, hints);
  assert.equal(await f.leases.recoverExpired(), 1);
  recovered(f, 'slices-a', 'interrupted');
  assert.equal(f.tables.D2cRun[0].status, 'interrupted');
  assert.equal(f.tables.D2cSession[0].activeRunId, f.lease.runId);
  const saved = structuredClone(f.tables);
  assert.equal(await f.leases.recoverExpired(), 0);
  assert.equal(await f.leases.settle(f.lease, 'failed'), false);
  await assert.rejects(f.p.load(), { reason: 'LEASE_LOST' });
  await assert.rejects(recordCall(f.p, 'stale'), { reason: 'LEASE_LOST' });
  assert.deepEqual(f.tables, saved);
  const next = await f.start('new-demand');
  assert.notEqual(next.lease.runId, f.lease.runId);
  assert.equal(f.tables.D2cRun[0].status, 'cancelled');
  assert.equal(f.tables.D2cRun[1].resumeFromRunId, null);
  assert.equal(await f.leases.settle(f.lease, 'failed'), false);
  await assert.rejects(recordCall(f.p, 'stale-after-switch'), { reason: 'LEASE_LOST' });
});

test('取消后的轮次和 owner 被替换后，旧租约不能补记或写历史', async () => {
  for (const state of ['cancelled', 'replaced'] as const) {
    const f = await fixture();
    await recordCall(f.p);
    if (state === 'cancelled') {
      Object.assign(f.tables.D2cRun[0], {
        status: 'cancelled',
        cancelRequested: true,
        leaseOwner: null,
      });
      f.tables.D2cSession[0].activeRunId = null;
    } else f.tables.D2cRun[0].leaseOwner = 'new-owner';
    const before = structuredClone(f.tables);
    assert.equal(await f.leases.settle(f.lease, 'failed'), false);
    await assert.rejects(recordSuccess(f.p, 'slices-a'), { reason: 'LEASE_LOST' });
    await assert.rejects(f.p.load(), { reason: 'LEASE_LOST' });
    assert.deepEqual(f.tables, before);
  }
});

test('Deep Agents 离线消费补记历史，模型请求保留 unknown 结果且不重跑工具', async () => {
  const f = await fixture();
  await recordCall(f.p);
  legacyFinish(f, 'failed');
  const next = await f.start('next', '解释上次结果');
  const loaded = await next.p.load();
  let requests = 0;
  const testModel = new FakeToolCallingModel();
  testModel.bindTools = () => testModel;
  testModel._generate = async (messages) => {
    requests++;
    const stable = (items: typeof messages) =>
      items
        .filter((message) => message.type !== 'system')
        .map((message) => ({
          type: message.type,
          content: message.content,
          ...(AIMessage.isInstance(message) ? { calls: message.tool_calls } : {}),
          ...(ToolMessage.isInstance(message)
            ? { callId: message.tool_call_id, status: message.status }
            : {}),
        }));
    assert.deepEqual(stable(messages), stable(storedHistoryToMessages(loaded.history)));
    assert.match(JSON.stringify(messages), /unknown/);
    const message = new AIMessage('上轮工具结果未知');
    return { generations: [{ text: message.text, message }] };
  };
  const forbidden = async (): Promise<never> => assert.fail('恢复历史不能重新执行工具');
  const result = await runAgent({
    model: testModel,
    messages: storedHistoryToMessages(loaded.history),
    contextBudgetTokens: 16000,
    instructions: '解释历史',
    maxTurns: 1,
    signal: new AbortController().signal,
    assertLease: async () => {},
    tools: {
      list: forbidden,
      read: forbidden,
      write: forbidden,
      remove: forbidden,
      figma: forbidden,
      rules: forbidden,
      slices: forbidden,
    },
  });
  assert.equal(requests, 1);
  assert.equal(result.output, '上轮工具结果未知');
});

test('history helper 与 persistence 重导出一致，回放深拷贝不污染持久结果', async () => {
  assert.equal(replayHistory, replayFromHistory);
  const f = await fixture();
  await recordCall(f.p);
  await f.leases.settle(f.lease, 'interrupted');
  recovered(f, 'slices-a', 'interrupted');
  assert.equal(f.tables.D2cSession[0].activeRunId, f.lease.runId);
  const before = structuredClone(f.tables);
  const history = replayFromHistory(f.tables.D2cTimeline as Parameters<typeof replayHistory>[0]);
  const result = history.find((item) => 'type' in item && item.type === 'function_call_result')!;
  (result as Record<string, unknown>).output = { type: 'text', text: 'mutated' };
  assert.deepEqual(f.tables, before);
});

test('补记成功后最终状态事件失败仍回滚全部结果，重试才通知', async () => {
  const f = await fixture();
  await recordCall(f.p);
  const before = structuredClone(f.tables);
  const hints = f.hints.length;
  const create = f.mysql.models.D2cTimeline.create;
  let recoveryWrites = 0;
  f.mysql.models.D2cTimeline.create = (async (...args: Parameters<typeof create>) => {
    const values = args[0] as Record<string, unknown>;
    if (values.kind === 'tool_result') recoveryWrites++;
    if (values.kind === 'run_status') throw new Error('final event rejected');
    return create.apply(f.mysql.models.D2cTimeline, args);
  }) as typeof create;
  await assert.rejects(f.leases.settle(f.lease, 'failed'), /final event rejected/);
  assert.equal(recoveryWrites, 1);
  assert.deepEqual(f.tables, before);
  assert.equal(f.hints.length, hints);
  f.mysql.models.D2cTimeline.create = create;
  assert.equal(await f.leases.settle(f.lease, 'failed'), true);
  recovered(f, 'slices-a', 'failed');
  assert.ok(f.hints.length > hints);
});

test('与 call 配对但跨新 user 的伪造 recovered 结果仍拒绝，不靠展示标记建立信任', async () => {
  const f = await fixture();
  await recordCall(f.p);
  legacyFinish(f, 'failed');
  const next = await f.start('next');
  await recordSuccess(next.p, 'slices-a');
  const forged = f.tables.D2cTimeline.at(-1)!;
  forged.runId = f.lease.runId;
  Object.assign(forged.displayPayload, { recovered: true, status: 'failed' });
  const before = structuredClone(f.tables);
  await assert.rejects(next.p.load(), historyInvalid);
  assert.deepEqual(f.tables, before);
});

test('真实 Chat Completions 序列化恢复历史为 assistant tool_calls、配对 tool 后才到新 user', async () => {
  const f = await fixture();
  await recordCall(f.p);
  await recordCall(f.p, 'slices-b');
  legacyFinish(f, 'failed');
  const next = await f.start('next', '解释上次结果');
  const loaded = await next.p.load();
  const a = recovered(f, 'slices-a', 'failed');
  const b = recovered(f, 'slices-b', 'failed');
  let requests = 0;
  const model = new ChatOpenAI({
    model: 'offline',
    configuration: {
      apiKey: 'offline',
      baseURL: 'http://unused.invalid/v1',
      maxRetries: 0,
      fetch: async (url, init) => {
        requests++;
        assert.equal(String(url), 'http://unused.invalid/v1/chat/completions');
        assert.equal(init?.method, 'POST');
        assert.equal(typeof init?.body, 'string');
        const body = JSON.parse(init!.body as string) as {
          messages: Array<{
            role: string;
            content?: unknown;
            tool_calls?: Array<{
              id: string;
              type: string;
              function: { name: string; arguments: string };
            }>;
            tool_call_id?: string;
          }>;
        };
        assert.deepEqual(
          body.messages.map((message) => message.role),
          ['user', 'assistant', 'tool', 'tool', 'user'],
        );
        assert.equal(body.messages[0].content, '生成页面');
        assert.deepEqual(
          body.messages[1].tool_calls,
          ['slices-a', 'slices-b'].map((id) => ({
            id,
            type: 'function',
            function: { name: 'prepare_slices', arguments: '{}' },
          })),
        );
        for (const [index, row] of [a, b].entries()) {
          const tool = body.messages[index + 2];
          assert.equal(tool.tool_call_id, row.sdkItem.callId);
          assert.equal(tool.content, row.sdkItem.output.text);
          assert.equal(JSON.parse(tool.content as string).outcome, 'unknown');
        }
        assert.equal(body.messages[4].content, '解释上次结果');
        return Response.json({
          id: 'offline-chat-completion',
          object: 'chat.completion',
          created: 1700000000,
          model: 'offline',
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: { role: 'assistant', content: '结果未知' },
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      },
    },
  });
  const response = await model.invoke(storedHistoryToMessages(loaded.history));
  assert.equal(requests, 1);
  assert.equal(response.text, '结果未知');
});
