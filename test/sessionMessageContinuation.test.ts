import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { messageFixture } from './helpers/messages';
import {
  createMessageService,
  type MessageServiceOptions,
} from '../src/functions/d2c/session/messages';
import { createMessageQueueService, consumeRunGuidance } from '../src/functions/d2c/session/queue';
import { createRunLeases } from '../src/functions/d2c/run/leases';
import { replayHistory } from '../src/functions/d2c/run/history';
import { storedHistoryToMessages } from '../src/functions/d2c/run/agent/history';

const input = (clientRequestId: string) => ({ clientRequestId, content: clientRequestId });
const queuedInput = (id: string) => ({ ...input(id), mode: 'queue' as const });

/** 使用既有事务替身验证业务原子性，不模拟真实 MySQL 隔离级别或工具执行。 */
async function fixture() {
  const f = await messageFixture();
  const leases = createRunLeases(f.mysql, { leaseMs: 60000, now: async () => 1700000000000 });
  const queue = createMessageQueueService(f.mysql, { readConfig: () => f.runtime });
  const initial = await f.messages.enqueue('employee-a', f.id, input('initial'));
  return { ...f, leases, queue, initial };
}

/** 保留旧调用和文件修订，构造已释放租约但缺少工具回执的历史中断。 */
function interrupted(f: Awaited<ReturnType<typeof fixture>>) {
  Object.assign(f.tables.D2cRun[0], {
    status: 'interrupted',
    stage: 'interrupted',
    stopRequested: true,
    error: { reason: 'WORKER_INTERRUPTED' },
  });
  f.tables.D2cTimeline.push({
    entryId: 'unfinished-call',
    sessionId: f.id,
    runId: f.initial.runId,
    seq: 3,
    kind: 'tool_call',
    toolCallId: 'unfinished',
    completed: true,
    sdkItem: { type: 'function_call', callId: 'unfinished', name: 'write_file', arguments: '{}' },
    displayPayload: { callId: 'unfinished', name: 'write_file', status: 'started' },
  });
  Object.assign(f.tables.D2cSession[0], { timelineSeq: 3, fileRevision: 7 });
}

for (const mode of ['new', 'queued', 'send-now'] as const) {
  test(`interrupted -> ${mode}: repair and cancel precede a new task, preserving files and idempotency`, async () => {
    const f = await fixture();
    interrupted(f);
    const files = structuredClone(f.tables.D2cFile);
    const run = async () => {
      if (mode === 'new') return f.messages.enqueue('employee-a', f.id, input('new-demand'));
      const item = await f.queue.enqueue('employee-a', f.id, queuedInput('new-demand'));
      if (mode === 'queued') await f.queue.promote();
      else await f.queue.sendNow('employee-a', f.id, item.queueId);
    };
    await run();
    await run();
    assert.equal(f.tables.D2cRun.length, 2);
    const [old, next] = f.tables.D2cRun;
    assert.equal(old.status, 'cancelled');
    assert.equal(old.cancelRequested, true);
    assert.deepEqual(old.error, { reason: 'WORKER_INTERRUPTED' });
    assert.equal(next.status, 'queued');
    assert.equal(next.resumeFromRunId, null, 'new demand must not resume the old graph');
    assert.equal(next.baseFileRevision, 7);
    assert.equal(f.tables.D2cSession[0].activeRunId, next.runId);
    assert.deepEqual(f.tables.D2cFile, files);
    const recovery = f.tables.D2cTimeline.filter((row) => row.displayPayload?.recovered);
    assert.equal(recovery.length, 1);
    assert.equal(JSON.parse(recovery[0].sdkItem.output.text).outcome, 'unknown');
    const cancellation = f.tables.D2cTimeline.find(
      (row) => row.runId === old.runId && row.displayPayload?.status === 'cancelled',
    )!;
    const message = f.tables.D2cTimeline.find((row) => row.runId === next.runId)!;
    assert.ok(recovery[0].seq < cancellation.seq && cancellation.seq < message.seq);
    assert.doesNotThrow(() => replayHistory(f.tables.D2cTimeline as never));
    assert.deepEqual(await f.queue.list('employee-a', f.id), { items: [] });
  });
}

test('explicit resume keeps its original semantics rather than becoming a fresh demand', async () => {
  const f = await fixture();
  interrupted(f);
  const next = await f.messages.resume('employee-a', f.id, f.initial.runId, 'explicit-resume');
  const again = await f.messages.resume('employee-a', f.id, f.initial.runId, 'explicit-resume');
  assert.deepEqual(next, again);
  assert.equal(f.tables.D2cRun[1].resumeFromRunId, f.initial.runId);
  assert.equal(f.tables.D2cTimeline.filter((row) => row.kind === 'message').length, 1);
  assert.equal(f.tables.D2cTimeline.at(-1)!.displayPayload.action, 'resume');
});

