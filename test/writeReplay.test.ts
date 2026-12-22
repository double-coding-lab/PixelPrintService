import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { FakeToolCallingModel } from 'langchain';
import { runAgent } from '../src/functions/d2c/run/agent/agent';
import { createDeepToolFeedback } from '../src/functions/d2c/run/agent/feedback';
import { guardWriteReplay } from '../src/functions/d2c/run/agent/writeReplay';
import { readToolFeedback, ToolIssue } from '../src/functions/d2c/run/toolFeedback';

const path = 'pages/home/styles.ts';
const placeholder =
  '[仅模型视图省略已保存正文，真实文件及原始参数未改写，未写入此占位说明。正文 15440 字节，SHA-256 abc；需要时read_file读取 pages/home/styles.ts，不必重写。]';

test('旧视图、结构化摘要与历史归档不能作为写入正文，允许用真实源码修复旧占位文件', () => {
  const savedBody = { type: 'saved_body_reference', bytes: 15000, sha256: 'abc' };
  const archive = { type: 'historical_source_reference', archivePath: '/history/source_test.json' };
  for (const content of [
    placeholder,
    '[仅模型视图省略已保存的原片段，真实文件及原始参数未改写；需要时read_file读取。]',
    savedBody,
    JSON.stringify(savedBody),
    JSON.stringify(archive),
  ]) {
    assert.throws(() => guardWriteReplay('write_file', { path, content }), ToolIssue);
    assert.throws(
      () => guardWriteReplay('edit_file', { path, oldText: 'x', newText: content }),
      ToolIssue,
    );
  }
  assert.throws(() => guardWriteReplay('write_file', { path, savedBody }), ToolIssue);
  assert.throws(
    () =>
      guardWriteReplay('edit_file', {
        path,
        edits: [
          { oldText: 'x', newText: 'y' },
          { oldText: 'a', newText: '\n' + placeholder },
        ],
      }),
    ToolIssue,
  );
  guardWriteReplay('edit_file', { path, oldText: placeholder, newText: 'export default {}' });
  for (const content of [
    '// 仅模型视图示例',
    'export const type = "historical_source_reference";',
    { hits: [], nativeReview: [] },
  ])
    guardWriteReplay('write_file', { path, content });
});

test('同文件写入和编辑共享纠错限额，摘要与大小变化不重置预算', async () => {
  const feedback = createDeepToolFeedback({
    signal: new AbortController().signal,
    assertLease: async () => {},
  });
  for (const [i, name] of (['write_file', 'edit_file', 'write_file'] as const).entries()) {
    const value = placeholder.replace('15440', String(100 + i));
    const result = await feedback.run(name, async () =>
      guardWriteReplay(name, { path, content: value, newText: value }),
    );
    assert.equal(
      readToolFeedback(result)?.code,
      i === 2 ? 'ADJUSTMENT_EXHAUSTED' : 'MODEL_VIEW_REPLAY',
    );
  }
  assert.throws(feedback.assertUnblocked);
});

test('真实工具循环拒绝回写省略说明，读回原版后仍可保存有效修复', async () => {
  const writes: string[] = [];
  const replies: ToolMessage[] = [];
  const model = new FakeToolCallingModel();
  model.bindTools = () => model;
  const original = 'export default { color: "blue" };' + '// 原始样式\n'.repeat(2000);
  const fixed = 'export default { color: "red" };';
  const calls = [
    { id: 'original', name: 'write_file', args: { path, content: original } },
    { id: 'replay', name: 'write_file', args: { path, content: placeholder } },
    { id: 'read', name: 'read_file', args: { path, resource: false } },
    { id: 'fixed', name: 'write_file', args: { path, content: fixed } },
  ];
  let copied = false;
  model._generate = async (messages: BaseMessage[]) => {
    const prior = messages
      .filter(AIMessage.isInstance)
      .flatMap((message) => message.tool_calls ?? [])
      .find((call) => call.id === 'original');
    if (prior && !copied) {
      copied = true;
      assert.equal(prior.args.savedBody.type, 'saved_body_reference');
      const message = new AIMessage({ content: '', tool_calls: [{ ...prior, id: 'copied' }] });
      return { generations: [{ text: '', message }] };
    }
    const call = calls.shift();
    const message = call
      ? new AIMessage({ content: '', tool_calls: [call] })
      : new AIMessage('已修复');
    return { generations: [{ text: message.text, message }] };
  };
  await runAgent({
    model,
    messages: [new HumanMessage('修复样式')],
    instructions: '核对文件再写入',
    maxTurns: 7,
    contextBudgetTokens: 100000,
    signal: new AbortController().signal,
    assertLease: async () => {},
    onMessage: async (message: BaseMessage) => {
      if (ToolMessage.isInstance(message)) replies.push(message);
    },
    tools: {
      list: async () => [],
      write: async (_file, content) => {
        writes.push(content);
        return '已保存';
      },
      read: async () =>
        JSON.stringify({
          path,
          content: writes.at(-1),
          offset: 0,
          totalCharacters: original.length,
          nextOffset: null,
        }),
      remove: async () => '',
      figma: async () => '',
      rules: async () => '',
      slices: async () => '',
    },
  });
  assert.equal(
    readToolFeedback(replies.find((r) => r.tool_call_id === 'copied')?.content)?.code,
    'MODEL_VIEW_REPLAY',
  );
  assert.deepEqual(writes, [original, fixed]);
  assert.equal(
    readToolFeedback(replies.find((r) => r.tool_call_id === 'replay')?.content)?.code,
    'MODEL_VIEW_REPLAY',
  );
  assert.equal(JSON.parse(replies.find((r) => r.tool_call_id === 'read')!.text).content, original);
});
