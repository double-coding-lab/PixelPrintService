import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { withToolTiming, toolTimingFields } from '../src/functions/d2c/run/toolTiming';
import { scanDesignRules } from '../src/functions/d2c/run/ruleScan';
import {
  nativeScanPending,
  nativeScanProblems,
  nativeScanReport,
} from '../src/functions/d2c/run/ruleScan/report';
import { completeCopyCheck, copyEditNodes } from '../src/functions/d2c/run/ruleScan/copyEdit';
import {
  coverageIssues,
  unchangedCoverage,
  copyScope,
} from '../src/functions/d2c/run/ruleScan/localBaseline';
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

/** 固定旧扫描器 对上述原始输入的实际指纹，防止复用测试跟随实现漂移。 */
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
  return nativeScanReport(old);
}

test('仅接受带真实节点的静态 JSX 文案改动', () => {
  const next = code.replace('old', 'new');
  assert.deepEqual(copyEditNodes(file, code, next), ['2:2']);
  for (const other of [
    next + ';',
    next.replace('span', 'i'),
    next.replace('2:2', '2:3'),
    next.replace('new', '{label}'),
    next.replace('span ', 'span {...props} '),
    next.replace('new', ' '),
  ])
    assert.equal(copyEditNodes(file, code, other), undefined);
  for (const bad of [
    { checked: [] },
    { checked: ['R21'], passed: ['R21'] },
    { warnings: [{ reason: 'rule crashed: broken' }] },
  ])
    assert.equal(
      completeCopyCheck(
        JSON.stringify({ ok: true, violations: [], warnings: [], skipped: [], failed: [], ...bad }),
        'h5',
      ),
      false,
    );
});

test('RN 的整页增量校验必须覆盖图片，区块按冻结脚本检查', () => {
  const checked =
    'R01 R02 R03 R04 R05 R06 R08 R09 R12 R14 R16 R17 R18 R19 R20 R21 R22 R23 R24 RN01 RN02 RN03 RN04'.split(
      ' ',
    );
  const block = {
    ok: true,
    checked,
    passed: checked,
    failed: [],
    violations: [],
    skipped: [],
    warnings: [],
  };
  const all = [...checked, 'RN-IMAGE-COVERAGE'];
  const page = { ...block, checked: all, passed: all, imageCoverage: { requiredFailures: 0 } };
  {
    const target = 'rn';
    assert.ok(completeCopyCheck(JSON.stringify(block), target, 'block'));
    assert.ok(completeCopyCheck(JSON.stringify(page), target, 'merge'));
    for (const invalid of [
      block,
      null,
      { ok: true },
      { ...page, imageCoverage: { requiredFailures: 1 } },
      { ...page, warnings: [{ reason: 'rule crashed: failed' }] },
      { ...page, passed: all.slice(1) },
    ])
      assert.equal(completeCopyCheck(JSON.stringify(invalid), target, 'merge'), false);
  }
});

test('旧时间可复用，跨项目、规则缺口、缺失命中、伪造指纹都回退', () => {
  const current = scanDesignRules(base);
  for (const patch of [
    { block: 'pages/other' },
    { cache_key: 'else' },
    { hits: [] },
    { generated_by: 'fallback' },
    { nativeScan: { fingerprint: 'a'.repeat(64) } },
    { context: {} },
    { constraints: [] },
  ]) {
    const content = JSON.stringify({ ...JSON.parse(legacy()), ...patch });
    const scan = scanDesignRules({ ...base, copyEdit: { content, nodeIds: ['2:2'] } });
    assert.ok(nativeScanProblems(scan, content).length);
    assert.ok(!scan.prior || nativeScanProblems(scan.prior.scan, content).length);
  }
  assert.deepEqual(
    nativeScanProblems(
      { ...current, report: { ...current.report, generated_at: 'later' } },
      nativeScanReport(current),
    ),
    [],
  );
});

