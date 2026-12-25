import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Sequelize } from 'sequelize';
import { checkpointPayloadScope } from '../src/functions/d2c/content/checkpointRuntime';

import { cleanupDeletedSessionBatch } from '../src/functions/d2c/session/checkpointCleanup';
import { enableCheckpointStorage } from './helpers/checkpointStorage';

const sessionId = '12345678-1234-1234-1234-123456789abc';
const otherSession = '87654321-1234-1234-1234-123456789abc';
const identity = { sessionId, namespaceHash: 'a'.repeat(64), checkpointId: 'one' };
const checkpoint = {
  ...identity,
  id: '9007199254740993',
  checkpointType: 'v8',
  metadataType: 'json',
  checkpointRef: 'body',
  metadataRef: 'meta',
};
const write = {
  ...identity,
  id: '9007199254740994',
  taskHash: 'b'.repeat(64),
  idx: -2,
  valueType: 'v8',
  valueRef: 'write',
};
type Row = { id: string; sessionId: string } & Record<string, unknown>;
type Query = {
  where: { sessionId: string; id?: string };
  transaction: object;
  lock?: string;
  attributes?: string[];
  paranoid?: boolean;
};

/** 内存事务按父锁排队，并检查每次子表操作的事务、会话条件和字段投影。 */
function fixture(checkpoints: Row[], writes: Row[]) {
  const parent = {
    sessionId,
    deletedAt: new Date() as Date | null,
    activeRunId: null as string | null,
  };
  const currentTransaction = new AsyncLocalStorage<object>();
  let active: object | undefined;
  let locked = false;
  let tail = Promise.resolve();
  const removed: string[] = [];
  function table(rows: Row[]) {
    return {
      scope(name: string) {
        assert.equal(name, 'checkpointBody');
        return this;
      },
      async findOne(q: Query) {
        assert.ok(locked && active && active === q.transaction);
        assert.equal(q.lock, 'UPDATE');
        assert.equal(q.where.sessionId, sessionId);
        assert.ok(q.attributes?.length);
        assert.ok(
          !q.attributes.some((k) =>
            [
              'checkpoint',
              'metadata',
              'value',
              'checkpointPayload',
              'metadataPayload',
              'writePayload',
            ].includes(k),
          ),
        );
        const row = rows.find(
          (r) =>
            r.sessionId === q.where.sessionId && (q.where.id === undefined || r.id === q.where.id),
        );
        return row && Object.fromEntries(q.attributes.map((k) => [k, row[k]]));
      },
      async update(patch: Partial<Row>, q: Query) {
        assert.ok(locked && active && active === q.transaction);
        const row = rows.find((r) => r.sessionId === q.where.sessionId && r.id === q.where.id);
        assert.ok(row);
        Object.assign(row, patch);
        return [1];
      },
      async destroy(q: Query) {
        assert.ok(locked && active && active === q.transaction);
        const index = rows.findIndex(
          (r) => r.sessionId === q.where.sessionId && r.id === q.where.id,
        );
        assert.notEqual(index, -1);
        rows.splice(index, 1);
        return 1;
      },
    };
  }
  const job = {
    manifestReceipt: null as string | null,
    async update(
      patch: { manifestReceipt: string | null },
      { transaction }: { transaction: object },
    ) {
      assert.ok(locked && active && active === transaction);
      this.manifestReceipt = patch.manifestReceipt;
    },
  };
  const db = {
    models: {
      D2cCheckpointCleanup: {
        async findOne(q: Query) {
          assert.ok(locked && active && active === q.transaction);
          assert.equal(q.lock, 'UPDATE');
          assert.equal(q.where.sessionId, sessionId);
          return job;
        },
        async update(
          patch: { manifestReceipt: null },
          q: Query & { where: { manifestReceipt: string } },
        ) {
          assert.equal(q.where.sessionId, sessionId);
          assert.ok(locked && active && active === q.transaction);
          if (job.manifestReceipt !== q.where.manifestReceipt) return [0];
          await job.update(patch, q);
          return [1];
        },
      },
      D2cSession: {
        async findOne(q: Query) {
          assert.equal(q.transaction, active);
          assert.equal(q.lock, 'UPDATE');
          assert.equal(q.paranoid, false);
          locked = true;
          return q.where.sessionId === parent.sessionId ? parent : null;
        },
      },
      D2cAgentCheckpoint: table(checkpoints),
      D2cAgentWrite: table(writes),
    },
    async transaction<R>(fn: (tx: object) => Promise<R>) {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      active = { LOCK: { UPDATE: 'UPDATE' } };
      try {
        return await currentTransaction.run(active, fn, active);
      } finally {
        locked = false;
        active = undefined;
        release();
      }
    },
    async removeObject(ref: string, scope: string) {
      assert.equal(currentTransaction.getStore(), undefined);
      const expected =
        ref === 'write'
          ? checkpointPayloadScope({
              ...identity,
              kind: 'write',
              type: write.valueType,
              taskHash: write.taskHash,
              idx: write.idx,
            })
          : checkpointPayloadScope({
              ...identity,
              kind: ref === 'meta' ? 'metadata' : 'checkpoint',
              type: ref === 'meta' ? checkpoint.metadataType : checkpoint.checkpointType,
            });
      assert.equal(scope, expected);
      removed.push(ref);
      return 'deleted' as 'deleted' | 'already-absent' | 'manifest-missing';
    },
  };
  const mysql = db as unknown as Sequelize;
  const { store, objects } = enableCheckpointStorage(mysql, 'external', 1, {
    maxObjectBytes: 16384,
  });
  const deleteObjects = store.deleteObjects;
  store.deleteObjects = (scope, ref) => db.removeObject(String(ref), scope);
  return {
    parent,
    job,
    store,
    objects,
    deleteObjects,
    currentTransaction,
    db,
    removed,
    run: (id = sessionId) => cleanupDeletedSessionBatch(mysql, id),
  };
}

