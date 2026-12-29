import { isLottieArchiveKey } from './lottieArchive';

/** 导入器生成的根目录数据模块不参与页面识别。 */
export function isLottieModulePath(path: string) {
  return /^lottie\/[\p{L}\p{N}_-]{1,80}\.js$/u.test(path);
}

/** 只从生成模块的首行恢复长期 JSON 地址，不解析也不执行模块。 */
export function lottieArchiveLink(path: string, content: string) {
  const prefix = '// Lottie JSON: ';
  if (!isLottieModulePath(path) || !content.startsWith(prefix)) return;
  const header = content.slice(prefix.length, prefix.length + 4096);
  const end = header.indexOf('\n');
  if (end < 0) return;
  const href = header.slice(0, end).replace(/\r$/, '');
  if (/[\s\\\u0000-\u001f\u007f]/u.test(href)) return;
  const relative = /^\/(?:api|files)\//.test(href);
  if (!relative && !/^https?:\/\//i.test(href)) return;
  try {
    const url = new URL(href, 'https://workbench.invalid');
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (relative && !/^\/(?:api|files)\//.test(url.pathname)) ||
      !isLottieArchiveKey(url.pathname) ||
      !url.pathname.endsWith('.json')
    )
      return;
    return relative ? url.pathname : url.href;
  } catch {
    return;
  }
}
