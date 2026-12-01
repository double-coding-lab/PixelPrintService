import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import Fastify from 'fastify';
import { projectConfig } from '../src/config/project';
import { createCliToken } from '../src/hooks/http/cliIdentity';
import { registerIdentity, createSession, readSessionIdentity } from '../src/hooks/http/identity';
import sessionRoutes from '../src/functions/d2c/session';
import credentialRoutes from '../src/functions/d2c/credential';
import { messageFixture } from './helpers/messages';
import { PUBLIC_TEAM_ID } from '../src/shared/publicTeam';

/** 真正的账号身份、凭据加密和会话/消息事务；仅替换外部数据库，不调用模型或 Figma。 */
async function fixture(t: TestContext) {
  projectConfig.auth.users = [
    { id: 'employee-a', name: '创建账号', passwordHash: 'scrypt$fixture' },
    { id: 'employee-b', name: '其他账号', passwordHash: 'scrypt$fixture' },
  ];
  const f = await messageFixture();
  Object.assign(f.runtime.d2c, {
    secrets: {
      activeKeyId: 'cli-key',
      keys: { 'cli-key': 'cli-initial-message-encryption-material' },
    },
  });
  const model = f.mysql.models.D2cCredential as any;
  model.unscoped = () => model;
  model.max = async (_field: string, { where }: any) =>
    Math.max(
      0,
      ...f.tables.D2cCredential.filter(
        (row) => row.ownerUserId === where.ownerUserId && row.kind === where.kind,
      ).map((row) => row.revision),
    );
  model.create = async (values: any) => {
    const row = { ...values, updatedAt: new Date() };
    f.tables.D2cCredential.push(row);
    return row;
  };
  const app = Fastify();
  app.decorate('mysql', f.mysql);
  app.decorate('runtimeConfig', { get: () => f.runtime } as any);
  app.decorate(
    'logging',
    Object.assign(() => {}, { info() {}, warn() {}, error() {} }),
  );
  registerIdentity(app);
  app.register(credentialRoutes, { prefix: '/api/d2c' });
  app.register(sessionRoutes, {
    prefix: '/api/d2c',
    worker: false,
    sessionService: f.sessions,
    messageService: f.messages,
  });
  await app.ready();
  t.after(() => app.close());
  const bearer = (userId: string) => createCliToken(readSessionIdentity(createSession(userId))!)!;
  const headers = (userId = 'employee-a') => ({
    authorization: `Bearer ${bearer(userId)}`,
    'x-requested-with': 'PixelPrint',
  });
  const secret = 'sk-initial-model-secret-never-in-output';
  const saved = await app.inject({
    method: 'POST',
    url: '/api/d2c/credentials/model',
    headers: headers(),
    payload: { token: secret, baseUrl: 'https://own-model.example/v1', modelName: 'own-model' },
  });
  assert.equal(saved.statusCode, 200, saved.body);
  const figma = await app.inject({
    method: 'POST',
    url: '/api/d2c/credentials/figma',
    headers: headers(),
    payload: { token: 'figd_cli_initial_never_in_output' },
  });
  assert.equal(figma.statusCode, 200, figma.body);
  return {
    ...f,
    app,
    headers,
    secret,
    modelId: saved.json().data.credentialId as string,
    figmaId: figma.json().data.credentialId as string,
  };
}

