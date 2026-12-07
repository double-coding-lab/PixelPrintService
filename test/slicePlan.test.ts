import assert from 'node:assert/strict';
import test from 'node:test';
import {
  planSlices,
  requiredSliceNames,
  type FigmaSliceNode,
} from '../src/functions/d2c/run/slicePlan';
import { MAX_SLICE_FILENAME_LENGTH } from '../src/functions/d2c/run/sliceNames';

/** Build a minimal typed Figma node for slice compatibility fixtures. */
function node(id: string, name: string, children?: FigmaSliceNode[]): FigmaSliceNode {
  return { id, name, ...(children ? { children } : {}) };
}

/** Read planned filename stems in traversal order. */
function filenames(root: FigmaSliceNode, names?: Record<string, string>): string[] {
  return planSlices(root, undefined, names).items.map((item) => item.filename);
}

test('hidden layers and inherited hidden descendants do not require names or exports', () => {
  const root = node('root', 'Page', [
    { ...node('instance/lib:bg', 'bg-隐藏背景'), visible: false },
    {
      ...node('hidden-parent', 'container', [
        { ...node('hidden-parent/child', 'img-隐藏子图'), visible: true },
      ]),
      visible: false,
    },
    { ...node('shown', 'img-logo'), visible: true },
    node('legacy', 'img-photo'),
  ]);
  assert.deepEqual(
    planSlices(root).items.map((item) => item.nodeId),
    ['shown', 'legacy'],
  );
  assert.deepEqual(requiredSliceNames(root), []);
});

test('theme alignment skips hidden duplicates and keeps missing visible slices as failures', () => {
  const base = node('base', 'Page', [node('original', 'img-logo')]);
  const hidden = { ...node('hidden', 'img-logo'), visible: false };
  const target = node('target', 'Page', [hidden, node('shown', 'img-logo')]);
  assert.equal(planSlices(target, base).items[0].nodeId, 'shown');
  assert.deepEqual(planSlices(node('target', 'Page', [hidden]), base), {
    items: [],
    missing: ['img-logo'],
  });
  assert.deepEqual(planSlices(target, { ...base, visible: false }), {
    items: [],
    missing: [],
  });
});

test('explicit names differing only in ASCII case do not overwrite on case-insensitive filesystems', () => {
  const root = node('0', 'Page', [node('1', 'img-first'), node('2', 'img-second')]);
  assert.deepEqual(filenames(root, { '1': 'Campaign_Hero', '2': 'campaign_hero' }), [
    'Campaign_Hero',
    'campaign_hero__2',
  ]);
});

test('slice selection and nesting stay unchanged while Chinese names become ASCII', () => {
  const root = node('0:1', 'Page', [
    node('1:1', 'block-中文 卡片', [node('1:2', 'img'), node('1:3', 'bg')]),
    node('2:1', 'img-Hero / 图片', [node('2:2', 'bg-Inner')]),
    node('3:1', 'image-no'),
    node('3:2', 'IMG-no'),
    node('3:3', 'bg_no'),
    node('4:1', 'bg-!!!'),
  ]);
  assert.deepEqual(filenames(root), [
    'image-1__img',
    'image-2__bg',
    'hero-image',
    'inner',
    'image-5',
  ]);
  assert.equal(planSlices(node('root', 'img')).items[0].filename, 'root__img');
  assert.deepEqual(planSlices(node('root', 'empty')), { items: [], missing: [] });
});

test('collisions use meaningful parents then ordered numbers without deduplicating siblings', () => {
  const root = node('0', 'Frame', [
    node('1', 'Frame 722', [node('g', 'Group', [node('1:1', 'img-icon')])]),
    node('2', 'Frame 726', [node('2:1', 'img-icon')]),
    node('3', 'Frame 726', [node('3:1', 'bg-icon')]),
    node('4', '编组', [node('4:1', 'img-icon')]),
  ]);
  assert.deepEqual(filenames(root), [
    'frame-722__icon',
    'frame-726__icon',
    'frame-726__icon__2',
    'icon',
  ]);
  assert.deepEqual(filenames(node('0', 'Card', [node('1:1', 'img'), node('1:2', 'img')])), [
    'card__card__img',
    'card__card__img__2',
  ]);
});

