import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { deliverCreatorReminder } from '../src/functions/d2c/team/creatorReminder';
import test from 'node:test';
import { Op, type Sequelize } from 'sequelize';
import { createTeamService } from '../src/functions/d2c/team/service';
import {
  normalizeUserId,
  requireTeamMember,
  visibleWorkspaceWhere,
} from '../src/functions/d2c/team/access';
import { ownedSession, ownedWorkspace } from '../src/functions/d2c/session/access';
import { createWorkspaceService } from '../src/functions/d2c/workspace/service';
import type { ResourceBundle } from '../src/functions/d2c/workspace/resources';
import { matchesSqlExpression } from './helpers/sqlExpression';

type Row = Record<string, any>;

/** 专用于团队/工作区授权的内存替身；模拟唯一约束、投影、串行事务与回滚，不访问 DB。 */
function fixture() {
  const tables: Record<string, Row[]> = Object.fromEntries(
    [
      'D2cTeam',
      'D2cTeamMember',
      'D2cTeamJoinRequest',
      'D2cWorkspace',
      'D2cSession',
      'D2cWorkspaceRevision',
      'D2cRun',
    ].map((name) => [name, []]),
  );
  const queries: Array<{ table: string; options: Row }> = [];
  const locks: string[] = [];
  let tail = Promise.resolve();
  let fail = '';
  let beforeTransaction: (() => void) | undefined;
  let duringSave: (() => Promise<void>) | undefined;
  /** 仅支持本组权限 where 使用的等值、OR、AND 和 IN。 */
  function matches(row: Row, where: Row = {}): boolean {
    const expression = matchesSqlExpression(row, where);
    if (expression !== undefined) return expression;
    return Reflect.ownKeys(where).every((key) => {
      const value = where[key as string];
      if (key === Op.or) return value.some((part: Row) => matches(row, part));
      if (key === Op.and) return value.every((part: Row) => matches(row, part));
      if (value && typeof value === 'object' && Op.in in value)
        return value[Op.in].includes(row[key as string]);
      if (value && typeof value === 'object' && Op.notIn in value)
        return !value[Op.notIn].includes(row[key as string]);
      return row[key as string] === value;
    });
  }
  /** 读取投影必须真实移除未选字段，防止 teamId 被漏选而测试仍通过。 */
  function instance(table: string, row: Row, options: Row = {}) {
    const attrs = options.attributes;
    const values = Array.isArray(attrs)
      ? Object.fromEntries(attrs.map((field) => [field, row[field]]))
      : { ...row };
    for (const field of attrs?.exclude ?? []) delete values[field];
    return Object.assign(structuredClone(values), {
      async update(changes: Row, opts: Row) {
        assert.ok(opts.transaction);
        if (fail === table) {
          fail = '';
          throw new Error('offline failure');
        }
        Object.assign(row, structuredClone(changes));
        Object.assign(this, structuredClone(changes));
        return this;
      },
      async destroy(opts: Row) {
        assert.ok(opts.transaction);
        if (fail === table) {
          fail = '';
          throw new Error('offline failure');
        }
        if (['D2cWorkspace', 'D2cSession'].includes(table)) row.deletedAt = new Date();
        else tables[table].splice(tables[table].indexOf(row), 1);
      },
    });
  }
  /** 业务创建后的模型操作保留事务要求及团队成员复合唯一键。 */
  function model(table: string) {
    /** 模拟 paranoid 工作区查询。 */
    function selected(options: Row) {
      return tables[table].filter(
        (row) => (options.paranoid === false || !row.deletedAt) && matches(row, options.where),
      );
    }
    return {
      async create(values: Row, options: Row) {
        assert.ok(options.transaction);
        if (fail === table) {
          fail = '';
          throw new Error('offline failure');
        }
        if (table === 'D2cTeamMember')
          assert.ok(
            !tables[table].some(
              (row) => row.teamId === values.teamId && row.userId === values.userId,
            ),
          );
        const row = {
          id: String(tables[table].length + 1),
          createdAt: new Date(),
          updatedAt: new Date(),
          ...structuredClone(values),
        };
        tables[table].push(row);
        return instance(table, row);
      },
      async findOne(options: Row) {
        queries.push({ table, options });
        if (options.lock) {
          assert.ok(options.transaction);
          assert.equal(options.lock, 'UPDATE');
          locks.push(table);
        }
        const row = selected(options)[0];
        return row ? instance(table, row, options) : null;
      },
      async findAll(options: Row) {
        queries.push({ table, options });
        const rows = selected(options);
        if (table === 'D2cWorkspace' && options.order)
          rows.sort((a, b) => {
            for (const [key, direction] of options.order) {
              if (a[key] < b[key]) return direction === 'DESC' ? 1 : -1;
              if (a[key] > b[key]) return direction === 'DESC' ? -1 : 1;
            }
            return 0;
          });
        return rows
          .slice(
            options.offset ?? 0,
            options.limit === undefined ? undefined : (options.offset ?? 0) + options.limit,
          )
          .map((row) => instance(table, row, options));
      },
      async findAndCountAll(options: Row) {
        const rows = selected(options);
        return {
          rows: rows
            .slice(options.offset, options.offset + options.limit)
            .map((row) => instance(table, row)),
          count: rows.length,
        };
      },
      async count(options: Row) {
        return selected(options).length;
      },
      async max(field: string, options: Row) {
        const values = selected(options).map((row) => Number(row[field]));
        return values.length ? Math.max(...values) : null;
      },
      async update(values: Row, options: Row) {
        assert.ok(options.transaction);
        for (const row of selected(options)) Object.assign(row, structuredClone(values));
      },
      async destroy(options: Row) {
        assert.ok(options.transaction);
        const rows = selected(options);
        for (const row of rows) await instance(table, row).destroy(options);
        return rows.length;
      },
    };
  }
  const mysql = {
    models: Object.fromEntries(Object.keys(tables).map((table) => [table, model(table)])),
    async transaction<T>(callback: (transaction: Row) => Promise<T>) {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      beforeTransaction?.();
      beforeTransaction = undefined;
      const backup = structuredClone(tables);
      try {
        return await callback({ LOCK: { UPDATE: 'UPDATE' } });
      } catch (error) {
        for (const table of Object.keys(tables)) tables[table] = backup[table];
        throw error;
      } finally {
        release();
      }
    },
  } as unknown as Sequelize;
  const bundles = new Map<string, ResourceBundle>();
  const workspace = createWorkspaceService(mysql, {
    templateRoot: 'pixelprint',
    resourceStore: {
      async save(bundle, context) {
        bundles.set(context.resourceRevisionId, structuredClone(bundle));
        await duringSave?.();
        return { objectId: context.resourceRevisionId };
      },
      async load(locator) {
        return structuredClone(bundles.get(locator.objectId as string)!);
      },
    },
  });
  /** 预置就绪或失败工作区，省略资源读取以聚焦权限。 */
  function seedWorkspace(id: string, owner: string, teamId: string | null) {
    tables.D2cWorkspace.push({
      workspaceId: id,
      createdAt: new Date(Date.UTC(2026, 10, 20) - tables.D2cWorkspace.length * 1000),
      name: id,
      createdUserId: owner,
      creatorName: null,
      teamId,
      status: 'failed',
      activeResourceRevisionId: null,
      configRevision: 0,
    });
    tables.D2cSession.push({ sessionId: `session-${id}`, workspaceId: id, activeRunId: null });
  }
  return {
    mysql,
    tables,
    queries,
    locks,
    workspace,
    team: createTeamService(mysql),
    seedWorkspace,
    failNext: (table: string) => {
      fail = table;
    },
    beforeTransaction: (fn: () => void) => {
      beforeTransaction = fn;
    },
    onSave: (fn: () => Promise<void>) => {
      duringSave = fn;
    },
  };
}

