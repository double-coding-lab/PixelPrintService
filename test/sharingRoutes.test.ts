import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify, { type FastifyRequest } from 'fastify';
import sharingRoutes from '../src/functions/d2c/sharing/routes';
import type { createSharingService } from '../src/functions/d2c/sharing/service';
import type { createSavedWorkService } from '../src/functions/d2c/savedWork/service';
import type { EditService } from '../src/functions/d2c/edit/service';
import { SessionError } from '../src/functions/d2c/session/access';

/** 测试只注入服务契约，不访问数据库、Redis 或对象存储。 */
async function fixture(eid = 'viewer', failure?: Error) {
  const calls: unknown[][] = [];
  const logs: unknown[] = [];
  const app = Fastify({
    loggerInstance: {
      level: 'silent',
      child() {
        return this;
      },
      info() {},
      warn() {},
      debug() {},
      trace() {},
      fatal() {},
      silent() {},
      error(entry: unknown) {
        logs.push(entry);
      },
    },
  });
  app.decorateRequest('getUser', async function () {
    return (eid ? { userId: eid, name: eid } : undefined) as unknown as Awaited<
      ReturnType<FastifyRequest['getUser']>
    >;
  });
  const sharing = {
    status: async (...args: unknown[]) => {
      calls.push(['status', ...args]);
      return { public: false, shareId: null, canManage: false };
    },
    set: async () => {
      throw new SessionError(403, 'SHARE_CREATOR_REQUIRED', '仅创建者可公开');
    },
    list: async (...args: unknown[]) => {
      calls.push(['list', ...args]);
      return { items: [], total: 0, page: 1, pageSize: 12 };
    },
    get: async () => {
      if (failure) throw failure;
      throw new SessionError(404, 'SHARE_NOT_FOUND', '公开会话不存在');
    },
    attachment: async (...args: unknown[]) => {
      calls.push(['attachment', ...args]);
      if (args[1] === 'withdrawn') throw new SessionError(404, 'SHARE_NOT_FOUND', '已撤回');
      const view = args[3] as { cover?: boolean; ifNoneMatch?: string } | undefined;
      return {
        data: Buffer.from('webp'),
        mimeType: 'image/webp',
        ...(view?.cover
          ? { etag: '"fixture-webp"', notModified: view.ifNoneMatch === '"fixture-webp"' }
          : {}),
      };
    },
    timeline: async (...args: unknown[]) => {
      calls.push(['timeline', ...args]);
      return { entries: [], hasMore: false, nextSeq: 0 };
    },
  } as unknown as ReturnType<typeof createSharingService>;
  const works = {
    remove: async (...args: unknown[]) => {
      calls.push(['remove-work', ...args]);
      return { workId: args[1], deleted: true };
    },

    save: async (...args: unknown[]) => {
      calls.push(['save', ...args]);
      return { workId: 'work-own', revision: 8 };
    },
    list: async (...args: unknown[]) => {
      calls.push(['works', ...args]);
      return { items: [], total: 0 };
    },
  } as unknown as ReturnType<typeof createSavedWorkService>;
  const editor = {
    advanceBaseline: async (...args: unknown[]) => {
      calls.push(['baseline', ...args]);
    },
    exportSnapshot: async (...args: unknown[]) => {
      calls.push(['snapshot', ...args]);
      return { baseFileRevision: 7, revision: 2 };
    },
  } as unknown as EditService;
  app.register(sharingRoutes, {
    prefix: '/api/d2c',
    sharing: async () => sharing,
    works: async () => works,
    plazaEditor: async () => editor,
    workEditor: async () => editor,
  });
  await app.ready();
  return { app, calls, logs };
}
const headers = { 'x-requested-with': 'PixelPrint' };