test('a queued demand waits while stop is pending, then advances only after lease settlement', async () => {
  const f = await fixture();
  const lease = (await f.leases.claim(f.initial.runId, 'worker-with-tool'))!;
  assert.ok(lease);
  const item = await f.queue.enqueue('employee-a', f.id, queuedInput('after-stop'));
  await f.messages.requestStop('employee-a', f.id, f.initial.runId);
  assert.equal(f.tables.D2cRun[0].status, 'stopping');
  await Promise.all([f.queue.promote(), f.queue.promote()]);
  await assert.rejects(f.messages.enqueue('employee-a', f.id, input('racing-demand')), {
    reason: 'MESSAGE_QUEUE_PENDING',
  });
  assert.equal(f.tables.D2cRun.length, 1);
  assert.equal(f.tables.D2cRun[0].leaseOwner, lease.owner);
  assert.equal((await f.queue.list('employee-a', f.id)).items[0].queueId, item.queueId);
  assert.equal(await f.leases.settle(lease, 'interrupted'), true);
  // 独立 Worker 各有分页游标；当前实例的扫描游标也可在后续 tick 回绕。
  await Promise.all(
    [0, 1].map(() => createMessageQueueService(f.mysql, { readConfig: () => f.runtime }).promote()),
  );
  assert.equal(f.tables.D2cRun.length, 2);
  assert.equal(f.tables.D2cRun[0].status, 'cancelled');
  assert.equal(f.tables.D2cRun[1].clientRequestId, 'after-stop');
  assert.equal(await f.leases.heartbeat(lease), null, 'old lease cannot resume writes');
});

test('running/stop-requested/waiting and any residual interrupted lease cannot start concurrently', async () => {
  for (const patch of [
    { status: 'running' },
    { status: 'running', stopRequested: true },
    { status: 'stopping' },
    { status: 'waiting_input' },
    { status: 'interrupted', leaseOwner: 'old-worker' },
    { status: 'interrupted', leaseExpiresAt: new Date(0) },
  ]) {
    const f = await fixture();
    Object.assign(f.tables.D2cRun[0], patch);
    const before = structuredClone(f.tables);
    await assert.rejects(f.messages.enqueue('employee-a', f.id, input('unsafe-demand')), {
      reason: 'SESSION_BUSY',
    });
    assert.deepEqual(f.tables, before);
    await f.queue.enqueue('employee-a', f.id, queuedInput('waiting-demand'));
    await f.queue.promote();
    assert.equal(f.tables.D2cRun.length, 1);
    assert.equal((await f.queue.list('employee-a', f.id)).items.length, 1);
    assert.equal(f.tables.D2cSession[0].activeRunId, f.initial.runId);
  }
});

test('ordinary failed settlement allows the next queued demand, without resuming or clearing the error', async () => {
  const f = await fixture();
  const lease = (await f.leases.claim(f.initial.runId, 'worker'))!;
  await f.queue.enqueue('employee-a', f.id, queuedInput('after-failure'));
  await f.leases.settle(lease, 'failed');
  const error = structuredClone(f.tables.D2cRun[0].error);
  await Promise.all([f.queue.promote(), f.queue.promote()]);
  assert.equal(f.tables.D2cRun.length, 2);
  assert.equal(f.tables.D2cRun[0].status, 'failed');
  assert.deepEqual(f.tables.D2cRun[0].error, error);
  assert.equal(f.tables.D2cRun[1].resumeFromRunId, null);
  assert.equal(f.tables.D2cRun[1].clientRequestId, 'after-failure');
});

test('unauthorized attempts and failed new Run writes cannot release or partially repair an interrupted Run', async () => {
  const f = await fixture();
  interrupted(f);
  const before = structuredClone(f.tables);
  await assert.rejects(f.messages.enqueue('employee-b', f.id, input('forbidden')), {
    statusCode: 404,
  });
  for (const table of ['D2cTimeline', 'D2cRun', 'D2cSession']) {
    f.failNext(table);
    await assert.rejects(f.messages.enqueue('employee-a', f.id, input('retryable')));
    assert.deepEqual(f.tables, before);
    assert.equal(f.hints.length, 1);
  }
  await f.messages.enqueue('employee-a', f.id, input('retryable'));
  assert.equal(f.tables.D2cRun.length, 2);
});

