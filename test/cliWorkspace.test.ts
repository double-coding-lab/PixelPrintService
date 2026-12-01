import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import Fastify from 'fastify';
import workspaceRoutes from '../src/functions/d2c/workspace';
import { Op, type Sequelize } from 'sequelize';
import { matchesSqlExpression } from './helpers/sqlExpression';
import { createWorkspaceService, WorkspaceError } from '../src/functions/d2c/workspace/service';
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
          const row = tables[table].find((item) => matches(item, options.where));
          return row ? instance(table, row) : null;
        },
        async findAll(options: Row) {
          return tables[table]
            .filter((item) => matches(item, options.where))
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
  await assert.rejects(
    f.service.setTeam('employee-a', first.workspaceId!, 'team-a'),
    (error: unknown) =>
      error instanceof WorkspaceError && error.reason === 'CLI_WORKSPACE_PERSONAL',
  );
  await assert.rejects(
    secondService.remove('employee-a', first.workspaceId!),
    (error: unknown) =>
      error instanceof WorkspaceError && error.reason === 'CLI_WORKSPACE_PROTECTED',
  );
  assert.equal(f.tables.D2cWorkspace[0].deletedAt, undefined);
  assert.equal(first.canDelete, false);
  assert.equal(first.canChangeTeam, false);
});

test('并发CLI初始化由唯一索引复用一份工作区', async () => {
  const f = fixture();
  const { UniqueConstraintError } = await import('sequelize');
  const model = f.mysql.models.D2cWorkspace;
  const original = model.create.bind(model);
  model.create = (async (values: Row, options: Row) => {
    if (f.tables.D2cWorkspace.some((row) => row.workspaceId === values.workspaceId))
      throw new UniqueConstraintError({ message: 'duplicate' });
    return original(values, options);
  }) as typeof model.create;
  const second = createWorkspaceService(f.mysql, { templateRoot, resourceStore: f.store });
  const results = await Promise.all([
    f.service.ensureCli({ userId: 'employee-a' }),
    second.ensureCli({ userId: 'employee-a' }),
  ]);
  assert.equal(results[0].workspaceId, results[1].workspaceId);
  assert.equal(f.tables.D2cWorkspace.length, 1);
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
