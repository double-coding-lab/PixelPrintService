import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import Fastify from 'fastify';
import { projectConfig } from '../src/config/project';
import { createCliToken } from '../src/hooks/http/cliIdentity';
import { registerIdentity } from '../src/hooks/http/identity';
import { registerFigmaPluginCors } from '../src/hooks/http/figmaPluginCors';
import credentialRoutes from '../src/functions/d2c/credential';
import { createModelCredentialService } from '../src/functions/d2c/credential/model';
import { modelOptions } from '../src/functions/d2c/credential/modelOptions';
import sessionRoutes from '../src/functions/d2c/session';
import { createMessageQueueService } from '../src/functions/d2c/session/queue';
import { createRunLeases } from '../src/functions/d2c/run/leases';
import { createRunPersistence, replayHistory } from '../src/functions/d2c/run/persistence';
import { messageFixture } from './helpers/messages';

const secret = 'test-private-token';
const connection = { baseUrl: 'https://personal.example.test/v1', modelName: 'personal-chat' };
const message = (modelId: string, clientRequestId = 'select') => ({
  clientRequestId,
  content: '生成首页',
  modelId,
});

/** 真实加密与事务替身，模型配置和用户均来自离线测试数据。 */
async function fixture() {
  const f = await messageFixture();
  const owner = f.tables.D2cWorkspace[0].createdUserId as string;
  const keys = { activeKeyId: 'test', keys: { test: 'offline-test-encryption-material' } };
  Object.assign(f.runtime.d2c, { secrets: keys });
  const models = f.runtime.modelConfigs;
  models.push({
    ...models[0],
    MODEL_BASE_URL: 'https://platform.example.test/v1',
    MODEL_NAME: 'second',
    contextBudgetTokens: 8192,
    requestTimeoutMs: 23000,
    MODEL_API_KEY: 'test-platform-token',
  });
  const db = f.mysql.models.D2cCredential as any;
  db.unscoped = () => db;
  db.max = async () => f.tables.D2cCredential.length;
  db.create = async (row: Record<string, unknown>) => f.tables.D2cCredential.push(row);
  const credentials = createModelCredentialService(
    f.mysql,
    () => keys,
    () => models,
  );
  const saved = await credentials.save(owner, secret, connection);
  const options = async (user = owner) =>
    modelOptions(user, await credentials.getStatus(user), models).options;
  const queue = () => createMessageQueueService(f.mysql, { readConfig: () => f.runtime });
  const [personal, first, second] = await options();
  return { ...f, owner, saved, credentials, models, options, queue, personal, first, second };
}

/** 以授权插件的真实 Bearer 请求创建，再通过工作台会话详情读取本人选择。 */
async function routes(t: TestContext) {
  const f = await fixture();
  const user = { id: f.owner, name: '测试用户', passwordHash: 'unused' };
  projectConfig.auth.users = [user];
  const app = Fastify();
  t.after(() => app.close());
  app.decorate('mysql', f.mysql);
  app.decorate('runtimeConfig', { get: () => f.runtime } as any);
  app.decorate(
    'logging',
    Object.assign(() => {}, { info() {}, warn() {}, error() {} }),
  );
  registerIdentity(app);
  registerFigmaPluginCors(app);
  const prefix = '/api/d2c';
  app.register(credentialRoutes, { prefix });
  app.register(sessionRoutes, {
    prefix,
    worker: false,
    messageService: f.messages,
    versionService: {
      freezeBeforeMessage: async () => ({ versionId: 'baseline', throughSeq: 0 }),
    } as any,
  });
  const token = createCliToken({ ...user, provider: 'local', expiresAt: Date.now() + 60000 });
  const headers = { authorization: 'Bearer ' + token, 'x-requested-with': 'PixelPrint' };
  const plugin = { ...headers, origin: 'null' };
  const create = (payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: prefix + '/workspaces/workspace-a/sessions',
      headers: plugin,
      payload: { target: 'h5', ...payload },
    });
  return { ...f, app, prefix, headers, plugin, create };
}

