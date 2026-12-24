import { supplementalArtwork } from '../src/functions/d2c/run/autoSlices';
import {
  reconcileMergedImages,
  nestedSliceTarget,
  mergedSliceSummary,
  reusablePng,
  prioritizeMergedSlice,
} from '../src/functions/d2c/run/mergedSlices';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  planDesignPaint,
  type DesignPaintNode as Node,
} from '../src/functions/d2c/run/designPaint';
import { planSlices, type SliceItem } from '../src/functions/d2c/run/slicePlan';
import { imageSliceExpectations } from '../src/functions/d2c/run/imageCoverage';
import { inspectRnImageReferences } from '../src/functions/d2c/run/rnImageReferences';

const box = (width = 24, height = 24, x = 0) => ({ width, height, x, y: 0 });
const gradient = {
  type: 'GRADIENT_LINEAR',
  gradientStops: [0, 1].map((position) => ({ position, color: { r: 1, g: 0, b: 0, a: position } })),
};
const vector = (id: string, extra: Partial<Node> = {}): Node => ({
  id,
  name: 'Vector',
  type: 'VECTOR',
  absoluteBoundingBox: box(),
  ...extra,
});
const group = (id: string, children: Node[], extra: Partial<Node> = {}): Node => ({
  id,
  name: 'Group',
  type: 'GROUP',
  absoluteBoundingBox: box(),
  children,
  ...extra,
});

function plan(children: Node[], target = 'rn', items: SliceItem[] = []) {
  const paint = planDesignPaint(
    group('1:9', children, { type: 'FRAME', absoluteBoundingBox: box(375, 812) }),
    target,
    items,
  );
  return { paint, items };
}

test('welcome illustration: merge Hi only, keep label text and its enclosing frame live', () => {
  const hi = group(
    '1:158',
    [
      vector('1:159', { fills: [gradient] }),
      group('1:160', [vector('1:161', { fills: [gradient] })]),
    ],
    { absoluteBoundingBox: box(51, 51) },
  );
  const doc = group('1:162', [
    group('1:163', [
      vector('1:164'),
      vector('1:165', { isMask: true }),
      vector('1:166'),
      vector('1:167', { type: 'TEXT', name: 'Dynamic label' }),
      vector('1:168'),
    ]),
    vector('1:169'),
    vector('1:170'),
  ]);
  const hero = group(
    '1:154',
    [
      vector('1:155', { isMask: true }),
      vector('1:156', { type: 'RECTANGLE', fills: [{ type: 'IMAGE', imageRef: 'photo' }] }),
      vector('1:157', { type: 'TEXT', visible: false }),
      hi,
      doc,
    ],
    { type: 'FRAME', absoluteBoundingBox: box(180, 140) },
  );
  for (const target of ['h5', 'rn']) {
    const { items, paint } = plan([hero], target);
    assert.deepEqual(
      items.map((i) => i.nodeId),
      ['1:158'],
    );
    assert.deepEqual(items[0].coveredNodeIds, ['1:159', '1:160', '1:161']);
    assert.deepEqual(paint, []);
  }
});

