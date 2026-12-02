import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { HumanMessage } from '@langchain/core/messages';
import { stampRetryable } from '@langchain/core/errors';
import { createDeepModel } from '../src/functions/d2c/run/agent/model';
import { runAgent } from '../src/functions/d2c/run/agent/agent';
import { modelRetryPlan, modelNetworkFailure } from '../src/functions/d2c/run/agent/modelRetry';
import { deepGenerationFailure } from '../src/functions/d2c/run/agent/run';
import { diagnoseRunFailure, RunExecutionError } from '../src/functions/d2c/run/errors';

const config = {
  baseURL: 'https://example.invalid/v1',
  apiKey: 'offline-fixture',
  name: 'deepseek-flash',
  contextBudgetTokens: 80000,
  requestTimeoutMs: 1000,
};

/** 等待 SDK 自己的超时信号，不手工伪造 SDK 抛出的异常类型。 */
function hang(_url: unknown, init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    assert.ok(init?.signal);
    init.signal.addEventListener(
      'abort',
      () => reject(new DOMException('offline fixture', 'AbortError')),
      { once: true },
    );
  });
}

/** 最小有效 Chat Completions 流，走真实 SDK 内容/工具转换。 */
function stream(delta: object, finishReason: string) {
  return new Response(
    'data: ' +
      JSON.stringify({
        id: 'fixture',
        object: 'chat.completion.chunk',
        created: 0,
        model: config.name,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      }) +
      '\n\ndata: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

test('真实 SDK 超时包装保留安全重试分类，普通同名错误与取消保持终止', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = hang;
  try {
    await assert.rejects(createDeepModel(config).invoke('offline fixture'), (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, 'TimeoutError');
      assert.deepEqual(modelRetryPlan(error, 0), { delayMs: 250, attempt: 1, rateLimited: false });
      assert.equal(modelRetryPlan(error, 2), undefined);
      assert.equal(modelNetworkFailure(error), 'NETWORK_TIMEOUT');
      const classified = deepGenerationFailure(
        new RunExecutionError('MODEL_REQUEST_FAILED', { stage: 'model' }, error),
        new AbortController().signal,
      );
      assert.equal(classified.code, 'NETWORK_TIMEOUT');
      assert.equal(diagnoseRunFailure(classified).diagnostics.errorType, 'TimeoutError');
      return true;
    });
    const ordinary = Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    assert.equal(modelRetryPlan(ordinary, 0), undefined);
    assert.equal(modelNetworkFailure(ordinary), undefined);
    const cancelled = stampRetryable(
      Object.assign(new Error('stop'), { name: 'AbortError' }),
      true,
    );
    assert.equal(modelRetryPlan(cancelled, 0), undefined);
    assert.equal(modelNetworkFailure(cancelled), undefined);
  } finally {
    globalThis.fetch = original;
  }
});

test('真实SDK和Agent循环：工具成功后超时可续作，不重新执行已完成工具', async () => {
  const original = globalThis.fetch;
  let calls = 0,
    lists = 0;
  const events: Array<{ status: string; retryAttempt?: number }> = [];
  globalThis.fetch = async (url, init) => {
    calls++;
    if (calls === 1)
      return stream(
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              index: 0,
              id: 'list-fixture',
              type: 'function',
              function: { name: 'list_files', arguments: '{}' },
            },
          ],
        },
        'tool_calls',
      );
    if (calls === 2) return hang(url, init);
    return stream({ role: 'assistant', content: 'done' }, 'stop');
  };
  const forbidden = async (): Promise<never> => {
    throw new Error('unexpected tool');
  };
  try {
    await runAgent({
      model: createDeepModel(config),
      messages: [new HumanMessage('offline fixture')],
      instructions: 'fixture',
      contextBudgetTokens: 80000,
      maxTurns: 6,
      signal: new AbortController().signal,
      assertLease: async () => {},
      tools: {
        list: async () => {
          lists++;
          return [];
        },
        read: forbidden,
        write: forbidden,
        remove: forbidden,
        figma: forbidden,
        rules: forbidden,
        slices: forbidden,
      },
      onModelActivity: async (event) => {
        events.push(event);
      },
    });
    assert.equal(calls, 3);
    assert.equal(lists, 1);
    assert.ok(events.some((event) => event.status === 'failed' && event.retryAttempt === 1));
    assert.equal(events.at(-1)?.status, 'completed');
  } finally {
    globalThis.fetch = original;
  }
});

test('真实SDK持续超时受原三次请求、共享上限与用户停止约束', async () => {
  const original = globalThis.fetch;
  const forbidden = async (): Promise<never> => {
    throw new Error('unexpected tool');
  };
  try {
    for (const mode of ['exhausted', 'limit', 'cancel'] as const) {
      let calls = 0;
      const controller = new AbortController();
      globalThis.fetch = async (url, init) => {
        calls++;
        return hang(url, init);
      };
      await assert.rejects(
        runAgent({
          model: createDeepModel(config),
          messages: [new HumanMessage('offline fixture')],
          instructions: 'fixture',
          contextBudgetTokens: 80000,
          maxTurns: mode === 'limit' ? 1 : 6,
          signal: controller.signal,
          assertLease: async () => {},
          tools: {
            list: forbidden,
            read: forbidden,
            write: forbidden,
            remove: forbidden,
            figma: forbidden,
            rules: forbidden,
            slices: forbidden,
          },
          onModelActivity: async (event) => {
            if (mode === 'cancel' && event.retryAfterMs !== undefined)
              setTimeout(() => controller.abort(new Error('USER_STOPPED')), 10);
          },
        }),
      );
      assert.equal(calls, mode === 'exhausted' ? 3 : 1);
    }
  } finally {
    globalThis.fetch = original;
  }
});