test('缺失、未软删或仍有 activeRun 的父会话不允许回收', async () => {
  const rows = [{ ...checkpoint }];
  const { run, parent, removed } = fixture(rows, []);
  await assert.rejects(run(otherSession), /PARENT_MISSING/);
  parent.deletedAt = null;
  await assert.rejects(run(), /SESSION_RESTORED/);
  parent.deletedAt = new Date();
  parent.activeRunId = 'running';
  await assert.rejects(run(), /SESSION_ACTIVE/);
  assert.deepEqual(removed, []);
  assert.deepEqual(rows, [checkpoint]);
});

test('两表共用批量上限，恰好清空时返回 true，重复调用仍为 true', async () => {
  const foreign = { ...checkpoint, sessionId: otherSession };
  const rows = [
    foreign,
    ...Array.from({ length: 17 }, (_, i) => ({
      ...checkpoint,
      id: String(i + 1),
      checkpointRef: null,
      metadataRef: null,
    })),
  ];
  const { run, removed } = fixture(rows, [write]);
  assert.equal(await run(), false);
  assert.equal(rows.length, 3);
  assert.equal(await run(), true);
  assert.equal(await run(), true);
  assert.deepEqual(rows, [foreign]);
  assert.deepEqual(removed, ['write']);
  const exact = Array.from({ length: 16 }, (_, i) => ({
    ...write,
    id: String(i + 1),
    valueRef: null,
  }));
  assert.equal(await fixture([], exact).run(), true);
  assert.equal(exact.length, 0);
});

test('第二个引用删除失败保留整行，重试成功后才删除', async () => {
  const rows = [{ ...checkpoint }];
  const { db, run, removed } = fixture(rows, [write]);
  const remove = db.removeObject;
  db.removeObject = async (ref, scope) => {
    if (ref === 'meta') throw new Error('object unavailable');
    return remove(ref, scope);
  };
  await assert.rejects(run(), /object unavailable/);
  assert.deepEqual(rows, [{ ...checkpoint, checkpointRef: null }]);
  assert.deepEqual(removed, ['write', 'body']);
  db.removeObject = remove;
  assert.equal(await run(), true);
  assert.deepEqual(new Set(removed), new Set(['write', 'body', 'meta']));
});

test('两个领取者处理同一行，只删除一次数据库行；对象操作可幂等重入', async () => {
  const { run, removed } = fixture([], [write]);
  assert.deepEqual(await Promise.all([run(), run()]), [true, true]);
  assert.ok(removed.length >= 1);
  assert.ok(removed.every((ref) => ref === 'write'));
});

test('分块清单缺失保留行；确定对象已不存在允许安全续作', async () => {
  const rows = [write];
  const { db, run } = fixture([], rows);
  db.removeObject = async () => 'manifest-missing';
  await assert.rejects(run(), /CHECKPOINT_CLEANUP_MANIFEST_MISSING/);
  assert.deepEqual(rows, [write]);
  db.removeObject = async () => 'already-absent';
  assert.equal(await run(), true);
  assert.equal(rows.length, 0);
});

test('远端操作后重新验证父状态与行引用，变化时保留行并退避', async () => {
  for (const change of ['restore', 'active', 'reference', 'delete-again'] as const) {
    const row = { ...checkpoint };
    const rows = [row];
    const { db, parent, run } = fixture(rows, []);
    const remove = db.removeObject;
    db.removeObject = async (ref, scope) => {
      const result = await remove(ref, scope);
      if (change === 'restore') parent.deletedAt = null;
      if (change === 'active') parent.activeRunId = 'new-run';
      if (change === 'reference') row.metadataRef = 'replacement';
      if (change === 'delete-again') parent.deletedAt = new Date(0);
      return result;
    };
    await assert.rejects(run(), /CHECKPOINT_CLEANUP_(SESSION|ROW)_/);
    assert.equal(rows.length, 1);
  }
});

