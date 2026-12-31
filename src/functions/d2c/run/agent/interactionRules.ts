import type { ToolMessage } from '@langchain/core/messages';
import { z } from 'zod';
import { assertArtifactPath } from '../../utils/paths';

/** 沿用旧检查点的 [path, mode] 键，旧失败没有扫描归属时只允许同范围解除。 */
export const interactionRuleState = z.object({
  outstandingRules: z.array(z.string()).default([]),
  scanOnlyRules: z.record(z.string(), z.string()).default({}),
  passedRules: z
    .record(
      z.string(),
      z.object({ path: z.string(), revision: z.number().int().nonnegative().optional() }),
    )
    .default({}),
});
type RuleState = z.infer<typeof interactionRuleState>;

/** merge 遍历所属页面的扫描报告。区块特有规则及没有明确文件归属的失败仍需原范围复查。 */
function scanOwner(path: string, mode: string, report: unknown) {
  if (mode !== 'block' || !path) return;
  const failure = report as { ok?: boolean; violations?: { rule: string; file: string }[] };
  if (
    failure?.ok === false &&
    Array.isArray(failure.violations) &&
    failure.violations.length &&
    failure.violations.every(
      (item) => item?.rule === 'GATE-native-rule-scan' && item.file === path + '/rule-hits.json',
    )
  )
    return path.replace(/\/blocks\/[^/]+$/u, '');
}

/** 工具反馈内嵌的报告只能解释失败，不能替代一次成功执行。 */
export function updateRuleEvidence(
  state: RuleState,
  args: Record<string, unknown>,
  result: ToolMessage,
  stale: boolean,
) {
  let key = JSON.stringify([args.path, args.mode]);
  let owner: string | undefined;
  try {
    const receipt = JSON.parse(result.text);
    const scope = receipt.actualScope ?? args;
    const path = assertArtifactPath(scope.path);
    const mode = scope.mode;
    if (mode !== 'merge' && mode !== 'block') throw new Error('Invalid check_rules scope');
    key = JSON.stringify([path, mode]);
    if (result.status !== 'error' && (!result.name || result.name === 'check_rules')) {
      if (
        receipt.status === 'not_checked' ||
        (receipt.scope === 'local' && receipt.reused === true)
      )
        return;
      const executed =
        (receipt.checked === undefined && receipt.skipped === undefined) ||
        (Array.isArray(receipt.checked) &&
          (receipt.skipped === undefined || Array.isArray(receipt.skipped)) &&
          receipt.checked.some(
            (rule: unknown) => typeof rule === 'string' && rule && !receipt.skipped?.includes(rule),
          ));
      if (
        !stale &&
        (receipt.fileRevision === undefined ||
          (Number.isSafeInteger(receipt.fileRevision) && receipt.fileRevision >= 0)) &&
        receipt.ok === true &&
        receipt.type !== 'tool_feedback' &&
        executed &&
        !receipt.failed?.length &&
        Array.isArray(receipt.violations) &&
        !receipt.violations.length
      ) {
        state.outstandingRules = state.outstandingRules.filter((item) => {
          if (item !== key && !(mode === 'merge' && state.scanOnlyRules[item] === path))
            return true;
          delete state.scanOnlyRules[item];
          return false;
        });
        state.passedRules[key] = { path, revision: receipt.fileRevision };
        return;
      }
      const report =
        receipt.type === 'tool_feedback' && receipt.code === 'RULES_FAILED'
          ? JSON.parse(receipt.report)
          : receipt;
      owner = scanOwner(path, mode, report);
    }
  } catch {
    // 回执不完整，按原范围保留失败。
  }
  delete state.passedRules[key];
  if (!owner) delete state.scanOnlyRules[key];
  if (!state.outstandingRules.includes(key)) {
    state.outstandingRules.push(key);
    if (owner) state.scanOnlyRules[key] = owner;
  }
}

/** 已通过的规则只对检查时的源码有效。变更后需要在实际影响的目录重查。 */
export function invalidateRuleEvidence(state: RuleState, files: string[], latestRevision?: number) {
  for (const [key, { path, revision }] of Object.entries(state.passedRules)) {
    const outdated =
      revision !== undefined && latestRevision !== undefined && revision < latestRevision;
    if (!outdated && !files.some((file) => !file || file.startsWith(path + '/'))) continue;
    if (!state.outstandingRules.includes(key)) state.outstandingRules.push(key);
    delete state.passedRules[key];
  }
}