test('honor explicit slices, protect interaction, animation, separate icons and independent exports', () => {
  for (const extra of [
    { type: 'INSTANCE' },
    { name: 'btn-open' },
    { name: 'x-skip' },
    { type: 'TEXT' },
    { animations: [{}] },
    { name: 'animation-bounce' },
    { fills: [{ type: 'IMAGE', gifRef: 'animated' }] },
    { interactions: [{}] },
    { reactions: [{}] },
    { transitionNodeID: '1:9' },
    { exportSettings: [{}] },
    { fills: [{ type: 'VIDEO' }] },
    { effects: [{ type: 'BACKGROUND_BLUR' }] },
  ]) {
    const { items } = plan([group('1:1', [vector('1:2'), vector('1:3', extra)])]);
    assert.deepEqual(items, [], JSON.stringify(extra));
  }
  const pair = [vector('1:10'), vector('1:11')];
  const header = group(
    '1:7',
    [
      group('1:8', pair, { absoluteBoundingBox: box(16, 16) }),
      group('1:9', [vector('1:12'), vector('1:13')], { absoluteBoundingBox: box(16, 16, 32) }),
    ],
    { absoluteBoundingBox: box(48, 16) },
  );
  assert.deepEqual(
    plan([header]).items.map((i) => i.nodeId),
    ['1:8', '1:9'],
  );
  assert.deepEqual(plan([group('1:14', pair, { layoutMode: 'HORIZONTAL' })]).items, []);
  const tag = group('1:5', pair, { name: 'img-arrow' });
  const root = group('1:0', [group('1:1', [tag, vector('1:3')])]);
  const { items } = planSlices({
    id: root.id,
    name: root.name,
    children: [{ id: tag.id, name: tag.name }],
  });
  planDesignPaint(root, 'h5', items);
  assert.deepEqual(
    items.map((i) => i.nodeId),
    ['1:5'],
  );
});

test('protect code gradients, overflow, disjoint graphics, and separate photos', () => {
  const rect = vector('1:2', {
    fills: [gradient],
    fillGeometry: [{ path: 'M0 0 L24 0 L24 24 L0 24 Z' }],
  });
  const photo = vector('1:4', { type: 'RECTANGLE', fills: [{ type: 'IMAGE', imageRef: 'photo' }] });
  for (const target of ['rn']) {
    const { paint, items } = plan([group('1:1', [rect, vector('1:3')])], target);
    assert.deepEqual(items, []);
    assert.equal(paint[0].strategy, 'linear');
  }
  assert.deepEqual(plan([group('1:1', [photo, { ...photo, id: '1:5' }])]).items, []);
  assert.deepEqual(
    plan([
      group('1:1', [photo, vector('1:6', { absoluteBoundingBox: box(24, 24, 100) })], {
        absoluteBoundingBox: box(140, 100),
      }),
    ]).items,
    [],
  );
  assert.deepEqual(
    plan([group('1:1', [vector('1:5'), vector('1:6')], { absoluteRenderBounds: box(30, 30, -3) })])
      .items,
    [],
  );
});

test('merged mask and photo check the parent image source and still reject missing or wrong URLs', () => {
  const artwork = group(
    '1:206',
    [
      vector('1:207', { isMask: true, fills: [gradient] }),
      vector('1:208', {
        type: 'RECTANGLE',
        fills: [{ type: 'IMAGE', imageRef: 'photo' }],
        effects: [{ type: 'DROP_SHADOW' }],
      }),
    ],
    { absoluteBoundingBox: box(351, 200) },
  );
  const { items, paint } = plan([artwork]);
  assert.deepEqual(
    items.map((i) => i.nodeId),
    ['1:206'],
  );
  assert.deepEqual(paint, []);
  const required = [{ nodeId: '1:208', name: 'photo' }];
  const entries = [{ ...items[0], filepath: 'static/photo.png', filename: 'photo.png' }];
  const url = 'https://example.com/photo.png';
  const { expected, issues } = imageSliceExpectations(required, entries, {
    'static/photo.png': url,
  });
  assert.deepEqual(issues, []);
  assert.deepEqual(expected, [{ nodeId: '1:206', url }]);
  assert.equal(imageSliceExpectations(required, entries, {}).issues[0].reason, 'missing_url');
  assert.equal(inspectRnImageReferences([], expected)[0].reason, 'missing_image');
  function check(uri: string) {
    return inspectRnImageReferences(
      [
        {
          path: 'page.tsx',
          content: `import {Image} from 'react-native'; const image=<Image data-node-id="1:206" source={{uri:'${uri}'}}/>`,
        },
      ],
      expected,
    );
  }
  assert.deepEqual(check(url), []);
  assert.equal(check(url + '-wrong')[0].reason, 'wrong_asset');
});

