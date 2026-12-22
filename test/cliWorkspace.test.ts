import './helpers/projectFixture';
import { PUBLIC_TEAM_ID } from '../src/shared/publicTeam';
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import workspaceRoutes from '../src/functions/d2c/workspace';
import { Op, UniqueConstraintError, type Sequelize } from 'sequelize';
import { matchesSqlExpression } from './helpers/sqlExpression';
import { createWorkspaceService, WorkspaceError } from '../src/functions/d2c/workspace/service';
import { cliWorkspaceId, isCliWorkspaceId } from '../src/functions/d2c/workspace/cliWorkspace';
import {
  type ResourceBundle,
  type ResourceBundleStore,
} from '../src/functions/d2c/workspace/resources';
type Row = Record<string, any>;
const templateRoot = path.resolve('pixelprint');

/** 离线数据库替身提供串行短事务、回滚和注册模型，不访问 MySQL。 */
function fixture(root = templateRoot) {
  const tables: Record<string, Row[]> = {
    D2cWorkspace: [],
    D2cWorkspaceRevision: [],
    D2cSession: [],
    D2cRun: [],
  };
  const locks: string[] = [];
  let tail = Promise.resolve(),
    inTransaction = false,
    failRevision = false;
  /** 模拟 Sequelize 的等值、IN 和 NOT IN 条件。 */
  function matches(row: Row, where: Row) {
    const expression = matchesSqlExpression(row, where);
    if (expression !== undefined) return expression;
    if (Op.and in where && !(where as any)[Op.and].every((part: Row) => matches(row, part)))
      return false;
    if (Op.or in where && !(where as any)[Op.or].some((part: Row) => matches(row, part)))
      return false;
    return Object.entries(where).every(([key, value]) => {
      if (value && typeof value === 'object') {
        if (Op.in in value) return value[Op.in].includes(row[key]);
        if (Op.notIn in value) return !value[Op.notIn].includes(row[key]);
      }
      return row[key] === value;
    });
  }
  /** 用独立模型实例读取数据，update 才会写回当前表。 */
  function instance(table: string, row: Row) {
    return Object.assign(structuredClone(row), {
      async update(changes: Row, options: Row) {
        assert.ok(options.transaction);
        const stored = tables[table].find((item) => item.id === row.id)!;
        Object.assign(stored, structuredClone(changes));
        Object.assign(this, structuredClone(changes));
        return this;
      },
    });
  }
  const models = Object.fromEntries(
    Object.keys(tables).map((table) => [
      table,
      {
        async create(values: Row, options: Row) {
          assert.ok(options.transaction);
          if (
            table === 'D2cWorkspace' &&
            tables[table].some((row) => row.workspaceId === values.workspaceId)
          )
            throw new UniqueConstraintError({ message: 'duplicate workspaceId' });
          if (table === 'D2cWorkspaceRevision' && failRevision) {
            failRevision = false;
            throw new Error('offline DB failure');
          }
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
          if (options.transaction && table === 'D2cWorkspace') {
            assert.equal(options.lock, 'UPDATE');
            locks.push(options.where.workspaceId);
          }
          const row = tables[table].find(
            (item) =>
              (options.paranoid === false || !item.deletedAt) && matches(item, options.where),
          );
          return row ? instance(table, row) : null;
        },
        async findAll(options: Row) {
          return tables[table]
            .filter((item) => !item.deletedAt && matches(item, options.where))
            .map((row) => instance(table, row));
        },
        async findAndCountAll(options: Row) {
          const rows = tables[table].filter((item) => matches(item, options.where));
          return {
            rows: rows
              .slice(options.offset, options.offset + options.limit)
              .map((row) => instance(table, row)),
            count: rows.length,
          };
        },
        async count(options: Row) {
          return tables[table].filter((row) => matches(row, options.where)).length;
        },
        async max(field: string, options: Row) {
          return Math.max(
            0,
            ...tables[table].filter((row) => matches(row, options.where)).map((row) => row[field]),
          );
        },
        async update(values: Row, options: Row) {
          assert.ok(options.transaction);
          let count = 0;
          for (const row of tables[table])
            if (matches(row, options.where)) {
              Object.assign(row, structuredClone(values));
              count++;
            }
          return [count];
        },
      },
    ]),
  );
  const mysql = {
    models,
    async transaction<T>(callback: (transaction: Row) => Promise<T>) {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      const backup = structuredClone(tables);
      inTransaction = true;
      const committed: Array<() => void> = [];
      try {
        const result = await callback({
          LOCK: { UPDATE: 'UPDATE' },
          afterCommit: (fn: () => void) => committed.push(fn),
        });
        for (const fn of committed) fn();
        return result;
      } catch (error) {
        for (const name of Object.keys(tables)) tables[name] = backup[name];
        throw error;
      } finally {
        inTransaction = false;
        release();
      }
    },
  } as unknown as Sequelize;
  const bundles = new Map<string, ResourceBundle>();
  let failSave = false,
    corrupt = false;
  let duringSave: (() => Promise<void>) | undefined;
  const store: ResourceBundleStore = {
    async save(bundle, context) {
      assert.equal(inTransaction, false, '上传不得持有事务');
      if (failSave) throw new Error('private storage failure');
      bundles.set(context.resourceRevisionId, structuredClone(bundle));
      if (duringSave) await duringSave();
      return {
        provider: 'offline-test-only',
        objectId: context.resourceRevisionId,
        hash: bundle.hash,
      };
    },
    async load(locator) {
      assert.equal(inTransaction, false, '回读不得持有事务');
      const bundle = structuredClone(bundles.get(locator.objectId as string)!);
      if (corrupt) bundle.files[0].content = Buffer.from('corrupt').toString('base64');
      return bundle;
    },
  };
  const service = createWorkspaceService(mysql, {
    templateRoot: root,
    resourceStore: store,
  });
  return {
    mysql,
    store,
    service,
    tables,
    locks,
    bundles,
    failStorage: () => {
      failSave = true;
    },
    corruptStorage: () => {
      corrupt = true;
    },
    failNextRevision: () => {
      failRevision = true;
    },
    onSave: (callback: () => Promise<void>) => {
      duringSave = callback;
    },
  };
}