test('compound IDs never enter filenames and unsafe layer names remain ASCII', () => {
  const root = node('0', 'Group', [
    node('I1:2;3:4/../a\\b', 'img-🔥'),
    node('I1:2;3:4/../a\\b', 'img-🔥'),
    node('I1:2;3:4/../a\\b', 'img-🔥'),
    node('4', 'img-../../目录/\\File.png'),
  ]);
  const names = filenames(root);
  assert.equal(new Set(names).size, names.length);
  assert.deepEqual(names, ['image-1', 'image-2', 'image-3', 'image-4']);
  for (const name of names) assert.match(name, /^[a-zA-Z0-9_-]+$/);
  assert.equal(filenames(node('0', 'img-../../folder/\\File.png'))[0], 'folder-file-png');
  assert.deepEqual(
    filenames(
      node('0', 'Page', [
        node('1', 'A', [node('1:1', 'img-icon'), node('1:2', 'img-icon'), node('1_2', 'img-icon')]),
      ]),
    ),
    ['a__icon', 'a__icon__2', 'a__icon__3'],
  );
});

test('bounds and nearest list ancestor are retained; image keys use visible own fills', () => {
  const bounds = { x: 1, y: 2, width: 30, height: 40 };
  const render = { x: -1, y: -2, width: 34, height: 48 };
  const image: FigmaSliceNode = {
    ...node('image', 'img-photo'),
    absoluteBoundingBox: bounds,
    absoluteRenderBounds: render,
    fills: [
      { type: 'IMAGE', imageRef: 'z' },
      null,
      { type: 'IMAGE', imageRef: 'a', visible: true },
      { type: 'IMAGE', imageRef: 'a' },
      { type: 'IMAGE', imageRef: 'hidden', visible: false },
      { type: 'SOLID', imageRef: 'solid' },
      { type: 'IMAGE' },
    ],
  };
  const root = node('0', 'list-outer', [
    image,
    node('inner', 'list-inner', [node('nested', 'bg-photo')]),
  ]);
  const before = structuredClone(root);
  const { items } = planSlices(root);
  assert.deepEqual(items[0].boundingBox, bounds);
  assert.deepEqual(items[0].renderBounds, render);
  assert.equal(items[0].imageRefKey, 'a,a,z');
  assert.equal(items[0].listAncestor, '0');
  assert.equal(items[1].listAncestor, 'inner');
  assert.equal(items[1].imageRefKey, null);
  assert.equal(items[1].renderBounds, null);
  assert.equal(planSlices(node('0', 'list', [image])).items[0].listAncestor, null);
  assert.deepEqual(root, before);
  items[0].boundingBox!.width = 999;
  assert.equal(bounds.width, 30);
});

test('baseline repeated matches consume theme traversal order and keep baseline filenames', () => {
  const baseline = node('base', 'Page', [
    node('b1', 'Card', [node('b1:1', 'img-icon'), node('b1:2', 'img-icon')]),
    node('b2', 'Card', [node('b2:1', 'img-icon')]),
    node('b3', 'Other', [node('b3:1', 'bg-missing')]),
  ]);
  const theme = node('theme', 'Renamed root', [
    node('t1', 'Card', [node('t1:1', 'img-icon')]),
    node('t2', 'Card', [node('t2:1', 'img-icon')]),
    node('t3', 'Renamed Other', [node('t3:1', 'bg-different')]),
    node('extra', 'img-extra'),
  ]);
  const before = structuredClone({ baseline, theme });
  const result = planSlices(theme, baseline);
  assert.deepEqual(result.items, [
    {
      nodeId: 't1:1',
      name: 'img-icon',
      parentName: 'Card',
      filename: 'card__icon',
      renderBounds: null,
      boundingBox: null,
      listAncestor: null,
      imageRefKey: null,
    },
    {
      nodeId: 't2:1',
      name: 'img-icon',
      parentName: 'Card',
      filename: 'card__icon__2',
      renderBounds: null,
      boundingBox: null,
      listAncestor: null,
      imageRefKey: null,
    },
  ]);
  assert.deepEqual(result.missing, ['img-icon', 'bg-missing']);
  assert.deepEqual({ baseline, theme }, before);
});

test('baseline root matches and repeated misses preserve order and multiplicity', () => {
  assert.deepEqual(planSlices(node('theme', 'img'), node('base', 'img')), {
    items: [
      {
        nodeId: 'theme',
        name: 'img',
        parentName: null,
        filename: 'root__img',
        renderBounds: null,
        boundingBox: null,
        listAncestor: null,
        imageRefKey: null,
      },
    ],
    missing: [],
  });
  const baseline = node('base', '', [node('1', 'img-x'), node('2', 'img-x')]);
  const theme = node('theme', 'root', [node('t', 'img-x')]);
  assert.equal(planSlices(theme, baseline).items[0].nodeId, 't');
  assert.deepEqual(planSlices(node('theme', 'empty'), baseline).missing, ['img-x', 'img-x']);
});

