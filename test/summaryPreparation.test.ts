import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import { FakeToolCallingModel } from 'langchain';
import { MemorySaver } from '@langchain/langgraph-checkpoint';
import { createHistoryArchive } from '../src/functions/d2c/run/agent/archive';
import { createContextSummary } from '../src/functions/d2c/run/agent/summary';
import { loadSummaryReceipt } from '../src/functions/d2c/run/agent/summaryReceipt';
import { runAgent } from '../src/functions/d2c/run/agent/agent';
import { estimateTokens } from '../src/functions/d2c/run/agent/tokens';

const goal = new HumanMessage({ id: 'current', content: '保留本轮要求' });
const history = [new AIMessage(' data'.repeat(4350)), goal];
const read = { id: 'r1', name: 'read_file', args: { path: 'page.tsx', resource: false } };
const receipt = new ToolMessage({
  name: 'read_file',
  tool_call_id: 'r1',
  content: ' facts'.repeat(2300),
});
/** 用显式信号控制模型与持久化顺序，兼容 ES2022。 */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
/** 独立会话归档，准备和前台各自按真实前缀核验。 */
function fixture() {
  const saver = Object.assign(new MemorySaver(), {
    config: (namespace = '', id?: string) => ({
      configurable: {
        thread_id: 'summary-preparation',
        checkpoint_ns: namespace,
        ...(id ? { checkpoint_id: id } : {}),
      },
    }),
  });
  const archive = createHistoryArchive({ checkpoint: saver as never, guard: async () => {} });
  const controller = new AbortController();
  const model = new FakeToolCallingModel();
  let allowed = true;
  let prepared: Promise<void> | undefined;
  const counts = { requests: 0, usage: 0, observed: 0 };
  model._generate = async () => {
    const message = new AIMessage('交接摘要');
    return { generations: [{ message, text: message.text }] };
  };
  const config = {
    archive,
    model,
    budget: 12000,
    overhead: () => 2000,
    signal: controller.signal,
    historicalSourceInputId: goal.id,
    beforeRequest: async () => {
      counts.requests++;
    },
    recordUsage: (_value: AIMessage, summary: boolean) => {
      assert.equal(summary, true);
      counts.usage++;
    },
    observe: async (action: () => Promise<AIMessage>) => {
      counts.observed++;
      return action();
    },
    preparation: { allowed: () => allowed, track: (task: Promise<void>) => (prepared = task) },
  };
  const middleware = createContextSummary(config);
  const invoke = async (messages: BaseMessage[], answer: AIMessage, instance = middleware) => {
    let outgoing: BaseMessage[] = [];
    await instance.wrapModelCall(
      {
        model,
        messages,
        tools: [],
        state: {},
        systemMessage: new SystemMessage('系统约束'),
      } as never,
      (request) => {
        outgoing = request.messages;
        return answer;
      },
    );
    return outgoing;
  };
  return {
    config,
    model,
    controller,
    archive,
    counts,
    middleware,
    invoke,
    prepared: () => prepared,
    deny: () => {
      allowed = false;
    },
  };
}

test('达到预算的单批读取在持久化期间准备，前台等待同一份摘要，重建后不重复计费', async () => {
  const f = fixture();
  const call = new AIMessage({ content: '', tool_calls: [read] });
  const messages = [...history, call, receipt];
  await f.invoke(history, call);
  assert.equal(f.prepared(), undefined);
  const gate = deferred();
  const started = deferred();
  f.model._generate = async () => {
    started.resolve();
    await gate.promise;
    const message = new AIMessage('预计算摘要');
    return { generations: [{ message, text: message.text }] };
  };
  f.middleware.prepareRead(receipt);
  const task = f.prepared();
  assert.ok(task);
  f.middleware.prepareRead(receipt);
  assert.equal(f.prepared(), task);
  await started.promise;
  const foreground = f.invoke(messages, new AIMessage('继续'));
  gate.resolve();
  const output = await foreground;
  assert.ok(output.some((m) => m.text.includes('预计算摘要')));
  assert.ok(output.includes(goal));
  assert.ok(output.includes(receipt));
  assert.ok(await loadSummaryReceipt(f.archive, messages));
  await f.invoke(messages, new AIMessage('续作'), createContextSummary(f.config));
  assert.deepEqual(f.counts, { requests: 1, observed: 1, usage: 1 });
  assert.equal(
    await loadSummaryReceipt(f.archive, [new AIMessage('不同前缀'), ...messages.slice(1)]),
    undefined,
  );
});

