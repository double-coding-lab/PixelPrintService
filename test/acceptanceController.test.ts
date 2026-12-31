import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import {
  createAcceptanceController,
  browserEvidence,
  lastChecks,
  ruleEvidence,
  type AcceptanceSnapshot,
} from '../src/functions/d2c/run/agent/acceptanceController';
import type { GenerationTools } from '../src/functions/d2c/run/types';
const path = 'pages/demo';
const entry = path + '/index.tsx';
const checked = 'R01 R02 R03 R04 R05 R06 R08 R09 R12 R14 R16 R17 R18 R19 R20 R21 R22 R23 R24'.split(
  ' ',
);
const report = {
  ok: true,
  checked,
  passed: checked,
  failed: [],
  skipped: [],
  violations: [],
  warnings: [],
};
const capture = {
  ok: true,
  entryPath: entry,
  fileRevision: 1,
  imageRef: 'preview://' + 'a'.repeat(64),
  errors: [],
  missingAssets: [],
  coverage: {
    mode: 'page',
    documentHeight: 600,
    x: 0,
    y: 0,
    width: 375,
    height: 600,
    viewportHeight: 900,
    nestedScroll: false,
  },
};
const diagnostic = {
  code: 'RULES_FAILED',
  nativeScanDiagnostic: {
    file: path + '/rule-hits.json',
    rootNodeId: '2:1',
    action: 'review_pending',
  },
};
function batch(id: string, rules: unknown, preview?: unknown) {
  const calls = [
    { name: 'check_rules', id, args: { path, mode: 'merge' } },
    ...(preview ? [{ name: 'inspect_preview', id: id + 'p', args: { entryPath: entry } }] : []),
  ];
  return [
    new AIMessage({ content: '', tool_calls: calls }),
    ...calls.map(
      (c, i) =>
        new ToolMessage({
          name: c.name,
          tool_call_id: c.id,
          content: JSON.stringify(i ? preview : rules),
        }),
    ),
  ];
}
function setup() {
  const snapshot: AcceptanceSnapshot = {
    key: 'a',
    sourceKey: 's',
    target: 'h5',
    design: true,
    scope: {
      status: 'checked',
      changes: [],
      changedFiles: [entry],
      affectedFiles: [entry],
      checkedFiles: [entry],
      affectedEntries: [entry],
      externalDependencies: [],
      diagnostics: [],
    },
  };
  const tools = {
    preview: {
      latestPassingCapture: () => ({ entry, page: true, interaction: false, revision: 1 }),
    },
  } as unknown as GenerationTools;
  const input = {
    snapshot,
    tools,
    force: true,
    messages: batch('a', report, capture),
    canScan: true,
    fullPage: true,
  };
  return { controller: createAcceptanceController('run'), input };
}
test('工具批次不能复用重复 ID、错误名称和缺失回执', () => {
  const source = batch('a', report, capture);
  assert.equal(lastChecks(source.slice(0, 2)), undefined);
  (source[0] as AIMessage).tool_calls![1].id = 'a';
  assert.equal(lastChecks(source), undefined);
  (source[1] as ToolMessage).name = 'other';
  assert.equal(lastChecks(source), undefined);
});
test('不完整的合并报告、错误端规则和失效截图均不通过', () => {
  assert.equal(ruleEvidence(report, path, 'h5').status, 'passed');
  assert.equal(ruleEvidence(report, path, 'rn').status, 'pending');
  for (const patch of [
    { checked: ['R01'] },
    { skipped: ['R01'] },
    { passed: null },
    { type: 'tool_feedback' },
  ])
    assert.equal(ruleEvidence({ ...report, ...patch }, path, 'h5').status, 'pending');
  assert.equal(browserEvidence(capture, entry, true).status, 'passed');
  assert.equal(browserEvidence(capture, entry, false).status, 'pending');
  assert.equal(browserEvidence({ ...capture, coverage: {} }, entry, true).status, 'pending');
});
test('同一语义缺口只委派一次，补审后只复验 merge，保留同修订运行证据', async () => {
  const { controller, input } = setup();
  input.messages = batch('1', diagnostic, capture);
  const first = await controller.next(input);
  assert.equal(first?.kind === 'execute' && first.calls[0].name, 'delegate_agent');
  input.snapshot.key = 'b';
  input.messages = [];
  const second = await controller.next(input);
  assert.deepEqual(second?.kind === 'execute' && second.calls.map((c) => c.name), ['check_rules']);
  input.messages = batch('2', report);
  const result = await controller.next(input);
  assert.equal(result?.kind === 'finish' && result.status, 'passed');
});
test('补审没有进展时停止，恢复预算后相同扫描也不能重发', async () => {
  const { controller, input } = setup();
  input.messages = batch('1', diagnostic, capture);
  await controller.next(input);
  const repeat = await controller.next(input);
  assert.equal(repeat?.kind === 'finish' && repeat.status, 'pending');
  const restored = createAcceptanceController('run');
  restored.restore(controller.checkpoint());
  const result = await restored.next(input);
  assert.equal(result?.kind === 'finish' && result.status, 'pending');
});
test('环境重试一次，缺证据后待验证，不调用修复模型', async () => {
  const { controller, input } = setup();
  input.messages = batch('1', report, { status: 'building' });
  const retry = await controller.next(input);
  assert.equal(retry?.kind === 'execute' && retry.calls[0].name, 'inspect_preview');
  input.messages = batch('2', report, { status: 'building' });
  const result = await controller.next(input);
  assert.equal(result?.kind === 'finish' && result.status, 'pending');
  assert.equal(controller.checkpoint().repairs, 0);
});
test('历史违规保留，不能借本轮文案修复其他节点', async () => {
  const { controller, input } = setup();
  input.messages = batch(
    '1',
    { code: 'RULES_FAILED', report: JSON.stringify({ violations: [{ rule: 'R21' }] }) },
    capture,
  );
  input.tools.localCopyEvidence = async () => ({
    change: { before: 'a', after: 'b', id: '1:2' },
    historical: 3,
  });
  const result = await controller.next(input);
  assert.equal(result?.kind === 'finish' && result.status, 'failed');
  assert.equal(controller.checkpoint().repairs, 0);
});
test('同入口旧修订截图不能配对，不能反复修复未改变的输入', async () => {
  const { controller, input } = setup();
  input.messages = batch('1', report, { ...capture, fileRevision: 0 });
  const stale = await controller.next(input);
  assert.equal(stale?.kind === 'finish' && stale.status, 'pending');
  input.snapshot.key = 'new';
  input.messages = batch('2', report, { ...capture, layout: { issues: [{ code: 'overflow' }] } });
  assert.equal((await controller.next(input))?.kind, 'repair');
  const same = await controller.next(input);
  assert.equal(same?.kind === 'finish' && same.status, 'failed');
  assert.equal(controller.checkpoint().repairs, 1);
});
test('视觉复核只能裁决当前单项，模糊结果不会通过', async () => {
  for (const [reply, expected] of [
    ['一致：标题完整', 'passed'],
    ['估计可以', 'pending'],
    ['待验证：模糊', 'pending'],
    ['缺陷：按钮遮挡', 'repair'],
  ]) {
    const { controller, input } = setup();
    const decide = () => controller.next({ ...input, requireReview: true });
    assert.equal((await decide())?.kind, 'review');
    controller.review(reply);
    const result = await decide();
    assert.equal(result?.kind === 'finish' ? result.status : result?.kind, expected);
  }
});

