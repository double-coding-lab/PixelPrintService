import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { nativeImageLoader } from '../src/functions/d2c/lottie/nativeLoader';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRulesWorkspace, mergeRulesReports } from '../src/functions/d2c/run/rulesWorkspace';

const execute = promisify(execFile);
const url = 'https://images.internal/opaque.png';
const local = 'static/page/banner.png';
const images = new Map([[url, local]]);

/** 独立副本只读取本测试临时根，没有模型、数据库或外部服务。 */
async function fixture(t: test.TestContext) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'rules-view-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const workspace = path.join(directory, 'workspace');
  const files: Record<string, string> = {
    'pp-d2c.config.json': '{"unit":{"scale":1}}',
    'pages/page/index.tsx': `<img src="${url}" />`,
    'pages/page/styles.ts': `StyleSheet.create({bg:{backgroundImage:'${url}'}})`,
    'pages/page/index.scss': `.bg { background: url(${url}); }`,
    'pages/page/rule-hits.json': '{"original":true}',
    '.d2c-cache/file/slice-manifest-page.json': '{"original":true}',
    [local]: 'synthetic-image',
  };
  for (const [relative, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(workspace, relative)), { recursive: true });
    await fs.writeFile(path.join(workspace, relative), content);
  }
  const input = {
    workspace,
    directory,
    files: Object.keys(files),
    product: 'pages/page',
    images,
    signal: new AbortController().signal,
  };
  return { directory, workspace, files, input };
}

const moduleFile = 'lottie/demo.js';
const json = JSON.stringify({
  w: 80,
  h: 80,
  ip: 0,
  op: 30,
  fr: 30,
  layers: [],
  assets: [{ id: 'img', e: 1, u: '', p: 'https://img.example.org/embedded.png' }],
});
const digest = createHash('sha256').update(json).digest('hex');
const generated = `// Lottie JSON: https://files.example.org/lottie-permanent/${digest}.json\nexport default ${json};\n`;

test('animation mapping requires an intact generated module and matching archive digest', async (t) => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.workspace, 'lottie'));
  for (const source of [generated, generated + nativeImageLoader]) {
    await fs.writeFile(path.join(f.workspace, moduleFile), source);
    const view = await createRulesWorkspace({ ...f.input, files: [moduleFile], images: new Map() });
    t.after(view.dispose);
    assert.equal(view.references, 1);
  }
  for (const source of [
    generated.replace('embedded', 'changed'),
    generated + 'alert(1)',
    generated.replace('lottie-permanent', 'other'),
  ]) {
    await fs.writeFile(path.join(f.workspace, moduleFile), source);
    const view = await createRulesWorkspace({ ...f.input, files: [moduleFile], images: new Map() });
    t.after(view.dispose);
    assert.equal(view.references, 0);
    assert.equal(await fs.readFile(path.join(view.directory, moduleFile), 'utf8'), source);
  }
});

/** 用实际固定H5/RN脚本验证误报，不替换规则、过滤其他错误或发起网络。 */
for (const target of ['pp-d2c', 'pp-d2c-rn']) {
  test(`${target}真实检查器：CDN误报可消除，但缺Rule-Scan仍失败`, async (t) => {
    const f = await fixture(t);
    const cacheDir = path.join(f.workspace, '.d2c-cache/file/nodes');
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(
      path.join(cacheDir, '1_2.json'),
      JSON.stringify({
        _depth: null,
        node: {
          id: '1:2',
          name: 'page',
          type: 'FRAME',
          absoluteBoundingBox: { x: 0, y: 0, width: 375, height: 100 },
          children: [],
        },
      }),
    );
    const manifest = {
      themes: [
        { slug: 'page', confirmed: true, entries: [{ filename: 'banner.png', filepath: local }] },
      ],
    };
    await fs.writeFile(
      path.join(f.workspace, '.d2c-cache/file/slice-manifest-page.json'),
      JSON.stringify(manifest),
    );
    await fs.rm(path.join(f.workspace, 'pages/page/rule-hits.json'));
    const files = [
      ...f.input.files.filter((p) => !p.endsWith('rule-hits.json')),
      '.d2c-cache/file/nodes/1_2.json',
    ];
    files.push(moduleFile);
    await fs.mkdir(path.join(f.workspace, 'lottie'));
    await fs.writeFile(path.join(f.workspace, moduleFile), generated);
    await fs.appendFile(
      path.join(f.workspace, 'pages/page/index.tsx'),
      "\nimport anim from '../../lottie/demo.js';",
    );
    const view = await createRulesWorkspace({ ...f.input, files });
    t.after(view.dispose);
    const script = path.resolve(`pixelprint/templates/skills/${target}/bin/check-rules.mjs`);
    const check = async (root: string, product: string) => {
      try {
        return (
          await execute(process.execPath, [script, '--merge', product, '--cache-key', 'file'], {
            cwd: root,
          })
        ).stdout;
      } catch (error) {
        const e = error as { code: number; stdout: string };
        assert.equal(e.code, 1);
        return e.stdout;
      }
    };
    const original = await check(
      f.workspace,
      await fs.realpath(path.join(f.workspace, 'pages/page')),
    );
    const mapped = await check(view.directory, view.product);
    // H5 跟进入口导入的 JS，RN 的对账只读取页面 JSX 和样式。
    if (target === 'pp-d2c') assert.match(original, /embedded\.png/);
    else assert.doesNotMatch(original, /embedded\.png/);
    assert.doesNotMatch(
      await fs.readFile(path.join(view.directory, moduleFile), 'utf8'),
      /embedded\.png/,
    );
    assert.equal(await fs.readFile(path.join(f.workspace, moduleFile), 'utf8'), generated);
    await fs.appendFile(
      path.join(view.product, 'index.tsx'),
      '\nconst other="https://img.example.org/embedded.png";',
    );
    assert.match(await check(view.directory, view.product), /embedded\.png/);
    assert.ok(
      JSON.parse(original).violations.some((v: { rule: string }) => v.rule === 'IMG-reconcile'),
    );
    assert.ok(
      !JSON.parse(mapped).violations.some((v: { rule: string }) => v.rule === 'IMG-reconcile'),
    );
    const merged = mergeRulesReports(
      original,
      mapped.replaceAll(view.directory, view.workspace),
      view.references,
    );
    assert.equal(merged.ok, false);
    assert.ok(merged.failed.includes('GATE-rule-hits'));
    assert.equal(
      merged.violations.filter((v: { rule: string }) => v.rule === 'GATE-rule-hits').length,
      1,
    );
  });
}
