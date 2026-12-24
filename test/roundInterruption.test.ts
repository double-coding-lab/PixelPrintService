import assert from 'node:assert/strict';
import test from 'node:test';
import { projectConversationRound } from '../web/src/workspace/roundProjection';
import type { TimelineEntry } from '../web/src/workspace/types';

/** 以同一轮的开始与中断事件覆盖实时更新和历史回放。 */
function project(data: TimelineEntry['data'], active: boolean) {
  const start: TimelineEntry = {
    entryId: 'start',
    sessionId: 's',
    runId: 'run-a',
    seq: 1,
    kind: 'run_status',
    data: { status: 'running' },
    at: '2026-11-04T00:00:00.000Z',
  };
  const pause = {
    ...start,
    entryId: 'pause',
    seq: 806,
    at: '2026-11-04T00:00:22.000Z',
    data: { status: 'interrupted', ...data },
  };
  return projectConversationRound([start, pause], active);
}

const failure = {
  stage: 'worker' as const,
  code: 'WORKER_INTERRUPTED' as const,
  errorId: '11111111-1111-4111-8111-111111111111',
  message: '后台任务已中断',
  suggestion: '已保存内容保留',
};

test('普通中断不渲染独立记录，保留暂停状态和时长', () => {
  for (const active of [true, false]) {
    for (const data of [{}, { failure }]) {
      const round = project(data, active);
      assert.equal(round.status, 'interrupted');
      assert.equal(round.active, false);
      assert.equal(round.durationMs, 22000);
      assert.ok([...round.foreground, ...round.process].every((item) => item.seq !== 806));
    }
  }
});

test('需要用户处理的中断、超时和存储错误仍然可见', () => {
  for (const data of [
    { failure: { ...failure, requiresUser: true } },
    { feedback: { action: 'user', code: 'NEEDS_USER', message: '请处理' } },
    { failure: { ...failure, code: 'RUN_TIMEOUT' } },
    { failure: { ...failure, code: 'STORAGE_FAILED' } },
  ] satisfies TimelineEntry['data'][]) {
    assert.ok(project(data, true).foreground.some((item) => item.seq === 806));
  }
});
