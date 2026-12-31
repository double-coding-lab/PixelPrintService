import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { runLocalPreviewCapture } from '../src/functions/d2c/preview/capture';
import { imageReferences } from '../src/functions/d2c/preview/imageReferences';
import { prefetchFontAssets } from '../src/functions/d2c/preview/fontAssets';
import { defaultFontFaces } from '../src/config/fontFaces';

const base = 'http://localhost:8080/files/test/';
function fixture(source: string) {
  return [
    {
      path: 'index.html',
      mimeType: 'text/html',
      content: Buffer.from(
        '<!doctype html><body><script type="module" src="./main.js"></script></body>',
      ),
    },
    { path: 'main.js', mimeType: 'text/javascript', content: Buffer.from(source) },
  ];
}

test('模板和加法只补全固定来源，不请求目录、不执行动态函数', () => {
  const files = fixture(`
    const p = '${base}', file = 'card.png';
    const img = {hero: \`\${p}kv.png\`, card:p+file, other: p+unknown(), duplicate:p+'card.png'};
    const hidden = () => { throw Error('must not run') };
    const assembled = 'https://' + 'example.org/image.png';
  `);
  assert.deepEqual([...imageReferences(files, 2000)].sort(), [base + 'card.png', base + 'kv.png']);
});

test('前缀可省略末尾斜线，子目录和查询参数保留，非目录直链不丢失', () => {
  const path = base.slice(0, -1);
  const files = fixture(
    `const path = '${path}'; const img = path + '/cards/item.webp?v=1'; const raw = '${base}raw';`,
  );
  assert.deepEqual([...imageReferences(files, 2000)].sort(), [
    base + 'cards/item.webp?v=1',
    base + 'raw',
  ]);
});

test(
  '真实离线截图只补取实际缺少且已登记的动态切图',
  { skip: process.env.PREVIEW_CAPTURE_LOCAL_TEST !== '1' },
  async (t) => {
    const requests: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: URL | string, init: RequestInit) => {
      requests.push(new URL(url).pathname.split('/').pop()!);
      assert.equal(init.credentials, 'omit');
      assert.equal(init.redirect, 'error');
      return new Response(
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
          'base64',
        ),
        { headers: { 'Content-Type': 'image/png' } },
      );
    });
    const result = await runLocalPreviewCapture({
      signal: AbortSignal.timeout(45000),
      target: 'h5',
      registeredImages: [
        base + 'item-1.png',
        base + 'unused.png',
        'https://untrusted.invalid/test.png',
      ],
      files:
        fixture(`const p='${base}';const list=[\`\${p}hero.png\`,p+'price.png',p+'item-'+document.body.nodeType+'.png'];
      for(const src of list){const img=new Image();img.src=src;document.body.append(img)}`),
    });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.missingAssets, []);
    assert.deepEqual(requests.sort(), ['hero.png', 'item-1.png', 'price.png']);
    const denied = await runLocalPreviewCapture({
      signal: AbortSignal.timeout(45000),
      target: 'h5',
      registeredImages: ['https://untrusted.invalid/test.png'],
      files: fixture(
        `const p='${base}';for(const src of [p+document.body.nodeType+'.png','https://untrusted.invalid/test.png']){const img=new Image();img.src=src;document.body.append(img)}`,
      ),
    });
    assert.ok(denied.missingAssets.includes(base + '1.png'));
    assert.equal(requests.length, 3);
  },
);

test('字体直连失败后只重试一次代理，格式错误保留缺失诊断', async (t) => {
  const face = defaultFontFaces.find((x) => x.format === 'woff2')!;
  const files = [{ content: Buffer.from(face.src), mimeType: 'text/css' }];
  const signal = AbortSignal.timeout(10000);
  const connections: string[] = [];
  const proxy = createServer();
  proxy.on('connect', (req, socket) => {
    connections.push(req.url!);
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  });
  proxy.listen(0, '127.0.0.1');
  t.after(() => {
    proxy.close();
  });
  await once(proxy, 'listening');
  const address = proxy.address();
  assert.ok(address && typeof address !== 'string');
  const proxyUrl = 'http://127.0.0.1:' + address.port;
  const direct = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    throw Error('offline');
  });
  const failed = await prefetchFontAssets(files, [face], signal, 1024, proxyUrl);
  assert.equal(direct.mock.callCount(), 1);
  assert.deepEqual(connections, [new URL(face.src).hostname + ':443']);
  assert.ok(failed.errors.has('FONT_ASSET_NETWORK_ERROR'));
  t.mock.method(globalThis, 'fetch', async () => new Response('<html>not a font</html>'));
  const bad = await prefetchFontAssets(files, [face], signal, 1024, proxyUrl);
  assert.ok(bad.errors.has('FONT_ASSET_INVALID_FORMAT'));
  assert.deepEqual(bad.missingAssets, [face.src]);
  assert.equal(connections.length, 1);
});

test(
  '本地采集仅重试瞬时错误，未使用资源须由整页实测排除，实际缺图保留失败',
  { skip: process.env.PREVIEW_CAPTURE_LOCAL_TEST !== '1' },
  async (t) => {
    const requests: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: URL | string, init: RequestInit) => {
      assert.equal(init.redirect, 'error');
      assert.equal(init.credentials, 'omit');
      requests.push(String(url));
      return new Response(null, { status: String(url).endsWith('busy.png') ? 503 : 404 });
    });
    const capture = (load: boolean) =>
      runLocalPreviewCapture({
        signal: AbortSignal.timeout(45000),
        target: 'h5',
        inspection: { fullPage: true },
        files: fixture(
          `const list=['${base}busy.png','${base}deleted.png','https://unknown.invalid/deny.png'];if(${load})for(const src of list.slice(0,2)){const img=new Image();img.src=src;document.body.append(img)}`,
        ),
      });
    const unused = await capture(false);
    assert.deepEqual(unused.errors, []);
    assert.deepEqual(unused.missingAssets, []);
    assert.deepEqual(requests.sort(), [base + 'busy.png', base + 'busy.png', base + 'deleted.png']);
    const missing = await capture(true);
    assert.ok(missing.errors.some((error) => error.code === 'CDN_ASSET_NOT_FOUND'));
    assert.ok(missing.errors.some((error) => error.code === 'CDN_ASSET_UNAVAILABLE'));
    assert.ok(missing.missingAssets.includes(base + 'deleted.png'));
    assert.equal(requests.length, 6);
  },
);
