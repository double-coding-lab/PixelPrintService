import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { editMinimum, withEditAssertions } from '../src/functions/d2c/preview/editAcceptance';
import { localInteractionChange } from '../src/functions/d2c/run/agent/followupScope';
import { localSourceChange } from '../src/functions/d2c/run/agent/firstEditSource';
import { assessLocalEdit } from '../src/functions/d2c/run/agent/localVerification';
import { runLocalPreviewCapture } from '../src/functions/d2c/preview/capture';
import type { GenerationTools } from '../src/functions/d2c/run/types';
const entry = 'pages/home/index.tsx';
const source = '<div data-node-id="2:1">原文</div>';
const update = source.replace('原文', '新文案');
const files = new Map([[entry, source]]);
const changes = new Map([[entry, update]]);
const minimum = editMinimum(files, changes, entry, '改文案', '2:1')!;

test('局部验收准入覆盖两次切换、单页动画和带保留要求的静态文案', () => {
  const requests = [
    '只把现有测试按钮的解锁和未解锁两种文案分别改为「测试：已解锁」「测试：未解锁」，保持原有切换逻辑和样式。保存后实际点击两次，验证状态切换并回到初态。',
    '只测试本页计分区的 Lottie 播放。复用已导入的 lottie/gold-arrow-local.js，在 pages/home/index.tsx 的 homeScorePredict 位置使用 @example/components 的 LottieAsync，jsonLoader 动态 import 该本地模块，保留原静态图片资源和布局。验证运行预览能播放。若当前预览缺少组件包，恢复该页面原状并报告具体原因。不要改动其他区域或发布。',
    '只把查询区出发站文案「超长字符仁川国际机场(ICN)」改为「仁川国际机场(ICN)」，保留其余文字、布局和交互不变。',
  ];
  for (const [i, request] of requests.entries()) {
    assert.ok(localSourceChange(request, true));
    assert.equal(localInteractionChange(request, true), i === 0);
    assert.ok(!localSourceChange(request, false));
    assert.ok(!localSourceChange(request + '同时整页验收', true));
  }
  assert.ok(!localSourceChange(requests[2] + '修改所有组件的布局', true));
});
test('同一节点同步两处只校验一次，表达式和结构变化不能降为文字检查', () => {
  const block = 'pages/home/blocks/title/index.tsx';
  const mirror = editMinimum(
    new Map([...files, [block, source]]),
    new Map([...changes, [block, update]]),
    entry,
    '',
    '2:1',
  );
  assert.deepEqual(mirror, minimum);
  const plan = withEditAssertions({}, minimum);
  assert.equal(plan.actions?.length, 2);
  assert.equal(plan.layoutChecks?.[0].overflow, true);
  assert.equal(minimum.fullPage, false);
  assert.deepEqual(
    editMinimum(files, new Map([[entry, update.replace('新文案', '{value}')]]), entry, '', '2:1')
      ?.fullPage,
    true,
  );
  assert.ok(editMinimum(files, new Map([[entry, '<LottieAsync/>']]), entry, '验证播放')?.motion);
  assert.equal(editMinimum(files, changes, 'pages/other/index.tsx', ''), undefined);
  const other = { actions: [{ type: 'click' as const, selector: '#click' }] };
  assert.equal(withEditAssertions(other, minimum), other);
  const style = editMinimum(
    files,
    new Map([['pages/home/index.scss', '.a{color:red}']]),
    entry,
    '',
    '2:1',
  );
  assert.equal(withEditAssertions({}, style).actions?.length, 1);
});
test('没有目标修订、缺规则或动画证据均不可给出通过结论', async () => {
  let ruled = false;
  let captured: string | undefined;
  const tools = {
    localPreviewTarget: async () => ({ entry, design: true }),
    localRulesPassed: async () => ruled,
    preview: {
      minimum: () => ({ ...minimum, motion: true }),
      latestPassingCapture: () =>
        captured ? { entry: captured, page: true, interaction: false } : undefined,
    },
  } as unknown as GenerationTools;
  const verdict = () => assessLocalEdit(tools, false, false);
  assert.match((await verdict())!.reason, /动画.*规则/);
  ruled = true;
  captured = 'pages/other/index.tsx';
  assert.equal((await verdict())!.passed, false);
  captured = entry;
  assert.equal((await verdict())!.passed, true);
});
test(
  'Chromium 同一采集验收 JSX 文字、可见性、溢出和切图探针',
  { skip: process.env.PREVIEW_CAPTURE_LOCAL_TEST !== '1' },
  async (t) => {
    const inspection = withEditAssertions({}, minimum);
    for (const [html, pass] of [
      [update, true],
      [source, false],
    ] as const) {
      const result = await runLocalPreviewCapture({
        target: 'h5',
        signal: AbortSignal.timeout(30000),
        inspection,
        sliceTargets: [{ id: '2:1', alpha: 'empty', path: 'icon.png' }],
        files: [
          {
            path: 'index.html',
            mimeType: 'text/html',
            content: Buffer.from('<!doctype html><meta charset="UTF-8">' + html),
          },
        ],
      });
      assert.equal(result.interaction?.passed, pass);
      assert.equal(result.layout?.checked, 1);
      assert.equal(result.sliceAudit?.failures, 1);
      t.diagnostic('采集 ' + JSON.stringify(result.timing));
    }
  },
);

test('新增唯一 Lottie 播放器随默认态截图采样，不猜测多个目标，也不覆盖显式计划', () => {
  const player = '<div className="score"><LottieAsync jsonLoader={load}/></div>';
  const derive = (next: string, before = source) =>
    editMinimum(new Map([[entry, before]]), new Map([[entry, next]]), entry, '验证 Lottie 播放');
  const one = derive(player);
  assert.deepEqual(withEditAssertions({}, one).animation, { selector: '.score' });
  const explicit = { selector: '#other', atMs: 1200 };
  assert.deepEqual(withEditAssertions({ animation: explicit }, one).animation, explicit);
  for (const ambiguous of [
    derive('<>' + player + player + '</>'),
    derive(player, player + ' '),
    derive('<div {...props} id="another"><Lottie/></div>'),
  ]) {
    assert.ok(ambiguous?.motion);
    assert.equal(withEditAssertions({}, ambiguous).animation, undefined);
  }
});

test('已有整页截图但合并检查失败时准确说明下一项，其他入口截图不作证', async () => {
  const tools = {
    localPreviewTarget: async () => ({ entry, design: true }),
    localRulesPassed: async () => false,
    localRuleIssue: async () => '整页 merge 仍有待复核项。',
    preview: { latestPassingCapture: () => ({ entry, page: true }) },
  } as unknown as GenerationTools;
  const verdict = await assessLocalEdit(tools, false, false);
  assert.equal(verdict?.passed, false);
  assert.equal(verdict?.reason, '整页 merge 仍有待复核项。');
});
