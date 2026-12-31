import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { createAgent, FakeToolCallingModel, tool } from 'langchain';
import { PNG } from 'pngjs';
import { z } from 'zod';
import { comparePreviewVisuals } from '../src/functions/d2c/run/agent/visualComparison';
import { createVisualInspectionMiddleware } from '../src/functions/d2c/run/agent/visualInspection';

const box = { x: 0, y: 0, width: 20, height: 20 };
const comparison = { nodeId: '2:1', scale: 2, actual: { ...box, gaps: [] }, expected: box };
const report = {
  ok: true,
  entryPath: 'pages/page/index.tsx',
  fileRevision: 9,
  imageRef: 'preview://' + 'a'.repeat(64),
  width: 84,
  height: 40,
  missingAssets: [],
  errors: [],
  coverage: {
    ...box,
    mode: 'focused',
    viewportHeight: 900,
    documentHeight: 900,
    nestedScroll: false,
    comparison,
  },
};
const page = {
  ...report,
  width: 375,
  coverage: { ...report.coverage, mode: 'page', width: 375, comparison: undefined },
};
const audit = { failures: 0, unverified: 0, truncated: false, issues: [] };
const warning = { id: 'UI-REGION', result: 'warning', node: '2:1', expected: 15, actual: 27 };
const unexpected = async () => assert.fail('不应重复读取或解析无效截图');

/** 复现浏览器双栏 PNG 的 2 倍采样及 4px 分隔线。 */
function screenshot(changedRows: number) {
  const png = new PNG({ width: report.width, height: report.height });
  png.data.fill(255);
  for (let row = 0; row < 40; row++) {
    for (let col = 40; col < (row < changedRows ? 84 : 44); col++) {
      const start = (row * 84 + col) * 4;
      png.data.fill(0, start, start + 3);
    }
  }
  return { mimeType: 'image/png', data: PNG.sync.write(png) };
}

test('局部对比复用现有 PNG，忽略分隔线，超过 15% 才复审', async () => {
  const clean = await comparePreviewVisuals(report, async (ref) => {
    assert.equal(ref, report.imageRef);
    return screenshot(6);
  });
  assert.equal(clean?.changedPercent, 15);
  assert.equal(clean?.pixels, 'within_tolerance');
  assert.equal(clean?.review, undefined);
  const risky = await comparePreviewVisuals(report, async () => screenshot(7));
  assert.equal(risky?.changedPercent, 17.5);
  assert.equal(risky?.pixels, 'different');
  assert.deepEqual(risky?.uncertain, ['region_diff']);
  assert.match(risky?.review ?? '', /复审/);
  assert.doesNotMatch(JSON.stringify(risky), /base64|preview:|imageRef/);
});

test('只复用同节点的真实指标，缺失告警不构成通过证据', async () => {
  const result = await comparePreviewVisuals({ ...report, visualWarnings: [warning] }, unexpected);
  assert.equal(result?.changedPercent, 27);
  assert.equal(result?.pixels, 'different');
  assert.ok(result?.review);
  const wrong = await comparePreviewVisuals({
    ...report,
    visualWarnings: [{ ...warning, node: '2:2' }],
  });
  assert.equal(wrong?.pixels, 'unavailable');
  assert.equal((await comparePreviewVisuals(report))?.pixels, 'unavailable');
  const noBase = await comparePreviewVisuals(page, unexpected);
  assert.equal(noBase?.pixels, 'unavailable');
  assert.equal(noBase?.review, undefined);
  assert.equal(noBase?.changedPercent, undefined);
});

test('缺资源、明确遮挡和断言溢出直接定位，不泄露资源地址或误触发复审', async () => {
  const result = await comparePreviewVisuals(
    {
      ...report,
      missingAssets: ['https://private.invalid/image.png'],
      sliceAudit: { ...audit, failures: 2, issues: [{ reason: 'covered' }, { reason: 'broken' }] },
      layout: { truncated: false, issues: [{ code: 'overflow' }] },
    },
    unexpected,
  );
  assert.deepEqual(result?.findings, ['missing_asset', 'covered', 'overflow']);
  assert.equal(result?.pixels, 'unavailable');
  assert.equal(result?.review, undefined);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  const narrow = await comparePreviewVisuals(
    {
      ...page,
      visualWarnings: [{ id: 'UI-RESPONSIVE', result: 'warning', actual: 10, expected: 0 }],
    },
    unexpected,
  );
  assert.deepEqual(narrow?.findings, ['overflow']);
});

