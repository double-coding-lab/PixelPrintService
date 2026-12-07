/** 以 375 逻辑宽判断小图片；使用切图节点自身边界，缺少有效几何时保持 2 倍。 */
export function selectSliceScale(bounds: unknown, figmaBase: unknown = 375, name = ''): 2 | 3 {
  if (name === 'bg' || name.startsWith('bg-')) return 2;
  if (!bounds || typeof bounds !== 'object') return 2;
  const { width, height } = bounds as { width?: unknown; height?: unknown };
  if (
    typeof width !== 'number' ||
    !Number.isFinite(width) ||
    width <= 0 ||
    typeof height !== 'number' ||
    !Number.isFinite(height) ||
    height <= 0 ||
    typeof figmaBase !== 'number' ||
    !Number.isFinite(figmaBase) ||
    figmaBase <= 0
  )
    return 2;
  const ratio = 375 / figmaBase;
  return Math.min(width, height) * ratio <= 24 && Math.max(width, height) * ratio <= 48 ? 3 : 2;
}