test('文字变化只重开受影响的判断，scan_pending 分页和恢复均保留未变节点的真实命中', () => {
  const design = (characters: string) => ({
    ...base.cache,
    node: {
      ...base.cache.node,
      children: [
        { ...title, characters },
        { ...title, id: '2:3' },
      ].map((n) => ({ ...n, fills: [{ type: 'SOLID' }] })),
    },
  });
  const old = scanDesignRules({ ...base, cache: design('old') });
  const content = nativeScanReport(
    old,
    JSON.stringify({
      nativeScan: { fingerprint: old.fingerprint },
      nativeReview: ['2:2', '2:3'].map((nodeId) => ({
        rule: 'R06',
        nodeId,
        decision: 'hit',
        reason: '颜色缺少通道',
      })),
      hits: ['2:2', '2:3'].map((nodeId) => ({
        rule: 'R06',
        nodeId,
        trigger: '缺少颜色',
        expected: '核对原色',
        context: {},
      })),
    }),
  );
  const next = { ...base, cache: design('new'), generatedAt: 'later' };
  const edit = { content, nodeIds: ['2:2'] };
  const current = scanDesignRules({ ...next, copyEdit: edit });
  const updated = nativeScanReport(current, undefined, content);
  const pending = nativeScanPending(current, updated, 0, 1);
  assert.equal(pending.remaining, 1);
  assert.equal(pending.nextOffset, null);
  assert.equal(pending.pending[0].nodeId, '2:2');
  assert.deepEqual(
    JSON.parse(updated)
      .hits.filter((h: { rule: string }) => h.rule === 'R06')
      .map((h: { nodeId: string }) => h.nodeId),
    ['2:3'],
  );
  const resumed = scanDesignRules({ ...next, generatedAt: 'after restart' });
  assert.deepEqual(nativeScanPending(resumed, updated), pending);
  const done = nativeScanReport(
    resumed,
    JSON.stringify({
      nativeScan: { fingerprint: resumed.fingerprint },
      nativeReview: [{ rule: 'R06', nodeId: '2:2', decision: 'not_applicable', reason: '已复核' }],
    }),
    updated,
  );
  assert.deepEqual(nativeScanProblems(resumed, done), []);
  for (const patch of [
    { origin: 'foreign' },
    { cacheKey: 'different' },
    { config: { unit: { scale: 2 } } },
    { copyEdit: { content, nodeIds: ['2:3'] } },
    { ruleSources: { ...rules, 'R99-test.md': 'new' } },
  ]) {
    const scan = scanDesignRules({ ...next, copyEdit: edit, ...patch });
    assert.equal(scan.prior, undefined);
  }
});

/** 每次恢复都重新读取稳定摘要及项目冻结规则。 */
async function restoreTools(
  t: TestContext,
  stable: Map<string, string>,
  writes: string[] = [],
  textFileBytes = 1_000_000,
  fetched?: typeof base.cache,
) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'copy-rules-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const workspace = path.join(directory, 'workspace'),
    resources = path.join(directory, 'resources');
  for (const part of ['bin', 'rules'])
    await fs.cp(path.join('pixelprint', skill, part), path.join(resources, skill, part), {
      recursive: true,
    });
  if (fetched)
    await fs.writeFile(
      path.join(resources, skill, 'bin/figma.mjs'),
      `
    import fs from 'node:fs/promises';
    const data=${JSON.stringify(fetched)};
    await fs.mkdir('.d2c-cache/design/nodes',{recursive:true});
    await fs.writeFile('${rootFile}',JSON.stringify(data));
    console.log(JSON.stringify({ok:true,data}));
  `,
    );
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
      trackLocalEditEvidence: true,
      copyRequest: { before: 'old', after: 'new' },
      figmaUrl: 'https://www.figma.com/design/design/Home?node-id=1-2',
      proxyUrl: 'http://unused.test:8080',
      allowedHosts: [],
      textFileBytes,
      uploadBytes: 100000,
      signal: new AbortController().signal,
      token: async () => (fetched ? 'fixture' : assert.fail('offline')),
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

/** 真实工具和冻结脚本，第二个独立 runtime 只从稳定存储恢复。 */
test('v1 文案变更保存当前扫描，恢复不重复 stale，实际脚本通过后再写必失效', async (t) => {
  const stable = new Map([
    [file, code],
    [reportFile, legacy()],
    [rootFile, JSON.stringify(base.cache)],
    [page + '/assets.txt', 'no assets'],
  ]);
  const writes: string[] = [];
  const restore = () => restoreTools(t, stable, writes);
  const tools = await restore();
  await tools.write(file, code.replace('old', 'new'));
  assert.equal(await tools.localSelfCheckEligible(), false);
  const check = await measured(() => tools.rules(page, 'merge'));
  const output = JSON.stringify(check.output);
  assert.equal(check.status, 'reused');
  assert.equal(check.output.ok, true, output);
  assert.ok(completeCopyCheck(output, 'h5'));
  assert.equal((await tools.localCopyEvidence?.(file))?.historical, 0);
  assert.equal(await tools.localRulesPassed(file), true);
  await tools.write(page + '/.d2c-tasks.md', '记录本次验收进度');
  assert.equal(await tools.localRulesPassed(file), true);
  const resumed = await restore();
  const scan = await resumed.scanRules(reportFile);
  assert.deepEqual(nativeScanProblems(scan, stable.get(reportFile)!), []);
  const again = await resumed.rules(page, 'merge');
  assert.equal(JSON.parse(again).ok, true, again);
  assert.equal(writes.filter((name) => name === reportFile).length, 1);
  await tools.write(file, code.replace('old', 'again'));
  assert.equal(await tools.localRulesPassed(file), false);
});