test('疑似遮挡与缺少唯一节点只请求复审，重复提示遵守原有收敛策略', async () => {
  const input = {
    ...page,
    sliceAudit: { ...audit, unverified: 2, issues: [{ reason: 'suspect' }, { reason: 'missing' }] },
  };
  const result = await comparePreviewVisuals(input, unexpected);
  assert.deepEqual(result?.findings, []);
  assert.deepEqual(result?.uncertain, ['suspected_cover', 'slice_unverified']);
  assert.ok(result?.review);
  const repeated = await comparePreviewVisuals({ ...input, visualNotice: '已提示' }, unexpected);
  assert.equal(repeated?.review, undefined);
});

test('资源错误、覆盖不足、损坏图片与失效回执均不推断像素一致', async () => {
  for (const delta of [
    { truncated: true },
    { coverage: { ...report.coverage, nestedScroll: true } },
    { errors: [{ code: 'ASSET_NOT_READY' }] },
    { interaction: { passed: false } },
    { minimumChecks: { covered: false } },
    { width: 375 },
  ]) {
    const result = await comparePreviewVisuals(
      { ...report, ...delta, visualWarnings: [warning] },
      unexpected,
    );
    assert.equal(result?.pixels, 'unavailable');
    assert.equal(result?.review, undefined);
  }
  const bad = screenshot(2);
  bad.data = bad.data.subarray(0, 40);
  assert.equal((await comparePreviewVisuals(report, async () => bad))?.pixels, 'unavailable');
  assert.equal((await comparePreviewVisuals(report, async () => null))?.pixels, 'unavailable');
  for (const delta of [{ ok: false }, { imageRef: 'https://invalid' }, { fileRevision: -1 }])
    assert.equal(await comparePreviewVisuals({ ...report, ...delta }, unexpected), undefined);
});

test('中间件在同一工具回执中交给下一轮模型复审，不重跑工具或新增模型调用', async () => {
  const model = new FakeToolCallingModel();
  model.bindTools = () => model;
  let calls = 0,
    captures = 0,
    reads = 0;
  model._generate = async (messages) => {
    calls++;
    if (calls === 2) {
      const result = messages.find(ToolMessage.isInstance);
      assert.ok(result);
      const value = JSON.parse(result.text);
      assert.equal(value.imageRef, report.imageRef);
      assert.equal(value.fileRevision, 9);
      assert.equal(value.visualComparison.changedPercent, 100);
      assert.ok(value.visualComparison.review);
    }
    const message =
      calls === 1
        ? new AIMessage({
            content: '',
            tool_calls: [{ name: 'inspect_preview', args: {}, id: 'one' }],
          })
        : new AIMessage('已复核局部差异');
    return { generations: [{ text: message.text, message }] };
  };
  const agent = createAgent({
    model,
    tools: [
      tool(
        async () => {
          captures++;
          return JSON.stringify(report);
        },
        { name: 'inspect_preview', description: '离线回执', schema: z.object({}) },
      ),
    ],
    middleware: [
      createVisualInspectionMiddleware(async () => {
        reads++;
        return screenshot(40);
      }),
    ],
  });
  await agent.invoke({ messages: [new HumanMessage('复核页面')] });
  assert.deepEqual({ calls, captures, reads }, { calls: 2, captures: 1, reads: 1 });
});

test('同轮重复使用疑似遮挡回执只复审一次，新修订可重新复审', async () => {
  const middleware = createVisualInspectionMiddleware(unexpected);
  const inspect = async (revision: number) => {
    const toolCall = { name: 'inspect_preview', id: 'capture', args: {} };
    const result = new ToolMessage({
      name: toolCall.name,
      tool_call_id: toolCall.id,
      content: JSON.stringify({
        ...page,
        fileRevision: revision,
        sliceAudit: { ...audit, unverified: 1, issues: [{ reason: 'suspect' }] },
      }),
    });
    const wrap = middleware.wrapToolCall!;
    const enriched = await wrap({ toolCall } as Parameters<typeof wrap>[0], async () => result);
    assert.ok(ToolMessage.isInstance(enriched));
    return JSON.parse(enriched.text).visualComparison;
  };
  assert.ok((await inspect(7)).review);
  const again = await inspect(7);
  assert.equal(again.review, undefined);
  assert.ok(again.uncertain.includes('suspected_cover'));
  assert.ok((await inspect(8)).review);
});
