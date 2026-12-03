import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createFigmaDesignContext,
  recoverSessionDesign,
  verifiedFigmaTargets,
} from '../src/functions/d2c/run/designContext';
import { designTarget } from '../src/functions/d2c/run/sliceCache';
import { ToolIssue } from '../src/functions/d2c/run/toolFeedback';

const a = 'https://www.figma.com/design/first/Page?node-id=1-2';
const b = 'https://www.figma.com/design/second/Page?node-id=3-4';
const canonical = (url: string) => designTarget(url).figmaUrl;
const user = (content: unknown) => ({ completed: true, sdkItem: { role: 'user', content } });

test('恢复最早用户消息的唯一根，规范化重复链接并保留后续主题隔离', () => {
  assert.equal(
    recoverSessionDesign([
      { completed: true, sdkItem: { role: 'assistant', content: b } },
      user('先讨论需求'),
      user([
        { type: 'input_text', text: `生成 ${a}&t=share。` },
        { type: 'input_text', text: a },
      ]),
      user(`再增加主题 ${b}`),
    ]),
    canonical(a),
  );
});

test('同一文件不同根仍有歧义，后续单链接不能绕过初始多稿选择', () => {
  const secondRoot = a.replace('1-2', '1-3');
  assert.equal(recoverSessionDesign([user(`${a}\n${secondRoot}`), user(a)]), undefined);
});

test('紧邻分隔的多稿仍保留歧义，分享参数不能吞掉第二个链接', () => {
  for (const separator of ['、', ';', '|', '，']) {
    for (const first of [a, a + '&t=share'])
      assert.equal(recoverSessionDesign([user(first + separator + b), user(b)]), undefined);
  }
});

test('不从助手、图片、未完成消息或非法链接恢复主稿', () => {
  assert.equal(
    recoverSessionDesign([
      { completed: true, sdkItem: { role: 'assistant', content: a } },
      { completed: false, sdkItem: { role: 'user', content: a } },
      user([{ type: 'input_image', text: a }]),
      user(a.replace('https:', 'http:')),
      user(a.replace('www.figma.com', 'figma.com.invalid')),
      user(a + '&token=private'),
      user(a.replace('?node-id=1-2', '')),
    ]),
    undefined,
  );
});

/** 真实历史只接受同轮配对、明确成功且根身份一致的完整拉取结果。 */
function pair(
  url: string,
  output: unknown = { ok: true, data: { node: { id: designTarget(url).rootNodeId } } },
) {
  return [
    {
      completed: true,
      runId: 'run-a',
      sdkItem: {
        type: 'function_call',
        name: 'figma',
        callId: 'call-a',
        arguments: JSON.stringify({ command: 'fetch-node', figmaUrl: url }),
      },
    },
    {
      completed: true,
      runId: 'run-a',
      sdkItem: {
        type: 'function_call_result',
        name: 'figma',
        callId: 'call-a',
        status: 'completed',
        output: { type: 'text', text: JSON.stringify(output) },
      },
    },
  ];
}

test('已有历史仅恢复真正成功目标，失败、部分缓存、子节点和跨轮结果保持未知', () => {
  assert.deepEqual(verifiedFigmaTargets(pair(a)), [canonical(a)]);
  for (const output of [
    { ok: false, data: { node: { id: '1:2' } } },
    { ok: true, data: { node: { id: '1:2' }, _depth: 1 } },
    { ok: true, data: { node: { id: '1:3' } } },
    { outcome: 'unknown' },
  ])
    assert.deepEqual(verifiedFigmaTargets(pair(a, output)), []);
  const history = pair(a);
  history[1].runId = 'other-run';
  assert.deepEqual(verifiedFigmaTargets(history), []);
  assert.deepEqual(verifiedFigmaTargets(pair(a).slice(0, 1)), []);
});

test('显式主题优先，省略地址仍回主稿，根覆盖不会改写默认主稿', () => {
  const context = createFigmaDesignContext(a);
  context.remember(designTarget(b));
  assert.equal(context.resolve('prepare_slices', b).figmaUrl, canonical(b));
  assert.equal(context.resolve('figma', undefined, '1:3').rootNodeId, '1:3');
  assert.equal(context.resolve('prepare_slices').figmaUrl, canonical(a));
});

test('未绑定时唯一成功目标可跨工具复用，多目标按文件和根区分且不采用最后一次', () => {
  const context = createFigmaDesignContext(null, verifiedFigmaTargets(pair(a)));
  assert.equal(context.resolve('prepare_slices').figmaUrl, canonical(a));
  context.remember(designTarget(a.replace('1-2', '1-3')));
  assert.equal(context.current(), undefined);
  assert.throws(
    () => context.resolve('prepare_slices'),
    (error) => {
      assert.ok(error instanceof ToolIssue);
      assert.equal(error.feedback.action, 'adjust');
      assert.match(error.feedback.detail!, /多个已读取/);
      return true;
    },
  );
  assert.equal(context.resolve('prepare_slices', a).figmaUrl, canonical(a));
});

test('无地址可补参数纠正，显式非法地址不能静默回退到已绑定主稿', () => {
  for (const context of [createFigmaDesignContext(null), createFigmaDesignContext(a)]) {
    assert.throws(
      () => context.resolve('figma', 'https://invalid.example/design'),
      (error) => {
        assert.ok(error instanceof ToolIssue);
        assert.equal(error.feedback.action, 'adjust');
        assert.match(error.feedback.detail!, /纠正本次地址/);
        return true;
      },
    );
  }
  assert.throws(
    () => createFigmaDesignContext(null).resolve('prepare_slices'),
    (error) => {
      assert.ok(error instanceof ToolIssue);
      assert.equal(error.feedback.action, 'adjust');
      assert.match(error.feedback.detail!, /补齐参数后继续/);
      return true;
    },
  );
});

test('R21 recovery requires an explicit matching reference URL and one complete fetch receipt', () => {
  const complete = () =>
    pair(a, { ok: true, data: { _depth: null, truncatedSuspects: [], node: { id: '1:2' } } });
  const recovered = (history: ReturnType<typeof complete>) => {
    const refs = new Set<string>();
    verifiedFigmaTargets(history, refs);
    return [...refs];
  };
  assert.deepEqual(recovered(complete()), [canonical(a)]);
  const [request, receipt] = complete();
  assert.deepEqual(recovered([request, request, receipt]), []);
  assert.deepEqual(recovered([request, receipt, receipt]), []);
  for (const args of [
    { command: 'fetch-node', nodeId: '1:2' },
    { command: 'fetch-node', figmaUrl: b, rootNodeId: '1:2' },
  ]) {
    const rows = complete();
    rows[0].sdkItem.arguments = JSON.stringify(args);
    assert.deepEqual(recovered(rows), []);
  }
  for (const data of [
    { _depth: 1, truncatedSuspects: [] },
    { _depth: null, truncatedSuspects: ['1:2'] },
    {},
  ])
    assert.deepEqual(recovered(pair(a, { ok: true, data: { ...data, node: { id: '1:2' } } })), []);
});
