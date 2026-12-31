import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import {
  createIncrementalVerificationMiddleware,
  incrementalVerification,
  interactionChange,
  interactionStateEvidence,
  satisfiesInteractionPlan,
  supplementToggleCheck,
} from '../src/functions/d2c/run/agent/incrementalVerification';
import { messageToAgentRecords } from '../src/functions/d2c/run/agent/history';
import { runLocalPreviewCapture } from '../src/functions/d2c/preview/capture';

const request =
  '只把现有测试按钮的解锁和未解锁两种文案分别改为「测试：已解锁」「测试：未解锁」，保持原有切换逻辑和样式。保存后实际点击两次，验证状态切换并回到初态。';
const selector = '#toggle';
const click = { type: 'click', selector } as const;
const initial = { type: 'expect', selector, state: 'text', text: '测试：未解锁' } as const;
const changed = { ...initial, text: '测试：已解锁' };
const actions = [initial, click, changed, click, initial];
const steps = actions.map((action, i) => ({
  step: i + 1,
  type: action.type,
  passed: true,
  ...(action.type === 'expect' ? { observed: action.text } : {}),
}));

test('两次点击需要同一控件在三个阶段的实测变化，不能用无关断言拼接', () => {
  assert.ok(interactionChange(request, true));
  assert.ok(satisfiesInteractionPlan(request, actions));
  assert.ok(interactionStateEvidence(request, actions, steps));
  for (const plan of [
    actions.slice(0, 3),
    actions.slice(1),
    [initial, click, changed, click, { ...initial, text: '第三态' }],
    [initial, click, changed, { ...click, selector: '#other' }, initial],
    [initial, click, { ...changed, selector: '#other' }, click, initial],
    actions.map((action) =>
      action.type === 'expect' ? { ...action, selector: '#unrelated' } : action,
    ),
    [initial, click, initial, changed, click, initial],
  ]) {
    assert.equal(satisfiesInteractionPlan(request, plan), false);
    assert.equal(interactionStateEvidence(request, plan, steps.slice(0, plan.length)), false);
  }
  for (const variant of [{ passed: false }, { type: 'expect' }, { step: 2 }]) {
    const invalid = steps.map((step, i) => (i === 3 ? { ...step, ...variant } : step));
    assert.equal(interactionStateEvidence(request, actions, invalid), false);
  }
  for (const observed of [undefined, initial.text, '其他文案']) {
    const invalid = steps.map((step, i) => (i === 2 ? { ...step, observed } : step));
    assert.equal(interactionStateEvidence(request, actions, invalid), false);
  }
});

test('缺少初态时补跑完整计划，接受控件内的稳定标记及同属性往返', () => {
  assert.deepEqual(supplementToggleCheck({ actions: actions.slice(1) }, request)?.actions, actions);
  const before = {
    type: 'expect',
    state: 'attribute',
    selector,
    attribute: 'aria-pressed',
    value: 'false',
  };
  const after = { ...before, value: 'true' };
  const plan = [before, click, after, click, before];
  const results = steps.map((step, i) => ({ ...step, observed: i === 2 ? 'true' : 'false' }));
  assert.ok(interactionStateEvidence(request, plan, results));
  const different = [before, click, { ...after, attribute: 'data-state' }, click, before];
  assert.equal(interactionStateEvidence(request, different, results), false);
  const label = { type: 'expect', selector: '#toggle .label', state: 'visible' };
  assert.ok(
    interactionStateEvidence(
      request,
      [label, click, { ...label, state: 'hidden' }, click, label],
      steps.map((step, i) => ({ ...step, observed: i !== 2 })),
    ),
  );
});

const page = 'pages/demo';
const block = page + '/blocks/test';
const entryPath = page + '/index.tsx';
const merge = { path: page, mode: 'merge' };
const local = { path: block, mode: 'block' };
const gate = { rule: 'GATE-native-rule-scan', file: block + '/rule-hits.json' };
const failed = {
  type: 'tool_feedback',
  code: 'RULES_FAILED',
  ok: false,
  report: JSON.stringify({ ok: false, violations: [gate] }),
};
const passed = { ok: true, checked: ['R1'], skipped: [], violations: [] };
const inspect = { entryPath, actions };
const preview = { entryPath, fileRevision: 8, ok: true, interaction: { passed: true, steps } };
type BatchItem = [string, Record<string, unknown>, unknown];

