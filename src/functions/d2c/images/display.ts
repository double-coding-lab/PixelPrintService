import type { ImageVariants } from './variants';
import { assetUrl } from '../utils/assetUrls';

export type DisplayLookup = () => Pick<ImageVariants, 'existing'> | undefined;
type Row = {
  objectLocator?: unknown;
  sha256?: unknown;
  size?: unknown;
  mimeType?: unknown;
  kind?: unknown;
  path?: unknown;
};

/** 只对浏览器图片展示请求协商 WebP，不改变打开原图、下载或模型输入。 */
export function acceptsWebp(headers: Record<string, string | string[] | undefined>) {
  const accept = headers.accept;
  return (
    headers['sec-fetch-dest'] === 'image' &&
    typeof accept === 'string' &&
    accept.split(',').some((entry) => {
      const [type, ...params] = entry.trim().toLowerCase().split(';');
      return (
        type.trim() === 'image/webp' && !params.some((p) => /^\s*q\s*=\s*0(?:\.0*)?\s*$/.test(p))
      );
    })
  );
}

/** 受权路由内部读取副本，缺失或存储异常交回原有校验与读取流程。 */
export async function displayBytes(
  row: Row,
  lookup?: () => Pick<ImageVariants, 'existing' | 'read'> | undefined,
) {
  if (!lookup || (row.mimeType !== 'image/png' && row.mimeType !== 'image/jpeg')) return;
  try {
    const source = row.objectLocator as Record<string, unknown>;
    if (
      typeof source?.url !== 'string' ||
      typeof row.sha256 !== 'string' ||
      source.sha256 !== row.sha256 ||
      source.size !== row.size
    )
      return;
    const variants = lookup();
    if (!variants) return;
    const [hit] = await variants.existing([{ url: source.url, sha256: row.sha256 }]);
    if (hit && hit.size < Number(row.size)) return await variants.read(hit);
  } catch {
    /* 已授权原图仍可用 */
  }
}

/** 对允许直链访问的图片批量匹配，禁止把签名地址或存储对象投影到页面。 */
export async function displayUrls(rows: readonly Row[], lookup?: DisplayLookup) {
  const result = new Map<string, string>();
  if (!lookup) return result;
  try {
    const candidates = rows.flatMap((row) => {
      const loc = row.objectLocator as Record<string, unknown>;
      if (
        !['asset', 'attachment'].includes(String(row.kind)) ||
        !loc ||
        typeof loc.url !== 'string' ||
        typeof row.sha256 !== 'string' ||
        !/[.](png|jpe?g)$/i.test(String(row.path))
      )
        return [];
      const original = assetUrl(loc);
      return original
        ? [{ original, url: loc.url, sha256: row.sha256, size: Number(row.size) }]
        : [];
    });
    if (!candidates.length) return result;
    const hits = await lookup()?.existing(candidates.map(({ url, sha256 }) => ({ url, sha256 })));
    candidates.forEach(({ original, size }, i) => {
      const hit = hits?.[i];
      if (!hit || hit.size >= size) return;
      const url = new URL(hit.url);
      if (
        ['http:', 'https:'].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash
      )
        result.set(original, url.href);
    });
  } catch {
    /* 继续投影原图 */
  }
  return result;
}
