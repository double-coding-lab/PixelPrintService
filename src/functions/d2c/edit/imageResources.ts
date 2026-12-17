import { assetUrl } from '../utils/assetUrls';
import type { PreviewSnapshotFile } from '../preview/session';

export type EditImageResource = {
  webpUrl?: string;
  path: string;
  size: number;
  mimeType: string;
  url: string | null;
};
const imageTypes: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  svg: 'image/svg+xml',
};

/** 仅投影已授权冻结快照的图片元数据，存储回执、正文引用与配置留在服务端。 */
export function editImageResources(
  snapshot: PreviewSnapshotFile[],
  urls?: ReadonlyMap<string, string>,
): EditImageResource[] {
  return snapshot
    .flatMap((file) => {
      const extension = file.path.split('.').at(-1)?.toLowerCase() ?? '';
      if (file.kind === 'source' || !Object.hasOwn(imageTypes, extension)) return [];
      const candidate = file.objectLocator ? assetUrl(file.objectLocator) : null;
      let url: string | null = null;
      if (candidate) {
        const parsed = new URL(candidate);
        // 图片列表只消费公开直链，不把存储签名或身份参数投影给编辑器。
        if (!parsed.search && !parsed.hash) url = candidate;
      }
      const webpUrl = url && urls?.get(url);
      return [
        {
          path: file.path,
          size: file.size,
          mimeType: imageTypes[extension],
          url,
          ...(webpUrl ? { webpUrl } : {}),
        },
      ];
    })
    .sort((a, b) => a.path.localeCompare(b.path, 'zh-CN', { numeric: true }));
}
