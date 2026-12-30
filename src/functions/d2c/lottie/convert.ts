import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { inspectAttachmentImage } from '../session/attachments';
import { LottieInputError, readLottieDocument } from './parse';

export { LottieInputError, maxImportBytes } from './parse';

type Input = { bytes: Buffer; name: string; sourceUrl?: string };
type ImportImage = { bytes: Buffer; mimeType: string; name: string };
type IO = {
  fetchImage: (url: string) => Promise<Buffer>;
  uploadImage: (image: ImportImage) => Promise<string | { original: string; webp?: string }>;
};

const maxImageBytes = 8 * 1024 * 1024;
const maxTotalImageBytes = 32 * 1024 * 1024;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Lottie 播放器可以执行属性表达式，整个导入链路仅接受声明式动画。 */
function checkData(value: unknown, depth = 0) {
  if (depth > 120) throw new LottieInputError('动画数据嵌套过深');
  if (Array.isArray(value)) {
    for (const item of value) checkData(item, depth + 1);
  } else if (object(value)) {
    if (
      Object.hasOwn(value, '__proto__') ||
      Object.hasOwn(value, 'constructor') ||
      typeof value.x === 'string' ||
      (Array.isArray(value.x) && value.x.some((item: unknown) => typeof item !== 'number'))
    )
      throw new LottieInputError('请将动画表达式烘焙为关键帧后再导入');
    for (const item of Object.values(value)) checkData(item, depth + 1);
  } else if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new LottieInputError('动画中有无效数值');
  }
}

function number(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** 拒绝非动画 JSON。图层与预合成原样保留；音频、视频等外部资源不作为位图上传。 */
export function inspectDocument(value: unknown) {
  if (
    !object(value) ||
    !Array.isArray(value.layers) ||
    !number(value.fr) ||
    value.fr <= 0 ||
    !number(value.w) ||
    value.w <= 0 ||
    !number(value.h) ||
    value.h <= 0 ||
    !number(value.ip) ||
    !number(value.op) ||
    value.op <= value.ip ||
    (value.assets !== undefined && !Array.isArray(value.assets))
  )
    throw new LottieInputError('文件缺少有效的 Lottie 帧率、尺寸、时间范围或图层');
  checkData(value);
  if (Array.isArray(value.segments) && value.segments.length)
    throw new LottieInputError('请导出完整动画文件，暂不支持远程分段动画');
  if (
    object(value.fonts) &&
    Array.isArray(value.fonts.list) &&
    value.fonts.list.some((font: unknown) => object(font) && font.fPath)
  )
    throw new LottieInputError('请将外部字体转换为字形或使用本地字体后导入');
  const images: Record<string, unknown>[] = [];
  for (const asset of value.assets ?? []) {
    if (!object(asset)) throw new LottieInputError('动画资源项格式无效');
    if (Array.isArray(asset.layers) && asset.p === undefined) continue;
    if (asset.t && asset.t !== 'seq')
      throw new LottieInputError('此动画包含外部音视频或数据素材，请导出以位图或矢量组成的动画');
    if (
      typeof asset.p !== 'string' ||
      !asset.p.trim() ||
      (asset.u !== undefined && typeof asset.u !== 'string')
    )
      throw new LottieInputError('动画图片缺少有效地址');
    images.push(asset);
  }
  const ids = new Set(images.map((asset) => asset.id));
  const layers = [
    ...value.layers,
    ...(value.assets ?? []).flatMap((asset: Record<string, unknown>) =>
      Array.isArray(asset.layers) ? asset.layers : [],
    ),
  ];
  for (const layer of layers) {
    if (!object(layer)) throw new LottieInputError('图层数据无效');
    if (layer.ty === 6) throw new LottieInputError('请移除音频图层后再导入动画');
    if (layer.ty === 2 && (typeof layer.refId !== 'string' || !ids.has(layer.refId)))
      throw new LottieInputError('位图图层缺少对应的图片资源');
  }
  if (images.length > 128) throw new LottieInputError('每个动画最多导入 128 个位图资源');
  return { animation: value, images };
}

/** data URI 的 MIME 只用于识别编码；真正上传格式根据图片内容校验。 */
function decodeDataUrl(uri: string) {
  const comma = uri.indexOf(',');
  if (comma < 0 || !/^data:image\/(?:png|jpeg|jpg|webp);base64$/i.test(uri.slice(0, comma)))
    throw new LottieInputError('嵌入图片仅支持 Base64 编码的 PNG、JPEG 或 WebP');
  const encoded = uri.slice(comma + 1).replace(/\s/g, '');
  if (
    !encoded.length ||
    encoded.length > 4 * Math.ceil(maxImageBytes / 3) ||
    !/^[a-z\d+/]+={0,2}$/i.test(encoded) ||
    encoded.length % 4 === 1
  )
    throw new LottieInputError('嵌入图片的 Base64 内容无效或超过 8 MiB');
  return Buffer.from(encoded, 'base64');
}

/** 优先使用素材自己的绝对地址；远程相对引用基于动画 URL，ZIP 相对引用基于包内入口。 */
function imageLocation(
  asset: Record<string, unknown>,
  entry: string,
  zipped: boolean,
  sourceUrl?: string,
) {
  const p = asset.p as string;
  const prefix = String(asset.u ?? '');
  if (/^data:/i.test(p)) return { kind: 'data', path: p } as const;
  const path = /^(?:[a-z][\w+.-]*:|\/)/i.test(p) ? p : prefix + p;
  if (/^(?:[a-z][\w+.-]*:|\/\/)/i.test(path) || (sourceUrl && !zipped)) {
    try {
      const url = new URL(path, sourceUrl);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password)
        throw new Error();
      url.hash = '';
      return { kind: 'url', path: url.href } as const;
    } catch {
      throw new LottieInputError('图片 URL 无效，仅支持 HTTP 或 HTTPS 图片地址');
    }
  }
  const resolved = posix.join(zipped ? posix.dirname(entry) : '', path);
  if (/^[\/\\]|[\\\x00-\x1f]/.test(path) || resolved === '..' || resolved.startsWith('../'))
    throw new LottieInputError('图片相对路径超出动画目录');
  return { kind: 'file', path: resolved } as const;
}