test('删掉 v2 根后在行 CAS 前崩溃，只有本行本引用的已提交回执允许续作', async () => {
  const row: Row = { ...checkpoint, checkpointRef: null, metadataRef: null };
  const rows = [row];
  const f = fixture(rows, []);
  const bodyScope = checkpointPayloadScope({ ...identity, kind: 'checkpoint', type: 'v8' });
  const metaScope = checkpointPayloadScope({ ...identity, kind: 'metadata', type: 'json' });
  const body = await f.store.put(bodyScope, Buffer.alloc(40000, 1));
  const meta = await f.store.put(metaScope, Buffer.alloc(40000, 2));
  assert.ok(
    body.format === 'pixelprint.checkpoint.v2' && meta.format === 'pixelprint.checkpoint.v2',
  );
  Object.assign(row, { checkpointRef: body, metadataRef: meta });
  f.store.deleteObjects = async (...args) => {
    assert.equal(f.currentTransaction.getStore(), undefined);
    const result = await f.deleteObjects(...args);
    assert.equal(result, 'deleted');
    assert.ok(!f.objects.has(String(body.manifest.locator.key)));
    throw new Error('simulated process exit');
  };
  await assert.rejects(f.run(), /simulated process exit/);
  assert.equal(row.checkpointRef, body);
  const saved = f.job.manifestReceipt;
  assert.match(saved!, /^[a-f0-9]{64}$/);
  f.store.deleteObjects = f.deleteObjects;
  f.job.manifestReceipt = '0'.repeat(64);
  await assert.rejects(f.run(), /CHECKPOINT_CLEANUP_MANIFEST_MISSING/);
  assert.equal(row.checkpointRef, body);
  assert.ok(f.objects.has(String(meta.manifest.locator.key)));
  f.job.manifestReceipt = saved;
  assert.equal(await f.run(), true);
  assert.equal(f.job.manifestReceipt, null);
  assert.equal(rows.length, 0);
  assert.equal(f.objects.size, 0);
});

test('已有其他回执或回调时行已变化，不能覆盖回执或删除根', async () => {
  for (const conflict of ['receipt', 'row']) {
    const row: Row = { ...checkpoint, metadataRef: null };
    const f = fixture([row], []);
    const scope = checkpointPayloadScope({ ...identity, kind: 'checkpoint', type: 'v8' });
    const body = await f.store.put(scope, Buffer.alloc(40000));
    assert.ok(body.format === 'pixelprint.checkpoint.v2');
    row.checkpointRef = body;
    f.job.manifestReceipt = conflict === 'receipt' ? 'a'.repeat(64) : null;
    f.store.deleteObjects = (s, ref, op, guard) =>
      f.deleteObjects(s, ref, op, async () => {
        if (conflict === 'row') row.checkpointRef = null;
        assert.ok(guard);
        await guard();
      });
    await assert.rejects(f.run(), /CHECKPOINT_CLEANUP_(RECEIPT_CONFLICT|ROW_CHANGED)/);
    assert.deepEqual([...f.objects.keys()], [body.manifest.locator.key]);
    assert.equal(f.job.manifestReceipt, conflict === 'receipt' ? 'a'.repeat(64) : null);
  }
});

test('旧 claim 的正文回调延迟返回时不能改写新 claim 的 metadata 回执', async () => {
  const row: Row = { ...checkpoint };
  const rows = [row];
  const f = fixture(rows, []);
  const bodyScope = checkpointPayloadScope({ ...identity, kind: 'checkpoint', type: 'v8' });
  const metaScope = checkpointPayloadScope({ ...identity, kind: 'metadata', type: 'json' });
  row.checkpointRef = await f.store.put(bodyScope, Buffer.alloc(40000, 1));
  row.metadataRef = await f.store.put(metaScope, Buffer.alloc(40000, 2));
  let holdFirst = true;
  let notifyWaiting!: () => void;
  const waiting = new Promise<void>((resolve) => {
    notifyWaiting = resolve;
  });
  let resume!: () => void;
  const resumed = new Promise<void>((resolve) => {
    resume = resolve;
  });
  f.store.deleteObjects = (scope, ref, op, guard) =>
    f.deleteObjects(scope, ref, op, async () => {
      assert.ok(guard);
      if (holdFirst) {
        holdFirst = false;
        notifyWaiting();
        await resumed;
      }
      await guard();
      if (scope === metaScope) throw new Error('stop after metadata receipt');
    });
  const stale = f.run();
  await waiting;
  try {
    await assert.rejects(f.run(), /stop after metadata receipt/);
    assert.equal(row.checkpointRef, null);
    const receipt = f.job.manifestReceipt;
    assert.match(receipt!, /^[0-9a-f]{64}$/);
    resume();
    await assert.rejects(stale, /CHECKPOINT_CLEANUP_ROW_CHANGED/);
    assert.equal(f.job.manifestReceipt, receipt);
  } finally {
    resume();
  }
  f.store.deleteObjects = f.deleteObjects;
  assert.equal(await f.run(), true);
  assert.equal(f.job.manifestReceipt, null);
  assert.equal(f.objects.size, 0);
  assert.equal(rows.length, 0);
});
