import { imageBase64 } from './attachments';
import { data, id } from './api';
import { isEditableFilePath } from './editableFiles';
import type { FileList } from './types';

/** 保存用户所选 JSON 到当前会话；内容仅随文件请求传输，聊天草稿只引用路径。 */
export async function uploadSessionJson(sessionId: string, file: File, signal: AbortSignal) {
  if (!/\.json$/i.test(file.name)) throw new Error('请选择 .json 文件');
  if (!file.size || file.size > 10 * 1024 * 1024)
    throw new Error('请选择 10 MiB 以内的非空 JSON 文件');
  const content = await file.text();
  let isAnimation = false;
  try {
    const parsed = JSON.parse(content);
    isAnimation =
      Array.isArray(parsed?.layers) &&
      typeof parsed.fr === 'number' &&
      typeof parsed.op === 'number';
  } catch {
    throw new Error('JSON 格式无效，请检查文件后重新选择');
  }
  signal.throwIfAborted();
  const root = '/sessions/' + id(sessionId) + '/files';
  const list = await data<FileList>(root, { signal });
  const base =
    Array.from(
      file.name
        .slice(0, -5)
        .normalize('NFKC')
        .replace(/[^\p{L}\p{N}_-]+/gu, '-'),
    )
      .slice(0, 80)
      .join('')
      .replace(/^-+|-+$/g, '') || 'file';
  const paths = new Set(list.files.map((entry) => entry.path));
  const directory = isAnimation ? 'lottie/' : 'uploads/';
  let path = directory + base + '.json';
  for (
    let suffix = 2;
    paths.has(path) ||
    (isAnimation && paths.has(path.slice(0, -5) + '.js')) ||
    !isEditableFilePath(path);
    suffix++
  ) {
    const ending = '-' + suffix;
    path =
      directory +
      Array.from(base)
        .slice(0, 80 - ending.length)
        .join('') +
      ending +
      '.json';
  }
  await data(root, {
    method: 'POST',
    body: JSON.stringify({ path, content, baseFileRevision: list.fileRevision }),
    signal,
  });
  return { path, isAnimation };
}

/** 本地动画以独立路径交给 Agent，保留用户已输入的要求。 */
export function appendJsonReference(
  draft: string,
  file: Awaited<ReturnType<typeof uploadSessionJson>>,
) {
  const reference = file.isAnimation ? file.path : '已上传会话文件：' + file.path;
  return [draft, reference].filter(Boolean).join('\n\n');
}

export type UploadReference = {
  path: string;
  name: string;
  size: number;
  count?: number;
  ignored?: number;
  isAnimation: boolean;
};

/** 文件按顺序写入，后一个请求使用前一个导入后的最新修订。 */
export async function uploadSessionFile(
  sessionId: string,
  file: File,
  signal: AbortSignal,
): Promise<UploadReference> {
  if (!/\.(json|zip)$/i.test(file.name)) throw new Error('仅支持 PNG、JPEG、WebP、JSON 和 ZIP');
  const name = file.name.replace(/[\x00-\x1f\u2028\u2029]/g, '_');
  const size = file.size;
  if (/\.json$/i.test(name))
    return { ...(await uploadSessionJson(sessionId, file, signal)), name, size };
  if (!size || size > 10 * 1024 * 1024) throw new Error('请选择 10 MiB 以内的非空 ZIP 文件');
  const root = '/sessions/' + id(sessionId) + '/files';
  const base64 = await imageBase64(file, signal);
  const { fileRevision } = await data<FileList>(root, { signal });
  const result = await data<{ path: string; count: number; ignored: number }>(root + '/archive', {
    method: 'POST',
    signal,
    body: JSON.stringify({ fileName: name, base64, baseFileRevision: fileRevision }),
  });
  return { ...result, name, size, isAnimation: false };
}

const zipHint = '按需列出并读取该目录的 JSON、图片与源码（源码另加 .txt 后缀），仅作为本轮参考。';

/** 草稿与消息共用可读的路径引用，避免另存文件正文或在重载后丢失附件。 */
export function withUploads(text: string, files: UploadReference[]) {
  return [
    text,
    ...files.map((f) =>
      f.count !== undefined
        ? `📎 ZIP ${f.name} (${f.size} B, ${f.count} 个文件, 跳过 ${f.ignored ?? 0} 项) ${f.path}/\n${zipHint}`
        : `📎 JSON ${f.name} (${f.size} B)\n${appendJsonReference('', f)}`,
    ),
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** 只识别末尾完整的附件段，普通文本及历史消息保留原样。 */
export function splitUploads(value: string) {
  let text = value;
  const files: UploadReference[] = [];
  while (text) {
    const separator = text.lastIndexOf('\n\n📎 ');
    const block = separator < 0 ? text : text.slice(separator + 2);
    if (!block.startsWith('📎 ')) break;
    const json =
      /^📎 JSON (.*\.json) \((\d+) B\)\n(?:已上传会话文件：)?((?:uploads|lottie)\/[\p{L}\p{N}_-]+\.json)$/iu.exec(
        block,
      );
    const zip =
      /^📎 ZIP (.*\.zip) \((\d+) B, (\d+) 个文件, 跳过 (\d+) 项\) (uploads\/zip-[a-f0-9-]+)\/\n(.+)$/i.exec(
        block,
      );
    if (json)
      files.unshift({
        name: json[1],
        size: Number(json[2]),
        path: json[3],
        isAnimation: json[3].startsWith('lottie/'),
      });
    else if (zip && zip[6] === zipHint)
      files.unshift({
        name: zip[1],
        size: Number(zip[2]),
        count: Number(zip[3]),
        ignored: Number(zip[4]),
        path: zip[5],
        isAnimation: false,
      });
    else break;
    text = separator < 0 ? '' : text.slice(0, separator);
  }
  return { text, files };
}
