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

test('a lost response keeps a scoped retry key across restart, then success or explicit fresh generates a new key', async () => {
  const ids = [];
  let saved;
  let lose = true;
  let account = 'user-a';
  const fetch = async (url, init) => {
    if (url.endsWith('/model/options'))
      return response({
        userId: account,
        options: [{ id: 'mine', source: 'personal', modelName: 'demo' }],
      });
    if (url.endsWith('/figma/status'))
      return response({ configured: true, credentialId: 'design' });
    if (url.endsWith('/cli')) return response({ workspaceId: 'w', cliTarget: 'rn' });
    if (url.endsWith('/w')) return response({ status: 'ready', workspaceId: 'w', teamId: null });
    ids.push(JSON.parse(init.body).clientRequestId);
    if (lose) throw Error('connection lost');
    return response({ workspaceId: 'w', sessionId: 's' });
  };
  let c = client(fetch);
  const options = {
    target: 'rn',
    source: { url: 'https://figma.com/design/A/', name: 'Page' },
    requirement: 'Add a button',
    savePending: () => {
      saved = cleanSettings({ pending: c.pending });
    },
  };
  await assert.rejects(c.generate(options), /不会自动重发/);
  assert.equal(ids.length, 1);
  assert.equal(saved.pending[0].clientRequestId, ids[0]);
  assert.doesNotMatch(JSON.stringify(saved), /button|design|user-a|fixture-token/);
  c = client(fetch);
  c.pending = saved.pending;
  lose = false;
  await c.generate(options);
  assert.equal(ids[0], ids[1]);
  assert.equal(c.pending.length, 0);
  await c.generate(options);
  assert.notEqual(ids[1], ids[2]);
  lose = true;
  await assert.rejects(c.generate(options));
  await assert.rejects(c.generate({ ...options, fresh: true }));
  assert.notEqual(ids[3], ids[4]);
  await assert.rejects(c.generate({ ...options, requirement: 'Different' }));
  assert.notEqual(ids[4], ids[5]);
  account = 'user-b';
  await assert.rejects(c.generate(options), /账号已变化/);
  assert.equal(c.loggedIn, false);
  assert.equal(ids.length, 6);
  c = client(fetch);
  c.pending = saved.pending;
  lose = false;
  await c.generate(options);
  assert.notEqual(ids[4], ids[6]);
});

test('list paging and create requests preserve personal null and explicit team scope', async () => {
  const bodies = [];
  const c = client(async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const team = pathname.endsWith('/teams');
    if (init.body) {
      const body = JSON.parse(init.body);
      bodies.push(body);
      return response(
        team
          ? { teamId: 'group', ...body }
          : {
              workspaceId: 'new',
              ...body,
              status: 'ready',
              activeResourceRevisionId: 'r',
            },
      );
    }
    assert.equal(searchParams.get('pageSize'), '20');
    const rows = team
      ? [{ teamId: 'group', name: 'Group' }]
      : [
          {
            workspaceId: 'w',
            teamId: searchParams.get('teamId'),
            name: 'Page',
            status: 'preparing',
          },
        ];
    if (!team && !searchParams.has('teamId')) assert.equal(searchParams.get('scope'), 'personal');
    if (team) assert.equal(searchParams.get('page'), '2');
    return new Response(JSON.stringify({ success: true, rows, total: 21, data: null }));
  });
  assert.deepEqual(await c.destinations('teams', 2, null), {
    items: [{ id: 'group', name: 'Group' }],
    hasMore: false,
  });
  for (const teamId of [null, 'group']) {
    const result = await c.destinations('workspaces', 1, teamId);
    assert.equal(result.hasMore, true);
    assert.equal(result.items[0].disabled, true);
    await c.createWorkspace(' Page ', teamId);
  }
  await c.createTeam('Group');
  assert.deepEqual(bodies, [
    { name: 'Page', teamId: null },
    { name: 'Page', teamId: 'group' },
    { name: 'Group' },
  ]);
  await assert.rejects(c.createTeam('  '));
  await assert.rejects(c.destinations('workspaces', 0, null));
  await assert.rejects(c.createWorkspace('Page', undefined));
});

test('team generation only uses the selected ready workspace and an available personal model', async () => {
  const writes = [];
  const workspace = {
    workspaceId: 'chosen',
    teamId: 'group',
    status: 'ready',
    activeResourceRevisionId: 'r',
  };
  const c = client(async (url, init) => {
    if (url.endsWith('/model/options'))
      return response({
        userId: 'member',
        options: [
          { id: 'platform', source: 'platform', modelName: 'model' },
          { id: 'mine', source: 'personal', modelName: 'model' },
        ],
      });
    if (url.endsWith('/figma/status'))
      return response({ configured: true, credentialId: 'design' });
    if (url.endsWith('/chosen')) return response(workspace);
    writes.push({ url, body: JSON.parse(init.body) });
    return response({ workspaceId: 'chosen', sessionId: 's' });
  });
  const input = {
    teamId: 'group',
    workspaceId: 'chosen',
    target: 'h5',
    modelId: 'mine',
    source: { url: 'https://figma.com/design/A/' },
  };
  assert.deepEqual(
    (await c.credentialStatus(undefined, 'group')).options.map((o) => o.id),
    ['mine'],
  );
  await assert.rejects(c.generate({ ...input, modelId: 'platform' }), /不可用/);
  await assert.rejects(c.generate({ ...input, workspaceId: undefined }), /团队工作区/);
  await assert.rejects(c.generate({ ...input, teamId: null }), /归属/);
  workspace.status = 'preparing';
  await assert.rejects(c.generate(input), /尚未就绪/);
  workspace.status = 'ready';
  assert.equal(writes.length, 0);
  await c.generate(input);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].url, origin + '/api/d2c/workspaces/chosen/sessions');
  assert.equal(writes[0].body.teamId, 'group');
  assert.equal(writes[0].body.modelId, 'mine');
});
