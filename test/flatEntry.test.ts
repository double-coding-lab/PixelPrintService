import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { messageFixture } from './helpers/messages';
import { createRunLeases } from '../src/functions/d2c/run/leases';
import { createRunPersistence } from '../src/functions/d2c/run/persistence';
import { createGenerationTools } from '../src/functions/d2c/run/tools';
import { createSubagentTools } from '../src/functions/d2c/run/agent/subagentTools';
import { sessionPreviewInput } from '../src/functions/d2c/preview/session';
import { runLocalPreviewCapture } from '../src/functions/d2c/preview/capture';
import { planFlatUpdate } from '../src/functions/d2c/run/flatEntry';
import { ToolIssue } from '../src/functions/d2c/run/toolFeedback';

const page = 'pages/home/index.tsx';
const block = 'pages/home/blocks/content/blocks/prize/index.tsx';
const style = (file: string) => file.replace('.tsx', '.scss');
const jsx = '<button className="prize" data-node-id="2:5">Old</button>';
const component = 'export default () => ' + jsx + ';';
const pageText =
  "import './index.scss';\nexport default () => <main>Hand edit{/* --- block: sub-content > sub-prize --- */}" +
  jsx +
  '</main>;';
const css = '.prize { width: 120px; }';
const pageCss = '.manual { color: red; }\n' + css + '\n/* keep */';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const conflict = (e: unknown) => e instanceof ToolIssue && e.feedback.code === 'EDIT_MATCH_INVALID';

const prettyItems = "[{ name: 'A' }, { name: 'B' }, { name: 'C' }]";
const compactItems = '[{name:"A"},{name:"B"},{name:"C"}]';
const reorderedItems = "[{ name: 'C' }, { name: 'A' }]";
const listMarkup = jsx.replace('Old', 'Old{ITEMS.map(item => item.name).join("")}');
const listSource = 'const ITEMS = ' + prettyItems + ';\n' + component.replace(jsx, listMarkup);
const listPage =
  'const ITEMS=' +
  compactItems +
  ';\n' +
  pageText.replace(jsx, listMarkup).replace('sub-prize ---', 'sub-prize · Sample (demo) ---');
const slice = '50% 0 30% 0 fill';
const newSlice = '45% 0 35% 0 fill';
const blockSheet =
  '.prize { width: 120px; border-image-slice: ' + slice + '; border-image-width: 4px 0 8px 0; }';
const decoratedSheet =
  '.prize { /* local */ border-image-width:4px 0 8px 0;\n width:120px; border-image-slice:50% /* edge */ 0  30% 0 fill; }';

async function disk(t: test.TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pp-flat-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const write = async (file: string, text: string) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  };
  return { root, write };
}