/** 断言公开契约的稳定错误码。 */
function reason(value: string) {
  return (error: unknown) => {
    assert.equal((error as { reason: string }).reason, value);
    return true;
  };
}

test('团队创建原子保存 owner，userId 大小写归一，普通成员可幂等添加，移除仅限创建者', async () => {
  const f = fixture();
  const team = await f.team.create({ userId: ' Owner-A ', name: '创建人' }, ' 团队 A ');
  assert.deepEqual(team, {
    teamId: team.teamId,
    name: '团队 A',
    createdUserId: 'owner-a',
    creatorName: '创建人',
    isOwner: true,
    memberCount: 1,
  });
  const id = team.teamId;
  await Promise.all([
    f.team.addMember('OWNER-A', id, ' Member-B '),
    f.team.addMember('owner-a', id, 'member-b'),
  ]);
  assert.deepEqual((await f.team.get('MEMBER-B', id)).members, [
    { userId: 'owner-a', role: 'owner' },
    { userId: 'member-b', role: 'member' },
  ]);
  assert.equal((await f.team.get('member-b', id)).isOwner, false);
  assert.equal((await f.team.list('MEMBER-B')).total, 2);
  assert.equal((await f.team.list('outsider')).total, 1);
  await Promise.all([
    f.team.addMember('MEMBER-B', id, ' Member-C '),
    f.team.addMember('member-b', id, 'member-c'),
  ]);
  const invited = await f.team.get('member-c', id);
  assert.equal(invited.isOwner, false);
  assert.equal(invited.members.filter((member) => member.userId === 'member-c').length, 1);
  await assert.rejects(
    f.team.removeMember('member-b', id, 'member-c'),
    reason('TEAM_OWNER_REQUIRED'),
  );
  await assert.rejects(f.team.addMember('outsider', id, 'other'), reason('TEAM_NOT_FOUND'));
  await assert.rejects(
    f.team.removeMember('owner-a', id, ' OWNER-A '),
    reason('TEAM_OWNER_CANNOT_BE_REMOVED'),
  );
  assert.equal((await f.team.get('owner-a', id)).memberCount, 3);
  await f.team.removeMember('owner-a', id, 'member-b');
  await assert.rejects(f.team.addMember('member-b', id, 'other'), reason('TEAM_NOT_FOUND'));
  f.failNext('D2cTeamMember');
  await assert.rejects(f.team.create({ userId: 'owner-a' }, '失败团队'));
  assert.equal(f.tables.D2cTeam.length, 1, '成员创建失败应回滚团队');
  assert.equal(normalizeUserId(' Member-B '), 'member-b');
  for (const invalid of ['', 'a/b', '用户', 'a\nb']) assert.throws(() => normalizeUserId(invalid));
});