test('删除个人作品要求登录、同源及明确修订，不接受归属或额外字段', async (t) => {
  const f = await fixture();
  t.after(() => f.app.close());
  const request = {
    method: 'DELETE' as const,
    url: '/api/d2c/my-works/work-own',
    payload: { expectedRevision: 8 },
  };
  assert.equal((await f.app.inject(request)).statusCode, 403);
  assert.equal(
    (await f.app.inject({ ...request, headers: { ...headers, origin: 'https://foreign.test' } }))
      .statusCode,
    403,
  );
  for (const payload of [
    {},
    { expectedRevision: 0 },
    { expectedRevision: '8' },
    { expectedRevision: 8, ownerEid: 'someone' },
    { expectedRevision: 4294967295 },
  ]) {
    assert.equal((await f.app.inject({ ...request, headers, payload })).statusCode, 422);
  }
  assert.deepEqual(f.calls, []);
  const result = await f.app.inject({ ...request, headers });
  assert.equal(result.statusCode, 200, result.body);
  assert.deepEqual(result.json().data, { workId: 'work-own', deleted: true });
  assert.deepEqual(f.calls, [['remove-work', 'viewer', 'work-own', 8]]);
  const anonymous = await fixture('');
  t.after(() => anonymous.app.close());
  assert.equal((await anonymous.app.inject({ ...request, headers })).statusCode, 401);
  assert.deepEqual(anonymous.calls, []);
});

test('公开读取仍需登录；写入要求同源标记且保留服务权限状态', async (t) => {
  const f = await fixture();
  t.after(() => f.app.close());
  assert.equal((await f.app.inject('/api/d2c/plaza/sessions')).statusCode, 200);
  assert.deepEqual(f.calls[0], ['list', 'viewer', 1, 12, 'all']);
  const denied = await f.app.inject({
    method: 'PUT',
    url: '/api/d2c/sessions/source/sharing',
    payload: { public: true },
  });
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.json().data.reason, 'CROSS_SITE_REQUEST');
  const noncreator = await f.app.inject({
    method: 'PUT',
    url: '/api/d2c/sessions/source/sharing',
    headers,
    payload: { public: true },
  });
  assert.equal(noncreator.statusCode, 403);
  assert.equal(noncreator.json().data.reason, 'SHARE_CREATOR_REQUIRED');
  const missing = await f.app.inject('/api/d2c/plaza/sessions/missing');
  assert.equal(missing.statusCode, 404);
  const unauthenticated = await fixture('');
  t.after(() => unauthenticated.app.close());
  assert.equal((await unauthenticated.app.inject('/api/d2c/plaza/sessions')).statusCode, 401);
});

test('保存个人作品使用服务端副本及原修订，不接收客户端归属或文件', async (t) => {
  const f = await fixture();
  t.after(() => f.app.close());
  const saved = await f.app.inject({
    method: 'POST',
    url: '/api/d2c/my-works/work-own/edit/draft/save',
    headers,
    payload: { baseRevision: 2, name: '我的修改' },
  });
  assert.equal(saved.statusCode, 200);
  assert.deepEqual(f.calls[0], ['snapshot', 'viewer', 'work-own', 'draft', 2]);
  assert.deepEqual(f.calls[1], [
    'save',
    'viewer',
    {
      draft: { baseFileRevision: 7, revision: 2 },
      name: '我的修改',
      workId: 'work-own',
      expectedRevision: 7,
    },
  ]);
  const forged = await f.app.inject({
    method: 'POST',
    url: '/api/d2c/plaza/sessions/source/edit/draft/save',
    headers,
    payload: { baseRevision: 2, ownerEid: 'someone', files: [] },
  });
  assert.equal(forged.statusCode, 422);
  assert.deepEqual(f.calls[2], ['baseline', 'viewer', 'work-own', 'draft', 2, 8]);
  assert.equal(f.calls.length, 3);
  assert.equal(
    (
      await f.app.inject({
        method: 'POST',
        url: '/api/d2c/plaza/sessions/source/edit/draft/apply',
        headers,
        payload: { baseRevision: 2 },
      })
    ).statusCode,
    404,
  );
  assert.equal(
    (
      await f.app.inject({
        method: 'POST',
        url: '/api/d2c/my-works/work-own/edit/draft/apply',
        headers,
        payload: { baseRevision: 2 },
      })
    ).statusCode,
    404,
  );
});

