/** 按 UTF-16 上限截取展示文本，边界高代理字符等待后续分片，完整代理对保持原样。 */
export function unicodePrefix(value: string, length: number): string {
  const end = Math.max(0, Math.min(value.length, Math.trunc(length)));
  const code = value.charCodeAt(end - 1);
  return value.slice(0, code >= 0xd800 && code <= 0xdbff ? end - 1 : end);
}
