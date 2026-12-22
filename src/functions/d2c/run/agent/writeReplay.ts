import { toolIssue } from '../toolFeedback';

/** 兼容旧检查点中的占位文案、历史归档和复制到正文中的结构化摘要。 */
function isReference(value: unknown): boolean {
  if (typeof value === 'string') {
    if (/[\[【]\s*仅模型视图省略已保存(?:正文|的原片段)/u.test(value)) return true;
    if (!/^\s*\{/.test(value) || !value.includes('_reference')) return false;
    try {
      value = JSON.parse(value);
    } catch {
      return false;
    }
  }
  if (!value || typeof value !== 'object') return false;
  const ref = value as Record<string, unknown>;
  return (
    (ref.type === 'saved_body_reference' && 'sha256' in ref) ||
    (ref.type === 'historical_source_reference' && 'archivePath' in ref) ||
    (ref.type === 'context_reference' && 'duplicateOfToolCallId' in ref)
  );
}

/** 在工具解析丢弃额外字段前检查整批新正文。允许用真实代码替换旧文件中的占位文字。 */
export function guardWriteReplay(name: 'write_file' | 'edit_file', args: Record<string, unknown>) {
  const replay =
    name === 'write_file'
      ? isReference(args.content)
      : isReference(args.newText) ||
        (Array.isArray(args.edits) && args.edits.some((edit) => isReference(edit?.newText)));
  if (replay || isReference(args.savedBody))
    throw toolIssue(
      'MODEL_VIEW_REPLAY',
      'VALIDATION_FAILED',
      { stage: 'tool', tool: name },
      {
        path: typeof args.path === 'string' ? args.path.slice(0, 1024) : undefined,
      },
    );
}
