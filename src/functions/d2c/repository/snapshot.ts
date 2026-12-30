import type { FastifyInstance } from 'fastify';
import { literal, Op, type Transaction } from 'sequelize';
import { z } from 'zod';
import type { D2cSession } from '@/models/D2cSession';
import { createRedisEditStore } from '../edit/store';
import { ownedSession, SessionError } from '../session/access';
import { connection, type Binding } from './git';

const sha = z.string().regex(/^[a-f0-9]{40}$/);
export const snapshotRequest = connection.pick({ username: true, token: true }).extend({
  workspaceId: z.string().min(1).max(64),
  source: connection.pick({ url: true, branch: true, root: true, newBranch: true }).extend({ sha }),
  fileRevision: z.number().int().positive(),
  target: connection.pick({ branch: true }).extend({ sha: sha.optional() }).optional(),
});
type Request = z.infer<typeof snapshotRequest>;

export const conflict = (message: string) => new SessionError(409, 'REPOSITORY_CONFLICT', message);

/** Git names and paths are case-sensitive, including on case-insensitive database collations. */
function matches(a: D2cSession['repository'], b: Binding & { newBranch?: string }) {
  return (
    !!a &&
    a.url === b.url &&
    a.branch === b.branch &&
    a.root === b.root &&
    a.sha === b.sha &&
    (a.newBranch || '') === (b.newBranch || '')
  );
}

/** Recheck after network I/O and under the workspace lock immediately before inserting files. */
export async function snapshotSource(
  app: FastifyInstance,
  userId: string,
  id: string,
  input: Request,
  transaction?: Transaction,
) {
  const { session } = await ownedSession(app.mysql, userId, id, transaction);
  if (
    !session.repository ||
    session.workspaceId !== input.workspaceId ||
    !matches(session.repository, input.source) ||
    session.fileRevision !== input.fileRevision
  )
    throw conflict('会话或文件已变化，请刷新页面后重试');
  if (session.activeRunId) throw conflict('请等待当前生成结束');
  if (app.hasDecorator('redis')) {
    const edit = await createRedisEditStore(app.redis).load(id);
    if (edit && Date.parse(edit.expiresAt) > Date.now())
      throw conflict('当前会话有在线编辑副本，请先应用或关闭编辑');
  }
  return session.repository;
}

/** 新导入按同一仓库会话组复用，旧快照继续按创建人隔离。只打开已有会话，不覆盖编辑。 */
export async function existingSnapshot(
  app: FastifyInstance,
  userId: string,
  id: string,
  input: Request,
  binding: Binding & { newBranch?: string },
  transaction: Transaction,
  insertingId?: string,
) {
  const current = await snapshotSource(app, userId, id, input, transaction);
  if (matches(current, binding)) return id;
  const group = current.collaborationId;
  const prior = await (app.mysql.models.D2cSession as typeof D2cSession).findOne({
    attributes: ['sessionId', 'repository', 'createdUserId', 'workspaceId'],
    where: {
      workspaceId: input.workspaceId,
      ...(group
        ? { 'repository.collaborationId': group }
        : {
            createdUserId: userId,
            [Op.and]: [literal("JSON_EXTRACT(repository, '$.collaborationId') IS NULL")],
          }),
      target: 'h5',
      'repository.url': binding.url,
      'repository.root': binding.root,
      'repository.branch': binding.branch,
      'repository.sha': binding.sha,
      ...(binding.newBranch ? { 'repository.newBranch': binding.newBranch } : {}),
      ...(insertingId ? { sessionId: { [Op.ne]: insertingId } } : {}),
    },
    order: [
      ['createdAt', 'DESC'],
      ['sessionId', 'DESC'],
    ],
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  return prior?.workspaceId === input.workspaceId &&
    prior.repository?.collaborationId === group &&
    (group || prior.createdUserId === userId) &&
    matches(prior.repository, binding)
    ? prior.sessionId
    : null;
}
