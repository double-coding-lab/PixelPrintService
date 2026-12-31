import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createGenerationTools } from '../src/functions/d2c/run/tools';
import { provePageScope } from '../src/functions/d2c/run/ruleScan/pageScope';
import { nativeScanReport } from '../src/functions/d2c/run/ruleScan/report';
import { completeCopyCheck } from '../src/functions/d2c/run/ruleScan/copyEdit';
import { toolTimingFields, withToolTiming } from '../src/functions/d2c/run/toolTiming';

const page = 'pages/example';
const file = page + '/index.tsx';
const report = page + '/rule-hits.json';
const rootFile = '.d2c-cache/mock/nodes/1_1.json';
const code = `export default () => <div data-node-id="3:1"><span data-node-id="3:2">{active ? 'open' : 'closed'}</span></div>`;
const label = { id: '3:2', type: 'TEXT', name: 'label', characters: 'open' };
const frame = { id: '3:1', type: 'FRAME', name: 'detail', children: [label] };
const other = { ...frame, id: '2:1', children: [{ ...label, id: '2:2' }] };
const canvas = { _depth: null, node: { id: '1:1', type: 'CANVAS', children: [other, frame] } };

test('独立画板由入口和全部真实 JSX 属性证明，不能从局部组件、注释、动态属性或跨页标记猜根', async () => {
  const prove = (entry: string, cache = canvas, files: Record<string, string> = {}) => {
    const sources = { [file]: entry, ...files };
    return provePageScope(page, cache, Object.keys(sources), async (name) => sources[name]);
  };
  assert.equal((await prove(code))?.root, frame.id);
  assert.equal((await prove(code.replace('3:1', '2:1').replace('3:2', '2:2')))?.root, other.id);
  for (const bad of [
    code.replace('3:2', '2:2'),
    code.replace('3:2', '9:9'),
    code.replace('"3:2"', '{value}'),
    code.replace('<div ', '<div {...props} '),
    '// ' + code,
    code.replace(' data-node-id="3:1"', ''),
    code.replace('</div>', ''),
  ])
    assert.equal(await prove(bad), undefined, bad);
  for (const name of ['App.jsx', 'blocks/row/index.tsx', 'extra.tsx'])
    assert.equal(
      await prove(code, canvas, { [page + '/' + name]: 'const x=<span data-node-id="2:2" />' }),
      undefined,
    );
  for (const children of [
    [frame, frame],
    [{ ...other, children: [label] }, frame],
    [{ ...frame, type: 'GROUP' }],
    [{ ...frame, visible: false }],
  ])
    assert.equal(await prove(code, { ...canvas, node: { ...canvas.node, children } }), undefined);
});

/** 恢复稳定源码、同构兄弟画板和陈旧分片，运行项目原始冻结脚本。 */
async function runtime(t: TestContext, stable: Map<string, string>) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'page-rules-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const workspace = path.join(directory, 'workspace');
  const config = {
    unit: { scale: 1 },
    merge: { mode: 'flat' },
    slice: { confirmBeforeContinue: false },
  };
  for (const [name, text] of [...stable, ['pp-d2c.config.json', JSON.stringify(config)]]) {
    const dest = path.join(workspace, name);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, text);
  }
  const { tools } = await createGenerationTools({
    restored: {
      directory,
      workspace,
      resources: path.resolve('pixelprint'),
      skill: '',
      skillFile: '',
      configHash: 'config',
      bundleHash: 'bundle',
      dispose: async () => {},
    },
    target: 'h5',
    trackLocalEditEvidence: true,
    copyRequest: { before: 'open', after: 'start' },
    figmaUrl: 'https://www.figma.com/design/mock/Example?node-id=1-1',
    proxyUrl: 'http://unused.test:8080',
    allowedHosts: [],
    textFileBytes: 1_000_000,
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
    save: async (name, text) => {
      stable.set(name, text);
    },
  });
  return tools;
}

