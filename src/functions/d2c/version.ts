import { acceptsWebp } from './images/display';
import { imageVariantsFor } from '@/hooks/tools/imageVariants';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import responseData from '@/common/response';
import type { VersionService } from './version/service';

const params = z.object({ id: z.string().min(1).max(64) });

/** 版本接口继承会话插件的登录、同源、日志隐私与统一错误处理。 */
export default async function versionRoutes(
  app: FastifyInstance,
  options: { service: () => Promise<VersionService> },
) {
  /** 运行中也可冻结当前已保存文件；可选基础修订用于严格核对，后台打包重试沿用原请求ID。 */
  app.post('/sessions/:id/versions', async (request, reply) => {
    const { id } = params.parse(request.params);
    const input = z
      .object({
        clientRequestId: z.string().min(1).max(64),
        name: z.string().trim().max(200).optional(),
        baseFileRevision: z.number().int().min(0).max(4294967294).optional(),
      })
      .strict()
      .parse(request.body);
    return reply.code(202).send(
      responseData.success({
        data: await (await options.service()).enqueue((await request.getUser()).userId, id, input),
      }),
    );
  });
  /** 查询当前会话版本及失败快照，供查看、下载和手动重试。 */
  app.get('/sessions/:id/versions', async (request) => {
    const { id } = params.parse(request.params);
    const { page, pageSize } = z
      .object({
        page: z.coerce.number().int().min(1).max(1000000).default(1),
        pageSize: z.coerce.number().int().min(1).max(50).default(10),
      })
      .parse(request.query);
    return responseData.success({
      data: await (
        await options.service()
      ).list((await request.getUser()).userId, id, page, pageSize),
    });
  });
  /** 返回已保存的固定ZIP附件，不从当前会话文件重新生成。 */
  app.post('/sessions/:id/versions/:versionId/use', async (request) => {
    const { id, versionId } = params
      .extend({ versionId: z.string().min(1).max(64) })
      .parse(request.params);
    return responseData.success({
      data: await (
        await options.service()
      ).gallery.use((await request.getUser()).userId, id, versionId),
    });
  });
  /** 下载前检查有效性，成功后才续期。 */
  app.get('/sessions/:id/versions/:versionId/archive', async (request, reply) => {
    const { id, versionId } = params
      .extend({ versionId: z.string().min(1).max(64) })
      .parse(request.params);
    const service = await options.service();
    const userId = (await request.getUser()).userId;
    await service.gallery.check(userId, versionId, id);
    const result = await service.archive(userId, id, versionId);
    await service.gallery.use(userId, id, versionId);
    return reply
      .type('application/zip')
      .header('Content-Disposition', `attachment; filename="${result.fileName}"`)
      .send(result.content);
  });
  /** 按当前访问权限列出已就绪作品。 */
  app.get('/versions', async (request) => {
    const query = z
      .object({
        scope: z.enum(['mine', 'all', 'team']).default('mine'),
        teamId: z.string().min(1).max(64).optional(),
        page: z.coerce.number().int().min(1).max(1000000).default(1),
        pageSize: z.coerce.number().int().min(1).max(50).default(12),
      })
      .refine((query) => query.scope !== 'team' || query.teamId !== undefined, {
        path: ['teamId'],
        message: '团队范围必须指定 teamId',
      })
      .parse(request.query);
    return responseData.success({
      data: await (
        await options.service()
      ).gallery.list(
        (await request.getUser()).userId,
        query.scope,
        query.page,
        query.pageSize,
        query.teamId,
        () => imageVariantsFor(app),
      ),
    });
  });
  /** 删除仅交给创建者授权的版本服务，沿用会话插件的登录及同源保护。 */
  app.delete('/versions/:versionId', async (request) => {
    const { versionId } = z.object({ versionId: z.string().min(1).max(64) }).parse(request.params);
    return responseData.success({
      data: await (
        await options.service()
      ).gallery.remove((await request.getUser()).userId, versionId),
    });
  });
  /** 共享版本详情不返回私有配置和对话。 */
  app.get('/versions/:versionId', async (request) => {
    const { versionId } = z.object({ versionId: z.string().min(1).max(64) }).parse(request.params);
    return responseData.success({
      data: await (
        await options.service()
      ).gallery.get((await request.getUser()).userId, versionId, () => imageVariantsFor(app)),
    });
  });
  /** 共享冻结源码，通过文件摘要键读取并校验完整正文。 */
  app.get('/versions/:versionId/files/:fileId', async (request) => {
    const { versionId, fileId } = z
      .object({ versionId: z.string().min(1).max(64), fileId: z.string().regex(/^[a-f0-9]{64}$/) })
      .parse(request.params);
    return responseData.success({
      data: await (
        await options.service()
      ).gallery.file((await request.getUser()).userId, versionId, fileId),
    });
  });
  /** 封面与二进制文件使用同一受权资源入口。 */
  app.get('/versions/:versionId/capture', async (request, reply) => {
    const { versionId } = z.object({ versionId: z.string().min(1).max(64) }).parse(request.params);
    const result = await (
      await options.service()
    ).gallery.capture(
      (await request.getUser()).userId,
      versionId,
      acceptsWebp(request.headers) ? () => imageVariantsFor(app) : undefined,
    );
    return reply
      .header('Cache-Control', 'private, no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "sandbox; default-src 'none'")
      .type(result.mimeType ?? 'image/png')
      .send(result.content);
  });
  /** 冻结二进制文件通过同一版本权限读取。 */
  app.get('/versions/:versionId/assets/:fileId', async (request, reply) => {
    const { versionId, fileId } = z
      .object({ versionId: z.string().min(1).max(64), fileId: z.string().regex(/^[a-f0-9]{64}$/) })
      .parse(request.params);
    const result = await (
      await options.service()
    ).gallery.asset(
      (await request.getUser()).userId,
      versionId,
      fileId,
      acceptsWebp(request.headers) ? () => imageVariantsFor(app) : undefined,
    );
    return reply
      .header('Cache-Control', 'private, no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "sandbox; default-src 'none'")
      .type(result.mimeType)
      .send(result.content);
  });
  app.get('/versions/:versionId/archive', async (request, reply) => {
    const { versionId } = z.object({ versionId: z.string().min(1).max(64) }).parse(request.params);
    const result = await (
      await options.service()
    ).gallery.archive((await request.getUser()).userId, versionId);
    return reply
      .type('application/zip')
      .header('Content-Disposition', `attachment; filename="${result.fileName}"`)
      .send(result.content);
  });
}