/** 将动画位图准备并去重，所有素材校验通过后才上传，全部上传成功才返回源码。 */
export async function convertLottie(input: Input, io: IO) {
  const { value, files, entry } = readLottieDocument(input.bytes, input.name);
  const { animation, images } = inspectDocument(value);
  // 备用地址由导入器填充，原稿中的同名字段（含预合成）不可直接交由播放器请求。
  if (Array.isArray(animation.assets)) {
    for (const asset of animation.assets) delete asset.ppWebp;
  }
  const locations = images.map((asset) => imageLocation(asset, entry, !!files, input.sourceUrl));
  const missing = locations.filter(
    (location) => location.kind === 'file' && (!files || !Object.hasOwn(files, location.path)),
  );
  if (missing.length) {
    const names = [...new Set(missing.map((location) => location.path.slice(0, 180)))];
    throw new LottieInputError(
      '请将动画与缺少的图片一起打包成 ZIP：' +
        names.slice(0, 10).join('、') +
        (names.length > 10 ? ' 等' : ''),
    );
  }

  const unique = new Map<string, ImportImage>();
  const sources = new Map<string, string>();
  const assetDigests: string[] = [];
  let total = 0;
  for (const location of locations) {
    let digest = sources.get(location.path);
    if (digest === undefined) {
      let bytes: Buffer;
      if (location.kind === 'data') bytes = decodeDataUrl(location.path);
      else if (location.kind === 'file') bytes = Buffer.from(files![location.path]);
      else bytes = await io.fetchImage(location.path);
      total += bytes.length;
      if (!bytes.length || bytes.length > maxImageBytes || total > maxTotalImageBytes)
        throw new LottieInputError('图片大小超限：单张最多 8 MiB，单次最多 32 MiB');
      digest = createHash('sha256').update(bytes).digest('hex');
      if (!unique.has(digest)) {
        let mimeType: string;
        try {
          ({ mimeType } = inspectAttachmentImage(bytes));
        } catch {
          throw new LottieInputError('动画图片内容无效，仅支持有效的 PNG、JPEG 或 WebP 图片');
        }
        const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType.slice(6);
        unique.set(digest, { bytes, mimeType, name: 'lottie-' + digest + '.' + ext });
      }
      sources.set(location.path, digest);
    }
    assetDigests.push(digest);
  }

  const urls = new Map<string, Awaited<ReturnType<IO['uploadImage']>>>();
  let hasWebp = false;
  for (const [digest, image] of unique) urls.set(digest, await io.uploadImage(image));
  for (const [index, asset] of images.entries()) {
    asset.u = '';
    const uploaded = urls.get(assetDigests[index])!;
    asset.p = typeof uploaded === 'string' ? uploaded : uploaded.original;
    if (typeof uploaded !== 'string' && uploaded.webp) {
      asset.ppWebp = uploaded.webp;
      hasWebp = true;
    }
    asset.e = 1;
  }
  const jsonSource = JSON.stringify(animation);
  return {
    jsonSource,
    playback: {
      width: animation.w,
      height: animation.h,
      durationMs: Math.round(
        ((Number(animation.op) - Number(animation.ip)) * 1000) / Number(animation.fr),
      ),
    },
    moduleSource: 'export default ' + jsonSource + ';\n',
    hasWebp,
    imageCount: unique.size,
  };
}
