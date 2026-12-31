import './helpers/projectFixture';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { editNode, editRegionTracker } from '../src/functions/d2c/preview/editRegion';
import { runLocalPreviewCapture } from '../src/functions/d2c/preview/capture';
import { createPreviewInspection } from '../src/functions/d2c/preview/inspection';
import type { PreviewService } from '../src/functions/d2c/preview/service';

const entry = 'pages/home/index.tsx';
const styles = 'pages/home/styles.ts';
const css = 'pages/home/index.scss';
const jsx =
  'const el=<View data-node-id="1:2"><Text data-node-id="1:3" className="title" style={styles.title}>旧标题</Text></View>';
const src = new Map([
  [entry, jsx],
  [styles, 'const styles={title:{marginRight:10}}'],
  [css, '.title {color:red;}'],
]);
test('page, native margins and flat styles select a stable layer or a common parent', () => {
  assert.equal(editNode(src, new Map([[entry, jsx.replace('旧', '新')]]), '改标题'), '1:3');
  assert.equal(
    editNode(src, new Map([[styles, 'const styles={title:{marginRight:18}}']]), '间距'),
    '1:2',
  );
  assert.equal(editNode(src, new Map([[css, '.title {color:blue;}']]), '改标题颜色'), '1:3');
});
test('global, shared, ambiguous or newly created sources cannot opt in', () => {
  for (const request of ['整页验收', '全局换肤', '所有标题', 'full page'])
    assert.equal(editNode(src, new Map([[entry, jsx.replace('旧', '新')]]), request), undefined);
  for (const name of ['common/index.tsx', 'pages/home/global.scss', 'pages/home/new.tsx'])
    assert.equal(editNode(src, new Map([[name, jsx]]), '修改标题'), undefined);
  assert.equal(editNode(src, new Map([[entry, jsx.replace('1:3', '1:4')]]), '修改标题'), undefined);
});
function html(color: string, extra = '') {
  return [
    {
      path: 'index.html',
      mimeType: 'text/html',
      content: Buffer.from(
        '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0;background:' +
          color +
          ';height:1750px"><div data-node-id="1:3" style="position:absolute;left:40px;top:1250px;width:160px;height:76px;display:flex;gap:12px"><span>A</span><span>B</span></div>' +
          extra +
          '</body>',
      ),
    },
  ];
}
test(
  'Chromium captures a 2x aligned pair, falls back for invalid targets and preserves full-page requests',
  { skip: process.env.PREVIEW_CAPTURE_LOCAL_TEST !== '1' },
  async (t) => {
    const signal = new AbortController().signal;
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'pp-region-'));
    t.after(() => fs.rm(workspace, { recursive: true, force: true }));
    const image = (await runLocalPreviewCapture({ target: 'h5', files: html('red'), signal }))
      .image;
    const folder = path.join(workspace, '.d2c-cache', 'Sample');
    await fs.mkdir(path.join(folder, 'nodes'), { recursive: true });
    await fs.mkdir(path.join(workspace, 'design-reference'));
    const imagePath = 'design-reference/root-1_1.png';
    await fs.writeFile(path.join(workspace, imagePath), image);
    await fs.writeFile(
      path.join(folder, 'design-reference-1_1.json'),
      JSON.stringify({
        rootNodeId: '1:1',
        fileKey: 'Sample',
        imagePath,
        requestedVersion: null,
        sha256: createHash('sha256').update(image).digest('hex'),
      }),
    );
    await fs.writeFile(
      path.join(folder, 'nodes/1_1.json'),
      JSON.stringify({
        node: {
          id: '1:1',
          absoluteBoundingBox: { x: 500, y: -50, width: 750, height: 3500 },
          children: [
            { id: '1:3', absoluteBoundingBox: { x: 580, y: 2450, width: 320, height: 152 } },
          ],
        },
      }),
    );
    const tracker = editRegionTracker(
      workspace,
      'https://www.figma.com/design/Sample/page?node-id=1-1',
      [{ path: entry, content: jsx }],
    );
    tracker.track(entry, jsx.replace('旧', '新'));
    const resolve = () => tracker.resolve('改标题', entry);
    const region = await resolve();
    assert.ok(region);
    const service = {
      createSession: async () => ({
        current: { entryPath: entry, previewId: 'preview', fileRevision: 2, status: 'ready' },
      }),
      captureInputs: async () => ({ records: [], files: html('blue'), target: 'h5' }),
    } as unknown as PreviewService;
    const api = createPreviewInspection({
      service,
      eid: 'user',
      sessionId: 'test',
      assertLease: async () => {},
      signal,
      capture: runLocalPreviewCapture,
      editRegion: resolve,
    });
    t.after(() => api.close());
    api.changed();
    const pair = JSON.parse(await api.tools.inspect());
    assert.equal(pair.ok, true, JSON.stringify(pair));
    assert.equal(pair.coverage.mode, 'focused', JSON.stringify(pair));
    assert.equal(pair.width, 836);
    assert.equal(pair.height, 248);
    assert.equal(pair.coverage.y, 1226);
    assert.equal(pair.coverage.comparison.actual.gaps[0].px, 12);
    assert.equal(pair.coverage.comparison.expected.y, 1250);
    assert.equal(api.tools.latestPassingCapture()?.page, false);
    const png = (await api.resolveImage(pair.imageRef))!.data;
    const chunks: Buffer[] = [];
    for (let i = 8; i < png.length; ) {
      const n = png.readUInt32BE(i);
      if (png.toString('ascii', i + 4, i + 8) === 'IDAT')
        chunks.push(png.subarray(i + 8, i + 8 + n));
      i += 12 + n;
    }
    const row = inflateSync(Buffer.concat(chunks));
    const bpp = png[25] === 6 ? 4 : 3;
    assert.ok(row[0] <= 4);
    for (let i = 1; i <= pair.width * bpp; i++) {
      const left = i > bpp ? row[i - bpp] : 0;
      if (row[0] === 1 || row[0] === 4) row[i] += left;
      if (row[0] === 3) row[i] += Math.floor(left / 2);
    }
    assert.deepEqual([...row.subarray(1, 4)], [255, 0, 0]);
    assert.deepEqual([...row.subarray(1 + 500 * bpp, 4 + 500 * bpp)], [0, 0, 255]);
    assert.equal(JSON.parse(await api.tools.inspect()).imageRef, pair.imageRef);
    const complete = JSON.parse(await api.tools.inspect(undefined, { fullPage: true }));
    assert.equal(complete.coverage.mode, 'page');
    assert.equal(complete.height, 1750);
    assert.notEqual(complete.imageRef, pair.imageRef);
    const forced = JSON.parse(
      await api.tools.inspect(undefined, { fullPage: true, focusSelector: '[data-node-id="1:3"]' }),
    );
    assert.equal(forced.coverage.mode, 'page');
    assert.equal(forced.imageRef, complete.imageRef);
    for (const target of ['rn'] as const) {
      const value = await runLocalPreviewCapture({
        target,
        files: html('blue'),
        signal,
        region,
        inspection: {},
      });
      assert.equal(value.coverage?.comparison?.nodeId, '1:3');
    }
    for (const files of [
      html('blue', '<span data-node-id="1:3">duplicate</span>'),
      html('blue', '<style>div{display:none!important}</style>'),
    ]) {
      const result = await runLocalPreviewCapture({
        files,
        signal,
        target: 'h5',
        region,
        inspection: {},
      });
      assert.equal(result.coverage?.mode, 'page');
      assert.equal(result.height, 1750);
    }
    await fs.writeFile(path.join(workspace, imagePath), 'stale');
    assert.equal(await resolve(), undefined);
  },
);
