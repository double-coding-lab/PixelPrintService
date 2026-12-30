import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  assetPattern,
  causePattern,
  failureKinds,
  failureScopes,
  framePattern,
  pageRoutes,
} from '../../shared/pageFailure';
import { checkWriteRequest } from './utils/request';

const diagnosticId = z.string().regex(/^[a-z0-9-]{8,40}$/);
const reportSchema = z.strictObject({
  eventId: diagnosticId,
  pageId: diagnosticId,
  resourceStatus: z.number().int().min(0).max(599).optional(),
  kind: z.enum(failureKinds),
  scope: z.enum(failureScopes),
  cause: z.string().max(128).regex(causePattern),
  entry: z.string().regex(assetPattern).optional(),
  asset: z.string().regex(assetPattern).optional(),
  frames: z.array(z.string().regex(framePattern)).max(8),
  components: z.array(z.string().regex(/^[\w$.]{1,64}$/)).max(8),
  route: z.enum(pageRoutes),
  workspaceId: z.uuid().optional(),
  sessionId: z.uuid().optional(),
  elapsedMs: z.number().int().nonnegative(),
  online: z.boolean(),
  visible: z.boolean(),
});

/** 复用 D2C 登录与同源保护，限制单用户和单实例的异常风暴。 */
export default async function frontendErrorRoutes(app: FastifyInstance) {
  const counts = new Map<string, number>();
  let minute = 0;
  let total = 0;
  app.post(
    '/frontend-errors',
    { bodyLimit: 8192, config: { privatePayload: true } },
    async (request, reply) => {
      if (!checkWriteRequest(request)) return reply.code(403).send();
      const parsed = reportSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send();
      const userId = (await request.getUser())?.userId;
      if (!userId) return reply.code(401).send();
      const now = Math.floor(Date.now() / 60000);
      if (now !== minute) {
        counts.clear();
        total = 0;
        minute = now;
      }
      const count = counts.get(userId) ?? 0;
      if (count >= 20 || total >= 600) return reply.code(429).send();
      counts.set(userId, count + 1);
      total++;
      const { kind, scope, cause, eventId, frames, components, ...context } = parsed.data;
      app.logging.error(
        {
          title: 'PixelPrint.FrontendError',
          message: `PixelPrint 前端异常 [${scope}/${kind}] ${cause} (${eventId})`,
          addInfo: {
            ...context,
            userId,
            eventId,
            kind,
            scope,
            cause,
            frames: frames.join(' <- '),
            components: components.join(' <- '),
          },
        },
        request,
      );
      return reply.code(204).send();
    },
  );
}
