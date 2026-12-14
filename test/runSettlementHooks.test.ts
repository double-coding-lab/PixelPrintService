import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRunLeases } from '../src/functions/d2c/run/leases';
import { createRunPersistence } from '../src/functions/d2c/run/persistence';
import { appendSessionEvent } from '../src/functions/d2c/session/service';
import { messageFixture } from './helpers/messages';

/** 验证结算与快照钩子的事务边界，模型、文件存储和真实版本打包均不参与。 */
async function fixture() {
  const f = await messageFixture();
  const frozen: Array<{ runId: string; revision: number; validation: unknown }> = [];
  let failFreeze = false;
  const leases = createRunLeases(f.mysql, {
    leaseMs: 60000,
    now: async () => 1700000000000,
    freezeFirstGeneration: async (run, session, workspace, transaction) => {
      assert.equal(workspace.workspaceId, 'workspace-a');
      assert.equal(run.status, 'running');
      assert.equal(session.activeRunId, run.runId);
      assert.equal(run.requestedUserId, 'employee-a');
      await appendSessionEvent(f.mysql, session, transaction, {
        kind: 'version_changed',
        displayPayload: { versionId: 'frozen-version', name: 'snapshot', status: 'saving' },
      });
      if (failFreeze) throw new Error('snapshot write failed');
      const record = {
        runId: run.runId!,
        revision: session.fileRevision,
        validation: structuredClone(session.validationState),
      };
      transaction.afterCommit(() => {
        frozen.push(record);
      });
    },
  });
  const start = async (request: string) => {
    const queued = await f.messages.enqueue('employee-a', f.id, {
      clientRequestId: request,
      content: request,
    });
    const lease = (await leases.claim(queued.runId, 'worker'))!;
    assert.ok(lease);
    const persistence = createRunPersistence(f.mysql, leases, lease, {
      limits: f.runtime.d2c.limits,
      notify: () => {},
      redact: (value) => value,
    });
    await persistence.load();
    return { lease, persistence };
  };
  return {
    ...f,
    leases,
    start,
    frozen,
    failFreeze: (value: boolean) => {
      failFreeze = value;
    },
  };
}

test('every successful task invokes freezing once and preserves its real validation without a passed gate', async () => {
  const f = await fixture();
  for (const status of ['passed', 'failed', 'not_checked', 'stale']) {
    const current = await f.start(`task-${status}`);
    await current.persistence.write('index.tsx', `export default () => '${status}';`);
    const validation = { status, sourceFiles: 1 };
    await current.persistence.complete({}, validation);
    const results = await Promise.all([
      f.leases.settle(current.lease, 'succeeded'),
      f.leases.settle(current.lease, 'succeeded'),
    ]);
    assert.deepEqual(results.sort(), [false, true]);
    assert.deepEqual(f.tables.D2cSession[0].validationState, validation);
    assert.deepEqual(f.frozen.at(-1)!.validation, validation);
    assert.equal(f.tables.D2cSession[0].activeRunId, null);
  }
  assert.equal(f.frozen.length, 4);
  assert.equal(new Set(f.frozen.map((item) => item.runId)).size, 4);
});

test('failed or interrupted settlement, lost leases and pending stop cannot freeze a successful version', async () => {
  for (const status of ['failed', 'interrupted'] as const) {
    const f = await fixture();
    const { lease } = await f.start(status);
    assert.equal(await f.leases.settle(lease, status), true);
    assert.deepEqual(f.frozen, []);
  }
  const f = await fixture();
  const { lease } = await f.start('stop');
  assert.equal(await f.leases.settle({ ...lease, owner: 'stale-worker' }, 'succeeded'), false);
  await f.messages.requestStop('employee-a', f.id, lease.runId);
  await assert.rejects(f.leases.settle(lease, 'succeeded'), { reason: 'STOP_PENDING' });
  assert.deepEqual(f.frozen, []);
  assert.equal(f.tables.D2cSession[0].activeRunId, lease.runId);
});

test('freeze failure rolls back its event and successful settlement; retry may commit once', async () => {
  const f = await fixture();
  const { lease } = await f.start('retry-freeze');
  const before = structuredClone(f.tables);
  f.failFreeze(true);
  await assert.rejects(f.leases.settle(lease, 'succeeded'), /snapshot write failed/);
  assert.deepEqual(f.tables, before);
  assert.deepEqual(f.frozen, []);
  f.failFreeze(false);
  assert.equal(await f.leases.settle(lease, 'succeeded'), true);
  assert.equal(f.frozen.length, 1);
  assert.equal(f.tables.D2cRun[0].status, 'succeeded');
  assert.equal(f.tables.D2cTimeline.filter((row) => row.kind === 'version_changed').length, 1);
});
