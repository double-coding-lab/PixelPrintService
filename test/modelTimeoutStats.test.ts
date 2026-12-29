import { getEventFailure } from '../web/src/workspace/timeline';
import type { TimelineEntry } from '../web/src/workspace/types';
import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseD2cRuntimeConfig } from '../src/config/d2c';
import { createDeepModel } from '../src/functions/d2c/run/agent/model';
import {
  observeModelRequest,
  type ModelActivity,
} from '../src/functions/d2c/run/agent/modelActivity';
import { modelRetryPlan } from '../src/functions/d2c/run/agent/modelRetry';
import { summarizeModelStats, updateModelUsage } from '../src/functions/d2c/run/agent/usage';
import { readRunDiagnostics } from '../src/functions/d2c/run/diagnostics';
import { diagnoseRunFailure, RunExecutionError } from '../src/functions/d2c/run/errors';
import { createRunLeases } from '../src/functions/d2c/run/leases';
import { createRunPersistence } from '../src/functions/d2c/run/persistence';
import { DiagnosticsContent } from '../web/src/workspace/DiagnosticsPanel';
import { messageFixture } from './helpers/messages';

test('统一超时覆盖每个模型，冻结到轮次，旧快照有默认值，非法配置不回显原值', async () => {
  const f = await messageFixture();
  const config = {
    ...f.runtime,
    modelConfigs: [
      f.runtime.modelConfigs[0],
      { ...f.runtime.modelConfigs[0], MODEL_NAME: 'other', firstChunkTimeoutMs: 3000 },
    ],
    d2c: {
      ...f.runtime.d2c,
      modelTimeouts: { firstChunkTimeoutMs: 1000, requestTimeoutMs: 600000 },
    },
  };
  const runtime = parseD2cRuntimeConfig(config);
  for (const model of runtime.modelConfigs) {
    assert.equal(model.firstChunkTimeoutMs, 1000);
    assert.equal(model.requestTimeoutMs, 600000);
  }
  for (const invalid of [999, 600001, 1000.5, null, 'invalid-value']) {
    assert.throws(
      () =>
        parseD2cRuntimeConfig({
          ...config,
          d2c: { ...config.d2c, modelTimeouts: { firstChunkTimeoutMs: invalid } },
        }),
      /modelTimeouts\.firstChunkTimeoutMs$/,
    );
  }
  Object.assign(f.runtime, runtime);
  const queued = await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: randomUUID(),
    content: '检查页面',
  });
  const leases = createRunLeases(f.mysql, { leaseMs: 60000, now: async () => Date.now() });
  const lease = await leases.claim(queued.runId, 'model-worker');
  assert.ok(lease);
  const store = createRunPersistence(f.mysql, leases, lease, {
    limits: runtime.d2c.limits,
    notify() {},
    redact: (value) => value,
  });
  runtime.modelConfigs[0].firstChunkTimeoutMs = 2500;
  assert.equal((await store.load()).model.firstChunkTimeoutMs, 1000);
  delete f.tables.D2cRun[0].modelSnapshot.firstChunkTimeoutMs;
  assert.equal((await store.load()).model.firstChunkTimeoutMs, 45000);
});