test('common design vocabulary produces deterministic English names and keeps original labels', () => {
  const translations = {
    背景: 'background',
    规则: 'rules',
    返回: 'back',
    按钮: 'button',
    标题: 'title',
    券卡: 'coupon-card',
    抽奖: 'lottery',
    福利: 'benefits',
    挂钩: 'hook',
    福利按钮: 'benefits-button',
    Hero背景2: 'hero-background-2',
  };
  const root = node(
    'root',
    'Frame',
    Object.keys(translations).map((name, index) => node(`node:${index}`, `img-${name}`)),
  );
  const before = structuredClone(root);
  const { items } = planSlices(root);
  assert.deepEqual(
    items.map((item) => item.filename),
    Object.values(translations),
  );
  assert.deepEqual(
    items.map((item) => item.name),
    root.children!.map((child) => child.name),
  );
  assert.deepEqual(
    items.map((item) => item.nodeId),
    root.children!.map((child) => child.id),
  );
  assert.deepEqual(root, before);
  assert.deepEqual(planSlices(root).items, items);
});

test('different original names translating to the same English name keep every sibling', () => {
  const root = node('root', '福利', [
    node('1:1', 'img-规则'),
    node('1:2', 'img-活动规则'),
    node('1:3', 'bg-规则'),
  ]);
  assert.deepEqual(filenames(root), [
    'benefits__rules',
    'benefits__rules__2',
    'benefits__rules__3',
  ]);
  assert.equal(planSlices(root).items.length, 3);
});

test('translated meaningful parents separate collisions and bare tags inherit parent semantics', () => {
  const root = node('root', 'Frame', [
    node('1', '抽奖', [node('1:1', 'img-背景')]),
    node('2', '福利', [node('2:1', 'img-背景')]),
    node('3', 'block-券卡', [node('3:1', 'img'), node('3:2', 'bg')]),
  ]);
  assert.deepEqual(filenames(root), [
    'lottery__background',
    'benefits__background',
    'coupon-card__img',
    'coupon-card__bg',
  ]);
});

test('unknown words use slice positions instead of partial translations, hashes or node IDs', () => {
  const root = node('root', 'Frame', [
    node('random:1', 'img-神秘背景'),
    node('random:2', 'img-背景'),
    node('random:3', 'img-未收录词'),
    node('random:4', 'img-café'),
  ]);
  assert.deepEqual(filenames(root), ['image-1', 'background', 'image-3', 'image-4']);
  const changedIds = structuredClone(root);
  changedIds.children!.forEach((child, index) => {
    child.id = `new:${index}`;
  });
  assert.deepEqual(filenames(changedIds), filenames(root));
});

test('own node-ID mappings override original-name mappings and remain traceable', () => {
  const root = node('root', 'Frame', [
    node('1:1', 'img-难译词'),
    node('1:2', 'img-难译词'),
    node('1:3', 'img-难译词'),
  ]);
  const names = { 'img-难译词': 'special-art', '1:1': 'Campaign_Hero2' };
  const before = structuredClone({ root, names });
  assert.deepEqual(filenames(root, names), ['Campaign_Hero2', 'special-art', 'special-art__2']);
  assert.deepEqual({ root, names }, before);
  assert.deepEqual(
    planSlices(root, undefined, names).items.map(({ name, nodeId }) => ({ name, nodeId })),
    [
      { name: 'img-难译词', nodeId: '1:1' },
      { name: 'img-难译词', nodeId: '1:2' },
      { name: 'img-难译词', nodeId: '1:3' },
    ],
  );
});

test('name mappings may supply parent semantics for bare tags and collision prefixes', () => {
  const root = node('root', 'Frame', [
    node('1', 'block-难译词', [node('1:1', 'img'), node('1:2', 'img-返回')]),
    node('2', '福利', [node('2:1', 'img-返回')]),
  ]);
  assert.deepEqual(filenames(root, { 'block-难译词': 'special-section' }), [
    'special-section__img',
    'special-section__back',
    'benefits__back',
  ]);
});

