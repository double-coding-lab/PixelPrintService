import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { replayHistory } from '../src/functions/d2c/run/history';
import { createMessageQueueService } from '../src/functions/d2c/session/queue';
import { createRunLeases, type RunLease } from '../src/functions/d2c/run/leases';
import { createRunPersistence } from '../src/functions/d2c/run/persistence';
import { messageFixture } from './helpers/messages';

const anchor = { versionId: 'frozen-version', throughSeq: 2 };
const metadata = () => ({
  completed: true,
  kind: 'stage',
  sdkItem: { branchBaseline: { ...anchor } },
  displayPayload: { action: 'message_queue', status: 'queued' },
});

test('queue metadata is excluded from tool batches without crossing or hiding real messages', () => {
  const user = {
    completed: true,
    kind: 'message',
    sdkItem: { role: 'user', content: 'request', branchBaseline: anchor },
  };
  const call = {
    completed: true,
    kind: 'tool_call',
    runId: 'run-a',
    toolCallId: 'read',
    sdkItem: { type: 'function_call', name: 'read_file', callId: 'read', arguments: '{}' },
  };
  const result = {
    completed: true,
    kind: 'tool_result',
    runId: 'run-a',
    toolCallId: 'read',
    sdkItem: {
      type: 'function_call_result',
      name: 'read_file',
      callId: 'read',
      status: 'completed',
      output: 'file',
    },
  };
  const rows = [
    user,
    call,
    metadata(),
    result,
    { ...metadata(), displayPayload: { action: 'message_queue', status: 'delivered' } },
  ];
  assert.deepEqual(replayHistory(rows), [user.sdkItem, call.sdkItem, result.sdkItem]);
  assert.throws(() => replayHistory([user, call, metadata()]), { code: 'HISTORY_INVALID' });
  assert.throws(() => replayHistory([...rows, result]), { code: 'HISTORY_INVALID' });
  assert.throws(() => replayHistory([user, call, metadata(), user, result]), {
    code: 'HISTORY_INVALID',
  });
});

test('queue tags cannot hide tool calls, user messages, malformed anchors or unrelated private payloads', () => {
  const row = metadata();
  for (const sdkItem of [
    {
      branchBaseline: anchor,
      type: 'function_call',
      callId: 'hidden',
      name: 'write_file',
      arguments: '{}',
    },
    { branchBaseline: anchor, role: 'user', content: 'hidden' },
    { branchBaseline: { ...anchor, throughSeq: -1 } },
    { branchBaseline: { ...anchor, throughSeq: 4294967295 } },
    { branchBaseline: { ...anchor, versionId: 'wrong/id' } },
    { branchBaseline: { ...anchor, content: 'hidden' } },
    { branchBaseline: null },
    {},
  ])
    assert.throws(() => replayHistory([{ ...row, sdkItem }]), { code: 'HISTORY_INVALID' });
  for (const variant of [
    { ...row, kind: 'message' },
    { ...row, kind: 'tool_result' },
    { ...row, displayPayload: { action: 'other_stage' } },
  ])
    assert.throws(() => replayHistory([variant]), { code: 'HISTORY_INVALID' });
  assert.deepEqual(
    replayHistory([{ ...row, sdkItem: null }]),
    [],
    'old queue rows remain compatible',
  );
});

test('full prepare repairs old missing tool results with private queue anchors, once and without tool replay', async () => {
  const f = await messageFixture();
  const leases = createRunLeases(f.mysql, { leaseMs: 60000, now: async () => 1700000000000 });
  const persistence = (lease: RunLease) =>
    createRunPersistence(f.mysql, leases, lease, {
      limits: f.runtime.d2c.limits,
      notify: () => {},
      redact: (value) => value,
    });
  const first = await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: 'first',
    content: 'initial',
  });
  const oldLease = (await leases.claim(first.runId, 'old-worker'))!;
  const old = persistence(oldLease);
  await old.load();
  await old.record({
    kind: 'tool_call',
    name: 'read_file',
    callId: 'lost-result',
    sdkItem: { type: 'function_call', callId: 'lost-result', name: 'read_file', arguments: '{}' },
  });
  const queue = createMessageQueueService(f.mysql, {
    readConfig: () => f.runtime,
    freezeBeforeMessage: async (_eid, _messageId, session) => ({
      versionId: 'frozen-version',
      throughSeq: session.timelineSeq,
    }),
  });
  const queued = await queue.enqueue('employee-a', f.id, {
    clientRequestId: 'next',
    content: 'new demand',
    mode: 'queue',
  });
  // 模拟旧部署未补回执的失败状态；新 Worker 的 prepare 必须仍能修复。
  Object.assign(f.tables.D2cRun[0], {
    status: 'failed',
    stage: 'failed',
    leaseOwner: null,
    leaseExpiresAt: null,
  });
  f.tables.D2cSession[0].activeRunId = null;
  await queue.promote();
  const lease = (await leases.claim(f.tables.D2cRun[1].runId, 'new-worker'))!;
  const next = persistence(lease);
  await next.load();
  await next.load();
  const repaired = f.tables.D2cTimeline.filter((row) => row.displayPayload?.recovered);
  assert.equal(repaired.length, 1);
  assert.equal(JSON.parse(repaired[0].sdkItem.output.text).outcome, 'unknown');
  const history = replayHistory(f.tables.D2cTimeline as never);
  assert.equal(history.length, 4);
  assert.deepEqual(
    history.filter((item) => 'role' in item).map((item) => 'content' in item && item.content),
    ['initial', 'new demand'],
  );
  assert.equal(
    f.tables.D2cTimeline.find((row) => row.messageId === queued.queueId)!.sdkItem.branchBaseline
      .versionId,
    'frozen-version',
  );
});
