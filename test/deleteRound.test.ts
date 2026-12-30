import './helpers/projectFixture';
import Fastify, { type FastifyRequest } from 'fastify';
import sessionRoutes from '../src/functions/d2c/session';
import { createFileService } from '../src/functions/d2c/files/service';
import assert from 'node:assert/strict';
import test from 'node:test';
import { deleteChatRound } from '../src/functions/d2c/session/deleteRound';
import { createMessageQueueService } from '../src/functions/d2c/session/queue';
import { createRunLeases } from '../src/functions/d2c/run/leases';
import { createRunPersistence } from '../src/functions/d2c/run/persistence';
import { checkpointPayloadScope } from '../src/functions/d2c/content/checkpointRuntime';
import { messageFixture } from './helpers/messages';
import { enableCheckpointStorage } from './helpers/checkpointStorage';

const actor = 'employee-a';
async function setup() {
  const f = await messageFixture();
  enableCheckpointStorage(f.mysql);
  const leases = createRunLeases(f.mysql, { leaseMs: 60000, now: async () => 1700000000000 });
  const queue = createMessageQueueService(f.mysql, { readConfig: () => f.runtime });
  async function turn(content: string, viaQueue = false) {
    const input = { clientRequestId: content, content };
    if (viaQueue) await queue.enqueue(actor, f.id, { ...input, mode: 'guidance' });
    else await f.messages.enqueue(actor, f.id, input);
    const runId = f.tables.D2cSession[0].activeRunId;
    const lease = (await leases.claim(runId, 'worker'))!;
    const p = createRunPersistence(f.mysql, leases, lease, {
      limits: f.runtime.d2c.limits,
      redact: (v) => v,
      notify: () => {},
    });
    const context = await p.load();
    if (viaQueue) await p.write('pages/App.tsx', 'export default () => null;');
    const text = 'reply-' + content;
    await p.record({ kind: 'message', text, sdkItem: { role: 'assistant', content: text } });
    await leases.settle(lease, 'succeeded');
    const seq = f.tables.D2cTimeline.find(
      (row) => row.runId === runId && row.displayPayload?.role === 'user',
    )!.seq;
    return { seq, runId, history: context.history };
  }
  return { ...f, turn, queue };
}

test('只删中间一轮，保留文件和相邻记录，清除回执、归档与检查点，续聊不复现', async () => {
  const f = await setup();
  await f.turn('first');
  const target = await f.turn('second', true);
  await f.turn('third');
  const { tables: t, id: sessionId } = f;
  const files = structuredClone(t.D2cFile);
  const identity = {
    sessionId,
    namespaceHash: 'a'.repeat(64),
    checkpointId: 'x',
    kind: 'checkpoint' as const,
    type: 'v8',
  };
  t.D2cAgentCheckpoint.push(
    {
      id: '1',
      ...identity,
      checkpointType: 'v8',
      checkpointNs: '__pixelprint_internal_history',
      checkpointRef: { scope: checkpointPayloadScope(identity), objectId: 'old' },
    },
    { id: '2', sessionId: 'other' },
  );
  t.D2cAgentWrite.push({
    id: '1',
    sessionId,
    checkpointId: 'x',
    namespaceHash: identity.namespaceHash,
  });
  t.D2cSession[0].contextSummary = 'second';
  const before = t.D2cSession[0].timelineSeq;
  const result = await deleteChatRound(f.mysql, actor, sessionId, target.seq);
  assert.deepEqual(result.removedRound, { runIds: [target.runId] });
  assert.equal(result.timelineSeq, before + 1);
  assert.deepEqual(t.D2cFile, files);
  assert.equal(t.D2cSession[0].fileRevision, 1);
  assert.equal(t.D2cSession[0].contextSummary, null);
  assert.equal(t.D2cAgentCheckpoint.length, 1);
  assert.equal(t.D2cAgentCheckpoint[0].sessionId, 'other');
  assert.equal(t.D2cAgentWrite.length, 0);
  assert.equal(t.D2cProcessCleanup[0].pending[0].reference.objectId, 'old');
  const events = await f.sessions.timeline(actor, sessionId);
  assert.deepEqual(
    events.entries.filter((e) => e.kind === 'message').map((e) => e.data.text),
    ['first', 'reply-first', 'third', 'reply-third'],
  );
  assert.deepEqual(events.entries.at(-1)?.data.removedRound, result.removedRound);
  assert.ok(!events.entries.some((e) => e.runId === target.runId || e.data.content === 'second'));
  assert.deepEqual((await f.queue.list(actor, sessionId)).items, []);
  await assert.rejects(
    f.queue.enqueue(actor, sessionId, {
      clientRequestId: 'second',
      content: 'second',
      mode: 'guidance',
    }),
    { statusCode: 409 },
  );
  await assert.rejects(deleteChatRound(f.mysql, actor, sessionId, target.seq), { statusCode: 404 });
  const { history } = await f.turn('next');
  assert.deepEqual(
    history.map((e) => ('content' in e ? e.content : null)),
    ['first', 'reply-first', 'third', 'reply-third', 'next'],
  );
});

