import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { z } from 'zod';
import { lottieArchiveDirectory } from '../../../shared/lottieArchive';
import { participates } from '../preview/sourcePaths';
import { assertArtifactPath } from '../utils/paths';
import { SessionError } from '../session/access';
import { imageRuntimePath } from './nativeLoader';
import { createPngFallback, createWebpThumbnail } from '../utils/webpThumbnail';
import { convertLottie, LottieInputError } from './convert';
import { downloadLottieResource, remoteUrl, type LottieDownloadFailure } from './download';

const fileBytes = 10 * 1024 * 1024;
export const lottieBodyLimit = 4 * Math.ceil(fileBytes / 3) + 4096;
const sourceFields = {
  name: z.string().max(88).optional(),
  url: z.string().min(1).max(2048).optional(),
  fileName: z.string().min(1).max(255).optional(),
  fileBase64: z
    .string()
    .min(1)
    .max(4 * Math.ceil(fileBytes / 3))
    .optional(),
};
const sourceSchema = z.object(sourceFields).strict();
export const lottieRequest = sourceSchema.extend({
  expectedRevision: z.number().int().min(0).max(4294967294),
});
export type LottieSource = z.infer<typeof sourceSchema>;
type PermanentStorage = {
  uploadFile(input: {
    content: Uint8Array;
    fileName: string;
    contentType: string;
    publicFile?: boolean;
    signal?: AbortSignal;
  }): Promise<{ url: string; fileName: string }>;
};

function inputError(message: string) {
  return new SessionError(422, 'LOTTIE_INPUT_INVALID', message);
}

/** 输出固定在 lottie/；下载链接可没有扩展名，也可使用签名查询串。 */
export function lottieSourcePath(input: LottieSource) {
  if (
    input.url
      ? input.fileName !== undefined || input.fileBase64 !== undefined
      : !input.fileName || !input.fileBase64
  )
    throw inputError('请选择一个动画地址，或上传一个本地动画文件');
  const inputName = input.fileName ?? decodePathName(remoteUrl(input.url!).pathname);
  const base = posix
    .basename(inputName.replaceAll('\\', '/'))
    .replace(/\.(?:json|js|zip)$/i, '')
    .normalize('NFKC');
  const name =
    input.name === undefined
      ? [...base.replace(/[^\p{L}\p{N}_-]+/gu, '-')]
          .slice(0, 80)
          .join('')
          .replace(/^-+|-+$/g, '') || 'animation'
      : input.name.normalize('NFKC').replace(/\.js$/i, '');
  if (!/^[\p{L}\p{N}_-]{1,80}$/u.test(name))
    throw inputError('模块名称限 1–80 个字母、数字、下划线或短横线');
  const path = 'lottie/' + name + '.js';
  try {
    assertArtifactPath(path);
  } catch {
    throw inputError('该名称属于系统保留文件名，请更换模块名称');
  }
  if (path.toLowerCase() === imageRuntimePath.toLowerCase())
    throw inputError('该名称用于动画公共加载模块，请更换模块名称');
  if (!participates({ kind: 'source', path }))
    throw inputError('该名称属于预览构建配置，请更换模块名称');
  return path;
}
function decodePathName(path: string) {
  try {
    return decodeURIComponent(posix.basename(path));
  } catch {
    return posix.basename(path);
  }
}

/** URL/UI/Agent 共用导入与归档，源码写入由调用方的会话事务或运行租约决定。 */
export async function prepareLottieModule(
  input: LottieSource,
  storage: PermanentStorage,
  options: {
    signal?: AbortSignal;
    maxBytes?: number;
    proxyUrl?: string;
    onDownloadFailure?: (details: LottieDownloadFailure) => void;
  } = {},
) {
  const path = lottieSourcePath(sourceSchema.parse(input));
  const limit = Math.min(fileBytes, options.maxBytes ?? fileBytes);
  const timeout = AbortSignal.timeout(120000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  signal.throwIfAborted();
  function download(url: string, stage: LottieDownloadFailure['stage']) {
    return downloadLottieResource(
      url,
      limit,
      signal,
      (details) => options.onDownloadFailure?.({ stage, ...details }),
      options.proxyUrl,
    );
  }
  let bytes: Buffer;
  let sourceUrl: string | undefined;
  let fileName: string;
  if (input.url) {
    const source = await download(input.url, 'animation');
    bytes = source.bytes;
    sourceUrl = source.url;
    fileName = decodePathName(new URL(sourceUrl).pathname);
  } else {
    fileName = input.fileName!;
    const encoded = input.fileBase64!;
    if (encoded.length > 4 * Math.ceil(limit / 3))
      throw new SessionError(413, 'LOTTIE_SIZE_LIMIT', '动画文件超过导入大小限制');
    bytes = Buffer.from(encoded, 'base64');
    if (bytes.length > limit || !bytes.length || bytes.toString('base64') !== encoded)
      throw inputError('动画文件编码或大小无效，请重新选择文件');
  }
  /** 使用实际字节命名，避免同名覆盖历史版本。仅返回存储服务确认的可访问地址。 */
  async function publish(content: Buffer, ext: string, contentType: string) {
    signal.throwIfAborted();
    if (content.length > limit)
      throw new SessionError(413, 'LOTTIE_SIZE_LIMIT', '动画或图片超过上传大小限制');
    const digest = createHash('sha256').update(content).digest('hex');
    try {
      const locator = await storage.uploadFile({
        content,
        fileName: lottieArchiveDirectory + '/' + digest + '.' + ext,
        contentType,
        publicFile: true,
        signal,
      });
      const url = new URL(locator.url);
      if (
        !['https:', 'http:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        /[\r\n\u2028\u2029]/u.test(locator.url)
      )
        throw new Error('invalid permanent storage URL');
      return url.href;
    } catch {
      throw new SessionError(503, 'LOTTIE_STORAGE_UNAVAILABLE', '动画资源上传失败，原有模块已保留');
    }
  }
  try {
    const result = await convertLottie(
      { bytes, name: fileName, sourceUrl },
      {
        fetchImage: async (url) => (await download(url, 'image')).bytes,
        async uploadImage({ bytes, mimeType }) {
          if (mimeType === 'image/webp') {
            const png = await createPngFallback(bytes, signal).catch(() => {
              signal.throwIfAborted();
              throw new LottieInputError('WebP 动画素材无法生成兼容图片，请检查图片或改用 PNG');
            });
            const original = await publish(png, 'png', 'image/png');
            return { original, webp: await publish(bytes, 'webp', mimeType) };
          }
          const original = await publish(
            bytes,
            mimeType === 'image/jpeg' ? 'jpg' : 'png',
            mimeType,
          );
          try {
            const webp = await createWebpThumbnail(bytes, signal);
            return { original, webp: await publish(webp, 'webp', 'image/webp') };
          } catch {
            signal.throwIfAborted();
            // 可选格式失败时仍可用原图播放。
            return { original };
          }
        },
      },
    );
    const archiveUrl = await publish(Buffer.from(result.jsonSource), 'json', 'application/json');
    const moduleSource = '// Lottie JSON: ' + archiveUrl + '\n' + result.moduleSource;
    return {
      path,
      moduleSource,
      imageCount: result.imageCount,
      hasWebp: result.hasWebp,
      playback: result.playback,
      archiveUrl,
    };
  } catch (e) {
    if (e instanceof LottieInputError) throw inputError(e.message);
    throw e;
  }
}