test('插件只读选项返回本人 ID，个人优先且没有地址、凭据编号和密钥', async (t) => {
  const f = await routes(t);
  const url = f.prefix + '/credentials/model/options';
  const preflight = await f.app.inject({
    method: 'OPTIONS',
    url,
    headers: { origin: 'null', 'access-control-request-method': 'GET' },
  });
  assert.equal(preflight.statusCode, 204);
  assert.equal((await f.app.inject({ url, headers: { origin: 'null' } })).statusCode, 401);
  const res = await f.app.inject({ url: url + '?userId=other', headers: f.plugin });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['access-control-allow-origin'], 'null');
  const { userId, options } = res.json().data;
  assert.equal(userId, f.owner);
  assert.deepEqual(
    options.map((o: any) => o.source),
    ['personal', 'platform', 'platform'],
  );
  assert.equal(options[0].modelName, connection.modelName);
  for (const item of options) {
    assert.deepEqual(Object.keys(item).sort(), ['id', 'modelName', 'source']);
    assert.match(item.id, /^[a-f0-9]{64}$/);
  }
  assert.ok(!res.body.includes(f.saved.credentialId));
  assert.doesNotMatch(res.body, /https?:|test-private-token|test-platform-token/);
  f.models.reverse();
  f.models[0].MODEL_API_KEY = 'rotated-platform-token';
  f.models.push({ ...f.models[0] });
  assert.deepEqual(await f.options(), [options[0], options[2], options[1]]);
});

test('插件首轮显式平台选择覆盖个人绑定，工作台可读本人上轮并切回个人', async (t) => {
  const f = await routes(t);
  const created = await f.create({ initialMessage: '开始', modelId: f.second.id });
  assert.equal(created.statusCode, 201, created.body);
  const { sessionId, activeRunId } = created.json().data;
  const url = f.prefix + '/sessions/' + sessionId;
  const snapshot = f.tables.D2cRun[0].modelSnapshot;
  assert.equal(snapshot.MODEL_NAME, 'second');
  assert.equal(snapshot.contextBudgetTokens, 8192);
  assert.equal(snapshot.requestTimeoutMs, 23000);
  assert.equal(snapshot.modelCredentialId, undefined);
  assert.equal(snapshot.MODEL_API_KEY, undefined);
  const detail = () => f.app.inject({ url, headers: f.headers });
  assert.equal((await detail()).json().data.lastModelId, f.second.id);
  await f.messages.cancelQueued(f.owner, sessionId, activeRunId);
  assert.equal((await detail()).json().data.lastModelId, f.second.id);
  const next = await f.app.inject({
    method: 'POST',
    url: url + '/messages',
    headers: f.headers,
    payload: message(f.personal.id),
  });
  assert.equal(next.statusCode, 202, next.body);
  assert.equal(f.tables.D2cRun[1].modelSnapshot.modelCredentialId, f.saved.credentialId);
  assert.equal(f.tables.D2cSession[1].modelCredentialId, f.saved.credentialId);
  assert.equal((await detail()).json().data.lastModelId, f.personal.id);
  await assert.rejects(f.messages.enqueue(f.owner, sessionId, message(f.first.id)), {
    reason: 'REQUEST_CONFLICT',
  });
  const queued = await f.app.inject({
    method: 'POST',
    url: url + '/message-queue',
    headers: f.headers,
    payload: { ...message(f.second.id, 'later'), mode: 'queue' },
  });
  assert.equal(queued.statusCode, 202, queued.body);
  await f.messages.cancelQueued(f.owner, sessionId, next.json().data.runId);
  await f.queue().promote();
  assert.equal(f.tables.D2cRun[2].modelSnapshot.MODEL_NAME, 'second');
  assert.equal(f.tables.D2cSession[1].modelCredentialId, null);
  assert.doesNotMatch(
    JSON.stringify(f.tables.D2cTimeline),
    /test-private-token|test-platform-token/,
  );
});

