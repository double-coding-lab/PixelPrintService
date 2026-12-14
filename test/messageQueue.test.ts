import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { messageFixture } from './helpers/messages';
import {
  createMessageQueueService,
  consumeRunGuidance,
  messageQueueLimit,
} from '../src/functions/d2c/session/queue';
import { createRunLeases } from '../src/functions/d2c/run/leases';
import { AIMessageChunk, HumanMessage, type BaseMessage } from '@langchain/core/messages';
import { FakeStreamingChatModel } from '@langchain/core/utils/testing';
import { runAgent, type AgentRunInput } from '../src/functions/d2c/run/agent/agent';
import { createGuidanceMiddleware } from '../src/functions/d2c/run/agent/guidance';
import { createAgent } from 'langchain';
import { createRunCheckpointSaver } from '../src/functions/d2c/run/agent/checkpoint';
import { enableCheckpointStorage } from './helpers/checkpointStorage';
import { storedHistoryToMessages } from '../src/functions/d2c/run/agent/history';

/** Each queue instance can be reconstructed over the same durable store. */
async function fixture() {
  const f = await messageFixture();
  enableCheckpointStorage(f.mysql, 'external', 1, { maxBytes: 128 * 1024 * 1024 });
  const queue = () =>
    createMessageQueueService(f.mysql, {
      readConfig: () => f.runtime,
      notify: (sessionId, seq) => f.hints.push({ sessionId, seq }),
    });
  return {
    ...f,
    queue: queue(),
    fresh: queue,
    leases: createRunLeases(f.mysql, { leaseMs: 60000, now: async () => 1700000000000 }),
  };
}
const input = (id: string, mode: 'queue' | 'guidance' = 'queue') => ({
  clientRequestId: id,
  content: id,
  mode,
});
const reason = (reason: string) => (error: unknown) =>
  (error as { reason: string }).reason === reason;

test('durable queue: owner, idempotency, raw text, tombstones, every transition wakes SSE', async () => {
  const f = await fixture();
  const request = { ...input('one'), content: '  raw\n  text' };
  const [one, duplicate] = await Promise.all([
    f.queue.enqueue('employee-a', f.id, request),
    f.fresh().enqueue('employee-a', f.id, request),
  ]);
  assert.deepEqual(one, duplicate);
  assert.deepEqual((await f.fresh().list('employee-a', f.id)).items, [one]);
  assert.equal(f.tables.D2cRun.length, 0);
  assert.equal(f.tables.D2cTimeline[0].sdkItem, null);
  await assert.rejects(f.queue.list('employee-b', f.id), reason('WORKSPACE_NOT_FOUND'));
  await assert.rejects(
    f.queue.enqueue('employee-a', f.id, { ...request, content: 'different' }),
    reason('REQUEST_CONFLICT'),
  );
  await f.queue.remove('employee-a', f.id, one.queueId);
  await f.fresh().remove('employee-a', f.id, one.queueId);
  assert.deepEqual(await f.queue.list('employee-a', f.id), { items: [] });
  await f.queue.enqueue('employee-a', f.id, request);
  assert.equal(f.tables.D2cTimeline.length, 2, 'retry must not resurrect deleted input');
  assert.equal(f.hints.length, 2);
  const history = await f.sessions.timeline('employee-a', f.id);
  assert.deepEqual(
    history.entries.map((entry) => entry.data.action),
    ['message_queue', 'message_queue'],
  );
});

