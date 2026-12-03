import { Op, literal, type Sequelize, type Transaction, type WhereOptions } from 'sequelize';
import type { D2cVersion } from '@/models/D2cVersion';
import { ownedSession, SessionError } from '../session/access';
import { FIRST_GENERATION_REQUEST_ID } from '../version/firstGeneration';

export function automaticVersion(version: D2cVersion) {
  return version.clientRequestId === FIRST_GENERATION_REQUEST_ID;
}

/** 自动快照使用当前来源权限；已删除、已迁移或不可读的来源统一隐藏。 */
export async function authorizeVersion(
  mysql: Sequelize,
  identity: string,
  version: D2cVersion,
  transaction?: Transaction,
) {
  if (!automaticVersion(version)) return;
  if (version.sessionId && version.workspaceId) {
    try {
      const { session } = await ownedSession(
        mysql,
        identity,
        version.sessionId,
        transaction,
        'read',
      );
      if (session.workspaceId === version.workspaceId) return;
    } catch (error) {
      if (!(error instanceof SessionError && [404, 422].includes(error.statusCode))) throw error;
    }
  }
  throw new SessionError(404, 'VERSION_NOT_FOUND', '暂存版本不存在');
}

/** 页码、总数和封面共用同一筛选。手动版本可脱离来源；自动版本必须匹配存活的会话和工作区。 */
export function galleryVisibility(): WhereOptions {
  return {
    [Op.or]: [
      { [Op.not]: { clientRequestId: FIRST_GENERATION_REQUEST_ID } },
      { clientRequestId: null },
      literal(`EXISTS (
        SELECT 1 FROM d2c_session s
        JOIN d2c_workspace w ON w.workspaceId = s.workspaceId AND w.deletedAt IS NULL
        WHERE s.sessionId = D2cVersion.sessionId AND w.workspaceId = D2cVersion.workspaceId
          AND s.deletedAt IS NULL AND (
            LOWER(TRIM(w.createdUserId)) = :galleryViewer OR w.teamId = :publicTeam OR EXISTS (
              SELECT 1 FROM d2c_team t JOIN d2c_team_member m ON m.teamId = t.teamId
              WHERE t.teamId = w.teamId AND m.userId = :galleryViewer
            )
          )
      )`),
    ],
  };
}
