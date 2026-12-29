import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { prepareSlices } from '../src/functions/d2c/run/slices';
import { inspectSliceManifest, sliceHash } from '../src/functions/d2c/run/sliceCache';

/** Local protected-file and design substitutes; never use live credentials or URLs. */
async function fixture(t: import('node:test').TestContext, artwork?: unknown[]) {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'slice-incremental-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const state = { version: 'v1' as string | null, root: '1:2', fail: '', change: 0, extra: false };
  const calls: string[] = [];
  const manifestPath = '.d2c-cache/key/slice-manifest-page.json';
  const partialPath = '.d2c-cache/key/slice-partial-page.json';
  async function save(relative: string, content: string | Buffer) {
    const filename = path.join(workspace, relative);
    await fs.mkdir(path.dirname(filename), { recursive: true });
    await fs.writeFile(filename, content);
  }
  const options = {
    workspace,
    figmaUrl: 'https://www.figma.com/design/key/?node-id=1-2',
    slug: 'page',
    assetsDir: 'static',
    scope: 'fixed',
    signal: new AbortController().signal,
    assertLease: async () => {},
    saveText: save,
    saveBinary: save,
    request: async (address: string, kind: 'json' | 'image') => {
      const url = new URL(address);
      if (url.pathname.endsWith('/nodes'))
        return Buffer.from(
          JSON.stringify({
            version: state.version,
            nodes: {
              [state.root]: {
                document: {
                  id: state.root,
                  name: 'Page',
                  children: artwork ?? [
                    { id: '2:1', name: 'img-first', opacity: state.change },
                    { id: '2:2', name: 'img-second' },
                    ...(state.extra ? [{ id: '2:3', name: 'img-third' }] : []),
                  ],
                },
              },
            },
          }),
        );
      if (kind === 'json') {
        const node = url.searchParams.get('ids')!;
        calls.push(node);
        if (node === state.fail) throw new Error('offline failure');
        return Buffer.from(
          JSON.stringify({ images: { [node]: `https://assets.example/${node}` } }),
        );
      }
      const png = Buffer.alloc(25);
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png);
      png.writeUInt32BE(20, 16);
      png.writeUInt32BE(20, 20);
      png[24] = Number(url.pathname.slice(-1)) + state.change;
      return png;
    },
  };
  const read = async () =>
    JSON.parse(await fs.readFile(path.join(workspace, manifestPath), 'utf8'));
  return { options, state, calls, save, read, manifestPath, partialPath };
}

test('same-version node evidence is selective; code-only repeated prepares need no export', async (t) => {
  const f = await fixture(t);
  await prepareSlices(f.options);
  for (const change of [1, 2]) {
    f.state.change = change;
    f.calls.length = 0;
    const result = await prepareSlices(f.options);
    assert.deepEqual(f.calls, ['2:1']);
    assert.equal(result.reused, true);
  }
  await fs.unlink(path.join(f.options.workspace, f.partialPath));
  f.calls.length = 0;
  await prepareSlices(f.options);
  assert.deepEqual(f.calls, []);
  await f.save('static/theme-page/second.png', 'corrupt');
  await prepareSlices(f.options);
  assert.deepEqual(f.calls, ['2:2']);
});

test('new versions reuse proven nodes while root, scope and export scale changes require fresh exports', async (t) => {
  const f = await fixture(t);
  await prepareSlices(f.options);
  f.calls.length = 0;
  f.state.version = 'v2';
  await prepareSlices(f.options);
  assert.deepEqual(f.calls, []);
  f.calls.length = 0;
  f.state.root = '1:3';
  const options = { ...f.options, figmaUrl: f.options.figmaUrl.replace('1-2', '1-3') };
  await prepareSlices(options);
  assert.deepEqual(f.calls, ['2:1', '2:2']);
  f.calls.length = 0;
  await prepareSlices({ ...options, scope: 'scale=3' });
  assert.deepEqual(f.calls, ['2:1', '2:2']);
  // Evidence for a different export recipe must never be accepted, even with valid PNG bytes.
  for (const relative of [f.partialPath, f.manifestPath]) {
    const raw = JSON.parse(await fs.readFile(path.join(f.options.workspace, relative), 'utf8'));
    for (const item of raw.entries ?? []) item.fingerprint = sliceHash('scale=3');
    for (const entry of raw.themes?.[0]?.entries ?? []) entry.fingerprint = sliceHash('scale=3');
    await f.save(relative, JSON.stringify(raw));
  }
  f.calls.length = 0;
  await prepareSlices({ ...options, scope: 'scale=3' });
  assert.deepEqual(f.calls, ['2:1', '2:2']);
});

