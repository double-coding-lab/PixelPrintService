import { randomUUID } from 'node:crypto';
import { Op, type Sequelize } from 'sequelize';
import type { D2cTeamJoinRequest } from '@/models/D2cTeamJoinRequest';
import type { D2cSession } from '@/models/D2cSession';
import type { D2cWorkspace } from '@/models/D2cWorkspace';
import { PUBLIC_TEAM_ID } from '../../../shared/publicTeam';
import { normalizeUserId, teamModels, TeamError } from './access';

/** 服务端从会话实际归属决定团队和收件人；客户端不能指定受益人或审批人。 */
export function createJoinRequests(mysql: Sequelize) {
  const { teams, members } = teamModels(mysql);
  const requests = mysql.models.D2cTeamJoinRequest as typeof D2cTeamJoinRequest;
  return {
    async requestJoin(actor: string, workspaceId: string, sessionId: string) {
      const applicantId = normalizeUserId(actor);
      return mysql.transaction(async (transaction) => {
        const lock = { transaction, lock: transaction.LOCK.UPDATE };
        const workspace = await (mysql.models.D2cWorkspace as typeof D2cWorkspace).findOne({
          where: { workspaceId },
          attributes: ['workspaceId', 'teamId', 'createdUserId'],
          ...lock,
        });
        if (
          workspace?.workspaceId !== workspaceId ||
          !workspace.teamId ||
          workspace.teamId === PUBLIC_TEAM_ID ||
          workspace.createdUserId?.toLowerCase() === applicantId
        )
          return;
        const teamId = workspace.teamId;
        const team = await teams.findOne({ where: { teamId }, ...lock });
        if (!team?.createdUserId || team.teamId !== teamId) return;
        const session = await (mysql.models.D2cSession as typeof D2cSession).findOne({
          where: { sessionId, workspaceId },
          attributes: ['sessionId', 'workspaceId'],
          ...lock,
        });
        if (session?.sessionId !== sessionId || session.workspaceId !== workspaceId) return;
        if (await members.findOne({ where: { teamId, userId: applicantId }, ...lock })) return;
        if (await requests.findOne({ where: { teamId, applicantId }, ...lock })) return;
        const ownerId = normalizeUserId(team.createdUserId);
        const requestId = randomUUID();
        await requests.create({ requestId, teamId, applicantId, ownerId }, { transaction });
        return { ownerId, requestId };
      });
    },
    async joinInbox(actor: string) {
      const ownerId = normalizeUserId(actor);
      const rows = await requests.findAll({
        where: { ownerId },
        order: [
          ['createdAt', 'ASC'],
          ['requestId', 'ASC'],
        ],
        limit: 100,
      });
      const teamIds = [...new Set(rows.map((row) => row.teamId))];
      if (!teamIds.length) return [];
      const owned = await teams.findAll({
        where: { teamId: { [Op.in]: teamIds } },
        attributes: ['teamId', 'name', 'createdUserId'],
      });
      const names = new Map(
        owned
          .filter((team) => team.createdUserId?.trim().toLowerCase() === ownerId)
          .map((team) => [team.teamId, team.name]),
      );
      return rows
        .filter((row) => names.has(row.teamId))
        .map((row) => ({
          requestId: row.requestId,
          teamName: names.get(row.teamId),
          applicantId: row.applicantId,
        }));
    },
    async decideJoin(actor: string, requestId: string, approve: boolean) {
      const ownerId = normalizeUserId(actor);
      const unavailable = () => new TeamError(404, 'REQUEST_UNAVAILABLE', '申请已处理或不可用');
      return mysql.transaction(async (transaction) => {
        const where = { requestId, ownerId };
        const candidate = await requests.findOne({ where, transaction });
        if (!candidate) throw unavailable();
        const teamId = candidate.teamId;
        const lock = { transaction, lock: transaction.LOCK.UPDATE };
        const team = await teams.findOne({ where: { teamId }, ...lock });
        if (teamId === PUBLIC_TEAM_ID || team?.createdUserId?.trim().toLowerCase() !== ownerId)
          throw unavailable();
        const pending = await requests.findOne({ where, ...lock });
        if (!pending || pending.teamId !== teamId) throw unavailable();
        if (approve) {
          const membership = { teamId, userId: pending.applicantId };
          if (!(await members.findOne({ where: membership, ...lock })))
            await members.create(membership, { transaction });
        }
        await pending.destroy({ transaction });
      });
    },
  };
}
