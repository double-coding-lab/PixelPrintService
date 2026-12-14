import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { prepareSlices } from '../src/functions/d2c/run/slices';
import type { FigmaSliceNode } from '../src/functions/d2c/run/slicePlan';

const checker = new URL(
  '../pixelprint/templates/skills/pp-d2c/bin/rules/R08-bg-landing-form.mjs',
  import.meta.url,
).href;

function designs(clipsContent: boolean) {
  const parent = (
    id: string,
    x: number,
    childId: string,
    left: number,
    width: number,
    height: number,
  ): FigmaSliceNode => ({
    id,
    name: 'coupon',
    clipsContent,
    absoluteBoundingBox: { x, y: 110, width: 375, height: 232 },
    children: [
      {
        id: childId,
        name: 'bg-coupon',
        absoluteBoundingBox: { x: x + left, y: 110, width, height },
      },
    ],
  });
  return {
    id: '1:1',
    name: 'page',
    children: [parent('1:2', 100, '2:1', 5.5, 364, 232), parent('1:3', 800, '2:2', -5.5, 386, 243)],
  };
}

function pngHeader(width: number, height: number) {
  const png = Buffer.alloc(25);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(png);
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  return png;
}

/** Drive the same preparation and manifest path used in D2C with offline provider responses. */
async function prepare(t: test.TestContext, images: Buffer[], clipsContent: boolean, trim = false) {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'pp-background-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const document = designs(clipsContent);
  async function save(relative: string, bytes: string | Buffer) {
    const file = path.join(workspace, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes);
  }
  const manifest = '.d2c-cache/key/slice-manifest-page.json';
  await prepareSlices({
    workspace,
    figmaUrl: 'https://www.figma.com/design/key/?node-id=1-1',
    slug: 'page',
    assetsDir: 'static',
    scope: 'test',
    trimTransparentBackgrounds: trim,
    signal: new AbortController().signal,
    assertLease: async () => {},
    saveText: save,
    saveBinary: save,
    request: async (address, kind) => {
      const url = new URL(address);
      if (url.pathname.endsWith('/nodes'))
        return Buffer.from(JSON.stringify({ version: 'v1', nodes: { '1:1': { document } } }));
      if (kind === 'image') return images[Number(url.pathname.at(-1)) - 1];
      assert.equal(url.searchParams.get('use_absolute_bounds'), 'true');
      assert.equal(url.searchParams.get('scale'), '2');
      const nodeId = url.searchParams.get('ids')!;
      return Buffer.from(
        JSON.stringify({ images: { [nodeId]: `https://assets.example/${nodeId}` } }),
      );
    },
  });
  const entries = JSON.parse(await fs.readFile(path.join(workspace, manifest), 'utf8')).themes[0]
    .entries;
  return { entries, workspace, document };
}

test('default preserves narrow and wide background bounds, and honors design clipping', async (t) => {
  const narrow = pngHeader(728, 464);
  const wide = pngHeader(772, 486);
  for (const clips of [false, true]) {
    const { entries, workspace } = await prepare(t, [narrow, wide], clips);
    assert.deepEqual(
      entries.map((entry: { background: unknown }) => entry.background),
      [
        { parentNodeId: '1:2', mount: 'parent', x: 5.5, y: 0, width: 364, height: 232 },
        {
          parentNodeId: '1:3',
          mount: clips ? 'parent' : 'overflow',
          x: -5.5,
          y: 0,
          width: 386,
          height: 243,
        },
      ],
    );
    assert.deepEqual(await fs.readFile(path.join(workspace, entries[0].filepath)), narrow);
    assert.deepEqual(await fs.readFile(path.join(workspace, entries[1].filepath)), wide);
  }
});