test(
  '真实 SDK 连接、空块、慢速完成、流中总超时和主动取消相互独立',
  { timeout: 10000 },
  async (t) => {
    const server = createServer((req, res) => {
      req.resume();
      const path = req.url!;
      if (path.includes('silent')) return;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (data: object) =>
        res.write(
          'data: ' +
            JSON.stringify({
              id: 'local',
              model: 'sample',
              object: 'chat.completion.chunk',
              ...data,
            }) +
            '\n\n',
        );
      const write = (delta: object) =>
        send({ choices: [{ index: 0, delta, finish_reason: null }] });
      write({ role: 'assistant', content: '' });
      if (path.includes('empty')) return;
      write({ content: 'ok' });
      if (path.includes('stalled')) return;
      setTimeout(() => {
        send({
          choices: [],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 2,
            total_tokens: 12,
            prompt_cache_hit_tokens: 3,
            prompt_cache_miss_tokens: 7,
          },
        });
        res.end('data: [DONE]\n\n');
      }, 1250);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    await Promise.all(
      ['silent', 'empty', 'slow', 'stalled', 'silent-total', 'silent-cancel'].map(async (path) => {
        const total = path === 'silent-total' || path === 'stalled';
        const model = createDeepModel({
          baseURL: 'http://127.0.0.1:' + address.port + '/' + path,
          apiKey: 'local-only',
          name: 'sample',
          source: 'user',
          contextBudgetTokens: 4096,
          firstChunkTimeoutMs: path === 'silent-total' ? 3000 : 1000,
          requestTimeoutMs: total ? 1500 : 4000,
        });
        const events: ModelActivity[] = [];
        const controller = new AbortController();
        if (path === 'silent-cancel') setTimeout(() => controller.abort(), 100);
        const attempt = path === 'empty' ? 2 : 0;
        const call = observeModelRequest(
          'summary',
          () => model.invoke('sample', { signal: controller.signal }),
          async (event) => {
            events.push(event);
          },
          controller.signal,
          (err) => modelRetryPlan(err, attempt),
          { retryIndex: attempt },
        );
        if (path === 'slow') {
          assert.equal((await call).text, 'ok');
          assert.equal(events[1].tokenUsage?.cached_tokens, 3);
          assert.equal(events[1].source, 'user');
          assert.equal(events[1].model, 'sample');
        } else if (path === 'silent-cancel') {
          await assert.rejects(call);
          assert.equal(events[1].interrupted, true);
          assert.equal(events[1].retryAttempt, undefined);
        } else {
          await assert.rejects(call, (error) => {
            const failure = diagnoseRunFailure(error).failure;
            assert.equal(
              failure.code,
              total ? 'MODEL_REQUEST_TIMEOUT' : 'MODEL_FIRST_CHUNK_TIMEOUT',
            );
            assert.match(failure.message, /个人模型 sample/);
            assert.equal(failure.modelWait?.attempt, attempt + 1);
            assert.equal(failure.modelWait?.limitMs, total ? 1500 : 1000);
            return true;
          });
          assert.equal(events[1].status, 'failed');
          assert.equal(events[1].retryAttempt, attempt === 2 ? undefined : 1);
          assert.equal(events[1].firstChunkMs !== undefined, path === 'stalled');
          const usage = updateModelUsage(updateModelUsage(null, events[0]), events[1]);
          assert.equal(usage.firstChunkTimeouts, Number(!total));
          assert.equal(usage.requestTimeouts, Number(total));
        }
        assert.doesNotMatch(JSON.stringify(events), /local-only|127\.0\.0\.1/);
      }),
    );
  },
);

test('缓存计数优先使用同源 SDK 数据，原始值缺失、冲突与零命中分开处理', async () => {
  for (const [sdk, raw, expected] of [
    [4, { prompt_tokens: 20, prompt_cache_hit_tokens: 8 }, 4],
    [undefined, { prompt_tokens: 20, prompt_cache_hit_tokens: 8 }, undefined],
    [undefined, { prompt_tokens_details: { cached_tokens: 0 } }, 0],
    [undefined, { prompt_cache_hit_tokens: 3, prompt_cache_miss_tokens: 8 }, undefined],
    [undefined, { prompt_cache_hit_tokens: 3, prompt_cache_miss_tokens: 7 }, 3],
    [undefined, {}, undefined],
    [11, {}, undefined],
  ] as const) {
    const events: ModelActivity[] = [];
    await observeModelRequest(
      'generation',
      () => ({
        usage_metadata: {
          input_tokens: 10,
          output_tokens: 2,
          total_tokens: 12,
          input_token_details: { cache_read: sdk },
        },
        response_metadata: { usage: raw },
      }),
      async (event) => {
        events.push(event);
      },
    );
    assert.equal(events[1].tokenUsage?.cached_tokens, expected);
    assert.equal(events[1].tokenUsage?.input_tokens, 10);
  }
});

test('诊断按来源与模型分别汇总，跨轮按输入加权，未上报保留未知，中断不计失败', async () => {
  const f = await messageFixture();
  const queued = await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: randomUUID(),
    content: '检查页面',
  });
  const leases = createRunLeases(f.mysql, { leaseMs: 60000, now: async () => Date.now() });
  const lease = await leases.claim(queued.runId, 'stats-worker');
  assert.ok(lease);
  const store = createRunPersistence(f.mysql, leases, lease, {
    limits: f.runtime.d2c.limits,
    notify() {},
    redact: (value) => value,
  });
  const base = {
    scope: 'generation',
    model: 'same',
    source: 'platform',
    status: 'completed',
  } as const;
  const tokenUsage = { input_tokens: 20, output_tokens: 2, total_tokens: 22 };
  for (const patch of [
    { firstChunkMs: 0, tokenUsage: { ...tokenUsage, cached_tokens: 0 } },
    { firstChunkMs: 100, tokenUsage },
    {
      status: 'failed',
      diagnosticFailure: diagnoseRunFailure(
        new RunExecutionError('MODEL_FIRST_CHUNK_TIMEOUT', {
          stage: 'model',
          modelWait: { model: 'same', source: 'platform', attempt: 2, limitMs: 45000 },
        }),
      ).failure,
    },
    { status: 'failed', interrupted: true },
    { source: 'user', tokenUsage },
    { model: 'other', tokenUsage: { ...tokenUsage, cached_tokens: 5 } },
  ] as const) {
    const end = { ...base, ...patch, operationId: randomUUID() };
    await store.recordModelActivity({
      scope: base.scope,
      operationId: end.operationId,
      status: 'started',
    });
    await store.recordModelActivity(end);
    await store.recordModelActivity(end);
  }
  const snapshot = await readRunDiagnostics(f.mysql, 'employee-a', f.id, queued.runId);
  const rows = snapshot.execution.selected.modelStats!;
  assert.equal(rows.length, 3);
  assert.equal(rows[0].successRate, 2 / 3);
  assert.equal(rows[0].averageFirstChunkMs, 50);
  assert.equal(rows[0].cacheHitRate, 0);
  assert.equal(rows[1].cacheHitRate, null);
  assert.equal(rows[1].averageFirstChunkMs, null);
  assert.equal(rows[2].cacheHitRate, 0.25);
  const second = updateModelUsage(null, {
    ...base,
    operationId: randomUUID(),
    firstChunkMs: 500,
    tokenUsage: { input_tokens: 80, output_tokens: 2, total_tokens: 82, cached_tokens: 50 },
  });
  const session = summarizeModelStats([{ usage: f.tables.D2cRun[0].usage }, { usage: second }]);
  assert.equal(session[0].cacheHitRate, 0.5);
  assert.equal(session[0].averageFirstChunkMs, 200);
  assert.equal(session[0].successRate, 0.75);
  const html = renderToStaticMarkup(
    React.createElement(DiagnosticsContent, { snapshot, now: Date.now() }),
  );
  assert.match(html, /平台模型 same 首包超时（第 2 次尝试，限时 45 秒）/);
  assert.match(html, /个人 · same/);
  assert.match(html, /平台 · same/);
  assert.match(html, /66\.67%/);
  assert.match(html, /缓存命中率<\/dt><dd>未知/);
  assert.match(html, /缓存命中率<\/dt><dd>0%/);
  assert.match(html, /50 ms/);
});

test('会话与诊断展示同一超时原因，异常字段不会进入页面', () => {
  const describe = (code: string, model: string) =>
    getEventFailure({
      kind: 'run_status',
      data: {
        status: 'failed',
        failure: {
          code,
          stage: 'model',
          modelWait: { source: 'user', model, attempt: 1, limitMs: 1000 },
        },
      },
    } as TimelineEntry)?.message;
  assert.equal(
    describe('MODEL_FIRST_CHUNK_TIMEOUT', 'demo'),
    '个人模型 demo 首包超时（第 1 次尝试，限时 1 秒）',
  );
  assert.equal(describe('MODEL_REQUEST_TIMEOUT', 'https://example.org/'), '模型请求总时长超限');
});