test('flat block writes and child edits commit the real page preview snapshot atomically', async (t) => {
  const component = '// Three entries\n' + listSource,
    pageText = '// Page inventory\n' + listPage,
    css = blockSheet,
    pageCss = decoratedSheet;
  const { root } = await disk(t);
  const f = await messageFixture();
  const queued = await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: randomUUID(),
    content: '修改区块',
  });
  const leases = createRunLeases(f.mysql, { leaseMs: 60000, now: async () => Date.now() });
  const lease = (await leases.claim(queued.runId, 'flat-worker'))!;
  const limits = f.runtime.d2c.limits;
  const persistence = createRunPersistence(f.mysql, leases, lease, {
    limits,
    notify: () => {},
    redact: (value) => value,
  });
  await persistence.load();
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(workspace);
  await fs.writeFile(path.join(workspace, 'pp-d2c.config.json'), '{}');
  const start = async () =>
    createGenerationTools({
      restored: {
        directory: await fs.mkdtemp(path.join(root, 'runner-')),
        workspace,
        resources: path.resolve('pixelprint'),
        skill: '',
        skillFile: '',
        configHash: '',
        bundleHash: '',
        dispose: async () => {},
      },
      figmaUrl: null,
      target: 'h5',
      proxyUrl: 'http://unused',
      allowedHosts: [],
      textFileBytes: limits.textFileBytes,
      uploadBytes: 65536,
      signal: new AbortController().signal,
      token: async () => '',
      redact: (value) => value,
      assertLease: async () => {},
      save: (file, text, internal) =>
        persistence.write(file, text, internal ? 'internal' : 'source'),
      saveFlatPair: persistence.writeFlatPair,
      saveBinary: async () => {},
      remove: async () => {},
    });
  let { tools } = await start();
  await t.test(
    'unassembled siblings can be created and revised during generation and after restoring a shell',
    async () => {
      const shell =
        'import \'./index.scss\'; export default () => <main>{/* --- block: sub-content > sub-prize --- */}<__SUBSLOT__ nodeId="2:5" /></main>;';
      const shellCss = '.manual { color: red; }';
      const sibling = 'pages/home/blocks/banner/index.tsx';
      const banner = 'export default () => <aside data-node-id="3:1">Draft</aside>';
      await tools.write(page, shell);
      await tools.write(style(page), shellCss);
      const first = createSubagentTools(tools, 'ui', [block, style(block)]);
      const second = createSubagentTools(tools, 'ui', [sibling]);
      await Promise.all([first.write(style(block), css), second.write(sibling, banner)]);
      await Promise.all([
        first.edit!(style(block), '120px', '110px', hash(css)),
        second.edit!(sibling, 'Draft', 'Ready', hash(banner)),
      ]);
      await first.write(block, component.replace('Old', 'Draft'));
      await first.edit!(block, 'Draft', 'Review', hash(component.replace('Old', 'Draft')));
      // Resume with both the shell and unfinished blocks present in the initial file list.
      ({ tools } = await start());
      const resumed = createSubagentTools(tools, 'ui', [block, style(block)]);
      await resumed.edit!(block, 'Review', 'Old', hash(component.replace('Old', 'Review')));
      await resumed.write(style(block), css);
      assert.equal(await fs.readFile(path.join(workspace, page), 'utf8'), shell);
      assert.equal(await fs.readFile(path.join(workspace, style(page)), 'utf8'), shellCss);
      assert.equal(
        await fs.readFile(path.join(workspace, sibling), 'utf8'),
        banner.replace('Draft', 'Ready'),
      );
      // Assembly of JSX can precede assembly of styles; the shell stylesheet is still independent.
      await tools.write(page, pageText);
      await resumed.edit!(style(block), '120px', '125px', hash(css));
      await resumed.write(style(block), css);
      assert.equal(await fs.readFile(path.join(workspace, style(page)), 'utf8'), shellCss);
      const extra = 'pages/home/blocks/footer/index.tsx';
      const footer = 'export default () => <footer>Draft</footer>';
      await tools.write(extra, footer);
      await tools.edit!(extra, 'Draft', 'Ready', hash(footer));
      assert.equal(await fs.readFile(path.join(workspace, page), 'utf8'), pageText);
    },
  );
  await tools.write(style(page), pageCss);
  const child = createSubagentTools(tools, 'ui', [block, style(block)]);
  const baseline = f.tables.D2cSession[0].fileRevision;
  const events = f.tables.D2cTimeline.length;
  f.failNext('D2cTimeline', (row) => row.displayPayload?.path === page);
  await assert.rejects(child.write(block, component.replace('Old', 'New')));
  assert.equal(f.tables.D2cSession[0].fileRevision, baseline);
  assert.equal(f.tables.D2cTimeline.length, events);
  assert.equal(await fs.readFile(path.join(workspace, block), 'utf8'), component);
  await child.write(block, component.replace('Old', 'New'));
  const results = await Promise.allSettled(
    [1, 2].map(() => child.edit!(style(block), '120px', '180px', hash(css))),
  );
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  await child.editMany!(
    block,
    [
      { oldText: '// Three entries', newText: '// Two entries\n// In display order' },
      { oldText: prettyItems, newText: reorderedItems },
    ],
    hash(component.replace('Old', 'New')),
  );
  const currentStyle = css.replace('120px', '180px');
  await child.editMany!(
    style(block),
    [
      { oldText: slice, newText: newSlice },
      { oldText: '4px 0 8px 0', newText: '5px 0 7px 0' },
    ],
    hash(currentStyle),
  );
  let expectedPage = pageText.replace('Old', 'New').replace(compactItems, reorderedItems);
  let expectedStyle = pageCss
    .replace('120px', '180px')
    .replace('50%', '45%')
    .replace('30%', '35%')
    .replace('4px 0 8px 0', '5px 0 7px 0');
  await t.test(
    'direct entry receipts locate the block; proven new copies only advance the block revision',
    async () => {
      const currentBlock = component
        .replace('Old', 'New')
        .replace('// Three entries', '// Two entries\n// In display order')
        .replace(prettyItems, reorderedItems);
      const nextItems = "[{ name: 'B' }, { name: 'C' }]";
      const pageItems = '[/* keep annotation */{name:"B"},{name:"C"}]';
      const pageEdit = JSON.parse(
        await tools.edit!(page, reorderedItems, pageItems, hash(expectedPage)),
      );
      assert.equal(pageEdit.flatBlock, block);
      expectedPage = expectedPage.replace(reorderedItems, pageItems);
      const fileRevision = () => f.tables.D2cSession[0].fileRevision;
      async function catchUp(source: string, entry: string, action: () => Promise<string>) {
        const baseline = fileRevision();
        const filename = path.join(workspace, entry);
        await fs.utimes(filename, 1000, 1000);
        const before = await fs.readFile(filename);
        const result = JSON.parse(await action());
        assert.equal(result.flatBlock, source);
        assert.equal(result.flatPage, entry);
        assert.match(result.message, /仅更新区块/);
        assert.equal(fileRevision(), baseline + 1);
        assert.deepEqual(await fs.readFile(filename), before);
        assert.equal((await fs.stat(filename)).mtimeMs, 1000000);
      }
      const revision = fileRevision();
      await assert.rejects(
        child.write(block, currentBlock.replace(reorderedItems, "[{name:'third'}]")),
        conflict,
      );
      assert.equal(fileRevision(), revision);
      await catchUp(block, page, () =>
        child.write(block, currentBlock.replace(reorderedItems, nextItems)),
      );
      const newPage = expectedPage.replace('New', 'Done');
      assert.equal(JSON.parse(await tools.write(page, newPage)).flatBlock, block);
      expectedPage = newPage;
      await catchUp(block, page, () =>
        child.edit!(block, 'New', 'Done', hash(currentBlock.replace(reorderedItems, nextItems))),
      );
      const newerStyle = expectedStyle.replace('45%', '43%').replace('5px 0 7px', '6px 0 7px');
      assert.equal(JSON.parse(await tools.write(style(page), newerStyle)).flatBlock, style(block));
      expectedStyle = newerStyle;
      const currentBlockStyle = currentStyle
        .replace(slice, newSlice)
        .replace('4px 0 8px', '5px 0 7px');
      await catchUp(style(block), style(page), () =>
        child.editMany!(
          style(block),
          [
            { oldText: '45%', newText: '43%' },
            { oldText: '5px 0 7px', newText: '6px 0 7px' },
          ],
          hash(currentBlockStyle),
        ),
      );
    },
  );
  const snapshot = await f.mysql.transaction((tx) =>
    sessionPreviewInput(f.mysql, 'employee-a', f.id, undefined, tx, limits, true),
  );
  assert.equal(snapshot.entryPath, page);
  assert.equal(snapshot.session.fileRevision, baseline + 14);
  const saved = new Map(snapshot.snapshot.map((file) => [file.path, file.content]));
  assert.equal(saved.get(page), expectedPage);
  assert.equal(saved.get(style(page)), expectedStyle);
  assert.equal(await fs.readFile(path.join(workspace, page), 'utf8'), saved.get(page));
  assert.equal(
    await fs.readFile(path.join(workspace, style(page)), 'utf8'),
    saved.get(style(page)),
  );

  await t.test(
    'build the saved H5 entry and capture the updated text and width',
    {
      skip: process.env.PREVIEW_CAPTURE_LOCAL_TEST !== '1',
    },
    async () => {
      const buildRoot = path.join(root, 'build');
      for (const [file, text] of saved) {
        const filename = path.join(buildRoot, 'input', file);
        await fs.mkdir(path.dirname(filename), { recursive: true });
        await fs.writeFile(filename, text!);
      }
      await promisify(execFile)(
        process.execPath,
        [path.resolve('preview-template/container/build.mjs'), 'h5', page, 'px', '375'],
        {
          env: { ...process.env, PIXELPRINT_PREVIEW_ROOT: buildRoot },
        },
      );
      const output = path.join(buildRoot, 'output');
      const files = [];
      for (const file of await fs.readdir(output, { recursive: true })) {
        const mimeType = file.endsWith('.html')
          ? 'text/html'
          : file.endsWith('.css')
            ? 'text/css'
            : file.endsWith('.js')
              ? 'text/javascript'
              : null;
        if (mimeType)
          files.push({ path: file, mimeType, content: await fs.readFile(path.join(output, file)) });
      }
      const capture = await runLocalPreviewCapture({
        target: 'h5',
        files,
        signal: new AbortController().signal,
        inspection: {
          actions: [{ type: 'expect', selector: '.prize', state: 'text', text: 'DoneBC' }],
          layoutChecks: [{ selector: '.prize', width: 180 }],
        },
      });
      assert.equal(capture.interaction?.passed, true);
      assert.deepEqual(capture.layout?.issues, []);
      assert.ok(capture.image.length > 100);
    },
  );
});

