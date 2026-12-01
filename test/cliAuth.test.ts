import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { projectConfig } from '../src/config/project';
import {
  registerIdentity,
  createSession,
  createExternalSession,
  readSessionIdentity,
  sessionCookieName,
} from '../src/hooks/http/identity';
import { registerLoginRoute } from '../src/hooks/http/auth';
import { registerCliAuth, cliAuthScripts } from '../src/hooks/http/cliAuth';
import { createCliToken, readCliIdentity } from '../src/hooks/http/cliIdentity';
import { checkWriteRequest } from '../src/functions/d2c/utils/request';
import { registerAccessLog } from '../src/hooks/http/accessLog';
import credentialRoutes from '../src/functions/d2c/credential';
import { messageFixture } from './helpers/messages';

const origin = 'https://cli.example.test';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const password = 'cli-test-local-password';
const salt = '12'.repeat(16);
const apiToken = 'cli-test-existing-local-api-token-'.repeat(2);

/** 离线 Redis 替身只实现本桥需要的原子命令契约；不冒充真实 Redis/Lua 集成测试。 */
class MemoryRedis {
  entries = new Map<string, { value: string; expiresAt: number }>();
  now = Date.now();
  fail = false;
  private read(key: string) {
    if (this.fail) throw new Error('PRIVATE_REDIS_CONNECTION_DETAIL');
    const row = this.entries.get(key);
    if (!row || row.expiresAt <= this.now) {
      this.entries.delete(key);
      return null;
    }
    return row;
  }
  async get(key: string) {
    return this.read(key)?.value ?? null;
  }
  async set(key: string, value: string, options: { EX: number }) {
    if (this.fail) throw new Error('PRIVATE_REDIS_CONNECTION_DETAIL');
    this.entries.set(key, { value, expiresAt: this.now + options.EX * 1000 });
    return 'OK';
  }
  async eval(script: string, { keys, arguments: args }: { keys: string[]; arguments: string[] }) {
    if (this.fail) throw new Error('PRIVATE_REDIS_CONNECTION_DETAIL');
    // 不在单个 eval 内 await，模拟跨实例竞争时命令不可分割的契约。
    if (script === cliAuthScripts.start) {
      keys.forEach((key, index) =>
        this.entries.set(key, { value: args[index], expiresAt: this.now + 300000 }),
      );
      return 1;
    }
    if (script === cliAuthScripts.approve) {
      const row = this.read(keys[0]);
      if (!row || this.read(keys[1])?.value !== args[0]) return 0;
      const record = JSON.parse(row.value);
      if (record.status !== 'pending') return 0;
      record.status = 'ok';
      record.identity = JSON.parse(args[1]);
      row.value = JSON.stringify(record);
      this.entries.delete(keys[1]);
      return 1;
    }
    assert.equal(script, cliAuthScripts.poll);
    const row = this.read(keys[1]);
    if (this.read(keys[0])?.value !== args[0] || !row) return JSON.stringify({ status: 'invalid' });
    const record = JSON.parse(row.value);
    if (record.challenge !== args[1]) return JSON.stringify({ status: 'invalid' });
    if (record.status === 'pending') return JSON.stringify({ status: 'pending' });
    if (record.status !== 'ok' || !record.identity) return JSON.stringify({ status: 'invalid' });
    keys.forEach((key) => this.entries.delete(key));
    return JSON.stringify({ status: 'ok', identity: record.identity });
  }
}

/** 使用真实身份、登录、授权路由与独立 Redis 实例替身；本地和外部账号均由服务端签发。 */
async function fixture(
  t: TestContext,
  redis = new MemoryRedis(),
  configure?: (app: FastifyInstance) => void,
) {
  projectConfig.server.publicUrl = origin;
  projectConfig.auth = {
    sessionSecret: 'cli-auth-offline-session-secret-'.repeat(3),
    sessionTtlSeconds: 3600,
    users: [
      {
        id: 'employee-a',
        name: '<本地账号>',
        apiToken,
        passwordHash: `scrypt$${salt}$${scryptSync(password, salt, 64).toString('hex')}`,
      },
      { id: 'other', name: '另一个账号', passwordHash: 'scrypt$fixture' },
    ],
    github: { enabled: true, clientId: 'cli-offline', clientSecret: 'PRIVATE_GITHUB_SECRET' },
    guest: { enabled: true, ttlSeconds: 600 },
  };
  const app = Fastify();
  const logs: unknown[] = [];
  app.decorate('redis', redis as any);
  app.decorate(
    'logging',
    Object.assign(() => {}, {
      info: (data: unknown) => logs.push(data),
      warn: (data: unknown) => logs.push(data),
      error: (data: unknown) => logs.push(data),
    }),
  );
  registerIdentity(app);
  registerAccessLog(app);
  registerLoginRoute(app);
  registerCliAuth(app);
  configure?.(app);
  app.get('/cli-test/identity', async (request, reply) => {
    const user = await request.getUser();
    return user.userId ? user : reply.code(401).send({ error: 'Login required' });
  });
  app.post('/cli-test/write', async (request, reply) => {
    if (!(await request.getUser()).userId) return reply.code(401).send();
    return checkWriteRequest(request) ? { ok: true } : reply.code(403).send();
  });
  t.after(() => app.close());
  await app.ready();
  return { app, redis, logs };
}

