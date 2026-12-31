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
import { modelContextView } from '../src/functions/d2c/run/agent/context';
import { estimateTokens } from '../src/functions/d2c/run/agent/tokens';

function fixture() {
  const saver = Object.assign(new MemorySaver(), {
    config: (namespace = '', id?: string) => ({
      configurable: {
        thread_id: 'local-history-budget',
        checkpoint_ns: namespace,
        ...(id ? { checkpoint_id: id } : {}),
      },
    }),
  });
  return createHistoryArchive({ checkpoint: saver as never, guard: async () => {} });
}
function batch(
  id: string,
  name: string,
  content: ToolMessage['content'],
  status: 'error' | 'success' = 'success',
) {
  return [
    new AIMessage({ content: '', tool_calls: [{ id, name, args: { path: 'page.tsx' } }] }),
    new ToolMessage({ name, tool_call_id: id, content, status }),
  ];
}
const current = new HumanMessage({ id: 'current', content: '六张券背景改为45%-65%，保留布局' });
const guidance = new HumanMessage({ id: 'guidance', content: '已应用guidance：保持按钮文字不变' });
function history() {
  return [
    new HumanMessage('旧需求：保持设计约束'),
    ...Array.from(
      { length: 16 },
      (_, i) => new AIMessage(`历史分析${i}：` + '旧阶段已处理的布局与重复工具说明。'.repeat(180)),
    ),
    ...batch(
      'failure',
      'check_rules',
      '{"ok":false,"code":"RULES_FAILED","message":"RECENT_FAILURE"}',
      'error',
    ),
    ...batch('visual', 'inspect_preview', [
      { type: 'image_url', image_url: { url: 'capture://actual-evidence' } },
    ]),
    ...batch(
      'read-after-failure',
      'read_file',
      '{"content":"CURRENT_SOURCE","offset":0,"totalCharacters":14,"nextOffset":null}',
    ),
    current,
    guidance,
    ...batch(
      'current-source',
      'read_file',
      '{"content":"REAL_CURRENT_SOURCE","offset":0,"totalCharacters":19,"nextOffset":null}',
    ),
  ];
}
async function prepare(
  localEdit: boolean,
  messages: BaseMessage[] = history(),
  archive = fixture(),
  id: string | undefined = current.id,
  state: Record<string, unknown> = { guidanceApplied: ['guidance'] },
) {
  let summaries = 0;
  let coverageViews = 0;
  const model = new FakeToolCallingModel();
  model._generate = async () => {
    summaries++;
    const message = new AIMessage('旧阶段交接：保留设计约束，按完整历史快照回查细节。');
    return { generations: [{ text: message.text, message }] };
  };
  const middleware = createContextSummary({
    archive,
    model,
    budget: 1000000,
    overhead: () => 1000,
    signal: new AbortController().signal,
    beforeRequest: async () => {},
    recordUsage() {},
    view: (m) => {
      const view = modelContextView(m, 1000000);
      coverageViews += view.filter(
        (message) =>
          ToolMessage.isInstance(message) &&
          message.text.includes('"type":"context_read_remainder"'),
      ).length;
      assert.equal(view.length, m.length, '视图不能改变原始event索引');
      for (const [index, message] of view.entries()) {
        assert.equal(message.id, m[index].id);
        assert.equal(message.type, m[index].type);
        if (ToolMessage.isInstance(message))
          assert.equal(message.tool_call_id, (m[index] as ToolMessage).tool_call_id);
        if (AIMessage.isInstance(message))
          assert.deepEqual(
            message.tool_calls?.map((call) => call.id),
            (m[index] as AIMessage).tool_calls?.map((call) => call.id),
          );
      }
      return view;
    },
    historicalSourceInputId: id,
    localEdit,
  });
  let output: BaseMessage[] = [];
  const result = await middleware.wrapModelCall!(
    { model, messages, state, tools: [], systemMessage: new SystemMessage('系统约束') } as never,
    (async (request: { messages: BaseMessage[] }) => {
      output = request.messages;
      return new AIMessage('继续');
    }) as never,
  );
  return {
    output,
    summaries,
    coverageViews,
    archive,
    event: (
      result as {
        update?: { _summarizationEvent?: { cutoffIndex: number; summaryMessage: BaseMessage } };
      }
    ).update?._summarizationEvent,
  };
}