test('static photo and overlays merge across targets, but two separated vectors remain independent', () => {
  const hero = group(
    '1:154',
    [
      vector('1:155', { isMask: true, absoluteBoundingBox: box(180, 124) }),
      vector('1:156', {
        type: 'RECTANGLE',
        fills: [{ type: 'IMAGE', imageRef: 'photo' }],
        absoluteBoundingBox: box(104, 126),
      }),
      vector('1:157', { type: 'TEXT', visible: false }),
      group('1:158', [vector('1:159'), vector('1:161')]),
    ],
    { type: 'FRAME', absoluteBoundingBox: box(180, 140) },
  );
  const row = group(
    '1:7',
    [
      vector('1:8', { absoluteBoundingBox: box(14, 14) }),
      vector('1:9', { absoluteBoundingBox: box(14, 14, 40) }),
    ],
    { absoluteBoundingBox: box(56, 14) },
  );
  for (const target of ['rn', 'h5']) {
    const { items } = plan([hero, row], target);
    assert.deepEqual(
      items.map((i) => i.nodeId),
      ['1:154'],
    );
    assert.deepEqual(items[0].coveredNodeIds, ['1:155', '1:156', '1:158', '1:159', '1:161']);
  }
});

test('nearby or touching controls stay separate even without prototype metadata', () => {
  for (const gap of [0, 1, 2, 3]) {
    const controls = group(
      '2:1',
      [
        vector('2:2', { name: 'Search', absoluteBoundingBox: box(20, 20) }),
        vector('2:3', { name: 'Favorite', absoluteBoundingBox: box(20, 20, 20 + gap) }),
      ],
      { absoluteBoundingBox: box(40 + gap, 20) },
    );
    for (const target of ['h5', 'rn']) assert.deepEqual(plan([controls], target).items, []);
  }
});

test('supplemental student illustration allows only one explicitly identified decorative label', () => {
  const photo = vector('1:556', {
    type: 'RECTANGLE',
    fills: [{ type: 'IMAGE', imageRef: 'photo' }],
  });
  const label = vector('1:567', { type: 'TEXT', characters: 'XXX学校' });
  const make = (text: Node, ...extra: Node[]) =>
    group('1:409', [group('1:554', [photo, group('1:562', [vector('1:564'), text]), ...extra])]);
  const root = make(label);
  assert.equal(supplementalArtwork(root, '1:554'), undefined);
  assert.equal(supplementalArtwork(root, '1:554', '1:564'), undefined);
  assert.deepEqual(supplementalArtwork(root, '1:554', label.id)?.coveredNodeIds, [
    '1:556',
    '1:562',
    '1:564',
    '1:567',
  ]);
  for (const bad of [
    make({ ...label, characters: '￥99' }),
    make({ ...label, boundVariables: { characters: {} } }),
    make(label, { ...label, id: '1:568' }),
    make(label, vector('1:569', { name: 'btn-go' })),
    make(label, vector('1:570', { animations: [{}] })),
    make(label, vector('1:571', { name: 'img-logo' })),
  ]) {
    assert.equal(supplementalArtwork(bad, '1:554', label.id), undefined);
  }
});