test('flat planning preserves divergent, duplicate and component pages', async (t) => {
  const { root, write } = await disk(t);
  await write(block, component);
  await write(style(block), css);
  const next = component.replace('Old', 'New');
  await write(page, pageText.replace('sub-content > sub-prize', 'sub-other'));
  await assert.rejects(planFlatUpdate(root, block, next), conflict);
  for (const text of [pageText.replace('Old', 'Manual'), pageText.replace(jsx, jsx + jsx)]) {
    await write(page, text);
    await assert.rejects(planFlatUpdate(root, block, next), conflict);
    assert.equal(await fs.readFile(path.join(root, page), 'utf8'), text);
  }
  await write(page, pageText);
  await write(style(page), css + '\n' + css);
  await assert.rejects(planFlatUpdate(root, style(block), css.replace('120', '180')), conflict);
  await assert.rejects(planFlatUpdate(root, block, next.replace('New', '{blockOnly}')), conflict);
  await write(page, "import Content from './blocks/content'; export default () => <Content/>;");
  assert.equal(await planFlatUpdate(root, block, next), undefined);
  await write('pages/home/Page.jsx', pageText);
  await assert.rejects(planFlatUpdate(root, block, next), conflict);
});

test('historical sibling layout keeps the original page path and block marker without node ids', async (t) => {
  const { root, write } = await disk(t);
  const historic = 'legacy/blocks/prize/index.tsx';
  const entry = 'legacy/Checkout/index.jsx';
  const plain = jsx.replace(' data-node-id="2:5"', '');
  await write(historic, component.replace(jsx, plain));
  const original =
    'export default () => <section>{/* --- block: sub-prize --- */}\n  ' + plain + '</section>';
  await write(entry, original);
  const result = await planFlatUpdate(
    root,
    historic,
    component.replace(jsx, plain.replace('Old', 'New')),
  );
  assert.equal(result?.page.path, entry);
  assert.equal(result.page.content, original.replace('Old', 'New'));
});