test('no design revision means node equality alone cannot prove reuse', async (t) => {
  const f = await fixture(t);
  f.state.version = null;
  await prepareSlices(f.options);
  f.calls.length = 0;
  await prepareSlices(f.options);
  assert.deepEqual(f.calls, ['2:1', '2:2']);
});

test('unproven supplemental entries stay historical and are rejected by real IMG reconciliation', async (t) => {
  const f = await fixture(t);
  await prepareSlices(f.options);
  const old = await f.read();
  const extraPath = 'static/theme-page/supplement.png';
  await f.save(
    extraPath,
    await fs.readFile(path.join(f.options.workspace, 'static/theme-page/first.png')),
  );
  old.themes[0].entries.push({
    nodeId: '9:9',
    name: 'supplement',
    filename: 'supplement.png',
    filepath: extraPath,
    supplemental: true,
  });
  old.themes[0].hit++;
  await f.save(f.manifestPath, JSON.stringify(old));
  await f.save(
    '.d2c-cache/key/asset-urls.json',
    JSON.stringify({ images: { [extraPath]: 'https://assets.example/supplement.png' } }),
  );
  await fs.unlink(path.join(f.options.workspace, f.partialPath));
  f.state.extra = true;
  const result = await prepareSlices(f.options);
  assert.ok(!result.manifest.themes[0].entries.some((e) => e.supplemental));
  assert.ok(result.manifest.history.entries.some((e) => e.supplemental));
  assert.equal(result.manifest.themes[0].hit, 3);
  const files = await Promise.all(
    result.manifest.themes[0].entries.map(async (e) => {
      const bytes = await fs.readFile(path.join(f.options.workspace, e.filepath));
      return { path: e.filepath, kind: 'asset', size: bytes.length, sha256: sliceHash(bytes) };
    }),
  );
  assert.equal(inspectSliceManifest(JSON.stringify(result.manifest), 'page', files).total, 3);
  for (const skill of ['pp-d2c', 'pp-d2c-rn']) {
    const source = await fs.readFile(
      `pixelprint/templates/skills/${skill}/bin/check-rules.mjs`,
      'utf8',
    );
    const start = source.indexOf('function checkImageReconciliation(');
    const end = source.indexOf('\nfunction ', start + 1);
    const check = new Function(
      'fs',
      'path',
      `${source.slice(start, end)}; return checkImageReconciliation;`,
    )(syncFs, path);
    const product = {
      jsx: [{ content: '<img src="https://assets.example/supplement.png" />' }],
      style: [],
    };
    assert.equal(check(f.options.workspace, 'key', product).violations[0].rule, 'IMG-reconcile');
    product.jsx[0].content = '<img src="first.png" />';
    assert.deepEqual(check(f.options.workspace, 'key', product).violations, []);
    product.jsx[0].content += '<img src="unknown.png" />';
    assert.equal(check(f.options.workspace, 'key', product).violations[0].rule, 'IMG-reconcile');
  }
  assert.match(
    await fs.readFile(path.join(f.options.workspace, '.d2c-cache/key/asset-urls.json'), 'utf8'),
    /supplement/,
  );
});

test('failure halfway demotes the old ledger and preserves successful node evidence for retry', async (t) => {
  const f = await fixture(t);
  await prepareSlices(f.options);
  const before = await f.read();
  f.state.extra = true;
  f.state.fail = '2:3';
  await assert.rejects(prepareSlices(f.options), /offline failure/);
  const interrupted = await f.read();
  assert.deepEqual(interrupted.themes[0].entries, []);
  assert.equal(interrupted.themes[0].miss > 0, true);
  assert.ok(
    interrupted.history.entries.some(
      (entry: { filepath: string }) => entry.filepath === before.themes[0].entries[0].filepath,
    ),
  );
  f.state.fail = '';
  f.calls.length = 0;
  await prepareSlices(f.options);
  assert.deepEqual(f.calls, ['2:3']);
});