const block = page + '/blocks/city';
const city = { ...title, id: '121:585', characters: '上海' };
const blockId = '121:580';
const cityFile = block + '/index.tsx';
const cityReport = block + '/rule-hits.json';
const cityCode =
  'export default () => <div data-node-id="121:580"><span data-node-id="121:585">上海</span></div>';
const cityCache = {
  _depth: null,
  node: {
    ...base.cache.node,
    children: [
      {
        id: blockId,
        name: 'sub-city',
        type: 'FRAME',
        children: [
          city,
          ...Array.from({ length: 6 }, (_, i) => ({
            id: '122:' + i,
            name: 'shape',
            type: 'FRAME',
            children: [
              ...Array.from({ length: i + 2 }, (_, j) => ({
                id: 200 + i + ':' + j,
                name: 'path' + j,
                type: j < 2 ? 'VECTOR' : 'RECTANGLE',
              })),
            ],
          })),
          ...Array.from({ length: 268 }, (_, i) => ({
            id: '300:' + i,
            name: 'dot' + i,
            type: 'RECTANGLE',
          })),
        ],
      },
    ],
  },
};
const cityInput = { ...base, block, rootNodeId: blockId, cache: cityCache };

/** 固定 旧扫描器 扫描该合成区块的真实指纹，不从当前实现反推迁移应该接受的值。 */
function cityLegacy() {
  const old = scanDesignRules(cityInput);
  old.fingerprint = 'c5b5af224312bfe50a327119eadfb349206ca638990a4092d543f56c388d71e1';
  delete old.textProof;
  for (const item of old.pending) {
    assert.equal(item.rule, 'R11');
    item.reason =
      'Composite geometry requires semantic judgment of CSS/RN expressibility and safe slicing.';
  }
  for (const hit of old.report.hits)
    if (hit.rule === 'R16') {
      hit.trigger = 'non-image container contains TEXT; do not flatten';
      hit.expected = '含 TEXT 的非 img/bg 容器不得整体切图；按前缀展开文字与交互。';
    }
  const nativeReview = old.pending.map(({ rule, nodeIds: [nodeId] }) => ({
    rule,
    nodeId,
    decision: 'not_applicable',
    reason: '几何可由 CSS 表达',
  }));
  assert.equal(nativeReview.length, 7);
  assert.equal(old.report.hits.length, 297);
  return nativeScanReport(
    old,
    JSON.stringify({ nativeScan: { fingerprint: old.fingerprint }, nativeReview }),
  );
}

/** 实际执行 check_rules 及计时采集，不用 mock 代替原生判断。 */
async function measured(run: () => Promise<string>) {
  return withToolTiming('check_rules', 'city', async () => {
    const output = JSON.parse(await run());
    const timing = toolTimingFields('check_rules', 'city').timing;
    return { output, status: timing?.ruleReuse, reason: timing?.ruleReuseReason };
  });
}

/** 同时提供平铺入口，确认平台原子同步仍能走局部验规。 */
function cityFiles(report = cityLegacy()) {
  return new Map([
    [cityFile, cityCode],
    [file, cityCode],
    [cityReport, report],
    [rootFile, JSON.stringify(cityCache)],
    [block + '/assets.txt', 'no assets'],
  ]);
}

test('城市纯文案平铺区块在同稿主链接下直接复用 v1，跑完冻结脚本且只更新本块报告', async (t) => {
  const simple = {
    ...cityInput,
    cache: {
      ...cityCache,
      node: {
        ...cityCache.node,
        children: [{ id: blockId, name: 'sub-city', type: 'FRAME', children: [city] }],
      },
    },
  };
  const stable = cityFiles(
    legacy(
      scanDesignRules(simple),
      'bd09c7c99248beffa78b9f18f783803a71cfeab4218e57399449fd1ae55e479a',
    ),
  );
  stable.set(rootFile, JSON.stringify(simple.cache));
  stable.set(reportFile, '{"unrelated":true}');
  const writes: string[] = [];
  const tools = await restoreTools(t, stable, writes);
  await tools.write(cityFile, cityCode.replace('上海', '杭州'));
  const { output, status } = await measured(() =>
    tools.rules(block, 'block', {
      userDesignUrls: ['https://www.figma.com/design/design/Home?node-id=1-2'],
    }),
  );
  assert.equal(status, 'reused');
  assert.ok(completeCopyCheck(JSON.stringify(output), 'h5', 'block'), JSON.stringify(output));
  assert.equal(await tools.localRulesPassed(file), true);
  assert.deepEqual(
    writes.filter((name) => name.endsWith('rule-hits.json')),
    [cityReport],
  );
  assert.equal(stable.get(reportFile), '{"unrelated":true}');
  assert.deepEqual(nativeScanProblems(scanDesignRules(simple), stable.get(cityReport)!), []);
});