/** 在每批工具间重新解析持久状态，保留真实的工具调用和回执配对。 */
function fixture(
  requirements?: () => Promise<{ entry: string; rulesReady: boolean }>,
  needsInspection?: () => Promise<boolean>,
) {
  const middleware = createIncrementalVerificationMiddleware({
    requirements,
    needsInspection,
    userText: request,
    hasSourceFiles: true,
    finish: async () => {},
  });
  const before = middleware.beforeModel;
  assert.ok(before && typeof before === 'object' && 'hook' in before);
  let state: ReturnType<typeof incrementalVerification>;
  let id = 0;
  return async (...batch: BatchItem[]) => {
    const calls = batch.map(([name, args]) => ({ id: String(++id), name, args }));
    const source = new AIMessage({ content: '', tool_calls: calls });
    messageToAgentRecords(source);
    const update = (await before.hook(
      {
        _pixelprintIncrementalVerification: state,
        messages: [
          source,
          ...batch.map(
            ([name, , report], index) =>
              new ToolMessage({
                name,
                tool_call_id: calls[index].id,
                content: JSON.stringify(report),
              }),
          ),
        ],
      } as never,
      {} as never,
    )) as Record<string, unknown>;
    state = incrementalVerification(update);
    assert.ok(state);
    return { ...state, message: (update.messages as AIMessage[] | undefined)?.[0]?.text };
  };
}

test('同页 merge 重查消除同一报告的扫描失败，子任务只写报告时保留已通过的动作', async () => {
  const batch = fixture();
  await batch(['edit_file', { path: block + '/index.tsx' }, { ok: true }]);
  await batch(['check_rules', merge, failed]);
  await batch(['check_rules', local, failed], ['inspect_preview', inspect, preview]);
  const waiting = await batch([
    'wait_subagents',
    {},
    {
      agents: [
        {
          status: 'completed',
          result: JSON.stringify({ success: true, role: 'rule_scan', files: [gate.file] }),
        },
      ],
    },
  ]);
  assert.equal(waiting.passed, false);
  assert.equal(waiting.outstandingRules.length, 2);
  const result = await batch(['check_rules', merge, passed]);
  assert.deepEqual(result.outstandingRules, []);
  assert.equal(result.passed, true);
  assert.equal(result.actionRevision, 8);
  assert.match(result.message!, /修改已保存.*点击同一控件两次.*回到初态/);
  assert.doesNotMatch(result.message!, /尚未通过/);
});

test('不同页面、区块独有失败、混合违规和未执行的复查不能由 merge 消除', async () => {
  for (const [scope, failure] of [
    [
      { path: 'pages/demo2/blocks/test', mode: 'block' },
      { ok: false, violations: [{ ...gate, file: 'pages/demo2/blocks/test/rule-hits.json' }] },
    ],
    [local, { ok: false, violations: [gate, { rule: 'R1' }] }],
    [local, { ok: false, violations: [{ ...gate, file: page + '/rule-hits.json' }] }],
    [local, { ok: false, violations: [{ rule: 'R1' }] }],
  ] as const) {
    const batch = fixture();
    await batch(['check_rules', scope, failure]);
    await batch(['check_rules', scope, failed]);
    const state = await batch(
      ['check_rules', merge, passed],
      ['inspect_preview', inspect, preview],
    );
    assert.equal(state.passed, false);
    assert.equal(state.outstandingRules.length, 1);
    for (const report of [
      { status: 'not_checked' },
      { scope: 'local', reused: true, ok: true },
      { ...passed, skipped: ['R1'] },
      { ...passed, checked: [] },
    ]) {
      assert.equal((await batch(['check_rules', scope, report])).passed, false);
    }
    assert.equal((await batch(['check_rules', scope, passed])).passed, true);
  }
});