test('补审额度只绑定控制器发出的报告，中断恢复或报告变更不能绕过超限', async () => {
  const { controller, input } = setup();
  const { file, rootNodeId } = diagnostic.nativeScanDiagnostic;
  assert.equal(controller.reviewBudget(file, rootNodeId), undefined);
  input.messages = batch('review', diagnostic, capture);
  await controller.next(input);
  assert.equal(controller.reviewBudget(file, 'other'), undefined);
  assert.equal(controller.reviewBudget('other', rootNodeId), undefined);
  const budget = controller.reviewBudget(file, rootNodeId);
  assert.ok(budget);
  const restored = createAcceptanceController('run');
  restored.restore(controller.checkpoint());
  assert.equal(restored.reviewBudget(file, rootNodeId)?.stopped, true);
  budget.stopped = true;
  input.snapshot.key = 'changed-report';
  input.messages = batch('new', report, capture);
  for (const current of [controller, restored]) {
    const result = await current.next(input);
    assert.equal(result?.kind === 'finish' && result.status, 'pending');
  }
  const next = createAcceptanceController('next');
  next.restore(controller.checkpoint());
  assert.equal(next.reviewBudget(file, rootNodeId), undefined);
  const result = await next.next(input);
  assert.equal(result?.kind === 'finish' && result.status, 'passed');
});

test('检查器报告两倍尺寸误差时仍须失败，不能事后自动换算为通过', () => {
  for (const code of ['width_mismatch', 'height_mismatch']) {
    const layout = { issues: [{ code, selector: '#card', expected: 320, actual: 160 }] };
    assert.equal(browserEvidence({ ...capture, layout }, entry, true).status, 'failed');
  }
});

test('通过结论仍保留已验证的历史诊断位置，不输出原始源码', async () => {
  const { input, controller } = setup();
  input.snapshot.scope.historicalDiagnostics = [
    { kind: 'type', path: 'legacy.js', code: 'TS2339', line: 4, message: 'source excerpt' },
  ];
  const result = await controller.next(input);
  assert.ok(result?.kind === 'finish' && result.status === 'passed');
  assert.match(result.reason, /legacy\.js 第 4 行 TS2339/);
  assert.doesNotMatch(result.reason, /source excerpt/);
});

test('局部截图不覆盖默认态时仅补查一次，保留动效与布局约束，不再次扫描规则', async () => {
  const { controller, input } = setup();
  const animation = { selector: '#player', atMs: 650 };
  const layoutChecks = [{ selector: '#box', width: 120, height: 36, tolerance: 3 }];
  const shot = {
    ...capture,
    minimumChecks: { covered: false, animationRequired: true },
    interaction: { passed: true, steps: [], focus: { passed: true } },
    animation: { status: 'changed' },
  };
  input.messages = batch('focus', report, shot);
  (input.messages[0] as AIMessage).tool_calls![1].args = {
    entryPath: entry,
    focusSelector: '#box',
    layoutChecks,
    animation,
  };
  const retry = await controller.next(input);
  assert.ok(retry?.kind === 'execute');
  assert.equal(retry.calls.length, 1);
  assert.equal(retry.calls[0].name, 'inspect_preview');
  assert.deepEqual(retry.calls[0].args, {
    entryPath: entry,
    animation,
    layoutChecks,
    fullPage: true,
  });
  input.messages = batch('second', report, shot);
  const pending = await controller.next(input);
  assert.ok(pending?.kind === 'finish' && pending.status === 'pending');
});