test('短读取、预算不足、验收混合批次、未收齐及失败回执不抢占请求', async () => {
  for (const scenario of ['short', 'budget', 'mixed', 'partial', 'error']) {
    const f = fixture();
    const extra = {
      ...read,
      id: 'r2',
      name: scenario === 'mixed' ? 'inspect_preview' : 'read_file',
    };
    const call = new AIMessage({
      content: '',
      tool_calls: ['mixed', 'partial'].includes(scenario) ? [read, extra] : [read],
    });
    await f.invoke(history, call);
    if (scenario === 'budget') f.deny();
    f.middleware.prepareRead(
      new ToolMessage({
        name: 'read_file',
        tool_call_id: 'r1',
        content: scenario === 'short' ? '短' : receipt.text,
        status: scenario === 'error' ? 'error' : 'success',
      }),
    );
    if (scenario === 'mixed')
      f.middleware.prepareRead(new ToolMessage({ ...receipt, tool_call_id: 'r2' }));
    assert.equal(f.prepared(), undefined, scenario);
    assert.equal(f.counts.requests, 0);
  }
});

test('取消中的预计算不提交回执，不得重新启动前台摘要', async () => {
  const f = fixture();
  const call = new AIMessage({ content: '', tool_calls: [read] });
  await f.invoke(history, call);
  f.config.beforeRequest = async () => {
    f.controller.abort(new Error('CANCELLED'));
  };
  f.middleware.prepareRead(receipt);
  await assert.rejects(f.prepared()!, /CANCELLED|abort/i);
  await assert.rejects(
    f.invoke([...history, call, receipt], new AIMessage('继续')),
    /CANCELLED|abort/i,
  );
  assert.equal(await f.archive.load('/history/compaction_receipt.json'), undefined);
  assert.equal(f.counts.usage, 0);
});

test(
  '真实图在读取回执持久化结束前开始摘要，下一轮生成只消费一次',
  { timeout: 15000 },
  async (t) => {
    const { archive, model } = fixture();
    model.bindTools = () => model;
    let reads = 0,
      roots = 0,
      summaries = 0,
      saving = false;
    const started = deferred();
    model._generate = async (messages: BaseMessage[]) => {
      const summary = messages[0].text.startsWith('压缩以下对话资料');
      if (summary) {
        summaries++;
        started.resolve();
        assert.ok(
          saving,
          '预计算应与保存回执重叠 roots=' + roots + ' reads=' + reads + ' summaries=' + summaries,
        );
      } else {
        roots++;
        if (roots === 2) assert.ok(messages.some((m) => m.text.includes('交接旧资料')));
      }
      const message = summary
        ? new AIMessage('交接旧资料')
        : roots === 1
          ? new AIMessage({ content: '', tool_calls: [read] })
          : new AIMessage('继续');
      return { generations: [{ message, text: message.text }] };
    };
    const unexpected = async () => assert.fail('不可调用其他工具');
    const old = new AIMessage(' data'.repeat(14500));
    t.diagnostic('历史估算Token ' + estimateTokens(old.toDict()));
    const result = await runAgent({
      model,
      historyArchive: archive,
      signal: new AbortController().signal,
      maxTurns: 5,
      contextBudgetTokens: 40000,
      instructions: '只读资料',
      assertLease: async () => {},
      messages: [old, goal],
      tools: {
        list: unexpected,
        write: unexpected,
        remove: unexpected,
        figma: unexpected,
        rules: unexpected,
        slices: unexpected,
        read: async () => {
          reads++;
          return ' facts'.repeat(10400);
        },
      },
      onMessage: async (message) => {
        if (!ToolMessage.isInstance(message)) return;
        saving = true;
        await Promise.race([
          started.promise,
          new Promise((resolve) => setTimeout(resolve, 3000).unref()),
        ]);
        saving = false;
      },
    });
    assert.deepEqual(
      { roots, reads, summaries, usage: result.usage.summaryRequests },
      { roots: 2, reads: 1, summaries: 1, usage: 1 },
    );
  },
);
