import { Op, type Sequelize } from 'sequelize';
import type { D2cSession } from '@/models/D2cSession';
import type { D2cRun } from '@/models/D2cRun';
import type { D2cVersion } from '@/models/D2cVersion';
import type { D2cWorkspace } from '@/models/D2cWorkspace';
import { sameUser } from '../team/access';
import { parseWorkspaceConfigs } from '../utils/config';
import { ownedSession, ownedWorkspace, requireIdentifier, SessionError } from './access';
import { readMessageQueue } from './queue';
import { appendSessionEvent } from './service';

export type SessionMigrationInput = {
  workspaceId: string;
  expectedWorkspaceId: string;
};

/** 迁移只改变当前归属；会话、对象和固定执行快照继续使用原来的标识。 */
export async function migrateSession(
  mysql: Sequelize,
  userId: string,
  sessionId: string,
  input: SessionMigrationInput,
) {
  requireIdentifier(userId);
  requireIdentifier(sessionId);
  requireIdentifier(input.workspaceId);
  requireIdentifier(input.expectedWorkspaceId);
  const initial = await ownedSession(mysql, userId, sessionId, undefined, 'read');
  if (!sameUser(initial.session.createdUserId, userId))
    throw new SessionError(403, 'SESSION_OWNER_REQUIRED', '仅会话创建者可迁移会话');
  if (initial.session.workspaceId !== input.expectedWorkspaceId)
    throw new SessionError(409, 'SESSION_WORKSPACE_CHANGED', '会话归属已变化，请刷新后重试');
  return mysql.transaction(async (transaction) => {
    // 两个方向的迁移采用相同工作区锁序，随后才锁会话、轮次与版本。
    const workspaces = new Map<string, D2cWorkspace>();
    for (const workspaceId of [...new Set([input.expectedWorkspaceId, input.workspaceId])].sort())
      workspaces.set(workspaceId, await ownedWorkspace(mysql, userId, workspaceId, transaction));
    const target = workspaces.get(input.workspaceId)!;
    const session = await (mysql.models.D2cSession as typeof D2cSession).findOne({
      where: { sessionId },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!session) throw new SessionError(404, 'SESSION_NOT_FOUND', '会话不存在');
    if (session.workspaceId !== input.expectedWorkspaceId)
      throw new SessionError(409, 'SESSION_WORKSPACE_CHANGED', '会话归属已变化，请刷新后重试');
    if (!sameUser(session.createdUserId, userId))
      throw new SessionError(403, 'SESSION_OWNER_REQUIRED', '仅会话创建者可迁移会话');
    if (target.status !== 'ready' || !target.activeResourceRevisionId)
      throw new SessionError(409, 'WORKSPACE_NOT_READY', '目标工作区尚未就绪');
    let configs;
    try {
      configs = parseWorkspaceConfigs(target.configJson);
    } catch {
      throw new SessionError(
        503,
        'WORKSPACE_CONFIG_INVALID',
        '目标工作区生成配置无效，请先修复配置',
      );
    }
    if (!session.target || !configs[session.target])
      throw new SessionError(422, 'TARGET_UNAVAILABLE', '目标工作区未配置此会话的生成目标');
    const unfinished = await (mysql.models.D2cRun as typeof D2cRun).findOne({
      attributes: ['runId'],
      where: {
        sessionId,
        status: { [Op.notIn]: ['succeeded', 'failed', 'cancelled'] },
      },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (session.activeRunId || unfinished)
      throw new SessionError(
        409,
        'SESSION_BUSY',
        '请先完成或明确结束当前轮次，再迁移会话；等待回答的任务也需先处理',
      );
    const queued = await readMessageQueue(mysql, sessionId, transaction);
    if (queued.some((item) => item.status === 'queued' || item.status === 'guidance_pending'))
      throw new SessionError(409, 'SESSION_BUSY', '请先处理或移除待发送消息，再迁移会话');
    const versions = await (mysql.models.D2cVersion as typeof D2cVersion).findAll({
      attributes: ['id', 'versionId', 'workspaceId', 'status'],
      where: { sessionId },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (versions.some((version) => version.status === 'saving'))
      throw new SessionError(409, 'SESSION_BUSY', '正在保存会话版本，请保存结束后再迁移');
    if (input.workspaceId === input.expectedWorkspaceId) return { session, workspace: target };
    for (const version of versions)
      await version.update({ workspaceId: target.workspaceId }, { transaction });
    await session.update({ workspaceId: target.workspaceId }, { transaction });
    await appendSessionEvent(mysql, session, transaction, {
      kind: 'session_changed',
      displayPayload: {
        workspaceId: target.workspaceId,
        previousWorkspaceId: input.expectedWorkspaceId,
      },
    });
    return { session, workspace: target };
  });
}