test('按工具纠正后的实际范围认定通过，不用请求中的 merge 覆盖整页失败', async () => {
  const batch = fixture();
  await batch(['check_rules', merge, failed], ['check_rules', local, failed]);
  const state = await batch(['check_rules', merge, { ...passed, actualScope: local }]);
  assert.deepEqual(state.outstandingRules, [JSON.stringify([page, 'merge'])]);
});

test('源码变化、动作复验失败或较新的截图都使等待规则期间的旧通过失效', async () => {
  for (const change of [
    ['edit_file', { path: entryPath }, { ok: true }],
    [
      'wait_subagents',
      {},
      { agents: [{ result: JSON.stringify({ role: 'ui', files: [entryPath] }) }] },
    ],
    ['inspect_preview', inspect, { ...preview, interaction: { passed: false, steps: [] } }],
    ['inspect_preview', { entryPath }, { ...preview, fileRevision: 9 }],
  ] satisfies BatchItem[]) {
    const batch = fixture();
    await batch(['check_rules', merge, failed], ['inspect_preview', inspect, preview]);
    await batch(change);
    const state = await batch(['check_rules', merge, passed]);
    assert.equal(state.passed, false);
    assert.equal(state.actionRevision, undefined);
    assert.equal(
      (await batch(['inspect_preview', inspect, { ...preview, fileRevision: 9 }])).passed,
      true,
    );
  }
});

test('缺失修订、错入口、保存前版本和规则与预览修订不一致均不得通过', async () => {
  for (const receipt of [
    { ...preview, fileRevision: undefined },
    { ...preview, entryPath: undefined },
    { ...preview, entryPath: 'pages/other/index.tsx' },
    { ...preview, fileRevision: -1 },
  ])
    assert.equal((await fixture()(['inspect_preview', inspect, receipt])).passed, false);
  const batch = fixture();
  await batch(['inspect_preview', { entryPath }, preview]);
  await batch(['edit_file', { path: entryPath }, { ok: true }]);
  assert.equal((await batch(['inspect_preview', inspect, preview])).passed, false);
  assert.equal(
    (
      await batch(
        ['inspect_preview', inspect, { ...preview, fileRevision: 10 }],
        ['check_rules', merge, { ...passed, fileRevision: 9 }],
      )
    ).passed,
    false,
  );
  const separate = fixture();
  await separate(['check_rules', merge, { ...passed, fileRevision: 7 }]);
  assert.equal((await separate(['inspect_preview', inspect, preview])).passed, false);
  assert.equal(
    (await separate(['check_rules', merge, { ...passed, fileRevision: 8 }])).passed,
    true,
  );
});

test(
  'Chromium 实测同一按钮的两次点击和文案往返',
  {
    skip: process.env.PREVIEW_CAPTURE_LOCAL_TEST !== '1',
    timeout: 45000,
  },
  async () => {
    const result = await runLocalPreviewCapture({
      target: 'h5',
      signal: new AbortController().signal,
      inspection: { actions },
      files: [
        {
          path: 'index.html',
          mimeType: 'text/html',
          content: Buffer.from(
            '<!doctype html><meta charset="utf-8"><button id="toggle">测试：未解锁</button><script src="./main.js"></script>',
          ),
        },
        {
          path: 'main.js',
          mimeType: 'text/javascript',
          content: Buffer.from(
            'const button = document.querySelector("#toggle"); let unlocked = false; button.onclick = () => { unlocked = !unlocked; button.textContent = unlocked ? "测试：已解锁" : "测试：未解锁"; };',
          ),
        },
      ],
    });
    assert.equal(result.interaction?.passed, true, JSON.stringify(result.interaction));
    assert.ok(interactionStateEvidence(request, actions, result.interaction.steps));
  },
);

test('缺少当前范围的规则回执时独立保留交互结果，补验不重放点击，错页不能通过', async () => {
  let ready = false;
  const batch = fixture(async () => ({ entry: entryPath, rulesReady: ready }));
  await batch(['edit_file', { path: block + '/index.tsx' }, { ok: true }]);
  const waiting = await batch(['inspect_preview', inspect, preview]);
  assert.equal(waiting.passed, false);
  assert.equal(waiting.awaitingRules, true);
  ready = true;
  assert.equal((await batch(['check_rules', merge, passed])).passed, true);
  const other = fixture(async () => ({ entry: 'pages/other/index.tsx', rulesReady: true }));
  await other(['edit_file', { path: block + '/index.tsx' }, { ok: true }]);
  assert.equal((await other(['inspect_preview', inspect, preview])).passed, false);
});

