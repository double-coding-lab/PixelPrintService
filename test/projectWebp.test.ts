import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { acceptsWebp, displayBytes, displayUrls } from '../src/functions/d2c/images/display';
import { withDisplayImages } from '../web/src/workspace/displayImage';

const url = 'https://images.example.org/design.png';
const webp = 'https://images.example.org/design.webp';
const sha256 = 'a'.repeat(64);
const row = {
  path: 'design-reference/root-17_4.png',
  kind: 'asset' as const,
  size: 100,
  mimeType: 'image/png',
  sha256,
  objectLocator: { url, sha256, size: 100 },
};
const hit = { url: webp, mimeType: 'image/webp', size: 60 } as never;
test('design screenshots use the indexed variant without modifying original files', async () => {
  const file = { ...row, url, fileId: 'root', revision: 1 };
  const derivative = { ...file, fileId: 'webp:root', sourceFileId: 'root', url: webp, size: 60 };
  const list = withDisplayImages({ fileRevision: 1, files: [file], webpFiles: [derivative] });
  assert.equal(list.files[0].webpUrl, webp);
  assert.equal(list.files[0].url, url);
  assert.ok(!('webpUrl' in file));
  const selected = await displayUrls([row, { ...row, kind: 'internal' }], () => ({
    existing: async (sources) => {
      assert.deepEqual(sources, [{ url, sha256 }]);
      return [hit];
    },
  }));
  assert.equal(selected.get(url), webp);
  assert.equal(
    (
      await displayUrls([row], () => ({
        existing: async () => {
          throw Error('offline');
        },
      }))
    ).size,
    0,
  );
});
test('WebP negotiation is restricted to supported image views and preserves downloads', async () => {
  const headers = { accept: 'image/avif,image/webp,image/*', 'sec-fetch-dest': 'image' };
  assert.equal(acceptsWebp(headers), true);
  assert.equal(acceptsWebp({ ...headers, accept: 'image/webp;q=0, */*' }), false);
  assert.equal(acceptsWebp({ ...headers, 'sec-fetch-dest': 'document' }), false);
  const get = () => ({ existing: async () => [hit], read: async () => Buffer.from('display') });
  assert.equal((await displayBytes(row, get))?.toString(), 'display');
  assert.equal(await displayBytes({ ...row, sha256: 'wrong' }, get), undefined);
  assert.equal(
    await displayBytes(row, () => ({
      ...get(),
      read: async () => {
        throw Error('404');
      },
    })),
    undefined,
  );
});
