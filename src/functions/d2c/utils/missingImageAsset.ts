import { StorageError } from '@/hooks/tools/storage';
import { isImageFileName } from './imageObjectName';

/** 仅把可信存储明确返回不存在的产物图片视作可补取资源，不吞其他存储错误。 */
export function isMissingImageAsset(
  file: { kind?: string | null; path?: string | null; objectLocator?: unknown },
  error: unknown,
): boolean {
  const locator = file.objectLocator as { mimeType?: unknown } | null;
  if (
    file.kind !== 'asset' ||
    !file.objectLocator ||
    !(
      isImageFileName(file.path ?? '') ||
      (typeof locator?.mimeType === 'string' && locator.mimeType.startsWith('image/'))
    )
  )
    return false;
  const seen = new Set<Error>();
  let current = error;
  for (let depth = 0; current instanceof Error && depth < 12 && !seen.has(current); depth++) {
    seen.add(current);
    if (
      current instanceof StorageError &&
      current.stage === 'download' &&
      current.statusCode === 404
    )
      return true;
    if (current.name === 'AbortError' || current.name === 'TimeoutError') return false;
    current = current.cause;
  }
  return false;
}

/** 路径使用JSON转义，不把资源定位或上游响应拼进模型指令。 */
export function missingImageGuidance(paths: readonly string[]): string {
  if (!paths.length) return '';
  return (
    '\n[平台资源状态] 以下产物图片已由存储确认不存在，本轮未写入占位文件：' +
    JSON.stringify(paths) +
    '。缺图本身不阻断本轮对话、代码修改和编译，不要求先恢复图片。继续完成用户当前任务，并如实说明缺图；只有用户要求补图时才从原设计重新导出、上传并更新引用。不要制造空白图或透明图冒充恢复，编译通过不代表图片恢复或视觉验收通过。\n'
  );
}
