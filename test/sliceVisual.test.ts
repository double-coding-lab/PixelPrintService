import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { PNG } from 'pngjs';
import { sliceAlpha } from '../src/functions/d2c/run/sliceAlpha';
import { sliceTargets } from '../src/functions/d2c/preview/layoutBaseline';
import {
  runLocalPreviewCapture,
  type PreviewCaptureResult,
} from '../src/functions/d2c/preview/capture';
import {
  auditSlices,
  sliceProbeSchema,
  type SliceTarget,
} from '../src/functions/d2c/preview/sliceAudit';

function raster(w: number, h: number, alpha: number, light = 0) {
  const png = new PNG({ width: w, height: h });
  png.data.fill(light);
  for (let i = 3; i < png.data.length; i += 4) png.data[i] = alpha;
  return png;
}
function check(b: Buffer) {
  return sliceAlpha(b, createHash('sha256').update(b).digest('hex'));
}

test('all PNG filters, 327x1 line, sparse alpha across inflate blocks and invalid input', async () => {
  for (const filterType of [0, 1, 2, 3, 4]) {
    const image = raster(327, 1, 0, 255);
    assert.equal(await check(PNG.sync.write(image, { filterType })), 'empty');
    image.data[image.data.length - 1] = 1;
    assert.equal(await check(PNG.sync.write(image, { filterType })), 'visible');
  }
  const large = raster(403, 303, 0);
  assert.equal(await check(PNG.sync.write(large)), 'empty');
  large.data[large.data.length - 1] = 255;
  const b = PNG.sync.write(large);
  assert.equal(await check(b), 'visible');
  assert.equal(await check(b), 'visible');
  assert.equal(await check(b.subarray(0, -4)), 'unknown');
  assert.equal(await check(Buffer.from('invalid')), 'unknown');
});
const base = 'http://localhost:8080/files/test/';
const url = base + 'icon.png';
function target(id: string): SliceTarget {
  return { id, alpha: 'visible', path: 'asset/' + id + '.png', url };
}
test('cached design targets scale, keep marked TEXT, use stroke bounds and omit merged descendants, ambiguous or hidden nodes', () => {
  const value = {
    id: 'root',
    absoluteBoundingBox: { x: 100, y: 50, width: 750, height: 1600 },
    children: [
      {
        id: 'a',
        type: 'TEXT',
        absoluteBoundingBox: { x: 124, y: 154, width: 60, height: 60 },
        children: [{ id: 'b' }],
      },
      { id: 'c', visible: false },
      { id: 'd' },
      { id: 'e', type: 'LINE', absoluteRenderBounds: { x: 100, y: 60, width: 654, height: 2 } },
    ],
  };
  const map = new Map([
    ['main', ['a', 'b', 'c', 'd', 'e'].map(target)],
    ['other', [{ ...target('d'), path: 'other' }]],
  ]);
  map.get('main')![4].alpha = 'empty';
  const all = sliceTargets({ value, id: 'root' }, map, { 'asset/a.png': url });
  assert.deepEqual(
    all.map((t) => [t.id, t.box]),
    [
      ['e', [0, 5, 327, 1]],
      ['a', [12, 52, 30, 30]],
    ],
  );
  assert.equal(all[1].url, url);
  assert.deepEqual(
    sliceTargets({ value, id: 'root' }, map, {}, 'a').map((t) => t.id),
    ['a'],
  );
});
test('build-only WebP replacement is not proof of a wrong source and clipped screenshots cannot prove occlusion', () => {
  const assets = [{ url: base + 'preview.webp', content: '', mimeType: 'image/webp' }];
  const audit = auditSlices(
    [target('x'), { ...target('y'), url: assets[0].url }],
    [
      { id: 'x', state: 'image', asset: 0 },
      { id: 'y', state: 'image', asset: 0, covered: 'image', box: [0, 0, 30, 30] },
    ],
    assets,
    { width: 375, height: 1754 } as PreviewCaptureResult,
  );
  assert.equal(audit.failures, 0);
  assert.equal(audit.unverified, 2);
  assert.deepEqual(
    audit.issues.map((i) => i.reason),
    ['unknown', 'suspect'],
  );
});