test('opt-in crops only transparent borders and compensates both layouts in design units', async (t) => {
  const python = path.resolve('image-compression/.venv/bin/python3');
  try {
    await fs.access(python);
  } catch {
    t.skip('Pillow environment not prepared');
    return;
  }
  const images = [
    [728, 464],
    [772, 486],
  ].map(([width, height]) =>
    execFileSync(
      python,
      [
        '-c',
        `
from PIL import Image
import sys
w,h = ${width},${height}
img = Image.new("RGBA", (w,h))
img.paste((255,255,255,255), (8,4,w-12,h-6))
img.putpixel((9,5),(255,0,0,1))
img.save(sys.stdout.buffer, format="PNG", compress_level=0)
`,
      ],
      { maxBuffer: 4 * 1024 * 1024 },
    ),
  );
  const { entries, workspace } = await prepare(t, images, false, true);
  assert.deepEqual(
    entries.map((entry: { background: unknown }) => entry.background),
    [
      {
        parentNodeId: '1:2',
        mount: 'parent',
        x: 9.5,
        y: 2,
        width: 354,
        height: 227,
        crop: { originalWidth: 728, originalHeight: 464, x: 8, y: 4, width: 708, height: 454 },
      },
      {
        parentNodeId: '1:3',
        mount: 'overflow',
        x: -1.5,
        y: 2,
        width: 376,
        height: 238,
        crop: { originalWidth: 772, originalHeight: 486, x: 8, y: 4, width: 752, height: 476 },
      },
    ],
  );
  const cropped = await Promise.all(
    entries.map((entry: { filepath: string }) => fs.readFile(path.join(workspace, entry.filepath))),
  );
  for (const entry of entries) {
    const bytes = await fs.readFile(path.join(workspace, entry.filepath));
    assert.equal(bytes.readUInt32BE(16), entry.background.crop.width);
    assert.equal(bytes.readUInt32BE(20), entry.background.crop.height);
    const pixelCheck = `
from PIL import Image
import sys
img = Image.open(sys.argv[1]).convert('RGBA')
assert img.getpixel((0,0)) == (255,255,255,255)
assert img.getpixel((1,1)) == (255,0,0,1)
`;
    execFileSync(python, ['-c', pixelCheck, path.join(workspace, entry.filepath)]);
  }
  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const playwright = new URL(
    '../preview-browser/node_modules/playwright-core/index.mjs',
    import.meta.url,
  );
  if (!existsSync(chrome) || !existsSync(playwright)) {
    t.diagnostic('Browser unavailable; PNG and geometry verified');
    return;
  }
  const { chromium } = await import(playwright.href);
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 900, height: 600 },
    deviceScaleFactor: 1,
  });
  for (const [index, original] of images.entries()) {
    const geometry = entries[index].background;
    const x = index === 0 ? 11 : -11;
    const w = original.readUInt32BE(16);
    const h = original.readUInt32BE(20);
    async function draw(image: Buffer, left: number, top: number, width: number, height: number) {
      const background = `background:url(data:image/png;base64,${image.toString('base64')}) no-repeat;`;
      const style =
        index === 0
          ? `.host{${background}background-position:${left}px ${top}px;background-size:${width}px ${height}px}`
          : `[data-d2c-background-layer="2:2"]::before{content:'';position:absolute;left:${left}px;top:${top}px;width:${width}px;height:${height}px;z-index:-1;pointer-events:none;${background}background-size:100% 100%}`;
      await page.setContent(
        `<style>body{margin:0;background:#123456}.host{position:relative;isolation:isolate;width:750px;height:464px;margin:40px 50px}strong{position:relative;color:#03f}${style}</style><div class="host" data-d2c-background-layer="2:2"><strong>Foreground</strong></div>`,
      );
      await page.waitForLoadState('load');
      return page.screenshot();
    }
    const untrimmed = await draw(original, x, 0, w, h);
    const compensated = await draw(
      cropped[index],
      geometry.x * 2,
      geometry.y * 2,
      geometry.width * 2,
      geometry.height * 2,
    );
    assert.deepEqual(compensated, untrimmed, 'Cropping must preserve browser rendering');
    if (index === 1) {
      const outsideIsVisible = await page.evaluate(() => {
        const host = document.querySelector('.host')!;
        const layer = getComputedStyle(host, '::before');
        return (
          parseFloat(layer.left) < 0 &&
          parseFloat(layer.height) + parseFloat(layer.top) > host.getBoundingClientRect().height &&
          getComputedStyle(host).overflow === 'visible'
        );
      });
      assert.equal(outsideIsVisible, true);
    }
  }
});

test('R08 only allows a marked absolute background layer with visible design overflow', async () => {
  const { check } = await import(checker);
  const document = designs(false);
  const [narrow, wide] = document.children;
  const cache = {
    nodes: Object.fromEntries(
      document.children.flatMap((parent) => [
        [parent.id, parent],
        [parent.children![0].id, { ...parent.children![0], _parentId: parent.id }],
      ]),
    ),
  };
  const rule = (nodeId: string, selector: string, extra = 'pointer-events:none;') =>
    check({
      cache,
      product: {
        jsx: [{ rel: 'index.tsx', content: `<div data-d2c-background-layer="${nodeId}"/>` }],
        style: [
          {
            rel: 'index.scss',
            content: `${selector}::before {content:'';position:absolute;background-image:url(coupon.png);${extra}}`,
          },
        ],
      },
    });
  assert.deepEqual(rule('2:2', '[data-d2c-background-layer="2:2"]'), []);
  assert.equal(rule('2:2', '.unmarked').length, 1);
  assert.equal(rule('2:2', '[data-d2c-background-layer="2:2"]', '').length, 1);
  assert.equal(rule('2:1', '[data-d2c-background-layer="2:1"]').length, 1);
  assert.equal(narrow.clipsContent, false);
  wide.clipsContent = true;
  assert.equal(rule('2:2', '[data-d2c-background-layer="2:2"]').length, 1);
});
