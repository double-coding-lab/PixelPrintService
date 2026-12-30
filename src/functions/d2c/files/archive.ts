import { randomUUID } from 'node:crypto';
import { SessionError } from '../session/access';
import { inspectAttachmentImage } from '../session/attachments';
import { imageContentType } from '../utils/imageObjectName';
import { assertArtifactPath } from '../utils/paths';
import { unpackZip } from '../utils/unpackZip';

export const archiveBytes = 10 * 1024 * 1024;
const source =
  /\.(?:[cm]?[jt]sx?|vue|svelte|astro|html?|css|s[ac]ss|less|styl|mdx?|txt|xml|svg|wxml|wxss|java|kt|swift|dart|py|go|rb|rs|php|[ch](?:pp)?|sh|sql|ya?ml)$/i;

function reject(message: string): never {
  throw new SessionError(422, 'INVALID_ARCHIVE', message);
}

type Entry = { path: string } & ({ content: string } | { bytes: Buffer; mimeType: string });

/** 仅在内存展开。源码以纯文本存放，既不覆盖现有文件，也不让入口识别或编译器执行样例。 */
export function parseArchive(
  input: { fileName: string; base64: string },
  textLimit: number,
  uploadLimit: number,
) {
  if (!/\.zip$/i.test(input.fileName) || !/^[\w+/]+={0,2}$/.test(input.base64))
    reject('请选择有效的 ZIP 文件');
  const bytes = Buffer.from(input.base64, 'base64');
  if (
    !bytes.length ||
    bytes.length > Math.min(archiveBytes, uploadLimit) ||
    bytes.toString('base64') !== input.base64
  )
    reject('ZIP 为空、编码错误或超过上传限制（最大 10 MiB）');
  let files: Record<string, Uint8Array>;
  try {
    files = unpackZip(bytes);
  } catch (error) {
    reject(error instanceof Error ? error.message : 'ZIP 解压失败');
  }
  const folder = 'uploads/zip-' + randomUUID();
  const entries: Entry[] = [];
  const seen = new Set<string>();
  const directories = new Set<string>();
  let ignored = 0;
  for (const [name, raw] of Object.entries(files)) {
    const image = /\.(?:png|jpe?g|webp)$/i.test(name);
    const json = /\.json$/i.test(name);
    if (
      (!json && !image && !source.test(name)) ||
      /(?:^|\/)(?:node_modules|__MACOSX|dist|build|coverage|credentials\.json|secrets?\.json|package-lock\.json)(?:\/|$)/i.test(
        name,
      )
    ) {
      ignored++;
      continue;
    }
    const path = folder + '/' + name + (image || json || /\.txt$/i.test(name) ? '' : '.txt');
    const key = path.normalize('NFC').toLowerCase();
    const parents = key.split('/');
    parents.pop();
    while (parents.length > 1) {
      const dir = parents.join('/');
      if (seen.has(dir)) reject('ZIP 内文件与文件夹重名');
      directories.add(dir);
      parents.pop();
    }
    try {
      if (
        assertArtifactPath(path) !== path ||
        Buffer.byteLength(path) > 1024 ||
        seen.has(key) ||
        directories.has(key)
      )
        throw Error();
    } catch {
      reject('ZIP 中有重复、过长或不支持的路径，请检查后重试');
    }
    seen.add(key);
    if (image) {
      const data = Buffer.from(raw);
      if (data.length > Math.min(uploadLimit, archiveBytes)) reject('包内图片超过上传限制');
      const { mimeType } = inspectAttachmentImage(data);
      if (mimeType !== imageContentType(name)) reject('包内图片类型与后缀不匹配');
      entries.push({ path, bytes: data, mimeType });
    } else {
      if (raw.length > textLimit) reject('包内文本超过单文件大小限制：' + name);
      try {
        const content = new TextDecoder('utf-8', { fatal: true }).decode(raw);
        if (content.includes('\0')) throw Error();
        if (json) JSON.parse(content);
        entries.push({ path, content });
      } catch {
        reject((json ? 'JSON 格式错误：' : '请使用 UTF-8 文本：') + name);
      }
    }
    if (entries.length > 128) reject('ZIP 最多导入 128 个文件，请精简后重试');
  }
  if (!entries.length) reject('ZIP 内没有可用的 JSON、PNG、JPEG、WebP 或源码文件');
  return { folder, entries, ignored };
}