test('concurrent retries after interruption create one new task and one history repair', async () => {
  const f = await fixture();
  interrupted(f);
  const results = await Promise.all([
    f.messages.enqueue('employee-a', f.id, input('same-new-demand')),
    f.messages.enqueue('employee-a', f.id, input('same-new-demand')),
  ]);
  assert.deepEqual(results[0], results[1]);
  assert.equal(f.tables.D2cRun.length, 2);
  assert.equal(f.tables.D2cTimeline.filter((row) => row.displayPayload?.recovered).length, 1);
});

test('a snapshot freeze error rejects the new demand and rolls back cancellation and repaired history', async () => {
  const f = await fixture();
  interrupted(f);
  const before = structuredClone(f.tables);
  const failure = new Error('snapshot storage unavailable');
  const messages = createMessageService(f.mysql, {
    readConfig: () => f.runtime,
    freezeBeforeMessage: async () => {
      throw failure;
    },
  });
  await assert.rejects(
    messages.enqueue('employee-a', f.id, input('freeze-fails')),
    (e) => e === failure,
  );
  assert.deepEqual(f.tables, before);
  assert.equal(f.tables.D2cSession[0].activeRunId, f.initial.runId);
});

/** Hook 仅写既有版本表作为事务探针，实际版本冻结实现由 version service 提供。 */
async function hookFixture() {
  const f = await messageFixture();
  const committed: string[] = [];
  const options: MessageServiceOptions = {
    readConfig: () => f.runtime,
    freezeBeforeMessage: async (userId, messageId, session, workspace, transaction) => {
      assert.equal(userId, 'employee-a');
      const state = transaction as unknown as { sequelize: unknown; finished?: string };
      assert.equal(state.sequelize, f.mysql);
      assert.equal(state.finished, undefined);
      assert.equal(session.sessionId, f.id);
      assert.equal(workspace.workspaceId, 'workspace-a');
      assert.ok(!f.tables.D2cTimeline.some((row) => row.messageId === messageId));
      const existing = f.tables.D2cVersion.find((row) => row.fileRevision === session.fileRevision);
      const versionId = existing?.versionId ?? `baseline-r${session.fileRevision}`;
      if (!existing)
        await f.mysql.models.D2cVersion.create(
          {
            versionId,
            sessionId: session.sessionId,
            clientRequestId: `auto:baseline:${session.fileRevision}`,
            fileRevision: session.fileRevision,
          },
          { transaction },
        );
      transaction.afterCommit(() => {
        committed.push(messageId);
      });
      return { versionId, throughSeq: session.timelineSeq };
    },
  };
  return {
    ...f,
    committed,
    options,
    messages: createMessageService(f.mysql, options),
    queue: createMessageQueueService(f.mysql, options),
  };
}

test('normal input freezes once before the user event in its transaction; retries/conflicts/resume do not refreeze', async () => {
  const f = await hookFixture();
  const first = await f.messages.enqueue('employee-a', f.id, input('with-baseline'));
  await f.messages.enqueue('employee-a', f.id, input('with-baseline'));
  await assert.rejects(
    f.messages.enqueue('employee-a', f.id, { ...input('with-baseline'), content: 'different' }),
    { reason: 'REQUEST_CONFLICT' },
  );
  assert.equal(f.tables.D2cVersion.length, 1);
  assert.deepEqual(f.committed, [first.messageId]);
  const context = f.tables.D2cTimeline[0].sdkItem.branchBaseline;
  assert.deepEqual(context, { throughSeq: 0, versionId: 'baseline-r0' });
  f.tables.D2cRun[0].status = 'interrupted';
  await f.messages.resume('employee-a', f.id, first.runId, 'resume-no-new-message');
  assert.equal(f.tables.D2cVersion.length, 1);
  assert.equal(f.committed.length, 1);
});

