import './helpers/projectFixture';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { planFlatUpdate } from '../src/functions/d2c/run/flatEntry';
import { ToolIssue } from '../src/functions/d2c/run/toolFeedback';

const block = 'pages/demo/blocks/content/blocks/offers/index.tsx';
const page = 'pages/demo/index.tsx';
const markup = '<section data-node-id="offers">{ROWS.map(row => <b>{row}</b>)}</section>';
const source = "const ROWS = ['A', 'B'];\nexport default () => " + markup + ';';
const marker = '{/* --- block: sub-content · 内容（parent） > sub-offers · 优惠（offers） --- */}';
const entry =
  "const ROWS = ['A', 'B'];\nexport default () => <main>Hand edit" + marker + markup + '</main>;';
const conflict = (error: unknown) =>
  error instanceof ToolIssue && error.feedback.code === 'EDIT_MATCH_INVALID';

/** Exercise planning without modifying either source; persistence owns the atomic pair. */
async function fixture(t: test.TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'flat-ownership-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.dirname(path.join(root, block)), { recursive: true });
  await fs.writeFile(path.join(root, block), source);
  return async (current = entry, requested = source.replace("'B'", "'C'")) => {
    await fs.writeFile(path.join(root, page), current);
    const result = await planFlatUpdate(root, block, requested);
    assert.equal(await fs.readFile(path.join(root, block), 'utf8'), source);
    assert.equal(await fs.readFile(path.join(root, page), 'utf8'), current);
    return result;
  };
}

test('each annotated hierarchy segment uses the same identity as its directory', async (t) => {
  const plan = await fixture(t);
  for (const label of [
    marker,
    marker.replace(' · 内容（parent）', '（parent）'),
    marker.replace(' · 内容（parent）', '(parent)').replace(' > ', '>'),
  ]) {
    const current = entry.replace(marker, label);
    const result = await plan(current);
    assert.equal(result?.block.content, source.replace("'B'", "'C'"));
    assert.equal(result.page.content, current.replace("'B'", "'C'"));
    assert.equal(result.page.path, page);
    const applied = current.replace("'B'", "'C'");
    const catchup = await plan(applied);
    assert.equal(catchup?.page.content, applied);
    assert.equal(catchup.block.previous, source);
  }
});

test('normalizing annotations retains cross-block, duplicate and independent-value protection', async (t) => {
  const plan = await fixture(t);
  for (const current of [
    entry.replace('sub-content ·', 'sub-other ·'),
    entry.replace('sub-offers ·', 'sub-other ·'),
    entry.replace(markup, markup + markup),
    entry.replace("'B'", "'Manual'"),
    entry.replace('Hand edit', '{ROWS.length}'),
    entry.replace(marker, marker + markup),
  ])
    await assert.rejects(plan(current), conflict);
});