test('城市区块 v1 重验 297 条程序命中，7 项 R11 只补审受影响祖先，恢复后仍可完成', async (t) => {
  const stable = cityFiles();
  const writes: string[] = [];
  const tools = await restoreTools(t, stable, writes);
  await tools.write(cityFile, cityCode.replace('上海', '杭州'));
  assert.ok(stable.get(file)!.includes('杭州'));
  const { output, status } = await measured(() =>
    tools.rules(block, 'block', {
      userDesignUrls: ['https://www.figma.com/design/design/Home?node-id=121-580'],
    }),
  );
  assert.equal(status, 'partial', JSON.stringify(output));
  assert.equal(output.code, 'RULES_FAILED');
  const diagnostic = output.nativeScanDiagnostic;
  assert.deepEqual(JSON.parse(output.report).nativeScanDiagnostic, diagnostic);
  assert.deepEqual(diagnostic, {
    file: cityReport,
    rootNodeId: blockId,
    action: 'review_pending',
    status: 'partial',
    reason: 'reopened_review',
    method: 'v1',
    fingerprintMatched: false,
    hasTextProof: false,
    hitCount: 297,
    reviewCount: 7,
    pendingCount: 7,
    reopenedCount: 1,
    remainingCount: 1,
  });
  assert.deepEqual(
    writes.filter((name) => name.endsWith('rule-hits.json')),
    [cityReport],
  );
  const migrated = stable.get(cityReport)!;
  assert.ok(JSON.parse(migrated).nativeScan.textProof);
  const resumed = await restoreTools(t, stable);
  const scan = await resumed.scanRules(cityReport, blockId);
  const pending = nativeScanPending(scan, migrated);
  assert.equal(pending.hitCount, 297);
  assert.equal(pending.reviewed, 6);
  assert.deepEqual(
    pending.pending.map((p) => [p.rule, p.nodeId]),
    [['R11', blockId]],
  );
  const retry = await measured(() => resumed.rules(block, 'block'));
  assert.equal(retry.status, 'partial');
  assert.equal(retry.output.nativeScanDiagnostic.remainingCount, 1);
  assert.equal(stable.get(cityReport), migrated);
  const done = nativeScanReport(
    scan,
    JSON.stringify({
      nativeScan: { fingerprint: scan.fingerprint },
      nativeReview: [
        {
          rule: 'R11',
          nodeId: blockId,
          decision: 'not_applicable',
          reason: '业务文案独立渲染，几何均可由 CSS 表达',
        },
      ],
    }),
    migrated,
  );
  assert.deepEqual(nativeScanProblems(scan, done), []);
  assert.equal(nativeScanPending(scan, done).remaining, 0);
  await resumed.write(cityReport, done);
  const final = await measured(() => resumed.rules(block, 'block'));
  assert.equal(final.status, 'full');
  assert.equal(final.output.ok, true, JSON.stringify(final.output).slice(0, 1000));
  assert.ok(completeCopyCheck(JSON.stringify(final.output), 'h5', 'block'));
});

test('旧报告证据不足、输入变化、报告超限均保留稳定原件并精确诊断', async (t) => {
  const old = JSON.parse(cityLegacy());
  const edit = cityCode.replace('上海', '杭州');
  for (const [reason, status, report, source, limit, reference] of [
    [
      'legacy_fingerprint_mismatch',
      'unproven',
      { ...old, nativeScan: { ...old.nativeScan, fingerprint: 'a'.repeat(64) } },
    ],
    ['prior_hit_mismatch', 'unproven', { ...old, hits: old.hits.slice(1) }],
    ['prior_pending_review', 'unproven', { ...old, nativeReview: old.nativeReview.slice(1) }],
    [
      'invalid_text_proof',
      'unproven',
      { ...old, nativeScan: { ...old.nativeScan, textProof: null } },
    ],
    ['non_copy_edit', 'changed', old, edit.replace('<span ', '<span title="city" ')],
    ['report_too_large', 'unproven', old, edit, 1000],
    [
      'reference_changed',
      'changed',
      old,
      edit,
      undefined,
      'https://www.figma.com/design/design/Home?node-id=9-9',
    ],
  ] as const) {
    const original = JSON.stringify(report);
    const stable = cityFiles(original);
    stable.delete(file);
    const tools = await restoreTools(t, stable, [], limit);
    await tools.write(cityFile, source ?? edit);
    const result = await measured(() =>
      tools.rules(block, 'block', reference ? { userDesignUrls: [reference] } : undefined),
    );
    assert.equal(result.status, status, JSON.stringify(result.output));
    assert.equal(result.output.code, 'RULES_FAILED');
    assert.equal(result.output.nativeScanDiagnostic.action, 'rescan_scope');
    assert.equal(result.output.nativeScanDiagnostic.reason, reason);
    assert.equal(result.reason, reason);
    assert.equal(stable.get(cityReport), original);
  }
});