test('CLI 设计稿与 initialMessage 在创建事务只入队一次，保留本人模型/Figma和创建人', async (t) => {
  const f = await fixture(t);
  const figmaUrl = 'https://www.figma.com/design/AbC123/demo?node-id=1-2';
  const response = await f.app.inject({
    method: 'POST',
    url: '/api/d2c/workspaces/workspace-a/sessions',
    headers: f.headers(),
    payload: { target: 'h5', figmaUrl, credentialId: f.figmaId, initialMessage: '实现按钮交互' },
  });
  assert.equal(response.statusCode, 201, response.body);
  const session = response.json().data;
  assert.equal(session.createdUserId, 'employee-a');
  assert.equal(session.creatorName, '创建账号');
  assert.equal(session.canRename, true);
  assert.equal(session.canDelete, true);
  assert.ok(session.activeRunId);
  assert.equal(
    f.tables.D2cSession.find((row) => row.sessionId === session.sessionId)!.modelCredentialId,
    f.modelId,
  );
  assert.equal(f.tables.D2cRun.length, 1);
  const run = f.tables.D2cRun[0];
  assert.equal(run.runId, session.activeRunId);
  assert.equal(run.requestedUserId, 'employee-a');
  assert.equal(run.credentialId, f.figmaId);
  assert.equal(run.modelSnapshot.modelCredentialId, f.modelId);
  assert.equal(run.clientRequestId, session.sessionId);
  const messages = f.tables.D2cTimeline.filter((row) => row.kind === 'message');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].runId, run.runId);
  assert.ok(messages[0].messageId);
  assert.match(messages[0].displayPayload.text, /实现按钮交互/);
  assert.match(messages[0].displayPayload.text, /https:\/\/www.figma.com\/design\/AbC123/);
  assert.equal(f.hints.length, 1);
  assert.ok(
    !JSON.stringify([response.json(), f.tables.D2cTimeline, f.tables.D2cRun]).includes(f.secret),
  );
  // 即使随后 CLI 按同一消息标识重试也沿用原轮次，不另开第二次生成。
  const retried = await f.messages.enqueue('employee-a', session.sessionId, {
    clientRequestId: session.sessionId,
    content: messages[0].displayPayload.text,
  });
  assert.equal(retried.runId, session.activeRunId);
  assert.equal(retried.messageId, messages[0].messageId);
  assert.equal(f.tables.D2cRun.length, 1);
});

test('没有设计稿时 initialMessage 原子触发；只有设计稿沿用自动生成，全部省略保持空闲', async (t) => {
  const f = await fixture(t);
  for (const [input, expected] of [
    [{ initialMessage: '  创建一个首页  ' }, '创建一个首页'],
    [
      { figmaUrl: 'https://figma.com/design/AbC123/demo', credentialId: f.figmaId },
      '请根据设计稿开始 D2C',
    ],
    [{}, null],
  ] as const) {
    const before = f.tables.D2cRun.length;
    const response = await f.app.inject({
      method: 'POST',
      url: '/api/d2c/workspaces/workspace-a/sessions',
      headers: f.headers(),
      payload: { target: 'rn', ...input },
    });
    assert.equal(response.statusCode, 201, response.body);
    const session = response.json().data;
    assert.equal(f.tables.D2cRun.length, before + Number(expected !== null));
    if (expected === null) assert.equal(session.activeRunId, null);
    else {
      assert.ok(session.activeRunId);
      const messages = f.tables.D2cTimeline.filter(
        (row) => row.sessionId === session.sessionId && row.kind === 'message',
      );
      assert.equal(messages.length, 1);
      assert.ok(messages[0].displayPayload.text.startsWith(expected));
    }
  }
});

test('首条消息或轮次保存失败全部回滚，会话不残留且没有提交通知', async (t) => {
  for (const failedTable of ['D2cTimeline', 'D2cRun']) {
    const f = await fixture(t);
    const before = f.tables.D2cSession.length;
    f.failNext(failedTable);
    const response = await f.app.inject({
      method: 'POST',
      url: '/api/d2c/workspaces/workspace-a/sessions',
      headers: f.headers(),
      payload: { target: 'h5', initialMessage: '一次性创建并生成' },
    });
    assert.equal(response.statusCode, 503, response.body);
    assert.equal(f.tables.D2cSession.length, before);
    assert.equal(f.tables.D2cRun.length, 0);
    assert.equal(f.tables.D2cTimeline.length, 0);
    assert.equal(f.hints.length, 0);
  }
});

