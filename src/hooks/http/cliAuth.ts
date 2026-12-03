import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import responseData from '@/common/response';
import { projectConfig } from '@/config/project';
import { escapeHtml, sameOrigin } from './authUtils';
import { readSessionIdentity, sessionToken, type SessionIdentity } from './identity';
import { createCliToken } from './cliIdentity';

const ttl = 300;
const id = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
// 固定 hash tag 使多键脚本也可在 Redis Cluster 的同一个槽原子执行。
const prefix = 'pixelprint:{cli-auth}:';
const requestKey = (value: string) => prefix + 'request:' + value;
const pollKey = (value: string) => prefix + 'poll:' + digest(value);
const nonceKey = (request: string, nonce: string) =>
  prefix + 'nonce:' + request + ':' + digest(nonce);

export const cliAuthScripts = {
  start: `-- cli-auth:start
redis.call('SET', KEYS[1], ARGV[1], 'EX', 300)
redis.call('SET', KEYS[2], ARGV[2], 'EX', 300)
return 1`,
  approve: `-- cli-auth:approve
local raw = redis.call('GET', KEYS[1])
if not raw or redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end
local record = cjson.decode(raw)
if record.status ~= 'pending' then return 0 end
record.status = 'ok'
record.identity = cjson.decode(ARGV[2])
redis.call('SET', KEYS[1], cjson.encode(record), 'KEEPTTL')
redis.call('DEL', KEYS[2])
return 1`,
  poll: `-- cli-auth:poll
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return '{"status":"invalid"}' end
local raw = redis.call('GET', KEYS[2])
if not raw then return '{"status":"invalid"}' end
local record = cjson.decode(raw)
if record.challenge ~= ARGV[2] then return '{"status":"invalid"}' end
if record.status == 'pending' then return '{"status":"pending"}' end
if record.status ~= 'ok' or not record.identity then return '{"status":"invalid"}' end
redis.call('DEL', KEYS[1], KEYS[2])
return cjson.encode({status='ok', identity=record.identity})`,
};

