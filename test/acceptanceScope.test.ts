import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  analyzeAcceptanceScope as analyze,
  analyzeAcceptanceScopeAsync as analyzeAsync,
} from '../src/functions/d2c/run/agent/acceptanceScope';

const page = 'src/pages/home/index.tsx';
const file = (path: string, content: string) => ({ path, content });
const sha = (content: string) => createHash('sha256').update(content).digest('hex');
const pageFile = (content: string) => file(page, content);

test('按保存前后正文比较，定位文案节点、差异范围和实际入口', () => {
  const before = pageFile('export const Page = () => (\n<div data-node-id="1:2">旧文案</div>\n);');
  const after = pageFile(before.content.replace('旧文案', '新文案'));
  const input = { files: [after], baseline: [before] };
  const scope = analyze(input);
  assert.equal(scope.status, 'checked');
  assert.deepEqual(scope.changes, [
    {
      path: page,
      kind: 'modified',
      category: 'copy',
      lines: { start: 2, beforeEnd: 2, afterEnd: 2 },
      nodeIds: ['1:2'],
    },
  ]);
  assert.deepEqual(scope.affectedEntries, [page]);
  assert.equal(
    analyze({
      ...input,
      baseline: [{ path: page, sha256: sha(after.content) }],
      changed: new Set([page]),
    }).status,
    'unchanged',
  );
  const changed = analyze({ ...input, baseline: [{ path: page, sha256: sha(before.content) }] });
  assert.equal(changed.changes[0].category, 'script');
  assert.equal(changed.changes[0].lines, undefined);
});

test('别名、目录入口、类型导出和循环依赖反向传播，不污染无关页面', () => {
  const files = [
    file(
      'src/lib/model.ts',
      'import type {Alias} from "./index"; export type Model = {title:number}; export type Ref = Alias;',
    ),
    file('src/lib/index.ts', 'export type {Model} from "./model.js"; export type Alias = string;'),
    pageFile('import type { Model } from "@/lib";\nconst item: Model = {title: "wrong"};'),
    file('src/pages/other/index.tsx', 'const unrelated: string = 123;'),
  ];
  const scope = analyze({ files, changed: ['src/lib/model.ts'] });
  assert.equal(scope.status, 'failed');
  assert.deepEqual(scope.affectedFiles, ['src/lib/index.ts', 'src/lib/model.ts', page]);
  assert.deepEqual(scope.affectedEntries, [page]);
  assert.deepEqual(
    scope.diagnostics.map((d) => [d.kind, d.code, d.path, d.line]),
    [['type', 'TS2322', page, 2]],
  );
});

test('合法外部包、资源和样式不报缺包，样式局部文件及图片变化传到使用页面', () => {
  const files = [
    pageFile(
      'import React from "react"; import {View} from "react-native"; import pic from "./pic.png?url"; import styles from "./x.module.scss"; export const Page: React.FC = () => <View style={styles.card} />;',
    ),
    file('src/pages/home/x.module.scss', '@use "./colors"; .card{background:url("./pic.png")}'),
    file('src/pages/home/_colors.scss', '$color: red;'),
    { path: 'src/pages/home/pic.png', sha256: sha('img') },
    file('src/pages/about/index.jsx', 'export const lazy = () => import("../home");'),
    file('src/pages/debug/index.jsx', 'const home = require("../home/index");'),
  ];
  const scope = analyze({ files, changed: ['src/pages/home/_colors.scss'] });
  assert.deepEqual(scope.diagnostics, []);
  assert.equal(scope.status, 'checked');
  assert.deepEqual(scope.externalDependencies, ['react', 'react-native']);
  assert.deepEqual(scope.affectedEntries, [
    'src/pages/about/index.jsx',
    'src/pages/debug/index.jsx',
    page,
  ]);
  assert.ok(!scope.affectedFiles.includes('src/pages/home/pic.png'));
  assert.ok(
    analyze({ files, changed: ['src/pages/home/pic.png'] }).affectedFiles.includes(
      'src/pages/home/x.module.scss',
    ),
  );
});