test('reject URL/path/Unicode/empty/non-string mapping values, even if unused', () => {
  const invalid: unknown[] = [
    '',
    ' ',
    'two words',
    '中文',
    'name.png',
    '../name',
    './name',
    '/name',
    'dir/name',
    'dir\\name',
    'https://example.com/image',
    '//example.com/image',
    'data:image/png,abc',
    'C:\\name',
    'name?x=1',
    'name#fragment',
    'name%2fpath',
    'name\n',
    'name\r',
    'name\0',
    '_name',
    '-name',
    null,
    123,
    {},
    ['image'],
  ];
  for (const value of invalid) {
    assert.throws(
      () =>
        planSlices(node('root', 'empty'), undefined, { unused: value } as Record<string, string>),
      /Invalid slice filename mapping/,
      JSON.stringify(value),
    );
  }
  for (const names of [null, [], 'image', 123]) {
    assert.throws(
      () =>
        planSlices(node('root', 'empty'), undefined, names as unknown as Record<string, string>),
      /filename-stem mapping/,
    );
  }
});

test('prototype properties are not overrides; null-prototype maps work', () => {
  const root = node('root', 'Frame', [node('toString', 'img-标题'), node('__proto__', 'img-背景')]);
  assert.deepEqual(filenames(root), ['title', 'background']);
  const names = Object.create(null) as Record<string, string>;
  names.__proto__ = 'custom-background';
  assert.deepEqual(filenames(root, names), ['title', 'custom-background']);
});

test('global uniqueness protects collisions with literal mapped suffixes and position fallbacks', () => {
  const root = node('root', 'Frame', [
    node('1', 'A', [node('11', 'img-规则'), node('12', 'img-活动规则')]),
    node('2', 'img-first'),
    node('3', 'img-second'),
    node('4', 'img-难译词'),
    node('5', 'img-fifth'),
  ]);
  const names = { '2': 'a__rules', '3': 'a__rules__3', '5': 'image-5' };
  const actual = filenames(root, names);
  assert.deepEqual(actual, [
    'a__rules',
    'a__rules__2',
    'a__rules__4',
    'a__rules__3',
    'image-5',
    'image-5__2',
  ]);
  assert.equal(new Set(actual).size, root.children!.length + 1);
});

test('reordered themes match original Chinese labels, never their equal English translations', () => {
  const baseline = node('base', '默认主题', [
    node('b1', '福利', [node('b11', 'img-规则'), node('b12', 'img-活动规则')]),
    node('b2', '抽奖', [node('b21', 'img-背景')]),
  ]);
  const theme = node('target', '其他主题', [
    node('t2', '抽奖', [node('t21', 'img-背景')]),
    node('t1', '福利', [node('t12', 'img-活动规则'), node('t11', 'img-规则')]),
  ]);
  const { items, missing } = planSlices(theme, baseline);
  assert.deepEqual(missing, []);
  assert.deepEqual(
    items.map((item) => item.nodeId),
    ['t11', 't12', 't21'],
  );
  assert.deepEqual(
    items.map((item) => item.filename),
    filenames(baseline),
  );
  assert.deepEqual(
    planSlices(
      node('target', '福利', [node('t', 'img-活动规则')]),
      node('base', '福利', [node('b', 'img-规则')]),
    ).missing,
    ['img-规则'],
  );
});

test('renamed theme root frames keep baseline filenames for repeated and reordered slices', () => {
  const baseline = node('base', '抽奖', [
    node('b1', 'img-背景'),
    node('b2', 'img-背景'),
    node('b3', 'img-神秘词'),
    node('b4', 'img-标题'),
  ]);
  const theme = node('target', '福利', [
    node('t4', 'img-标题'),
    node('t3', 'img-神秘词'),
    node('t1', 'img-背景'),
    node('t2', 'img-背景'),
  ]);
  const names = { b1: 'main-background', t1: 'ignored-target-name', 'img-标题': 'heading' };
  const before = structuredClone({ baseline, theme, names });
  const result = planSlices(theme, baseline, names);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(
    result.items.map((item) => item.nodeId),
    ['t1', 't2', 't3', 't4'],
  );
  assert.deepEqual(
    result.items.map((item) => item.filename),
    filenames(baseline, names),
  );
  assert.deepEqual(
    result.items.map((item) => item.filename),
    ['main-background', 'background', 'image-3', 'heading'],
  );
  assert.deepEqual({ baseline, theme, names }, before);
});

