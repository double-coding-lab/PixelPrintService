import './helpers/projectFixture';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { planFlatUpdate } from '../src/functions/d2c/run/flatEntry';
import { ToolIssue } from '../src/functions/d2c/run/toolFeedback';

const block = 'pages/home/blocks/offers/index.tsx';
const page = 'pages/home/index.tsx';
const first = '<span className="state" data-node-id="library/a">\n    Available\n  </span>';
const second = '<span className="state" data-node-id="library/b">Sold</span>';
const view =
  '<section data-node-id="offers">{rows.map(row => <article data-node-id="offer">' +
  '{row.active ? ' +
  first +
  ' : ' +
  second +
  '}</article>)}</section>';
const source = 'export default () => ' + view;
const entry =
  'export default () => <main>' +
  view
    .replace('{row.active', '{/* page note */}{row.active')
    .replace('    Available', '          Available') +
  '</main>';
const clearIds = (text: string) => text.replace(/ data-node-id="library\/[ab]"/g, '');
const conflict = (error: unknown) =>
  error instanceof ToolIssue && error.feedback.code === 'EDIT_MATCH_INVALID';

async function setup(t: test.TestContext, original = source) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flat-labels-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.dirname(path.join(root, block)), { recursive: true });
  await fs.writeFile(path.join(root, block), original);
  return async (current: string, desired: string) => {
    await fs.writeFile(path.join(root, page), current);
    return planFlatUpdate(root, block, desired);
  };
}

test('literal evidence cleanup preserves the exact page bytes outside the attributes, including page-first edits', async (t) => {
  const plan = await setup(t);
  for (const current of [entry, entry.replace(' data-node-id="library/a"', ''), clearIds(entry)]) {
    const desired = clearIds(source).replace('\n    Available\n  ', 'Available');
    const result = await plan(current, desired);
    assert.equal(result?.block.content, desired);
    assert.equal(result.page.previous, current);
    assert.equal(result.page.content, clearIds(entry));
  }
});

test('restoring confirmed bindings already present in the page only advances the block', async (t) => {
  const plan = await setup(t, clearIds(source));
  const result = await plan(entry, source);
  assert.equal(result?.page.content, entry);
  assert.equal(result.block.content, source);
  await assert.rejects(plan(clearIds(entry), source), conflict);
});

test('a third binding, ambiguous label, or changed owning subtree cannot receive an evidence edit', async (t) => {
  const plan = await setup(t);
  const desired = clearIds(source);
  for (const current of [
    entry.replace('library/a', 'manual'),
    entry.replace('Available', 'Reserved'),
    entry.replace('data-node-id="offer"', 'data-node-id="another-section"'),
    entry.replace('</article>', '<span className="state">Sold</span></article>'),
    entry.replace(second, second.replace('library/b', 'library/a')),
    entry.replace(
      'className="state" data-node-id="library/a"',
      'className="state" {...manual} data-node-id="library/a"',
    ),
  ])
    await assert.rejects(plan(current, desired), conflict);
});

test('metadata fallback cannot carry mixed data, text, layout, or executable edits', async (t) => {
  const plan = await setup(t);
  for (const mixed of [
    clearIds(source).replace('row.active', 'row.disabled'),
    clearIds(source).replace('    Available', '    {privateLabel}'),
    clearIds(source).replace('Sold', ' Sold'),
    clearIds(source).replace('className="state"', 'className="state" onClick={handle}'),
    clearIds(source).replace('rows.map', 'otherRows.map'),
    '// edited module\n' + clearIds(source),
  ])
    await assert.rejects(plan(entry, mixed), conflict);
});