test('legacy manifest without design retains materialized node records; registered exports survive reconstruction', async (t) => {
  const f = await fixture(t);
  await prepareSlices(f.options);
  const old = await f.read();
  delete old.design;
  const first = old.themes[0].entries[0];
  const bytes = await fs.readFile(path.join(f.options.workspace, first.filepath));
  const legacy = 'static/theme-page/legacy.png';
  const exported = 'static/theme-page/exported.png';
  await f.save(legacy, bytes);
  await f.save(exported, bytes);
  old.themes[0].entries = [
    {
      ...first,
      filename: 'legacy.png',
      filepath: legacy,
      fingerprint: undefined,
      sha256: undefined,
      size: undefined,
    },
  ];
  old.themes[0].hit = 1;
  await f.save(f.manifestPath, JSON.stringify(old));
  await f.save(
    '.d2c-cache/key/image-exports.json',
    JSON.stringify({
      images: [
        { path: exported, nodeId: '2:1' },
        { path: 'static/theme-other/unrelated.png', nodeId: '2:1' },
        { path: 'static/theme-page/missing.png', nodeId: '2:2' },
      ],
    }),
  );
  await fs.unlink(path.join(f.options.workspace, f.partialPath));
  const result = await prepareSlices(f.options);
  const entries = result.manifest.history.entries;
  assert.ok(
    !result.manifest.themes[0].entries.some(
      (e) => e.filepath === legacy || e.filepath === exported,
    ),
  );
  assert.ok(entries.some((e) => e.filepath === legacy));
  assert.ok(entries.some((e) => e.filepath === exported && e.supplemental));
  assert.ok(!entries.some((e) => /missing|unrelated/.test(e.filepath)));
  assert.deepEqual(
    f.calls,
    ['2:1', '2:2', '2:1', '2:2'],
    'legacy ledger is retained but is not export reuse evidence',
  );
});

test('checkpoint failure mid-run leaves history separate and keeps committed node evidence', async (t) => {
  const f = await fixture(t);
  await prepareSlices(f.options);
  const before = await f.read();
  f.state.change = 1;
  let partialWrites = 0;
  await assert.rejects(
    prepareSlices({
      ...f.options,
      saveText: async (relative, content) => {
        if (relative === f.partialPath && ++partialWrites === 3)
          throw new Error('checkpoint storage failed');
        await f.save(relative, content);
      },
    }),
    /checkpoint storage failed/,
  );
  const interrupted = await f.read();
  assert.deepEqual(interrupted.themes[0].entries, []);
  assert.equal(interrupted.themes[0].miss > 0, true);
  assert.ok(
    interrupted.history.entries.some(
      (entry: { filepath: string }) => entry.filepath === before.themes[0].entries[0].filepath,
    ),
  );
  f.calls.length = 0;
  await prepareSlices(f.options);
  assert.deepEqual(f.calls, [], 'the successful first checkpoint survives the failed later save');
});