test('renamed nested theme frames align repeated labels in baseline order', () => {
  const baseline = node('base', 'Page', [
    node('b', '默认主题', [node('b1', 'img-规则'), node('b2', 'img-规则'), node('b3', 'img-标题')]),
  ]);
  const theme = node('target', 'Page', [
    node('t', '新主题', [node('t3', 'img-标题'), node('t1', 'img-规则'), node('t2', 'img-规则')]),
  ]);
  const result = planSlices(theme, baseline);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(
    result.items.map((item) => item.nodeId),
    ['t1', 't2', 't3'],
  );
  assert.deepEqual(
    result.items.map((item) => item.filename),
    filenames(baseline),
  );
});

test('renamed nested frames with multiple possible parents remain explicit misses', () => {
  const baseline = node('base', 'Page', [
    node('b', '默认主题', [node('b1', 'img-标题')]),
    node('b-other', '已移除', [node('b2', 'img-规则')]),
    node('b-another', '另一已移除', [node('b3', 'img-规则')]),
  ]);
  const theme = node('target', 'Page', [
    node('t', '新主题', [node('t1', 'img-标题')]),
    node('t-other', '另一个主题', [node('t2', 'img-规则'), node('t3', 'img-规则')]),
  ]);
  const result = planSlices(theme, baseline);
  assert.deepEqual(
    result.items.map((item) => item.nodeId),
    ['t1'],
  );
  assert.deepEqual(
    result.items.map((item) => item.filename),
    [filenames(baseline)[0]],
  );
  assert.deepEqual(result.missing, ['img-规则', 'img-规则']);
});

test('renamed-parent fallback cannot consume nodes needed by later exact matches', () => {
  const baseline = node('base', 'Page', [
    node('b1', 'Removed', [node('b11', 'img-规则')]),
    node('b2', 'Stable', [node('b21', 'img-规则')]),
  ]);
  const theme = node('target', 'Page', [node('t2', 'Stable', [node('t21', 'img-规则')])]);
  const result = planSlices(theme, baseline);
  assert.deepEqual(result.missing, ['img-规则']);
  assert.deepEqual(
    result.items.map((item) => item.filename),
    ['stable__rules'],
  );
  assert.equal(result.items[0].nodeId, 't21');
});

test('an unchanged parent with too few slices cannot borrow matching labels from another parent', () => {
  const baseline = node('base', 'Page', [
    node('b', '福利', [node('b1', 'img-规则'), node('b2', 'img-规则')]),
  ]);
  const theme = node('target', 'Page', [
    node('t', '福利', [node('t1', 'img-规则')]),
    node('t-other', '抽奖', [node('t2', 'img-规则')]),
  ]);
  const result = planSlices(theme, baseline);
  assert.deepEqual(
    result.items.map((item) => item.nodeId),
    ['t1'],
  );
  assert.deepEqual(result.missing, ['img-规则']);
});

test('explicit names accept the stem limit and reject longer values including unused mappings', () => {
  const root = node('root', 'img-难译词');
  const longest = 'a'.repeat(MAX_SLICE_FILENAME_LENGTH);
  assert.deepEqual(filenames(root, { root: longest }), [longest]);
  assert.throws(() => filenames(root, { root: `${longest}b` }), /1-160 characters/);
  assert.throws(() => filenames(root, { unused: `${longest}b` }), /1-160 characters/);
});

test('automatic truncation reserves room for numeric suffixes including two-digit collisions', () => {
  const root = node(
    'root',
    'Frame',
    Array.from({ length: 14 }, (_, index) => node(`id:${index}`, `img-${'title'.repeat(80)}`)),
  );
  const actual = filenames(root);
  const stem = 'title'.repeat(80);
  assert.equal(actual[0], stem.slice(0, MAX_SLICE_FILENAME_LENGTH));
  assert.equal(actual[1], `${stem.slice(0, MAX_SLICE_FILENAME_LENGTH - 3)}__2`);
  assert.equal(actual[9], `${stem.slice(0, MAX_SLICE_FILENAME_LENGTH - 4)}__10`);
  assert.equal(actual[13], `${stem.slice(0, MAX_SLICE_FILENAME_LENGTH - 4)}__14`);
  assert.equal(new Set(actual).size, 14);
  for (const filename of actual) {
    assert.match(filename, /^[a-z0-9_-]+$/);
    assert.equal(filename.length, MAX_SLICE_FILENAME_LENGTH);
    assert.ok(Buffer.byteLength(`${filename}.png`) <= MAX_SLICE_FILENAME_LENGTH + 4);
  }
  assert.deepEqual(filenames(root), actual);
});

