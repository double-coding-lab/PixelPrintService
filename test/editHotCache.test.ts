import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { editMemory, editOutputCache, editVariantLookup } from '../src/functions/d2c/edit/hotCache';
import { EDIT_TTL_MS } from '../src/functions/d2c/edit/store';
import { createPreviewCache } from '../src/functions/d2c/preview/cache';

test('编辑内存按访问顺序淘汰，超限不缓存，读取不延长有效期', () => {
  let now = 0;
  const cache = editMemory<string>(6, 2, () => now);
  cache.set('a', 'a', 2);
  cache.set('b', 'b', 2);
  assert.equal(cache.get('a'), 'a');
  cache.set('c', 'c', 2);
  assert.equal(cache.get('b'), undefined);
  cache.set('d', 'd', 5);
  assert.equal(cache.get('a'), undefined);
  assert.equal(cache.get('c'), undefined);
  cache.set('large', 'large', 7);
  assert.equal(cache.get('large'), undefined);
  now = EDIT_TTL_MS - 1;
  assert.equal(cache.get('d'), 'd');
  now++;
  assert.equal(cache.get('d'), undefined);
});

test('写盘期间可以读到独立完整的预览，关闭等待写盘，失败不污染其他键', async () => {
  const disk = createPreviewCache();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  disk.write = async () => {
    await gate;
    throw new Error('disk full');
  };
  disk.has = async () => false;
  const events: Record<string, unknown>[] = [];
  const cache = editOutputCache(disk, (event) => {
    events.push(event);
  });
  const content = Buffer.from('ok');
  await cache.write('a', [{ path: 'index.html', mimeType: 'text/html', content }], {
    editId: 'edit',
    revision: 1,
  });
  content.fill(0);
  const read = () => cache.read('a', 'index.html');
  (await read()).content.fill(1);
  assert.equal((await read()).content.toString(), 'ok');
  assert.equal(await cache.has('b'), false);
  await assert.rejects(cache.read('a', 'not-present'), /CACHE_FILE_NOT_FOUND/);
  assert.equal(events.length, 0);
  release();
  await cache.flush();
  assert.equal(events[0].success, false);
  assert.equal(await cache.has('a'), true);
});

test('新摘要未命中不等待其他进程的写盘租约', { timeout: 2000 }, async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'edit-lease-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, '.lease'));
  const cache = editOutputCache(createPreviewCache(root));
  assert.equal(await cache.has('f'.repeat(64)), false);
});

test('派生图复用按原图摘要和查询模式隔离并在 15 秒后重查', async () => {
  let time = 0,
    calls = 0;
  const lookup = editVariantLookup(
    () => ({
      async existing() {
        calls++;
        return [null];
      },
    }),
    () => time,
  );
  const a = [{ url: 'https://example.test/a.png', sha256: 'a'.repeat(64) }];
  await lookup()!.existing(a, true);
  await lookup()!.existing(a, true);
  assert.equal(calls, 1);
  await lookup()!.existing(a, false);
  await lookup()!.existing([{ ...a[0], sha256: 'b'.repeat(64) }], true);
  time = 15000;
  await lookup()!.existing(a, true);
  assert.equal(calls, 4);
});
