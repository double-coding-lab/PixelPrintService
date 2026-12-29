import { createInflate } from 'node:zlib';
import { PNG } from 'pngjs';

export type SliceAlpha = 'empty' | 'visible' | 'unknown';
const cache = new Map<string, SliceAlpha>();

/** Only cache content digests, never tenant images or storage addresses. */
export async function sliceAlpha(bytes: Buffer, digest: string): Promise<SliceAlpha> {
  const hit = cache.get(digest);
  if (hit) return hit;
  const state = await inspect(bytes).catch((): SliceAlpha => 'unknown');
  if (cache.size >= 2048) cache.delete(cache.keys().next().value!);
  cache.set(digest, state);
  return state;
}

/** A zero alpha plane stays zero under all five PNG filters. Stop at the first
 * nonzero alpha residual. No RGBA raster allocation on the common path. */
async function inspect(b: Buffer): Promise<SliceAlpha> {
  if (
    b.length < 45 ||
    b.toString('hex', 0, 8) !== '89504e470d0a1a0a' ||
    b.toString('ascii', 12, 16) !== 'IHDR'
  )
    return 'unknown';
  const w = b.readUInt32BE(16),
    h = b.readUInt32BE(20),
    depth = b[24],
    color = b[25];
  if (!w || !h || w * h > 16_777_216 || b.length > 16 * 1024 * 1024) return 'unknown';
  const parts: Buffer[] = [];
  let end = false,
    key = false;
  for (let i = 33, n = 0; i + 12 <= b.length && n++ < 4096; ) {
    const len = b.readUInt32BE(i),
      type = b.toString('ascii', i + 4, i + 8);
    if (i + 12 + len > b.length) return 'unknown';
    if (type === 'IEND') {
      end = true;
      break;
    }
    if (type === 'IDAT') parts.push(b.subarray(i + 8, i + 8 + len));
    if (type === 'tRNS') key = true;
    i += len + 12;
  }
  if (!end || !parts.length) return 'unknown';
  if (color !== 4 && color !== 6 && !key) return 'visible';
  if (b[28] || (color !== 4 && color !== 6) || ![8, 16].includes(depth)) {
    if (w * h > 262144 || b[28]) return 'unknown';
    const { data } = PNG.sync.read(b);
    for (let i = 3; i < data.length; i += 4) if (data[i]) return 'visible';
    return 'empty';
  }
  const step = (color === 6 ? 4 : 2) * (depth / 8);
  const stride = w * step + 1;
  const decoder = createInflate();
  let read = 0;
  decoder.end(parts.length === 1 ? parts[0] : Buffer.concat(parts));
  for await (const chunk of decoder) {
    if (read + chunk.length > stride * h) return 'unknown';
    for (let i = 0; i < chunk.length; ) {
      const offset = (read + i) % stride;
      if (!offset && chunk[i] > 4) return 'unknown';
      const end = Math.min(chunk.length, i + stride - offset);
      for (let j = i + Math.ceil(offset / step) * step - offset; j < end; j += step) {
        if (j === i && !offset) continue;
        if (chunk[j] || (depth === 16 && j > 0 && chunk[j - 1])) return 'visible';
      }
      if (depth === 16 && end <= chunk.length && (offset + end - i) % step === 0 && chunk[end - 1])
        return 'visible';
      i = end;
    }
    read += chunk.length;
  }
  return read === stride * h ? 'empty' : 'unknown';
}