test('changed-version renamed paths stay historical across rebuilds and fail H5/RN reconciliation', async (t) => {
  const f = await fixture(t);
  await prepareSlices(f.options);
  f.state.version = 'v2';
  const options = { ...f.options, names: { '2:1': 'fresh-hero' } };
  for (let run = 0; run < 2; run++) {
    const result = await prepareSlices(options);
    assert.ok(result.manifest.history.entries.some((e) => e.filepath.endsWith('/first.png')));
    assert.ok(!result.manifest.themes[0].entries.some((e) => e.filepath.endsWith('/first.png')));
    for (const skill of ['pp-d2c', 'pp-d2c-rn']) {
      const source = await fs.readFile(
        `pixelprint/templates/skills/${skill}/bin/check-rules.mjs`,
        'utf8',
      );
      const start = source.indexOf('function checkImageReconciliation(');
      const end = source.indexOf('\nfunction ', start + 1);
      const check = new Function(
        'fs',
        'path',
        `${source.slice(start, end)}; return checkImageReconciliation;`,
      )(syncFs, path);
      const product = { jsx: [{ content: '<img src="first.png" />' }], style: [] };
      assert.equal(check(f.options.workspace, 'key', product).violations[0].rule, 'IMG-reconcile');
      product.jsx[0].content = '<img src="fresh-hero.png" />';
      assert.deepEqual(check(f.options.workspace, 'key', product).violations, []);
    }
    const currentPaths = result.manifest.themes[0].entries.map((e) => e.filepath);
    const files = await Promise.all(
      currentPaths.map(async (relative) => {
        const bytes = await fs.readFile(path.join(f.options.workspace, relative));
        return { path: relative, kind: 'asset', size: bytes.length, sha256: sliceHash(bytes) };
      }),
    );
    const inspected = inspectSliceManifest(JSON.stringify(result.manifest), 'page', files);
    assert.ok(
      !inspected.images.some((e) => e.path.endsWith('/first.png')),
      'cache evidence includes current images only',
    );
    assert.equal(
      new Set(result.manifest.history.entries.map((e) => e.filepath)).size,
      result.manifest.history.entries.length,
    );
  }
});

test('first run without fingerprints exports a ten-node list group only once, matching HEAD', async (t) => {
  const f = await fixture(t);
  const original = f.options.request;
  const options = {
    ...f.options,
    request: async (address: string, kind: 'json' | 'image') => {
      if (new URL(address).pathname.endsWith('/nodes'))
        return Buffer.from(
          JSON.stringify({
            version: 'v1',
            nodes: {
              '1:2': {
                document: {
                  id: '1:2',
                  name: 'Page',
                  children: [
                    {
                      id: '3:1',
                      name: 'list-cards',
                      children: Array.from({ length: 10 }, (_, i) => ({
                        id: `4:${i + 1}`,
                        name: `img-card-${i + 1}`,
                        fills: [{ type: 'IMAGE', imageRef: 'same-image' }],
                        absoluteBoundingBox: { x: 0, y: i * 10, width: 10, height: 10 },
                      })),
                    },
                  ],
                },
              },
            },
          }),
        );
      return original(address, kind);
    },
  };
  const result = await prepareSlices(options);
  assert.deepEqual(f.calls, ['4:1'], 'HEAD exports once per list/imageRef/size group');
  assert.equal(result.manifest.themes[0].entries.length, 10);
  assert.equal(
    result.manifest.themes[0].entries.filter((e) => e.sharedFromReason === 'list-isomorphic')
      .length,
    9,
  );
  f.calls.length = 0;
  await prepareSlices(options);
  assert.deepEqual(f.calls, [], 'code-only repeat with unchanged design reuses fingerprints');
});

test('matching vector icons export once, keep distinct child mappings on resume and invalidate on edit', async (t) => {
  const arrow = (id: number, x: number) => ({
    id: '1:' + id,
    name: 'Group',
    type: 'GROUP',
    absoluteBoundingBox: { x, y: 0, width: 14, height: 14 },
    children: [0, 1].map((i) => ({
      id: '2:' + (id + i),
      name: 'Vector',
      type: 'VECTOR',
      absoluteBoundingBox: { x: x + i, y: 0, width: 12, height: 11 },
      fillGeometry: [{ path: 'M0 0 L12 5 L0 11 Z' }],
    })),
  });
  const icons = [arrow(612, 0), arrow(620, 50), arrow(628, 100)];
  icons[2].children[0].fillGeometry = [];
  const f = await fixture(t, icons);
  const options = { ...f.options, target: 'rn' };
  await prepareSlices(options);
  assert.deepEqual(f.calls, ['1:612', '1:628']);
  const entries = (await f.read()).themes[0].entries;
  assert.equal(entries[1].sharedFromReason, 'artwork-identical');
  assert.equal(entries[1].filepath, entries[0].filepath);
  assert.deepEqual(entries[1].coveredNodeIds, ['2:620', '2:621']);
  f.calls.length = 0;
  await prepareSlices(options);
  assert.deepEqual(f.calls, []);
  assert.deepEqual((await f.read()).themes[0].entries[1].coveredNodeIds, ['2:620', '2:621']);
  icons[1].children[0].fillGeometry[0].path = 'M0 0 L1 1 L0 2 Z';
  await prepareSlices(options);
  assert.deepEqual(f.calls, ['1:620']);
});

