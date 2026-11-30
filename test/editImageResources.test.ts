import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { editImageResources } from '../src/functions/d2c/edit/imageResources';
import type { PreviewSnapshotFile } from '../src/functions/d2c/preview/session';

function image(
  path: string,
  url: string,
  kind: PreviewSnapshotFile['kind'] = 'asset',
): PreviewSnapshotFile {
  return {
    path,
    size: 10,
    sha256: 'a'.repeat(64),
    content: null,
    kind,
    objectLocator: { url, private: 'do not project' },
  };
}
test('image summaries retain snapshot metadata, omit nonimages and unsafe URLs, and never download bytes', () => {
  const result = editImageResources([
    image('static/image2.png', 'https://images.example.com/2.png'),
    image('static/image10.webp', 'https://images.example.com/10.webp'),
    image('src/icon.svg', 'https://images.example.com/icon.svg', 'source'),
    image('fonts/a.woff2', 'https://images.example.com/font'),
    image('static/signed.jpg', 'https://images.example.com/a.jpg?token=secret'),
    image('static/auth.jpg', 'https://user:secret@images.example.com/a.jpg'),
    image('static/script.svg', 'javascript:alert(1)'),
  ]);
  assert.equal(result.length, 5);
  assert.ok(result.find((x) => x.path.endsWith('image2.png'))?.url);
  assert.equal(result.find((x) => x.path.endsWith('signed.jpg'))?.url, null);
  assert.equal(result.find((x) => x.path.endsWith('auth.jpg'))?.url, null);
  assert.equal(result.find((x) => x.path.endsWith('script.svg'))?.url, null);
  assert.doesNotMatch(JSON.stringify(result), /secret|private|objectLocator|\.woff2|src\/icon/);
  assert.ok(
    result.findIndex((x) => x.path.endsWith('image2.png')) <
      result.findIndex((x) => x.path.endsWith('image10.webp')),
  );
});
