import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import Fastify, { type FastifyRequest } from 'fastify';
import { D2cMySQLCheckpointSaver } from '../src/functions/d2c/run/agent/checkpoint';
import { validateInput } from '../src/functions/d2c/session/messages';
import sessionRoutes from '../src/functions/d2c/session';
import { createSessionService } from '../src/functions/d2c/session/service';
import { platformModelId } from '../src/functions/d2c/credential/modelOptions';
import { messageFixture } from './helpers/messages';

/** Exercise the session route and real enqueue logic with the serialized offline transaction store. */
async function fixture(t: TestContext) {
  const f = await messageFixture();
  const workspace = f.tables.D2cWorkspace[0];
  const owner = workspace.createdUserId;
  f.tables.D2cCredential.push({
    credentialId: 'design',
    kind: 'figma',
    revision: 1,
    ownerUserId: owner,
    status: 'active',
  });
  const app = Fastify();
  t.after(() => app.close());
  app.decorate('mysql', f.mysql);
  app.decorateRequest(
    'getUser',
    async () => ({ userId: owner }) as Awaited<ReturnType<FastifyRequest['getUser']>>,
  );
  app.register(sessionRoutes, {
    worker: false,
    sessionService: createSessionService(f.mysql, () => f.runtime),
    messageService: f.messages,
  });
  const submit = (changes: Record<string, unknown> = {}, workspaceId = workspace.workspaceId) =>
    app.inject({
      method: 'POST',
      url: '/workspaces/' + workspaceId + '/sessions',
      headers: { 'x-requested-with': 'PixelPrint' },
      payload: {
        clientRequestId: 'request-one',
        teamId: null,
        target: 'h5',
        name: 'Home',
        figmaUrl: 'https://www.figma.com/design/ABC?node-id=1-2',
        credentialId: 'design',
        modelId: platformModelId(f.runtime.modelConfigs[0]),
        initialMessage: 'Add a button',
        ...changes,
      },
    });
  return { ...f, workspace, owner, submit };
}

test('concurrent creates, lost response and later replay share one committed session and first message', async (t) => {
  const f = await fixture(t);
  const before = f.tables.D2cSession.length;
  const [one, two] = await Promise.all([f.submit(), f.submit()]);
  assert.equal(one.statusCode, 201, one.body);
  assert.equal(two.statusCode, 201, two.body);
  const { sessionId } = one.json().data;
  assert.equal(two.json().data.sessionId, sessionId);
  assert.match(sessionId, /^[a-f0-9]{8}-[a-f0-9]{4}-5[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  const checkpoint = new D2cMySQLCheckpointSaver({
    sessionId,
    sequelize: f.mysql,
    withLease: async () => {
      throw Error('Construction must not acquire a lease');
    },
  });
  assert.equal(checkpoint.config().configurable?.thread_id, 'd2c:' + sessionId);
  const run = f.tables.D2cRun[0];
  assert.equal(run.sessionId, sessionId);
  assert.match(run.clientRequestId, /^[a-f0-9]{64}$/);
  assert.doesNotThrow(() =>
    validateInput({
      clientRequestId: run.clientRequestId,
      content: f.tables.D2cTimeline[0].sdkItem.content,
    }),
  );
  f.tables.D2cSession.at(-1)!.activeRunId = null;
  f.tables.D2cSession.at(-1)!.name = 'Renamed';
  assert.equal((await f.submit()).json().data.sessionId, sessionId);
  assert.equal(f.tables.D2cSession.length, before + 1);
  assert.equal(f.tables.D2cRun.length, 1);
  assert.equal(f.tables.D2cTimeline.filter((row) => row.sdkItem?.role === 'user').length, 1);
  assert.equal(f.hints.length, 1);
  const next = await f.submit({ clientRequestId: 'request-two' });
  assert.equal(next.statusCode, 201, next.body);
  assert.notEqual(next.json().data.sessionId, sessionId);
  assert.equal(f.tables.D2cRun.length, 2);
});

test('a request cannot change its scope, model, design or message, or replay another user’s run', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.submit()).statusCode, 201);
  for (const change of [
    { target: 'rn' },
    { modelId: 'b'.repeat(64) },
    { credentialId: 'other' },
    { initialMessage: 'Different' },
    { figmaUrl: 'https://www.figma.com/design/B' },
  ])
    assert.equal((await f.submit(change)).json().data.reason, 'REQUEST_CONFLICT');
  assert.equal((await f.submit({}, 'workspace-b')).statusCode, 404);
  f.tables.D2cWorkspace[1].createdUserId = f.owner;
  assert.equal((await f.submit({}, 'workspace-b')).json().data.reason, 'REQUEST_CONFLICT');
  f.tables.D2cRun[0].requestedUserId = 'other';
  assert.equal((await f.submit()).json().data.reason, 'REQUEST_CONFLICT');
  f.tables.D2cRun[0].requestedUserId = f.owner;
  f.tables.D2cSession.at(-1)!.deletedAt = new Date();
  assert.equal((await f.submit()).json().data.reason, 'REQUEST_CONFLICT');
  assert.equal(f.tables.D2cRun.length, 1);
});