function files(source = code) {
  return new Map([
    [file, source],
    [rootFile, JSON.stringify(canvas)],
    [
      '.d2c-cache/mock/nodes/3_1.json',
      JSON.stringify({ _depth: null, node: { ...frame, children: [{ ...label, id: '3:8' }] } }),
    ],
    [page + '/assets.txt', 'no assets'],
  ]);
}

test('同构画板独立验收，三元静态文案只改一个分支复用报告，实际 merge 覆盖 19 条规则', async (t) => {
  const stable = files();
  const initial = await runtime(t, stable);
  const scan = await initial.scanRules(report);
  const context = scan.report.context as Record<string, unknown>;
  assert.equal(context.rootNodeId, frame.id);
  assert.deepEqual(context.scope_nodeIds, ['3:1', '3:2']);
  assert.deepEqual(context.exclusions, []);
  assert.equal(scan.pending.length, 0);
  stable.set(report, nativeScanReport(scan));
  const tools = await runtime(t, stable);
  await tools.write(file, code.replace('open', 'start'));
  const result = await withToolTiming('check_rules', 'page', async () => {
    const output = await tools.rules(page, 'merge');
    return { output, timing: toolTimingFields('check_rules', 'page').timing };
  });
  assert.ok(completeCopyCheck(result.output, 'h5'), result.output);
  assert.equal(result.timing?.ruleReuse, 'reused');
  assert.equal(await tools.localCopyEvidence?.(file), undefined);
  assert.equal((await tools.scanRules(report, '1:1')).fingerprint, scan.fingerprint);
  assert.equal(stable.get(rootFile), JSON.stringify(canvas));
});

test('目标画板缺字仍失败，历史报告与当前源码冲突时不能裁掉真实页面', async (t) => {
  const stable = files('export default () => <div data-node-id="3:1"/>');
  const initial = await runtime(t, stable);
  stable.set(report, nativeScanReport(await initial.scanRules(report)));
  const tools = await runtime(t, stable);
  const result = JSON.parse(await tools.rules(page, 'merge'));
  const issues = JSON.parse(result.report).violations;
  assert.ok(
    issues.some((i: { nodeId: string }) => i.nodeId === '3:2'),
    result.report,
  );
  assert.ok(
    !issues.some((i: { nodeId: string }) => ['2:2', '3:8'].includes(i.nodeId)),
    result.report,
  );
  for (const source of [
    code.replaceAll('3:', '2:'),
    code.replace('3:2', '2:2'),
    'export default () => <div/>',
  ]) {
    stable.set(file, source);
    const runtimeTools = await runtime(t, stable);
    const failure = JSON.parse(await runtimeTools.rules(page, 'merge'));
    assert.equal(failure.code, 'RULES_FAILED');
    assert.equal(failure.nativeScanDiagnostic.rootNodeId, source.includes('2:1') ? '2:1' : '1:1');
  }
});

test('即使画板和子节点整体平移，也不能凭相同归属或文案改动复用旧指纹', async (t) => {
  const stable = files();
  function translated(x: number) {
    const box = { x, y: 20, width: 100, height: 20 };
    const moved = {
      ...frame,
      absoluteBoundingBox: box,
      children: [{ ...label, absoluteBoundingBox: box }],
    };
    return JSON.stringify({ ...canvas, node: { ...canvas.node, children: [other, moved] } });
  }
  stable.set(rootFile, translated(10));
  const initial = await runtime(t, stable);
  const old = nativeScanReport(await initial.scanRules(report));
  stable.set(report, old);
  stable.set(rootFile, translated(30));
  const tools = await runtime(t, stable);
  await tools.write(file, code.replace('open', 'start'));
  const result = JSON.parse(await tools.rules(page, 'merge'));
  assert.equal(result.code, 'RULES_FAILED');
  assert.equal(result.nativeScanDiagnostic.rootNodeId, frame.id);
  assert.equal(result.nativeScanDiagnostic.fingerprintMatched, false);
  assert.equal(stable.get(report), old);
});
