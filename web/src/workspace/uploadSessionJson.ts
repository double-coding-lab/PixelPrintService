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