test('decorative lettering is exported once with its parent, restored on resume and reclassified on edit', async (t) => {
  const bounds = { x: 0, y: 0, width: 180, height: 140 };
  const label = {
    id: '1:567',
    name: 'Text',
    type: 'TEXT',
    characters: 'XXX学校',
    absoluteBoundingBox: { x: 135, y: 40, width: 12, height: 3 },
  };
  const f = await fixture(t, [
    {
      id: '1:554',
      name: 'illustration',
      type: 'FRAME',
      absoluteBoundingBox: bounds,
      children: [
        {
          id: '1:556',
          name: 'portrait',
          type: 'RECTANGLE',
          absoluteBoundingBox: bounds,
          fills: [{ type: 'IMAGE', imageRef: 'photo' }],
        },
        label,
      ],
    },
  ]);
  await prepareSlices(f.options);
  assert.deepEqual(f.calls, ['1:554']);
  f.calls.length = 0;
  await prepareSlices(f.options);
  assert.deepEqual(f.calls, []);
  assert.deepEqual((await f.read()).themes[0].entries[0].decorativeTextNodeIds, ['1:567']);
  label.characters = '立即购票';
  await prepareSlices(f.options);
  assert.deepEqual((await f.read()).themes[0].entries, []);
});

test('33 张页面跨版本只重导四个楼层，后续新增、移出和复用按节点计数', async (t) => {
  const layers = Array.from({ length: 33 }, (_, i) => ({
    id: '2:' + (i + 1),
    name: 'img-louceng' + (i + 1),
    opacity: 1,
  }));
  const f = await fixture(t, layers);
  const saves: string[] = [];
  const options = {
    ...f.options,
    saveBinary: async (file: string, b: Buffer) => {
      saves.push(file);
      await f.save(file, b);
    },
  };
  await prepareSlices(options);
  f.calls.length = 0;
  saves.length = 0;
  f.state.version = 'v2';
  for (const layer of layers.slice(0, 4)) layer.opacity = 0.5;
  const result = await prepareSlices(options);
  assert.deepEqual(f.calls, ['2:1', '2:2', '2:3', '2:4']);
  assert.deepEqual(result.manifest.changes, { added: 0, changed: 4, reused: 29, removed: 0 });
  assert.ok(saves.length <= 4);
  layers.splice(1, 1, { id: '3:1', name: 'img-new', opacity: 1 });
  f.state.version = 'v3';
  const next = await prepareSlices(options);
  assert.deepEqual(next.manifest.changes, { added: 1, changed: 0, reused: 32, removed: 1 });
  assert.ok(!next.manifest.themes[0].entries.some((e) => e.nodeId === '2:2'));
});

test('旧补切按当前可见节点补证，跨版本复用，中断重试保留，隐藏后移入历史', async (t) => {
  const manual = { id: '2:9', name: 'arrow', visible: true, opacity: 1 };
  const f = await fixture(t, [{ id: '2:1', name: 'img-first' }, manual]);
  await prepareSlices(f.options);
  const first = await f.read();
  const file = 'static/theme-page/arrow-step.png';
  await f.save(file, 'old');
  first.themes[0].entries.push({
    nodeId: manual.id,
    supplemental: true,
    name: 'arrow',
    filename: 'arrow-step.png',
    filepath: file,
  });
  first.themes[0].hit++;
  await f.save(f.manifestPath, JSON.stringify(first));
  f.calls.length = 0;
  f.state.version = 'v2';
  f.state.fail = manual.id;
  await assert.rejects(prepareSlices(f.options), /offline failure/);
  f.state.fail = '';
  const resumed = await prepareSlices(f.options);
  assert.deepEqual(f.calls, [manual.id, manual.id]);
  assert.equal(resumed.manifest.themes[0].entries.find((e) => e.supplemental)?.filepath, file);
  f.calls.length = 0;
  f.state.version = 'v3';
  await prepareSlices(f.options);
  assert.deepEqual(f.calls, []);
  manual.opacity = 0.5;
  await prepareSlices(f.options);
  assert.deepEqual(f.calls, [manual.id]);
  manual.visible = false;
  const next = await prepareSlices(f.options);
  assert.ok(!next.manifest.themes[0].entries.some((e) => e.supplemental));
  assert.ok(next.manifest.history.entries.some((e) => e.filepath === file));
});