async function begin(app: Awaited<ReturnType<typeof fixture>>['app']) {
  const codeVerifier = randomBytes(32).toString('base64url');
  const response = await app.inject({
    method: 'POST',
    url: '/api/cli/auth/start',
    payload: { codeChallenge: hash(codeVerifier) },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.headers['cache-control'], 'no-store');
  const data = response.json().data as {
    authUrl: string;
    pollKey: string;
    expiresIn: number;
    interval: number;
  };
  const url = new URL(data.authUrl);
  assert.equal(url.origin, origin);
  assert.equal(url.pathname, '/auth/cli');
  assert.equal(data.expiresIn, 300);
  assert.equal(data.interval, 2);
  assert.ok(!data.authUrl.includes(data.pollKey));
  return {
    ...data,
    requestId: url.searchParams.get('request')!,
    path: url.pathname + url.search,
    codeVerifier,
  };
}
type Start = Awaited<ReturnType<typeof begin>>;
async function poll(
  app: Awaited<ReturnType<typeof fixture>>['app'],
  start: Start,
  verifier = start.codeVerifier,
) {
  return app.inject({
    method: 'POST',
    url: '/api/cli/auth/poll',
    payload: { pollKey: start.pollKey, codeVerifier: verifier },
  });
}
async function confirmation(
  app: Awaited<ReturnType<typeof fixture>>['app'],
  start: Start,
  token: string,
) {
  const page = await app.inject({
    url: start.path,
    headers: { cookie: `${sessionCookieName}=${token}` },
  });
  assert.equal(page.statusCode, 200, page.body);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.match(String(page.headers['content-security-policy']), /frame-ancestors 'none'/);
  assert.match(page.body, /确认授权当前账号/);
  assert.ok(!page.body.includes(start.pollKey));
  const nonce = /name="nonce" value="([A-Za-z0-9_-]+)"/.exec(page.body)?.[1];
  assert.ok(nonce);
  return { page, nonce };
}
async function approve(
  app: Awaited<ReturnType<typeof fixture>>['app'],
  start: Start,
  token: string,
  nonce?: string,
) {
  const proof = nonce ?? (await confirmation(app, start, token)).nonce;
  return app.inject({
    method: 'POST',
    url: '/auth/cli',
    headers: {
      origin,
      cookie: `${sessionCookieName}=${token}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    payload: new URLSearchParams({ request: start.requestId, nonce: proof }).toString(),
  });
}

test('匿名 start/poll、GET 不授权、显式 POST 后单次领取；全路由私有且不泄漏秘密', async (t) => {
  const f = await fixture(t);
  const start = await begin(f.app);
  assert.equal((await poll(f.app, start)).json().data.status, 'pending');
  const cookie = createSession('employee-a');
  const { page, nonce } = await confirmation(f.app, start, cookie);
  assert.match(page.body, /&lt;本地账号&gt;/);
  assert.equal((await poll(f.app, start)).json().data.status, 'pending');
  assert.equal((await approve(f.app, start, cookie, nonce)).statusCode, 200);
  const result = (await poll(f.app, start)).json().data;
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.user, { userId: 'employee-a', name: '<本地账号>', provider: 'local' });
  assert.equal(result.expiresAt, readSessionIdentity(cookie)!.expiresAt);
  assert.notEqual(result.token, cookie);
  assert.equal(readCliIdentity(result.token)?.id, 'employee-a');
  assert.equal((await poll(f.app, start)).json().data.status, 'invalid');
  assert.equal((await approve(f.app, start, cookie, nonce)).statusCode, 403);
  for (const secret of [
    cookie,
    result.token,
    start.pollKey,
    start.codeVerifier,
    'PRIVATE_GITHUB_SECRET',
  ])
    assert.ok(!JSON.stringify(f.logs).includes(secret));
});

test('错误 verifier 在消费前拒绝；跨实例并发审批与轮询各只成功一次', async (t) => {
  const a = await fixture(t);
  const b = await fixture(t, a.redis);
  const start = await begin(a.app);
  const token = createSession('employee-a');
  const { nonce } = await confirmation(a.app, start, token);
  assert.equal((await poll(b.app, start, 'x'.repeat(43))).json().data.status, 'invalid');
  const approvals = await Promise.all([
    approve(a.app, start, token, nonce),
    approve(b.app, start, token, nonce),
  ]);
  assert.deepEqual(approvals.map((value) => value.statusCode).sort(), [200, 403]);
  assert.equal((await poll(b.app, start, 'x'.repeat(43))).json().data.status, 'invalid');
  const results = await Promise.all([poll(a.app, start), poll(b.app, start)]);
  assert.deepEqual(results.map((value) => value.json().data.status).sort(), ['invalid', 'ok']);
});

test('审批绑定原浏览器 Cookie 和 nonce，同源检查及无 Cookie/Bearer 审批不能绕过', async (t) => {
  const f = await fixture(t);
  const start = await begin(f.app);
  const token = createSession('employee-a');
  const { nonce } = await confirmation(f.app, start, token);
  for (const headers of [
    { origin: 'https://evil.example', cookie: `${sessionCookieName}=${token}` },
    { cookie: `${sessionCookieName}=${token}` },
    { origin, cookie: `${sessionCookieName}=${createSession('other')}` },
    { origin, cookie: `${sessionCookieName}=${createSession('employee-a', Date.now() - 1000)}` },
    { origin, authorization: `Bearer ${apiToken}` },
    { origin, cookie: `${sessionCookieName}=${token}`, 'sec-fetch-site': 'cross-site' },
  ]) {
    const response = await f.app.inject({
      method: 'POST',
      url: '/auth/cli',
      headers,
      payload: { request: start.requestId, nonce },
    });
    assert.ok([401, 403].includes(response.statusCode), response.body);
    assert.equal((await poll(f.app, start)).json().data.status, 'pending');
  }
  assert.equal(
    (await approve(f.app, start, token, randomBytes(32).toString('base64url'))).statusCode,
    403,
  );
  assert.equal((await approve(f.app, start, token, nonce)).statusCode, 200);
});

test('授权页面安全回跳只放行单一 request，普通 Cookie 不能作为 Bearer，API Token 保持兼容', async (t) => {
  const f = await fixture(t);
  const start = await begin(f.app);
  const redirection = await f.app.inject(start.path);
  assert.equal(redirection.statusCode, 303);
  const loginPath = String(redirection.headers.location);
  const page = await f.app.inject(loginPath);
  assert.match(page.body, /\/auth\/cli/);
  const login = await f.app.inject({
    method: 'POST',
    url: '/login',
    headers: { origin },
    payload: { id: 'employee-a', password, returnTo: start.path },
  });
  assert.equal(login.statusCode, 303);
  assert.equal(login.headers.location, start.path);
  const token = createSession('employee-a');
  assert.equal(
    (
      await f.app.inject({
        url: '/cli-test/identity',
        headers: { authorization: `Bearer ${token}` },
      })
    ).statusCode,
    401,
  );
  assert.equal(
    (
      await f.app.inject({
        url: '/cli-test/identity',
        headers: { authorization: `Bearer ${apiToken}` },
      })
    ).json().userId,
    'employee-a',
  );
  assert.equal(
    (await f.app.inject({ url: start.path, headers: { authorization: `Bearer ${apiToken}` } }))
      .statusCode,
    303,
  );
  const { loginReturnPath } = await import('../src/hooks/http/authUtils');
  for (const bad of [
    '/auth/cli',
    start.path + '&token=secret',
    '/auth/cli?request=' + start.pollKey + '&request=other',
    '//evil.test',
    '/auth/github/callback',
    '/api/cli/auth/poll',
  ])
    assert.equal(loginReturnPath(bad), '/workbench');
});

test('CLI 签名域、audience、issuer、提供方与到期均核对，访客不延长浏览器有效期', async (t) => {
  const f = await fixture(t);
  for (const provider of ['local', 'github', 'guest'] as const) {
    const browser =
      provider === 'local'
        ? createSession('employee-a')
        : createExternalSession(
            {
              id: provider === 'guest' ? 'guest-' + randomUUID() : 'github-123456',
              name: '外部账号',
              provider,
            },
            Date.now() - 590000 * Number(provider === 'guest'),
          );
    const start = await begin(f.app);
    assert.equal((await approve(f.app, start, browser)).statusCode, 200);
    const result = (await poll(f.app, start)).json().data;
    const profile = readCliIdentity(result.token)!;
    assert.equal(profile.provider, provider);
    assert.equal(result.expiresAt, readSessionIdentity(browser)!.expiresAt);
    assert.equal(readCliIdentity(result.token, result.expiresAt), null);
    assert.equal(readSessionIdentity(result.token), null);
    const who = await f.app.inject({
      url: '/cli-test/identity',
      headers: { authorization: `Bearer ${result.token}` },
    });
    assert.equal(who.json().userId, result.user.userId);
    assert.equal(who.json().provider, provider);
    assert.equal(
      (
        await f.app.inject({
          method: 'POST',
          url: '/cli-test/write',
          headers: { authorization: `Bearer ${result.token}` },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await f.app.inject({
          method: 'POST',
          url: '/cli-test/write',
          headers: { authorization: `Bearer ${result.token}`, 'x-requested-with': 'PixelPrint' },
        })
      ).statusCode,
      200,
    );
    const claims = JSON.parse(Buffer.from(result.token.split('.')[0], 'base64url').toString());
    for (const changes of [
      { aud: 'browser' },
      { iss: 'https://evil.test' },
      { exp: claims.iat + 999999 },
      { iat: claims.exp + 1 },
      { sub: 'missing', provider: 'local' },
    ]) {
      const payload = Buffer.from(JSON.stringify({ ...claims, ...changes })).toString('base64url');
      const signature = createHmac('sha256', projectConfig.auth.sessionSecret)
        .update('pixelprint-cli-v1\0')
        .update(payload)
        .digest('base64url');
      assert.equal(readCliIdentity(payload + '.' + signature), null);
    }
    if (provider !== 'local') {
      projectConfig.auth[provider]!.enabled = false;
      assert.equal(readCliIdentity(result.token), null);
      projectConfig.auth[provider]!.enabled = true;
    }
    assert.equal(createCliToken({ ...profile, expiresAt: Date.now() - 1 }), null);
  }
});

test('Redis TTL 不因浏览器确认或轮询延长，错误参数/故障不泄漏私有状态', async (t) => {
  const f = await fixture(t);
  const start = await begin(f.app);
  f.redis.now += 299000;
  assert.equal((await approve(f.app, start, createSession('employee-a'))).statusCode, 200);
  f.redis.now += 1000;
  assert.equal((await poll(f.app, start)).json().data.status, 'invalid');
  for (const payload of [
    {},
    { codeChallenge: 'x'.repeat(64) },
    { codeChallenge: hash('x'), userId: 'other' },
  ]) {
    const response = await f.app.inject({ method: 'POST', url: '/api/cli/auth/start', payload });
    assert.equal(response.statusCode, 422);
    assert.equal(response.headers['cache-control'], 'no-store');
  }
  const large = await f.app.inject({
    method: 'POST',
    url: '/api/cli/auth/poll',
    payload: { pollKey: 'x'.repeat(3000), codeVerifier: 'x'.repeat(43) },
  });
  assert.equal(large.statusCode, 413);
  f.redis.fail = true;
  const failure = await f.app.inject({
    method: 'POST',
    url: '/api/cli/auth/start',
    payload: { codeChallenge: hash('x') },
  });
  assert.equal(failure.statusCode, 503);
  assert.ok(!failure.body.includes('PRIVATE_REDIS'));
});

test('HTTP授权桥签发Bearer后，模型/Figma凭据仅归属授权访客且响应与日志不泄漏', async (t) => {
  const backing = await messageFixture();
  Object.assign(backing.runtime.d2c, {
    secrets: {
      activeKeyId: 'cli-test-key',
      keys: { 'cli-test-key': 'cli-test-encryption-material' },
    },
  });
  const credentials = backing.mysql.models.D2cCredential as any;
  credentials.unscoped = () => credentials;
  credentials.max = async (_field: string, { where }: any) =>
    Math.max(
      0,
      ...backing.tables.D2cCredential.filter(
        (row) => row.ownerUserId === where.ownerUserId && row.kind === where.kind,
      ).map((row) => row.revision),
    );
  credentials.create = async (values: any) => {
    const row = { ...values, updatedAt: new Date() };
    backing.tables.D2cCredential.push(row);
    return row;
  };
  const f = await fixture(t, undefined, (app) => {
    app.decorate('mysql', backing.mysql);
    app.decorate('runtimeConfig', { get: () => backing.runtime } as any);
    app.register(credentialRoutes, { prefix: '/api/d2c' });
  });
  const browser = createExternalSession({
    id: 'guest-' + randomUUID(),
    name: '授权访客',
    provider: 'guest',
  });
  const browserIdentity = readSessionIdentity(browser)!;
  const start = await begin(f.app);
  const { nonce } = await confirmation(f.app, start, browser);
  assert.equal((await poll(f.app, start)).json().data.status, 'pending');
  assert.equal((await approve(f.app, start, browser, nonce)).statusCode, 200);
  const authorization = await poll(f.app, start);
  assert.equal(authorization.statusCode, 200);
  assert.equal(authorization.headers['cache-control'], 'no-store');
  const profile = authorization.json().data;
  assert.equal(profile.status, 'ok');
  assert.deepEqual(profile.user, {
    userId: browserIdentity.id,
    name: browserIdentity.name,
    provider: 'guest',
  });
  assert.equal(profile.expiresAt, browserIdentity.expiresAt);
  assert.equal(readCliIdentity(profile.token)!.id, browserIdentity.id);
  assert.equal(readCliIdentity(profile.token)!.provider, 'guest');
  const headers = {
    authorization: `Bearer ${profile.token}`,
    'x-requested-with': 'PixelPrint',
  };
  const identity = await f.app.inject({ url: '/cli-test/identity', headers });
  assert.equal(identity.statusCode, 200);
  assert.equal(identity.json().userId, browserIdentity.id);
  assert.equal(identity.json().provider, 'guest');
  const secrets = {
    model: 'sk-cli-user-model-DO-NOT-PRINT',
    figma: 'figd_cli_user_figma_DO_NOT_PRINT',
  };
  for (const kind of ['model', 'figma'] as const) {
    const url = `/api/d2c/credentials/${kind}`;
    const payload = {
      token: secrets[kind],
      ...(kind === 'model'
        ? { baseUrl: 'https://personal-model.example/v1', modelName: 'personal-model' }
        : {}),
    };
    // Bearer身份仍受原同源写标记与严格请求字段限制，不能自报凭据归属。
    assert.equal(
      (
        await f.app.inject({
          method: 'POST',
          url,
          headers: { authorization: headers.authorization },
          payload,
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await f.app.inject({
          method: 'POST',
          url,
          headers,
          payload: { ...payload, ownerUserId: 'employee-a' },
        })
      ).statusCode,
      422,
    );
    const saved = await f.app.inject({ method: 'POST', url, headers, payload });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.headers['cache-control'], 'no-store');
    assert.equal(saved.json().data.configured, true);
    const row = backing.tables.D2cCredential.find((row) => row.kind === kind)!;
    assert.equal(row.ownerUserId, browserIdentity.id);
    assert.equal(saved.json().data.credentialId, row.credentialId);
    assert.ok(row.ciphertext && row.iv && row.authTag);
    assert.ok(!JSON.stringify(backing.tables.D2cCredential).includes(secrets[kind]));
    const own = await f.app.inject({ url: `${url}/status`, headers });
    assert.equal(own.statusCode, 200);
    assert.equal(own.headers['cache-control'], 'no-store');
    assert.equal(own.json().data.configured, true);
    assert.equal(own.json().data.credentialId, row.credentialId);
    const other = await f.app.inject({
      url: `${url}/status`,
      headers: { authorization: `Bearer ${apiToken}` },
    });
    assert.equal(other.statusCode, 200);
    assert.equal(other.json().data.configured, false);
    for (const response of [saved, own, other]) {
      assert.ok(!response.body.includes(secrets[kind]));
      assert.doesNotMatch(response.body, /ciphertext|authTag|keyId/);
    }
  }
  assert.equal((await poll(f.app, start)).json().data.status, 'invalid');
  for (const secret of [
    browser,
    profile.token,
    start.pollKey,
    start.codeVerifier,
    ...Object.values(secrets),
  ])
    assert.ok(!JSON.stringify(f.logs).includes(secret));
});