test('局部编辑在1M硬预算之前压缩继承历史，当前输入、guidance、最近失败、源码与图像逐字保留', async (t) => {
  const messages = history();
  const raw = JSON.stringify(messages.map((m) => m.toDict()));
  const baseline = await prepare(false, messages);
  assert.equal(baseline.summaries, 0);
  const archive = fixture();
  const optimized = await prepare(true, messages, archive);
  assert.ok(optimized.summaries > 0);
  for (const m of [current, guidance, ...messages.slice(-2), ...messages.slice(17, 21)])
    assert.ok(optimized.output.includes(m), m.text);
  const before = estimateTokens(baseline.output.map((m) => m.toDict()));
  const after = estimateTokens(optimized.output.map((m) => m.toDict()));
  assert.ok(after < before * 0.4, `${before} -> ${after}`);
  t.diagnostic(
    `1M窗口局部首轮输入估算Token：${before} -> ${after}，减少${((1 - after / before) * 100).toFixed(1)}%；摘要请求${optimized.summaries}`,
  );
  assert.equal(JSON.stringify(messages.map((m) => m.toDict())), raw);
  const summary = optimized.output.find((m) => m.additional_kwargs.lc_source === 'summarization');
  assert.ok(summary);
  const snapshot = summary.text.match(/\/history\/snapshot_[a-f0-9]+\.json/)?.[0];
  assert.ok(snapshot);
  assert.equal(await archive.load(snapshot), raw);
  // 新中间件/旧会话恢复由持久回执复用，不再次支付摘要请求。
  const recovered = await prepare(true, messages, archive);
  assert.equal(recovered.summaries, 0);
  assert.deepEqual(
    recovered.output.map((m) => m.toDict()),
    optimized.output.map((m) => m.toDict()),
  );
});

test('缺失或歧义授权ID、较短历史不启用局部历史预算', async () => {
  for (const [messages, id] of [
    [history(), 'missing'],
    [history().concat(current), current.id],
    [[current, guidance], current.id],
  ] as const) {
    const result = await prepare(true, [...messages], fixture(), id);
    assert.equal(result.summaries, 0);
  }
});

test('未完成工具及之后的消息不被局部摘要吞掉，当前输入长正文保持完整', async () => {
  const pending = new AIMessage({
    content: '',
    tool_calls: [
      { id: 'pending', name: 'edit_file', args: { path: 'page.tsx', oldText: 'a', newText: 'b' } },
    ],
  });
  const messages = history();
  messages.splice(12, 0, pending);
  const result = await prepare(true, messages);
  assert.ok(result.output.includes(pending));
  for (const message of messages.slice(12)) assert.ok(result.output.includes(message));
  const large = new HumanMessage({ id: 'large', content: '当前用户要求完整保留'.repeat(5000) });
  const largeResult = await prepare(true, [...history(), large], fixture(), large.id);
  assert.ok(largeResult.output.includes(large));
});

test('真实Agent局部首轮启用历史工作预算，检查点跨实例续作不重复摘要或重放工具', async (t) => {
  const { runAgent } = await import('../src/functions/d2c/run/agent/agent');
  const { localSourceChange } = await import('../src/functions/d2c/run/agent/firstEditSource');
  const text = '优惠券数量改为六张，背景渐变色范围改为45%-65%，保留原有布局不变';
  assert.equal(localSourceChange(text, true), true);
  for (const broad of [
    text + '，并修改支付接口',
    '整页' + text,
    '如何' + text,
    '只讨论' + text,
    '所有组件' + text,
    text + '，新增卡片布局',
  ])
    assert.equal(localSourceChange(broad, true), false, broad);
  assert.equal(localSourceChange(text, false), false);
  const saver = Object.assign(new MemorySaver(), {
    config: (namespace = '', id?: string) => ({
      configurable: {
        thread_id: 'local-history-graph',
        checkpoint_ns: namespace,
        ...(id ? { checkpoint_id: id } : {}),
      },
    }),
  });
  let summaries = 0;
  const rootInputs: number[] = [];
  const model = new FakeToolCallingModel();
  model.bindTools = () => model;
  model._generate = async (messages: BaseMessage[]) => {
    const summary = messages[0].text.startsWith('压缩以下对话资料');
    if (summary) summaries++;
    else {
      rootInputs.push(estimateTokens(messages.map((m) => m.toDict())));
      assert.ok(messages.some((m) => m.text === text));
    }
    const message = new AIMessage(
      summary ? '旧任务已经处理，保留旧设计要求，细节回查原历史。' : '本轮完成',
    );
    return { generations: [{ text: message.text, message }] };
  };
  const unexpected = async () => assert.fail('不得重放旧工具');
  const input = {
    model,
    checkpoint: saver as never,
    instructions: '仅处理当前局部要求',
    tools: {
      list: async () => [],
      read: unexpected,
      write: unexpected,
      remove: unexpected,
      figma: unexpected,
      rules: unexpected,
      slices: unexpected,
    },
    maxTurns: 8,
    contextBudgetTokens: 1000000,
    signal: new AbortController().signal,
    assertLease: async () => {},
    reasoningUserText: text,
    reasoningContext: { hasSourceFiles: true, hasDesign: false },
  };
  await runAgent({
    ...input,
    bootstrapHistory: history().slice(0, 19),
    messages: [new HumanMessage({ id: 'graph-input', content: text })],
    reasoningAdmissionId: 'graph-input',
  });
  assert.equal(summaries, 1);
  await runAgent({
    ...input,
    messages: [new HumanMessage({ id: 'graph-next', content: text })],
    reasoningAdmissionId: 'graph-next',
  });
  assert.equal(summaries, 1);
  assert.equal(rootInputs.length, 2);
  assert.ok(rootInputs.every((tokens) => tokens < 16000));
  t.diagnostic(
    `真实图两轮输入估算Token：${rootInputs.join(' / ')}；摘要总请求${summaries}；旧工具执行0`,
  );
});

