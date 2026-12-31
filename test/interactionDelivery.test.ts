import './helpers/projectFixture';
import { enableCheckpointStorage } from './helpers/checkpointStorage';
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { AIMessage, AIMessageChunk } from '@langchain/core/messages';
import { FakeStreamingChatModel } from '@langchain/core/utils/testing';
import { FakeToolCallingModel } from 'langchain';
import { messageFixture } from './helpers/messages';
import { createRunLeases } from '../src/functions/d2c/run/leases';
import { createRunPersistence } from '../src/functions/d2c/run/persistence';
import { createRunCheckpointSaver } from '../src/functions/d2c/run/agent/checkpoint';
import { runDeepGeneration } from '../src/functions/d2c/run/agent/run';
import { readTemplateResources } from '../src/functions/d2c/workspace/resources';

const claim = '✅ 全部交互测试均已通过。';
const request = '点击名字切换选中状态';
const actions = [
  { type: 'expect', selector: '#name', state: 'text', text: 'initial' },
  { type: 'click', selector: '#next' },
  { type: 'expect', selector: '#name', state: 'text', text: 'selected' },
];

/** 走正式图、租约、检查点、消息保存与公开时间线，模型和浏览器回执离线提供。 */
async function deliver(
  testModel: FakeStreamingChatModel | FakeToolCallingModel,
  passed: boolean,
  content = request,
) {
  const f = await messageFixture();
  enableCheckpointStorage(f.mysql);
  const bundle = await readTemplateResources(path.resolve('pixelprint'));
  f.tables.D2cWorkspaceRevision[0].bundleHash = bundle.hash;
  const queued = await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: 'interaction-delivery',
    content,
  });
  const leases = createRunLeases(f.mysql, { leaseMs: 60000, now: async () => Date.now() });
  const lease = (await leases.claim(queued.runId, 'interaction-worker'))!;
  const signal = new AbortController().signal;
  const redact = (value: string) => value;
  const persistence = createRunPersistence(f.mysql, leases, lease, {
    limits: f.runtime.d2c.limits,
    notify: () => {},
    redact,
  });
  const { history, message } = await persistence.load();
  const checkpoint = createRunCheckpointSaver(f.mysql, leases, lease, signal);
  const result = await runDeepGeneration({
    testModel,
    model: { baseURL: 'http://unused', name: 'fake', apiKey: 'fake', contextBudgetTokens: 256000 },
    history,
    message,
    instructions: '如实说明验证结果',
    reasoningContext: { hasSourceFiles: true, hasDesign: false },
    checkpoint,
    resources: { bundle, bundleHash: bundle.hash, target: 'h5' },
    assertLease: async () => {},
    inspectDelivery: async () => ({ signature: 'saved', problems: [] }),
    record: persistence.record,
    onText: persistence.recordText,
    maxTurns: 6,
    signal,
    redact,
    tools: {
      list: async () => ['page.tsx'],
      read: async () => '{}',
      write: async () => '已保存',
      remove: async () => '',
      figma: async () => '',
      rules: async () => '',
      slices: async () => '',
      preview: {
        needsInspection: async () => false,
        build: async () => '{}',
        inspect: async (_entry, options) =>
          JSON.stringify({
            ok: true,
            fileRevision: 1,
            entryPath: 'page.tsx',
            errors: [],
            missingAssets: [],
            interaction: {
              passed,
              steps: options?.actions?.map((action) => ({
                type: action.type,
                passed,
                observed:
                  action.type === 'expect' && action.state === 'text' ? action.text : undefined,
                reason: passed ? undefined : 'assertion_failed',
              })),
            },
          }),
      },
    },
  });
  const events = (await f.sessions.timeline('employee-a', f.id, 0, 100)).entries;
  const rows = f.tables.D2cTimeline;
  const graph = (await checkpoint.getTuple(checkpoint.config()))!.checkpoint.channel_values;
  return { result, events, rows, graph };
}