test('团队内共同访问会话，移除立即失权；退出团队的工作区创建者保留访问', async () => {
  const f = fixture();
  const { teamId } = await f.team.create({ userId: 'owner' }, '团队');
  await f.team.addMember('owner', teamId, 'member');
  f.seedWorkspace('team', 'owner', teamId);
  f.seedWorkspace('mine', 'member', teamId);
  assert.equal(
    (await ownedSession(f.mysql, 'MEMBER', 'session-team', undefined, 'read')).workspace.teamId,
    teamId,
  );
  await f.mysql.transaction(async (tx) => {
    await ownedSession(f.mysql, 'member', 'session-team', tx);
  });
  assert.deepEqual(f.locks.slice(-4), ['D2cWorkspace', 'D2cTeam', 'D2cTeamMember', 'D2cSession']);
  await assert.rejects(ownedWorkspace(f.mysql, 'outsider', 'team'), reason('WORKSPACE_NOT_FOUND'));
  await f.team.removeMember('owner', teamId, 'MEMBER');
  await assert.rejects(
    ownedSession(f.mysql, 'member', 'session-team', undefined, 'read'),
    reason('WORKSPACE_NOT_FOUND'),
  );
  await assert.rejects(requireTeamMember(f.mysql, 'member', teamId), reason('TEAM_NOT_FOUND'));
  assert.equal((await ownedWorkspace(f.mysql, 'member', 'mine')).workspaceId, 'mine');
  assert.equal((await f.workspace.get('member', 'mine')).isOwner, true);
  await f.workspace.setTeam('member', 'mine', null);
  assert.equal(f.tables.D2cWorkspace[1].teamId, null);
});

