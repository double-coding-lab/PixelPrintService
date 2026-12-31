import { fetch as proxyFetch, ProxyAgent } from 'undici';
import { defaultFontFaces, fontFacesSchema, type FontFace } from '@/config/fontFaces';

/** 截图仅预取产物实际引用的配置字体；浏览器子进程仍不访问外网。 */
export async function prefetchFontAssets(
  files: Array<{ content: Buffer; mimeType: string }>,
  faces: readonly FontFace[] | undefined,
  signal: AbortSignal,
  remainingBytes: number | { remaining: number } = 64 * 1024 * 1024,
  proxyUrl?: string,
) {
  const catalog = fontFacesSchema.parse(faces ?? defaultFontFaces);
  const referenced = new Set<string>();
  for (const file of files) {
    if (!/^(?:text\/|application\/(?:javascript|json))/.test(file.mimeType)) continue;
    const text = file.content.toString('utf8').replace(/\\\//g, '/').replace(/&amp;/g, '&');
    for (const face of catalog) if (text.includes(face.src)) referenced.add(face.src);
  }
  const assets: Array<{ url: string; content: string; mimeType: string }> = [];
  const missingAssets: string[] = [];
  const errors = new Set<string>();
  let index = 0;
  const bytes = typeof remainingBytes === 'number' ? { remaining: remainingBytes } : remainingBytes;
  const selected = catalog.filter(
    (face, i) =>
      referenced.has(face.src) && catalog.findIndex((other) => other.src === face.src) === i,
  );
  const timeout = AbortSignal.timeout(15000);
  const mime = {
    woff2: 'font/woff2',
    woff: 'font/woff',
    truetype: 'font/ttf',
    opentype: 'font/otf',
  };
  const deadline = AbortSignal.any([signal, timeout]);
  let proxy: ProxyAgent | undefined;
  /** 公共字体目录直连失败时复用服务端出网代理。代理信息不会传入截图进程。 */
  async function request(face: FontFace) {
    const init = {
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: { Accept: mime[face.format] },
      signal: deadline,
    } as const;
    if (!proxyUrl || !face.src.startsWith('https://images3.c-ctrip.com/train/activity/fonts/'))
      return fetch(face.src, init);
    const connect = new AbortController();
    const timer = setTimeout(() => connect.abort(), 4000);
    try {
      const response = await fetch(face.src, {
        ...init,
        signal: AbortSignal.any([deadline, connect.signal]),
      });
      if (response.ok || response.status === 404) return response;
      await response.body?.cancel().catch(() => {});
    } catch {
      deadline.throwIfAborted();
    } finally {
      clearTimeout(timer);
    }
    proxy ??= new ProxyAgent(proxyUrl);
    return proxyFetch(face.src, { ...init, dispatcher: proxy });
  }
  try {
    await Promise.all(
      Array.from({ length: Math.min(4, selected.length) }, async () => {
        while (index < selected.length) {
          const face = selected[index++];
          let response: Awaited<ReturnType<typeof request>> | undefined;
          let reader: Pick<ReadableStreamDefaultReader<Uint8Array>, 'read' | 'cancel'> | undefined;
          let reason = 'FONT_ASSET_NETWORK_ERROR';
          try {
            response = await request(face);
            reason = 'FONT_ASSET_HTTP_ERROR';
            if (!response.ok || response.redirected || (response.url && response.url !== face.src))
              throw new Error();
            reason = 'FONT_ASSET_SIZE_LIMIT';
            const length = Number(response.headers.get('content-length'));
            if (length > 10 * 1024 * 1024 || length > bytes.remaining || !response.body)
              throw new Error();
            reader = response.body.getReader();
            const chunks: Buffer[] = [];
            let size = 0;
            for (;;) {
              reason = 'FONT_ASSET_NETWORK_ERROR';
              const { done, value } = await reader.read();
              reason = 'FONT_ASSET_SIZE_LIMIT';
              if (done) break;
              size += value.byteLength;

              if (size > 10 * 1024 * 1024 || value.byteLength > bytes.remaining) throw new Error();
              bytes.remaining -= value.byteLength;
              chunks.push(Buffer.from(value));
            }
            const content = Buffer.concat(chunks);
            reason = 'FONT_ASSET_INVALID_FORMAT';
            const magic =
              face.format === 'woff2'
                ? 'wOF2'
                : face.format === 'woff'
                  ? 'wOFF'
                  : face.format === 'opentype'
                    ? 'OTTO'
                    : '\x00\x01\x00\x00';
            if (content.length < 12 || content.subarray(0, 4).toString('latin1') !== magic)
              throw new Error();
            assets.push({
              url: face.src,
              mimeType: mime[face.format],
              content: content.toString('base64'),
            });
          } catch {
            missingAssets.push(face.src);
            errors.add('FONT_ASSET_FETCH_FAILED');
            errors.add(timeout.aborted ? 'FONT_ASSET_TIMEOUT' : reason);
          } finally {
            await (reader ? reader.cancel() : response?.body?.cancel())?.catch(() => {});
          }
        }
      }),
    );
  } finally {
    await proxy?.destroy();
  }
  return { assets, missingAssets, errors };
}
