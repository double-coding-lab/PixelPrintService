import { assertVersionAvailable } from './retention';
import {
  Op,
  literal,
  fn,
  col,
  where as sqlWhere,
  type Sequelize,
  type Transaction,
  type WhereOptions,
} from 'sequelize';
import type { D2cVersion } from '@/models/D2cVersion';
import { ownedSession, SessionError } from '../session/access';
import { automaticVersionRequest, FIRST_GENERATION_REQUEST_ID } from '../version/firstGeneration';

export function automaticVersion(version: D2cVersion) {
  return automaticVersionRequest(version.clientRequestId);
}

/** Sequelize 丢弃直接包裹 Where 实例的 Op.not；先放入条件组再取反。 */
function outsideRequestPrefix(prefix: string): WhereOptions {
  return {
    [Op.not]: { [Op.and]: [sqlWhere(fn('LOCATE', prefix, col('clientRequestId')), 1)] },
  };
}

/** 自动快照使用当前来源权限；已删除、已迁移或不可读的来源统一隐藏。 */
export async function authorizeVersion(
  mysql: Sequelize,
  identity: string,
  version: D2cVersion,
  transaction?: Transaction,
  now = Date.now(),
) {
  assertVersionAvailable(version, now);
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
    [Op.and]: [visibleVersion()],
    [Op.or]: [
      {
        [Op.and]: [
          { clientRequestId: { [Op.ne]: FIRST_GENERATION_REQUEST_ID } },
          outsideRequestPrefix('auto:run:'),
        ],
      },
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

/** 隐藏消息前私有基线；筛选在分页和计数之前执行。 */
export function visibleVersion(): WhereOptions {
  return {
    [Op.or]: [
      {
        [Op.and]: [outsideRequestPrefix('auto:before:'), outsideRequestPrefix('auto:baseline:')],
      },
      { clientRequestId: null },
    ],
  };
}