test('保护证据超过24k不反复摘要：receipt与原生event恢复连续24次均零新增摘要且索引不漂移', async (t) => {
  const source = '真实当前源码与视觉约束必须保留\n'.repeat(2000);
  const messages = history().concat(
    batch(
      'large-current',
      'read_file',
      JSON.stringify({
        content: source,
        offset: 0,
        totalCharacters: source.length,
        nextOffset: null,
      }),
    ),
  );
  const archive = fixture();
  const original = JSON.stringify(messages.map((m) => m.toDict()));
  const first = await prepare(true, messages, archive);
  assert.equal(first.summaries, 1);
  assert.ok(first.event);
  const cutoff = first.event.cutoffIndex;
  assert.ok(cutoff > 0 && cutoff <= messages.indexOf(current));
  assert.ok(estimateTokens(first.output.map((m) => m.toDict())) > 24000);
  let repeatedSummaries = 0;
  for (let index = 0; index < 24; index++) {
    // 一半模拟只有稳定历史与receipt的旧会话重建，一半模拟已有原生summary event。
    const state = {
      guidanceApplied: ['guidance'],
      ...(index % 2 ? { _summarizationEvent: first.event } : {}),
    };
    const recovered = await prepare(
      true,
      [...messages, new AIMessage(`后续步骤${index}`)],
      archive,
      current.id,
      state,
    );
    repeatedSummaries += recovered.summaries;
    assert.ok(recovered.output.includes(messages.at(-1)!));
    assert.ok(recovered.output.includes(current));
    assert.ok(recovered.output.includes(guidance));
    if (recovered.event) assert.equal(recovered.event.cutoffIndex, cutoff);
  }
  assert.equal(repeatedSummaries, 0);
  assert.equal(JSON.stringify(messages.map((m) => m.toDict())), original);
  t.diagnostic(
    `保护后输入${estimateTokens(first.output.map((m) => m.toDict()))} Token；连续24次新增摘要0；原始cutoff=${cutoff}`,
  );
});

test('部分覆盖视图与摘要event共用原始索引，恢复cutoff仍在完整工具批次边界', async () => {
  const { createHash } = await import('node:crypto');
  const source = '固定资料独有文字与重叠分页证据。'.repeat(1200);
  const sha256 = createHash('sha256').update(source).digest('hex');
  const read = (id: string, offset: number, end: number): BaseMessage[] => [
    new AIMessage({
      content: '',
      tool_calls: [
        { id, name: 'read_file', args: { path: '/resources/facts.txt', resource: true } },
      ],
    }),
    new ToolMessage({
      name: 'read_file',
      tool_call_id: id,
      content: JSON.stringify({
        offset,
        content: source.slice(offset, end),
        totalCharacters: source.length,
        nextOffset: end === source.length ? null : end,
        sha256,
      }),
    }),
  ];
  const messages = [
    ...history().slice(0, 17),
    ...read('old-page', 0, source.length),
    ...read('new-page', 3000, source.length),
    current,
    guidance,
  ];
  const archive = fixture();
  const first = await prepare(true, messages, archive);
  assert.ok(first.coverageViews > 0);
  assert.ok(first.event);
  assert.equal(first.summaries, 1);
  assert.ok(!ToolMessage.isInstance(messages[first.event.cutoffIndex]));
  const recovered = await prepare(true, messages, archive, current.id, {
    guidanceApplied: ['guidance'],
    _summarizationEvent: first.event,
  });
  assert.equal(recovered.summaries, 0);
  assert.deepEqual(
    recovered.output.map((m) => m.toDict()),
    first.output.map((m) => m.toDict()),
  );
});

