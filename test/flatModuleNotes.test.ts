import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { planFlatUpdate } from '../src/functions/d2c/run/flatEntry';
import { editFileFragments } from '../src/functions/d2c/run/editFile';
import { ToolIssue } from '../src/functions/d2c/run/toolFeedback';

const block = 'pages/demo/blocks/list/index.tsx';
const page = 'pages/demo/index.tsx';
const oldData = "['A', 'B']";
const newData = "['B', 'A', 'C']";
const header = '/* Inventory module. */';
const source = `${header}
import './index.scss';
// Ordered data.
const ROWS = ${oldData};
export default function List() { return <section data-node-id="list">
{/* Two rows. */}
{ROWS.map(row => <b>{row}</b>)}
</section>; }
`;
const desired = source
  .replace(header, '/* Inventory module.\n * Updated explanation.\n */')
  .replace('// Ordered data.', '// New order.\n// Keep the display order.')
  .replace(oldData, newData)
  .replace('/* Two rows. */', '/* Three rows. */');
const entry = `/* Page annotations stay unchanged. */
const ROWS = ${oldData};
export default function Page() { return <main>Manual edit
{/* --- block: sub-list --- */}
<section data-node-id="list" className="manual-layout">
{/* Independent page note. */}
{ROWS.map(row => <b>{row}</b>)}
</section></main>; }
`;
const conflict = (e: unknown) => e instanceof ToolIssue && e.feedback.code === 'EDIT_MATCH_INVALID';

/** Fixtures contain invented source; real failure payloads remain in private local exports. */
async function fixture(t: test.TestContext, before = source) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flat-module-notes-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.dirname(path.join(root, block)), { recursive: true });
  await fs.writeFile(path.join(root, block), before);
  return async (current: string, next: string) => {
    await fs.writeFile(path.join(root, page), current);
    try {
      return await planFlatUpdate(root, block, next);
    } finally {
      assert.equal(await fs.readFile(path.join(root, block), 'utf8'), before);
      assert.equal(await fs.readFile(path.join(root, page), 'utf8'), current);
    }
  };
}

test('one private array update may include ordinary module, declaration and JSX notes', async (t) => {
  const plan = await fixture(t);
  const result = await plan(entry, desired);
  assert.equal(result?.page.content, entry.replace(oldData, newData));
  assert.equal(result.block.content, desired);
  // Page-first catch-up still returns a pair and leaves every page byte intact.
  const current = entry.replace(oldData, newData);
  assert.equal((await plan(current, desired))?.page.content, current);
});

test('ordinary render notes retain the existing source-matched edit path', async (t) => {
  const plan = await fixture(t);
  const root = source.slice(source.indexOf('<section'), source.indexOf('</section>') + 10);
  const current = `const ROWS = ${oldData};
export default () => <main>{/* --- block: sub-list --- */}${root}</main>;`;
  const next = source.replace('/* Two rows. */', '/* Updated render explanation. */');
  const result = await plan(current, next);
  assert.equal(result?.block.content, next);
  assert.equal(result.page.content, current.replace('Two rows.', 'Updated render explanation.'));
});

test('a header plus array edit still rejects a third page value', async (t) => {
  const plan = await fixture(t);
  await assert.rejects(plan(entry.replace(oldData, "['Manual']"), desired), conflict);
});

test('comments never authorize shared data, deleted declarations, directives or runtime edits', async (t) => {
  const plan = await fixture(t);
  for (const [current, next] of [
    [entry.replace('Manual edit', '{ROWS.length}'), desired],
    [entry.replace(oldData, "['Manual']"), desired],
    [entry, desired.replace('Updated explanation.', '@jsxRuntime automatic')],
    [entry, desired.replace('Updated explanation.', '@ts-nocheck')],
    [entry, desired.replace('Three rows.', '--- block: sub-other ---')],
    [entry, desired.replace("import './index.scss';", "import './other.scss';")],
    [entry, desired.replace('return <section', 'sideEffect(); return <section')],
    [entry, desired.replace('<b>{row}</b>', '<b>{row} changed</b>')],
    [entry, desired.replace('const ROWS', 'export const ROWS')],
    [entry, desired.replace('const ROWS = ' + newData + ';', '')],
  ])
    await assert.rejects(plan(current, next), conflict);
});

test('unprovable module edits advise exact initialization changes and preserving notes', async (t) => {
  const plan = await fixture(t);
  await assert.rejects(plan(entry.replace('Manual edit', '{ROWS.length}'), desired), (e) => {
    assert.ok(e instanceof ToolIssue);
    assert.match(e.feedback.detail!, /read_file/);
    assert.ok(e.feedback.detail!.includes(block));
    assert.ok(e.feedback.detail!.includes(page));
    assert.match(e.feedback.detail!, /初始化值/);
    assert.match(e.feedback.detail!, /不要删除页面仍引用的常量/);
    return true;
  });
});

const replayRoot = process.env.FLAT_FAILURE_REPLAY_ROOT;
for (const seq of [130, 150, 174, 181, 265, 284]) {
  test('private actual failure replay seq ' + seq, { skip: !replayRoot }, async (t) => {
    const local = path.join(replayRoot!, 'seq-' + seq);
    const args = JSON.parse(await fs.readFile(path.join(local, 'request.json'), 'utf8'));
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'actual-flat-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.cp(path.join(local, 'pages'), path.join(root, 'pages'), { recursive: true });
    const before = await fs.readFile(path.join(root, args.path), 'utf8');
    const hash = createHash('sha256').update(before).digest('hex');
    const fragments = args.edits ?? [{ oldText: args.oldText, newText: args.newText }];
    if (seq === 265 || seq === 284) {
      assert.throws(() => editFileFragments(args.path, before, fragments, hash), conflict);
      return;
    }
    const next = editFileFragments(args.path, before, fragments, hash);
    if (seq === 174 || seq === 181) {
      await assert.rejects(planFlatUpdate(root, args.path, next), conflict);
      return;
    }
    const result = await planFlatUpdate(root, args.path, next);
    assert.ok(result);
    assert.equal(result.block.previous, before);
    assert.equal(result.block.content, next);
    assert.equal(result.page.path, 'pages/home/index.tsx');
    if (seq === 130) assert.notEqual(result.page.previous, result.page.content);
    else assert.equal(result.page.previous, result.page.content);
    assert.equal(await fs.readFile(path.join(root, args.path), 'utf8'), before);
  });
}
