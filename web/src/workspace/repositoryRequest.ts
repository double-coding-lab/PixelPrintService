export type RepositoryMode = 'modify' | 'style' | 'layout';

/** 识别正文中可定位图层的设计链接，实际访问仍由服务端设计工具校验。 */
export function hasDesignLink(text: string) {
  for (const match of text.matchAll(/https:\/\/(?:www\.)?figma\.com\/[^\s<>"'）。，]+/gi)) {
    try {
      const url = new URL(match[0]);
      if (
        /^\/(?:file|design)\/[a-zA-Z0-9_-]+(?:\/|$)/.test(url.pathname) &&
        /^\d+[:-]\d+$/.test(url.searchParams.get('node-id') ?? '') &&
        ![...url.searchParams.keys()].some((key) => /token|auth|secret|key/i.test(key))
      )
        return true;
    } catch {
      // 不完整的粘贴内容继续作为普通输入。
    }
  }
  return false;
}

/** 范围说明直接写入本条用户消息，排队、重试与历史回看保持相同语义。 */
export function repositoryRequest(mode: RepositoryMode, text: string, hasImages: boolean) {
  if (mode === 'modify') return { content: text };
  if (!hasImages && !hasDesignLink(text))
    return { error: '请先粘贴设计截图，或输入带 node-id 的 Figma 设计链接。' };
  const scope =
    mode === 'style'
      ? '只还原样式。保留原布局、组件结构、业务逻辑和交互，仅调整颜色、字体、圆角、边框、阴影等视觉样式。'
      : '还原布局和样式。按参考稿调整页面层级、位置、尺寸和视觉样式，保留现有业务逻辑和交互。';
  const content = ['按设计稿还原：' + scope, text].filter(Boolean).join('\n');
  if (new TextEncoder().encode(content).length > 65536)
    return { error: '加上还原范围后超过 64 KiB，请缩短描述。' };
  return { content };
}