test('个人工作区隔离，旧个人模型无需团队模型，read 投影必须含 teamId', async () => {
  const f = fixture();
  f.seedWorkspace('private', 'Mixed-Owner', null);
  delete f.mysql.models.D2cTeam;
  delete f.mysql.models.D2cTeamMember;
  assert.equal(
    (await ownedWorkspace(f.mysql, 'mixed-owner', 'private', undefined, 'read')).createdUserId,
    'Mixed-Owner',
  );
  await assert.rejects(ownedWorkspace(f.mysql, 'other', 'private'), reason('WORKSPACE_NOT_FOUND'));
  await assert.rejects(
    ownedSession(f.mysql, 'other', 'session-private'),
    reason('WORKSPACE_NOT_FOUND'),
  );
  assert.ok(!f.queries.some((query) => query.table.startsWith('D2cTeam')));
  const read = f.queries.find(
    (query) => query.table === 'D2cWorkspace' && query.options.attributes,
  );
  assert.ok(read?.options.attributes.includes('teamId'));
});

test('工作区列表默认可访问、personal 仅本人个人、teamId 先校验 membership', async () => {
  const f = fixture();
  const { teamId } = await f.team.create({ userId: 'owner' }, '团队');
  await f.team.addMember('owner', teamId, 'member');
  f.seedWorkspace('shared', 'owner', teamId);
  f.seedWorkspace('personal', 'member', null);
  f.seedWorkspace('other-personal', 'owner', null);
  f.seedWorkspace('creator-keeps', 'member', 'other-team');
  assert.deepEqual(
    (await f.workspace.list('member')).items.map((row) => row.workspaceId),
    ['shared', 'personal', 'creator-keeps'],
  );
  assert.deepEqual(
    (await f.workspace.list('member', 1, 20, { scope: 'personal' })).items.map(
      (row) => row.workspaceId,
    ),
    ['personal'],
  );
  assert.deepEqual(
    (await f.workspace.list('member', 1, 20, { teamId })).items.map((row) => row.workspaceId),
    ['shared'],
  );
  await assert.rejects(f.workspace.list('outsider', 1, 20, { teamId }), reason('TEAM_NOT_FOUND'));
  await assert.rejects(
    visibleWorkspaceWhere(f.mysql, 'member', { teamId, scope: 'personal' }),
    reason('INVALID_SCOPE'),
  );
  await f.team.removeMember('owner', teamId, 'member');
  assert.deepEqual(
    (await f.workspace.list('member')).items.map((row) => row.workspaceId),
    ['personal', 'creator-keeps'],
  );
});

test('历史大小写账号的个人工作区与详情一致，空团队归属可列出且分页总数正确', async () => {
  const f = fixture();
  f.seedWorkspace('legacy-upper', 'TR00123', null);
  f.seedWorkspace('legacy-mixed', 'Tr00123', '');
  f.seedWorkspace('legacy-spaces', ' TR00123 ', null);
  f.seedWorkspace('current', 'tr00123', null);
  f.seedWorkspace('shared-owned', 'TR00123', 'team-other');
  f.seedWorkspace('someone-else', 'tr00999', null);
  for (const userId of ['tr00123', 'TR00123']) {
    const first = await f.workspace.list(userId, 1, 2, { scope: 'personal' });
    const second = await f.workspace.list(userId, 2, 2, { scope: 'personal' });
    assert.equal(first.total, 4);
    assert.equal(second.total, 4);
    assert.deepEqual(
      [...first.items, ...second.items].map((row) => row.workspaceId),
      ['legacy-upper', 'legacy-mixed', 'legacy-spaces', 'current'],
    );
    assert.ok([...first.items, ...second.items].every((row) => row.teamId === null && row.isOwner));
    for (const id of ['legacy-upper', 'legacy-mixed', 'legacy-spaces']) {
      assert.equal((await ownedWorkspace(f.mysql, userId, id)).workspaceId, id);
    }
    assert.equal((await f.workspace.list(userId)).total, 5);
  }
  assert.equal(f.tables.D2cWorkspace[0].createdUserId, 'TR00123');
  assert.equal(f.tables.D2cWorkspace[1].teamId, '');
  delete f.mysql.models.D2cTeam;
  delete f.mysql.models.D2cTeamMember;
  assert.equal((await f.workspace.list('tr00123')).total, 5);
  assert.equal((await f.workspace.list('tr00999', 1, 20, { scope: 'personal' })).total, 1);
});