test('无 textProof 的旧缓存仅允许按真实前后字面量复现完整 v1/v2 指纹', () => {
  const current = scanDesignRules(base);
  delete current.textProof;
  const cache = {
    ...base.cache,
    node: { ...base.cache.node, children: [{ ...title, characters: 'new' }] },
  };
  const changes = [{ id: title.id, before: 'old', after: 'new' }];
  for (const content of [legacy(), nativeScanReport(current)]) {
    const copyEdit = { content, nodeIds: [title.id], changes };
    const scan = scanDesignRules({ ...base, cache, copyEdit });
    assert.ok(scan.prior);
    assert.deepEqual(nativeScanProblems(scan.prior.scan, content), []);
    for (const patch of [
      { config: { ...config, unit: { scale: 2 } } },
      { copyEdit: { ...copyEdit, changes: [{ ...changes[0], before: 'other' }] } },
      { copyEdit: { ...copyEdit, changes: [{ ...changes[0], after: 'other' }] } },
      { cache: { ...cache, node: { ...cache.node, name: 'different' } } },
    ])
      assert.equal(scanDesignRules({ ...base, cache, copyEdit, ...patch }).prior, undefined);
  }
});

test('缓存未变的同指纹文案编辑也重开列表同组，重复节点不能证明唯一变更', () => {
  assert.equal(
    copyEditNodes(file, code + ';' + code, code + ';' + code.replace('old', 'new')),
    undefined,
  );
  const cache = {
    ...base.cache,
    node: { ...base.cache.node, children: [2, 3, 4].map((i) => ({ ...title, id: '2:' + i })) },
  };
  const scan = scanDesignRules({ ...base, cache });
  const content = nativeScanReport(
    scan,
    JSON.stringify({
      nativeScan: { fingerprint: scan.fingerprint },
      nativeReview: cache.node.children.map((n) => ({
        rule: 'R15',
        nodeId: n.id,
        decision: 'not_applicable',
        reason: '不同语义的标题',
      })),
    }),
  );
  const next = scanDesignRules({ ...base, cache, copyEdit: { content, nodeIds: [title.id] } });
  const updated = nativeScanReport(next, undefined, content);
  assert.equal(nativeScanPending(next, updated).remaining, 3);
  assert.equal(nativeScanPending(scan, updated).remaining, 3);
});

test('直接修改平铺入口，merge 与 block 都只补审历史 v1 的一个祖先，区块不能代替整页', async (t) => {
  const before = cityCode.replace('上海', '超长字符仁川国际机场(ICN)');
  const after = before.replace('超长字符', '');
  for (const first of ['merge', 'block'] as const) {
    const stable = cityFiles();
    stable.set(file, before);
    const writes: string[] = [];
    const tools = await restoreTools(t, stable, writes);
    await tools.write(file, after);
    assert.equal(await tools.localSelfCheckEligible(), false);
    assert.equal(await tools.localRuleDirectory(), undefined);
    for (const mode of [first, first === 'merge' ? 'block' : 'merge'] as const) {
      const result = await measured(() => tools.rules(mode === 'merge' ? page : block, mode));
      const d = result.output.nativeScanDiagnostic;
      assert.equal(result.status, 'partial', JSON.stringify(d));
      assert.equal(d.action, 'review_pending');
      assert.equal(d.remainingCount, 1);
      if (mode === first) {
        assert.equal(d.method, 'v1');
        assert.equal(d.hitCount, 297);
        assert.equal(d.reviewCount, 7);
      }
      assert.equal(await tools.localRulesPassed(file), false);
    }
    assert.equal(stable.get(cityFile), cityCode);
    assert.equal(writes.filter((name) => name === cityReport).length, 1);
    const scan = await tools.scanRules(cityReport, blockId);
    const migrated = stable.get(cityReport)!;
    assert.equal(nativeScanPending(scan, migrated).reviewed, 6);
    await tools.write(
      cityReport,
      nativeScanReport(
        scan,
        JSON.stringify({
          nativeScan: { fingerprint: scan.fingerprint },
          nativeReview: [
            { rule: 'R11', nodeId: blockId, decision: 'not_applicable', reason: '文字独立渲染' },
          ],
        }),
        migrated,
      ),
    );
    const checked = await tools.rules(block, 'block');
    assert.ok(completeCopyCheck(checked, 'h5', 'block'), checked.slice(0, 600));
    assert.equal(await tools.localRulesPassed(file), false);
    assert.equal((await tools.localPreviewTarget())?.needsPageMerge, true);
    assert.match((await tools.localRuleIssue(file))!, /区块检查已通过.*整页/);
    // 平铺入口没有直接依赖区块。冻结脚本仍要求页面根的独立报告。
    const missing = JSON.parse(await tools.rules(page, 'merge'));
    assert.ok(JSON.parse(missing.report).failed.includes('GATE-rule-hits'));
    assert.equal(await tools.localRulesPassed(file), false);
    assert.equal((await tools.localPreviewTarget())?.needsPageMerge, undefined);
    assert.match((await tools.localRuleIssue(file))!, /整页合并检查未通过/);
    const root = await tools.scanRules(reportFile);
    await tools.write(
      reportFile,
      nativeScanReport(
        root,
        JSON.stringify({
          nativeScan: { fingerprint: root.fingerprint },
          nativeReview: root.pending.flatMap(({ rule, nodeIds }) =>
            nodeIds.map((nodeId) => ({
              rule,
              nodeId,
              decision: 'not_applicable',
              reason: '已逐项核对几何，文字独立渲染',
            })),
          ),
        }),
      ),
    );
    const merged = await tools.rules(page, 'merge');
    assert.ok(completeCopyCheck(merged, 'h5'), JSON.parse(merged).report);
    assert.equal(await tools.localRulesPassed(file), true);
    await tools.rules(block, 'block');
    assert.equal((await tools.localPreviewTarget())?.needsPageMerge, undefined);
    assert.equal(await tools.localRulesPassed(file), true);
  }
});

