import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DiagnosticsContent, taskElapsed } from '../web/src/workspace/DiagnosticsPanel';
import type { SessionDiagnostics } from '../web/src/workspace/types';

/** 不同任务采用刻意相差悬殊的耗时，防止误用整会话总计。 */
function fixture(): SessionDiagnostics {
  const scope = (elapsedMs: number, runningCount = 0) => ({
    elapsedMs,
    runningCount,
    runCount: 1,
    complete: true,
    usage: { requests: 1, reportedRequests: 1, totalTokens: 10, usageComplete: true },
  });
  return {
    sessionId: 'session',
    runId: 'task-a-child',
    timelineSeq: 1,
    observedAt: '2026-12-05T00:00:00Z',
    status: 'running',
    modelName: null,
    createdAt: null,
    finishedAt: null,
    elapsedMs: 1000,
    sessionElapsedMs: 3600000,
    sessionRunningCount: 1,
    lease: { expiresAt: null, expired: false },
    runs: [],
    current: null,
    steps: [],
    hasMore: false,
    checkpoint: { available: false, savedAt: null, scope: 'session', continuation: 'none' },
    usage: { requests: 1, reportedRequests: 1, inputTokens: 5, outputTokens: 5, totalTokens: 10 },
    failure: null,
    execution: {
      selected: scope(1000, 1),
      recoveryChain: { ...scope(60000, 1), runCount: 2 },
      session: scope(3600000, 1),
      resumeFromRunId: 'task-a',
      interruption: null,
    },
  };
}

test('只累计当前任务及其恢复链，其他任务的用时和运行数量不进入显示', () => {
  const snapshot = fixture();
  const now = Date.parse(snapshot.observedAt) + 5000;
  assert.equal(taskElapsed(snapshot, now), 65000);
  snapshot.sessionElapsedMs = 7200000;
  snapshot.sessionRunningCount = 20;
  snapshot.execution!.session.elapsedMs = 7200000;
  snapshot.execution!.session.runningCount = 20;
  assert.equal(taskElapsed(snapshot, now), 65000);
  const html = renderToStaticMarkup(React.createElement(DiagnosticsContent, { snapshot, now }));
  assert.match(html, /当前任务耗时<\/span><strong>1 分 5 秒/);
  assert.doesNotMatch(html, /累计执行时间|2 小时/);
  const sessionScope = html.slice(html.indexOf('aria-label="整会话统计"')).split('</dl>')[0];
  assert.doesNotMatch(sessionScope, /累计区间耗时/);
  snapshot.runId = 'task-b';
  snapshot.execution!.resumeFromRunId = null;
  snapshot.execution!.recoveryChain = {
    ...snapshot.execution!.selected,
    elapsedMs: 2000,
    runningCount: 0,
  };
  assert.equal(taskElapsed(snapshot, now), 2000);
});

test('暂停与等待不累计空闲，恢复只续计任务，缺失或不完整的链条保持未知', () => {
  const snapshot = fixture();
  const now = Date.parse(snapshot.observedAt) + 3600000;
  snapshot.status = 'waiting_input';
  snapshot.execution!.recoveryChain.runningCount = 0;
  assert.equal(taskElapsed(snapshot, now), 60000);
  snapshot.execution!.recoveryChain.complete = false;
  assert.equal(taskElapsed(snapshot, now), null);
  snapshot.execution!.recoveryChain.complete = true;
  snapshot.execution!.recoveryChain.elapsedMs = null;
  assert.equal(taskElapsed(snapshot, now), null);
  delete snapshot.execution;
  assert.equal(taskElapsed(snapshot, now), 1000);
  snapshot.status = 'running';
  assert.equal(taskElapsed(snapshot, Date.parse(snapshot.observedAt) + 2000), 3000);
  snapshot.observedAt = 'invalid';
  assert.equal(taskElapsed(snapshot, now), 1000);
  snapshot.elapsedMs = null;
  assert.equal(taskElapsed(snapshot, now), null);
  snapshot.elapsedMs = 0;
  assert.equal(taskElapsed(snapshot, now), 0);
  snapshot.runId = null;
  assert.equal(taskElapsed(snapshot, now), null);
});