test('queue freezes at send time with stable queueId, keeping original file/throughSeq after promotion', async () => {
  const f = await hookFixture();
  const initial = await f.messages.enqueue('employee-a', f.id, input('initial'));
  Object.assign(f.tables.D2cRun[0], { status: 'running', leaseOwner: 'executing' });
  Object.assign(f.tables.D2cSession[0], { fileRevision: 3 });
  const sentSeq = f.tables.D2cSession[0].timelineSeq;
  const item = await f.queue.enqueue('employee-a', f.id, queuedInput('queued-baseline'));
  await f.queue.enqueue('employee-a', f.id, queuedInput('queued-baseline'));
  const frozen = structuredClone(f.tables.D2cVersion[1]);
  assert.equal(frozen.fileRevision, 3);
  const queued = f.tables.D2cTimeline.find((row) => row.displayPayload?.queueId === item.queueId)!;
  assert.deepEqual(queued.sdkItem.branchBaseline, {
    throughSeq: sentSeq,
    versionId: frozen.versionId,
  });
  Object.assign(f.tables.D2cRun[0], { status: 'interrupted', leaseOwner: null });
  Object.assign(f.tables.D2cSession[0], { fileRevision: 9 });
  await f.queue.promote();
  await f.queue.sendNow('employee-a', f.id, item.queueId);
  assert.equal(f.tables.D2cRun[0].runId, initial.runId);
  assert.equal(f.tables.D2cRun[1].baseFileRevision, 9);
  assert.deepEqual(f.tables.D2cVersion[1], frozen);
  assert.equal(f.tables.D2cVersion.length, 2);
  assert.deepEqual(f.committed, [initial.messageId, item.queueId]);
  assert.equal(
    f.tables.D2cTimeline.find((row) => row.runId === f.tables.D2cRun[1].runId)!.messageId,
    item.queueId,
  );
  const promoted = f.tables.D2cTimeline.find((row) => row.runId === f.tables.D2cRun[1].runId)!;
  assert.deepEqual(promoted.sdkItem.branchBaseline, queued.sdkItem.branchBaseline);
  assert.equal(promoted.sdkItem.branchBaseline.throughSeq, sentSeq);
});

test('guidance freezes on enqueue and is not frozen again on idle dispatch or send-now', async () => {
  for (const mode of ['guidance', 'queue'] as const) {
    const f = await hookFixture();
    const item = await f.queue.enqueue('employee-a', f.id, { ...input('idle-send'), mode });
    await f.queue.sendNow('employee-a', f.id, item.queueId);
    assert.equal(f.tables.D2cVersion.length, 1);
    assert.deepEqual(f.committed, [item.queueId]);
  }
});

test('freeze and message/queue writes roll back together, without afterCommit callbacks', async () => {
  for (const queued of [false, true]) {
    for (const table of ['D2cVersion', 'D2cTimeline']) {
      const f = await hookFixture();
      const before = structuredClone(f.tables);
      f.failNext(table);
      await assert.rejects(
        queued
          ? f.queue.enqueue('employee-a', f.id, queuedInput('atomic'))
          : f.messages.enqueue('employee-a', f.id, input('atomic')),
      );
      assert.deepEqual(f.tables, before);
      assert.deepEqual(f.committed, []);
      const result = queued
        ? await f.queue.enqueue('employee-a', f.id, queuedInput('atomic'))
        : await f.messages.enqueue('employee-a', f.id, input('atomic'));
      assert.ok(result);
      assert.equal(f.tables.D2cVersion.length, 1);
      assert.equal(f.committed.length, 1);
    }
  }
});

test('consecutive messages at one file revision reuse a version and persist only private per-message cutoffs', async () => {
  const f = await hookFixture();
  for (const id of ['first', 'second', 'third']) {
    const result = await f.messages.enqueue('employee-a', f.id, input(id));
    await f.messages.cancelQueued('employee-a', f.id, result.runId);
  }
  const messages = f.tables.D2cTimeline.filter((row) => row.kind === 'message');
  assert.equal(f.tables.D2cVersion.length, 1);
  assert.equal(f.tables.D2cVersionFile.length, 0);
  assert.equal(new Set(messages.map((row) => row.sdkItem.branchBaseline.versionId)).size, 1);
  assert.deepEqual(
    messages.map((row) => row.sdkItem.branchBaseline.throughSeq),
    [0, 3, 6],
  );
  for (const row of messages) {
    assert.deepEqual(Object.keys(row.sdkItem.branchBaseline).sort(), ['throughSeq', 'versionId']);
    assert.equal(row.sdkItem.content, row.displayPayload.text);
  }
  const model = storedHistoryToMessages(replayHistory(f.tables.D2cTimeline as never));
  assert.deepEqual(
    model.map((message) => message.content),
    ['first', 'second', 'third'],
  );
  assert.doesNotMatch(JSON.stringify(model), /branchBaseline|baseline-r0|throughSeq/);
  assert.doesNotMatch(
    JSON.stringify(await f.sessions.timeline('employee-a', f.id)),
    /branchBaseline|baseline-r0|throughSeq/,
  );
});

