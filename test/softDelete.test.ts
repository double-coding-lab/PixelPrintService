import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionService } from '../src/functions/d2c/session/service';
import { createWorkspaceService } from '../src/functions/d2c/workspace/service';
import { createFileService } from '../src/functions/d2c/files/service';
import { sessionStore } from './helpers/sessionStore';
import { messageFixture } from './helpers/messages';
import { createRunLeases } from '../src/functions/d2c/run/leases';

test('删除与消息入队共用父行锁，先删则拒绝入队，先入队则拒绝删除', async () => {
  for (const deletingFirst of [true, false]) {
    const f = await messageFixture();
    const remove = () => f.sessions.remove('employee-a', f.id);
    const enqueue = () =>
      f.messages.enqueue('employee-a', f.id, { clientRequestId: 'race', content: '生成' });
    const transaction = f.mysql.transaction.bind(f.mysql);
    let entered!: () => void;
    let release!: () => void;
    let firstTransaction = true;
    const locked = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    // 入队在事务前准备资源；明确控制事务先后，不把函数调用顺序当成取锁顺序。
    f.mysql.transaction = ((callback: Parameters<typeof transaction>[0]) =>
      transaction(async (tx) => {
        if (firstTransaction) {
          firstTransaction = false;
          entered();
          await barrier;
        }
        return (callback as (current: typeof tx) => Promise<unknown>)(tx);
      })) as typeof f.mysql.transaction;
    const firstOperation = deletingFirst ? remove() : enqueue();
    await locked;
    const secondOperation = deletingFirst ? enqueue() : remove();
    release();
    const [first, second] = await Promise.allSettled([firstOperation, secondOperation]);
    assert.equal(first.status, 'fulfilled');
    assert.equal(second.status, 'rejected');
    if (second.status === 'rejected')
      assert.equal(second.reason.statusCode, deletingFirst ? 404 : 409);
    assert.equal(f.tables.D2cRun.length, deletingFirst ? 0 : 1);
  }
});

test('并发领取仍锁定已软删除的首行锚点，普通查询继续隐藏它', async (t) => {
  const f = await messageFixture();
  f.tables.D2cWorkspace.unshift({ id: '0', workspaceId: 'old-deleted', deletedAt: new Date() });
  const model = f.mysql.models.D2cWorkspace;
  const query = t.mock.method(model, 'findOne');
  const queued = await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: 'anchor',
    content: '生成',
  });
  const leases = createRunLeases(f.mysql, {
    leaseMs: 60000,
    concurrency: 1,
    now: async () => Date.now(),
  });
  assert.ok(await leases.claim(queued.runId, 'worker-a'));
  const anchor = query.mock.calls.find((call) => call.arguments[0]?.order)?.arguments[0];
  assert.equal(anchor?.paranoid, false);
  assert.ok(anchor?.lock);
  assert.equal(await model.findOne({ where: { workspaceId: 'old-deleted' } }), null);
});

/** 仅使用事务替身，删除验证不会请求数据库或对象存储。 */
async function fixture() {
  const f = sessionStore();
  const sessions = createSessionService(f.mysql);
  const workspaces = createWorkspaceService(f.mysql, { templateRoot: '/unused' });
  const session = await sessions.create('employee-a', 'workspace-a', {
    name: '首页',
    target: 'h5',
  });
  const files = createFileService(f.mysql, () => ({ textFileBytes: 1024, filesPerSession: 10 }));
  const file = await files.create('employee-a', session.sessionId!, {
    path: 'Page.tsx',
    content: 'const Page = () => null;',
    baseFileRevision: 0,
  });
  return { ...f, sessions, workspaces, files, id: session.sessionId!, fileId: file.fileId! };
}