test('历史平铺页及原子派生页都按实际目录和节点复核，不跨页、跨根或接受结构变化', async (t) => {
  for (const scenario of [
    'derived',
    'history',
    'other_page',
    'other_node',
    'wrong_root',
    'structure',
    'second_write',
  ] as const) {
    const stable = cityFiles();
    const other = 'pages/other/index.tsx';
    if (scenario === 'other_page') {
      stable.set(other, cityCode);
      stable.set('pages/other/rule-hits.json', legacy());
    }
    if (scenario === 'history') stable.delete(cityFile);
    if (scenario === 'other_node') stable.set(file, cityCode.replace('121:585', '999:999'));
    const edited = scenario === 'derived' ? cityFile : scenario === 'other_page' ? other : file;
    const before = stable.get(edited)!;
    const original = stable.get(cityReport);
    const tools = await restoreTools(t, stable);
    await tools.write(
      edited,
      before.replace('上海', scenario === 'structure' ? '{value}' : '新文案'),
    );
    if (scenario === 'second_write') await tools.write(edited, before.replace('上海', '第二次'));
    const result = await measured(() =>
      scenario === 'other_page' || scenario === 'wrong_root'
        ? tools.rules(block, 'block', scenario === 'wrong_root' ? { rootNodeId: '9:9' } : undefined)
        : tools.rules(page, 'merge'),
    );
    assert.equal(result.output.code, 'RULES_FAILED');
    assert.equal(
      result.reason,
      {
        derived: 'reopened_review',
        history: 'reopened_review',
        other_page: 'scope_changed',
        other_node: 'text_node_unverified',
        wrong_root: 'requested_root_mismatch',
        structure: 'non_copy_edit',
        second_write: 'revision_changed',
      }[scenario],
      scenario,
    );
    if (result.reason !== 'reopened_review') assert.equal(stable.get(cityReport), original);
    assert.equal(await tools.localRulesPassed(file), false);
  }
});

test('同一次 merge 在补审前同时核验区块旧报告和页面同指纹报告', async (t) => {
  const stable = cityFiles();
  const root = scanDesignRules({ ...base, cache: cityCache });
  const previous = nativeScanReport(
    root,
    JSON.stringify({
      nativeScan: { fingerprint: root.fingerprint },
      nativeReview: root.pending.flatMap(({ rule, nodeIds }) =>
        nodeIds.map((nodeId) => ({
          rule,
          nodeId,
          decision: 'not_applicable',
          reason: '已核对几何',
        })),
      ),
    }),
  );
  stable.set(reportFile, previous);
  const tools = await restoreTools(t, stable);
  await tools.write(file, cityCode.replace('上海', '杭州'));
  const result = await measured(() => tools.rules(page, 'merge'));
  assert.equal(result.reason, 'reopened_review');
  assert.ok(JSON.parse(stable.get(cityReport)!).nativeScan.textProof);
  assert.ok(nativeScanPending(root, stable.get(reportFile)!).remaining > 0);
  assert.equal(await tools.localRulesPassed(file), false);
});

