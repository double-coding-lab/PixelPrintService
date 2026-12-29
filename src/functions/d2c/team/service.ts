import { createJoinRequests } from './joinRequests';
import type { D2cWorkspace } from '@/models/D2cWorkspace';
import { PUBLIC_TEAM_ID, PUBLIC_TEAM_NAME } from '../../../shared/publicTeam';
import { randomUUID } from 'node:crypto';
import { Op, type Sequelize, type Transaction } from 'sequelize';
import type { D2cTeam } from '@/models/D2cTeam';
import { normalizeUserId, requireTeamMember, sameUser, teamModels, TeamError } from './access';

/** 校验团队名称，不将空白或控制字符存为可展示名称。 */
function teamName(value: string) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.trim().length > 200 ||
    /[\u0000-\u001f\u007f]/u.test(value)
  )
    throw new TeamError(422, 'INVALID_TEAM_NAME', '团队名称无效');
  return value.trim();
}

/** 团队服务维护普通团队与成员资格。 */
export function createTeamService(mysql: Sequelize) {
  const { teams, members } = teamModels(mysql);
  /** 公开团队不枚举用户目录或暴露成员身份，也没有可被抢占的创建者。 */
  const publicTeam = {
    teamId: PUBLIC_TEAM_ID,
    name: PUBLIC_TEAM_NAME,
    createdUserId: null,
    creatorName: null,
    isOwner: false,
    isPublic: true,
    memberCount: 0,
  };

  /** 写入成员关系前锁定普通团队并复查操作者的成员资格。 */
  function requireOrdinaryTeamMember(userId: string, id: string, transaction: Transaction) {
    if (id === PUBLIC_TEAM_ID)
      throw new TeamError(
        403,
        'PUBLIC_TEAM_MANAGED',
        '公共空间由系统管理，不支持改名、删除或手动增删成员',
      );
    return requireTeamMember(mysql, userId, id, transaction);
  }

  /** 团队管理操作仅向创建者开放。 */
  async function managed(userId: string, id: string, transaction: Transaction) {
    const row = await requireOrdinaryTeamMember(userId, id, transaction);
    if (!sameUser(row.createdUserId, userId))
      throw new TeamError(403, 'TEAM_OWNER_REQUIRED', '仅团队创建者可管理团队');
    return row;
  }

  /** 只返回团队公开摘要，成员数量在当前事务中统计。 */
  async function summary(row: D2cTeam, userId: string, transaction?: Transaction) {
    return {
      teamId: row.teamId,
      name: row.name,
      createdUserId: row.createdUserId,
      creatorName: row.creatorName,
      isOwner: sameUser(row.createdUserId, userId),
      memberCount: await members.count({ where: { teamId: row.teamId }, transaction }),
    };
  }

  /** 详情以创建者派生 owner 角色，成员表不接受客户端角色输入。 */
  async function detail(row: D2cTeam, userId: string, transaction?: Transaction) {
    const rows = await members.findAll({
      where: { teamId: row.teamId },
      order: [['userId', 'ASC']],
      transaction,
    });
    return {
      ...(await summary(row, userId, transaction)),
      members: rows.map((member) => ({
        userId: member.userId,
        role: sameUser(row.createdUserId, member.userId) ? ('owner' as const) : ('member' as const),
      })),
    };
  }

  return {
    ...createJoinRequests(mysql),
    /** 原子创建团队与创建者成员记录；业务 ID 和成员 userId 均由服务端确定。 */
    async create(owner: { userId: string; name?: string }, name: string) {
      const userId = normalizeUserId(owner.userId),
        cleanName = teamName(name);
      if (
        owner.name !== undefined &&
        (typeof owner.name !== 'string' ||
          owner.name.length > 100 ||
          /[\u0000-\u001f\u007f]/u.test(owner.name))
      )
        throw new TeamError(422, 'INVALID_CREATOR_NAME', '创建者姓名无效');
      return mysql.transaction(async (transaction) => {
        const teamId = randomUUID();
        const row = await teams.create(
          { teamId, name: cleanName, createdUserId: userId, creatorName: owner.name ?? null },
          { transaction },
        );
        await members.create({ teamId, userId }, { transaction });
        return summary(row, userId, transaction);
      });
    },
    /** 分页列出本人当前所属团队，响应路由映射顶层 rows/total。 */
    async list(userId: string, page = 1, pageSize = 100) {
      const user = normalizeUserId(userId);
      if (
        !Number.isSafeInteger(page) ||
        page < 1 ||
        !Number.isSafeInteger(pageSize) ||
        pageSize < 1 ||
        pageSize > 100 ||
        !Number.isSafeInteger((page - 1) * pageSize)
      )
        throw new TeamError(422, 'INVALID_PAGE', '分页参数无效');
      const memberships = await members.findAll({
        where: { userId: user },
        attributes: ['teamId'],
      });
      const { rows, count } = await teams.findAndCountAll({
        where: { teamId: { [Op.in]: memberships.map((row) => row.teamId) } },
        order: [
          ['createdAt', 'DESC'],
          ['teamId', 'DESC'],
        ],
        limit: page === 1 ? pageSize - 1 : pageSize,
        offset: Math.max(0, (page - 1) * pageSize - 1),
      });
      return {
        rows: [
          ...(page === 1 ? [publicTeam] : []),
          ...(await Promise.all(rows.map((row) => summary(row, user)))),
        ],
        total: count + 1,
      };
    },
    /** 详情只对当前成员开放，包含 userId 和派生角色。 */
    async get(userId: string, id: string) {
      normalizeUserId(userId);
      if (id === PUBLIC_TEAM_ID) return { ...publicTeam, members: [] };
      return detail(await requireTeamMember(mysql, userId, id), userId);
    },
    /** 原创建者在团队锁内改名，保留成员与工作区归属。 */
    async rename(actor: string, id: string, name: string) {
      const cleanName = teamName(name);
      return mysql.transaction(async (transaction) => {
        const row = await managed(actor, id, transaction);
        await row.update({ name: cleanName }, { transaction });
        return detail(row, actor, transaction);
      });
    },
    /** 只删除没有关联工作区的普通团队；工作区创建/转入同样取得团队锁。 */
    async remove(actor: string, id: string) {
      return mysql.transaction(async (transaction) => {
        const row = await managed(actor, id, transaction);
        const workspaces = mysql.models.D2cWorkspace as typeof D2cWorkspace | undefined;
        if (!workspaces)
          throw new TeamError(503, 'TEAM_WORKSPACES_UNAVAILABLE', '暂时无法检查团队工作区');
        // 已软删除工作区仍保留归属，避免删除团队后留下无法恢复的历史关联。
        if (await workspaces.count({ where: { teamId: id }, paranoid: false, transaction }))
          throw new TeamError(
            409,
            'TEAM_HAS_WORKSPACES',
            '团队仍有关联工作区，请先将工作区移出团队',
          );
        await members.destroy({ where: { teamId: id }, transaction });
        await mysql.models.D2cTeamJoinRequest.destroy({ where: { teamId: id }, transaction });
        await row.destroy({ transaction });
        return { teamId: id };
      });
    },
    /** 当前成员可在团队锁内幂等添加普通成员。 */
    async addMember(userId: string, id: string, target: string) {
      const user = normalizeUserId(target);
      return mysql.transaction(async (transaction) => {
        const row = await requireOrdinaryTeamMember(userId, id, transaction);
        if (
          !(await members.findOne({
            where: { teamId: id, userId: user },
            transaction,
            lock: transaction.LOCK.UPDATE,
          }))
        )
          await members.create({ teamId: id, userId: user }, { transaction });
        await mysql.models.D2cTeamJoinRequest.destroy({
          where: { teamId: id, applicantId: user },
          transaction,
        });
        return detail(row, userId, transaction);
      });
    },
    /** 仅创建者可移除成员；禁止移除创建者，包括大小写不同的同一 userId。 */
    async removeMember(userId: string, id: string, target: string) {
      const user = normalizeUserId(target);
      return mysql.transaction(async (transaction) => {
        const row = await managed(userId, id, transaction);
        if (sameUser(row.createdUserId, user))
          throw new TeamError(409, 'TEAM_OWNER_CANNOT_BE_REMOVED', '不能移除团队创建者');
        await members.destroy({ where: { teamId: id, userId: user }, transaction });
        await mysql.models.D2cTeamJoinRequest.destroy({
          where: { teamId: id, applicantId: user },
          transaction,
        });
        return detail(row, userId, transaction);
      });
    },
  };
}

export type TeamService = ReturnType<typeof createTeamService>;