test('分页与子 Agent 游标有界，响应不缓存', async (t) => {
  const f = await fixture();
  t.after(() => f.app.close());
  assert.equal((await f.app.inject('/api/d2c/plaza/sessions?pageSize=1000')).statusCode, 422);
  const page = await f.app.inject('/api/d2c/plaza/sessions/source/timeline?beforeSeq=0&limit=500');
  assert.equal(page.statusCode, 200);
  assert.equal(page.headers['cache-control'], 'private, no-store');
  assert.deepEqual(f.calls[0], ['timeline', 'viewer', 'source', 0, 500, 0]);
});

test('广场 scope 传给服务且非法值返回422；撤回只沿既有PUT并保留403', async (t) => {
  const f = await fixture();
  t.after(() => f.app.close());
  for (const scope of ['mine', 'all']) {
    const result = await f.app.inject(`/api/d2c/plaza/sessions?page=2&pageSize=3&scope=${scope}`);
    assert.equal(result.statusCode, 200);
    assert.equal(result.headers['cache-control'], 'private, no-store');
  }
  assert.deepEqual(f.calls, [
    ['list', 'viewer', 2, 3, 'mine'],
    ['list', 'viewer', 2, 3, 'all'],
  ]);
  for (const scope of ['', 'other', 'MINE', 'mine&scope=all'])
    assert.equal((await f.app.inject(`/api/d2c/plaza/sessions?scope=${scope}`)).statusCode, 422);
  assert.equal(f.calls.length, 2);
  const result = await f.app.inject({
    method: 'PUT',
    url: '/api/d2c/sessions/source/sharing',
    headers,
    payload: { public: false },
  });
  assert.equal(result.statusCode, 403);
  assert.equal(result.json().data.reason, 'SHARE_CREATOR_REQUIRED');
  assert.equal(
    (await f.app.inject({ method: 'DELETE', url: '/api/d2c/plaza/sessions/source' })).statusCode,
    404,
  );
});

/** Fork API 契约单独注入，保留既有路由用例及 fixture。 */
async function forkRouteFixture(userId = 'viewer') {
  const app = Fastify();
  const calls: unknown[][] = [];
  let failure: SessionError | undefined;
  app.decorateRequest('getUser', async function () {
    return (userId ? { userId, name: '登录用户' } : undefined) as unknown as Awaited<
      ReturnType<FastifyRequest['getUser']>
    >;
  });
  app.register(sharingRoutes, {
    prefix: '/api/d2c',
    sharing: async () =>
      ({
        async forkSession(...args: unknown[]) {
          calls.push(['session', ...args]);
          if (failure) throw failure;
          return { workspaceId: 'own-workspace', sessionId: 'from-session' };
        },
        async fork(...args: unknown[]) {
          calls.push(args);
          if (failure) throw failure;
          return { workspaceId: 'own-workspace', sessionId: 'new-session', activeRunId: null };
        },
      }) as unknown as ReturnType<typeof createSharingService>,
  });
  await app.ready();
  return {
    app,
    calls,
    fail: (error: SessionError) => {
      failure = error;
    },
  };
}

const forkRequest = {
  method: 'POST' as const,
  url: '/api/d2c/plaza/sessions/11111111-1111-4111-8111-111111111111/forks',
  payload: {
    workspaceId: 'own-workspace',
    credentialId: 'own-figma',
    clientRequestId: '22222222-2222-4222-8222-222222222222',
  },
};

test('Fork API requires login and same origin before invoking the service', async (t) => {
  const f = await forkRouteFixture();
  t.after(() => f.app.close());
  for (const request of [
    forkRequest,
    { ...forkRequest, headers: { ...headers, origin: 'https://foreign.test' } },
  ]) {
    const response = await f.app.inject(request);
    assert.equal(response.statusCode, 403, response.body);
    assert.equal(response.json().data.reason, 'CROSS_SITE_REQUEST');
  }
  assert.deepEqual(f.calls, []);
  const anonymous = await forkRouteFixture('');
  t.after(() => anonymous.app.close());
  const denied = await anonymous.app.inject({ ...forkRequest, headers });
  assert.equal(denied.statusCode, 401);
  assert.equal(denied.json().data.reason, 'LOGIN_REQUIRED');
  assert.deepEqual(anonymous.calls, []);
});

