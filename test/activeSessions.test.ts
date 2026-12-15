import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { listActiveSessions, listAllSessions } from '../src/functions/d2c/session/active';
import { sessionStore } from './helpers/sessionStore';

function fixture() {
  const store = sessionStore();
  const { tables } = store;
  tables.D2cWorkspace[0].name = '我的工作区';
  tables.D2cWorkspace[1].name = '他人的私有工作区';
  tables.D2cTeam.push({ teamId: 'team-a', name: '当前团队', createdUserId: 'employee-b' });
  tables.D2cTeamMember.push({ teamId: 'team-a', userId: 'employee-a', role: 'member' });
  tables.D2cWorkspace.push({
    workspaceId: 'workspace-team',
    createdUserId: 'employee-b',
    teamId: 'team-a',
    name: '团队工作区',
  });
  function add(sessionId: string, workspaceId: string, status: string, n: number) {
    const runId = 'run-' + sessionId;
    tables.D2cSession.push({
      sessionId,
      workspaceId,
      activeRunId: runId,
      name: '会话-' + sessionId,
      target: 'h5',
      contextSummary: 'PRIVATE_HISTORY',
    });
    tables.D2cRun.push({
      id: String(n),
      sessionId,
      runId,
      status,
      updatedAt: new Date(2026, 10, 23, 15, n),
      configSnapshot: { secret: 'PRIVATE_CONFIG' },
      pendingInteraction: { question: 'PRIVATE_QUESTION' },
      checkpoint: { source: 'PRIVATE_SOURCE' },
    });
  }
  return { ...store, add };
}

test('跨个人与当前团队汇总活动会话，排除其他私有工作区、旧轮次及终态', async () => {
  const f = fixture();
  f.add('own', 'workspace-a', 'running', 1);
  f.add('team', 'workspace-team', 'waiting_input', 2);
  f.add('other', 'workspace-b', 'running', 3);
  f.add('done', 'workspace-a', 'succeeded', 4);
  f.add('paused', 'workspace-a', 'paused', 5);
  f.add('queued', 'workspace-a', 'queued', 6);
  f.add('stop', 'workspace-a', 'stopping', 7);
  f.tables.D2cRun.push({
    id: '8',
    runId: 'old-run',
    sessionId: 'own',
    status: 'running',
    updatedAt: new Date(),
  });
  const result = await listActiveSessions(f.mysql, 'employee-a');
  assert.equal(result.total, 4);
  assert.deepEqual(
    result.items.map((r) => r.sessionId),
    ['stop', 'queued', 'team', 'own'],
  );
  assert.equal(result.items.find((r) => r.sessionId === 'team')?.workspaceName, '团队工作区');
  assert.doesNotMatch(
    JSON.stringify(result),
    /PRIVATE_|contextSummary|pendingInteraction|checkpoint|configSnapshot/,
  );
});

test('退出团队和软删除立即退出可见范围，空列表无需按会话逐个查询', async () => {
  const f = fixture();
  f.add('team', 'workspace-team', 'running', 1);
  f.add('own', 'workspace-a', 'queued', 2);
  assert.equal((await listActiveSessions(f.mysql, 'employee-a')).total, 2);
  f.tables.D2cTeamMember.length = 0;
  assert.equal((await listActiveSessions(f.mysql, 'employee-a')).total, 1);
  f.tables.D2cSession.find((r) => r.sessionId === 'own')!.deletedAt = new Date();
  assert.equal((await listActiveSessions(f.mysql, 'employee-a')).total, 0);
  f.tables.D2cSession.find((r) => r.sessionId === 'own')!.deletedAt = null;
  f.tables.D2cWorkspace[0].deletedAt = new Date();
  assert.equal((await listActiveSessions(f.mysql, 'employee-a')).total, 0);
  assert.ok(
    f.queries.every((q) => q.operation === 'findAll'),
    '元信息批量读取，没有逐条读取正文或取会话详情',
  );
});

test('分页稳定，校验服务端分页范围，轮次须同时匹配sessionId和activeRunId', async () => {
  const f = fixture();
  for (let n = 1; n <= 25; n++) f.add('s' + n, 'workspace-a', 'running', n);
  const one = await listActiveSessions(f.mysql, 'employee-a', 1, 20),
    two = await listActiveSessions(f.mysql, 'employee-a', 2, 20);
  assert.equal(one.total, 25);
  assert.equal(one.items.length, 20);
  assert.equal(two.items.length, 5);
  assert.equal(new Set([...one.items, ...two.items].map((r) => r.sessionId)).size, 25);
  f.tables.D2cSession[0].activeRunId = f.tables.D2cRun[1].runId;
  assert.equal((await listActiveSessions(f.mysql, 'employee-a')).total, 24);
  for (const [page, size] of [
    [0, 20],
    [1, 51],
    [1.5, 20],
    [1, 0],
  ])
    await assert.rejects(listActiveSessions(f.mysql, 'employee-a', page, size), /分页参数无效/);
});

