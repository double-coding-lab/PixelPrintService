import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { preferWebpInputs, type WebpLookup } from '../src/functions/d2c/preview/webpInputs';

const url = 'https://img.example.com/a.png';
const webp = 'https://img.example.com/actual.webp';
const sha256 = 'a'.repeat(64);
const snapshot = [
  { kind: 'asset', path: 'static/a.png', objectLocator: { url }, sha256, size: 100 },
];
const files = [
  {
    path: 'index.tsx',
    content: Buffer.from("const src = '" + url + "'; const signed = '" + url + "?v=1'"),
  },
  { path: 'index.scss', content: Buffer.from('background:url(' + url + ')') },
  { path: 'static/a.png', content: Buffer.from(url) },
];
function lookup(size: number): WebpLookup {
  return () => ({
    existing: async (sources) => {
      assert.deepEqual(sources, [{ url, sha256 }]);
      return [{ url: webp, size, mimeType: 'image/webp' } as never];
    },
  });
}
test('only compile copies of exact PNG URLs use ready, smaller WebP variants', async () => {
  const output = await preferWebpInputs(files, snapshot, lookup(60));
  assert.equal(
    output[0].content.toString(),
    "const src = '" + webp + "'; const signed = '" + url + "?v=1'",
  );
  assert.equal(output[1].content.toString(), 'background:url(' + webp + ')');
  assert.equal(output[2], files[2]);
  assert.ok(!files[0].content.includes(webp));
  assert.equal(snapshot[0].objectLocator.url, url);
});
test('missing, larger or unavailable variants keep PNG', async () => {
  for (const get of [
    lookup(101),
    () => ({ existing: async () => [null] }),
    () => {
      throw Error('offline');
    },
  ]) {
    assert.equal(await preferWebpInputs(files, snapshot, get), files);
  }
});
