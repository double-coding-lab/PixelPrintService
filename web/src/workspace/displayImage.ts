import { useState } from 'react';
import type { FileList } from './types';

/** 只关联服务端已核验的副本，文件列表和打开原图的链接不变。 */
export function withDisplayImages(list: FileList): FileList {
  const variants = new Map(list.webpFiles?.map((image) => [image.sourceFileId, image.url]));
  if (!variants.size) return list;
  return {
    ...list,
    files: list.files.map((file) => {
      const url = variants.get(file.fileId);
      if (!url || url === file.url || !file.url || !/[.](png|jpe?g)$/i.test(file.path)) return file;
      try {
        const parsed = new URL(url);
        if (
          !['http:', 'https:'].includes(parsed.protocol) ||
          parsed.username ||
          parsed.password ||
          parsed.search ||
          parsed.hash
        )
          return file;
        return { ...file, webpUrl: parsed.href };
      } catch {
        return file;
      }
    }),
  };
}

/** WebP 加载失败后只重试一次原图，两个地址均失败才显示错误。 */
export function useDisplayImage(
  original: string | null | undefined,
  webp?: string | null,
  revision?: string | number,
) {
  const key = JSON.stringify([original, webp, revision]);
  const [failed, setFailed] = useState<string>();
  const preferred = original && webp && webp !== original && failed !== key;
  return {
    src: preferred ? webp : original,
    onError: (fallback: () => void) => (preferred ? setFailed(key) : fallback()),
  };
}
