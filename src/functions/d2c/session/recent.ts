import { Op, Transaction, type Sequelize } from 'sequelize';
import type { D2cSession } from '@/models/D2cSession';
import type { D2cWorkspace } from '@/models/D2cWorkspace';
import { visibleWorkspaceWhere } from '../team/access';
import { ownedSession, requireIdentifier } from './access';

type Command = (key: string, args: string[]) => Promise<unknown>;

/** 每个账号使用独立有序集合。写入、去重、截断在同一个 Redis 命令内完成。 */
export function recentHistory(mysql: Sequelize, command: Command, env: string, userId: string) {
  requireIdentifier(userId);
  const key = 'pixelprint:recent:v1:' + env + ':' + userId.trim().toLowerCase();
  return {
    async remember(id: string) {
      await mysql.transaction(async (tx) => {
        await ownedSession(mysql, userId, id, tx, 'read');
      });
      await command(key, [
        'EVAL',
        `local latest=redis.call('ZREVRANGE',KEYS[1],0,0,'WITHSCORES')
 local score=tonumber(ARGV[1])
 if latest[2] then score=math.max(score,tonumber(latest[2])+1) end
 redis.call('ZADD',KEYS[1],score,ARGV[2])
 redis.call('ZREMRANGEBYRANK',KEYS[1],0,-21)
 return 1`,
        '1',
        key,
        String(Date.now()),
        id,
      ]);
    },
    async remove(id?: string) {
      await command(key, id ? ['ZREM', key, id] : ['DEL', key]);
    },
    /** Redis 只提供顺序，当前归属、可见性及软删除状态一律以数据库为准。 */
    async list() {
      const result = await command(key, ['ZREVRANGE', key, '0', '19', 'WITHSCORES']);
      if (!Array.isArray(result)) throw new Error('最近打开记录读取失败');
      // RESP2 返回交替值，RESP3 返回成员与分数的二元组。
      const values = Array.isArray(result[0]) ? result.flat() : result;
      const times = new Map<string, number>();
      for (let i = 0; i < values.length; i += 2)
        times.set(String(values[i]), Number(values[i + 1]));
      if (!times.size) return [];
      return mysql.transaction(
        { isolationLevel: Transaction.ISOLATION_LEVELS.REPEATABLE_READ },
        async (transaction) => {
          const sessions = await (mysql.models.D2cSession as typeof D2cSession).findAll({
            where: { sessionId: { [Op.in]: [...times.keys()] }, deletedAt: null },
            attributes: ['sessionId', 'workspaceId', 'name', 'target'],
            transaction,
          });
          if (!sessions.length) return [];
          const spaces = await (mysql.models.D2cWorkspace as typeof D2cWorkspace).findAll({
            where: {
              [Op.and]: [
                await visibleWorkspaceWhere(mysql, userId, {}, transaction),
                { deletedAt: null, workspaceId: { [Op.in]: sessions.map((s) => s.workspaceId!) } },
              ],
            },
            attributes: ['workspaceId'],
            transaction,
          });
          const visible = new Set(spaces.map((w) => w.workspaceId));
          return sessions
            .filter((s) => visible.has(s.workspaceId) && times.has(s.sessionId!))
            .map(({ sessionId, workspaceId, name, target }) => ({
              sessionId,
              workspaceId,
              name,
              target,
              openedAt: times.get(sessionId!)!,
            }))
            .sort((a, b) => b.openedAt - a.openedAt);
        },
      );
    },
  };
}
