import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify, { type FastifyRequest } from 'fastify';
import sessionRoutes from '../src/functions/d2c/session';
import { createFileService } from '../src/functions/d2c/files/service';
import { messageFixture } from './helpers/messages';

/** 真实路由接离线事务数据库，身份只从请求装饰器注入。 */
test('迁移路由拒绝伪造身份及跨源写入，提交后详情、列表和时间线使用新归属', async () => {
  const f = await messageFixture();
  let identity = 'employee-a';
  const target = f.tables.D2cWorkspace[1];
  Object.assign(target, {
    teamId: 'team-target',
    configJson: f.configs,
    configRevision: 1,
  });
  f.tables.D2cTeam.push({ teamId: 'team-target', createdUserId: 'employee-b' });
  f.tables.D2cTeamMember.push(
    { teamId: 'team-target', userId: 'employee-a' },
    { teamId: 'team-target', userId: 'employee-c' },
  );
  const app = Fastify();
  app.decorateRequest('getUser', async function () {
    return { userId: identity } as Awaited<ReturnType<FastifyRequest['getUser']>>;
  });
  app.decorateRequest('getUid', async () => null);
  app.register(sessionRoutes, {
    prefix: '/api/d2c',
    worker: false,
    sessionService: f.sessions,
    fileService: createFileService(f.mysql, () => f.runtime.d2c.limits),
    notifications: f.notifications,
  });
  await app.ready();
  try {
    const url = `/api/d2c/sessions/${f.id}/migrate`;
    const payload = { workspaceId: 'workspace-b', expectedWorkspaceId: 'workspace-a' };
    const headers = { 'x-requested-with': 'PixelPrint' };
    assert.equal((await app.inject({ method: 'POST', url, payload })).statusCode, 403);
    assert.equal(
      (await app.inject({ method: 'POST', url, headers, payload: { ...payload, userId: 'owner' } }))
        .statusCode,
      422,
    );
    identity = 'employee-b';
    assert.equal((await app.inject({ method: 'POST', url, headers, payload })).statusCode, 404);
    identity = 'employee-a';
    const moved = await app.inject({ method: 'POST', url, headers, payload });
    assert.equal(moved.statusCode, 200, moved.body);
    assert.equal(moved.json().data.sessionId, f.id);
    assert.equal(moved.json().data.workspaceId, 'workspace-b');
    assert.equal(moved.headers['cache-control'], 'no-store');
    const repeated = await app.inject({ method: 'POST', url, headers, payload });
    assert.equal(repeated.statusCode, 409);
    assert.equal((await app.inject('/api/d2c/workspaces/workspace-a/sessions')).json().total, 0);
    assert.equal((await app.inject('/api/d2c/workspaces/workspace-b/sessions')).json().total, 1);
    identity = 'employee-c';
    const detail = await app.inject(`/api/d2c/sessions/${f.id}`);
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.json().data.workspaceId, 'workspace-b');
    const timeline = await app.inject(`/api/d2c/sessions/${f.id}/timeline?afterSeq=0`);
    assert.equal(timeline.statusCode, 200);
    assert.match(timeline.body, /previousWorkspaceId/);
    assert.match(timeline.body, /workspace-b/);
  } finally {
    await app.close();
  }
});