test('共享图的原始文件变化后，其他节点不能误用被覆盖的地址', async (t) => {
  const children = [
    { id: '2:1', name: 'img-first', opacity: 1 },
    { id: '3:1', name: 'img-other', opacity: 1 },
  ];
  const f = await fixture(t, children);
  const initial = await prepareSlices(f.options);
  assert.equal(initial.manifest.themes[0].entries[1].sharedFrom, '2:1');
  f.state.version = 'v2';
  children[0].opacity = 0.5;
  const result = await prepareSlices({
    ...f.options,
    request: async (address, kind) => {
      const bytes = await f.options.request(address, kind);
      if (kind === 'image' && address.endsWith('2:1')) bytes[24]++;
      return bytes;
    },
  });
  assert.notEqual(
    result.manifest.themes[0].entries[0].filepath,
    result.manifest.themes[0].entries[1].filepath,
  );
});

test('已登记的历史补切经新导出恢复，缺乏登记的历史文件不能通过核验', async (t) => {
  const f = await fixture(t, [
    { id: '2:3', name: 'arrow' },
    { id: '2:4', name: 'other' },
  ]);
  await prepareSlices(f.options);
  const manifest = await f.read();
  for (const id of ['2:3', '2:4']) {
    const filename = 'icon-' + id.slice(-1) + '.png';
    const filepath = 'static/theme-page/' + filename;
    await f.save(filepath, 'previous');
    manifest.history.entries.push({
      nodeId: id,
      filename,
      filepath,
      name: 'old',
      supplemental: true,
    });
  }
  await f.save(f.manifestPath, JSON.stringify(manifest));
  await f.save(
    '.d2c-cache/key/image-exports.json',
    JSON.stringify({ images: [{ nodeId: '2:3', path: 'static/theme-page/icon-3.png' }] }),
  );
  const result = await prepareSlices(f.options);
  assert.deepEqual(f.calls, ['2:3']);
  assert.deepEqual(
    result.manifest.themes[0].entries.map((entry) => entry.nodeId),
    ['2:3'],
  );
  assert.deepEqual(
    result.manifest.history.entries.map((entry) => entry.nodeId),
    ['2:4'],
  );
});

test('矢量路径变化和缺失时保守刷新，其他兄弟节点继续复用', async (t) => {
  const vector = { id: '2:1', name: 'img-arrow', type: 'VECTOR', fillGeometry: [{ path: 'M1 1' }] };
  const f = await fixture(t, [vector, { id: '2:2', name: 'img-other' }]);
  await prepareSlices(f.options);
  f.calls.length = 0;
  f.state.version = 'v2';
  await prepareSlices(f.options);
  assert.deepEqual(f.calls, []);
  vector.fillGeometry[0].path = 'M2 2';
  await prepareSlices(f.options);
  vector.fillGeometry = [];
  await prepareSlices(f.options);
  f.state.version = 'v3';
  await prepareSlices(f.options);
  assert.deepEqual(f.calls, ['2:1', '2:1', '2:1']);
});

test('全透明虚线在首次导出和增量命中时均显式标识，不重复向设计平台导出', async (t) => {
  const f = await fixture(t, [{ id: '2:1', name: 'img-xuxian', type: 'LINE' }]);
  const png = new PNG({ width: 327, height: 1 });
  png.data.fill(0);
  const request = f.options.request;
  f.options.request = async (address, kind) =>
    kind === 'image' ? Buffer.from(PNG.sync.write(png)) : request(address, kind);
  for (let i = 0; i < 2; i++) {
    const result = await prepareSlices(f.options);
    assert.equal(result.manifest.themes[0].entries[0]?.transparent, true);
  }
  assert.deepEqual(f.calls, ['2:1']);
});
