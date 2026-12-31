import { completeRuleSet, type CopyChange } from './copyEdit';

// 在创建工具和最终验收时分别核对同一笔需求，其他任务无需创建源码副本。
export function singleCopyRequest(text: string) {
  const request =
    /^(?:请)?(?:只|仅)?(?:把|将)[\p{L}\d]{0,28}(?:文案|文字|标题)[「“]([^」”\n]{1,128})[」”](?:改为|改成|换成|替换为)[「“]([^」”\n]{1,128})[」”](?:[，,](?:保持|保留)(?:其余|其他|原有)?(?:布局|样式|文字|文案|交互|功能)(?:[和、与及](?:布局|样式|文字|文案|交互|功能))*不变)?[。！!]?$/u.exec(
      text.trim(),
    );
  if (request && request[1] !== request[2]) return { before: request[1], after: request[2] };
}

/** 仅接受冻结 H5 脚本完整执行后、有明确节点归属的存量覆盖问题。 */
export function coverageIssues(text: string, affected: Set<string>) {
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    return;
  }
  if (
    report?.ok !== false ||
    !Array.isArray(report.violations) ||
    !report.violations.length ||
    !completeRuleSet(report, 'h5', 'merge')
  )
    return;
  const rules = new Set<string>();
  const keys: string[] = [];
  for (const issue of report.violations) {
    if (
      !['R02', 'R03', 'R05', 'R21'].includes(issue?.rule) ||
      typeof issue.nodeId !== 'string' ||
      !/^\d+:\d+$/.test(issue.nodeId) ||
      affected.has(issue.nodeId) ||
      typeof issue.actual !== 'string' ||
      !issue.actual ||
      typeof issue.expected !== 'string' ||
      !issue.expected ||
      typeof issue.file !== 'string' ||
      !issue.file
    )
      return;
    rules.add(issue.rule);
    // 保留完整诊断和重复次数，同节点同规则的严重度、实际值、证据变化都不能沿用。
    keys.push(JSON.stringify(issue));
  }
  if (rules.size !== report.failed.length || !report.failed.every((r: string) => rules.has(r)))
    return;
  return keys;
}

/** 在当前可信设计树内找唯一的文案节点，排除它及其祖先上的覆盖异常。 */
export function copyScope(root: unknown, change: CopyChange) {
  // 单个分支的字面量不能证明当前可见文案或全部交互状态。
  if (change.branch !== undefined) return;
  type Node = { id?: string; type?: string; children?: Node[] };
  const affected = new Set<string>();
  let matches = 0;
  let valid = true;
  function walk(node: Node): boolean {
    if (
      !node ||
      typeof node.id !== 'string' ||
      (node.children !== undefined && !Array.isArray(node.children))
    ) {
      valid = false;
      return false;
    }
    let found = node.id === change.id;
    if (found) matches += node.type === 'TEXT' ? 1 : 2;
    for (const child of node.children ?? []) if (walk(child)) found = true;
    if (found) affected.add(node.id);
    return found;
  }
  walk(root as Node);
  if (valid && matches === 1) return affected;
}

/** 按次扣除相同问题。基线和当前报告来自同一冻结脚本、同一设计输入的独立执行。 */
export function unchangedCoverage(before: string, next: string[], affected: Set<string>) {
  const old = coverageIssues(before, affected);
  if (!old || !next.length) return;
  const counts = new Map<string, number>();
  for (const key of old) counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const key of next) {
    const count = counts.get(key);
    if (!count) return;
    counts.set(key, count - 1);
  }
  return next.length;
}
