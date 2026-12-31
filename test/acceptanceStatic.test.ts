import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  analyzeAcceptanceScope as analyze,
  analyzeAcceptanceScopeAsync as analyzeAsync,
} from '../src/functions/d2c/run/agent/acceptanceScope';

const entry = 'src/index.tsx';
const page = (content: string) => ({ path: entry, content });
const original = page('export const load = () => null;');
const connected = page('export const load = () => import("./plugin");');
const plugin = (content: string) => ({ path: 'src/plugin.js', content: content + '\nexport {};' });
const protectedCall = "if (typeof canvas.dispose === 'function') { canvas.dispose(); }";
const implementation = 'const canvas = document.createElement("canvas");\n' + protectedCall;
const guarded = plugin(implementation);
const digest = (file: typeof guarded) => ({
  path: file.path,
  sha256: createHash('sha256').update(file.content).digest('hex'),
});

test('工作线程按摘要还原未改 JS，新增动态依赖的能力检测和受保护调用保留为历史提示', async () => {
  const result = await analyzeAsync({
    baseline: [original, digest(guarded)],
    files: [connected, guarded],
  });
  assert.equal(result.status, 'checked', JSON.stringify(result.diagnostics));
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(
    result.historicalDiagnostics?.map((d) => [d.path, d.code, d.line]),
    [
      [guarded.path, 'TS2339', 2],
      [guarded.path, 'TS2339', 2],
    ],
  );
});

test('支持先判空的函数检测，检测后再执行其他条件时不推断调用安全', () => {
  const module = plugin(`
    const ref = document.querySelector('div');
    if (ref && (typeof ref.release === 'function')) ref.release();
    'function' === typeof ref?.dispose ? ref.dispose() : null;
    if (typeof ref.clear === 'function' && confirm()) ref.clear();
    if (typeof ref.reset === 'function') ref.reset();
  `);
  const result = analyze({ baseline: [original, module], files: [connected, module] });
  assert.equal(result.status, 'failed');
  assert.deepEqual(
    result.historicalDiagnostics?.map((d) => d.line),
    [3, 3, 4, 4],
  );
  assert.deepEqual(
    result.diagnostics.map((d) => [d.line, d.code]),
    [
      [5, 'TS2339'],
      [5, 'TS2339'],
      [6, 'TS2551'],
      [6, 'TS2551'],
    ],
  );
});

test('新接入依赖按具体位置核对，未保护的同名调用、其他类型错误和缺失依赖仍阻断', () => {
  const module = plugin(implementation + '\ncanvas.dispose();\nother();\nimport "./missing";');
  const result = analyze({ baseline: [original, module], files: [connected, module] });
  assert.equal(result.status, 'failed');
  assert.deepEqual(
    result.diagnostics.map((d) => [d.code, d.line]),
    [
      ['MODULE_NOT_FOUND', 5],
      ['TS2339', 3],
      ['TS2304', 4],
    ],
  );
  assert.equal(result.historicalDiagnostics?.length, 2);
});

test('错误接收者、非函数检查、插入写入、异步回调与取反分支均不能证明调用受保护', () => {
  const module = plugin(`
    const a = new Date(), b = new Date();
    if (typeof a.stop === 'function') b.stop();
    if (a.stop) a.stop();
    if (typeof a.stop === 'function') { a.stop = null; a.stop(); }
    if (typeof a.stop === 'function') setTimeout(() => a.stop(), 0);
    if (typeof a.stop !== 'function') a.stop();
    typeof a.stop === 'function' || a.stop();
    typeof a.stop === 'function' && a.start();
    typeof getDate().stop === 'function' && getDate().stop();
    function getDate() {return new Date();}
  `);
  const result = analyze({ baseline: [original, module], files: [connected, module] });
  assert.equal(result.status, 'failed');
  assert.equal(result.historicalDiagnostics, undefined);
  assert.deepEqual([...new Set(result.diagnostics.map((d) => d.line))], [3, 4, 5, 6, 7, 8, 9, 10]);
});

test('新增、修改、缺旧正文和仅有本轮写入路径都不能把错误视为历史', () => {
  const files = [connected, guarded];
  for (const input of [
    { baseline: [original] },
    { baseline: [original, plugin(implementation + '\n')] },
    { baseline: [digest(original), digest(guarded)] },
    { changed: [entry] },
  ]) {
    const result = analyze({ ...input, files });
    assert.equal(result.status, 'failed');
    assert.equal(result.diagnostics[0].code, 'TS2339');
    assert.equal(result.historicalDiagnostics, undefined);
  }
});

test('反向受影响的使用方即使保留同位置同码诊断也不豁免', () => {
  const module = plugin(`import { canvas } from "./source";\n${protectedCall}`);
  const source = (value: string) => ({
    path: 'src/source.ts',
    content: 'export const canvas = ' + value + ';',
  });
  for (const value of ['new Date(1)', 'new Map()']) {
    const result = analyze({
      baseline: [connected, module, source('new Date()')],
      files: [connected, module, source(value)],
    });
    assert.equal(result.status, 'failed');
    assert.deepEqual(result.affectedEntries, [entry]);
    assert.equal(result.diagnostics[0].path, module.path);
    assert.equal(result.historicalDiagnostics, undefined);
  }
});

test('基线按旧导入解析依赖，当前才出现的同位置错误不可放行', () => {
  const extension = {
    path: 'src/extensions.ts',
    content: 'declare global { interface HTMLCanvasElement { dispose(): void } } export {};',
  };
  const result = analyze({
    baseline: [page('import "./extensions";'), extension, guarded],
    files: [connected, extension, guarded],
  });
  assert.equal(result.status, 'failed');
  assert.deepEqual(
    result.diagnostics.map((d) => d.code),
    ['TS2339', 'TS2339'],
  );
  assert.equal(result.historicalDiagnostics, undefined);
});

test('纯文案保留无关依赖的旧类型提示，新增执行路径再次阻断', () => {
  const module = plugin('export const run = () => new Date().missing();');
  const before = page(
    'import {run} from "./plugin"; export const view = <div data-node-id="n">old</div>;',
  );
  const after = page(before.content.replace('old', 'new'));
  const baseline = [before, module];
  const copy = analyze({ baseline, files: [after, module] });
  assert.equal(copy.status, 'checked');
  assert.equal(copy.historicalDiagnostics?.[0].code, 'TS2339');
  const activated = analyze({ baseline, files: [page(after.content + 'run();'), module] });
  assert.equal(activated.status, 'failed');
  assert.equal(activated.diagnostics[0].path, module.path);
});

test('历史提示独立限量，不能挤掉后面的新错误', () => {
  const module = plugin(
    'const x = new Date();\n' + "typeof x.stop === 'function' && x.stop();\n".repeat(20),
  );
  const result = analyze({
    baseline: [original, module],
    files: [page(connected.content + 'const wrong:number="x";'), module],
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.historicalDiagnostics?.length, 32);
  assert.deepEqual(
    result.diagnostics.map((d) => d.code),
    ['TS2322'],
  );
});