/** 验证稳定 HTTP 状态与 reason，不依赖数据库或外部服务错误字符串。 */
function errorIs(statusCode: number, reason: string) {
  return (error: unknown) => {
    assert.ok(error instanceof WorkspaceError);
    assert.equal(error.statusCode, statusCode);
    assert.equal(error.reason, reason);
    return true;
  };
}
test('CLI默认工作区跨服务复用、个人隔离，重命名后复用并禁止删除', async () => {
  const f = fixture();
  const first = await f.service.ensureCli({ userId: 'employee-a', name: '甲' });
  const secondService = createWorkspaceService(f.mysql, { templateRoot, resourceStore: f.store });
  const second = await secondService.ensureCli({ userId: 'employee-a' });
  assert.equal(first.workspaceId, second.workspaceId);
  assert.equal(first.teamId, null);
  assert.equal(first.name, 'CLI 工作区');
  assert.equal(f.tables.D2cWorkspace.length, 1);
  await f.service.rename('employee-a', first.workspaceId!, '我的终端任务');
  assert.equal(
    (await secondService.ensureCli({ userId: 'employee-a' })).workspaceId,
    first.workspaceId,
  );
  const other = await f.service.ensureCli({ userId: 'employee-b' });
  assert.notEqual(other.workspaceId, first.workspaceId);
  assert.equal(other.teamId, null);
  const shared = await f.service.setTeam('employee-a', first.workspaceId!, PUBLIC_TEAM_ID);
  assert.equal(shared.teamId, PUBLIC_TEAM_ID);
  assert.equal(shared.canDelete, false);
  const personal = await secondService.ensureCli({ userId: 'employee-a' });
  assert.notEqual(personal.workspaceId, first.workspaceId);
  assert.equal(personal.teamId, null);
  await assert.rejects(
    secondService.remove('employee-a', first.workspaceId!),
    (error: unknown) =>
      error instanceof WorkspaceError && error.reason === 'CLI_WORKSPACE_PROTECTED',
  );
  assert.equal(f.tables.D2cWorkspace[0].deletedAt, undefined);
  assert.equal(first.canDelete, false);
  assert.equal(first.canChangeTeam, true);
});

