import type { ToolMessage } from '@langchain/core/messages';

/** 只把配对的真实模块替换回执当作已有页面的源码变化。 */
export function lottieImportReceipt(name: string, result: ToolMessage) {
  if (name !== 'import_lottie' || result.name !== name || result.status === 'error') return;
  try {
    const value = JSON.parse(result.text);
    if (value?.ok === false && typeof value.message === 'string')
      return { invalidates: false } as const;
    if (
      value?.ok === true &&
      typeof value.path === 'string' &&
      typeof value.archiveUrl === 'string' &&
      typeof value.changed === 'boolean' &&
      typeof value.replaced === 'boolean'
    )
      return {
        invalidates: value.changed && value.replaced,
        path: value.path as string,
        archiveUrl: value.archiveUrl as string,
      };
  } catch {
    // 恢复时缺少完整回执，不能证明替换过已有模块。
  }
}