test('truncated different names cannot take a reserved literal numeric suffix', () => {
  const stem = 'a'.repeat(MAX_SLICE_FILENAME_LENGTH);
  const literal = `${stem.slice(0, -3)}__2`;
  const root = node('root', 'Frame', [
    node('1', `img-${stem}first`),
    node('2', `img-${stem}second`),
    node('3', 'img-难译词'),
  ]);
  assert.deepEqual(filenames(root, { '3': literal }), [stem, `${stem.slice(0, -3)}__3`, literal]);
});

test('the limit covers parent prefixes, bare tags, translated names and mapped names together', () => {
  const parent = 'p'.repeat(MAX_SLICE_FILENAME_LENGTH);
  const mapped = 'm'.repeat(MAX_SLICE_FILENAME_LENGTH);
  const root = node('root', 'Frame', [
    node('parent', parent, [node('1', 'img-难译词'), node('2', 'bg-难译词')]),
    node('bare-parent', '标题'.repeat(100), [node('3', 'img'), node('4', 'bg')]),
    node('5', `img-${'背景'.repeat(100)}`),
    node('6', 'img-mapped'),
  ]);
  const names = { 'img-难译词': mapped, '6': parent };
  const actual = filenames(root, names);
  assert.equal(actual.length, 6);
  assert.equal(new Set(actual).size, 6);
  for (const filename of actual) {
    assert.ok(filename.length <= MAX_SLICE_FILENAME_LENGTH);
    assert.match(filename, /^[a-z0-9_-]+$/);
    assert.ok(Buffer.byteLength(`${filename}.png`) < 255);
  }
  assert.deepEqual(filenames(root, names), actual);
});

test('reordered themes inherit the same bounded baseline filenames and suffixes', () => {
  const longName = `img-${'background'.repeat(40)}`;
  const otherName = `img-${'background'.repeat(40)}second`;
  const baseline = node('baseline', '默认', [node('b1', longName), node('b2', otherName)]);
  const theme = node('target', '新主题', [node('t2', otherName), node('t1', longName)]);
  const result = planSlices(theme, baseline);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(
    result.items.map((item) => item.nodeId),
    ['t1', 't2'],
  );
  assert.deepEqual(
    result.items.map((item) => item.filename),
    filenames(baseline),
  );
  assert.equal(new Set(result.items.map((item) => item.filename)).size, 2);
  assert.ok(result.items.every((item) => item.filename.length <= MAX_SLICE_FILENAME_LENGTH));
});

test('aligned items retain target geometry, visible image references and nearest list IDs', () => {
  const baselineBounds = { x: 0, y: 0, width: 10, height: 10 };
  const targetBounds = { x: 5, y: 6, width: 80, height: 90 };
  const targetRender = { x: 3, y: 4, width: 84, height: 94 };
  const baseline = node('baseline', 'list-default', [
    { ...node('b0', 'img-background'), absoluteBoundingBox: baselineBounds },
    node('bl', 'list-inner', [
      {
        ...node('b1', 'img-photo'),
        absoluteBoundingBox: baselineBounds,
        absoluteRenderBounds: baselineBounds,
        fills: [{ type: 'IMAGE', imageRef: 'baseline' }],
      },
      node('b2', 'img-photo'),
    ]),
  ]);
  const photo: FigmaSliceNode = {
    ...node('t1', 'img-photo'),
    absoluteBoundingBox: targetBounds,
    absoluteRenderBounds: targetRender,
    fills: [
      { type: 'IMAGE', imageRef: 'z' },
      { type: 'IMAGE', imageRef: 'a' },
      { type: 'IMAGE', imageRef: 'a' },
      { type: 'IMAGE', imageRef: 'hidden', visible: false },
    ],
  };
  const theme = node('target', 'list-theme', [
    node('tl', 'list-inner', [photo, { ...photo, id: 't2' }]),
    node('t0', 'img-background'),
  ]);
  const before = structuredClone({ baseline, theme });
  const { items, missing } = planSlices(theme, baseline);
  assert.deepEqual(missing, []);
  assert.deepEqual(
    items.map((item) => item.nodeId),
    ['t0', 't1', 't2'],
  );
  assert.deepEqual(
    items.map((item) => item.filename),
    filenames(baseline),
  );
  assert.equal(items[0].boundingBox, null);
  assert.equal(items[0].renderBounds, null);
  assert.equal(items[0].imageRefKey, null);
  assert.equal(items[0].listAncestor, 'target');
  for (const item of items.slice(1)) {
    assert.deepEqual(item.boundingBox, targetBounds);
    assert.deepEqual(item.renderBounds, targetRender);
    assert.equal(item.imageRefKey, 'a,a,z');
    assert.equal(item.listAncestor, 'tl');
  }
  assert.deepEqual({ baseline, theme }, before);
  items[1].boundingBox!.width = 999;
  items[1].renderBounds!.height = 999;
  assert.deepEqual({ baseline, theme }, before);
  assert.equal(items[2].boundingBox!.width, 80);
  assert.equal(items[2].renderBounds!.height, 94);
});

