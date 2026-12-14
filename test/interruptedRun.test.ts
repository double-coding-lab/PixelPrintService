import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { messageFixture } from './helpers/messages';
import { replayHistory } from '../src/functions/d2c/run/history';
import { createFileService } from '../src/functions/d2c/files/service';
import { createWorkspaceService } from '../src/functions/d2c/workspace/service';

/** 构造已失去执行租约且有工具结果缺失的旧轮次，不调用真实模型或数据库。 */
async function interruptedFixture() {
  const f = await messageFixture();
  const queued = await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: 'old',
    content: '生成页面',
  });
  Object.assign(f.tables.D2cRun[0], {
    status: 'interrupted',
    stage: 'interrupted',
    heartbeatAt: new Date(),
    error: { reason: 'LEASE_EXPIRED' },
  });
  f.tables.D2cTimeline.push({
    entryId: 'call',
    sessionId: f.id,
    runId: queued.runId,
    seq: 3,
    kind: 'tool_call',
    toolCallId: 'call-a',
    completed: true,
    sdkItem: { type: 'function_call', callId: 'call-a', name: 'figma', arguments: '{}' },
    displayPayload: { callId: 'call-a', name: 'figma', status: 'started' },
  });
  f.tables.D2cSession[0].timelineSeq = 3;
  return { ...f, runId: queued.runId };
}

test('明确结束中断轮次后保留历史，补记未知结果并允许新消息；重复结束不解锁新轮次', async () => {
  const f = await interruptedFixture();
  assert.equal((await f.sessions.get('employee-a', f.id)).activeRunStatus, 'interrupted');
  const result = await f.messages.endInterrupted('employee-a', f.id, f.runId);
  assert.equal(result.status, 'cancelled');
  assert.equal(f.tables.D2cSession[0].activeRunId, null);
  assert.deepEqual(f.tables.D2cRun[0].error, { reason: 'LEASE_EXPIRED' });
  assert.equal(f.tables.D2cTimeline[2].entryId, 'call');
  assert.equal(f.tables.D2cTimeline[3].displayPayload.status, 'interrupted');
  assert.equal(f.tables.D2cTimeline[3].displayPayload.recovered, true);
  assert.equal(f.tables.D2cTimeline[4].displayPayload.status, 'cancelled');
  assert.deepEqual(f.hints.at(-1), { sessionId: f.id, seq: 5 });
  assert.equal(replayHistory(f.tables.D2cTimeline as never).length, 3);
  const next = await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: 'new',
    content: '检查已有产物后继续',
  });
  const count = f.tables.D2cTimeline.length;
  await f.messages.endInterrupted('employee-a', f.id, f.runId);
  assert.equal(f.tables.D2cSession[0].activeRunId, next.runId);
  assert.equal(f.tables.D2cTimeline.length, count);
  assert.equal(replayHistory(f.tables.D2cTimeline as never).length, 4);
});

test('明确结束中断轮次后可编辑文件、软删除会话和工作区，产物与历史保留', async () => {
  const f = await interruptedFixture();
  await f.messages.endInterrupted('employee-a', f.id, f.runId);
  const files = createFileService(f.mysql, () => ({ textFileBytes: 1000, filesPerSession: 10 }));
  await files.create('employee-a', f.id, {
    path: 'Page.tsx',
    content: 'export default () => null;',
    baseFileRevision: 0,
  });
  await f.sessions.remove('employee-a', f.id);
  const workspaces = createWorkspaceService(f.mysql, { templateRoot: '/unused' });
  await workspaces.remove('employee-a', 'workspace-a');
  assert.ok(f.tables.D2cSession[0].deletedAt);
  assert.ok(f.tables.D2cWorkspace[0].deletedAt);
  assert.equal(f.tables.D2cFile.length, 1);
  assert.equal(f.tables.D2cRun[0].status, 'cancelled');
  assert.equal(f.tables.D2cTimeline.length, 6);
});

test('结束中断轮次拒绝运行状态、残留租约、跨用户及失配轮次', async () => {
  for (const patch of [
    { status: 'running' },
    { status: 'queued' },
    { status: 'stopping' },
    { status: 'paused' },
    { leaseOwner: 'old-worker' },
    { leaseExpiresAt: new Date() },
  ]) {
    const f = await interruptedFixture();
    Object.assign(f.tables.D2cRun[0], patch);
    await assert.rejects(f.messages.endInterrupted('employee-a', f.id, f.runId), {
      reason: 'RUN_NOT_INTERRUPTED',
    });
    assert.equal(f.tables.D2cSession[0].activeRunId, f.runId);
    assert.equal(f.tables.D2cTimeline.length, 3);
  }
  const f = await interruptedFixture();
  await assert.rejects(f.messages.endInterrupted('employee-b', f.id, f.runId), { statusCode: 404 });
  await assert.rejects(f.messages.endInterrupted('employee-a', f.id, 'missing'), {
    reason: 'RUN_NOT_FOUND',
  });
  f.tables.D2cSession[0].activeRunId = 'newer';
  await assert.rejects(f.messages.endInterrupted('employee-a', f.id, f.runId), {
    reason: 'RUN_CONFLICT',
  });
});

test('结束中断事务任何写入失败均保留占用，不通知、不留下部分补记', async () => {
  for (const table of ['D2cTimeline', 'D2cRun', 'D2cSession']) {
    const f = await interruptedFixture();
    const before = structuredClone(f.tables);
    f.failNext(table);
    await assert.rejects(f.messages.endInterrupted('employee-a', f.id, f.runId));
    assert.deepEqual(f.tables, before);
    assert.equal(f.hints.length, 1);
  }
});