test('a local JSX change preserves independently edited siblings inside the same flat block', async (t) => {
  const { root, write } = await disk(t);
  const before = '<section data-node-id="1"><b data-node-id="2">Old</b><i>Other</i></section>';
  const original = 'export default () => ' + before;
  await write(block, original);
  const manual = pageText.replace(jsx, before.replace('Other', 'Manual'));
  await write(page, manual);
  const update = await planFlatUpdate(root, block, original.replace('Old', 'New'));
  assert.equal(update?.page.content, manual.replace('Old', 'New'));
  await write(page, manual.replace('Old', 'Edited'));
  await assert.rejects(planFlatUpdate(root, block, original.replace('Old', 'New')), conflict);
});

test('a changed or repeated CSS selector never redirects a flat edit into another copy', async (t) => {
  const { root, write } = await disk(t);
  await write(block, component);
  await write(style(block), css);
  await write(page, pageText);
  for (const sheet of [
    pageCss.replace('120', '200'),
    '.prize {width: 200px;}\n' + pageCss,
    '/* ' + css + ' */',
  ]) {
    await write(style(page), sheet);
    await assert.rejects(planFlatUpdate(root, style(block), css.replace('120', '180')), conflict);
    assert.equal(await fs.readFile(path.join(root, style(page)), 'utf8'), sheet);
  }
});