test('排序查询仅投影少量元数据，一致读事务内复用权限，不读取JSON/TEXT', async () => {
  const f = fixture();
  f.add('own', 'workspace-a', 'running', 1);
  for (const modelName of ['D2cWorkspace', 'D2cSession', 'D2cRun']) {
    const model = f.mysql.models[modelName] as any;
    const method = modelName === 'D2cRun' ? 'findAndCountAll' : 'findAll';
    const original = model[method].bind(model);
    model[method] = async (options: any) => {
      assert.ok(options.transaction);
      assert.equal(options.lock, undefined);
      assert.ok(Array.isArray(options.attributes));
      assert.ok(
        options.attributes.every(
          (a: string) =>
            ![
              'contextSummary',
              'pendingInteraction',
              'configSnapshot',
              'checkpoint',
              'usage',
              'error',
            ].includes(a),
        ),
      );
      return original(options);
    };
  }
  assert.equal((await listActiveSessions(f.mysql, 'employee-a')).items.length, 1);
});

test('全部会话保留各状态和无run会话，终态清空activeRunId后仍读取最新历史且不重复计数', async () => {
  const f = fixture();
  const statuses = [
    'queued',
    'running',
    'waiting_input',
    'stopping',
    'paused',
    'succeeded',
    'failed',
    'interrupted',
    'cancelled',
  ];
  for (const [index, status] of statuses.entries()) {
    f.add(status, index % 2 ? 'workspace-team' : 'workspace-a', status, index + 1);
    const session = f.tables.D2cSession.at(-1)!;
    session.id = String(index + 1).padStart(3, '0');
    session.updatedAt = new Date('2026-11-01T00:00:00Z');
    f.tables.D2cRun.at(-1)!.createdAt = new Date('2026-11-01T00:00:00Z');
    if (['succeeded', 'failed', 'cancelled'].includes(status)) session.activeRunId = null;
  }
  f.tables.D2cSession.push({
    sessionId: 'empty',
    workspaceId: 'workspace-a',
    name: '空会话',
    target: 'rn',
    activeRunId: null,
    id: '010',
    updatedAt: new Date('2026-11-01T00:00:00Z'),
  });
  f.tables.D2cRun.push({
    id: '100',
    sessionId: 'succeeded',
    runId: 'older',
    status: 'failed',
    createdAt: new Date('2026-10-01T00:00:00Z'),
    updatedAt: new Date('2026-12-01T00:00:00Z'),
  });
  f.tables.D2cRun.push({
    id: '101',
    sessionId: 'running',
    runId: 'unrelated-newer',
    status: 'succeeded',
    createdAt: new Date('2026-12-01T00:00:00Z'),
  });
  const result = await listAllSessions(f.mysql, 'employee-a');
  assert.equal(result.total, 10);
  for (const status of statuses) {
    const row = result.items.find((row) => row.sessionId === status)!;
    assert.equal(row.status, status);
    assert.equal(row.runId, 'run-' + status);
  }
  assert.equal(result.items[0].sessionId, 'empty');
  assert.equal(result.items[0].status, 'idle');
  assert.equal(result.items[0].runId, null);
  assert.doesNotMatch(
    JSON.stringify(result),
    /PRIVATE_|contextSummary|pendingInteraction|checkpoint|configSnapshot/,
  );
});

test('全部会话沿已有个人和团队权限，撤销成员、删除工作区及会话即时过滤', async () => {
  const f = fixture();
  f.add('own', 'workspace-a', 'succeeded', 1);
  f.add('team', 'workspace-team', 'failed', 2);
  f.add('private', 'workspace-b', 'interrupted', 3);
  f.tables.D2cWorkspace.push({
    workspaceId: 'foreign-team',
    teamId: 'team-foreign',
    createdUserId: 'employee-c',
  });
  f.add('foreign', 'foreign-team', 'running', 4);
  assert.deepEqual(
    new Set((await listAllSessions(f.mysql, 'employee-a')).items.map((row) => row.sessionId)),
    new Set(['own', 'team']),
  );
  f.tables.D2cTeamMember.length = 0;
  assert.equal((await listAllSessions(f.mysql, 'employee-a')).total, 1);
  f.tables.D2cSession[0].deletedAt = new Date();
  assert.equal((await listAllSessions(f.mysql, 'employee-a')).total, 0);
  f.tables.D2cSession[0].deletedAt = null;
  f.tables.D2cWorkspace[0].deletedAt = new Date();
  assert.equal((await listAllSessions(f.mysql, 'employee-a')).total, 0);
  assert.equal((await listAllSessions(f.mysql, 'nobody')).total, 0);
});