test('未验收时，流式正文、思考、提前收尾与补验均不能泄漏通过结论', async () => {
  const model = new FakeStreamingChatModel({
    chunks: [
      new AIMessageChunk({
        content: '✅ 全部交互',
        additional_kwargs: { reasoning_content: claim },
      }),
      new AIMessageChunk({ content: '测试均已通过。' }),
    ],
  });
  const { result, events, rows, graph } = await deliver(model, false);
  assert.match(result.output, /尚未通过验证.*手动确认/);
  assert.doesNotMatch(JSON.stringify(events), /全部交互/);
  const answers = rows.filter((row) => row.sdkItem?.role === 'assistant');
  assert.deepEqual(
    answers.map((row) => row.displayPayload.text),
    [result.output],
  );
  assert.doesNotMatch(JSON.stringify(answers.map((row) => row.sdkItem.content)), /全部交互/);
  assert.ok(Array.isArray(graph.messages));
  assert.doesNotMatch(JSON.stringify(graph.messages.map((m: AIMessage) => m.content)), /全部交互/);
});

for (const passed of [false, true]) {
  test(`带工具的提前结论不进入消息，保留真实回执和平台${passed ? '成功' : '失败'}提示`, async () => {
    const model = new FakeToolCallingModel();
    let calls = 0;
    model.bindTools = () => model;
    model._generate = async () => {
      calls++;
      const message = new AIMessage({
        content: claim,
        additional_kwargs: { reasoning_content: 'private reasoning' },
        tool_calls:
          calls === 1 ? [{ id: 'verify', name: 'inspect_preview', args: { actions } }] : [],
      });
      return { generations: [{ message, text: message.text }] };
    };
    const { result, events, rows, graph } = await deliver(model, passed);
    assert.match(
      result.output,
      passed ? /已在预览中验证/ : /尚未通过验证.*实际显示的状态与预期不符/,
    );
    assert.equal(calls, passed ? 1 : 3);
    assert.doesNotMatch(JSON.stringify(events), /全部交互/);
    assert.doesNotMatch(JSON.stringify(rows.map((row) => row.sdkItem)), /全部交互/);
    assert.doesNotMatch(JSON.stringify(graph.messages), /全部交互/);
    assert.equal(
      rows.find((row) => row.kind === 'tool_call')?.sdkItem.reasoningContent,
      'private reasoning',
    );
    assert.equal(rows.filter((row) => row.kind === 'tool_result').length, 1);
    assert.equal(events.filter((e) => e.kind === 'message').at(-1)?.data.text, result.output);
  });
}

test('保存后验收失败，工具配对、保存事实和失败原因同时保留', async () => {
  const model = new FakeToolCallingModel();
  model.bindTools = () => model;
  let calls = 0;
  model._generate = async () => {
    const message = new AIMessage({
      content: claim,
      tool_calls:
        calls++ === 0
          ? [
              {
                id: 'save',
                name: 'write_file',
                args: { path: 'page.tsx', content: 'export default 1;' },
              },
              { id: 'check', name: 'inspect_preview', args: { actions } },
            ]
          : [],
    });
    return { generations: [{ message, text: message.text }] };
  };
  const { result, events, rows } = await deliver(model, false);
  assert.match(result.output, /修改已保存.*尚未通过验证.*实际显示的状态与预期不符/);
  assert.doesNotMatch(JSON.stringify(events), /全部交互/);
  const ids = (kind: string) =>
    rows.filter((row) => row.kind === kind).map((row) => row.toolCallId);
  assert.equal(ids('tool_call').length, 2);
  assert.deepEqual(ids('tool_result'), ids('tool_call'));
});

test('普通对话仍实时展示正文和思考', async () => {
  const model = new FakeStreamingChatModel({
    chunks: [
      new AIMessageChunk({ content: '你好', additional_kwargs: { reasoning_content: '准备回复' } }),
    ],
  });
  const { result, events } = await deliver(model, false, '你好');
  assert.equal(result.output, '你好');
  assert.ok(events.some((e) => e.kind === 'text_delta' && e.data.text === '你好'));
  assert.ok(events.some((e) => e.kind === 'reasoning_delta' && e.data.text === '准备回复'));
});
