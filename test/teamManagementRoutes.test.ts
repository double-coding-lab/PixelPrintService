import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify, { type FastifyRequest } from 'fastify';
import teamRoutes from '../src/functions/d2c/team';
import type { TeamService } from '../src/functions/d2c/team/service';
import { TeamError } from '../src/functions/d2c/team/access';

test('团队改名与删除路由使用当前身份，严格参数及同源授权', async (t) => {
  const calls: unknown[][] = [];
  const app = Fastify();
  let authenticated = true;
  app.decorateRequest(
    'getUser',
    async () =>
      (authenticated ? { userId: 'owner' } : undefined) as unknown as Awaited<
        ReturnType<FastifyRequest['getUser']>
      >,
  );
  const service = Object.fromEntries(
    ['rename', 'remove'].map((method) => [
      method,
      async (...args: unknown[]) => {
        calls.push([method, ...args]);
        if (args[1] === 'occupied')
          throw new TeamError(409, 'TEAM_HAS_WORKSPACES', '请先移出工作区');
        if (args[1] === 'forbidden')
          throw new TeamError(403, 'TEAM_OWNER_REQUIRED', '仅创建者可管理');
        return { teamId: args[1] };
      },
    ]),
  ) as unknown as TeamService;
  await app.register(teamRoutes, { prefix: '/api/d2c', teamService: service });
  t.after(() => app.close());
  const headers = { 'x-requested-with': 'PixelPrint' };
  const url = '/api/d2c/teams/team-a';
  const renamed = await app.inject({ method: 'PATCH', url, headers, payload: { name: ' 新名 ' } });
  assert.equal(renamed.statusCode, 200);
  assert.equal(renamed.headers['cache-control'], 'no-store');
  assert.deepEqual(calls[0], ['rename', 'owner', 'team-a', '新名']);
  const deleted = await app.inject({ method: 'DELETE', url, headers });
  assert.equal(deleted.statusCode, 200);
  assert.deepEqual(calls[1], ['remove', 'owner', 'team-a']);
  for (const payload of [
    { name: '' },
    { name: 'x', createdUserId: 'other' },
    { name: 'x', createdEid: 'other' },
  ])
    assert.equal((await app.inject({ method: 'PATCH', url, headers, payload })).statusCode, 422);
  assert.equal(
    (await app.inject({ method: 'DELETE', url, headers, payload: { force: true } })).statusCode,
    422,
  );
  assert.equal(calls.length, 2);
  for (const method of ['PATCH', 'DELETE'] as const) {
    const payload = method === 'PATCH' ? { name: 'x' } : undefined;
    assert.equal((await app.inject({ method, url, payload })).statusCode, 403);
    assert.equal(
      (
        await app.inject({
          method,
          url,
          payload,
          headers: { ...headers, origin: 'https://evil.invalid' },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (await app.inject({ method, url: '/api/d2c/teams/forbidden', payload, headers })).statusCode,
      403,
    );
  }
  const occupied = await app.inject({ method: 'DELETE', url: '/api/d2c/teams/occupied', headers });
  assert.equal(occupied.statusCode, 409);
  assert.equal(occupied.json().data.reason, 'TEAM_HAS_WORKSPACES');
  authenticated = false;
  assert.equal((await app.inject({ method: 'DELETE', url, headers })).statusCode, 401);
  assert.equal(
    (await app.inject({ method: 'PATCH', url, headers, payload: { name: 'x' } })).statusCode,
    401,
  );
});
