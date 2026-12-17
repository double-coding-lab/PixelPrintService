import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import responseData from '@/common/response';
import type { D2cFile } from '@/models/D2cFile';
import { createImageFileClient } from '@/hooks/tools/imageVariants';
import type { createD2cConfigReader } from '@/config/d2c';
import { contentModel, prepareTextContent, resolveTextContent } from '../content/runtime';
import { ownedWorkspace, ownedSession, SessionError } from '../session/access';
import type { SessionService } from '../session/service';
import { imageContentType } from '../utils/imageObjectName';
import { connection, repository, repositorySources } from './git';
const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const params = z.object({ id: z.string().min(1).max(64) });
const reject = (msg: string) => new SessionError(422, 'REPOSITORY_INVALID', msg);

/** Registered inside the session plugin to share its authentication and private request handling. */
export function registerRepository(
  app: FastifyInstance,
  service: SessionService,
  read: ReturnType<typeof createD2cConfigReader>,
) {
  const mysql = app.mysql;
  const model = () => contentModel(mysql, mysql.models.D2cFile as typeof D2cFile);
  app.post('/workspaces/:id/repository-sources', async (request) => {
    const { id } = params.parse(request.params);
    await ownedWorkspace(mysql, (await request.getUser()).userId, id);
    const input = connection
      .pick({ url: true, branch: true, username: true, token: true })
      .strict()
      .parse(request.body);
    return responseData.success({
      data: await repositorySources({ ...input, root: '', newBranch: '' }),
    });
  });
  app.post('/workspaces/:id/repository-sessions', async (request) => {
    const { id } = params.parse(request.params);
    const user = await request.getUser();
    await ownedWorkspace(mysql, user.userId, id);
    const { name, remote } = z
      .object({ name: z.string().trim().max(200), remote: connection })
      .strict()
      .parse(request.body);

    const result = await repository(remote);
    if (!result.files) throw reject('没有源码');
    const { files, binding } = result;
    const limits = read().d2c.limits;
    if (files.size > limits.filesPerSession) throw reject('文件过多，请选择子目录');
    const sessionId = randomUUID();
    const binary = createImageFileClient(app, read, 'pro');
    const rows: import('sequelize').CreationAttributes<D2cFile>[] = [];
    for (const [path, bytes] of files) {
      const source = /\.(?:[jt]sx?|s?css|sass|json)$/i.test(path);
      if (path.length > 1024 || bytes.length > (source ? limits.textFileBytes : limits.uploadBytes))
        throw reject('文件超出限额 ' + path);
      const text = bytes.toString('utf8');
      if (source && (text.includes('\0') || !bytes.equals(Buffer.from(text))))
        throw reject('请使用 UTF-8 源码 ' + path);
      const mimeType = source ? 'text/plain' : imageContentType(path) || 'application/octet-stream';
      const storage = source
        ? await prepareTextContent(mysql, 'session:' + sessionId, text)
        : { content: null };
      const objectLocator = source
        ? null
        : await binary.uploadFile({
            content: bytes,
            fileName: 'd2c/' + sessionId + '/' + digest(path) + '-' + path.split('/').pop(),
            contentType: mimeType,
          });
      rows.push({
        sessionId,
        fileId: randomUUID(),
        path,
        pathHash: digest(path),
        kind: source ? ('source' as const) : ('asset' as const),
        ...storage,
        objectLocator,
        mimeType,
        size: bytes.length,
        sha256: digest(bytes),
        revision: 1,
      });
    }
    const data = await service.create(
      user.userId,
      id,
      { name: name || binding.url.split('/').pop()!.slice(0, -4), target: 'h5' },
      user.name || undefined,
      undefined,
      {
        sessionId,
        binding: { ...binding, ...(remote.newBranch ? { newBranch: remote.newBranch } : {}) },
        insert: async (transaction) => {
          for (const row of rows) await model().create(row, { transaction });
        },
      },
    );
    return responseData.success({ data });
  });
  app.post('/sessions/:id/repository-delivery', async (request) => {
    const { id } = params.parse(request.params);
    const { userId } = await request.getUser();
    const { remote, message, plan } = z
      .object({
        remote: connection,
        message: z.string().trim().min(1).max(300),
        plan: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
      })
      .strict()
      .parse(request.body);
    const { session } = await ownedSession(mysql, userId, id);
    if (session.activeRunId) throw reject('请等待当前生成结束');
    const prior = session.repository;
    if (
      prior &&
      (prior.url !== remote.url || prior.root !== remote.root || prior.branch !== remote.branch)
    )
      throw reject('请从当前仓库分支创建变更');
    const files = new Map<string, Buffer>();
    const binary = createImageFileClient(app, read, 'pro');
    let total = 0;
    for (const row of await model().findAll({
      where: { sessionId: id, kind: ['source', 'asset'] },
    })) {
      const path = row.path!;
      if (path.startsWith('design-reference/') || path.startsWith('.')) continue;
      total += row.size!;
      if (total > 32 * 1024 * 1024) throw reject('交付文件超过 32 MiB');
      const bytes = row.objectLocator
        ? await binary.downloadFile(row.objectLocator, { maxBytes: read().d2c.limits.uploadBytes })
        : Buffer.from((await resolveTextContent(mysql, row, 'session:' + id)) ?? '');
      if (digest(bytes) !== row.sha256) throw reject('文件校验失败 ' + path);
      files.set(path, bytes);
    }
    if (!files.size) throw reject('没有可推送的源码或资源');
    const data = await repository(remote, {
      files,
      plan,
      message,
      expected: prior?.sha,
      beforePush: async () => {
        const { session: now } = await ownedSession(mysql, userId, id);
        if (now.activeRunId || now.fileRevision !== session.fileRevision)
          throw reject('文件版本已变化，请重新审阅');
      },
    });
    if (data.commit && prior) await session.update({ repository: data.binding });
    return responseData.success({ data });
  });
}
