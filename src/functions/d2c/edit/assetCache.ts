import { createHash } from 'node:crypto';
import { createPreviewCache, type PreviewCache } from '../preview/cache';
import { editMemory } from './hotCache';
import { EDIT_TTL_MS } from './store';

export const EDIT_ASSET_CACHE_ROOT = '.runtime/edit-inputs';

/** 只复用通过快照校验的图片，避免连续编辑重复访问磁盘。 */
export function createEditAssetCache(
  cache: Pick<PreviewCache, 'read' | 'write' | 'cleanup'> = createPreviewCache(
    EDIT_ASSET_CACHE_ROOT,
    { ttlMs: EDIT_TTL_MS, requireIndex: false },
  ),
) {
  const memory = editMemory<Buffer>(16 * 1024 * 1024, 512);
  return {
    /** 命中与下载均复核实际大小和SHA，损坏/淘汰缓存可重取；不缓存失败或不完整图片。 */
    async read(
      file: { sha256: string; size: number },
      download: () => Promise<Buffer>,
      signal: AbortSignal,
    ) {
      if (!/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0)
        throw new Error('EDIT_INPUT_CORRUPT');
      /** 与稳定快照核对，不把缓存存在当作内容正确的证明。 */
      function valid(content: Buffer) {
        return (
          content.length === file.size &&
          createHash('sha256').update(content).digest('hex') === file.sha256
        );
      }
      signal.throwIfAborted();
      const hot = memory.get(file.sha256);
      if (hot && valid(hot)) return Buffer.from(hot);
      try {
        const value = await cache.read(file.sha256, 'asset');
        signal.throwIfAborted();
        if (valid(value.content)) {
          memory.set(file.sha256, Buffer.from(value.content), file.size);
          return value.content;
        }
      } catch {
        /** 缓存不可用回退可信下载，后续仍使用相同快照摘要校验。 */
      }
      signal.throwIfAborted();
      const content = await download();
      signal.throwIfAborted();
      if (!valid(content)) throw new Error('EDIT_INPUT_CORRUPT');
      memory.set(file.sha256, Buffer.from(content), file.size);
      try {
        await cache.write(file.sha256, [
          { path: 'asset', content, mimeType: 'application/octet-stream' },
        ]);
      } catch {
        /** 缓存写失败不能把已经核对的真实下载变成业务保存失败。 */
      }
      signal.throwIfAborted();
      return content;
    },
    cleanup: () => {
      memory.cleanup();
      return cache.cleanup();
    },
  };
}
