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
import type { D2cWorkspace } from '@/models/D2cWorkspace';
import type { D2cSession } from '@/models/D2cSession';
import { requireIdentifier, SessionError } from '../session/access';
import { sameUser, requireTeamMember, TeamError } from '../team/access';
import {
  automaticVersionRequest,
  beforeMessageVersion,
  FIRST_GENERATION_REQUEST_ID,
} from '../version/firstGeneration';

export function automaticVersion(version: D2cVersion) {
  return automaticVersionRequest(version.clientRequestId);
}

/** Sequelize 丢弃直接包裹 Where 实例的 Op.not；先放入条件组再取反。 */
function outsideRequestPrefix(prefix: string): WhereOptions {
  return {
    [Op.not]: { [Op.and]: [sqlWhere(fn('LOCATE', prefix, col('clientRequestId')), 1)] },
  };
}

/** 仅用来源归属验证冻结产物；可见结果允许读取软删父记录，消息基线仍要求来源存活。 */
export async function authorizeVersionSource(
  mysql: Sequelize,
  identity: string,
  version: D2cVersion,
  transaction?: Transaction,
  lockSource = false,
) {
  requireIdentifier(identity);
  if (automaticVersion(version)) {
    const { sessionId, workspaceId } = version;
    const missing = () => new SessionError(404, 'VERSION_NOT_FOUND', '暂存版本不存在');
    if (!sessionId || !workspaceId) throw missing();
    const query = {
      transaction,
      paranoid: beforeMessageVersion(version.clientRequestId),
      ...(transaction && lockSource ? { lock: transaction.LOCK.UPDATE } : {}),
    };
    const workspace = await (mysql.models.D2cWorkspace as typeof D2cWorkspace).findOne({
      ...query,
      where: { workspaceId },
      attributes: ['workspaceId', 'createdUserId', 'teamId'],
    });
    if (!workspace || workspace.workspaceId !== workspaceId) throw missing();
    if (!sameUser(workspace.createdUserId, identity)) {
      if (!workspace.teamId) throw missing();
      try {
        await requireTeamMember(
          mysql,
          identity,
          workspace.teamId,
          transaction,
          lockSource ? 'write' : 'read',
        );
      } catch (error) {
        if (error instanceof TeamError && [404, 422].includes(error.statusCode)) throw missing();
        throw error;
      }
    }
    const source = await (mysql.models.D2cSession as typeof D2cSession).findOne({
      ...query,
      where: { sessionId, workspaceId },
      attributes: ['sessionId', 'workspaceId'],
    });
    if (source?.sessionId !== sessionId || source.workspaceId !== workspaceId) throw missing();
  }
}

/** 有权访问的冻结版本仍须就绪且在有效期内。 */
export async function authorizeVersion(
  mysql: Sequelize,
  identity: string,
  version: D2cVersion,
  transaction?: Transaction,
  now = Date.now(),
) {
  await authorizeVersionSource(mysql, identity, version, transaction);
  assertVersionAvailable(version, now);
}

/** 列表、计数和封面共用当前归属授权；软删除只关闭来源会话的访问。 */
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
        JOIN d2c_workspace w ON w.workspaceId = s.workspaceId
        WHERE s.sessionId = D2cVersion.sessionId AND w.workspaceId = D2cVersion.workspaceId
          AND (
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
