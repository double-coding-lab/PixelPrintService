import { execFile } from 'node:child_process';
import path from 'node:path';
import { applicationRoot } from '../../../paths';

const maxInputBytes = 30_000_000;
const maxOutputBytes = 30_000_000;

/** 仅普通 2 倍 PNG 切图按原图字节数分级。图标和非切图始终无损。 */
export function sliceWebpQuality(bytes: number, scale?: 2 | 3): 90 | 95 | undefined {
  if (scale !== 2 || bytes <= 200 * 1024) return undefined;
  return bytes <= 500 * 1024 ? 95 : 90;
}

/**
 * 异步生成首帧原尺寸 WebP，保留透明像素；超出格式尺寸或位深能力时拒绝转换。
 * 复用部署时准备的 Pillow；15 秒超时或取消会杀死子进程，转换失败交由调用方处理。
 * 本方法只转换字节，不上传、不排队；调用方决定何时在后台调用。
 */
export async function createWebpThumbnail(content: Buffer, signal?: AbortSignal, scale?: 2 | 3) {
  return convertStillImage(content, signal, scale);
}

/** 为只有 WebP 的动画生成同尺寸、保留透明度的兼容图片。 */
export async function createPngFallback(content: Buffer, signal?: AbortSignal) {
  return convertStillImage(content, signal, undefined, 'png');
}

async function convertStillImage(
  content: Buffer,
  signal?: AbortSignal,
  scale?: 2 | 3,
  format: 'webp' | 'png' = 'webp',
): Promise<Buffer> {
  signal?.throwIfAborted();
  const quality = sliceWebpQuality(content.length, scale);
  if (!content.length || content.length > maxInputBytes) {
    throw new Error('THUMBNAIL_INPUT_LIMIT');
  }
  const root = path.join(applicationRoot, 'image-compression');
  try {
    const output = await new Promise<Buffer>((resolve, reject) => {
      const child = execFile(
        path.join(root, '.venv', 'bin', 'python3'),
        [
          '-I',
          path.join(root, 'thumbnail.py'),
          ...(format === 'png' ? ['png'] : quality ? [String(quality)] : []),
        ],
        {
          encoding: 'buffer',
          timeout: 15_000,
          killSignal: 'SIGKILL',
          maxBuffer: maxOutputBytes,
          signal,
        },
        (error, stdout, stderr) => {
          if (error) {
            const reason = stderr.toString().trim();
            reject(
              new Error(
                /^(IMAGE_PIXEL_LIMIT|IMAGE_DIMENSION_LIMIT|IMAGE_BIT_DEPTH_UNSUPPORTED|THUMBNAIL_OUTPUT_LIMIT|INVALID_IMAGE|THUMBNAIL_INPUT_LIMIT)$/.test(
                  reason,
                )
                  ? reason
                  : 'THUMBNAIL_CONVERSION_FAILED',
                { cause: error },
              ),
            );
          } else {
            resolve(stdout);
          }
        },
      );
      // A rejected image or cancellation can close stdin before all input was written.
      child.stdin?.on('error', () => {});
      child.stdin?.end(content);
    });
    signal?.throwIfAborted();
    if (!output.length || output.length > maxOutputBytes) {
      throw new Error('THUMBNAIL_OUTPUT_LIMIT');
    }
    if (
      format === 'png'
        ? output.toString('hex', 0, 8) !== '89504e470d0a1a0a'
        : output.toString('ascii', 0, 4) !== 'RIFF' || output.toString('ascii', 8, 12) !== 'WEBP'
    ) {
      throw new Error('INVALID_THUMBNAIL_OUTPUT');
    }
    return output;
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
}