test('bounded protocol and explicit uncertainty for old renderers, hidden layers and inconsistent geometry', () => {
  const targets = Array.from({ length: 99 }, (_, i) => ({
    ...target(String(i)),
    url: undefined,
    box: [1, 1, 3, 3],
  }));
  const capture = {} as PreviewCaptureResult;
  assert.equal(
    sliceProbeSchema.safeParse(targets.map((t) => ({ id: t.id, state: 'image' }))).success,
    false,
  );
  assert.equal(sliceProbeSchema.safeParse([{ id: 'a', state: 'image', url }]).success, false);
  const old = auditSlices(targets, undefined, [], capture);
  assert.equal(old.unverified, 96);
  assert.equal(old.truncated, true);
  assert.equal(old.failures, 0);
  assert.equal(old.issues.length, 10);
  const report = auditSlices(
    targets.slice(0, 5),
    [
      { id: '0', state: 'image', covered: 'uncertain' },
      { id: '1', state: 'hidden' },
      { id: '2', state: 'duplicate' },
      { id: '3', state: 'image', box: [15, 15, 3, 3] },
      { id: '4', state: 'broken' },
    ],
    [],
    capture,
  );
  assert.deepEqual(
    report.issues.map((i) => i.reason),
    ['suspect', 'hidden', 'missing', 'geometry', 'broken'],
  );
  assert.equal(report.failures, 1);
});
test(
  'Chromium: distinguish a painted cover, KV cover, transparent hit layer, text substitution, wrong asset and CSS line recovery',
  { skip: process.env.PREVIEW_CAPTURE_LOCAL_TEST !== '1' },
  async (t) => {
    const icon = raster(60, 60, 0);
    for (let y = 10; y < 50; y++)
      for (let x = 20; x < 26; x++) icon.data[(y * 60 + x) * 4 + 3] = 255;
    const files = [
      PNG.sync.write(icon),
      PNG.sync.write(raster(60, 60, 255, 255)),
      PNG.sync.write(raster(327, 1, 0)),
    ];
    let downloads = 0;
    t.mock.method(globalThis, 'fetch', async (src: string | URL) => {
      downloads++;
      const name = new URL(src).pathname.split('/').pop();
      return new Response(
        new Uint8Array(files[name === 'icon.png' ? 0 : name === 'blank.png' ? 2 : 1]),
        {
          headers: { 'Content-Type': 'image/png' },
        },
      );
    });
    const targets = ['back', 'solid', 'hit', 'title', 'wrong'].map(target);
    targets.push({ ...target('line'), alpha: 'empty', line: true, url: base + 'blank.png' });
    for (const fixed of [false, true]) {
      const html =
        '<!doctype html><style>body{margin:0}img,div,span{position:absolute;width:30px;height:30px;top:52px}</style><body>' +
        targets
          .slice(0, 5)
          .map(({ id }, i) => {
            const attrs = ' data-node-id="' + id + '" style="left:' + (12 + i * 50) + 'px"';
            if (!fixed && id === 'title') return '<span' + attrs + '>private text</span>';
            return (
              '<img' + attrs + ' src="' + (!fixed && id === 'wrong' ? base + 'kv.png' : url) + '">'
            );
          })
          .join('') +
        '<div style="left:112px"></div>' +
        (fixed
          ? '<div data-node-id="line" style="top:140px;width:327px;height:0;border-top:1px dashed black"></div>'
          : '<img data-node-id="kv" src="' +
            base +
            'kv.png" style="top:0;width:50px;height:100px"><div style="left:62px;background:white"></div><img data-node-id="line" src="' +
            base +
            'blank.png" style="top:140px;width:327px;height:1px">');
      const result = await runLocalPreviewCapture({
        target: 'h5',
        signal: AbortSignal.timeout(45000),
        sliceTargets: targets,
        inspection: {
          actions: [{ type: 'expect', state: 'visible', selector: '[data-node-id="hit"]' }],
        },
        files: [{ path: 'index.html', mimeType: 'text/html', content: Buffer.from(html) }],
      });
      assert.equal(result.interaction?.passed, true);
      const report = result.sliceAudit!;
      assert.equal(report.checked, 6, JSON.stringify(result.errors));
      assert.doesNotMatch(JSON.stringify(report), /private text|https:|base64/);
      assert.equal('sliceProbe' in result, false);
      assert.deepEqual(
        report.issues.map((i) => [i.id, i.reason, i.blocker ?? '']),
        fixed
          ? []
          : [
              ['back', 'covered', 'kv'],
              ['solid', 'covered', ''],
              ['title', 'text', ''],
              ['wrong', 'wrong', ''],
              ['line', 'transparent', ''],
            ],
      );
      assert.equal(report.failures, fixed ? 0 : 5);
      assert.deepEqual(result.errors, fixed ? [] : [{ code: 'SLICE_VISUAL_FAILED' }]);
    }
    assert.equal(downloads, 4);
  },
);