test('renamed-parent fallback still returns the target list metadata and baseline match labels', () => {
  const baseline = node('base', 'Page', [node('bl', 'list-default', [node('b1', 'img-photo')])]);
  const theme = node('target', 'Page', [
    node('tl', 'list-new', [
      {
        ...node('t1', 'img-photo'),
        absoluteBoundingBox: { x: 0, y: 0, width: 40, height: 50 },
        fills: [{ type: 'IMAGE', imageRef: 'target-ref' }],
      },
    ]),
  ]);
  const result = planSlices(theme, baseline);
  assert.deepEqual(result.missing, []);
  assert.equal(result.items[0].listAncestor, 'tl');
  assert.equal(result.items[0].imageRefKey, 'target-ref');
  assert.equal(result.items[0].boundingBox!.width, 40);
  assert.equal(result.items[0].parentName, 'list-default');
  assert.equal(result.items[0].filename, filenames(baseline)[0]);
});

test('required names list only untranslated Chinese slices in original traversal order', () => {
  const root = node('root', 'Frame', [
    node('known', 'img-福利按钮'),
    node('unknown1', 'img-行李寄存'),
    node('nested', 'block-出行服务', [
      node('unknown2', 'img-行李寄存'),
      node('known2', 'bg-挂钩'),
      node('not-a-slice', '出行服务'),
    ]),
    node('unknown3', 'bg-Hero神秘背景'),
  ]);
  assert.deepEqual(requiredSliceNames(root), [
    { nodeId: 'unknown1', name: 'img-行李寄存', parentName: 'Frame' },
    { nodeId: 'unknown2', name: 'img-行李寄存', parentName: 'block-出行服务' },
    { nodeId: 'unknown3', name: 'bg-Hero神秘背景', parentName: 'Frame' },
  ]);
  assert.deepEqual(requiredSliceNames(node('root', 'img-行李寄存')), [
    { nodeId: 'root', name: 'img-行李寄存', parentName: null },
  ]);
  assert.deepEqual(requiredSliceNames(node('root', '空白页面')), []);
});

test('required names exclude dictionary translations and non-Chinese positional fallbacks', () => {
  const root = node('root', 'Frame', [
    ...['背景', '规则', '返回', '按钮', '标题', '券卡', '抽奖', '福利', '挂钩', 'Hero背景2'].map(
      (word, index) => node(`known:${index}`, `img-${word}`),
    ),
    node('emoji', 'img-🔥'),
    node('accent', 'img-café'),
    node('empty', 'bg-!!!'),
    node('ascii', 'img-image-1'),
    node('bare', 'img'),
  ]);
  assert.deepEqual(requiredSliceNames(root), []);
  assert.deepEqual(requiredSliceNames(node('rare', 'img-𠮷')), [
    { nodeId: 'rare', name: 'img-𠮷', parentName: null },
  ]);
});

test('required bare img/bg names depend on Chinese parents and accept full parent-name overrides', () => {
  const root = node('root', 'Frame', [
    node('unknown-parent', 'block-出行服务', [
      node('img', 'img'),
      node('bg', 'bg'),
      node('named', 'img-标题'),
    ]),
    node('known-parent', 'block-券卡', [node('known-img', 'img'), node('known-bg', 'bg')]),
    node('emoji-parent', '🔥', [node('emoji', 'img')]),
  ]);
  const needed = [
    { nodeId: 'img', name: 'img', parentName: 'block-出行服务' },
    { nodeId: 'bg', name: 'bg', parentName: 'block-出行服务' },
  ];
  assert.deepEqual(requiredSliceNames(root), needed);
  assert.deepEqual(
    requiredSliceNames(root, undefined, { 'block-出行服务': 'travel-services' }),
    [],
  );
  assert.deepEqual(requiredSliceNames(root, undefined, { img: 'travel-icon' }), [needed[1]]);
  assert.deepEqual(requiredSliceNames(root, undefined, { bg: 'travel-background' }), [needed[0]]);
  assert.deepEqual(
    requiredSliceNames(root, undefined, { 'unknown-parent': 'parent-id-is-not-a-slice' }),
    needed,
  );
});

