import { Op, Transaction, col, fn, where, type Sequelize } from 'sequelize';
import type { D2cWorkspace } from '@/models/D2cWorkspace';
import type { D2cSession } from '@/models/D2cSession';
import type { D2cRun } from '@/models/D2cRun';
import type { ActiveSessionSummary } from '../../../../shared/activeSessions';
import { visibleWorkspaceWhere } from '../team/access';
import { requireIdentifier, SessionError } from './access';

/** 一致读内跨工作区汇总活动会话，显式排除源码、问题正文与模型快照等大字段。 */
export async function listActiveSessions(
  mysql: Sequelize,
  userId: string,
  page = 1,
  pageSize = 20,
) {
  requireIdentifier(userId);
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > 1000000 ||
    !Number.isSafeInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > 50
  )
    throw new SessionError(422, 'INVALID_PAGE', '分页参数无效');
  return mysql.transaction(
    { isolationLevel: Transaction.ISOLATION_LEVELS.REPEATABLE_READ },
    async (transaction) => {
      const workspaces = await (mysql.models.D2cWorkspace as typeof D2cWorkspace).findAll({
        where: await visibleWorkspaceWhere(mysql, userId, {}, transaction),
        attributes: ['workspaceId', 'name', 'teamId'],
        transaction,
      });
      if (!workspaces.length) return { items: [], total: 0 };
      const sessions = await (mysql.models.D2cSession as typeof D2cSession).findAll({
        where: {
          workspaceId: {
            [Op.in]: workspaces
              .map((row) => row.workspaceId)
              .filter((id): id is string => Boolean(id)),
          },
          activeRunId: { [Op.ne]: null },
        },
        attributes: ['sessionId', 'workspaceId', 'name', 'target', 'activeRunId'],
        transaction,
      });
      if (!sessions.length) return { items: [], total: 0 };
      const model = mysql.models.D2cRun as typeof D2cRun;
      const where = {
        status: { [Op.in]: ['queued', 'running', 'waiting_input', 'stopping'] },
        [Op.or]: sessions.map((row) => ({ runId: row.activeRunId, sessionId: row.sessionId })),
      };
      const result = await model.findAndCountAll({
        where,
        attributes: ['runId', 'sessionId', 'status', 'updatedAt'],
        order: [
          ['updatedAt', 'DESC'],
          ['id', 'DESC'],
        ],
        limit: pageSize,
        offset: (page - 1) * pageSize,
        transaction,
      });
      const sessionById = new Map(sessions.map((row) => [row.sessionId, row]));
      const workspaceById = new Map(workspaces.map((row) => [row.workspaceId, row]));
      const items: ActiveSessionSummary[] = result.rows.map((run) => {
        const session = sessionById.get(run.sessionId)!;
        const workspace = workspaceById.get(session.workspaceId)!;
        return {
          sessionId: session.sessionId!,
          workspaceId: session.workspaceId!,
          name: session.name!,
          workspaceName: workspace.name || '未命名工作区',
          teamId: workspace.teamId || null,
          target: session.target!,
          runId: run.runId!,
          status: run.status as ActiveSessionSummary['status'],
          updatedAt: run.updatedAt?.toISOString() ?? null,
        };
      });
      return { items, total: result.count };
    },
  );
}

