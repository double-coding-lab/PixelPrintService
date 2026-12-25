import assert from 'node:assert/strict';
import test from 'node:test';
import type { Sequelize } from 'sequelize';
import { CheckpointManifestMissing } from '../src/functions/d2c/session/checkpointCleanup';
import { processCheckpointCleanup } from '../src/functions/d2c/session/checkpointCleanupQueue';

/** 模拟持久队列的行锁、租约与条件更新，回收动作独立注入。 */
function fixture(completed = true) {
  let row:
    | {
        sessionId: string;
        claimId: string | null;
        availableAt: Date;
        conversationDone: boolean;
      }
    | undefined = {
    conversationDone: completed,
    sessionId: 'deleted',
    claimId: null,
    availableAt: new Date(0),
  };
  const match = (where: { claimId: string; sessionId: string }) =>
    row?.sessionId === where.sessionId && row.claimId === where.claimId;
  const jobs = {
    findOne: async () =>
      row && row.availableAt <= new Date()
        ? {
            sessionId: row.sessionId,
            conversationDone: row.conversationDone,
            update: async (values: object) => Object.assign(row!, values),
          }
        : null,
    update: async (values: object, { where }: any) => {
      if (match(where)) Object.assign(row!, values);
    },
    destroy: async ({ where }: any) => {
      if (match(where)) row = undefined;
    },
  };
  const mysql = {
    models: { D2cCheckpointCleanup: jobs },
    transaction: async (fn: Function) => fn({ LOCK: { UPDATE: 'UPDATE' } }),
  } as unknown as Sequelize;
  return { mysql, get: () => row };
}

test('会话删除优先清理聊天和草稿，最后再结算检查点', async () => {
  const f = fixture(false);
  const events: string[] = [];
  Object.assign(f.mysql.models, {
    D2cSession: {
      findOne: async () => ({
        id: '1',
        sessionId: 'deleted',
        activeRunId: null,
        deletedAt: new Date(),
      }),
      update: async () => events.push('summary'),
    },
    D2cRun: { findOne: async () => null, destroy: async () => 0 },
    D2cTimeline: { findAll: async () => [] },
    D2cProcessCleanup: {
      destroy: async ({ where }: any) => {
        assert.deepEqual(where, { sessionId: 'deleted', phase: 'done' });
        events.push('markers');
      },
    },
  });
  const work = () =>
    processCheckpointCleanup(
      f.mysql,
      (_id, reason) => events.push(reason),
      async () => {
        events.push('checkpoints');
        return true;
      },
      async () => {
        events.push('draft');
      },
    );
  await work();
  assert.equal(f.get()?.conversationDone, true);
  await work();
  assert.deepEqual(events, ['summary', 'draft', 'markers', 'checkpoints']);
  assert.equal(f.get(), undefined);
});

test('批次未完成继续排队；文件服务失败退避，重启仍能完成原任务', async () => {
  const f = fixture(),
    errors: string[] = [];
  const report = (id: string) => {
    errors.push(id);
  };
  assert.equal(await processCheckpointCleanup(f.mysql, report, async () => false), true);
  assert.equal(f.get()?.claimId, null);
  await processCheckpointCleanup(f.mysql, report, async () => {
    throw Error('storage');
  });
  assert.deepEqual(errors, ['deleted']);
  assert.equal(await processCheckpointCleanup(f.mysql, report, async () => true), false);
  f.get()!.availableAt = new Date(0);
  assert.equal(await processCheckpointCleanup(f.mysql, report, async () => true), true);
  assert.equal(f.get(), undefined);
});

test('过期领取者不能覆盖新领取者的回收进度', async () => {
  const f = fixture();
  await processCheckpointCleanup(f.mysql, assert.fail, async () => {
    f.get()!.claimId = 'new-worker';
    return true;
  });
  assert.equal(f.get()?.claimId, 'new-worker');
});

test('缺清单且无回执时记录会话、行号与引用类型，任务保留并退避', async () => {
  const f = fixture();
  const reports: unknown[] = [];
  await processCheckpointCleanup(
    f.mysql,
    (...event) => reports.push(event),
    async () => {
      throw new CheckpointManifestMissing('9007199254740993', 'metadata');
    },
  );
  assert.deepEqual(reports, [
    [
      'deleted',
      'CHECKPOINT_CLEANUP_MANIFEST_MISSING',
      {
        rowId: '9007199254740993',
        kind: 'metadata',
      },
    ],
  ]);
  assert.equal(f.get()?.claimId, null);
  assert.ok(f.get()!.availableAt.getTime() > Date.now());
});