test('伪造、跨用户、过期和无效类型无法创建会话、排队或退回平台', async (t) => {
  const f = await routes(t);
  await f.credentials.save('other', 'other-token', connection);
  const [other] = await f.options('other');
  await f.credentials.save(f.owner, 'rotated-token', connection);
  for (const modelId of [
    other.id,
    f.personal.id,
    '0'.repeat(64),
    f.saved.credentialId,
    '',
    null,
    3,
  ]) {
    const res = await f.create({ modelId });
    assert.equal(res.statusCode, 422, res.body);
    await assert.rejects(f.messages.enqueue(f.owner, f.id, message(modelId as string)));
    await assert.rejects(
      f.queue().enqueue(f.owner, f.id, { ...message(modelId as string), mode: 'queue' }),
    );
  }
  assert.equal(f.tables.D2cSession.length, 1);
  assert.equal(f.tables.D2cRun.length, 0);
  assert.equal(f.tables.D2cTimeline.length, 0);
});

test('团队和外部用户禁止平台选项，团队使用操作者凭据且不共享上轮偏好', async () => {
  const f = await fixture();
  const external = 'github-12345';
  assert.deepEqual(await f.options(external), []);
  const saved = await f.credentials.save(external, 'external-token', connection);
  const personal = await f.options(external);
  assert.equal(personal.length, 1);
  const invalid = { reason: 'MODEL_OPTION_UNAVAILABLE' };
  f.tables.D2cWorkspace[0].createdUserId = external;
  await assert.rejects(f.messages.enqueue(external, f.id, message(f.second.id)), invalid);
  const teamId = 'test-team';
  Object.assign(f.tables.D2cWorkspace[0], { createdUserId: f.owner, teamId });
  f.tables.D2cTeam.push({ teamId, createdUserId: f.owner });
  for (const userId of [f.owner, external]) f.tables.D2cTeamMember.push({ teamId, userId });
  f.tables.D2cSession[0].modelCredentialId = f.saved.credentialId;
  await assert.rejects(f.messages.enqueue(f.owner, f.id, message(f.first.id)), invalid);
  await assert.rejects(
    f.queue().enqueue(f.owner, f.id, { ...message(f.first.id), mode: 'queue' }),
    invalid,
  );
  await assert.rejects(f.messages.enqueue(external, f.id, message(f.personal.id)), invalid);
  await f.messages.enqueue(external, f.id, message(personal[0].id));
  assert.equal(f.tables.D2cRun[0].modelSnapshot.modelCredentialId, saved.credentialId);
  assert.equal(f.tables.D2cSession[0].modelCredentialId, f.saved.credentialId);
  assert.equal((await f.sessions.get(f.owner, f.id)).lastModelId, undefined);
});

test('排队固定本人修订，重建服务不改选，撤销凭据或移除平台连接后禁止投递', async () => {
  for (const change of ['rotate', 'revoke', 'remove']) {
    const f = await fixture();
    const modelId = change === 'remove' ? f.second.id : f.personal.id;
    const request = { ...message(modelId), mode: 'queue' as const };
    const item = await f.queue().enqueue(f.owner, f.id, request);
    await assert.rejects(f.queue().enqueue(f.owner, f.id, { ...request, modelId: f.first.id }), {
      reason: 'REQUEST_CONFLICT',
    });
    await f.credentials.save(f.owner, 'new-token', connection);
    if (change === 'remove') f.models.pop();
    if (change === 'revoke') f.tables.D2cCredential[0].status = 'revoked';
    await f.queue().promote();
    if (change === 'rotate') {
      assert.equal(f.tables.D2cRun[0].modelSnapshot.modelCredentialId, f.saved.credentialId);
    } else {
      assert.equal(f.tables.D2cRun.length, 0);
      await assert.rejects(f.queue().sendNow(f.owner, f.id, item.queueId));
      assert.deepEqual((await f.queue().list(f.owner, f.id)).items, [item]);
    }
  }
});

