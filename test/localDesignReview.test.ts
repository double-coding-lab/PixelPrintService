import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { scanDesignRules } from '../src/functions/d2c/run/ruleScan';
import { nativeScanPending, nativeScanReport } from '../src/functions/d2c/run/ruleScan/report';
import { localSourceChange } from '../src/functions/d2c/run/agent/firstEditSource';
import { createGenerationTools } from '../src/functions/d2c/run/tools';

const page = 'pages/home';
const file = page + '/index.tsx';
const reportFile = page + '/rule-hits.json';
const rootFile = '.d2c-cache/design/nodes/1_2.json';
const code = 'export default () => <span data-node-id="2:2">old</span>';
const skill = 'templates/skills/pp-d2c';
const dir = 'pixelprint/' + skill + '/rules';
const rules = Object.fromEntries(
  await Promise.all(
    (await fs.readdir(dir))
      .filter((n) => n.endsWith('.md'))
      .map(async (n) => [n, await fs.readFile(path.join(dir, n), 'utf8')]),
  ),
);
const title = { id: '2:2', type: 'TEXT', name: 'title', characters: 'old' };
const config = {
  unit: { scale: 1 },
  merge: { mode: 'flat' },
  slice: { confirmBeforeContinue: false },
};
const base = {
  cache: { _depth: null, node: { id: '1:2', type: 'FRAME', name: 'page', children: [title] } },
  rootNodeId: '1:2',
  target: 'h5',
  config,
  ruleSources: rules,
  block: page,
  cacheKey: 'design',
  generatedAt: '2026-12-23T00:00:00Z',
  origin: JSON.stringify(['www.figma.com', 'design', '1:2']),
};

/** 固定旧扫描器 cd7872ee^ 对上述原始输入的实际指纹，防止复用测试跟随实现漂移。 */
function legacy(
  old = scanDesignRules(base),
  fingerprint = '4e42744ce796352910fd2623c013c33d4e321465ca5005b7bd9990a3f0dbfe2a',
) {
  delete old.textProof;
  old.fingerprint = fingerprint;
  Object.assign(old.report.hits.find((h) => h.rule === 'R16')!, {
    expected: '含 TEXT 的非 img/bg 容器不得整体切图；按前缀展开文字与交互。',
    trigger: 'non-image container contains TEXT; do not flatten',
  });
  for (const item of old.pending) {
    assert.equal(item.rule, 'R11');
    item.reason =
      'Composite geometry requires semantic judgment of CSS/RN expressibility and safe slicing.';
  }
  const nativeReview = old.pending.map(({ rule, nodeIds: [nodeId] }) => ({
    rule,
    nodeId,
    decision: 'not_applicable',
    reason: '几何可用样式表达',
  }));
  return nativeScanReport(old, JSON.stringify({ nativeScan: { fingerprint }, nativeReview }));
}

/** 每次恢复都重新读取稳定摘要及项目冻结规则。 */
async function restoreTools(
  t: TestContext,
  stable: Map<string, string>,
  writes: string[] = [],
  textFileBytes = 1_000_000,
  local = true,
) {
  const directory = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'local-design-review-')),
  );
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const workspace = path.join(directory, 'workspace'),
    resources = path.join(directory, 'resources');
  for (const part of ['bin', 'rules'])
    await fs.cp(path.join('pixelprint', skill, part), path.join(resources, skill, part), {
      recursive: true,
    });
  for (const [name, text] of [...stable, ['pp-d2c.config.json', JSON.stringify(config)]]) {
    const dest = path.join(workspace, name);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, text);
  }
  return (
    await createGenerationTools({
      restored: {
        directory,
        workspace,
        resources,
        skill: '',
        skillFile: '',
        configHash: 'config',
        bundleHash: 'bundle',
        dispose: async () => {},
      },
      target: 'h5',
      trackLocalEditEvidence: local,

      figmaUrl: 'https://www.figma.com/design/design/Home?node-id=1-2',
      proxyUrl: 'http://unused.test:8080',
      allowedHosts: [],
      textFileBytes,
      uploadBytes: 100000,
      signal: new AbortController().signal,
      token: async () => assert.fail('offline'),
      redact: (v) => v,
      assertLease: async () => {},
      remove: async () => assert.fail(),
      saveBinary: async () => assert.fail(),
      savedFiles: [...stable].map(([name, text]) => ({
        path: name,
        kind: name.startsWith('.') ? 'internal' : 'source',
        sha256: createHash('sha256').update(text).digest('hex'),
      })),
      saveFlatPair: async (block, entry) => {
        for (const item of [block, entry]) {
          stable.set(item.path, item.content);
          writes.push(item.path);
        }
      },
      save: async (name, text) => {
        stable.set(name, text);
        writes.push(name);
      },
    })
  ).tools;
}

