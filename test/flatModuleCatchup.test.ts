import './helpers/projectFixture';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { planFlatUpdate } from '../src/functions/d2c/run/flatEntry';
import { ToolIssue } from '../src/functions/d2c/run/toolFeedback';

const blockPath = 'pages/demo/blocks/list/index.tsx';
const pagePath = 'pages/demo/index.tsx';
const data = "const ROWS = [{id:'a'}, {id:'b'}];";
const helper = 'const pick = (id: string) => ROWS.find(r => r.id === id)?.id;';
const oldTree = '<section data-node-id="root">{ROWS.map(row => <b>{row.id}</b>)}</section>';
const newTree =
  '<section data-node-id="root">\n{/* local note */}\n{ROWS.map(row => <b data-node-id={pick(row.id)}>{row.id} OK</b>)}\n</section>';
const oldBlock =
  "const ROWS = [{id:'a'}];\nexport default function List(){return " + oldTree + ';}';
const desired = data + '\n' + helper + '\nexport default function List(){return ' + newTree + ';}';
const marker = '{/* --- block: sub-list --- */}';
const page =
  data +
  '\n' +
  helper +
  '\nexport default function Page(){return <main>Independent' +
  marker +
  newTree.replace('/* local note */', '/* page note */') +
  '</main>;}';
const conflict = (error: unknown) =>
  error instanceof ToolIssue && error.feedback.code === 'EDIT_MATCH_INVALID';

async function fixture(t: test.TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flat-module-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.dirname(path.join(root, blockPath)), { recursive: true });
  await fs.writeFile(path.join(root, blockPath), oldBlock);
  return async (current: string, requested = desired) => {
    await fs.writeFile(path.join(root, pagePath), current);
    return planFlatUpdate(root, blockPath, requested);
  };
}

test('the whole updated subtree, its private data and its selector already exist in the marked page', async (t) => {
  const plan = await fixture(t);
  const result = await plan(page);
  assert.ok(result);
  assert.deepEqual(result.page, { path: pagePath, previous: page, content: page });
  assert.deepEqual(result.block, { path: blockPath, previous: oldBlock, content: desired });
});

test('a partial page or ambiguous ownership never advances the block', async (t) => {
  const plan = await fixture(t);
  for (const current of [
    page.replace(data, "const ROWS = [{id:'a'}];"),
    page.replace(helper, helper.replace('===', '!==')),
    page.replace('{row.id} OK', '{row.id}OK'),
    page.replace('data-node-id={pick(row.id)}', 'data-node-id={row.id}'),
    page.replace('/* page note */', '/* --- block: nested --- */'),
    page.replace(marker, ''),
    page.replace(marker, marker + newTree),
    page.replace('const pick', 'export const pick'),
    page.replace('Independent', '{ROWS.length}'),
    page + '\nconst other = pick;',
    page.replace('function Page()', 'function Page(ROWS: any)'),
    page.replace('export default function Page', 'const ROWS=[]; export default function Page'),
  ])
    await assert.rejects(plan(current), conflict);
});

test('even matching JSX cannot authorize a changed external binding, side effect, or unrelated module edit', async (t) => {
  const plan = await fixture(t);
  const both = (text: string, replacement: string) =>
    [page.replace(text, replacement), desired.replace(text, replacement)] as const;
  for (const [current, requested] of [
    both('pick(row.id)', 'external(row.id)'),
    both('r.id === id', 'other.matches(id)'),
    both(data, 'const ROWS = loadRows();'),
    [page, "import './other';\n" + desired],
    [page, desired.replace('export default', 'sideEffect();\nexport default')],
    [page, desired.replace('const pick', 'const UNUSED = 1;\nconst pick')],
    [page, desired.replace('/* local note */', '/* @jsx pragma */')],
    [page.replace(data, data + '\nconst unused = ROWS;'), desired],
  ])
    await assert.rejects(plan(current, requested), conflict);
});