/** 全状态列表先分页会话，再有界读取当前轮次或最新历史轮次；全程仅投影轻量元数据。 */
export async function listAllSessions(
  mysql: Sequelize,
  identity: string,
  page = 1,
  pageSize = 20,
  query = '',
) {
  requireIdentifier(identity);
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > 1000000 ||
    !Number.isSafeInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > 50
  )
    throw new SessionError(422, 'INVALID_PAGE', '分页参数无效');
  if (typeof query !== 'string' || query.length > 100)
    throw new SessionError(422, 'INVALID_SEARCH', '搜索内容最多100个字符');
  const keyword = query.trim().toLowerCase();
  return mysql.transaction(
    { isolationLevel: Transaction.ISOLATION_LEVELS.REPEATABLE_READ },
    async (transaction) => {
      const workspaces = await (mysql.models.D2cWorkspace as typeof D2cWorkspace).findAll({
        where: await visibleWorkspaceWhere(mysql, identity, {}, transaction),
        attributes: ['workspaceId', 'name', 'teamId'],
        transaction,
      });
      if (!workspaces.length) return { items: [], total: 0 };
      const result = await (mysql.models.D2cSession as typeof D2cSession).findAndCountAll({
        where: {
          ...(keyword
            ? { [Op.and]: [where(fn('LOCATE', keyword, fn('LOWER', col('name'))), { [Op.gt]: 0 })] }
            : {}),
          workspaceId: {
            [Op.in]: workspaces
              .map((row) => row.workspaceId)
              .filter((id): id is string => Boolean(id)),
          },
        },
        attributes: [
          'sessionId',
          'workspaceId',
          'name',
          'target',
          'activeRunId',
          'updatedAt',
          'createdUserId',
          'creatorName',
        ],
        order: [
          ['updatedAt', 'DESC'],
          ['id', 'DESC'],
        ],
        limit: pageSize,
        offset: (page - 1) * pageSize,
        transaction,
      });
      const workspaceById = new Map(workspaces.map((row) => [row.workspaceId, row]));
      const participants = await sessionParticipants(
        mysql,
        result.rows.map((row) => row.sessionId!),
        transaction,
      );
      const items = [];
      for (const session of result.rows) {
        // 不扫描全部历史；activeRunId 必须同时匹配 sessionId，避免跨会话串读。
        const [run] = await (mysql.models.D2cRun as typeof D2cRun).findAll({
          where: {
            sessionId: session.sessionId,
            ...(session.activeRunId ? { runId: session.activeRunId } : {}),
          },
          attributes: ['runId', 'status'],
          order: [
            ['createdAt', 'DESC'],
            ['id', 'DESC'],
          ],
          limit: 1,
          transaction,
        });
        const workspace = workspaceById.get(session.workspaceId)!;
        items.push({
          sessionId: session.sessionId!,
          workspaceId: session.workspaceId!,
          name: session.name!,
          createdUserId: session.createdUserId ?? null,
          creatorName: session.creatorName ?? null,
          collaboratorUserIds: [...(participants.get(session.sessionId!) ?? [])]
            .filter((userId) => userId !== session.createdUserId?.trim().toLowerCase())
            .sort(),
          workspaceName: workspace.name || '未命名工作区',
          teamId: workspace.teamId || null,
          target: session.target!,
          runId: run?.runId ?? null,
          status: run?.status ?? 'idle',
          updatedAt: session.updatedAt?.toISOString() ?? null,
        });
      }
      return { items, total: result.count };
    },
  );
}

/** 在调用方完成会话权限检查后，按实际发起轮次的账号聚合。 */
export async function sessionParticipants(
  mysql: Sequelize,
  sessionIds: string[],
  transaction: Transaction,
) {
  // 仅查询已授权当页的参与者，避免按会话逐条读取完整轮次。
  const participants = new Map<string, Set<string>>();
  if (sessionIds.length) {
    const pairs = await (mysql.models.D2cRun as typeof D2cRun).findAll({
      where: { sessionId: { [Op.in]: sessionIds } },
      attributes: ['sessionId', 'requestedUserId'],
      group: ['sessionId', 'requestedUserId'],
      raw: true,
      transaction,
    });
    for (const pair of pairs) {
      const key = pair.requestedUserId?.trim().toLowerCase();
      if (!pair.sessionId || !key) continue;
      const group = participants.get(pair.sessionId) ?? new Set<string>();
      group.add(key);
      participants.set(pair.sessionId, group);
    }
  }
  return participants;
}
