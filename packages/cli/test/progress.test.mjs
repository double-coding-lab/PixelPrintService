import assert from 'node:assert/strict';
import test from 'node:test';
import { watchProgress } from '../lib/progress.mjs';
import { ApiClient } from '../lib/http.mjs';

const event = (seq, status) => ({
  sessionId: 's1',
  runId: 'r1',
  seq,
  kind: 'run_status',
  data: { status },
});

test('轮次在timeline与摘要查询之间完成时必须补读终态，不能返回旧running', async () => {
  let reads = 0;
  const output = [];
  const client = {
    data: async (route) =>
      route.includes('/timeline')
        ? { entries: [event(++reads, reads === 1 ? 'running' : 'succeeded')], hasMore: false }
        : { activeRunId: null, activeRunStatus: null },
  };
  const result = await watchProgress(client, 's1', {
    runId: 'r1',
    emit: (type, data) => output.push({ type, ...data }),
    timeoutMs: 2000,
  });
  assert.equal(reads, 2);
  assert.equal(result.status, 'succeeded');
  assert.equal(output.filter((x) => x.type === 'progress').at(-1).status, 'succeeded');
});

test('会话摘要503仍可有界重连，游标与终态保持一致', async () => {
  let sessionReads = 0;
  let completed = false;
  const output = [];
  const client = {
    data: async (route) => {
      if (route.includes('/timeline')) return { entries: [event(1, 'running')], hasMore: false };
      if (++sessionReads === 1) {
        const error = new Error('temporary');
        error.retryable = true;
        throw error;
      }
      return {
        activeRunId: completed ? null : 'r1',
        activeRunStatus: completed ? null : 'running',
      };
    },
    response: async () => {
      completed = true;
      return {
        response: new Response(
          `event: run_status\ndata: ${JSON.stringify(event(2, 'succeeded'))}\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        ),
      };
    },
  };
  const result = await watchProgress(client, 's1', {
    runId: 'r1',
    emit: (type, data) => output.push({ type, ...data }),
    timeoutMs: 5000,
  });
  assert.ok(sessionReads >= 3);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.nextSeq, 2);
  assert.ok(output.some((x) => x.type === 'connection'));
});

test('正文中途断流标记可重试，完整但无效JSON不伪装为网络故障', async () => {
  const interrupted = new ApiClient('https://platform.example.test', 'fixture', {
    fetch: async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error('connection reset'));
          },
        }),
      ),
  });
  await assert.rejects(interrupted.data('/api/test'), (error) => error.retryable === true);
  const invalid = new ApiClient('https://platform.example.test', 'fixture', {
    fetch: async () => new Response('{broken'),
  });
  await assert.rejects(invalid.data('/api/test'), (error) => error.retryable === false);
});