test('初始需求非法、密钥正文、伪造归属与超字节内容不留下会话或任务', async (t) => {
  const f = await fixture(t);
  const before = f.tables.D2cSession.length;
  for (const payload of [
    { initialMessage: '' },
    { initialMessage: ' ' },
    { initialMessage: '汉'.repeat(30000) },
    { initialMessage: 'figd_' + 'a'.repeat(24) },
    { initialMessage: '生成', createdUserId: 'employee-b' },
    { initialMessage: '生成', modelCredentialId: 'someone-elses-model' },
  ]) {
    const response = await f.app.inject({
      method: 'POST',
      url: '/api/d2c/workspaces/workspace-a/sessions',
      headers: f.headers(),
      payload: { target: 'h5', ...payload },
    });
    assert.equal(response.statusCode, 422, response.body);
    assert.equal(f.tables.D2cSession.length, before);
    assert.equal(f.tables.D2cRun.length, 0);
  }
});

test('Bearer 仍核对工作区访问与本人凭据，不能省略写标记或借用创建者的模型', async (t) => {
  const f = await fixture(t);
  const path = '/api/d2c/workspaces/workspace-a/sessions';
  const input = { target: 'h5', initialMessage: '生成页面' };
  const before = f.tables.D2cSession.length;
  assert.equal(
    (
      await f.app.inject({
        method: 'POST',
        url: path,
        headers: { authorization: f.headers().authorization },
        payload: input,
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await f.app.inject({
        method: 'POST',
        url: path,
        headers: f.headers('employee-b'),
        payload: input,
      })
    ).statusCode,
    404,
  );
  f.tables.D2cWorkspace[0].teamId = PUBLIC_TEAM_ID;
  const missingModel = await f.app.inject({
    method: 'POST',
    url: path,
    headers: f.headers('employee-b'),
    payload: input,
  });
  assert.equal(missingModel.statusCode, 422, missingModel.body);
  assert.equal(missingModel.json().data.reason, 'MODEL_CREDENTIAL_UNAVAILABLE');
  const foreignFigma = await f.app.inject({
    method: 'POST',
    url: path,
    headers: f.headers('employee-b'),
    payload: { ...input, credentialId: f.figmaId },
  });
  assert.equal(foreignFigma.statusCode, 422, foreignFigma.body);
  assert.equal(foreignFigma.json().data.reason, 'CREDENTIAL_UNAVAILABLE');
  assert.equal(f.tables.D2cSession.length, before);
  assert.equal(f.tables.D2cRun.length, 0);
});

test('个人设计会话未传Figma编号时补选本人凭据，缺失时不创建任务', async (t) => {
  const f = await fixture(t);
  const input = { target: 'h5', figmaUrl: 'https://www.figma.com/design/AbC123/demo?node-id=1-2' };
  const response = await f.app.inject({
    method: 'POST',
    url: '/api/d2c/workspaces/workspace-a/sessions',
    headers: f.headers(),
    payload: input,
  });
  assert.equal(response.statusCode, 201, response.body);
  assert.equal(f.tables.D2cRun[0].credentialId, f.figmaId);
  assert.equal(f.tables.D2cRun[0].modelSnapshot.modelCredentialId, f.modelId);
  const g = await fixture(t);
  g.tables.D2cCredential.find((row) => row.credentialId === g.figmaId)!.status = 'revoked';
  g.tables.D2cCredential.push({
    credentialId: 'other-figma',
    ownerUserId: 'employee-b',
    kind: 'figma',
    status: 'active',
    revision: 99,
  });
  const before = g.tables.D2cSession.length;
  const denied = await g.app.inject({
    method: 'POST',
    url: '/api/d2c/workspaces/workspace-a/sessions',
    headers: g.headers(),
    payload: input,
  });
  assert.equal(denied.statusCode, 422, denied.body);
  assert.equal(denied.json().data.reason, 'CREDENTIAL_UNAVAILABLE');
  assert.equal(g.tables.D2cSession.length, before);
  assert.equal(g.tables.D2cRun.length, 0);
});
