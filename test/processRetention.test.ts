import assert from 'node:assert/strict';
import test from 'node:test';
import type { Sequelize } from 'sequelize';
import type { D2cProcessCleanup } from '../src/models/D2cProcessCleanup';
import { checkpointPayloadScope } from '../src/functions/d2c/content/checkpointRuntime';
import {
  discoverExpiredRuns,
  drainDetachedBatch,
  processRetentionMs,
  retireBatch,
} from '../src/functions/d2c/session/processRetention';
import { sessionStore } from './helpers/sessionStore';

const sessionId = '12345678-1234-1234-1234-123456789abc';
const endedAt = new Date('2026-12-01T10:00:00Z');
const due = endedAt.getTime() + processRetentionMs;
const identity = {
  sessionId,
  namespaceHash: 'a'.repeat(64),
  checkpointId: 'one',
  kind: 'checkpoint' as const,
  type: 'v8',
};
const reference = { scope: checkpointPayloadScope(identity), objectId: 'private-checkpoint' };
const row = {
  ...identity,
  checkpointNs: '',
  checkpointType: 'v8',
  createdAt: endedAt,
  updatedAt: endedAt,
};

/** 复用会话内存库过滤器，核对每批查询范围与删除主键，存储调用独立注入。 */
function fixture() {
  const { tables, mysql: store } = sessionStore();
  const session = { sessionId, activeRunId: null as string | null, deletedAt: null as Date | null };
  const run = {
    sessionId,
    runId: 'run',
    status: 'succeeded',
    updatedAt: endedAt,
    leaseOwner: null as string | null,
    leaseExpiresAt: null,
  };
  const job = {
    sessionId,
    runId: 'run',
    phase: 'checkpoint',
    lastRowId: '0',
    pending: null,
    claimId: 'worker',
    manifestReceipt: null,
    async update(values: object) {
      Object.assign(this, values);
      return this;
    },
  } as unknown as D2cProcessCleanup;
  const removed: string[] = [];
  const otherRuns: { id: string }[] = [];
  function table(name: string) {
    return {
      scope: () => ({
        findAll: store.models[name].findAll.bind(store.models[name]),
        async destroy({
          where,
          transaction,
        }: {
          where: { id: string[]; sessionId: string };
          transaction: object;
        }) {
          assert.ok(transaction);
          assert.equal(where.sessionId, sessionId);
          removed.push(...where.id);
          tables[name] = tables[name].filter((r) => !where.id.includes(r.id));
          return where.id.length;
        },
      }),
    };
  }
  const mysql = {
    transaction: (fn: Function) => fn({ LOCK: { UPDATE: 'UPDATE' } }),
    models: {
      D2cSession: { findOne: async () => session },
      D2cRun: {
        findOne: async ({ where }: { where: { runId?: string } }) =>
          where.runId ? run : (otherRuns[0] ?? null),
        update: async (values: object) => Object.assign(run, values),
      },
      D2cProcessCleanup: {
        findOne: async () => job,
        update: async (values: object) => {
          Object.assign(job, values);
          return [1];
        },
      },
      D2cAgentCheckpoint: table('D2cAgentCheckpoint'),
      D2cAgentWrite: table('D2cAgentWrite'),
    },
  } as unknown as Sequelize;
  return { job, session, run, removed, tables, mysql, otherRuns };
}

test('扫描按结束满72小时计算，排除已入队和待恢复轮次', async () => {
  const jobs: string[] = [];
  const rows = [
    'succeeded',
    'cancelled',
    'failed',
    'paused',
    'running',
    'interrupted',
    'waiting_input',
    'queued',
    'stopping',
  ].map((status) => ({ sessionId, runId: status, status, updatedAt: endedAt }));
  const mysql = {
    models: {
      D2cRun: { findAll: async () => rows },
      D2cProcessCleanup: {
        findAll: async () => [{ runId: 'failed' }],
        bulkCreate: async (values: { runId: string }[]) => jobs.push(...values.map((r) => r.runId)),
      },
    },
  } as unknown as Sequelize;
  await discoverExpiredRuns(mysql, '0', due - 1);
  assert.deepEqual(jobs, []);
  await discoverExpiredRuns(mysql, '0', due);
  assert.deepEqual(jobs, ['succeeded', 'cancelled']);
});