test('scope, current membership, model availability and readiness are enforced before writing', async (t) => {
  const f = await fixture(t);
  const before = f.tables.D2cSession.length;
  f.workspace.status = 'preparing';
  assert.equal((await f.submit()).json().data.reason, 'WORKSPACE_NOT_READY');
  const workspace = f.tables.D2cWorkspace[0];
  Object.assign(workspace, { status: 'ready', teamId: 'team-a' });
  assert.equal((await f.submit()).json().data.reason, 'WORKSPACE_SCOPE_CHANGED');
  f.tables.D2cTeam.push({ teamId: 'team-a' });
  assert.equal((await f.submit({ teamId: 'team-a' })).statusCode, 404);
  f.tables.D2cTeamMember.push({ teamId: 'team-a', userId: f.owner });
  assert.equal(
    (await f.submit({ teamId: 'team-a' })).json().data.reason,
    'MODEL_OPTION_UNAVAILABLE',
  );
  assert.equal(f.tables.D2cSession.length, before);
  assert.equal(f.tables.D2cRun.length, 0);
});

test('enqueue failure rolls back the key and session, while unkeyed requests remain independent', async (t) => {
  const f = await fixture(t);
  const before = f.tables.D2cSession.length;
  assert.equal((await f.submit({ startGeneration: false })).statusCode, 422);
  assert.equal((await f.submit({ clientRequestId: 'bad key' })).statusCode, 422);
  f.failNext('D2cTimeline');
  assert.equal((await f.submit()).statusCode, 503);
  assert.equal(f.tables.D2cSession.length, before);
  assert.equal(f.tables.D2cRun.length, 0);
  assert.equal((await f.submit()).statusCode, 201);
  for (let i = 0; i < 2; i++) {
    const legacy = await f.submit({ clientRequestId: undefined, teamId: undefined });
    assert.equal(legacy.statusCode, 201);
    assert.equal(f.tables.D2cRun.at(-1)?.clientRequestId, legacy.json().data.sessionId);
  }
  assert.equal(f.tables.D2cRun.length, 3);
});

test('teamId is an independent scope precondition for legacy unkeyed creates', async (t) => {
  const f = await fixture(t);
  const unkeyed = { clientRequestId: undefined, teamId: 'group' };
  assert.equal((await f.submit(unkeyed)).json().data.reason, 'WORKSPACE_SCOPE_CHANGED');
  f.tables.D2cWorkspace[0].teamId = 'group';
  f.tables.D2cTeam.push({ teamId: 'group' });
  f.tables.D2cTeamMember.push({ teamId: 'group', userId: f.owner });
  const result = await f.submit({ ...unkeyed, modelId: undefined, startGeneration: false });
  assert.equal(result.statusCode, 201, result.body);
  assert.equal(result.json().data.workspaceId, f.workspace.workspaceId);
  assert.equal(f.tables.D2cRun.length, 0);
});