test('并发CLI初始化由唯一索引复用一份工作区', async () => {
  for (const target of [undefined, 'h5', 'rn'] as const) {
    const f = fixture();
    const second = createWorkspaceService(f.mysql, { templateRoot, resourceStore: f.store });
    const results = await Promise.all([
      f.service.ensureCli({ userId: 'employee-a' }, target),
      second.ensureCli({ userId: ' Employee-A ' }, target),
    ]);
    assert.equal(results[0].workspaceId, results[1].workspaceId);
    assert.equal(f.tables.D2cWorkspace.length, 1);
    assert.equal(f.tables.D2cWorkspaceRevision.length, 1);
    assert.equal(f.bundles.size, 1);
  }
});

test('CLI工作区HTTP入口只采用认证用户，重复调用复用且不接受团队归属', async () => {
  const f = fixture();
  const app = Fastify();
  app.decorateRequest('getUser', async () => ({ userId: 'employee-a', name: '本人' }) as any);
  app.register(workspaceRoutes, {
    prefix: '/api/d2c',
    templateRoot,
    environment: 'test',
    workspaceService: f.service,
  });
  try {
    const headers = { 'x-requested-with': 'PixelPrint' };
    const response = await app.inject({
      method: 'POST',
      url: '/api/d2c/workspaces/cli',
      headers,
      payload: { userId: 'employee-b', teamId: 'public' },
    });
    assert.equal(response.statusCode, 200, response.body);
    const row = response.json().data;
    assert.equal(row.createdUserId, 'employee-a');
    assert.equal(row.teamId, null);
    assert.equal(row.canDelete, false);
    const second = await app.inject({
      method: 'POST',
      url: '/api/d2c/workspaces/cli',
      headers,
      payload: {},
    });
    assert.equal(second.json().data.workspaceId, row.workspaceId);
  } finally {
    await app.close();
  }
});

test('h5/rn按规范化身份独立复用，旧工作区及会话原样保留，改名不会重新创建', async () => {
  const f = fixture();
  const owner = { userId: 'employee-a' };
  const legacy = await f.service.ensureCli(owner);
  assert.equal(
    legacy.workspaceId,
    `cli-${createHash('sha256').update(owner.userId).digest('hex').slice(0, 40)}-0`,
  );
  f.tables.D2cSession.push({ sessionId: 'historical-session', workspaceId: legacy.workspaceId });
  const history = structuredClone({
    workspace: f.tables.D2cWorkspace[0],
    sessions: f.tables.D2cSession,
  });
  const second = createWorkspaceService(f.mysql, { templateRoot, resourceStore: f.store });
  const ids = new Set([legacy.workspaceId]);
  for (const [target, name] of [
    ['h5', 'WEB CLI 工作区'],
    ['rn', 'RN CLI 工作区'],
  ] as const) {
    const row = await f.service.ensureCli(owner, target);
    assert.equal(row.name, name);
    assert.equal(row.teamId, null);
    assert.equal(row.createdUserId, owner.userId);
    assert.equal(row.canDelete, false);
    assert.equal(row.canChangeTeam, true);
    assert.ok(isCliWorkspaceId(row.workspaceId!));
    assert.ok(row.workspaceId!.length <= 64);
    assert.ok(!ids.has(row.workspaceId));
    ids.add(row.workspaceId);
    await f.service.rename(owner.userId, row.workspaceId!, '自定义名称');
    const reused = await second.ensureCli({ userId: ' Employee-A ' }, target);
    assert.equal(reused.workspaceId, row.workspaceId);
    assert.equal(reused.name, '自定义名称');
    assert.equal(reused.canDelete, false);
    assert.equal(reused.canChangeTeam, true);
    assert.notEqual(
      (await second.ensureCli({ userId: 'employee-b' }, target)).workspaceId,
      row.workspaceId,
    );
    await assert.rejects(
      f.service.remove(owner.userId, row.workspaceId!),
      errorIs(403, 'CLI_WORKSPACE_PROTECTED'),
    );
    const shared = await f.service.setTeam(owner.userId, row.workspaceId!, PUBLIC_TEAM_ID);
    assert.equal(shared.teamId, PUBLIC_TEAM_ID);
    assert.equal(shared.canChangeTeam, true);
    assert.equal((await f.service.setTeam(owner.userId, row.workspaceId!, null)).teamId, null);
  }
  assert.deepEqual(f.tables.D2cWorkspace[0], history.workspace);
  assert.deepEqual(f.tables.D2cSession, history.sessions);
  assert.equal((await second.ensureCli(owner)).workspaceId, legacy.workspaceId);
  const list = await f.service.list(owner.userId);
  assert.equal(list.total, 3);
  for (const item of list.items) {
    assert.equal(item.canDelete, false);
    assert.equal(item.canChangeTeam, true);
  }
});