test('FIFO promotion atomically creates one durable Run; deletion races cannot dispatch deleted input', async () => {
  const f = await fixture();
  const one = await f.queue.enqueue('employee-a', f.id, input('one'));
  const two = await f.queue.enqueue('employee-a', f.id, input('two'));
  await assert.rejects(
    f.messages.enqueue('employee-a', f.id, { clientRequestId: 'bypass', content: 'bypass' }),
    reason('MESSAGE_QUEUE_PENDING'),
  );
  await Promise.all([f.queue.remove('employee-a', f.id, one.queueId), f.fresh().promote()]);
  assert.equal(f.tables.D2cRun.length, 1);
  assert.equal(f.tables.D2cRun[0].clientRequestId, 'two');
  const lease = (await f.leases.claim(f.tables.D2cRun[0].runId, 'worker'))!;
  await assert.rejects(
    f.queue.remove('employee-a', f.id, two.queueId),
    reason('QUEUE_ITEM_FINALIZED'),
  );
  await f.queue.enqueue('employee-a', f.id, input('three'));
  await f.queue.promote();
  assert.equal(f.tables.D2cRun.length, 1);
  await f.leases.settle(lease, 'succeeded');
  await Promise.all([f.fresh().promote(), f.fresh().promote()]);
  assert.equal(f.tables.D2cRun.length, 2);
  assert.equal(f.tables.D2cRun[1].clientRequestId, 'three');
  assert.deepEqual((await f.queue.list('employee-a', f.id)).items, []);
  const stages = f.tables.D2cTimeline.filter(
    (row) => row.displayPayload?.action === 'message_queue',
  );
  assert.ok(
    stages.some(
      (row) =>
        row.displayPayload.queueId === two.queueId && row.displayPayload.status === 'delivered',
    ),
  );
});

test('guidance accepts unclaimed Runs and consumes exactly once under the lease, with replay until checkpointed', async () => {
  const f = await fixture();
  const run = await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: 'initial',
    content: 'initial',
  });
  const guidance = await f.queue.enqueue('employee-a', f.id, input('guide', 'guidance'));
  assert.equal(guidance.status, 'guidance_pending');
  const lease = (await f.leases.claim(run.runId, 'worker'))!;
  const first = await consumeRunGuidance(f.mysql, f.leases, lease, [], () => {});
  assert.equal(first[0].id, guidance.queueId);
  const retry = await consumeRunGuidance(f.mysql, f.leases, lease, [], () => {});
  assert.deepEqual(first, retry, 'crash before graph checkpoint must recover delivered message');
  assert.deepEqual(
    await consumeRunGuidance(f.mysql, f.leases, lease, [guidance.queueId], () => {}),
    [],
  );
  assert.equal(
    f.tables.D2cTimeline.filter(
      (row) => row.kind === 'message' && row.messageId === guidance.queueId,
    ).length,
    1,
  );
  assert.deepEqual(await f.queue.list('employee-a', f.id), { items: [] });
  await assert.rejects(
    f.queue.remove('employee-a', f.id, guidance.queueId),
    reason('QUEUE_ITEM_FINALIZED'),
  );
});

test('send-now/deletion serializes; idle retries create one Run and pending guidance remains deletable', async () => {
  const f = await fixture();
  const item = await f.queue.enqueue('employee-a', f.id, input('now'));
  await Promise.all([
    f.queue.sendNow('employee-a', f.id, item.queueId),
    f.fresh().sendNow('employee-a', f.id, item.queueId),
  ]);
  assert.equal(f.tables.D2cRun.length, 1);
  const next = await f.queue.enqueue('employee-a', f.id, input('delete-me'));
  await f.queue.sendNow('employee-a', f.id, next.queueId);
  await f.queue.remove('employee-a', f.id, next.queueId);
  const lease = (await f.leases.claim(f.tables.D2cRun[0].runId, 'worker'))!;
  assert.deepEqual(await consumeRunGuidance(f.mysql, f.leases, lease, [], () => {}), []);
});

test('waiting and interrupted Runs retaining a lease keep queued input pending', async () => {
  for (const status of ['interrupted', 'waiting_input']) {
    const f = await fixture();
    const run = await f.messages.enqueue('employee-a', f.id, {
      clientRequestId: 'initial',
      content: 'initial',
    });
    f.tables.D2cRun[0].status = status;
    if (status === 'interrupted') f.tables.D2cRun[0].leaseOwner = 'in-flight-worker';
    await f.queue.enqueue('employee-a', f.id, input('later'));
    await f.fresh().promote();
    assert.equal(f.tables.D2cRun.length, 1, status);
    assert.equal((await f.queue.list('employee-a', f.id)).items.length, 1);
    await assert.rejects(
      f.queue.enqueue('employee-a', f.id, input('guidance', 'guidance')),
      reason(status === 'interrupted' ? 'SESSION_BUSY' : 'GUIDANCE_NOT_AVAILABLE'),
    );
    assert.equal(f.tables.D2cRun[0].runId, run.runId);
  }
});