test('团队成员可读写配置，元数据修改及删除不能借用共享编辑权', async () => {
  const f = fixture();
  const { teamId } = await f.team.create({ userId: 'owner' }, '团队');
  await f.team.addMember('owner', teamId, 'member');
  const row = await f.workspace.create({ userId: 'owner', name: '原创建者' }, '共享', teamId);
  const id = row.workspaceId!;
  assert.equal(row.teamId, teamId);
  assert.equal(row.isOwner, true);
  assert.equal((await f.workspace.get('member', id)).isOwner, false);
  assert.deepEqual(
    (({ canRename, canChangeTeam, canDelete }) => ({ canRename, canChangeTeam, canDelete }))(row),
    { canRename: true, canChangeTeam: true, canDelete: true },
  );
  await assert.rejects(
    f.workspace.rename('member', id, '共同修改'),
    reason('WORKSPACE_OWNER_REQUIRED'),
  );
  const renamed = await f.workspace.rename('owner', id, '创建者修改');
  assert.equal(renamed.name, '创建者修改');
  assert.equal(renamed.createdUserId, 'owner');
  assert.equal(renamed.creatorName, '原创建者');
  const config = await f.workspace.getConfig('member', id);
  const saved = await f.workspace.saveConfig('member', id, config.configRevision, config.configs);
  assert.equal(saved.configRevision, 2);
  await f.workspace.resetConfig('member', id, 2, 'h5');
  await assert.rejects(f.workspace.setTeam('member', id, null), reason('WORKSPACE_OWNER_REQUIRED'));
  await assert.rejects(f.workspace.rename('outsider', id, '偷改'), reason('WORKSPACE_NOT_FOUND'));
  await assert.rejects(f.workspace.remove('member', id), reason('WORKSPACE_DELETE_FORBIDDEN'));
  await f.workspace.remove('owner', id);
  await assert.rejects(f.workspace.get('owner', id), reason('WORKSPACE_NOT_FOUND'));
});

test('工作区摘要入口含一致能力，模板检查保持原资源契约', async () => {
  const f = fixture();
  const { teamId } = await f.team.create({ userId: 'team-owner' }, '团队');
  await f.team.addMember('team-owner', teamId, 'creator');
  await f.team.addMember('team-owner', teamId, 'member');
  const created = await f.workspace.create(
    { userId: 'creator', name: '原创建者' },
    '工作区',
    teamId,
  );
  const id = created.workspaceId!;
  for (const userId of ['creator', 'team-owner', 'member']) {
    const expected = {
      isOwner: userId === 'creator',
      canRename: userId === 'creator',
      canChangeTeam: userId === 'creator',
      canDelete: userId !== 'member',
    };
    const detail = await f.workspace.get(userId, id);
    const listed = (await f.workspace.list(userId)).items[0];
    const update = await f.workspace.getTemplateUpdate(userId, id);
    for (const row of [detail, listed]) {
      for (const [key, value] of Object.entries(expected))
        assert.equal(row[key as keyof typeof expected], value, `${userId}/${key}`);
    }
    assert.deepEqual(update.current, created.resource);
  }
  for (const row of [
    created,
    await f.workspace.rename('creator', id, '新名字'),
    await f.workspace.setTeam('creator', id, null),
    await f.workspace.setTeam('creator', id, teamId),
    await f.workspace.updateTemplate(
      'creator',
      id,
      created.activeResourceRevisionId!,
      created.resource!.bundleHash!,
    ),
  ]) {
    assert.equal(row.isOwner, true);
    assert.equal(row.canRename, true);
    assert.equal(row.canChangeTeam, true);
    assert.equal(row.canDelete, true);
    assert.equal(row.createdUserId, 'creator');
    assert.equal(row.creatorName, '原创建者');
  }
});