test('非目标的存量缺字保留整页失败和单独的局部证据，二次写入即失效', async (t) => {
  const cache = {
    ...base.cache,
    node: {
      ...base.cache.node,
      children: [title, { ...title, id: '2:3', name: 'secondary', characters: 'another label' }],
    },
  };
  const stable = new Map([
    [file, code],
    [reportFile, nativeScanReport(scanDesignRules({ ...base, cache }))],
    [rootFile, JSON.stringify(cache)],
    [page + '/assets.txt', 'no assets'],
  ]);
  const tools = await restoreTools(t, stable);
  await tools.write(file, code.replace('old', 'new'));
  const result = await tools.rules(page, 'merge');
  assert.equal(JSON.parse(result).code, 'RULES_FAILED', result.slice(0, 900));
  const local = await tools.localCopyEvidence?.(file);
  assert.ok(local && local.historical > 0, result.slice(0, 1200));
  const report = JSON.parse(JSON.parse(result).report);
  const affected = copyScope(cache.node, local!.change)!;
  assert.ok(affected.has('2:2') && affected.has('1:2'));
  const original = JSON.stringify(report);
  const issue = report.violations[0];
  for (const patch of [{ actual: 'worse' }, { nodeId: '2:4' }, { severity: 'new' }]) {
    const next = coverageIssues(
      JSON.stringify({ ...report, violations: [{ ...issue, ...patch }] }),
      affected,
    );
    assert.ok(next);
    assert.equal(unchangedCoverage(original, next, affected), undefined);
  }
  for (const patch of [{ nodeId: '1:2' }, { nodeId: '2:2' }, { rule: 'R11' }, { nodeId: '' }])
    assert.equal(
      coverageIssues(JSON.stringify({ ...report, violations: [{ ...issue, ...patch }] }), affected),
      undefined,
    );
  assert.equal(
    unchangedCoverage(
      original,
      coverageIssues(JSON.stringify({ ...report, violations: [issue, issue] }), affected)!,
      affected,
    ),
    undefined,
  );
  for (const patch of [
    { skipped: ['R01'] },
    { warnings: [{ reason: 'rule crashed' }] },
    { passed: [] },
    { failed: [] },
  ])
    assert.equal(coverageIssues(JSON.stringify({ ...report, ...patch }), affected), undefined);
  assert.equal(await tools.localRulesPassed(file), false);
  assert.equal(await tools.localCopyEvidence?.('other'), undefined);
  await tools.write(page + '/index.scss', 'span{color:red}');
  assert.equal(await tools.localCopyEvidence?.(file), undefined);
});

for (const changed of [false, true])
  test('平台补抓根节点按原指纹验证，设计变动=' + changed, async (t) => {
    const cache = structuredClone(base.cache);
    if (changed) cache.node.children[0].characters = 'different';
    const stable = new Map([
      [file, code],
      [reportFile, legacy()],
      [page + '/assets.txt', 'no assets'],
    ]);
    const tools = await restoreTools(t, stable, [], undefined, cache);
    await tools.write(file, code.replace('old', 'new'));
    const check = await measured(() => tools.rules(page, 'merge'));
    assert.equal(check.status === 'reused', !changed, JSON.stringify(check).slice(0, 1000));
    assert.ok(stable.has(rootFile));
  });