test('会话软删除保留源码和历史，列表隐藏，详情、文件与重复删除均不可访问', async () => {
  const f = await fixture();
  const before = structuredClone([f.tables.D2cFile, f.tables.D2cTimeline]);
  await assert.rejects(f.sessions.remove('employee-b', f.id), { statusCode: 404 });
  assert.deepEqual(await f.sessions.remove('employee-a', f.id), { sessionId: f.id, deleted: true });
  assert.ok(f.tables.D2cSession[0].deletedAt instanceof Date);
  assert.equal(f.tables.D2cSession.length, 1);
  assert.equal((await f.sessions.list('employee-a', 'workspace-a')).total, 0);
  assert.deepEqual([f.tables.D2cFile, f.tables.D2cTimeline], before);
  await assert.rejects(f.sessions.get('employee-a', f.id), { statusCode: 404 });
  await assert.rejects(f.sessions.timeline('employee-a', f.id), { statusCode: 404 });
  await assert.rejects(f.files.get('employee-a', f.id, f.fileId), { statusCode: 404 });
  await assert.rejects(f.sessions.remove('employee-a', f.id), { statusCode: 404 });
});

test('工作区级联软删除会话，其他工作区不受影响，资源和文件完整保留', async () => {
  const f = await fixture();
  await f.sessions.create('employee-a', 'workspace-a', { name: '第二份', target: 'rn' });
  const objects = structuredClone([
    f.tables.D2cFile,
    f.tables.D2cTimeline,
    f.tables.D2cWorkspaceRevision,
  ]);
  await assert.rejects(f.workspaces.remove('employee-b', 'workspace-a'), { statusCode: 404 });
  await f.workspaces.remove('employee-a', 'workspace-a');
  assert.equal(f.tables.D2cWorkspace.length, 2);
  assert.ok(f.tables.D2cWorkspace[0].deletedAt instanceof Date);
  assert.equal(f.tables.D2cWorkspace[1].deletedAt, undefined);
  assert.ok(f.tables.D2cSession.every((row) => row.deletedAt instanceof Date));
  assert.deepEqual(
    [f.tables.D2cFile, f.tables.D2cTimeline, f.tables.D2cWorkspaceRevision],
    objects,
  );
  assert.equal((await f.workspaces.list('employee-a')).total, 0);
  await assert.rejects(f.sessions.get('employee-a', f.id), { statusCode: 404 });
  await assert.rejects(
    f.sessions.create('employee-a', 'workspace-a', { name: '不能创建', target: 'h5' }),
    { statusCode: 404 },
  );
});

test('所有未结束轮次和遗留 activeRunId 阻止软删除，已结束轮次可删除且保留', async () => {
  for (const status of [
    'queued',
    'running',
    'stopping',
    'paused',
    'interrupted',
    'waiting_input',
  ]) {
    const f = await fixture();
    f.tables.D2cRun.push({ runId: 'run-a', sessionId: f.id, status });
    await assert.rejects(f.sessions.remove('employee-a', f.id), { statusCode: 409 });
    await assert.rejects(f.workspaces.remove('employee-a', 'workspace-a'), { statusCode: 409 });
    assert.equal(f.tables.D2cSession[0].deletedAt, undefined);
  }
  const f = await fixture();
  f.tables.D2cSession[0].activeRunId = 'orphan';
  await assert.rejects(f.sessions.remove('employee-a', f.id), { statusCode: 409 });
  await assert.rejects(f.workspaces.remove('employee-a', 'workspace-a'), { statusCode: 409 });
  f.tables.D2cSession[0].activeRunId = null;
  for (const status of ['succeeded', 'failed', 'cancelled'])
    f.tables.D2cRun.push({ runId: status, sessionId: f.id, status });
  await f.workspaces.remove('employee-a', 'workspace-a');
  assert.equal(f.tables.D2cRun.length, 3);
});

test('删除事务失败整体回滚，准备与升级中的工作区不能删除', async () => {
  const f = await fixture();
  f.failNext('D2cWorkspace');
  await assert.rejects(f.workspaces.remove('employee-a', 'workspace-a'));
  assert.equal(f.tables.D2cWorkspace[0].deletedAt, undefined);
  assert.equal(f.tables.D2cSession[0].deletedAt, undefined);
  f.failNext('D2cSession');
  await assert.rejects(f.sessions.remove('employee-a', f.id));
  assert.equal(f.tables.D2cSession[0].deletedAt, undefined);
  for (const status of ['preparing', 'updating']) {
    f.tables.D2cWorkspace[0].status = status;
    await assert.rejects(f.workspaces.remove('employee-a', 'workspace-a'), { statusCode: 409 });
  }
});