test('拒绝跨会话、旁人、助手消息及非空闲删除，故障原子回滚', async () => {
  const f = await setup();
  const { seq } = await f.turn('test');
  const erase = () => deleteChatRound(f.mysql, actor, f.id, seq);
  await assert.rejects(deleteChatRound(f.mysql, 'employee-b', f.id, seq), { statusCode: 404 });
  const reply = f.tables.D2cTimeline.find((row) => row.displayPayload?.role === 'assistant')!;
  await assert.rejects(deleteChatRound(f.mysql, actor, f.id, reply.seq), { statusCode: 404 });
  f.tables.D2cSession[0].createdUserId = 'other';
  f.tables.D2cRun[0].requestedUserId = 'other';
  await assert.rejects(erase(), { statusCode: 403 });
  f.tables.D2cRun[0].requestedUserId = actor;
  f.tables.D2cRun[0].status = 'running';
  await assert.rejects(erase(), { statusCode: 409 });
  f.tables.D2cRun[0].status = 'succeeded';
  const before = structuredClone(f.tables);
  f.failNext('D2cSession');
  await assert.rejects(erase(), /injected/);
  assert.deepEqual(f.tables, before);
  await erase();
  await assert.rejects(
    f.messages.enqueue(actor, f.id, { clientRequestId: 'test', content: 'test' }),
    { statusCode: 409 },
  );
});

test('删除原提问时一并移除继续执行的回复，独立提问不受影响', async () => {
  const f = await setup();
  const first = await f.turn('keep');
  const start = await f.messages.enqueue(actor, f.id, {
    clientRequestId: 'pause',
    content: '暂停前',
  });
  const row = f.tables.D2cTimeline.find((r) => r.runId === start.runId && r.kind === 'message')!;
  Object.assign(f.tables.D2cRun.find((r) => r.runId === start.runId)!, {
    status: 'interrupted',
    stage: 'interrupted',
    leaseOwner: null,
    leaseExpiresAt: null,
  });
  const next = await f.messages.resume(actor, f.id, start.runId, 'resume');
  await f.messages.requestStop(actor, f.id, next.runId);
  const result = await deleteChatRound(f.mysql, actor, f.id, row.seq);
  assert.deepEqual(result.removedRound, { runIds: [start.runId, next.runId] });
  assert.ok(f.tables.D2cTimeline.every((r) => !r.runId || r.runId === first.runId));
});

test('分支副本按持久化轮次标记删除，旧记录无标记时拒绝猜测范围', async () => {
  const f = await setup();
  const target = await f.turn('branch');
  const other = await f.turn('other');
  const rows = f.tables.D2cTimeline.filter((r) => r.runId === target.runId && r.kind === 'message');
  for (const row of rows) row.runId = null;
  await assert.rejects(deleteChatRound(f.mysql, actor, f.id, target.seq), { statusCode: 409 });
  const forkRound = 'a'.repeat(64);
  for (const row of f.tables.D2cTimeline)
    if (row.runId === null && row.kind === 'message') row.displayPayload.forkRound = forkRound;
  const result = await deleteChatRound(f.mysql, actor, f.id, target.seq);
  assert.deepEqual(result.removedRound, { forkRound });
  assert.equal(
    f.tables.D2cTimeline.filter((r) => r.kind === 'message' && r.runId === other.runId).length,
    2,
  );
  assert.ok(!f.tables.D2cTimeline.some((r) => r.displayPayload?.forkRound === forkRound));
});

test('删除提问轮次要求同源且会话空闲，成功后可用原游标接收移除通知', async (t) => {
  const f = await messageFixture();
  enableCheckpointStorage(f.mysql);
  const headers = { 'x-requested-with': 'PixelPrint' };
  const app = Fastify();
  app.decorate('mysql', f.mysql);
  app.decorateRequest('getUser', async function () {
    return { userId: 'employee-a' } as Awaited<ReturnType<FastifyRequest['getUser']>>;
  });
  app.decorateRequest('getUid', async () => null);
  app.register(sessionRoutes, {
    prefix: '/api/d2c',
    worker: false,
    sessionService: f.sessions,
    fileService: createFileService(f.mysql, () => f.runtime.d2c.limits),
    notifications: f.notifications,
  });
  await app.ready();
  t.after(() => app.close());
  const run = await f.messages.enqueue('employee-a', f.id, {
    content: 'erase',
    clientRequestId: 'q',
  });
  const url = `/api/d2c/sessions/${f.id}/rounds/1`;
  assert.equal((await app.inject({ method: 'DELETE', url })).statusCode, 403);
  assert.equal((await app.inject({ method: 'DELETE', url, headers })).statusCode, 409);
  await f.messages.requestStop('employee-a', f.id, run.runId);
  const seq = f.tables.D2cSession[0].timelineSeq;
  const res = await app.inject({ method: 'DELETE', url, headers });
  assert.equal(res.statusCode, 200, res.body);
  const page = await f.sessions.timeline('employee-a', f.id, seq);
  assert.deepEqual(
    page.entries.map((row) => row.data.removedRound),
    [{ runIds: [run.runId] }],
  );
});
