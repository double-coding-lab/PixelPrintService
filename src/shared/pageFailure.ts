/** 只传诊断特征，不上传原始异常、页面文本、完整 URL 或接口响应。 */
export const failureKinds = [
  'entry',
  'stylesheet',
  'chunk',
  'runtime',
  'rejection',
  'startup_timeout',
  'empty_root',
  'render',
  'recoverable',
] as const;
export const failureScopes = ['startup', 'root', 'workspace', 'file', 'editor'] as const;
export const pageRoutes = [
  'workbench',
  'works',
  'plaza',
  'rules',
  'design-usage',
  'other',
] as const;
export const assetPattern = /^[\w.-]{1,96}\.(?:m?js|css|tsx?)$/;
export const framePattern = /^[\w.-]{1,96}\.(?:m?js|tsx?):\d{1,9}:\d{1,9}$/;
export const causePattern =
  /^(?:Minified React error #\d{1,5}|Cannot read properties of (?:null|undefined)(?: \(reading '[\w$]{1,40}'\))?|[\w$.]{1,48} is not (?:a function|defined|iterable)|Maximum call stack size exceeded|Maximum update depth exceeded|Too many re-renders|Failed to fetch dynamically imported module|Failed to fetch|Unexpected token|Loading chunk failed|ResizeObserver loop|Script error|Invalid hook call|(?:Type|Reference|Syntax|Range|Network|ChunkLoad|Security|QuotaExceeded|Abort|URI|Eval)?Error|Unknown)$/;

/** 提取可用于定位的浏览器错误特征，未知业务文案仅保留异常类型。 */
export function failureCause(message: string, name: string) {
  const candidate = message
    .slice(0, 256)
    .replace(/^(?:Uncaught )?(?:\w*Error: )?/, '')
    .split(/;|\n/)[0];
  if (causePattern.test(candidate)) return candidate;
  for (const prefix of [
    'Maximum update depth exceeded',
    'Too many re-renders',
    'Failed to fetch dynamically imported module',
    'Failed to fetch',
    'Unexpected token',
    'ResizeObserver loop',
    'Script error',
    'Invalid hook call',
  ]) {
    if (candidate.startsWith(prefix)) return prefix;
  }
  return causePattern.test(name) ? name : 'Unknown';
}