test('分享调整验证目标团队且保留原创建者，在事务内复查 owner 和 membership', async () => {
  const f = fixture();
  const { teamId } = await f.team.create({ userId: 'team-owner' }, '团队');
  await f.team.addMember('team-owner', teamId, 'creator');
  f.seedWorkspace('personal', 'creator', null);
  await assert.rejects(
    f.workspace.setTeam('creator', 'personal', 'missing'),
    reason('TEAM_NOT_FOUND'),
  );
  assert.equal(f.tables.D2cWorkspace[0].teamId, null);
  f.beforeTransaction(() => {
    f.tables.D2cTeamMember = f.tables.D2cTeamMember.filter((row) => row.userId !== 'creator');
  });
  await assert.rejects(
    f.workspace.setTeam('creator', 'personal', teamId),
    reason('TEAM_NOT_FOUND'),
  );
  assert.equal(f.tables.D2cWorkspace[0].teamId, null);
  await f.team.addMember('team-owner', teamId, 'creator');
  const shared = await f.workspace.setTeam('CREATOR', 'personal', teamId);
  assert.equal(shared.createdUserId, 'creator');
  assert.equal(shared.teamId, teamId);
  assert.equal(shared.isOwner, true);
  f.beforeTransaction(() => {
    f.tables.D2cWorkspace[0].createdUserId = 'other';
  });
  await assert.rejects(
    f.workspace.setTeam('creator', 'personal', null),
    reason('WORKSPACE_OWNER_REQUIRED'),
  );
  assert.equal(f.tables.D2cWorkspace[0].teamId, teamId);
});

test('分享写入后的 membership 复查失败应整体回滚', async () => {
  const f = fixture();
  const { teamId } = await f.team.create({ userId: 'owner' }, '团队');
  f.seedWorkspace('personal', 'owner', null);
  const model = f.mysql.models.D2cTeamMember;
  const original = model.findOne.bind(model);
  let checks = 0;
  model.findOne = (async (...args: unknown[]) => {
    if (++checks === 3) return null;
    return original(...(args as Parameters<typeof original>));
  }) as typeof model.findOne;
  await assert.rejects(f.workspace.setTeam('owner', 'personal', teamId), reason('TEAM_NOT_FOUND'));
  assert.equal(f.tables.D2cWorkspace[0].teamId, null);
});

test('团队创建与权限撤销竞态在资源上传后复查，失败不能激活新资源', async () => {
  const f = fixture();
  const { teamId } = await f.team.create({ userId: 'owner' }, '团队');
  await f.team.addMember('owner', teamId, 'member');
  await assert.rejects(
    f.workspace.create({ userId: 'outsider' }, '越权', teamId),
    reason('TEAM_NOT_FOUND'),
  );
  assert.equal(f.tables.D2cWorkspace.length, 0);
  f.onSave(async () => {
    await f.team.removeMember('owner', teamId, 'member');
  });
  await assert.rejects(
    f.workspace.create({ userId: 'member' }, '上传期间退出', teamId),
    reason('TEAM_NOT_FOUND'),
  );
  assert.equal(f.tables.D2cWorkspace[0].status, 'failed');
  assert.equal(f.tables.D2cWorkspace[0].activeResourceRevisionId, null);
  assert.equal(f.tables.D2cWorkspaceRevision[0].status, 'failed');
});

