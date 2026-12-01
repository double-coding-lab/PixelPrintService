/** 使用当前摘要的姓名及账号，不查询或枚举站点用户目录。 */
export function formatCreatorLabel(userId?: string | null, name?: string | null) {
  const id = userId?.trim();
  const label = name?.trim();
  if (id && label && id.toLowerCase() !== label.toLowerCase()) return `${label}（${id}）`;
  return label || id || '未记录';
}