test('supplemental wordmark wins over earlier inner slices, without consuming shared or missing assets', () => {
  const root = group('1:0', [
    group('1:1', [vector('1:2', { type: 'RECTANGLE' }), vector('1:3')], {
      absoluteBoundingBox: box(144, 30),
    }),
  ]);
  const artwork = supplementalArtwork(root, '1:1');
  assert.deepEqual(artwork?.coveredNodeIds, ['1:2', '1:3']);
  const child = { nodeId: '1:3', filepath: 'a.png', filename: 'a.png' };
  const parent = { ...artwork, nodeId: '1:1', filepath: 'b.png', filename: 'b.png', scale: 2 };
  const other = { ...child, nodeId: '1:8' };
  const manifest = {
    themes: [{ hit: 3, entries: [child, other, parent] }],
    history: { entries: [] },
    paint: [{ nodeId: '1:2', name: 'layer' }],
  };
  prioritizeMergedSlice(manifest, parent);
  assert.deepEqual(manifest.themes[0], { hit: 2, entries: [other, parent] });
  assert.deepEqual(manifest.history.entries, []);
  assert.deepEqual(manifest.paint, []);
  assert.equal(reusablePng(manifest, '1:3', {}), undefined);
  const urls = { 'b.png': 'https://example.test/b.png' };
  assert.equal(reusablePng(manifest, '1:3', urls), parent);
  assert.equal(reusablePng(manifest, '1:1', urls, 3), undefined);
  assert.equal(reusablePng(manifest, '1:1', urls, 2), parent);
  assert.equal(reusablePng(manifest, '1:8', urls), undefined);
});

test('only actual parent references reconcile fixed R16 and forward R21 in H5 and native JSX', () => {
  const entries = [
    { nodeId: '1:3', filepath: 'hero.png', filename: 'hero.png', coveredNodeIds: ['1:4', '1:5'] },
  ];
  const url = 'https://example.test/hero.png';
  const urls = { 'hero.png': url };
  const keep = [
    { rule: 'R21', nodeId: '1:4', file: '(jsx)' },
    { rule: 'R16', nodeId: '1:9' },
    { rule: 'OTHER', nodeId: '1:5' },
  ];
  const report = JSON.stringify({
    ok: false,
    violations: [
      { rule: 'R16', nodeId: '1:3' },
      { rule: 'R21', nodeId: '1:5', file: '(missing in jsx)' },
      ...keep,
    ],
    checked: ['R16', 'R21', 'OTHER'],
    skipped: [],
  });
  for (const target of ['web', 'native'] as const) {
    const tag =
      target === 'web'
        ? '<img data-node-id="1:3" src={art} />'
        : '<Image data-node-id="1:3" source={{uri:art}} />';
    const check = (body: string) =>
      reconcileMergedImages(
        report,
        entries,
        urls,
        [
          {
            path: 'index.tsx',
            content: `import {Image} from 'react-native'; const art='${url}'; const page=<>${body}</>`,
          },
        ],
        target,
      );
    assert.deepEqual(check(tag).violations, keep);
    assert.equal(check(tag.replace('art', "'wrong'")), undefined);
    assert.equal(check(tag.replace('1:3', '1:5')), undefined);
    assert.equal(check(tag + tag), undefined);
    assert.equal(check(tag + '<Text data-node-id="1:4">示例</Text>'), undefined);
    assert.equal(check(tag + '<img data-node-id="1:5" src={art}/>'), undefined);
    assert.equal(check('{/* ' + tag + ' */}'), undefined);
  }
});