test('引导、恢复保留当前轮次快照，选中个人连接的密钥不可入队', async () => {
  const f = await fixture();
  await assert.rejects(
    f.queue().enqueue(f.owner, f.id, {
      ...message(f.personal.id),
      content: secret,
      mode: 'queue',
    }),
    { reason: 'INVALID_MESSAGE' },
  );
  assert.equal(f.tables.D2cTimeline.length, 0);
  const run = await f.messages.enqueue(f.owner, f.id, message(f.second.id));
  const original = structuredClone(f.tables.D2cRun[0].modelSnapshot);
  await f.queue().enqueue(f.owner, f.id, { ...message(f.personal.id, 'guide'), mode: 'guidance' });
  assert.deepEqual(f.tables.D2cRun[0].modelSnapshot, original);
  assert.equal(f.tables.D2cSession[0].modelCredentialId, null);
  f.tables.D2cRun[0].status = 'interrupted';
  await f.messages.resume(f.owner, f.id, run.runId, 'resume');
  assert.deepEqual(f.tables.D2cRun[1].modelSnapshot, original);
});

for (const source of ['legacy', 'platform', 'personal'] as const) {
  for (const anchored of [false, true]) {
    test(`队列投递、认领、历史回放与续聊 ${source} baseline=${anchored}`, async () => {
      const f = await fixture();
      const modelId =
        source === 'legacy' ? undefined : source === 'personal' ? f.personal.id : f.first.id;
      const queue = createMessageQueueService(f.mysql, {
        readConfig: () => f.runtime,
        ...(anchored
          ? { freezeBeforeMessage: async () => ({ versionId: 'baseline', throughSeq: 0 }) }
          : {}),
      });
      const leases = createRunLeases(f.mysql, { leaseMs: 60000, now: async () => 1700000000000 });
      for (const content of ['first', 'followup']) {
        const queued = await queue.enqueue(f.owner, f.id, {
          clientRequestId: content,
          content,
          mode: 'queue',
          modelId,
        });
        assert.equal('modelCredentialId' in queued, false);
        await queue.promote();
        const run = f.tables.D2cRun.at(-1)!;
        const lease = (await leases.claim(run.runId, 'worker'))!;
        await createRunPersistence(f.mysql, leases, lease, {
          limits: f.runtime.d2c.limits,
          notify: () => {},
          redact: (v) => v,
        }).load();
        const history = replayHistory(f.tables.D2cTimeline as never);
        assert.deepEqual(
          history.map((item) => 'content' in item && item.content),
          content === 'first' ? ['first'] : ['first', 'followup'],
        );
        assert.ok(!JSON.stringify(history).includes('modelCredentialId'));
        Object.assign(run, {
          status: 'succeeded',
          stage: 'succeeded',
          leaseOwner: null,
          leaseExpiresAt: null,
        });
        f.tables.D2cSession[0].activeRunId = null;
      }
    });
  }
}
test('队列元数据拒绝非法字段和伪装的工具消息', () => {
  const modelId = 'a'.repeat(64);
  for (const sdkItem of [
    { modelCredentialId: 'orphan' },
    { modelId: '' },
    { modelId: 3 },
    { modelId, modelCredentialId: 'bad/id' },
    { modelId, role: 'user', content: 'broken' },
    { modelId, type: 'function_call' },
    { modelId, branchBaseline: null },
  ]) {
    assert.throws(
      () =>
        replayHistory([
          { completed: true, kind: 'stage', displayPayload: { action: 'message_queue' }, sdkItem },
        ]),
      { code: 'HISTORY_INVALID' },
    );
  }
});