test('bounded queue/text and failed dispatch roll back input and Run together', async () => {
  const f = await fixture();
  await assert.rejects(
    f.queue.enqueue('employee-a', f.id, { ...input('huge'), content: 'a'.repeat(65537) }),
    reason('INVALID_MESSAGE'),
  );
  const first = await f.queue.enqueue('employee-a', f.id, input('first'));
  f.failNext('D2cRun');
  await assert.rejects(f.queue.sendNow('employee-a', f.id, first.queueId));
  assert.equal(f.tables.D2cRun.length, 0);
  assert.equal((await f.queue.list('employee-a', f.id)).items[0].status, 'queued');
  for (let i = 1; i < messageQueueLimit; i++)
    await f.queue.enqueue('employee-a', f.id, input(`item-${i}`));
  await assert.rejects(
    f.queue.enqueue('employee-a', f.id, input('overflow')),
    reason('MESSAGE_QUEUE_FULL'),
  );
});

/** Real framework loop proves guidance waits for tools and is absent from specialist requests. */
test('ROOT model boundary sees queued guidance only after current tool completes; subagents cannot consume it', async (t) => {
  const model = new FakeStreamingChatModel({});
  let calls = 0,
    reads = 0,
    toolFinished = false;
  const observed: string[][] = [];
  t.mock.method(model, 'bindTools', () => {
    const index = calls++;
    model.chunks = [
      new AIMessageChunk(
        index === 0
          ? {
              content: '',
              tool_calls: [
                {
                  id: 'read-1',
                  name: 'read_file',
                  type: 'tool_call',
                  args: { path: 'a.txt', resource: false, offset: 0, length: 100 },
                },
              ],
            }
          : { content: 'done' },
      ),
    ];
    return model;
  });
  const invoke = model.invoke.bind(model);
  t.mock.method(model, 'invoke', async (...args: Parameters<typeof model.invoke>) => {
    const messages = args[0] as BaseMessage[];
    observed.push(messages.map((message) => message.text));
    return invoke(...args);
  });
  const fixture: AgentRunInput = {
    model,
    messages: [new HumanMessage('initial')],
    instructions: 'work',
    maxTurns: 4,
    contextBudgetTokens: 100000,
    signal: new AbortController().signal,
    assertLease: async () => {},
    readGuidance: async (applied) => {
      reads++;
      return toolFinished && !applied.includes('guide')
        ? [{ id: 'guide', message: { role: 'user', content: 'steer-after-tool' } }]
        : [];
    },
    tools: {
      list: async () => [],
      read: async () => {
        assert.equal(reads, 1);
        toolFinished = true;
        return 'file';
      },
      write: async () => '',
      remove: async () => '',
      figma: async () => '',
      rules: async () => '',
      slices: async () => '',
    },
  };
  await runAgent(fixture);
  assert.equal(calls, 2);
  assert.equal(reads, 2);
  assert.ok(observed[1].includes('steer-after-tool'));
  assert.ok(!observed[0].includes('steer-after-tool'));
  await runAgent({
    ...fixture,
    model: new FakeStreamingChatModel({ chunks: [new AIMessageChunk({ content: 'expert' })] }),
    specialist: 'design',
  });
  assert.equal(reads, 2);
});

test('real graph checkpoints guidance and applied watermark together, preserving it after reconstruction', async () => {
  const f = await fixture();
  const run = await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: 'initial',
    content: 'initial',
  });
  const lease = (await f.leases.claim(run.runId, 'worker'))!;
  const checkpoint = createRunCheckpointSaver(f.mysql, f.leases, lease);
  const model = new FakeStreamingChatModel({ chunks: [new AIMessageChunk({ content: 'done' })] });
  const read = async (applied: string[]) =>
    applied.includes('g1')
      ? []
      : [{ id: 'g1', message: { role: 'user' as const, content: 'durable guidance' } }];
  const build = () =>
    createAgent({ model, checkpointer: checkpoint, middleware: [createGuidanceMiddleware(read)] });
  const config = checkpoint.config();
  await build().invoke({ messages: [new HumanMessage('initial')] }, config);
  const state = await build().graph.getState(config);
  assert.deepEqual(state.values.guidanceApplied, ['g1']);
  assert.equal(
    state.values.messages.filter((message: BaseMessage) => message.id === 'g1').length,
    1,
  );
  await build().invoke({ messages: [new HumanMessage('next')] }, config);
  const after = await build().graph.getState(config);
  assert.equal(
    after.values.messages.filter((message: BaseMessage) => message.id === 'g1').length,
    1,
  );
});