test('转团队后默认生成并发复用新的个人工作区，不迁移历史会话', async () => {
  for (const target of [undefined, 'h5', 'rn'] as const) {
    const f = fixture();
    const owner = { userId: 'employee-a' };
    const second = createWorkspaceService(f.mysql, { templateRoot, resourceStore: f.store });
    const first = await f.service.ensureCli(owner, target);
    f.tables.D2cSession.push({ sessionId: 'old', workspaceId: first.workspaceId });
    await f.service.setTeam(owner.userId, first.workspaceId!, PUBLIC_TEAM_ID);
    const rows = await Promise.all([
      f.service.ensureCli(owner, target),
      second.ensureCli(owner, target),
    ]);
    for (const row of [...rows, await second.ensureCli(owner, target)]) {
      assert.equal(row.workspaceId, cliWorkspaceId(owner.userId, 1, target));
      assert.equal(row.teamId, null);
    }
    assert.equal(f.tables.D2cWorkspace.length, 2);
    assert.equal(f.tables.D2cWorkspace[0].teamId, PUBLIC_TEAM_ID);
    assert.equal(f.tables.D2cSession[0].workspaceId, first.workspaceId);
  }
});

test('默认工作区在查询与读取详情之间转入团队时，不返回已共享的工作区', async () => {
  const f = fixture();
  const owner = { userId: 'employee-a' };
  const first = await f.service.ensureCli(owner, 'rn');
  const get = f.service.get.bind(f.service);
  f.service.get = async (userId, id) => {
    if (id === first.workspaceId) await f.service.setTeam(userId, id, PUBLIC_TEAM_ID);
    return get(userId, id);
  };
  const next = await f.service.ensureCli(owner, 'rn');
  assert.equal(f.tables.D2cWorkspace[0].teamId, PUBLIC_TEAM_ID);
  assert.equal(next.workspaceId, cliWorkspaceId(owner.userId, 1, 'rn'));
  assert.equal(next.teamId, null);
});

test('软删除历史只推进对应身份和目标的槽位，不复活或迁移历史会话', async () => {
  const f = fixture();
  const owner = { userId: 'employee-a' };
  const originals = await Promise.all([
    f.service.ensureCli(owner),
    f.service.ensureCli(owner, 'h5'),
    f.service.ensureCli(owner, 'rn'),
  ]);
  for (const [index, target] of ([undefined, 'h5', 'rn'] as const).entries()) {
    const previous = f.tables.D2cWorkspace.find(
      (row) => row.workspaceId === originals[index].workspaceId,
    )!;
    previous.deletedAt = new Date();
    f.tables.D2cSession.push({ sessionId: `old-${index}`, workspaceId: previous.workspaceId });
    const snapshot = structuredClone(previous);
    const row = await f.service.ensureCli(owner, target);
    assert.equal(row.workspaceId, cliWorkspaceId(owner.userId, 1, target));
    assert.deepEqual(previous, snapshot);
    assert.equal(f.tables.D2cSession[index].workspaceId, previous.workspaceId);
    assert.equal((await f.service.ensureCli(owner, target)).workspaceId, row.workspaceId);
  }
  assert.equal(f.tables.D2cWorkspace.length, 6);
});

