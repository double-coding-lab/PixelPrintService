import { createHash } from 'node:crypto';

export type CliWorkspaceTarget = 'h5' | 'rn';
export const CLI_WORKSPACE_SLOT_LIMIT = 1000;

export function isCliWorkspaceTarget(value: unknown): value is CliWorkspaceTarget {
  return value === 'h5' || value === 'rn';
}

/** 旧调用保持原身份摘要；目标调用使用独立命名空间，不接管历史工作区。 */
export function cliWorkspaceId(userId: string, slot: number, target?: CliWorkspaceTarget) {
  const identity = target === undefined ? userId : JSON.stringify([userId, target]);
  const hash = createHash('sha256').update(identity).digest('hex').slice(0, 40);
  return `cli-${hash}-${slot}`;
}

/** 保持既有 CLI ID 结构，使工作区与会话接口的保护识别一致。 */
export function isCliWorkspaceId(id: string) {
  return /^cli-[a-f0-9]{40}-[0-9]+$/.test(id);
}

export function cliWorkspaceName(target?: CliWorkspaceTarget) {
  return target === undefined ? 'CLI 工作区' : `${target === 'h5' ? 'WEB' : 'RN'} CLI 工作区`;
}