test('module literal edits require unique private bindings and equal original values', async (t) => {
  const { root, write } = await disk(t);
  const change = (source: string) => source.replace(prettyItems, reorderedItems);
  for (const [source, entry, after] of [
    [listSource, listPage.replace(compactItems, '[{name:"changed"}]'), change(listSource)],
    [listSource, listPage.replace('const ITEMS', 'export const ITEMS'), change(listSource)],
    [listSource, listPage + '\nexport {ITEMS};', change(listSource)],
    [listSource, listPage + '\nconst side = ITEMS.length;', change(listSource)],
    [listSource, listPage.replace('Hand edit', '{ITEMS.length}'), change(listSource)],
    [
      listSource,
      listPage.replace('ITEMS.map(item => item.name).join("")', '"ITEMS"'),
      change(listSource),
    ],
    [
      listSource,
      listPage.replace('ITEMS.map(item => item.name).join("")', 'other.ITEMS.length'),
      change(listSource),
    ],
    [
      listSource,
      listPage.replace('ITEMS.map(item => item.name).join("")', '((ITEMS) => ITEMS.length)([])'),
      change(listSource),
    ],
    [listSource, listPage + '\nconst ITEMS = [];', change(listSource)],
    [listSource + '\nconst ITEMS=[];', listPage, change(listSource) + '\nconst ITEMS=[];'],
    [
      listSource + '\nconst outside=ITEMS;',
      listPage,
      change(listSource) + '\nconst outside=ITEMS;',
    ],
    [listSource.replace(listMarkup, jsx), listPage, change(listSource.replace(listMarkup, jsx))],
    [
      listSource,
      listPage.replace(compactItems, '[/* manual note */{name:"A"},{name:"B"},{name:"C"}]'),
      change(listSource),
    ],
    [listSource, listPage.replace('sub-prize ·', 'sub-prize-other ·'), change(listSource)],
    [listSource, listPage, change(listSource) + '\nconst unrelated=1;'],
    ...[
      '[...other]',
      '[getValue()]',
      '[{[key]:1}]',
      '[existing]',
      '[{get name(){return "C"}}]',
      '[{key:1,key:2}]',
      '[,{name:"A"}]',
    ].map((value) => [listSource, listPage, listSource.replace(prettyItems, value)]),
    [
      listSource.replace(prettyItems, '[factory()]'),
      listPage.replace(compactItems, '[factory()]'),
      change(listSource),
    ],
  ]) {
    await write(block, source);
    await write(page, entry);
    await assert.rejects(planFlatUpdate(root, block, after), conflict);
    assert.equal(await fs.readFile(path.join(root, page), 'utf8'), entry);
  }
});