test('Fork API accepts an optional opaque model ID and derives actor from login', async (t) => {
  const f = await forkRouteFixture();
  t.after(() => f.app.close());
  for (const payload of [
    {},
    { ...forkRequest.payload, clientRequestId: 'invalid' },
    { ...forkRequest.payload, workspaceId: '../someone' },
    { ...forkRequest.payload, credentialId: '' },
    { ...forkRequest.payload, modelId: 'own-model' },
    { ...forkRequest.payload, modelId: 'z'.repeat(64) },
    { ...forkRequest.payload, modelId: null },
    { ...forkRequest.payload, name: '  ' },
    { ...forkRequest.payload, name: 'a'.repeat(201) },
    ...[
      'ownerEid',
      'ownerUserId',
      'userId',
      'creatorName',
      'figmaToken',
      'files',
      'sdkItem',
      'modelCredentialId',
    ].map((key) => ({ ...forkRequest.payload, [key]: 'forged' })),
  ]) {
    const response = await f.app.inject({ ...forkRequest, headers, payload });
    assert.equal(response.statusCode, 422, response.body);
  }
  assert.deepEqual(f.calls, []);
  const response = await f.app.inject({
    ...forkRequest,
    headers,
    payload: { ...forkRequest.payload, modelId: 'a'.repeat(64), name: '  我的分支  ' },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.headers['cache-control'], 'private, no-store');
  assert.deepEqual(response.json().data, {
    workspaceId: 'own-workspace',
    sessionId: 'new-session',
    activeRunId: null,
  });
  assert.deepEqual(f.calls, [
    [
      'viewer',
      '11111111-1111-4111-8111-111111111111',
      { ...forkRequest.payload, modelId: 'a'.repeat(64), name: '我的分支' },
    ],
  ]);
  const withoutName = await f.app.inject({ ...forkRequest, headers });
  assert.equal(withoutName.statusCode, 200, withoutName.body);
  assert.deepEqual(f.calls[1], [
    'viewer',
    '11111111-1111-4111-8111-111111111111',
    forkRequest.payload,
  ]);
});

test('Fork API preserves permission, withdrawn-source and revision-conflict service errors', async (t) => {
  const f = await forkRouteFixture();
  t.after(() => f.app.close());
  for (const [status, reason] of [
    [403, 'PERSONAL_WORKSPACE_REQUIRED'],
    [422, 'CREDENTIAL_UNAVAILABLE'],
    [422, 'MODEL_CREDENTIAL_UNAVAILABLE'],
    [503, 'MODEL_CREDENTIAL_UNAVAILABLE'],
    [404, 'SHARE_NOT_FOUND'],
    [409, 'SOURCE_CHANGED'],
  ] as const) {
    f.fail(new SessionError(status, reason, '操作不可用'));
    const response = await f.app.inject({ ...forkRequest, headers });
    assert.equal(response.statusCode, status, response.body);
    assert.equal(response.json().data.reason, reason);
    assert.equal(response.headers['cache-control'], 'private, no-store');
  }
  assert.equal(f.calls.length, 6);
});

test('封面HTTP响应允许私有条件缓存，原图保留no-store，304不能绕过登录或撤回校验', async (t) => {
  const f = await fixture();
  t.after(() => f.app.close());
  const path = '/api/d2c/plaza/sessions/public/attachments/image';
  const full = await f.app.inject(path + '?view=cover');
  assert.equal(full.statusCode, 200);
  assert.equal(full.headers['cache-control'], 'private, no-cache');
  assert.equal(full.headers.etag, '"fixture-webp"');
  assert.equal(full.body, 'webp');
  const cached = await f.app.inject({
    url: path + '?view=cover',
    headers: { 'if-none-match': '"fixture-webp"' },
  });
  assert.equal(cached.statusCode, 304);
  assert.equal(cached.body, '');
  assert.equal((await f.app.inject(path)).headers['cache-control'], 'private, no-store');
  assert.equal((await f.app.inject(path + '?view=unknown')).statusCode, 422);
  const withdrawn = await f.app.inject({
    url: path.replace('public', 'withdrawn') + '?view=cover',
    headers: { 'if-none-match': '"fixture-webp"' },
  });
  assert.equal(withdrawn.statusCode, 404);
  assert.equal(withdrawn.headers['cache-control'], 'private, no-store');
  const anon = await fixture('');
  t.after(() => anon.app.close());
  assert.equal(
    (
      await anon.app.inject({
        url: path + '?view=cover',
        headers: { 'if-none-match': '"fixture-webp"' },
      })
    ).statusCode,
    401,
  );
  assert.deepEqual(anon.calls, []);
});

test('session fork route requires login, same-origin writes and a strict body; source is the session ID', async (t) => {
  const f = await forkRouteFixture();
  const anon = await forkRouteFixture('');
  t.after(() => Promise.all([f.app.close(), anon.app.close()]).then(() => {}));
  const req = { ...forkRequest, url: '/api/d2c/sessions/source-session/fork' };
  assert.equal((await anon.app.inject({ ...req, headers })).statusCode, 401);
  assert.equal((await f.app.inject(req)).statusCode, 403);
  assert.equal(
    (
      await f.app.inject({
        ...req,
        headers,
        payload: { ...req.payload, modelCredentialId: 'author-model' },
      })
    ).statusCode,
    422,
  );
  assert.equal(f.calls.length, 0);
  const response = await f.app.inject({ ...req, headers });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().data.sessionId, 'from-session');
  assert.equal(response.headers['cache-control'], 'private, no-store');
  assert.deepEqual(f.calls[0].slice(0, 4), ['session', 'viewer', 'source-session', req.payload]);
  f.fail(new SessionError(409, 'SOURCE_CHANGED', '来源会话已更新'));
  const conflict = await f.app.inject({ ...req, headers });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().data.reason, 'SOURCE_CHANGED');
});

