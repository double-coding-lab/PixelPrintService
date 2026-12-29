import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PlatformClient, followProgress } from '../src/core/client.mjs';
import { cleanSettings } from '../src/core/settings.mjs';
import { designSource } from '../src/core/source.mjs';
const origin = 'https://public.example.test';
const response = (data) => new Response(JSON.stringify({ success: true, data }));
function client(fetch) {
  const c = new PlatformClient({ platformOrigin: origin, fetch });
  c.token = 'fixture-token';
  c.expiresAt = Date.now() + 60000;
  return c;
}
test('browser authorization uses verifier-bound community endpoints and keeps secrets in memory', async () => {
  let challenge;
  const c = new PlatformClient({
    platformOrigin: origin,
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(init.credentials, 'omit');
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers.Authorization, undefined);
      if (url.endsWith('/start')) {
        challenge = body.codeChallenge;
        return response({ authUrl: origin + '/auth/cli?request=x', pollKey: 'p'.repeat(43) });
      }
      assert.equal(createHash('sha256').update(body.codeVerifier).digest('hex'), challenge);
      return response({ status: 'ok', token: 'memory-token', expiresAt: Date.now() + 60000 });
    },
  });
  const login = await c.startLogin();
  assert.equal(login.verifier.length, 43);
  assert.equal(await c.pollLogin(login), true);
  assert.equal(c.loggedIn, true);
  assert.deepEqual(
    cleanSettings({ ...login, token: c.token, environment: 'pro', target: 'xtaro' }),
    { platformOrigin: '', link: '', target: 'h5', lastSession: null },
  );
  c.logout();
  assert.equal(c.loggedIn, false);
});
test('selection replaces URL node and rejects mismatched files, credentials and multiple nodes', () => {
  const selected = { ids: ['1:2'], fileKey: 'ABC', name: 'Home' };
  assert.equal(
    new URL(designSource('https://figma.com/design/ABC/demo?node-id=3-4', selected).url).search,
    '?node-id=1-2',
  );
  for (const link of [
    'https://figma.com/design/OTHER/',
    'https://figma.com/design/ABC/?token=x',
    'https://evil.test/design/ABC/',
  ])
    assert.throws(() => designSource(link, selected));
  assert.throws(() => designSource('https://figma.com/design/ABC/', { ids: ['1:2', '1:3'] }));
});
test('generation checks personal credentials, reuses target workspace and creates exactly one queued session', async () => {
  const calls = [];
  const c = client(async (url, init) => {
    calls.push({ path: new URL(url).pathname, body: init.body && JSON.parse(init.body) });
    assert.equal(init.headers.Authorization, 'Bearer fixture-token');
    if (url.endsWith('/model/options'))
      return response({
        options: [
          { id: 'mine', source: 'personal', modelName: 'demo' },
          { id: 'shared', source: 'platform', modelName: 'demo' },
        ],
      });
    if (url.includes('/figma/')) return response({ configured: true, credentialId: 'mine' });
    if (url.endsWith('/cli')) return response({ workspaceId: 'w', cliTarget: 'h5' });
    if (url.endsWith('/w')) return response({ status: 'ready' });
    return response({ sessionId: 's' });
  });
  assert.equal(
    (
      await c.generate({
        source: { url: 'https://figma.com/design/ABC/?node-id=1-2', name: 'Home' },
        target: 'h5',
        requirement: 'Click',
        modelId: 'shared',
      })
    ).url,
    origin + '/workbench/w/sessions/s',
  );
  const writes = calls.filter((x) => x.path.endsWith('/sessions'));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].body.modelId, 'shared');
  assert.equal(writes[0].body.credentialId, 'mine');
  assert.equal(writes[0].body.initialMessage, 'Click');
  await assert.rejects(() => c.generate({ source: {}, target: 'xtaro' }));
});
test('missing personal credentials stops before creating workspace or session', async () => {
  const calls = [];
  const c = client(async (url) => {
    calls.push(url);
    return response({ configured: false });
  });
  await assert.rejects(() => c.generate({ source: {}, target: 'rn' }), /本人模型/);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((url) => url.includes('/credentials/')));
});
test('ambiguous failed session creation is never automatically repeated', async () => {
  let writes = 0;
  const c = client(async (url) => {
    if (url.endsWith('/model/options'))
      return response({
        options: [
          { id: 'mine', source: 'personal', modelName: 'demo' },
          { id: 'shared', source: 'platform', modelName: 'demo' },
        ],
      });
    if (url.includes('/figma/')) return response({ configured: true, credentialId: 'mine' });
    if (url.endsWith('/cli')) return response({ workspaceId: 'w', cliTarget: 'rn' });
    if (url.endsWith('/w')) return response({ status: 'ready' });
    writes++;
    throw Error('private network detail');
  });
  await assert.rejects(
    () => c.generate({ source: { url: 'https://figma.com/design/A/' }, target: 'rn' }),
    /不会自动重发/,
  );
  assert.equal(writes, 1);
});
test('progress drains terminal timeline pages monotonically and preserves failure IDs', async () => {
  let timelineReads = 0;
  const c = client(async (url) => {
    if (!url.includes('timeline')) return response({ activeRunStatus: 'failed' });
    timelineReads++;
    return response({
      entries: [
        {
          seq: timelineReads,
          kind: 'run_status',
          data: { status: 'failed', failure: { errorId: 'failure-id' } },
        },
      ],
      hasMore: timelineReads === 1,
    });
  });
  const updates = [];
  const result = await followProgress(c, 's', {
    onUpdate: (p) => updates.push(p),
    wait: async () => assert.fail('no delay with remaining pages'),
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.nextSeq, 2);
  assert.equal(updates[1].entries[0].data.failure.errorId, 'failure-id');
});
test('malicious authorization origin and unbounded responses are rejected without exposing body', async () => {
  const c = client(async () =>
    response({ authUrl: 'https://evil.test/auth/cli', pollKey: 'p'.repeat(43) }),
  );
  await assert.rejects(() => c.startLogin(), /授权响应无效/);
  c.fetch = async () => new Response('x'.repeat(2 * 1024 * 1024 + 1));
  await assert.rejects(() => c.request('/api/test'), /读取上限/);
  await assert.rejects(() => c.request('//evil.test/api/test'), /路径无效/);
});

test('revoked model stops before creating any resource', async () => {
  const c = client(async (url) => {
    if (url.endsWith('/model/options'))
      return response({ options: [{ id: 'a', source: 'personal', modelName: 'demo' }] });
    assert.ok(url.endsWith('/figma/status'));
    return response({ configured: true, credentialId: 'figma' });
  });
  await assert.rejects(() => c.generate({ source: {}, target: 'h5', modelId: 'old' }), /重新选择/);
});
