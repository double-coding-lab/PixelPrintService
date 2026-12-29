import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { projectConfig } from '../src/config/project';
import { createCliToken } from '../src/hooks/http/cliIdentity';
import { createSession, registerIdentity } from '../src/hooks/http/identity';
import { registerFigmaPluginCors } from '../src/hooks/http/figmaPluginCors';
import { checkWriteRequest } from '../src/functions/d2c/utils/request';

test('Figma CORS is limited to browser-authorized client operations without Cookies', async (t) => {
  projectConfig.server.publicUrl = 'https://public.example.test';
  projectConfig.auth.users = [
    {
      id: 'plugin-user',
      name: 'Plugin user',
      passwordHash: 'unused',
      apiToken: 'fixture-local-api-token-'.repeat(2),
    },
  ];
  const app = Fastify();
  t.after(() => app.close());
  registerIdentity(app);
  registerFigmaPluginCors(app);
  const destinations = ['/api/d2c/teams', '/api/d2c/workspaces'];
  for (const url of destinations) {
    app.get(url, async (req) => ({ userId: (await req.getUser()).userId }));
  }
  for (const url of [
    ...destinations,
    '/api/d2c/workspaces/cli',
    '/api/d2c/workspaces/w/sessions',
    '/api/d2c/credentials/figma',
    '/api/d2c/workspaces/w/delete',
  ]) {
    app.post(url, async (req, reply) =>
      checkWriteRequest(req) ? { userId: (await req.getUser()).userId } : reply.code(403).send(),
    );
  }
  app.get('/api/d2c/sessions/s/timeline', async (req) => ({
    userId: (await req.getUser()).userId,
  }));
  app.post('/api/cli/auth/start', async () => ({ success: true }));
  app.post('/auth/cli', async () => ({ success: true }));
  const bearer = createCliToken({
    id: 'plugin-user',
    name: 'Plugin user',
    provider: 'local',
    expiresAt: Date.now() + 60000,
  })!;
  const headers = {
    origin: 'null',
    authorization: `Bearer ${bearer}`,
    'x-requested-with': 'PixelPrint',
    'sec-fetch-site': 'cross-site',
  };
  for (const url of destinations) {
    for (const method of ['GET', 'POST'] as const) {
      const response = await app.inject({ method, url: url + '?page=1', headers });
      assert.equal(response.headers['access-control-allow-origin'], 'null');
      assert.equal(response.json().userId, 'plugin-user');
      const denied = await app.inject({ method, url, headers: { origin: 'null' } });
      assert.equal(denied.statusCode, 401);
    }
  }
  const preflight = await app.inject({
    method: 'OPTIONS',
    url: '/api/d2c/workspaces/w/sessions',
    headers: { origin: 'null', 'access-control-request-method': 'POST' },
  });
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], 'null');
  assert.equal(preflight.headers['access-control-allow-credentials'], undefined);
  assert.match(String(preflight.headers['access-control-allow-headers']), /X-Requested-With/);
  const created = await app.inject({
    method: 'POST',
    url: '/api/d2c/workspaces/w/sessions',
    headers,
  });
  assert.equal(created.statusCode, 200);
  assert.equal(created.json().userId, 'plugin-user');
  assert.equal(
    (await app.inject({ url: '/api/d2c/sessions/s/timeline', headers })).statusCode,
    200,
  );
  for (const auth of [
    undefined,
    'Bearer invalid',
    `Bearer ${createSession('plugin-user')}`,
    `Bearer ${projectConfig.auth.users[0].apiToken}`,
  ]) {
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/d2c/workspaces/cli',
          headers: {
            origin: 'null',
            ...(auth ? { authorization: auth } : {}),
            'x-requested-with': 'PixelPrint',
          },
        })
      ).statusCode,
      401,
    );
  }
  const cookie = `pixelprint_session=${createSession('plugin-user')}`;
  for (const extra of [{ cookie }, { origin: 'https://attacker.example' }]) {
    const result = await app.inject({
      method: 'POST',
      url: '/api/d2c/workspaces/cli',
      headers: { ...headers, ...extra },
    });
    assert.equal(result.statusCode, 403);
    assert.equal(result.headers['access-control-allow-origin'], undefined);
  }
  for (const url of ['/api/d2c/credentials/figma', '/api/d2c/workspaces/w/delete', '/auth/cli']) {
    const result = await app.inject({
      method: 'OPTIONS',
      url,
      headers: { origin: 'null', 'access-control-request-method': 'POST' },
    });
    assert.equal(result.headers['access-control-allow-origin'], undefined);
  }
  const login = await app.inject({
    method: 'POST',
    url: '/api/cli/auth/start',
    headers: { origin: 'null' },
  });
  assert.equal(login.statusCode, 200);
  assert.equal(login.headers['access-control-allow-origin'], 'null');
  const sameOrigin = await app.inject({
    method: 'POST',
    url: '/api/d2c/workspaces/cli',
    headers: {
      cookie,
      origin: 'http://localhost',
      'x-requested-with': 'PixelPrint',
      'sec-fetch-site': 'same-origin',
    },
  });
  assert.equal(sameOrigin.statusCode, 200);
});