test('自动 JSX 的 React 类型来自外部模板，保留真实的本地类型错误', () => {
  const input = {
    files: [
      pageFile(
        'import {useState} from "react"; export const Page: React.FC = () => <div/>; const bad:string = 123;',
      ),
    ],
    changed: [page],
  };
  const scope = analyze(input);
  assert.deepEqual(scope.externalDependencies, ['@types/react', 'react']);
  assert.deepEqual(
    scope.diagnostics.map((d) => d.code),
    ['TS2322'],
  );
});

test('删除仍被引用的文件命中导入者，语法和本地缺依赖同时保留', () => {
  const entry = pageFile('import "./gone";\nconst invalid = ;');
  const scope = analyze({
    files: [entry],
    baseline: [entry, file('src/pages/home/gone.ts', 'export const ok=true;')],
  });
  assert.equal(scope.status, 'failed');
  assert.equal(scope.changes[0].kind, 'deleted');
  assert.deepEqual(scope.affectedEntries, [page]);
  assert.deepEqual(
    scope.diagnostics.map((d) => [d.kind, d.line]),
    [
      ['dependency', 1],
      ['syntax', 2],
    ],
  );
});

test('只补齐正向依赖的诊断，不从共享依赖回流到其他页面', () => {
  const common = file('src/common.ts', 'export const s = "x".doesNotExist();');
  const other = file('src/pages/other/index.tsx', 'import "@/common";');
  const scope = analyze({
    files: [pageFile('import "@/common";'), common, other],
    baseline: [common, other],
  });
  assert.equal(scope.changes[0].kind, 'added');
  assert.deepEqual(scope.affectedFiles, [page]);
  assert.deepEqual(scope.checkedFiles, ['src/common.ts', page]);
  assert.equal(scope.diagnostics[0].code, 'TS2339');
});

test('不能用缺失、失效、动态或超预算输入自证通过', () => {
  const files = [pageFile('export const s = 1;')];
  const changed = [page];
  for (const [input, code] of [
    [{ files }, 'NO_BASELINE'],
    [{ files: [{ path: page }], changed }, 'MISSING_CONTENT'],
    [{ files: [{ ...files[0], sha256: sha('stale') }], changed }, 'STALE'],
    [{ files: [...files, ...files], changed }, 'INVALID_PATH'],
    [{ files: [], changed }, 'NO_SOURCE'],
    [
      { files: [pageFile('const load = (path:string) => import(path);')], changed },
      'DYNAMIC_IMPORT',
    ],
    [
      { files: [pageFile('const modules = import.meta.glob("./*.ts");')], changed },
      'DYNAMIC_IMPORT',
    ],
    [{ files: [pageFile('x'.repeat(512001))], changed }, 'LIMIT'],
    [
      { files: Array.from({ length: 257 }, (_, i) => file(i + '.ts', 'export {};')), changed },
      'LIMIT',
    ],
  ] as const) {
    const scope = analyze(input);
    assert.equal(scope.status, 'incomplete');
    assert.equal(scope.diagnostics[0].code, code);
  }
});

test('SCSS 解析异常和 TypeScript 指令留有明确结果', () => {
  const css = file('a.scss', '.invalid {');
  assert.equal(analyze({ files: [css], changed: [css.path] }).diagnostics[0].code, 'STYLE_SYNTAX');
  assert.equal(
    analyze({ files: [pageFile('// @ts-nocheck\nconst bad:string=1;')], changed: [page] }).status,
    'incomplete',
  );
});

test('异步线程给出真实类型错误，限制并发，支持启动前和运行时取消及释放配额', async () => {
  const input = { files: [pageFile('const bad:number="text";')], changed: new Set([page]) };
  const abort = new AbortController();
  const pending = analyzeAsync(input, abort.signal);
  const checked = analyzeAsync(input);
  const busy = await analyzeAsync(input);
  assert.equal(busy.status, 'incomplete');
  assert.equal(busy.diagnostics[0].code, 'WORKER_BUSY');
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(analyzeAsync(input, abort.signal), { name: 'AbortError' });
  const scope = await checked;
  assert.equal(scope.status, 'failed');
  assert.equal(scope.diagnostics[0].code, 'TS2322');
  assert.equal((await analyzeAsync({ files: [], baseline: [] })).status, 'unchanged');
  assert.equal(
    (await analyzeAsync({ files: [pageFile('x'.repeat(3 * 1024 * 1024))], changed: [page] }))
      .diagnostics[0].code,
    'LIMIT',
  );
});
