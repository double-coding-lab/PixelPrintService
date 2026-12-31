import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { FakeToolCallingModel } from 'langchain';
import { runAgent } from '../src/functions/d2c/run/agent/agent';
import { analyzeAcceptanceScope } from '../src/functions/d2c/run/agent/acceptanceScope';
import {
  localInteractionChange,
  interactionIntent,
} from '../src/functions/d2c/run/agent/followupScope';

const entry = 'pages/demo/index.tsx';
const request = '请实现点击帮助按钮打开弹窗';
const actions = [
  { type: 'expect', selector: '#dialog', state: 'hidden' },
  { type: 'click', selector: '#help' },
  { type: 'expect', selector: '#dialog', state: 'visible' },
];
type Turn = 'answer' | 'save' | 'preview' | 'failed-write' | 'read';

/** 真实 Agent 图配合脚本化模型与预览回执，记录真正执行的写入及被检查的版本。 */
async function replay(text: string, turns: Turn[], stale = false) {
  const model = new FakeToolCallingModel();
  const baseline = 'export default () => <><button>帮助</button><dialog>说明</dialog></>';
  let content = baseline;
  let revision = 0;
  let calls = 0;
  const previews: number[] = [];
  model.bindTools = () => model;
  model._generate = async () => {
    const turn = turns[calls++];
    assert.ok(turn, '不应多次调用模型：' + calls);
    const message =
      turn === 'answer'
        ? new AIMessage('已全部完成并测试通过')
        : new AIMessage({
            content: '',
            tool_calls: [
              {
                id: 'call-' + calls,
                name:
                  turn === 'preview'
                    ? 'inspect_preview'
                    : turn === 'read'
                      ? 'read_file'
                      : 'write_file',
                args:
                  turn === 'preview'
                    ? { entryPath: entry, actions }
                    : turn === 'read'
                      ? { path: entry }
                      : {
                          path: entry,
                          content:
                            turn === 'failed-write'
                              ? 'rejected'
                              : baseline.replace(
                                  '<button>',
                                  '<button onClick={() => document.querySelector("dialog")?.showModal()}>',
                                ),
                        },
              },
            ],
          });
    return { generations: [{ message, text: message.text }] };
  };
  const unused = async () => assert.fail('意外调用外部工具');
  const result = await runAgent({
    model,
    messages: [new HumanMessage({ id: 'request', content: text })],
    reasoningAdmissionId: 'request',
    reasoningUserText: text,
    reasoningContext: { hasSourceFiles: true, hasDesign: false },
    instructions: '依据实际保存和操作证据交付。',
    maxTurns: 16,
    contextBudgetTokens: 100000,
    signal: new AbortController().signal,
    assertLease: async () => {},
    tools: {
      list: async () => [entry],
      read: async () => JSON.stringify({ content, offset: 0, totalCharacters: content.length }),
      write: async (_path, source) => {
        if (source === 'rejected')
          return JSON.stringify({ ok: false, type: 'tool_feedback', code: 'INVALID_ARGUMENT' });
        content = source;
        revision++;
        return '已保存';
      },
      remove: unused,
      figma: unused,
      rules: unused,
      slices: unused,
      acceptanceSnapshot: async () =>
        revision
          ? {
              key: String(revision),
              sourceKey: content,
              target: 'h5',
              design: false,
              scope: analyzeAcceptanceScope({
                baseline: [{ path: entry, content: baseline }],
                files: [{ path: entry, content }],
              }),
            }
          : undefined,
      preview: {
        build: unused,
        needsInspection: async () => false,
        latestPassingCapture: () =>
          previews.length
            ? { entry, page: true, interaction: true, revision: stale ? 0 : previews.at(-1)! }
            : undefined,
        inspect: async (_, options) => {
          previews.push(revision);
          return JSON.stringify({
            ok: true,
            fileRevision: revision,
            entryPath: entry,
            interaction: {
              passed: true,
              steps: options?.actions?.map((a, i) => ({
                type: a.type,
                passed: true,
                observed: i === 2,
              })),
            },
          });
        },
      },
    },
  });
  assert.equal(calls, turns.length, result.output);
  assert.doesNotMatch(result.output, /已全部完成并测试通过/);
  return { result, previews, revision };
}

test('展示属性和咨询不触发交互补验，混合请求保留操作要求', () => {
  for (const text of [
    '把弹窗标题改为活动说明',
    '将弹窗文案换成「点击继续」',
    '调整弹窗底色和字号',
    '为什么点击弹窗没反应？',
  ])
    assert.equal(localInteractionChange(text, true), false, text);
  assert.equal(localInteractionChange('修改弹窗标题，并且点击按钮关闭弹窗', true), true);
  assert.equal(interactionIntent('修改后验证点击打开弹窗'), 'change');
  assert.equal(interactionIntent('只验证点击帮助按钮打开弹窗，不要修改代码'), 'verify');
});

for (const first of ['answer', 'preview', 'failed-write'] as const) {
  test(`开发要求在 ${first} 后仍可保存并验证新修订`, async () => {
    const f = await replay(request, [
      first,
      ...(first === 'failed-write' ? ['answer' as const] : []),
      'save',
      'preview',
    ]);
    assert.equal(f.revision, 1);
    assert.deepEqual(f.previews, first === 'preview' ? [0, 1] : [1]);
    assert.equal(f.result.acceptance?.status, 'passed', f.result.output);
    assert.match(f.result.output, /修改已保存/);
  });
}

test('无保存时有界停止，明确未实现，不要求用户验收旧页面', async () => {
  for (const text of [request, '把弹窗标题改成活动说明']) {
    const f = await replay(text, ['answer', 'answer']);
    assert.equal(f.revision, 0);
    assert.equal(f.result.acceptance?.status, 'pending');
    assert.match(f.result.output, /需求尚未完成/);
    assert.doesNotMatch(f.result.output, /修改已保存|手动确认|自动检查未能启动/);
  }
});

test('连续重复读取后优先恢复实现工具', async () => {
  const f = await replay(request, [...Array<Turn>(9).fill('read'), 'save', 'preview']);
  assert.equal(f.revision, 1);
  assert.equal(f.result.acceptance?.status, 'passed');
});

test('补验空答后返回完整上下文，允许修正并验证，最终回执必须属于新修订', async () => {
  for (const stale of [true, false]) {
    const f = await replay(request, ['save', 'answer', 'answer', 'read', 'preview'], stale);
    assert.equal(f.revision, 1);
    assert.deepEqual(f.previews, [1]);
    assert.equal(f.result.acceptance?.status, stale ? 'pending' : 'passed');
  }
});

test('纯验证不要求修改，越界写入不执行', async () => {
  const f = await replay('只验证点击帮助按钮打开弹窗', ['save', 'preview']);
  assert.equal(f.revision, 0);
  assert.deepEqual(f.previews, [0]);
  assert.equal(f.result.acceptance?.status, 'passed');
});

test('第二次检查旧页面仍不能冒充已修改，重复空答也不会无限补验', async () => {
  const old = await replay(request, ['preview', 'preview']);
  assert.equal(old.result.acceptance?.status, 'pending');
  assert.match(old.result.output, /未确认保存/);
  const saved = await replay(request, ['save', 'answer', 'answer', 'answer']);
  assert.equal(saved.result.acceptance?.status, 'pending');
  assert.match(saved.result.output, /修改已保存.*未取得有效的浏览器操作回执/);
  assert.equal(saved.revision, 1);
});