/** 模拟局部续改前连续读取多个小源码页，单页均未触发大正文归档。 */
function pagedHistory() {
  const source = 'const original = "上一轮的源码";\n'.repeat(100);
  return [
    new HumanMessage('旧约束：不要改动跳转地址'),
    ...batch('old-failure', 'edit_file', '{"ok":false,"message":"历史编辑失败"}', 'error'),
    ...batch('newer-failure', 'check_rules', '{"ok":false,"code":"RULES_FAILED"}', 'error'),
    ...Array.from({ length: 24 }, (_, i) =>
      batch(
        'page-' + i,
        'read_file',
        JSON.stringify({
          content: source,
          offset: i * source.length,
          totalCharacters: 24 * source.length,
          nextOffset: i === 23 ? null : (i + 1) * source.length,
        }),
      ),
    ).flat(),
    current,
    guidance,
  ];
}

test('局部续改的旧源码页生成可回查索引，首次和恢复均免模型摘要，旧失败和新指令仍在', async (t) => {
  const messages = pagedHistory();
  const archive = fixture();
  const first = await prepare(true, messages, archive);
  assert.equal(first.summaries, 0);
  const text = first.event?.summaryMessage.text ?? '';
  assert.match(text, /历史索引/);
  assert.match(text, /不要改动跳转地址/);
  assert.match(text, /历史编辑失败/);
  assert.ok(!text.includes('上一轮的源码'));
  for (const msg of [messages[3], messages[4], current, guidance])
    assert.ok(first.output.includes(msg));
  const snapshot = text.match(/\/history\/snapshot_[a-f0-9]+\.json/)?.[0];
  assert.ok(snapshot);
  assert.equal(await archive.load(snapshot), JSON.stringify(messages.map((m) => m.toDict())));
  const restored = await prepare(true, messages, archive);
  assert.equal(restored.summaries, 0);
  assert.equal(restored.event?.summaryMessage.text, text);
  const before = estimateTokens(messages.map((m) => m.toDict()));
  const after = estimateTokens(first.output.map((m) => m.toDict()));
  assert.ok(after < before * 0.5);
  t.diagnostic(`真实中间件旧源码分页 ${before} -> ${after} Token，首次摘要请求 0`);
  const changed = [...messages];
  changed[0] = new HumanMessage('新约束：请保留弹窗');
  const replaced = await prepare(true, changed, archive);
  assert.match(replaced.event!.summaryMessage.text, /请保留弹窗/);
  assert.doesNotMatch(replaced.event!.summaryMessage.text, /不要改动跳转地址/);
});

test('旧回执含异常字段、未知写入或文本约束超预算时不能用本地索引省略证据', async () => {
  const messages = pagedHistory().map((m) =>
    ToolMessage.isInstance(m) && m.name === 'read_file'
      ? new ToolMessage({
          tool_call_id: m.tool_call_id,
          name: m.name,
          content: JSON.stringify({ ...JSON.parse(m.text), ok: false }),
        })
      : m,
  );
  const fallback = await prepare(true, messages);
  assert.equal(fallback.summaries, 1);
  const long = await prepare(true, [
    new HumanMessage('必须完整交接'.repeat(2000)),
    ...pagedHistory(),
  ]);
  assert.equal(long.summaries, 1);
  const write = (ok: boolean) => [
    new AIMessage({
      content: '写入说明',
      tool_calls: [
        {
          id: 'save',
          name: 'write_file',
          args: { path: 'page.tsx', content: '需要回查原文'.repeat(2200) },
        },
      ],
    }),
    new ToolMessage({
      tool_call_id: 'save',
      name: 'write_file',
      content: ok ? '已保存' : '结果未知',
    }),
    ...pagedHistory(),
  ];
  const saved = await prepare(true, write(true));
  assert.match(saved.event!.summaryMessage.text, /历史写入参数见快照/);
  assert.equal(saved.summaries, 0);
  assert.equal((await prepare(true, write(false))).summaries, 1);
});
