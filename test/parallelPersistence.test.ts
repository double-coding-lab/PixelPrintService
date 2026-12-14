import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { messageFixture } from './helpers/messages';
import { createRunLeases } from '../src/functions/d2c/run/leases';
import { createRunPersistence } from '../src/functions/d2c/run/persistence';

/** 正式租约与持久层配合可回滚离线事务替身，不连接业务数据库。 */
async function fixture() {
  const f = await messageFixture();
  const queued = await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: randomUUID(),
    content: '并发持久化',
  });
  const leases = createRunLeases(f.mysql, { leaseMs: 60000, now: async () => Date.now() });
  const lease = (await leases.claim(queued.runId, 'parallel-worker'))!;
  const persistence = createRunPersistence(f.mysql, leases, lease, {
    limits: f.runtime.d2c.limits,
    notify: () => {},
    redact: (text) => text,
  });
  await persistence.load();
  return { ...f, leases, lease, persistence };
}

/** 将事务已提交但调用方尚未推进基线的窗口固定在屏障上。 */
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('补传相同图片字节但定位变化时保存新定位，推进修订并失效旧预览；同定位重复保存幂等', async () => {
  const f = await fixture();
  const content = Buffer.from('same image bytes');
  const old = { provider: 'offline', key: 'deleted-object', mimeType: 'image/png' };
  await f.persistence.writeBinary('static/a.png', content, old);
  const file = f.tables.D2cFile.find((value) => value.path === 'static/a.png')!;
  const firstRevision = f.tables.D2cSession[0].fileRevision;
  const next = { provider: 'offline', key: 'reuploaded-object', mimeType: 'image/png' };
  await f.persistence.writeBinary('static/a.png', content, next);
  assert.deepEqual(file.objectLocator, next);
  assert.equal(file.revision, 2);
  assert.equal(f.tables.D2cSession[0].fileRevision, firstRevision + 1);
  const count = f.tables.D2cTimeline.length;
  await f.persistence.writeBinary('static/a.png', content, {
    mimeType: 'image/png',
    key: 'reuploaded-object',
    provider: 'offline',
  });
  assert.equal(f.tables.D2cSession[0].fileRevision, firstRevision + 1);
  assert.equal(f.tables.D2cTimeline.length, count);
});

test('提交完成后基线尚未返回时，下一笔事务仍等待，避免伪修订冲突', { timeout: 5000 }, async (t) => {
  const f = await fixture();
  const committed = barrier();
  const release = barrier();
  const commit = f.leases.commit.bind(f.leases);
  let calls = 0;
  t.mock.method(f.leases, 'commit', async (...args: Parameters<typeof commit>) => {
    const index = ++calls;
    const result = await commit(...args);
    if (index === 1) {
      committed.resolve();
      await release.promise;
    }
    return result;
  });
  const first = f.persistence.write('src/a.tsx', 'a');
  await committed.promise;
  const second = f.persistence.write('src/b.tsx', 'b');
  await setImmediate();
  assert.equal(calls, 1);
  release.resolve();
  await Promise.all([first, second]);
  assert.equal(f.tables.D2cSession[0].fileRevision, 2);
  assert.deepEqual(
    f.tables.D2cFile.map((row) => row.path),
    ['src/a.tsx', 'src/b.tsx'],
  );
});

test('并发文本、二进制、删除、主子模型事件有序提交，不丢用量或时间线', async () => {
  const f = await fixture();
  const p = f.persistence;
  const start = f.tables.D2cTimeline.length;
  const a = randomUUID(),
    b = randomUUID(),
    child = randomUUID();
  await Promise.all([
    p.write('src/a.tsx', 'a'),
    p.recordModelActivity({ operationId: a, scope: 'generation', status: 'started' }),
    p.recordModelActivity({ operationId: b, scope: 'ui', status: 'started' }),
    p.recordSubagent({ stage: 'subagent', agentId: child, role: 'ui', status: 'started' }),
    p.writeBinary('images/a.png', Buffer.from('asset'), { provider: 'offline', key: 'a' }),
    p.write('src/b.tsx', 'b'),
    p.remove('src/a.tsx'),
    p.recordModelActivity({
      operationId: a,
      scope: 'generation',
      status: 'completed',
      tokenUsage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
    }),
    p.recordModelActivity({
      operationId: b,
      scope: 'ui',
      status: 'completed',
      tokenUsage: { input_tokens: 7, output_tokens: 4, total_tokens: 11 },
    }),
    p.recordSubagent({ stage: 'subagent', agentId: child, role: 'ui', status: 'completed' }),
    p.complete({ requests: 0 }),
  ]);
  assert.equal(f.tables.D2cSession[0].fileRevision, 4);
  const events = f.tables.D2cTimeline.slice(start);
  assert.deepEqual(
    events.map((event) => event.kind),
    [
      'file_changed',
      'model_status',
      'model_status',
      'stage',
      'file_changed',
      'file_changed',
      'file_changed',
      'model_status',
      'model_status',
      'stage',
    ],
  );
  assert.equal(new Set(events.map((event) => event.seq)).size, events.length);
  assert.ok(events.every((event, i) => i === 0 || event.seq === events[i - 1].seq + 1));
  assert.equal(f.tables.D2cRun[0].usage.totalTokens, 16);
  assert.equal(f.tables.D2cRun[0].usage.completedRequests, 2);
  assert.equal(f.tables.D2cRun[0].checkpoint.fileRevision, 4);
});

test('失败事务完整回滚且拒绝传递给调用方，队列后续提交仍使用正确基线', async () => {
  const f = await fixture();
  const before = f.tables.D2cTimeline.length;
  f.failNext('D2cTimeline');
  const failed = f.persistence.write('src/failed.tsx', 'failed');
  const next = f.persistence.write('src/ok.tsx', 'ok');
  await assert.rejects(failed, /injected confidential DB detail/);
  await next;
  assert.deepEqual(
    f.tables.D2cFile.map((row) => row.path),
    ['src/ok.tsx'],
  );
  assert.equal(f.tables.D2cSession[0].fileRevision, 1);
  assert.equal(f.tables.D2cTimeline.length, before + 1);
  await f.persistence.write('src/failed.tsx', 'retry');
  assert.equal(f.tables.D2cSession[0].fileRevision, 2);
});

test('实例串行保护仍拒绝外部修订冲突及失租，不覆盖错误分类', async () => {
  const f = await fixture();
  f.tables.D2cSession[0].fileRevision++;
  await assert.rejects(f.persistence.write('src/a.tsx', 'a'), /稳定文件修订冲突/);
  assert.equal(f.tables.D2cFile.length, 0);
  await f.leases.settle(f.lease, 'interrupted');
  await assert.rejects(f.persistence.write('src/a.tsx', 'a'), { reason: 'LEASE_LOST' });
});
