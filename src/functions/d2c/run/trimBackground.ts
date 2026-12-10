import { execFile } from 'node:child_process';
import path from 'node:path';
import type { BackgroundCrop } from './backgroundGeometry';

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');

/** Lossless alpha trimming is opt-in. Failed or unprofitable trimming preserves the full export. */
export async function trimBackground(content: Buffer, signal: AbortSignal) {
  signal.throwIfAborted();
  if (
    content.length < 33 ||
    content.length > 30_000_000 ||
    !content.subarray(0, 8).equals(pngSignature)
  )
    return;
  const directory = path.resolve('image-compression');
  const originalWidth = content.readUInt32BE(16);
  const originalHeight = content.readUInt32BE(20);
  try {
    const output = await new Promise<Buffer>((resolve, reject) => {
      const child = execFile(
        path.join(directory, '.venv/bin/python3'),
        ['-I', path.join(directory, 'trim-background.py')],
        {
          encoding: 'buffer',
          timeout: 15000,
          maxBuffer: content.length + 16,
          signal,
          killSignal: 'SIGKILL',
        },
        (error, stdout) => (error ? reject(error) : resolve(stdout)),
      );
      child.stdin?.on('error', () => {});
      child.stdin?.end(content);
    });
    signal.throwIfAborted();
    if (output.length < 49) return;
    const image = output.subarray(16);
    const crop: BackgroundCrop = {
      originalWidth,
      originalHeight,
      x: output.readUInt32BE(0),
      y: output.readUInt32BE(4),
      width: output.readUInt32BE(8),
      height: output.readUInt32BE(12),
    };
    if (
      image.length >= content.length ||
      !image.subarray(0, 8).equals(pngSignature) ||
      crop.width === 0 ||
      crop.height === 0 ||
      crop.x + crop.width > originalWidth ||
      crop.y + crop.height > originalHeight ||
      crop.width !== image.readUInt32BE(16) ||
      crop.height !== image.readUInt32BE(20)
    )
      return;
    return { image, crop };
  } catch {
    signal.throwIfAborted();
    return;
  }
}