test('创建中的同目标工作区可被另一服务读取，资源只保存一次', { timeout: 5000 }, async () => {
  const f = fixture();
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const saving = new Promise<void>((resolve) => {
    entered = resolve;
  });
  f.onSave(async () => {
    entered();
    await gate;
  });
  const creating = f.service.ensureCli({ userId: 'employee-a' }, 'rn');
  await saving;
  try {
    const second = createWorkspaceService(f.mysql, { templateRoot, resourceStore: f.store });
    const preparing = await second.ensureCli({ userId: 'employee-a' }, 'rn');
    assert.equal(preparing.status, 'preparing');
    assert.equal(preparing.canDelete, false);
    assert.equal(f.bundles.size, 1);
  } finally {
    release();
    assert.equal((await creating).status, 'ready');
  }
});

test('create的CLI槽位与目标和ensure使用相同ID，非法槽位和团队归属在写入前拒绝', async () => {
  for (const target of [undefined, 'h5', 'rn'] as const) {
    const f = fixture();
    const created = await f.service.create({ userId: ' Employee-A ' }, '直接创建', null, {
      cliSlot: 0,
      cliTarget: target,
    });
    assert.equal(created.workspaceId, cliWorkspaceId('employee-a', 0, target));
    const ensured = await f.service.ensureCli({ userId: 'employee-a' }, target);
    assert.equal(ensured.workspaceId, created.workspaceId);
    assert.equal(ensured.name, '直接创建');
    assert.equal(ensured.canDelete, false);
    assert.equal(ensured.canChangeTeam, true);
    const last = await f.service.create({ userId: 'employee-a' }, '最后槽位', null, {
      cliSlot: 999,
      cliTarget: target,
    });
    assert.equal(last.workspaceId, cliWorkspaceId('employee-a', 999, target));
    assert.equal(last.canDelete, false);
    assert.equal(last.canChangeTeam, true);
    await assert.rejects(
      f.service.remove('employee-a', last.workspaceId!),
      errorIs(403, 'CLI_WORKSPACE_PROTECTED'),
    );
  }
  const f = fixture();
  for (const cliSlot of [-1, 0.5, 1000, NaN, Infinity, null, '0']) {
    await assert.rejects(
      f.service.create({ userId: 'employee-a' }, 'invalid', null, { cliSlot: cliSlot as any }),
      errorIs(422, 'INVALID_CLI_SLOT'),
    );
  }
  await assert.rejects(
    f.service.create({ userId: 'employee-a' }, 'invalid', null, { cliTarget: 'h5' }),
    errorIs(422, 'INVALID_CLI_SLOT'),
  );
  await assert.rejects(
    f.service.create({ userId: 'employee-a' }, 'invalid', 'team-a', {
      cliSlot: 0,
      cliTarget: 'rn',
    }),
    errorIs(422, 'CLI_WORKSPACE_PERSONAL'),
  );
  for (const target of ['xtaro', '', 'H5', null, {}, 0]) {
    await assert.rejects(
      f.service.ensureCli({ userId: 'employee-a' }, target as any),
      errorIs(422, 'INVALID_TARGET'),
    );
    await assert.rejects(
      f.service.create({ userId: 'employee-a' }, 'invalid', null, {
        cliSlot: 0,
        cliTarget: target as any,
      }),
      errorIs(422, 'INVALID_TARGET'),
    );
  }
  assert.equal(f.tables.D2cWorkspace.length, 0);
  assert.equal(f.bundles.size, 0);
  const ordinary = await f.service.create({ userId: 'employee-a' }, '普通工作区');
  assert.equal(isCliWorkspaceId(ordinary.workspaceId!), false);
  assert.equal(ordinary.canDelete, true);
  assert.equal(ordinary.canChangeTeam, true);
});