test('领取后复查会话、轮次、执行租约和时间，运行时不移除任何行', async () => {
  const f = fixture();
  f.tables.D2cAgentCheckpoint.push({ ...row, id: '1' });
  f.session.activeRunId = 'new-run';
  await retireBatch(f.mysql, f.job, due);
  f.session.activeRunId = null;
  f.run.status = 'interrupted';
  await retireBatch(f.mysql, f.job, due);
  f.run.status = 'cancelled';
  f.run.leaseOwner = 'worker';
  await retireBatch(f.mysql, f.job, due);
  f.run.leaseOwner = null;
  await retireBatch(f.mysql, f.job, due - 1);
  f.otherRuns.push({ id: 'unsettled' });
  await retireBatch(f.mysql, f.job, due);
  assert.ok(f.job.availableAt && f.job.availableAt.getTime() > due);
  assert.deepEqual(f.removed, []);
});

test('到期只移除旧正文，保留内部历史、后续轮次和父检查点所需写入', async () => {
  const f = fixture();
  f.tables.D2cAgentCheckpoint.push(
    { ...row, id: '1', checkpointRef: reference },
    {
      ...row,
      id: '2',
      checkpointId: 'two',
      parentCheckpointId: 'one',
      updatedAt: new Date(endedAt.getTime() + 1),
    },
    { ...row, id: '3', checkpointNs: '__pixelprint_internal_history' },
    { ...row, id: '4', sessionId: 'other' },
  );
  f.tables.D2cAgentWrite.push(
    { ...row, id: '5' },
    { ...row, id: '6', checkpointId: 'stale' },
    { ...row, id: '7', checkpointId: 'two' },
  );
  assert.equal(await retireBatch(f.mysql, f.job, due), 1);
  assert.deepEqual(f.job.pending, [{ identity, reference }]);
  await retireBatch(f.mysql, f.job, due);
  assert.equal(f.job.phase, 'checkpoint');
  await assert.rejects(
    drainDetachedBatch(f.mysql, f.job, async () => {
      throw Error('offline');
    }),
    /offline/,
  );
  assert.equal(f.job.pending?.length, 1);
  await drainDetachedBatch(f.mysql, f.job, async () => 'already-absent');
  await retireBatch(f.mysql, f.job, due);
  assert.equal(f.job.phase, 'write');
  await retireBatch(f.mysql, f.job, due);
  await retireBatch(f.mysql, f.job, due);
  assert.deepEqual(f.removed, ['1', '6']);
  assert.equal(f.job.phase, 'done');
  assert.equal(f.job.availableAt, null);
});

test('跨会话引用在数据库删除之前拒绝；清单丢失只有匹配回执才能完成', async () => {
  const f = fixture();
  f.tables.D2cAgentCheckpoint.push({
    ...row,
    id: '1',
    checkpointRef: { ...reference, scope: 'another-session' },
  });
  await assert.rejects(retireBatch(f.mysql, f.job, due), /RETENTION_SCOPE/);
  assert.deepEqual(f.removed, []);
  f.job.pending = [{ identity, reference }];
  await assert.rejects(
    drainDetachedBatch(f.mysql, f.job, async () => 'manifest-missing'),
    /RETENTION_MANIFEST/,
  );
  await assert.rejects(
    drainDetachedBatch(f.mysql, f.job, async (_mysql, _ref, _scope, receipt) => {
      await receipt!();
      throw Error('crash');
    }),
    /crash/,
  );
  assert.equal(f.job.manifestReceipt, reference.objectId);
  await drainDetachedBatch(f.mysql, f.job, async () => 'manifest-missing');
  assert.equal(f.job.pending, null);
  assert.equal(f.job.manifestReceipt, null);
});