/** CLI 授权单独封装路由作用域，匿名接口也禁缓存、隐藏载荷并限制请求体。 */
export function registerCliAuth(app: FastifyInstance) {
  app.register(async (routes) => {
    routes.addHook('onRequest', async (_request, reply) => {
      reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');
    });
    routes.setErrorHandler((error, _request, reply) => {
      const status =
        error instanceof z.ZodError
          ? 422
          : error instanceof Error &&
              'statusCode' in error &&
              [400, 413].includes(Number(error.statusCode))
            ? Number(error.statusCode)
            : 503;
      return reply
        .code(status)
        .send(
          responseData.error({ message: status === 503 ? 'CLI 授权暂不可用' : '请求参数无效' }),
        );
    });
    const options = { config: { privatePayload: true }, bodyLimit: 2048 };
    routes.post('/api/cli/auth/start', options, async (request) => {
      const { codeChallenge } = z
        .object({ codeChallenge: z.string().regex(/^[a-f0-9]{64}$/) })
        .strict()
        .parse(request.body);
      const requestId = randomBytes(32).toString('base64url');
      const secret = randomBytes(32).toString('base64url');
      await routes.redis.eval(cliAuthScripts.start, {
        keys: [requestKey(requestId), pollKey(secret)],
        arguments: [JSON.stringify({ status: 'pending', challenge: codeChallenge }), requestId],
      });
      const url = new URL('/auth/cli', projectConfig.server.publicUrl);
      url.searchParams.set('request', requestId);
      return responseData.success({
        data: { authUrl: url.href, pollKey: secret, expiresIn: ttl, interval: 2 },
      });
    });
    routes.post('/api/cli/auth/poll', options, async (request) => {
      const input = z
        .object({ pollKey: id, codeVerifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/) })
        .strict()
        .parse(request.body);
      const invalid = () => responseData.success({ data: { status: 'invalid' as const } });
      const requestId = await routes.redis.get(pollKey(input.pollKey));
      if (!id.safeParse(requestId).success) return invalid();
      const raw = await routes.redis.eval(cliAuthScripts.poll, {
        keys: [pollKey(input.pollKey), requestKey(requestId!)],
        arguments: [requestId!, digest(input.codeVerifier)],
      });
      const result = JSON.parse(String(raw)) as {
        status: 'pending' | 'invalid' | 'ok';
        identity?: SessionIdentity;
      };
      if (result.status !== 'ok' || !result.identity)
        return responseData.success({
          data: { status: result.status === 'pending' ? 'pending' : 'invalid' },
        });
      const token = createCliToken(result.identity);
      if (!token) return invalid();
      return responseData.success({
        data: {
          status: 'ok',
          token,
          expiresAt: result.identity.expiresAt,
          user: {
            userId: result.identity.id,
            name: result.identity.name,
            provider: result.identity.provider,
          },
        },
      });
    });
    routes.get('/auth/cli', options, async (request, reply) => {
      const input = z.object({ request: id }).strict().parse(request.query);
      const token = sessionToken(request);
      const profile = readSessionIdentity(token);
      if (!profile)
        return reply.redirect(
          '/login?' + new URLSearchParams({ returnTo: '/auth/cli?' + new URLSearchParams(input) }),
          303,
        );
      const raw = await routes.redis.get(requestKey(input.request));
      if (!raw || JSON.parse(raw).status !== 'pending')
        return reply.code(410).send('授权请求已失效或已处理，请返回 CLI 重新登录。');
      const nonce = randomBytes(32).toString('base64url');
      await routes.redis.set(nonceKey(input.request, nonce), digest(token!), { EX: ttl });
      return reply
        .header(
          'Content-Security-Policy',
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        )
        .header('X-Frame-Options', 'DENY')
        .type('text/html; charset=utf-8')
        .send(
          `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>授权 CLI · PixelPrint</title><style>body{font:16px/1.7 system-ui;background:#f5f7fb;color:#263247;padding:32px}main{max-width:520px;margin:8vh auto;padding:32px;border-radius:16px;background:white}button{font:inherit;padding:10px 24px;cursor:pointer}</style></head><body><main><h1>授权 PixelPrint CLI / Figma 插件</h1><p>当前账号：<strong>${escapeHtml(profile.name)}（${escapeHtml(profile.id)}）</strong> · ${escapeHtml(profile.provider)}</p><p>确认后，此客户端可访问此账号有权使用的工作区，并使用本人已保存的模型与 Figma 凭据。有效期不超过当前浏览器登录；访客不会因此续期。</p><p>仅在你刚刚从 CLI 或 Figma 插件发起登录时确认；没有发起登录请关闭此页。</p><form method="post" action="/auth/cli"><input type="hidden" name="request" value="${input.request}"><input type="hidden" name="nonce" value="${nonce}"><button type="submit">确认授权当前账号</button></form></main></body></html>`,
        );
    });
    routes.post('/auth/cli', options, async (request, reply) => {
      if (
        !sameOrigin(request) ||
        request.headers.origin !== new URL(projectConfig.server.publicUrl).origin
      )
        return reply.code(403).send('请从本站授权页面确认。');
      const input = z.object({ request: id, nonce: id }).strict().parse(request.body);
      const token = sessionToken(request);
      const profile = readSessionIdentity(token);
      if (!profile) return reply.code(401).send('浏览器登录已失效，请重新登录。');
      const approved = await routes.redis.eval(cliAuthScripts.approve, {
        keys: [requestKey(input.request), nonceKey(input.request, input.nonce)],
        arguments: [digest(token!), JSON.stringify(profile)],
      });
      return Number(approved) === 1
        ? reply
            .type('text/html; charset=utf-8')
            .send(
              '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>CLI 已授权</title><p>已确认授权，请返回终端或 Figma 插件。此页面可以关闭。</p></html>',
            )
        : reply.code(403).send('授权请求已失效、已处理或与当前浏览器不一致。');
    });
  });
}