test('共享 sessionStore 支持团队服务、复合唯一键和团队会话锁序，个人 case 保持可用', async () => {
  const { sessionStore } = await import('./helpers/sessionStore');
  const f = sessionStore();
  const team = createTeamService(f.mysql);
  const { teamId } = await team.create({ userId: 'employee-a' }, '共享替身');
  await team.addMember('employee-a', teamId, 'employee-b');
  f.tables.D2cWorkspace[0].teamId = teamId;
  f.tables.D2cSession.push({ sessionId: 'team-session', workspaceId: 'workspace-a' });
  await f.mysql.transaction(async (tx) => {
    const result = await ownedSession(f.mysql, 'employee-b', 'team-session', tx);
    assert.equal(result.workspace.teamId, teamId);
    await result.session.update({ name: '团队编辑' }, { transaction: tx });
  });
  await assert.rejects(
    f.mysql.transaction(async (tx) => {
      await requireTeamMember(f.mysql, 'employee-a', teamId, tx);
      await f.mysql.models.D2cTeamMember.create(
        { teamId, userId: 'employee-b' },
        { transaction: tx },
      );
    }),
  );
  assert.equal(f.tables.D2cTeamMember.length, 2);
  await team.removeMember('employee-a', teamId, 'employee-b');
  await assert.rejects(
    ownedSession(f.mysql, 'employee-b', 'team-session'),
    reason('WORKSPACE_NOT_FOUND'),
  );
  assert.equal((await ownedWorkspace(f.mysql, 'employee-b', 'workspace-b')).teamId, null);
  await assert.rejects(
    f.mysql.transaction(async (tx) => {
      await f.mysql.models.D2cTeamMember.create(
        { teamId, userId: 'without-team-lock' },
        { transaction: tx },
      );
    }),
  );
});

test('团队只读快照不获取 UPDATE 锁，团队模型故障映射为 SessionError 并保留稳定分类', async () => {
  const { SessionError } = await import('../src/functions/d2c/session/access');
  const f = fixture();
  const { teamId } = await f.team.create({ userId: 'owner' }, '团队');
  await f.team.addMember('owner', teamId, 'member');
  f.seedWorkspace('shared', 'owner', teamId);
  f.queries.splice(0);
  f.locks.splice(0);
  await f.mysql.transaction(async (tx) => {
    await ownedSession(f.mysql, 'member', 'session-shared', tx, 'read');
  });
  assert.equal(f.locks.length, 0);
  for (const query of f.queries) assert.equal(query.options.lock, undefined);
  assert.ok(f.queries.some((query) => query.table === 'D2cTeamMember'));
  delete f.mysql.models.D2cTeam;
  await assert.rejects(ownedWorkspace(f.mysql, 'member', 'shared'), (error: unknown) => {
    assert.ok(error instanceof SessionError);
    assert.equal(error.statusCode, 503);
    assert.equal(error.reason, 'TEAM_MODELS_UNAVAILABLE');
    return true;
  });
});

test('团队改名及删除仅创建者可操作，公共空间不可管理', async () => {
  const f = fixture();
  const { teamId } = await f.team.create({ userId: 'owner' }, '原名');
  await f.team.addMember('owner', teamId, 'member');
  const renamed = await f.team.rename('OWNER', teamId, ' 新名 ');
  assert.equal(renamed.name, '新名');
  assert.equal(renamed.memberCount, 2);
  for (const actor of ['member', 'outsider']) {
    const expected = actor === 'member' ? 'TEAM_OWNER_REQUIRED' : 'TEAM_NOT_FOUND';
    await assert.rejects(f.team.rename(actor, teamId, '伪造'), reason(expected));
    await assert.rejects(f.team.remove(actor, teamId), reason(expected));
  }
  for (const name of ['', 'x'.repeat(201), '非法\n名称'])
    await assert.rejects(f.team.rename('owner', teamId, name), reason('INVALID_TEAM_NAME'));
  await assert.rejects(
    f.team.rename('owner', 'pixelprint-public', '新名'),
    reason('PUBLIC_TEAM_MANAGED'),
  );
  await assert.rejects(f.team.remove('owner', 'pixelprint-public'), reason('PUBLIC_TEAM_MANAGED'));
  assert.equal(f.tables.D2cTeam[0].name, '新名');
  await f.team.remove('owner', teamId);
  assert.equal(f.tables.D2cTeam.length, 0);
  assert.equal(f.tables.D2cTeamMember.length, 0);
  assert.ok(f.locks.includes('D2cTeam'));
});