test('array edits admit only plain notes in the same JSX child slots and keep page notes', async (t) => {
  const { root, write } = await disk(t);
  const source = '/* Three entries */\n' + listSource.replace('Old{', 'Old{/* three entries */}{');
  const next = source
    .replace('Three entries', 'Two entries')
    .replace('three entries', 'two entries')
    .replace(prettyItems, reorderedItems);
  const entry = '// Page notes\n' + listPage.replace('Old{', 'Old{/* page list note */}{');
  await write(block, source);
  await write(page, entry);
  assert.equal(
    (await planFlatUpdate(root, block, next))?.page.content,
    entry.replace(compactItems, reorderedItems),
  );
  for (const changed of [
    next.replace('{/* two entries */}', ''),
    next.replace('Old{/* two entries */}', '{/* two entries */}Old'),
    next.replace('/* two entries */', '/* two */ /* entries */'),
    next.replace('/* two entries */', '/* note */ notify()'),
    next.replace('{/* two entries */}', '<span/>'),
    next.replace('Old{', 'New{'),
    next.replace('item.name', 'item.title'),
    next.replace('className="prize"', 'className="other"'),
    next + '\nnotify();',
    next.replace('const ITEMS', 'export const ITEMS'),
    next.replace(reorderedItems, '[load()]'),
    next.replace(reorderedItems, '[/*#__PURE__*/ 1]'),
  ])
    await assert.rejects(planFlatUpdate(root, block, changed), conflict);
  const outside = '\nconst other = <b>{/* external note */}</b>;';
  await write(block, source + outside);
  await assert.rejects(
    planFlatUpdate(root, block, next + outside.replace('external', 'modified')),
    conflict,
  );
  await write(block, source);
  await assert.rejects(
    planFlatUpdate(root, block, next.replace('two entries', '--- block: other ---')),
    conflict,
  );
  for (const note of [
    '@ts-ignore',
    'sourceMappingURL=map',
    'eslint-disable',
    'pragma once',
    '@__PURE__',
  ]) {
    await assert.rejects(planFlatUpdate(root, block, next.replace('two entries', note)), conflict);
    await write(block, source.replace('three entries', note));
    await assert.rejects(planFlatUpdate(root, block, next), conflict);
    await write(block, source);
    const directive = source.replace('Three entries', note);
    await assert.rejects(planFlatUpdate(root, block, next.replace('Two entries', note)), conflict);
    await write(block, directive);
    await assert.rejects(planFlatUpdate(root, block, next), conflict);
    await write(block, source);
  }
});

test('rule and declaration notes accompany unique value edits; page annotations and independent values survive', async (t) => {
  const { root, write } = await disk(t);
  await write(block, listSource);
  await write(page, listPage);
  const original =
    '// Upper edge\n// Lower edge\n.prize {\n  width: 20px; // width note\n  height: 30px; // height note\n}\n.aside { color: red; }';
  const next = original
    .replaceAll('edge', 'cap')
    .replaceAll('note', 'updated')
    .replace('20px', '24px')
    .replace('30px', '32px');
  const entry =
    '/* page heading */\n.prize {height:30px; /* page height */ width:20px;}\n.aside{color:blue;}';
  await write(style(block), original);
  for (const sheet of [entry, original]) {
    await write(style(page), sheet);
    assert.equal(
      (await planFlatUpdate(root, style(block), next))?.page.content,
      sheet.replace('20px', '24px').replace('30px', '32px'),
    );
  }
  await write(style(page), entry);
  for (const changed of [
    next.replace('width updated', 'stylelint-disable'),
    next.replace('Upper cap', '@pragma'),
    next.replace('color: red', 'color: var(--other)'),
    next.replace('Lower cap', '#{evaluate()}'),
  ])
    await assert.rejects(planFlatUpdate(root, style(block), changed), conflict);
  for (const sheet of [
    entry.replace('20px', '25px'),
    entry.replace('30px', '32px'),
    entry + '\n.prize{width:20px}',
    entry.replace('width:20px', 'width:3px;width:20px'),
  ]) {
    await write(style(page), sheet);
    await assert.rejects(planFlatUpdate(root, style(block), next), conflict);
  }
});
test('SCSS value edits preserve page comments and reject a divergent or ambiguous declaration as a batch', async (t) => {
  const { root, write } = await disk(t);
  await write(block, listSource);
  await write(page, listPage);
  await write(style(block), blockSheet);
  const single = blockSheet.replace(slice, newSlice);
  const both = single.replace('4px 0 8px 0', '5px 0 7px 0');
  await write(style(page), decoratedSheet);
  const one = await planFlatUpdate(root, style(block), single);
  assert.equal(one?.page.content, decoratedSheet.replace('50%', '45%').replace('30%', '35%'));
  for (const text of [
    decoratedSheet.replace('8px', '9px'),
    decoratedSheet.replace('8px 0;', '8px 0 !important;'),
    decoratedSheet + '\n.prize{border-image-width:4px 0 8px 0}',
    decoratedSheet.replace('width:120px;', 'width:120px; border-image-slice:50% 0 30% 0 fill;'),
  ]) {
    await write(style(page), text);
    await assert.rejects(planFlatUpdate(root, style(block), both), conflict);
    assert.equal(await fs.readFile(path.join(root, style(page)), 'utf8'), text);
  }
});

