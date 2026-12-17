import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createEditAssetCache } from '../src/functions/d2c/edit/assetCache';
import { createPreviewCache } from '../src/functions/d2c/preview/cache';

/** 使用真实磁盘摘要缓存验证热保存跳过下载，不连接对象存储。 */
test('图片输入缓存校验真实内容后命中，普通预览仍要求HTML入口', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'edit-asset-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const content = Buffer.from('image-content');
  const file = { sha256: createHash('sha256').update(content).digest('hex'), size: content.length };
  let downloads = 0;
  const download = async () => {
    downloads++;
    return content;
  };
  const cache = createEditAssetCache(createPreviewCache(root, { requireIndex: false }));
  assert.deepEqual(await cache.read(file, download, new AbortController().signal), content);
  assert.deepEqual(await cache.read(file, download, new AbortController().signal), content);
  assert.equal(downloads, 1);
  await assert.rejects(
    createPreviewCache(root).write('a'.repeat(64), [
      { path: 'asset', content, mimeType: 'image/png' },
    ]),
  );
});

/** 缓存失效可以重取，真实下载摘要错误必须失败，已取消请求不再下载。 */
test('损坏缓存重取，下载错误不写缓存，缓存写入失败不影响已验证内容', async () => {
  const content = Buffer.from('correct');
  const file = { sha256: createHash('sha256').update(content).digest('hex'), size: content.length };
  let writes = 0;
  const cache = createEditAssetCache({
    read: async () => ({ path: 'asset', content: Buffer.from('broken!'), mimeType: 'image/png' }),
    write: async () => {
      writes++;
      throw new Error('disk full');
    },
    cleanup: async () => undefined,
  });
  await assert.rejects(
    cache.read(file, async () => Buffer.from('wrong'), new AbortController().signal),
    /EDIT_INPUT_CORRUPT/,
  );
  assert.equal(writes, 0);
  assert.deepEqual(
    await cache.read(file, async () => content, new AbortController().signal),
    content,
  );
  assert.equal(writes, 1);
  const stopped = new AbortController();
  stopped.abort();
  await assert.rejects(
    cache.read(
      file,
      async () => {
        throw new Error('must not download');
      },
      stopped.signal,
    ),
    { name: 'AbortError' },
  );
});

test('同批图片读取隔离缺失项，读写顺序保持一致', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'pp-batch-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cache = createPreviewCache(root, { requireIndex: false });
  const key = 'a'.repeat(64);
  const put = (v: string) =>
    cache.write(key, [{ path: 'asset', content: Buffer.from(v), mimeType: 'image/png' }]);
  await put('before');
  const read = () => cache.read(key, 'asset').then((f) => f.content.toString());
  const results = await Promise.all([
    read(),
    assert.rejects(cache.read('b'.repeat(64), 'asset')),
    read(),
    put('after'),
    read(),
  ]);
  assert.deepEqual(results, ['before', undefined, 'before', undefined, 'after']);
});
