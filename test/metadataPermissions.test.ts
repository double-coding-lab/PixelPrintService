import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Sequelize } from 'sequelize';
import Fastify from 'fastify';
import workspaceRoutes from '../src/functions/d2c/workspace';
import sessionRoutes from '../src/functions/d2c/session';
import { createSessionService } from '../src/functions/d2c/session/service';
import { createWorkspaceService } from '../src/functions/d2c/workspace/service';
import { createTeamService } from '../src/functions/d2c/team/service';
import { createFileService } from '../src/functions/d2c/files/service';
import { PUBLIC_TEAM_ID } from '../src/shared/publicTeam';
import { sessionStore } from './helpers/sessionStore';

/** 复用事务与投影替身，仅预置元数据，不访问模板或外部数据库。 */
async function fixture(scope: 'personal' | 'public' | 'team' = 'team') {
  const store = sessionStore();
  for (const row of store.tables.D2cWorkspace) row.entryId = row.workspaceId;
  const teams = createTeamService(store.mysql);
  const { teamId } = await teams.create({ userId: 'team-creator' }, '普通团队');
  for (const userId of ['employee-a', 'session-creator', 'member'])
    await teams.addMember('team-creator', teamId, userId);
  const workspace = store.tables.D2cWorkspace[0];
  Object.assign(workspace, {
    name: '共享工作区',
    creatorName: '工作区创建者',
    teamId: scope === 'team' ? teamId : scope === 'public' ? PUBLIC_TEAM_ID : null,
  });
  store.tables.D2cSession.push({
    sessionId: 'session-a',
    workspaceId: 'workspace-a',
    name: '共享会话',
    target: 'h5',
    createdUserId: 'session-creator',
    creatorName: '会话创建者',
    activeRunId: null,
    fileRevision: 0,
    timelineSeq: 0,
    validationState: { status: 'not_checked' },
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  // 不带资源的失败状态仍允许元数据管理，且工作区摘要不需加载资源。
  workspace.status = 'failed';
  workspace.activeResourceRevisionId = null;
  return {
    ...store,
    teamId,
    teams,
    sessions: createSessionService(store.mysql),
    workspaces: createWorkspaceService(store.mysql, { templateRoot: 'pixelprint' }),
  };
}

/** 明确校验 boolean 能力，避免 undefined 被当作拒绝而掩盖契约缺失。 */
function workspaceCaps(row: {
  isOwner: boolean;
  canRename: boolean;
  canChangeTeam: boolean;
  canDelete: boolean;
}) {
  return [row.isOwner, row.canRename, row.canChangeTeam, row.canDelete];
}

/** 会话 owner 只指自身创建者，上层删除权不使其变为 owner。 */
function sessionCaps(row: { isOwner: boolean; canRename: boolean; canDelete: boolean }) {
  return [row.isOwner, row.canRename, row.canDelete];
}

/** 服务返回稳定分类，无权访问与无管理权限分别返回 404 和 403。 */
function denied(statusCode: number, reason?: string) {
  return (error: unknown) => {
    assert.equal((error as { statusCode: number }).statusCode, statusCode);
    if (reason) assert.equal((error as { reason: string }).reason, reason);
    return true;
  };
}

for (const scope of ['personal', 'public', 'team'] as const) {
  for (const userId of ['employee-a', 'session-creator', 'team-creator', 'member', 'outsider']) {
    test(`${scope}/${userId} 元数据摘要与改名、归属、删除权限矩阵`, async () => {
      const f = await fixture(scope);
      const isWorkspaceCreator = userId === 'employee-a';
      const isSessionCreator = userId === 'session-creator';
      const visible =
        isWorkspaceCreator || scope === 'public' || (scope === 'team' && userId !== 'outsider');
      const upperDelete = isWorkspaceCreator || (scope === 'team' && userId === 'team-creator');
      if (!visible) {
        await assert.rejects(f.workspaces.get(userId, 'workspace-a'), denied(404));
        await assert.rejects(f.sessions.get(userId, 'session-a'), denied(404));
        await assert.rejects(f.sessions.list(userId, 'workspace-a'), denied(404));
        await assert.rejects(f.workspaces.rename(userId, 'workspace-a', '偷改'), denied(404));
        await assert.rejects(
          f.workspaces.setTeam(userId, 'workspace-a', PUBLIC_TEAM_ID),
          denied(404),
        );
        await assert.rejects(f.workspaces.remove(userId, 'workspace-a'), denied(404));
        await assert.rejects(f.sessions.rename(userId, 'session-a', '偷改'), denied(404));
        await assert.rejects(f.sessions.remove(userId, 'session-a'), denied(404));
        const list = await f.workspaces.list(userId);
        assert.ok(!list.items.some((row) => row.workspaceId === 'workspace-a'));
        return;
      }
      const expectedWorkspace = [
        isWorkspaceCreator,
        isWorkspaceCreator,
        isWorkspaceCreator,
        upperDelete,
      ];
      const expectedSession = [isSessionCreator, isSessionCreator, isSessionCreator || upperDelete];
      const detail = await f.workspaces.get(userId, 'workspace-a');
      const listed = (await f.workspaces.list(userId)).items.find(
        (row) => row.workspaceId === 'workspace-a',
      )!;
      assert.deepEqual(workspaceCaps(detail), expectedWorkspace);
      assert.deepEqual(workspaceCaps(listed), expectedWorkspace);
      assert.equal(detail.createdUserId, 'employee-a');
      assert.equal(detail.creatorName, '工作区创建者');
      assert.deepEqual(sessionCaps(listed.latestSession!), expectedSession);
      const session = await f.sessions.get(userId, 'session-a');
      assert.deepEqual(sessionCaps(session), expectedSession);
      assert.equal(session.creatorName, '会话创建者');
      assert.deepEqual(
        sessionCaps((await f.sessions.list(userId, 'workspace-a')).items[0]),
        expectedSession,
      );
      if (isWorkspaceCreator) {
        assert.deepEqual(
          workspaceCaps(await f.workspaces.rename(userId, 'workspace-a', '本人修改')),
          expectedWorkspace,
        );
        assert.deepEqual(
          workspaceCaps(await f.workspaces.setTeam(userId, 'workspace-a', detail.teamId)),
          expectedWorkspace,
        );
      } else {
        await assert.rejects(
          f.workspaces.rename(userId, 'workspace-a', '偷改'),
          denied(403, 'WORKSPACE_OWNER_REQUIRED'),
        );
        await assert.rejects(
          f.workspaces.setTeam(userId, 'workspace-a', null),
          denied(403, 'WORKSPACE_OWNER_REQUIRED'),
        );
      }
      if (isSessionCreator) {
        assert.deepEqual(
          sessionCaps(await f.sessions.rename(userId, 'session-a', '本人修改')),
          expectedSession,
        );
      } else {
        await assert.rejects(
          f.sessions.rename(userId, 'session-a', '偷改'),
          denied(403, 'SESSION_OWNER_REQUIRED'),
        );
      }
      if (isSessionCreator || upperDelete) {
        assert.equal((await f.sessions.remove(userId, 'session-a')).deleted, true);
        assert.ok(f.tables.D2cSession[0].deletedAt);
      } else {
        await assert.rejects(
          f.sessions.remove(userId, 'session-a'),
          denied(403, 'SESSION_DELETE_FORBIDDEN'),
        );
        assert.equal(f.tables.D2cSession[0].deletedAt, undefined);
      }
      if (upperDelete) {
        assert.equal((await f.workspaces.remove(userId, 'workspace-a')).deleted, true);
        assert.ok(f.tables.D2cWorkspace[0].deletedAt);
      } else {
        await assert.rejects(
          f.workspaces.remove(userId, 'workspace-a'),
          denied(403, 'WORKSPACE_DELETE_FORBIDDEN'),
        );
        assert.equal(f.tables.D2cWorkspace[0].deletedAt, undefined);
      }
    });
  }
}

test('旧会话不猜测创建者，公共空间没有管理员，工作区创建者可删除他人及旧会话', async () => {
  for (const scope of ['public', 'team'] as const) {
    for (const userId of ['employee-a', 'team-creator', 'member']) {
      const f = await fixture(scope);
      delete f.tables.D2cSession[0].createdUserId;
      const result = await f.sessions.get(userId, 'session-a');
      const upperDelete =
        userId === 'employee-a' || (scope === 'team' && userId === 'team-creator');
      assert.equal(result.createdUserId, null);
      assert.deepEqual(sessionCaps(result), [false, false, upperDelete]);
      await assert.rejects(
        f.sessions.rename(userId, 'session-a', '不允许猜测'),
        denied(403, 'SESSION_OWNER_REQUIRED'),
      );
      if (upperDelete) await f.sessions.remove(userId, 'session-a');
      else
        await assert.rejects(
          f.sessions.remove(userId, 'session-a'),
          denied(403, 'SESSION_DELETE_FORBIDDEN'),
        );
    }
  }
});

test('大小写及首尾空白沿用 sameUser，保留原创建者字段且不借用成员 role', async () => {
  const f = await fixture();
  f.tables.D2cWorkspace[0].createdUserId = ' EMPLOYEE-A ';
  f.tables.D2cSession[0].createdUserId = ' Session-Creator ';
  f.tables.D2cTeam[0].createdUserId = ' TEAM-CREATOR ';
  f.tables.D2cTeamMember.find((row) => row.userId === 'member')!.role = 'owner';
  const renamed = await f.workspaces.rename(' Employee-A ', 'workspace-a', '合法');
  assert.equal(renamed.createdUserId, ' EMPLOYEE-A ');
  assert.deepEqual(workspaceCaps(renamed), [true, true, true, true]);
  assert.deepEqual(sessionCaps(await f.sessions.rename(' SESSION-CREATOR ', 'session-a', '合法')), [
    true,
    true,
    true,
  ]);
  assert.deepEqual(workspaceCaps(await f.workspaces.get(' TEAM-CREATOR ', 'workspace-a')), [
    false,
    false,
    false,
    true,
  ]);
  assert.deepEqual(workspaceCaps(await f.workspaces.get('member', 'workspace-a')), [
    false,
    false,
    false,
    false,
  ]);
  await assert.rejects(f.workspaces.remove('member', 'workspace-a'), denied(403));
});

test('创建会话立即返回自身创建能力；成员仍可读写文件而不能改名或删除他人会话', async () => {
  const f = await fixture('public');
  f.tables.D2cCredential.push(
    {
      credentialId: 'creator-model',
      ownerUserId: 'employee-a',
      kind: 'model',
      status: 'active',
      revision: 3,
    },
    {
      credentialId: 'member-model',
      ownerUserId: 'member',
      kind: 'model',
      status: 'active',
      revision: 1,
    },
  );
  Object.assign(f.tables.D2cWorkspace[0], {
    status: 'ready',
    activeResourceRevisionId: 'resource-a',
  });
  const created = await f.sessions.create('member', 'workspace-a', { target: 'rn' }, '成员本人');
  assert.equal(created.createdUserId, 'member');
  assert.equal(created.creatorName, '成员本人');
  assert.deepEqual(sessionCaps(created), [true, true, true]);
  assert.equal(
    f.tables.D2cSession.find((row) => row.sessionId === created.sessionId)!.modelCredentialId,
    'member-model',
  );
  const files = createFileService(f.mysql, () => ({ textFileBytes: 100, filesPerSession: 10 }));
  const file = await files.create('member', 'session-a', {
    path: 'Page.tsx',
    content: 'shared',
    baseFileRevision: 0,
  });
  assert.equal((await files.get('member', 'session-a', file.fileId!)).content, 'shared');
  await files.update('member', 'session-a', file.fileId!, 1, 'edited');
  await assert.rejects(f.sessions.rename('member', 'session-a', '偷改'), denied(403));
  await assert.rejects(f.sessions.remove('member', 'session-a'), denied(403));
});

test('能力摘要按请求批量查询团队，列表大小不增加团队查询次数', async () => {
  const f = await fixture();
  for (let index = 1; index <= 20; index++) {
    f.tables.D2cWorkspace.push({ ...f.tables.D2cWorkspace[0], workspaceId: `bulk-${index}` });
    f.tables.D2cSession.push({
      ...f.tables.D2cSession[0],
      sessionId: `bulk-session-${index}`,
      workspaceId: `bulk-${index}`,
    });
  }
  f.queries.splice(0);
  const workspaces = await f.workspaces.list('team-creator', 1, 100);
  assert.equal(workspaces.items.length, 21);
  assert.ok(
    workspaces.items.every(
      (row) => row.canDelete && !row.canRename && row.latestSession?.canDelete,
    ),
  );
  assert.equal(f.queries.filter((query) => query.table === 'D2cTeam').length, 1);
  assert.equal(f.queries.filter((query) => query.table === 'D2cTeamMember').length, 2);
  for (let index = 1; index <= 20; index++)
    f.tables.D2cSession.push({ ...f.tables.D2cSession[0], sessionId: `same-workspace-${index}` });
  f.queries.splice(0);
  const sessions = await f.sessions.list('team-creator', 'workspace-a', 1, 100);
  assert.equal(sessions.items.length, 21);
  assert.ok(sessions.items.every((row) => row.canDelete && !row.canRename));
  assert.equal(f.queries.filter((query) => query.table === 'D2cTeam').length, 2);
  assert.equal(f.queries.filter((query) => query.table === 'D2cTeamMember').length, 2);
});

/** 在实际事务取得锁前模拟已提交的撤权或归属变更。 */
function beforeTransaction(mysql: Sequelize, change: () => void) {
  const original = mysql.transaction.bind(mysql);
  mysql.transaction = ((...args: Parameters<typeof mysql.transaction>) => {
    mysql.transaction = original;
    change();
    return original(...args);
  }) as typeof mysql.transaction;
}

test('读摘要后撤权、改变团队或改为个人，事务必须重查且不泄露私有会话', async () => {
  for (const operation of ['workspaceDelete', 'sessionDelete', 'sessionRename'] as const) {
    for (const change of ['revoke', 'personal', 'public', 'different-team'] as const) {
      const f = await fixture();
      const userId = operation === 'sessionRename' ? 'session-creator' : 'team-creator';
      assert.equal((await f.sessions.get(userId, 'session-a')).canDelete, true);
      if (change === 'different-team') {
        const { teamId } = await f.teams.create({ userId: 'new-team-creator' }, '新团队');
        await f.teams.addMember('new-team-creator', teamId, userId);
      }
      beforeTransaction(f.mysql, () => {
        if (change === 'revoke')
          f.tables.D2cTeamMember = f.tables.D2cTeamMember.filter((row) => row.userId !== userId);
        else
          f.tables.D2cWorkspace[0].teamId =
            change === 'personal'
              ? null
              : change === 'public'
                ? PUBLIC_TEAM_ID
                : f.tables.D2cTeam[1].teamId;
      });
      const action =
        operation === 'workspaceDelete'
          ? () => f.workspaces.remove(userId, 'workspace-a')
          : operation === 'sessionDelete'
            ? () => f.sessions.remove(userId, 'session-a')
            : () => f.sessions.rename(userId, 'session-a', '新名称');
      if (operation === 'sessionRename' && ['public', 'different-team'].includes(change)) {
        assert.equal(((await action()) as { name: string }).name, '新名称');
      } else {
        await assert.rejects(action, denied(['revoke', 'personal'].includes(change) ? 404 : 403));
        assert.equal(f.tables.D2cWorkspace[0].deletedAt, undefined);
        assert.equal(f.tables.D2cSession[0].deletedAt, undefined);
      }
      if (['revoke', 'personal'].includes(change)) {
        await assert.rejects(f.sessions.get(userId, 'session-a'), denied(404));
        await assert.rejects(f.sessions.list(userId, 'workspace-a'), denied(404));
        assert.ok(
          !(await f.workspaces.list(userId)).items.some((row) => row.workspaceId === 'workspace-a'),
        );
      } else if (operation !== 'sessionRename') {
        assert.equal((await f.sessions.get(userId, 'session-a')).canDelete, false);
        assert.equal((await f.workspaces.get(userId, 'workspace-a')).canDelete, false);
      }
    }
  }
});

test('改名在事务锁内复核持久化创建者，不接受之前的 owner 或 capability', async () => {
  const f = await fixture('public');
  assert.equal((await f.workspaces.get('employee-a', 'workspace-a')).canRename, true);
  beforeTransaction(f.mysql, () => {
    f.tables.D2cWorkspace[0].createdUserId = 'other';
  });
  await assert.rejects(f.workspaces.rename('employee-a', 'workspace-a', '偷改'), denied(403));
  assert.equal((await f.sessions.get('session-creator', 'session-a')).canRename, true);
  beforeTransaction(f.mysql, () => {
    f.tables.D2cSession[0].createdUserId = 'other';
  });
  await assert.rejects(f.sessions.rename('session-creator', 'session-a', '偷改'), denied(403));
  assert.equal(f.tables.D2cTimeline.length, 0);
});

test('会话初读后变更创建者或工作区，必须使用锁定行复核权限和关联', async () => {
  for (const change of ['creator', 'workspace'] as const) {
    const f = await fixture();
    const model = f.mysql.models.D2cSession;
    const original = model.findOne.bind(model);
    model.findOne = (async (options: any) => {
      if (options.lock && options.where.sessionId === 'session-a') {
        if (change === 'creator') f.tables.D2cSession[0].createdUserId = 'other';
        else f.tables.D2cSession[0].workspaceId = 'workspace-b';
      }
      return original(options);
    }) as typeof model.findOne;
    await assert.rejects(
      f.sessions.rename('session-creator', 'session-a', '偷改'),
      denied(change === 'creator' ? 403 : 404),
    );
    assert.equal(f.tables.D2cSession[0].name, '共享会话');
    assert.equal(f.tables.D2cTimeline.length, 0);
  }
});

test('工作区HTTP请求伪造能力不能管理公共空间他人资源，服务端授权独立复核', async () => {
  const f = await fixture('public');
  const app = Fastify();
  app.decorateRequest('getUser', async () => ({ userId: 'member' }) as any);
  app.register(workspaceRoutes, {
    prefix: '/api/d2c',
    templateRoot: 'pixelprint',
    environment: 'test',
    workspaceService: f.workspaces,
  });
  const headers = { 'x-requested-with': 'PixelPrint' };
  try {
    const url = '/api/d2c/workspaces/workspace-a';
    const detail = await app.inject(url);
    assert.equal(detail.statusCode, 200);
    assert.deepEqual(workspaceCaps(detail.json().data), [false, false, false, false]);
    for (const request of [
      { method: 'PATCH' as const, url, payload: { name: '偷改', canRename: true, isOwner: true } },
      {
        method: 'PUT' as const,
        url: `${url}/team`,
        payload: { teamId: null, canChangeTeam: true, isOwner: true },
      },
    ])
      assert.equal((await app.inject({ ...request, headers })).statusCode, 422);
    assert.equal(
      (await app.inject({ method: 'PATCH', url, headers, payload: { name: '偷改' } })).statusCode,
      403,
    );
    assert.equal(
      (await app.inject({ method: 'PUT', url: `${url}/team`, headers, payload: { teamId: null } }))
        .statusCode,
      403,
    );
    const deleted = await app.inject({
      method: 'DELETE',
      url,
      headers,
      payload: { canDelete: true, isOwner: true },
    });
    assert.equal(deleted.statusCode, 403);
    assert.equal(deleted.json().data.reason, 'WORKSPACE_DELETE_FORBIDDEN');
    assert.equal(f.tables.D2cWorkspace[0].name, '共享工作区');
    assert.equal(f.tables.D2cWorkspace[0].teamId, PUBLIC_TEAM_ID);
    assert.equal(f.tables.D2cWorkspace[0].deletedAt, undefined);
  } finally {
    await app.close();
  }
});

test('账号成员与访客不能伪造会话能力，公共空间读取和文件协作继续开放', async () => {
  for (const userId of ['member', 'github-123456', 'guest-metadata']) {
    const f = await fixture('public');
    const app = Fastify();
    app.decorateRequest('getUser', async () => ({ userId }) as any);
    app.decorate(
      'logging',
      Object.assign(() => {}, { info() {}, warn() {}, error() {} }),
    );
    app.register(sessionRoutes, {
      prefix: '/api/d2c',
      worker: false,
      sessionService: f.sessions,
      fileService: createFileService(f.mysql, () => ({ textFileBytes: 100, filesPerSession: 10 })),
    });
    const headers = { 'x-requested-with': 'PixelPrint' };
    const url = '/api/d2c/sessions/session-a';
    try {
      const detail = await app.inject(url);
      assert.equal(detail.statusCode, 200);
      assert.deepEqual(sessionCaps(detail.json().data), [false, false, false]);
      const renamed = await app.inject({
        method: 'PATCH',
        url,
        headers,
        payload: {
          name: '偷改',
          canRename: true,
          canDelete: true,
          isOwner: true,
          createdUserId: userId,
        },
      });
      assert.equal(renamed.statusCode, 403);
      assert.equal(renamed.json().data.reason, 'SESSION_OWNER_REQUIRED');
      const deleted = await app.inject({
        method: 'DELETE',
        url,
        headers,
        payload: { canDelete: true, isOwner: true },
      });
      assert.equal(deleted.statusCode, 403);
      assert.equal(deleted.json().data.reason, 'SESSION_DELETE_FORBIDDEN');
      const file = await app.inject({
        method: 'POST',
        url: `${url}/files`,
        headers,
        payload: { path: 'Shared.tsx', content: 'shared', baseFileRevision: 0 },
      });
      assert.equal(file.statusCode, 201, file.body);
      assert.equal(f.tables.D2cSession[0].name, '共享会话');
      assert.equal(f.tables.D2cSession[0].deletedAt, undefined);
      assert.equal(
        f.tables.D2cTeamMember.some((row) => row.userId === userId),
        userId === 'member',
      );
    } finally {
      await app.close();
    }
  }
});

test('管理员可删除有未结束任务的会话，整工作区仍受运行门禁', async () => {
  for (const status of ['preparing', 'updating']) {
    const f = await fixture();
    f.tables.D2cWorkspace[0].status = status;
    await assert.rejects(
      f.workspaces.remove('team-creator', 'workspace-a'),
      denied(409, 'WORKSPACE_BUSY'),
    );
  }
  for (const status of [
    'queued',
    'running',
    'stopping',
    'waiting_input',
    'paused',
    'interrupted',
  ]) {
    const f = await fixture();
    f.tables.D2cRun.push({ runId: 'unfinished', sessionId: 'session-a', status });
    await assert.rejects(
      f.workspaces.remove('team-creator', 'workspace-a'),
      denied(409, 'UNSETTLED_RUNS'),
    );
    await assert.rejects(
      f.sessions.remove('member', 'session-a'),
      denied(403, 'SESSION_DELETE_FORBIDDEN'),
    );
    assert.equal(f.tables.D2cRun[0].status, status);
    assert.equal(f.tables.D2cSession[0].deletedAt, undefined);
    await f.sessions.remove('team-creator', 'session-a');
    assert.equal(f.tables.D2cWorkspace[0].deletedAt, undefined);
    assert.ok(f.tables.D2cSession[0].deletedAt);
    assert.equal(f.tables.D2cRun[0].status, 'cancelled');
  }
  const deletedChild = await fixture();
  deletedChild.tables.D2cSession[0].deletedAt = new Date();
  deletedChild.tables.D2cRun.push({
    runId: 'hidden-active',
    sessionId: 'session-a',
    status: 'waiting_input',
  });
  await assert.rejects(
    deletedChild.workspaces.remove('team-creator', 'workspace-a'),
    denied(409, 'UNSETTLED_RUNS'),
  );
  const f = await fixture();
  f.tables.D2cSession[0].activeRunId = 'orphan';
  await assert.rejects(
    f.workspaces.remove('team-creator', 'workspace-a'),
    denied(409, 'UNSETTLED_RUNS'),
  );
  await f.sessions.remove('team-creator', 'session-a');
  assert.equal(f.tables.D2cSession[0].activeRunId, null);
  f.tables.D2cFile.push({ fileId: 'history', sessionId: 'session-a', content: 'preserved' });
  f.tables.D2cTimeline.push({ entryId: 'history', sessionId: 'session-a' });
  f.tables.D2cRun.push({ runId: 'done', sessionId: 'session-a', status: 'succeeded' });
  await f.workspaces.remove('team-creator', 'workspace-a');
  assert.ok(f.tables.D2cWorkspace[0].deletedAt);
  assert.ok(f.tables.D2cSession[0].deletedAt);
  assert.equal(f.tables.D2cFile[0].content, 'preserved');
  assert.equal(f.tables.D2cTimeline.length, 1);
  assert.equal(f.tables.D2cRun.length, 1);
});

test('CLI 工作区可由创建者转入已加入的团队或转回个人，原会话随归属可见', async () => {
  const f = await fixture('personal');
  const id = `cli-${'b'.repeat(40)}-0`;
  f.tables.D2cWorkspace[0].workspaceId = id;
  f.tables.D2cSession[0].workspaceId = id;
  const other = await f.teams.create({ userId: 'outsider' }, '其他团队');
  await assert.rejects(f.workspaces.setTeam('employee-a', id, other.teamId!), denied(404));
  await assert.rejects(f.sessions.get('member', 'session-a'), denied(404));
  const shared = await f.workspaces.setTeam('employee-a', id, f.teamId!);
  assert.equal(shared.teamId, f.teamId);
  assert.equal((await f.sessions.get('member', 'session-a')).workspaceId, id);
  assert.equal((await f.workspaces.get('member', id)).canChangeTeam, false);
  await assert.rejects(f.workspaces.setTeam('member', id, null), denied(403));
  await assert.rejects(
    f.workspaces.remove('team-creator', id),
    denied(403, 'CLI_WORKSPACE_PROTECTED'),
  );
  const personal = await f.workspaces.setTeam('employee-a', id, null);
  assert.equal(personal.teamId, null);
  await assert.rejects(f.sessions.get('member', 'session-a'), denied(404));
});

test('个人CLI工作区只隐藏删除入口，仍可删除其中本人或旧会话', async () => {
  const f = await fixture('personal');
  const id = `cli-${'a'.repeat(40)}-0`;
  f.tables.D2cWorkspace[0].workspaceId = id;
  f.tables.D2cSession[0].workspaceId = id;
  f.tables.D2cSession[0].createdUserId = null;
  const workspace = await f.workspaces.get('employee-a', id);
  assert.equal(workspace.canDelete, false);
  assert.equal(workspace.canChangeTeam, true);
  await assert.rejects(
    f.workspaces.remove('employee-a', id),
    (error: any) => error.reason === 'CLI_WORKSPACE_PROTECTED',
  );
  const session = await f.sessions.get('employee-a', 'session-a');
  assert.equal(session.canDelete, true);
  await f.sessions.remove('employee-a', 'session-a');
  assert.ok(f.tables.D2cSession[0].deletedAt);
  assert.equal(f.tables.D2cWorkspace[0].deletedAt, undefined);
});