test('作品未知故障提供排查编号并记录脱敏根因，权限错误不升级为故障', async (t) => {
  const failure = Object.assign(new Error('SECRET SQL source token'), {
    name: 'SequelizeDatabaseError',
    parent: { code: 'ER_NO_SUCH_TABLE', errno: 1146, sqlState: '42S02', sql: 'SECRET SQL' },
  });
  const f = await fixture('viewer', failure);
  t.after(() => f.app.close());
  const response = await f.app.inject('/api/d2c/plaza/sessions/source');
  assert.equal(response.statusCode, 503);
  const body = response.json();
  assert.equal(body.data.reason, 'SHARING_UNAVAILABLE');
  assert.match(body.data.requestId, /^[a-f0-9-]{36}$/);
  assert.equal(f.logs.length, 1);
  const log = f.logs[0] as Record<string, unknown>;
  assert.equal(log.requestId, body.data.requestId);
  assert.equal(log.route, '/api/d2c/plaza/sessions/:id');
  assert.equal(log.databaseErrno, 1146);
  assert.equal(log.errorType, 'SequelizeDatabaseError');
  assert.doesNotMatch(response.body + JSON.stringify(f.logs), /SECRET|SQL source token/);
  const denied = await fixture();
  t.after(() => denied.app.close());
  const missing = await denied.app.inject('/api/d2c/plaza/sessions/missing');
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().data.requestId, undefined);
  assert.deepEqual(denied.logs, []);
});

test('历史分支只接收单一固定起点，不允许客户端提交文件或对话边界', async (t) => {
  const f = await forkRouteFixture();
  t.after(() => f.app.close());
  const req = { ...forkRequest, headers, url: '/api/d2c/sessions/source-session/fork' };
  for (const selector of [{ versionId: 'frozen-version' }, { beforeMessageId: 'source-message' }]) {
    const payload = { ...req.payload, ...selector, modelId: 'b'.repeat(64) };
    const response = await f.app.inject({ ...req, payload });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(f.calls.at(-1)?.[3], payload);
  }
  for (const extra of [
    { versionId: 'one', beforeMessageId: 'two' },
    { versionId: '../another-session' },
    { beforeMessageId: '' },
    { throughSeq: 300 },
    { configSnapshot: { chatContext: { throughSeq: 300 } } },
    { files: [{ content: 'forged' }] },
  ]) {
    const response = await f.app.inject({ ...req, payload: { ...req.payload, ...extra } });
    assert.equal(response.statusCode, 422, response.body);
  }
  assert.equal(f.calls.length, 2);
});