test('entry-first style edits reject mixed declarations and partially applied token lists', async (t) => {
  const { root, write } = await disk(t);
  await write(block, listSource);
  await write(page, listPage);
  await write(style(block), blockSheet);
  const both = blockSheet.replace(slice, newSlice).replace('4px 0 8px', '5px 0 7px');
  for (const sheet of [
    decoratedSheet.replace('50%', '45%'),
    decoratedSheet.replace('50%', '45%').replace('30%', '35%'),
    decoratedSheet.replace('30%', '37%'),
    decoratedSheet + '\n.prize{color:red}',
  ]) {
    await write(style(page), sheet);
    await assert.rejects(planFlatUpdate(root, style(block), both), conflict);
  }
});
test('a proven new CSS section or longer value is never inserted a second time', async (t) => {
  const { root, write } = await disk(t);
  await write(block, component);
  await write(page, pageText);
  await write(style(block), css);
  for (const [desired, applied] of [
    [css + '\n.detail { color: red; }', css + '\n.detail { color: red; }'],
    [css.replace('120px', 'max-content'), '.prize { width: /* local */ max-content; }'],
    [css.replace('width: 120px', 'width: 24px'), '.prize { width:24px; }'],
  ]) {
    await write(style(page), applied);
    assert.equal((await planFlatUpdate(root, style(block), desired))?.page.content, applied);
  }
  await write(style(page), '.detail { color: blue; }\n' + css);
  await assert.rejects(
    planFlatUpdate(root, style(block), css + '\n.detail { color: red; }'),
    conflict,
  );
  const old = '.prize { padding: 2px; }';
  await write(style(block), old);
  const applied = '.prize { padding:3px /* keep */ 4px; }';
  await write(style(page), applied);
  assert.equal(
    (await planFlatUpdate(root, style(block), old.replace('2px', '3px 4px')))?.page.content,
    applied,
  );
});

test('entry-first JSX preserves independent indentation in a proven new subtree', async (t) => {
  const { root, write } = await disk(t);
  const fragment = '<section data-node-id="1">\n  <b>Old</b>\n</section>';
  const source = 'export default () => ' + fragment;
  await write(block, source);
  const checked = pageText.replace(
    jsx,
    fragment.replace('Old', 'New').replace('  <b>', '      <b>'),
  );
  await write(page, checked);
  const result = await planFlatUpdate(root, block, source.replace('Old', 'New'));
  assert.equal(result?.page.content, checked);
  await write(page, checked.replace('New', 'Third'));
  await assert.rejects(planFlatUpdate(root, block, source.replace('Old', 'New')), conflict);
});