test('attachments are reserved durably in order, survive upload expiry, and enter visible/model messages on delivery', async () => {
  for (const mode of ['queue', 'guidance'] as const) {
    const f = await fixture();
    if (mode === 'guidance')
      await f.messages.enqueue('employee-a', f.id, {
        clientRequestId: 'initial',
        content: 'initial',
      });
    for (const attachmentId of ['image-b', 'image-a'])
      f.tables.D2cMessageAttachment.push({
        attachmentId,
        sessionId: f.id,
        userId: 'employee-a',
        messageId: null,
        objectLocator: { provider: 'fake', fileName: attachmentId },
        expiresAt: new Date(Date.now() + 60000),
        mimeType: 'image/png',
        width: 10,
        height: 20,
        size: 100,
      });
    const item = await f.queue.enqueue('employee-a', f.id, {
      ...input('with-images', mode),
      content: '',
      attachmentIds: ['image-b', 'image-a'],
    });
    assert.ok(
      f.tables.D2cMessageAttachment.every(
        (row) => row.messageId === item.queueId && row.expiresAt === null,
      ),
    );
    if (mode === 'queue') await f.queue.promote();
    else {
      const lease = (await f.leases.claim(f.tables.D2cRun[0].runId, 'worker'))!;
      await consumeRunGuidance(f.mysql, f.leases, lease, [], () => {});
    }
    const message = f.tables.D2cTimeline.find(
      (row) => row.kind === 'message' && row.messageId === item.queueId,
    )!;
    assert.deepEqual(message.sdkItem.content, [
      { type: 'input_text', text: '' },
      { type: 'input_image', attachmentId: 'image-b' },
      { type: 'input_image', attachmentId: 'image-a' },
    ]);
    assert.deepEqual(
      message.displayPayload.attachments.map((item: { attachmentId: string }) => item.attachmentId),
      ['image-b', 'image-a'],
    );
    assert.deepEqual((await f.queue.list('employee-a', f.id)).items, []);
  }
});

test('consume/delete race has one serialized winner and never duplicates or retracts user messages', async () => {
  for (const deleteFirst of [true, false]) {
    const f = await fixture();
    const run = await f.messages.enqueue('employee-a', f.id, {
      clientRequestId: 'initial',
      content: 'initial',
    });
    const lease = (await f.leases.claim(run.runId, 'worker'))!;
    const item = await f.queue.enqueue('employee-a', f.id, input('race', 'guidance'));
    const remove = () => f.queue.remove('employee-a', f.id, item.queueId);
    const consume = () => consumeRunGuidance(f.mysql, f.leases, lease, [], () => {});
    const results = await Promise.allSettled(
      deleteFirst ? [remove(), consume()] : [consume(), remove()],
    );
    const consumed = results[deleteFirst ? 1 : 0];
    const removed = results[deleteFirst ? 0 : 1];
    assert.equal(consumed.status, 'fulfilled');
    const delivered =
      consumed.status === 'fulfilled' && Array.isArray(consumed.value) && consumed.value.length > 0;
    assert.equal(
      f.tables.D2cTimeline.filter((row) => row.kind === 'message' && row.messageId === item.queueId)
        .length,
      delivered ? 1 : 0,
    );
    assert.equal(removed.status, delivered ? 'rejected' : 'fulfilled');
  }
});

