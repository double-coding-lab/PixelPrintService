/** 规则检查事件只投影固定原因，历史记录中的任意文本不得进入时间线。 */
export const ruleReuseReasons = {
  scope_changed: '报告目录与修改范围不符',
  report_root_mismatch: '页面与区块的设计根不符',
  requested_root_mismatch: '指定检查根与报告根不符',
  reference_changed: '参考设计与检查范围不符',
  origin_changed: '主稿绑定变化',
  origin_missing: '缺少主稿绑定',
  assets_changed: '素材地址变化',
  revision_changed: '源码或报告另有写入',
  source_changed: '源码与稳定存档不符',
  cache_changed: '设计缓存不完整或摘要不符',
  flat_page_changed: '派生入口未同步相同文案',
  non_copy_edit: '无法确认为唯一静态文案修改',
  copy_edit_missing: '缺少保存前后的文案证据',
  tracking_disabled: '本轮未采集局部修改证据',
  report_missing: '缺少稳定报告',
  report_bytes_changed: '原报告字节不符',
  unsupported_rules: '规则缺失或已变化',
  text_node_unverified: '修改节点未匹配范围内的有效文本',
  text_outside_edit: '其他设计文案变化',
  invalid_report: '报告格式无效',
  invalid_hits: '报告命中格式无效',
  invalid_fingerprint: '历史指纹格式无效',
  invalid_text_proof: '文案证据绑定无效',
  legacy_fingerprint_mismatch: '无法重建历史扫描指纹',
  fingerprint_mismatch: '扫描指纹不符',
  prior_hit_mismatch: '历史程序命中缺失或不符',
  prior_pending_review: '历史判断未完成',
  prior_review_hit_missing: '历史判断缺少对应命中',
  prior_report_mismatch: '历史报告范围或内容不符',
  prior_invalid_hits: '历史命中格式无效',
  report_too_large: '迁移报告超出大小限制',
  report_redacted: '迁移报告会被脱敏',
  reopened_review: '相关判断需重新核对',
  pending_review: '仍有未完成判断',
  review_hit_missing: '判断缺少对应命中',
  hit_mismatch: '程序命中缺失或不符',
  report_mismatch: '报告范围或内容不符',
};

/** 未知原因沿用旧版策略展示。 */
export function ruleReuseReason(value: unknown) {
  if (typeof value === 'string' && Object.hasOwn(ruleReuseReasons, value))
    return value as keyof typeof ruleReuseReasons;
}