test('局部多状态需求识别完整的保留约束，真实接口、整页和初次生成仍走完整流程', () => {
  const text =
    '只调整首页底部「提交链接审核」按钮。投稿有三种状态：待提交（默认）显示「提交链接审核」，可点击并保留原有行为；审核中显示「审核中」，不可点击；已通过显示「审核通过」，不可点击。三种状态都需要能分别预览。其余布局、原有道具箱状态和其他功能保持不变，不接真实接口，不提交或发布代码。';
  assert.equal(localSourceChange(text, true), true);
  assert.equal(localSourceChange(text, false), false);
  for (const more of [
    '同时接入真实接口',
    '还要重新生成整页',
    '需要跨模块修改',
    '不接真实接口但要改接口定义',
  ])
    assert.equal(localSourceChange(text + more, true), false, more);
});

const style = page + '/index.scss';
const next = code
  .replace('<span ', '<span aria-disabled={true} ')
  .replace('old', "{true ? 'old' : 'new'}");
function files(report = legacy()) {
  return new Map([
    [file, code],
    [style, 'span {color:red}'],
    [reportFile, report],
    [rootFile, JSON.stringify(base.cache)],
    [page + '/assets.txt', 'no assets'],
  ]);
}
test('同页多状态源码和样式复用可重放的旧判断，两种检查都执行真实规则，恢复不重复迁移', async (t) => {
  for (const mode of ['merge', 'block'] as const) {
    const stable = files(),
      writes: string[] = [];
    const tools = await restoreTools(t, stable, writes);
    await tools.write(file, next);
    await tools.write(style, 'span {color:blue}');
    assert.equal(await tools.localSelfCheckEligible(), false);
    const result = JSON.parse(await tools.rules(page, mode));
    assert.equal(result.ok, true, JSON.stringify(result).slice(0, 650));
    assert.ok(result.checked.includes('R21'));
    assert.deepEqual(result.failed, []);
    assert.equal(
      JSON.parse(stable.get(reportFile)!).nativeScan.fingerprint,
      scanDesignRules(base).fingerprint,
    );
    const restored = await restoreTools(t, stable, writes);
    assert.equal(JSON.parse(await restored.rules(page, 'merge')).ok, true);
    assert.equal(writes.filter((n) => n === reportFile).length, 1);
  }
});

test('跨页、资源变化、未知指纹、报告删改和非局部请求不能认领旧判断', async (t) => {
  for (const kind of ['other', 'asset', 'fingerprint', 'hits', 'global']) {
    const report = JSON.parse(legacy());
    if (kind === 'fingerprint') report.nativeScan.fingerprint = '0'.repeat(64);
    if (kind === 'hits') report.hits = [];
    const original = JSON.stringify(report),
      stable = files(original);
    const other = 'pages/other/index.scss';
    stable.set(other, 'span {color:red}');
    const tools = await restoreTools(t, stable, [], 1000000, kind !== 'global');
    await tools.write(file, next);
    if (kind === 'other') await tools.write(other, 'span {color:green}');
    if (kind === 'asset') await tools.write(style, 'span {background:url(bg.png)}');
    const result = JSON.parse(await tools.rules(page, 'merge'));
    assert.equal(result.code, 'RULES_FAILED', kind);
    assert.equal(stable.get(reportFile), original);
    assert.equal(await tools.localRulesPassed(file), false);
  }
});

const shapes = Array.from({ length: 6 }, (_, i) => ({
  id: '122:' + i,
  name: 'shape',
  type: 'FRAME',
  children: Array.from({ length: i + 2 }, (_, j) => ({
    id: 200 + i + ':' + j,
    name: 'path' + j,
    type: j < 2 ? 'VECTOR' : 'RECTANGLE',
  })),
}));
const composite = {
  ...base,
  cache: { _depth: null, node: { ...base.cache.node, children: [title, ...shapes] } },
};

test('七组旧判断保留六组，含文字的组必须补审，缺少复核时不能通过', async (t) => {
  const original = legacy(
    scanDesignRules(composite),
    'eddda151789f39e98f1cc06d5e0486d77e7f34183cbc2e604470fc63295b0d6a',
  );
  const stable = files(original);
  stable.set(rootFile, JSON.stringify(composite.cache));
  const tools = await restoreTools(t, stable);
  await tools.write(file, next);
  const first = await tools.scanRules!(reportFile);
  assert.equal(first.prior?.method, 'v1');
  assert.equal(await tools.scanRules!(reportFile, composite.rootNodeId), first);
  const result = JSON.parse(await tools.rules(page, 'merge'));
  assert.equal(result.code, 'RULES_FAILED');
  assert.equal(await tools.localRulesPassed(file), false);
  const current = await tools.scanRules!(reportFile);
  assert.equal(current.prior, undefined);
  assert.notEqual(current, first);
  const view = nativeScanPending(scanDesignRules(composite), stable.get(reportFile)!);
  assert.equal(view.total, 7);
  assert.equal(view.reviewed, 6);
  assert.equal(view.remaining, 1);
  assert.equal(view.complete, false);
  assert.deepEqual(
    view.pending.map((item) => item.nodeId),
    [composite.rootNodeId],
  );
});