test('crash after guidance commit and before graph checkpoint recovers the same stable user ID from durable history', async () => {
  const f = await fixture();
  const run = await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: 'initial',
    content: 'initial',
  });
  const lease = (await f.leases.claim(run.runId, 'worker'))!;
  const item = await f.queue.enqueue('employee-a', f.id, input('survive-crash', 'guidance'));
  await consumeRunGuidance(f.mysql, f.leases, lease, [], () => {});
  const stored = f.tables.D2cTimeline.find(
    (row) => row.kind === 'message' && row.messageId === item.queueId,
  )!.sdkItem;
  assert.equal(stored.id, item.queueId);
  assert.equal(
    storedHistoryToMessages([stored])[0].id,
    item.queueId,
    'recovery loader must preserve durable guidance identity',
  );
  const checkpoint = createRunCheckpointSaver(f.mysql, f.leases, lease);
  const read = (applied: string[]) =>
    consumeRunGuidance(f.mysql, f.leases, lease, applied, () => {});
  const build = () =>
    createAgent({
      model: new FakeStreamingChatModel({ chunks: [new AIMessageChunk({ content: 'done' })] }),
      checkpointer: checkpoint,
      middleware: [createGuidanceMiddleware(read)],
    });
  await build().invoke({ messages: [new HumanMessage('initial')] }, checkpoint.config());
  const state = await build().graph.getState(checkpoint.config());
  assert.deepEqual(state.values.guidanceApplied, [item.queueId]);
  assert.equal(
    state.values.messages.filter((message: BaseMessage) => message.id === item.queueId).length,
    1,
  );
  assert.equal(
    f.tables.D2cTimeline.filter((row) => row.kind === 'message' && row.messageId === item.queueId)
      .length,
    1,
  );
});

test('guidance remaining after a failed Run is promoted automatically and send-now stays idempotent', async () => {
  const f = await fixture();
  const run = await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: 'initial',
    content: 'initial',
  });
  const lease = (await f.leases.claim(run.runId, 'worker'))!;
  const item = await f.queue.enqueue('employee-a', f.id, input('late-guidance', 'guidance'));
  await f.leases.settle(lease, 'failed');
  await f.queue.promote();
  assert.equal(f.tables.D2cRun.length, 2);
  await f.queue.sendNow('employee-a', f.id, item.queueId);
  assert.equal(f.tables.D2cRun.length, 2);
  assert.deepEqual((await f.queue.list('employee-a', f.id)).items, []);
});

test('persistent stop wins before guidance consumption and leaves it durably pending', async () => {
  const f = await fixture();
  const run = await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: 'initial',
    content: 'initial',
  });
  const lease = (await f.leases.claim(run.runId, 'worker'))!;
  const item = await f.queue.enqueue('employee-a', f.id, input('not-consumed', 'guidance'));
  await f.messages.requestStop('employee-a', f.id, run.runId);
  assert.deepEqual(await consumeRunGuidance(f.mysql, f.leases, lease, [], () => {}), []);
  assert.equal((await f.queue.list('employee-a', f.id)).items[0].queueId, item.queueId);
  assert.equal(f.tables.D2cTimeline.filter((row) => row.kind === 'message').length, 1);
});

test('equal Run timestamps still allow queued input after the latest failed Run', async () => {
  const f = await fixture();
  await f.messages.enqueue('employee-a', f.id, { clientRequestId: 'initial', content: 'initial' });
  const current = f.tables.D2cRun[0];
  Object.assign(current, { id: '2', createdAt: new Date(1700000000000), status: 'failed' });
  f.tables.D2cRun.unshift({
    ...current,
    id: '1',
    runId: 'older-run',
    clientRequestId: 'older-request',
    status: 'succeeded',
  });
  f.tables.D2cSession[0].activeRunId = null;
  await f.queue.enqueue('employee-a', f.id, input('pending-after-failure'));
  await f.queue.promote();
  assert.equal(f.tables.D2cRun.length, 3);
  assert.equal((await f.queue.list('employee-a', f.id)).items.length, 0);
});

test('worker queue discovery never visits queue-empty idle sessions or locks sessions with only tombstones', async () => {
  const f = await fixture();
  await f.sessions.create('employee-a', 'workspace-a', { name: 'unused', target: 'h5' });
  let start = f.queries.length;
  await f.queue.promote();
  assert.ok(f.queries.slice(start).every((query) => query.table === 'D2cTimeline'));
  const item = await f.queue.enqueue('employee-a', f.id, input('removed-before-tick'));
  await f.queue.remove('employee-a', f.id, item.queueId);
  start = f.queries.length;
  await f.fresh().promote();
  assert.ok(f.queries.slice(start).every((query) => query.table === 'D2cTimeline'));
  assert.equal(f.tables.D2cRun.length, 0);
});
