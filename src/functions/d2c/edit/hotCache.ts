import { createHash } from 'node:crypto';
import type { WebpLookup } from '../preview/webpInputs';
import type { CachedPreviewFile, PreviewCache } from '../preview/cache';
import { EDIT_TTL_MS } from './store';

/** 小型不可变副本按访问顺序淘汰。读取不延长草稿的授权期限。 */
export function editMemory<T>(budget: number, limit: number, now = Date.now) {
  const entries = new Map<string, { value: T; bytes: number; expires: number }>();
  let used = 0;
  function drop(key: string) {
    const entry = entries.get(key);
    if (entry) used -= entry.bytes;
    entries.delete(key);
  }
  return {
    get(key: string) {
      const entry = entries.get(key);
      if (!entry) return;
      if (entry.expires <= now()) {
        drop(key);
        return;
      }
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    set(key: string, value: T, bytes: number) {
      drop(key);
      if (bytes > budget) return;
      entries.set(key, { value, bytes, expires: now() + EDIT_TTL_MS });
      used += bytes;
      while (used > budget || entries.size > limit) drop(entries.keys().next().value!);
    },
    cleanup() {
      const time = now();
      for (const [key, entry] of entries) if (entry.expires <= time) drop(key);
    },
  };
}

/** 仅接收通过 validateBuilt 且仍属于当前修订的完整产物。磁盘负责进程重启后的恢复。 */
export function editOutputCache(
  disk: PreviewCache,
  report?: (metrics: Record<string, unknown>) => void | Promise<void>,
) {
  const memory = editMemory<CachedPreviewFile[]>(32 * 1024 * 1024, 32);
  const pending = new Map<string, Promise<void>>();
  return {
    async has(key: string) {
      if (memory.get(key)) return true;
      await pending.get(key);
      return disk.has(key);
    },
    async read(key: string, path: string) {
      const files = memory.get(key);
      if (!files) {
        await pending.get(key);
        return disk.read(key, path);
      }
      const file = files.find((item) => item.path === path);
      if (!file) throw new Error('CACHE_FILE_NOT_FOUND');
      return { content: Buffer.from(file.content), mimeType: file.mimeType };
    },
    async write(
      key: string,
      files: CachedPreviewFile[],
      info: { editId: string; revision: number },
    ) {
      const bytes = files.reduce((n, file) => n + file.content.length, 0);
      // 限制后台队列持有的额外内存，超限沿用同步写盘。
      if (bytes > 16 * 1024 * 1024 || pending.size >= 2) return disk.write(key, files);
      if (pending.has(key)) return pending.get(key);
      const snapshot = files.map((file) => ({ ...file, content: Buffer.from(file.content) }));
      memory.set(key, snapshot, bytes);
      const start = performance.now();
      const task = Promise.resolve()
        .then(() => disk.write(key, snapshot))
        .then(
          () => true,
          () => false,
        )
        .then((success) => {
          pending.delete(key);
          return report?.({
            ...info,
            cacheWriteMs: Math.round(performance.now() - start),
            backgroundWrite: true,
            success,
          });
        })
        .catch(() => {});
      pending.set(key, task);
    },
    cleanup() {
      memory.cleanup();
      return disk.cleanup();
    },
    async flush() {
      await Promise.all(pending.values());
    },
  };
}

/** 短暂复用同一组原图的派生图查询，源摘要、顺序或切图条件变化均重查。 */
export function editVariantLookup(lookup: WebpLookup, now = Date.now): WebpLookup {
  type Result = Awaited<ReturnType<NonNullable<ReturnType<WebpLookup>>['existing']>>;
  const entries = new Map<string, { value: Result; expires: number }>();
  return () => {
    const service = lookup();
    if (!service) return;
    return {
      async existing(sources, slicesOnly = false) {
        if (sources.length > 512) return service.existing(sources, slicesOnly);
        const key = createHash('sha256')
          .update(JSON.stringify([slicesOnly, sources]))
          .digest('hex');
        const hit = entries.get(key);
        if (hit && hit.expires > now()) return hit.value;
        const value = await service.existing(sources, slicesOnly);
        entries.set(key, { value, expires: now() + 15000 });
        if (entries.size > 32) entries.delete(entries.keys().next().value!);
        return value;
      },
    };
  };
}