test('queue transitions retain a small private anchor, with no anchor in public queue or model guidance', async () => {
  const f = await hookFixture();
  const initial = await f.messages.enqueue('employee-a', f.id, input('initial'));
  const leases = createRunLeases(f.mysql, { leaseMs: 60000, now: async () => 1700000000000 });
  const lease = (await leases.claim(initial.runId, 'worker'))!;
  const item = await f.queue.enqueue('employee-a', f.id, { ...input('guide'), mode: 'guidance' });
  const guidance = await consumeRunGuidance(f.mysql, leases, lease, [], () => {});
  assert.equal(guidance.length, 1);
  assert.doesNotMatch(JSON.stringify(guidance), /branchBaseline|baseline-r0|throughSeq/);
  const rows = f.tables.D2cTimeline.filter((row) => row.displayPayload?.queueId === item.queueId);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.deepEqual(row.sdkItem, { branchBaseline: { versionId: 'baseline-r0', throughSeq: 3 } });
    assert.equal(row.displayPayload.branchBaseline, undefined);
  }
  const delivered = f.tables.D2cTimeline.find((row) => row.messageId === item.queueId)!;
  assert.deepEqual(delivered.sdkItem.branchBaseline, rows[0].sdkItem.branchBaseline);
  assert.doesNotMatch(
    JSON.stringify(await f.queue.list('employee-a', f.id)),
    /branchBaseline|baseline-r0|throughSeq/,
  );
  assert.doesNotMatch(
    JSON.stringify(await f.sessions.timeline('employee-a', f.id)),
    /branchBaseline|baseline-r0|throughSeq/,
  );
  assert.equal(f.tables.D2cVersion.length, 1);
});

test('queue anchor metadata is excluded from complete model history replay', async () => {
  const f = await hookFixture();
  const first = await f.messages.enqueue('employee-a', f.id, input('first'));
  await f.queue.enqueue('employee-a', f.id, queuedInput('queued'));
  await f.messages.cancelQueued('employee-a', f.id, first.runId);
  await f.queue.promote();
  const model = storedHistoryToMessages(replayHistory(f.tables.D2cTimeline as never));
  assert.deepEqual(
    model.map((message) => message.content),
    ['first', 'queued'],
  );
  assert.doesNotMatch(JSON.stringify(model), /branchBaseline|baseline-r0|throughSeq/);
});

test('an installed freeze hook returning no valid anchor rejects input atomically; absent hooks remain compatible', async () => {
  for (const returned of [
    undefined,
    null,
    {},
    { versionId: 'valid', throughSeq: -1 },
    { versionId: 'bad/id', throughSeq: 0 },
    { versionId: 'valid', throughSeq: 1000 },
  ]) {
    for (const queued of [false, true]) {
      const f = await messageFixture();
      const options: MessageServiceOptions = {
        readConfig: () => f.runtime,
        freezeBeforeMessage: async () => returned,
      };
      const before = structuredClone(f.tables);
      await assert.rejects(
        queued
          ? createMessageQueueService(f.mysql, options).enqueue(
              'employee-a',
              f.id,
              queuedInput('invalid-anchor'),
            )
          : createMessageService(f.mysql, options).enqueue(
              'employee-a',
              f.id,
              input('invalid-anchor'),
            ),
        { reason: 'BRANCH_BASELINE_UNAVAILABLE' },
      );
      assert.deepEqual(f.tables, before);
    }
  }
  const f = await messageFixture();
  await f.messages.enqueue('employee-a', f.id, input('legacy-without-hook'));
  assert.equal(f.tables.D2cTimeline[0].sdkItem.branchBaseline, undefined);
});

test('中断的动画导入补记未知结果，恢复模型可识别工具名且不重放写入', async () => {
  const f = await fixture();
  interrupted(f);
  const pending = f.tables.D2cTimeline.find((row) => row.toolCallId === 'unfinished')!;
  pending.sdkItem.name = 'import_lottie';
  pending.sdkItem.arguments = JSON.stringify({ path: 'animation.json' });
  pending.displayPayload.name = 'import_lottie';
  const files = structuredClone(f.tables.D2cFile);
  await f.messages.enqueue('employee-a', f.id, input('next'));
  const recovered = f.tables.D2cTimeline.filter((row) => row.displayPayload?.recovered);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].sdkItem.name, 'import_lottie');
  const history = storedHistoryToMessages(replayHistory(f.tables.D2cTimeline as never));
  const output = history.find(
    (message) => message.type === 'tool' && message.name === 'import_lottie',
  );
  assert.ok(output);
  assert.equal(JSON.parse(output.text).outcome, 'unknown');
  assert.deepEqual(f.tables.D2cFile, files);
});
