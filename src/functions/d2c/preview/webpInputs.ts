import type { ImageVariants } from '../images/variants';
import { assetUrl } from '../utils/assetUrls';

export type WebpLookup = () => Pick<ImageVariants, 'existing'> | undefined;
type Input = { path: string; content: Buffer };
type Asset = {
  path?: string | null;
  kind?: string | null;
  objectLocator?: Record<string, unknown> | null;
  sha256?: string | null;
  size?: number | null;
};

// 仅匹配完整字符串字面量或 CSS url()，不猜测 CDN 后缀，不修改动态拼接路径。
const literal = /(["'\x60]|url\()(https?:\/\/[^\s"'\x60()\\]+)(["'\x60)])/gi;

/** 在构建副本里替换已就绪的切图地址，源码、原图和版本快照保持原样。 */
export async function preferWebpInputs(
  files: Input[],
  snapshot: readonly Asset[],
  lookup?: WebpLookup,
) {
  if (!lookup) return files;
  try {
    const texts = new Map<Input, string>();
    const used = new Set<string>();
    for (const file of files) {
      if (!/\.(?:[cm]?[jt]sx?|s?css|less|json|html)$/i.test(file.path)) continue;
      const text = file.content.toString();
      for (const [, open, url, close] of text.matchAll(literal)) {
        if (open === close || (open.length === 4 && close === ')')) {
          used.add(url);
          texts.set(file, text);
        }
      }
    }
    if (!used.size) return files;
    const candidates = snapshot.flatMap((file) => {
      const locator = file.objectLocator;
      if (
        file.kind !== 'asset' ||
        !file.path?.toLowerCase().endsWith('.png') ||
        !file.sha256 ||
        !file.size ||
        !locator ||
        typeof locator.url !== 'string'
      )
        return [];
      const urls = [locator.url, assetUrl(locator)].filter(
        (url): url is string => !!url && used.has(url),
      );
      return urls.length ? [{ url: locator.url, sha256: file.sha256, size: file.size, urls }] : [];
    });
    if (!candidates.length) return files;
    const ready = await lookup()?.existing(
      candidates.map(({ url, sha256 }) => ({ url, sha256 })),
      true,
    );
    const replacements = new Map<string, string>();
    candidates.forEach(({ size, urls }, i) => {
      const image = ready?.[i];
      if (
        !image ||
        image.mimeType !== 'image/webp' ||
        image.size <= 0 ||
        image.size >= size ||
        !/^https?:\/\/[^\s"'\x60\\()<>{}]+$/i.test(image.url)
      )
        return;
      for (const url of urls) replacements.set(url, image.url);
    });
    if (!replacements.size) return files;
    return files.map((file) => {
      const text = texts.get(file);
      if (!text) return file;
      const next = text.replace(literal, (match, open, url, close) => {
        if (open !== close && !(open.length === 4 && close === ')')) return match;
        return open + (replacements.get(url) ?? url) + close;
      });
      return next === text ? file : { ...file, content: Buffer.from(next) };
    });
  } catch {
    // 派生服务不可用时不阻断预览。
    return files;
  }
}