test('one welcome illustration owns the masked portrait, bubble, student card and tiny sample text', () => {
  const school = vector('1:567', {
    type: 'TEXT',
    name: 'XXX学校',
    characters: 'XXX学校',
    style: { fontSize: 2.06 },
    absoluteBoundingBox: box(12, 3, 138),
  });
  const photo = vector('1:556', {
    type: 'RECTANGLE',
    fills: [{ type: 'IMAGE', imageRef: 'portrait' }],
    absoluteBoundingBox: box(104, 126, 37),
  });
  const bubble = group('1:558', [vector('1:559'), vector('1:560')], {
    absoluteBoundingBox: box(51, 51),
  });
  const card = group(
    '1:562',
    [vector('1:564', { absoluteBoundingBox: box(32, 27, 131) }), school],
    { absoluteBoundingBox: box(32, 27, 131) },
  );
  const hero = group(
    '1:554',
    [
      vector('1:555', { isMask: true, fills: [gradient], absoluteBoundingBox: box(180, 140) }),
      photo,
      bubble,
      card,
    ],
    { type: 'FRAME', absoluteBoundingBox: box(180, 140) },
  );
  for (const target of ['rn', 'h5']) {
    const { items, paint } = plan([hero], target);
    assert.deepEqual(
      items.map((i) => i.nodeId),
      [hero.id],
    );
    assert.deepEqual(paint, []);
    const entry = { ...items[0], filepath: 'hero.png', filename: 'hero.png' };
    const manifest = { themes: [{ hit: 1, entries: [entry] }] };
    assert.deepEqual(mergedSliceSummary(manifest).mergedSlices?.[0].decorativeTextNodeIds, [
      school.id,
    ]);
    for (const id of [photo.id, bubble.id, card.id, school.id]) {
      assert.equal(
        reusablePng(manifest, id, { 'hero.png': 'https://example.test/hero.png' }),
        entry,
      );
    }
    assert.deepEqual(supplementalArtwork(group('1:409', [hero]), hero.id)?.decorativeTextNodeIds, [
      school.id,
    ]);
  }
});

test('business, unknown, interactive or oversized text blocks flattening even over a gradient', () => {
  const art = vector('4:1', {
    type: 'RECTANGLE',
    fills: [{ type: 'IMAGE' }],
    absoluteBoundingBox: box(160, 120),
  });
  const label = vector('4:2', {
    type: 'TEXT',
    characters: 'Hi!',
    absoluteBoundingBox: box(12, 8, 40),
  });
  const make = (...labels: Node[]) =>
    group('4:0', [art, ...labels], {
      absoluteBoundingBox: box(160, 120),
      fills: [{ type: 'GRADIENT_DIAMOND' }],
    });
  const demo = { ...label, id: '4:3', characters: '示例' };
  assert.deepEqual(plan([make(label, demo)]).items[0].decorativeTextNodeIds, ['4:2', '4:3']);
  for (const extra of [
    { characters: '去看看' },
    { characters: '学生出行·AI助手' },
    { characters: '张三' },
    { characters: '¥99' },
    { characters: 'XXX学校', name: 'title' },
    { characters: '立即领取', name: '装饰字' },
    { name: 'btn-hi' },
    { boundVariables: { characters: {} } },
    { style: { hyperlink: { url: 'https://example.test' } } },
    { reactions: [{}] },
    { componentPropertyReferences: { characters: 'dynamic' } },
    { style: { fontSize: 24 } },
    { absoluteBoundingBox: box(115, 40, 20) },
  ]) {
    const { items, paint } = plan([make({ ...label, ...extra }, demo)]);
    assert.equal(items.length, 0, JSON.stringify(extra));
    assert.equal(paint[0].strategy, 'isolate');
  }
  assert.equal(
    supplementalArtwork(group('5:1', [make({ ...label, characters: '去看看' })]), '4:0', label.id),
    undefined,
  );
});

test('component evidence must belong to the same complete canvas and file', () => {
  const parent = { figmaUrl: 'https://www.figma.com/design/file/?node-id=0-1' };
  const child = { figmaUrl: 'https://www.figma.com/design/file/?node-id=1-409' };
  const cache = { node: group('0:1', [group('1:409', [vector('1:554')])]), _depth: null };
  assert.equal(nestedSliceTarget(parent, child, cache), true);
  assert.equal(
    nestedSliceTarget(parent, { figmaUrl: child.figmaUrl.replace('file', 'other') }, cache),
    false,
  );
  assert.equal(
    nestedSliceTarget(parent, { figmaUrl: child.figmaUrl.replace('1-409', '1-999') }, cache),
    false,
  );
  assert.equal(nestedSliceTarget(parent, child, { ...cache, _depth: 1 }), false);
  assert.equal(nestedSliceTarget(parent, child, { ...cache, truncatedSuspects: ['1:409'] }), false);
});