test('全部会话同时间稳定分页及准确越界计数，空页不读run，查询仅投影轻量字段', async () => {
  const f = fixture();
  for (let n = 1; n <= 25; n++) {
    f.add('s' + n, 'workspace-a', 'succeeded', n);
    Object.assign(f.tables.D2cSession.at(-1)!, {
      id: String(n).padStart(3, '0'),
      updatedAt: new Date('2026-11-01T00:00:00Z'),
      activeRunId: null,
    });
  }
  let runReads = 0;
  let snapshot: unknown;
  for (const [modelName, method] of [
    ['D2cWorkspace', 'findAll'],
    ['D2cSession', 'findAndCountAll'],
    ['D2cRun', 'findAll'],
  ]) {
    const model = f.mysql.models[modelName] as any;
    const original = model[method].bind(model);
    model[method] = async (options: any) => {
      assert.ok(options.transaction?.readSnapshot);
      snapshot ??= options.transaction;
      assert.equal(options.transaction, snapshot);
      assert.equal(options.lock, undefined);
      const allowed = [
        'workspaceId',
        'name',
        'teamId',
        'sessionId',
        'target',
        'activeRunId',
        'createdUserId',
        'creatorName',
        'requestedUserId',
        'updatedAt',
        'runId',
        'status',
      ];
      assert.ok(options.attributes.every((field: string) => allowed.includes(field)));
      if (modelName === 'D2cRun') {
        if (options.group) {
          assert.deepEqual(options.group, ['sessionId', 'requestedUserId']);
          assert.deepEqual(options.attributes, options.group);
        } else {
          runReads++;
          assert.equal(options.limit, 1);
        }
      }
      return original(options);
    };
  }
  const one = await listAllSessions(f.mysql, 'employee-a', 1, 20);
  snapshot = undefined;
  const two = await listAllSessions(f.mysql, 'employee-a', 2, 20);
  assert.equal(one.total, 25);
  assert.equal(two.total, 25);
  assert.equal(one.items.length, 20);
  assert.equal(two.items.length, 5);
  assert.equal(one.items[0].sessionId, 's25');
  assert.equal(two.items.at(-1)!.sessionId, 's1');
  assert.equal(new Set([...one.items, ...two.items].map((row) => row.sessionId)).size, 25);
  snapshot = undefined;
  const empty = await listAllSessions(f.mysql, 'employee-a', 3, 20);
  assert.equal(empty.total, 25);
  assert.deepEqual(empty.items, []);
  assert.equal(runReads, 25);
  for (const [page, size] of [
    [0, 20],
    [1000001, 20],
    [1, 51],
    [1.5, 20],
    [1, 0],
  ])
    await assert.rejects(listAllSessions(f.mysql, 'employee-a', page, size), /分页参数无效/);
});

/** Search is server-side across permitted workspaces and applies before pagination. */
test('global name search is case-insensitive, literal, permission-scoped and paginated', async () => {
  const f = fixture();
  for (let n = 0; n < 25; n++) {
    f.add(
      'match-' + n,
      n % 2 ? 'workspace-team' : 'workspace-a',
      n % 2 ? 'running' : 'succeeded',
      n + 1,
    );
    f.tables.D2cSession.at(-1)!.name = 'Hotel 酒店首页 ' + n;
  }
  f.add('private-match', 'workspace-b', 'running', 30);
  f.tables.D2cSession.at(-1)!.name = 'Hotel 酒店首页 private';
  f.add('literal', 'workspace-a', 'succeeded', 31);
  f.tables.D2cSession.at(-1)!.name = "折扣 100%_\\' 特别页";
  const one = await listAllSessions(f.mysql, 'employee-a', 1, 20, '  hOtEl 酒店  ');
  const two = await listAllSessions(f.mysql, 'employee-a', 2, 20, 'hotel 酒店');
  assert.equal(one.total, 25);
  assert.equal(one.items.length, 20);
  assert.equal(two.items.length, 5);
  assert.equal(new Set([...one.items, ...two.items].map((row) => row.sessionId)).size, 25);
  assert.ok([...one.items, ...two.items].every((row) => row.sessionId !== 'private-match'));
  assert.doesNotMatch(JSON.stringify(one), /PRIVATE_HISTORY|PRIVATE_CONFIG|PRIVATE_SOURCE/);
  const literal = await listAllSessions(f.mysql, 'employee-a', 1, 20, "%_\\'");
  assert.equal(literal.total, 1);
  assert.equal(literal.items[0].sessionId, 'literal');
  assert.equal((await listAllSessions(f.mysql, 'employee-a', 1, 20, '不存在')).total, 0);
  await assert.rejects(
    () => listAllSessions(f.mysql, 'employee-a', 1, 20, 'x'.repeat(101)),
    /搜索内容/,
  );
});

test('作者与实际参与者按会话隔离，忽略重复账号和空记录', async () => {
  const f = fixture();
  f.add('own', 'workspace-a', 'running', 1);
  f.add('other', 'workspace-b', 'running', 2);
  Object.assign(f.tables.D2cSession[0], { createdUserId: 'A', creatorName: '小王' });
  for (const requestedUserId of ['a', 'B', 'b', null])
    f.tables.D2cRun.push({ ...f.tables.D2cRun[0], requestedUserId });
  Object.assign(f.tables.D2cRun[1], { requestedUserId: 'private' });
  const { items } = await listAllSessions(f.mysql, 'employee-a');
  assert.equal(items.length, 1);
  assert.equal(items[0].creatorName, '小王');
  assert.deepEqual(items[0].collaboratorUserIds, ['b']);
});
