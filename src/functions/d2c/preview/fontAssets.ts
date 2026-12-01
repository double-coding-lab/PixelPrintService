import { defaultFontFaces, fontFacesSchema, type FontFace } from '@/config/fontFaces';

/** 截图仅预取产物实际引用的配置字体；浏览器子进程仍不访问外网。 */
export async function prefetchFontAssets(
  files: Array<{ content: Buffer; mimeType: string }>,
  faces: readonly FontFace[] | undefined,
  signal: AbortSignal,
  remainingBytes = 64 * 1024 * 1024,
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
  let total = 0;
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
  await Promise.all(
    Array.from({ length: Math.min(4, selected.length) }, async () => {
      while (index < selected.length) {
        const face = selected[index++];
        let response: Response | undefined;
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        try {
          response = await fetch(face.src, {
            redirect: 'error',
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            headers: { Accept: mime[face.format] },
            signal: AbortSignal.any([signal, timeout]),
          });
          if (!response.ok || response.redirected || (response.url && response.url !== face.src))
            throw new Error();
          const length = Number(response.headers.get('content-length'));
          if (length > 10 * 1024 * 1024 || length > remainingBytes - total || !response.body)
            throw new Error();
          reader = response.body.getReader();
          const chunks: Buffer[] = [];
          let size = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            total += value.byteLength;
            if (size > 10 * 1024 * 1024 || total > remainingBytes) throw new Error();
            chunks.push(Buffer.from(value));
          }
          const content = Buffer.concat(chunks);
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
        } finally {
          await (reader ? reader.cancel() : response?.body?.cancel())?.catch(() => {});
        }
      }
    }),
  );
  return { assets, missingAssets, errors };
}