for (const reason of ['revision', 'dirty', 'changed', 'clean', 'failed']) {
  test('晒票补审后只在旧动作失效时重用一次完整计划 ' + reason, async () => {
    let ready = false;
    let dirty = reason === 'dirty';
    const batch = fixture(
      async () => ({ entry: entryPath, rulesReady: ready }),
      async () => dirty,
    );
    await batch(['edit_file', { path: entryPath }, { ok: true }]);
    const pending = await batch(
      ['check_rules', merge, failed],
      ['inspect_preview', inspect, preview],
    );
    assert.ok(pending.awaitingRules);
    if (reason === 'changed') await batch(['edit_file', { path: entryPath }, { ok: true }]);
    ready = reason !== 'failed';
    const receipt =
      reason === 'revision' ? { ...passed, fileRevision: 9 } : ready ? passed : failed;
    const result = await batch(['check_rules', merge, receipt]);
    assert.equal(result.passed, reason === 'clean');
    if (reason !== 'revision' && reason !== 'dirty') {
      assert.equal(result.pendingInspection, undefined);
      return;
    }
    assert.deepEqual(result.pendingInspection?.actions, actions);
    assert.equal(result.actionRevision, undefined);
    const retry = await batch(['inspect_preview', inspect, { ...preview, fileRevision: 9 }]);
    assert.equal(retry.passed, !dirty);
    assert.equal(retry.pendingInspection, undefined);
  });
}

test('规则补审后重验动作，再按改前截图范围复核外观，保留新修订的通过记录', async () => {
  for (const scope of [{}, { focusSelector: '#panel' }]) {
    let ready = false;
    const batch = fixture(async () => ({ entry: entryPath, rulesReady: ready }));
    const baseline = { entryPath, ...scope };
    const image = { ok: true, entryPath, fileRevision: 7, imageRef: 'preview://' + 'a'.repeat(64) };
    await batch(['inspect_preview', baseline, image]);
    await batch(['edit_file', { path: entryPath }, { ok: true }]);
    await batch(['check_rules', merge, failed], ['inspect_preview', inspect, preview]);
    ready = true;
    const reviewed = await batch(['check_rules', merge, { ...passed, fileRevision: 9 }]);
    assert.deepEqual(reviewed.pendingInspection, inspect);
    const retry = await batch([
      'inspect_preview',
      reviewed.pendingInspection,
      { ...preview, fileRevision: 9 },
    ]);
    assert.ok(retry.pendingInspection);
    const current = await batch([
      'inspect_preview',
      retry.pendingInspection,
      {
        ...image,
        fileRevision: 9,
        imageRef: 'preview://' + 'b'.repeat(64),
      },
    ]);
    assert.deepEqual(
      retry.pendingInspection,
      scope.focusSelector ? baseline : { entryPath, fullPage: true },
    );
    assert.equal(current.visualCandidate?.fileRevision, 9);
    assert.equal(current.actionRevision, 9);
    assert.equal(current.passed, true);
    assert.equal(current.pendingInspection, undefined);
  }
});

test('默认入口的操作计划仅按成功回执绑定，不能跨页面重放', async () => {
  for (const current of [entryPath, 'pages/another/index.jsx']) {
    let ready = false;
    const batch = fixture(async () => ({ entry: ready ? current : entryPath, rulesReady: ready }));
    await batch(['edit_file', { path: entryPath }, { ok: true }]);
    const pending = await batch(
      ['check_rules', merge, failed],
      ['inspect_preview', { actions }, preview],
    );
    assert.ok(pending.awaitingRules);
    ready = true;
    const result = await batch(['check_rules', merge, { ...passed, fileRevision: 9 }]);
    assert.equal(result.passed, false);
    if (current === entryPath) assert.deepEqual(result.pendingInspection, inspect);
    else assert.equal(result.pendingInspection, undefined);
  }
});