test('required names honor own slice-ID and original-layer-name overrides without losing repeats', () => {
  const root = node('root', 'Frame', [
    node('a', 'img-行李寄存'),
    node('b', 'img-行李寄存'),
    node('c', 'bg-出行服务'),
  ]);
  const names = { a: 'luggage-storage' };
  assert.deepEqual(requiredSliceNames(root, undefined, names), [
    { nodeId: 'b', name: 'img-行李寄存', parentName: 'Frame' },
    { nodeId: 'c', name: 'bg-出行服务', parentName: 'Frame' },
  ]);
  assert.deepEqual(requiredSliceNames(root, undefined, { 'img-行李寄存': 'luggage-storage' }), [
    { nodeId: 'c', name: 'bg-出行服务', parentName: 'Frame' },
  ]);
  const inherited = Object.create({ a: 'luggage-storage', 'img-行李寄存': 'luggage-storage' });
  assert.deepEqual(requiredSliceNames(root, undefined, inherited), requiredSliceNames(root));
});

test('required names use baseline IDs and labels even when targets reorder or have extra slices', () => {
  const baseline = node('base', '默认主题', [
    node('b1', 'img-行李寄存'),
    node('b2', 'bg-出行服务'),
    node('b3', 'img-标题'),
  ]);
  const theme = node('target', '新主题', [
    node('t2', 'bg-出行服务'),
    node('t1', 'img-行李寄存'),
    node('extra', 'img-未收录词'),
  ]);
  const needed = [
    { nodeId: 'b1', name: 'img-行李寄存', parentName: '默认主题' },
    { nodeId: 'b2', name: 'bg-出行服务', parentName: '默认主题' },
  ];
  assert.deepEqual(requiredSliceNames(theme, baseline), needed);
  assert.deepEqual(requiredSliceNames(theme, baseline, { t1: 'luggage-storage' }), needed);
  assert.deepEqual(requiredSliceNames(theme, baseline, { b1: 'luggage-storage' }), [needed[1]]);
  assert.deepEqual(requiredSliceNames(theme, node('empty', 'Frame')), []);
});

test('required names validate all overrides using the same safety and length contract as planning', () => {
  const root = node('root', 'img-行李寄存');
  for (const value of ['../path', 'https://example.com/image', '中文', '', 'a'.repeat(161)]) {
    assert.throws(
      () => requiredSliceNames(root, undefined, { root: value }),
      /Invalid slice filename mapping/,
    );
    assert.throws(
      () => requiredSliceNames(node('empty', 'Frame'), undefined, { unused: value }),
      /Invalid slice filename mapping/,
    );
  }
  assert.deepEqual(requiredSliceNames(root, undefined, { root: 'a'.repeat(160) }), []);
});

test('required names remain pure and model-supplied baseline names clear the preflight for every theme', () => {
  const baseline = node('base', '默认主题', [
    node('b1', 'img-行李寄存'),
    node('b2', 'img-行李寄存'),
    node('parent', 'block-出行服务', [node('b3', 'bg')]),
  ]);
  const theme = node('target', '新主题', [
    node('t2', 'img-行李寄存'),
    node('t1', 'img-行李寄存'),
    node('target-parent', 'block-出行服务', [node('t3', 'bg')]),
  ]);
  const names = { 'img-行李寄存': 'luggage-storage', b3: 'travel-background' };
  const before = structuredClone({ baseline, theme, names });
  const initialPlan = planSlices(theme, baseline);
  const needed = requiredSliceNames(theme, baseline);
  assert.equal(needed.length, 3);
  assert.deepEqual(planSlices(theme, baseline), initialPlan);
  assert.deepEqual(requiredSliceNames(theme, baseline, names), []);
  assert.deepEqual(requiredSliceNames(baseline, undefined, names), []);
  const corrected = planSlices(theme, baseline, names);
  assert.deepEqual(Object.keys(corrected).sort(), ['items', 'missing']);
  assert.deepEqual(
    corrected.items.map((item) => item.filename),
    filenames(baseline, names),
  );
  assert.ok(corrected.items.every((item) => !item.filename.startsWith('image-')));
  assert.equal(new Set(corrected.items.map((item) => item.filename)).size, 3);
  assert.deepEqual({ baseline, theme, names }, before);
});