/** 本地真实链路。只替代模型、存储和远端预览队列，输入来自实际落盘的 TSX。 */
test(
  'Agent 保存后使用冻结规则、独立类型检查和 Chromium 完成验收',
  {
    skip: process.env.PREVIEW_CAPTURE_LOCAL_TEST !== '1',
    timeout: 90000,
  },
  async (t) => {
    const { AIMessage, HumanMessage } = await import('@langchain/core/messages');
    const { FakeToolCallingModel } = await import('langchain');
    const { runAgent } = await import('../src/functions/d2c/run/agent/agent');
    const { createPreviewInspection } = await import('../src/functions/d2c/preview/inspection');
    const { runLocalPreviewCapture } = await import('../src/functions/d2c/preview/capture');
    const { editMinimum } = await import('../src/functions/d2c/preview/editAcceptance');
    const { build } = await import('esbuild');
    const stable = new Map([
      [file, code],
      [reportFile, legacy()],
      [rootFile, JSON.stringify(base.cache)],
      [page + '/assets.txt', 'no assets'],
    ]);
    const tools = await restoreTools(t, stable);
    const question = '只把标题「old」改为「new」';
    const model = new FakeToolCallingModel();
    let requests = 0,
      captures = 0,
      checks = 0;
    model.bindTools = () => model;
    model._generate = async () => {
      assert.equal(++requests, 1, '验收不应再请求模型');
      const message = new AIMessage({
        content: '',
        tool_calls: [
          {
            id: 'save',
            name: 'edit_file',
            args: {
              path: file,
              expectedSha256: createHash('sha256').update(code).digest('hex'),
              oldText: 'old',
              newText: 'new',
            },
          },
        ],
      });
      return { generations: [{ text: '', message }] };
    };
    const row = {
      previewId: 'local',
      target: 'h5',
      fileRevision: 2,
      entryPath: file,
      status: 'ready',
      error: null,
    };
    const service = {
      createSession: async () => ({ current: row, entries: [file] }),
      existingSession: async () => ({ current: row }),
      get: async () => row,
      captureInputs: async () => {
        const compiled = await build({
          stdin: {
            contents:
              stable.get(file)!.replace('export default', 'const Page =') +
              '\nimport {createRoot} from "react-dom/client"; createRoot(document.getElementById("root")).render(<Page/>);',
            resolveDir: process.cwd(),
            loader: 'tsx',
          },
          jsx: 'automatic',
          bundle: true,
          write: false,
          minify: true,
          define: { 'process.env.NODE_ENV': '"production"' },
        });
        const files = [
          {
            path: 'index.html',
            mimeType: 'text/html',
            content: Buffer.from(
              '<!doctype html><div id="root"></div><script src="./main.js"></script>',
            ),
          },
          {
            path: 'main.js',
            mimeType: 'text/javascript',
            content: Buffer.from(compiled.outputFiles[0].contents),
          },
        ];
        return {
          ...row,
          files,
          records: files.map(({ path, mimeType, content }) => ({
            path,
            mimeType,
            size: content.length,
            sha256: createHash('sha256').update(content).digest('hex'),
          })),
        };
      },
    };
    const signal = new AbortController().signal;
    const preview = createPreviewInspection({
      eid: 'local',
      sessionId: 'local',
      signal,
      assertLease: async () => {},
      fontFaces: [],
      service: service as unknown as import('../src/functions/d2c/preview/service').PreviewService,
      minimum: () =>
        editMinimum(
          new Map([[file, code]]),
          new Map([[file, stable.get(file)!]]),
          file,
          question,
          '2:2',
        ),
      capture: (...args) => {
        captures++;
        return runLocalPreviewCapture(...args);
      },
    });
    t.after(() => preview.close());
    const result = await runAgent({
      model,
      messages: [new HumanMessage({ id: 'local', content: question })],
      reasoningUserText: question,
      reasoningAdmissionId: 'local',
      reasoningContext: { hasSourceFiles: true, hasDesign: true },
      resolveImage: preview.resolveImage,
      instructions: '核对变更。',
      maxTurns: 3,
      contextBudgetTokens: 100000,
      signal,
      assertLease: async () => {},
      tools: {
        ...tools,
        edit: async (...args) => {
          const r = await tools.edit(...args);
          preview.changed();
          return r;
        },
        rules: async (...args) => {
          checks++;
          return tools.rules(...args);
        },
        preview: preview.tools,
      },
    });
    assert.equal(result.acceptance?.status, 'passed', result.output);
    assert.equal(result.acceptance.metrics.acceptance.modelCalls, 0);
    assert.equal(captures, 1);
    assert.equal(checks, 1);
    assert.equal(requests, 1);
    assert.equal(await tools.localRulesPassed(file), true);
  },
);

test('补审材料必须来自当前范围的冻结规则和设计缓存，不能通过报告拷贝重建', async () => {
  const { reviewEvidence } = await import('../src/functions/d2c/run/ruleScan/reviewEvidence');
  const data = {
    ...base,
    cache: {
      _depth: null,
      node: {
        id: '1:2',
        name: 'sub-art',
        type: 'FRAME',
        children: [
          { id: '1:3', name: 'img-declared', type: 'VECTOR', strokes: [{ type: 'SOLID' }] },
          { id: '1:4', name: 'path', type: 'VECTOR', vectorPaths: [{ data: 'M0 0 L1 1' }] },
        ],
      },
    },
  };
  const result = scanDesignRules(data);
  const before = JSON.stringify(result);
  const evidence = reviewEvidence(result);
  assert.match(evidence, /M0 0 L1 1/);
  assert.match(evidence, /"explicit-image","no-path-data","stroke:SOLID"/);
  assert.match(evidence, /R11 - mask-vector-css-able/);
  assert.ok(result.pending.length);
  assert.equal(JSON.stringify(result), before);
  assert.equal(reviewEvidence(JSON.parse(before)), '');
  const rule = 'R11-mask-vector-css-able.md';
  assert.equal(
    reviewEvidence(
      scanDesignRules({ ...data, ruleSources: { ...rules, [rule]: rules[rule] + ' changed' } }),
    ),
    '',
  );
});