test('既有或并发唯一索引命中的CLI工作区必须仍属本人个人区', async () => {
  for (const race of [false, true]) {
    for (const conflict of [
      { createdUserId: 'employee-b', teamId: null },
      { createdUserId: 'employee-b', teamId: PUBLIC_TEAM_ID },
      { createdUserId: 'employee-a', teamId: PUBLIC_TEAM_ID },
    ]) {
      const f = fixture();
      const row = { workspaceId: cliWorkspaceId('employee-a', 0, 'h5'), ...conflict };
      if (race) {
        const model = f.mysql.models.D2cWorkspace;
        const original = model.findOne.bind(model);
        let firstRead = true;
        model.findOne = (async (options: Row) => {
          if (firstRead) {
            firstRead = false;
            f.tables.D2cWorkspace.push(row);
            return null;
          }
          return original(options);
        }) as typeof model.findOne;
      } else f.tables.D2cWorkspace.push(row);
      if (conflict.createdUserId === 'employee-a') {
        const next = await f.service.ensureCli({ userId: 'employee-a' }, 'h5');
        assert.equal(next.workspaceId, cliWorkspaceId('employee-a', 1, 'h5'));
        assert.equal(next.teamId, null);
        assert.equal(f.tables.D2cWorkspace[0].teamId, PUBLIC_TEAM_ID);
        assert.equal(f.bundles.size, 1);
        continue;
      }
      await assert.rejects(
        f.service.ensureCli({ userId: 'employee-a' }, 'h5'),
        errorIs(409, 'CLI_WORKSPACE_CONFLICT'),
      );
      assert.equal(f.tables.D2cWorkspace.length, 1);
      assert.equal(f.bundles.size, 0);
    }
  }
});

test('HTTP可选target兼容无请求体和旧调用，拒绝不支持目标且不采纳客户端身份', async (t) => {
  const f = fixture();
  const app = Fastify();
  t.after(() => app.close());
  app.decorateRequest('getUser', async () => ({ userId: 'employee-a' }) as any);
  app.register(workspaceRoutes, {
    prefix: '/api/d2c',
    templateRoot,
    environment: 'test',
    workspaceService: f.service,
  });
  const headers = { 'x-requested-with': 'PixelPrint' };
  const post = (payload?: Row) =>
    app.inject({
      method: 'POST',
      url: '/api/d2c/workspaces/cli',
      headers,
      ...(payload === undefined ? {} : { payload }),
    });
  const legacy = await post();
  assert.equal(legacy.statusCode, 200, legacy.body);
  assert.equal(Object.hasOwn(legacy.json().data, 'cliTarget'), false);
  const oldCall = await post({ cliTarget: 'rn' });
  assert.deepEqual(oldCall.json().data, legacy.json().data);
  assert.deepEqual((await post({})).json().data, legacy.json().data);
  const ids = new Set([legacy.json().data.workspaceId]);
  for (const target of ['h5', 'rn']) {
    const response = await post({
      target,
      userId: 'employee-b',
      teamId: 'public',
      cliSlot: 42,
      cliTarget: target === 'h5' ? 'rn' : 'h5',
    });
    assert.equal(response.statusCode, 200, response.body);
    const row = response.json().data;
    assert.equal(row.cliTarget, target);
    assert.equal(row.createdUserId, 'employee-a');
    assert.equal(row.teamId, null);
    assert.equal(row.canDelete, false);
    assert.equal(row.canChangeTeam, true);
    assert.equal(row.workspaceId, cliWorkspaceId('employee-a', 0, target as 'h5' | 'rn'));
    assert.equal((await post({ target })).json().data.workspaceId, row.workspaceId);
    ids.add(row.workspaceId);
    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/d2c/workspaces/${row.workspaceId}`,
      headers,
    });
    assert.equal(removed.statusCode, 403);
    const shared = await app.inject({
      method: 'PUT',
      url: `/api/d2c/workspaces/${row.workspaceId}/team`,
      headers,
      payload: { teamId: PUBLIC_TEAM_ID },
    });
    assert.equal(shared.statusCode, 200, shared.body);
    assert.equal(shared.json().data.teamId, PUBLIC_TEAM_ID);
    const next = await post({ target });
    assert.equal(next.statusCode, 200, next.body);
    assert.equal(next.json().data.teamId, null);
    assert.notEqual(next.json().data.workspaceId, row.workspaceId);
  }
  assert.equal(ids.size, 3);
  for (const target of ['xtaro', '', 'H5', null, 0, {}]) {
    const response = await post({ target });
    assert.equal(response.statusCode, 422, response.body);
    assert.equal(response.json().data.reason, 'INVALID_INPUT');
  }
  assert.equal(f.tables.D2cWorkspace.length, 5);
});