test('关联工作区含软删除数据时禁止删团队，失败写入原子回滚', async () => {
  const f = fixture();
  const { teamId } = await f.team.create({ userId: 'owner' }, '原名');
  f.seedWorkspace('shared', 'owner', teamId);
  for (const deletedAt of [null, new Date()]) {
    f.tables.D2cWorkspace[0].deletedAt = deletedAt;
    await assert.rejects(f.team.remove('owner', teamId), reason('TEAM_HAS_WORKSPACES'));
    assert.equal(f.tables.D2cTeam.length, 1);
    assert.equal(f.tables.D2cTeamMember.length, 1);
    assert.equal(f.tables.D2cSession.length, 1);
  }
  f.tables.D2cWorkspace[0].teamId = null;
  f.failNext('D2cTeam');
  await assert.rejects(f.team.rename('owner', teamId, '失败名称'), /offline failure/);
  assert.equal(f.tables.D2cTeam[0].name, '原名');
  f.failNext('D2cTeam');
  await assert.rejects(f.team.remove('owner', teamId), /offline failure/);
  assert.equal(f.tables.D2cTeamMember.length, 1, '删除团队失败应恢复已删除的成员');
  delete f.mysql.models.D2cWorkspace;
  await assert.rejects(f.team.remove('owner', teamId), reason('TEAM_WORKSPACES_UNAVAILABLE'));
});

test('团队删除与工作区转入并发时不会留下悬空团队归属', async () => {
  for (const deleteFirst of [true, false]) {
    const f = fixture();
    const { teamId } = await f.team.create({ userId: 'owner' }, '团队');
    f.seedWorkspace('personal', 'owner', null);
    const remove = () => f.team.remove('owner', teamId);
    const assign = () => f.workspace.setTeam('owner', 'personal', teamId);
    const results = await Promise.allSettled(
      deleteFirst ? [remove(), assign()] : [assign(), remove()],
    );
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    const workspace = f.tables.D2cWorkspace[0];
    assert.ok(
      workspace.teamId === null ||
        f.tables.D2cTeam.some((team) => team.teamId === workspace.teamId),
    );
  }
});

test('加入申请只提醒团队创建人，重复申请不重发，审批前后权限隔离', async () => {
  const f = fixture();
  const { teamId } = await f.team.create({ userId: 'owner' }, '运营团队');
  await f.team.addMember('owner', teamId, 'editor');
  f.seedWorkspace('target', 'editor', teamId);
  f.seedWorkspace('personal', 'editor', null);
  assert.equal(await f.team.requestJoin('new', 'personal', 'session-personal'), undefined);
  assert.equal(await f.team.requestJoin('new', 'target', 'session-personal'), undefined);
  const results = await Promise.all(
    [1, 2].map(() => f.team.requestJoin('new', 'target', 'session-target')),
  );
  const reminders = results.filter((r) => r !== undefined);
  assert.equal(reminders.length, 1);
  const { ownerId, requestId } = reminders[0]!;
  assert.equal(ownerId, 'owner');
  const sent: string[] = [];
  await deliverCreatorReminder(
    requestId,
    ownerId,
    'https://pixelprint.example',
    async (message) => {
      sent.push(message.receive_id);
      assert.equal(message.uuid, requestId);
      assert.ok(
        JSON.parse(message.content).text.includes(
          'https://pixelprint.example/workbench?teamInbox=1',
        ),
      );
    },
  );
  assert.deepEqual(sent, ['owner']);
  assert.deepEqual(await f.team.joinInbox('editor'), []);
  assert.deepEqual(await f.team.joinInbox('owner'), [
    { requestId, applicantId: 'new', teamName: '运营团队' },
  ]);
  await assert.rejects(f.team.decideJoin('editor', requestId, true));
  assert.ok(!f.tables.D2cTeamMember.some((row) => row.userId === 'new'));
  await f.team.decideJoin('owner', requestId, false);
  assert.ok(!f.tables.D2cTeamMember.some((row) => row.userId === 'new'));
  const retry = await f.team.requestJoin('new', 'target', 'session-target');
  await f.team.decideJoin('owner', retry!.requestId, true);
  assert.ok(f.tables.D2cTeamMember.some((row) => row.userId === 'new' && row.teamId === teamId));
  await assert.rejects(f.team.decideJoin('owner', retry!.requestId, true));
  assert.deepEqual(await f.team.joinInbox('owner'), []);
  assert.equal(await f.team.requestJoin('new', 'target', 'session-target'), undefined);
});
