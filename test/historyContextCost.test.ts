import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph-checkpoint';
import { FakeToolCallingModel } from 'langchain';
import { createHistoryArchive } from '../src/functions/d2c/run/agent/archive';
import { runAgent } from '../src/functions/d2c/run/agent/agent';
import { modelContextView } from '../src/functions/d2c/run/agent/context';
import {
  contextDiagnostics,
  createContextSummary,
  type ContextDiagnostics,
} from '../src/functions/d2c/run/agent/summary';
import { estimateTokens } from '../src/functions/d2c/run/agent/tokens';
import { restoreSummary } from '../src/functions/d2c/run/agent/recovery';

const goal = new HumanMessage({ id: 'active', content: '当前要求：保留原有按钮和文字' });
const cache = '.d2c-cache/design/nodes/1_2.json';
const rule = '/resources/skills/page/rules/R01.md';
const material = '文本边界与图层属性，按实际尺寸核查。\n';
const scanState = {
  _pixelprintReasoning: {
    scope: 'rule_scan',
    decision: { task: 'rule_scan', effort: 'low', escalated: false, reason: 'specialist_default' },
  },
};

/** 每个 fixture 独立使用检查点归档，模型只计数，不发网络请求。 */
function fixture() {
  const checkpoint = Object.assign(new MemorySaver(), {
    config: (namespace = '', id?: string) => ({
      configurable: {
        thread_id: 'history-context-cost',
        checkpoint_ns: namespace,
        checkpoint_id: id,
      },
    }),
  });
  return createHistoryArchive({ checkpoint: checkpoint as never, guard: async () => {} });
}

/** 同一输入分别走已有的无损去重和实际中间件。 */
function runner(
  options: {
    localEdit?: boolean;
    ruleScan?: boolean;
    budget?: number;
    archive?: ReturnType<typeof fixture>;
  } = {},
) {
  const archive = options.archive ?? fixture();
  const model = new FakeToolCallingModel();
  let summaries = 0;
  model._generate = async () => {
    summaries++;
    const message = new AIMessage('模型摘要');
    return { generations: [{ message, text: message.text }] };
  };
  const budget = options.budget ?? 1000000;
  const middleware = createContextSummary({
    archive,
    model,
    budget,
    overhead: () => 1000,
    localEdit: options.localEdit,
    ruleScan: options.ruleScan,
    historicalSourceInputId: goal.id,
    view: (messages) => modelContextView(messages, budget),
    signal: new AbortController().signal,
    beforeRequest: async () => {},
    recordUsage: () => {},
  });
  return {
    archive,
    summaries: () => summaries,
    async invoke(messages: BaseMessage[], state: object = {}) {
      let output: BaseMessage[] = [];
      const metrics: ContextDiagnostics[] = [];
      const collect = (value: unknown) => metrics.push(value as ContextDiagnostics);
      contextDiagnostics.subscribe(collect);
      try {
        await middleware.wrapModelCall(
          { model, messages, state, tools: [], systemMessage: new SystemMessage('系统') } as never,
          (request) => {
            output = request.messages;
            return new AIMessage('继续');
          },
        );
      } finally {
        contextDiagnostics.unsubscribe(collect);
      }
      assert.equal(metrics.length, 1);
      const stats = metrics[0];
      assert.equal(stats.afterTokens, cost(output));
      assert.doesNotMatch(JSON.stringify(stats), /历史|当前要求|resources|cache|history|R01|1:2/);
      return { output, stats };
    },
  };
}

/** 保留原始消息 ID 和工具 ID，允许测试故障与扩展协议。 */
function pair(
  id: string,
  name: string,
  args: Record<string, unknown>,
  value: object,
  status: 'error' | 'success' = 'success',
) {
  return [
    new AIMessage({ id: 'request-' + id, content: '', tool_calls: [{ name, id, args }] }),
    new ToolMessage({
      id: 'receipt-' + id,
      tool_call_id: id,
      name,
      status,
      content: JSON.stringify(value),
      response_metadata: { test: true },
    }),
  ] as const;
}

/** 模拟真实文件分页，版本摘要针对整份文件。 */
function page(id: string, path: string, count: number, extra: object = {}) {
  const content = id + '\n' + material.repeat(count);
  return pair(
    id,
    'read_file',
    { path, resource: path.startsWith('/resources/'), offset: 0, length: null },
    {
      path,
      offset: 0,
      content,
      sha256: createHash('sha256').update(content).digest('hex'),
      totalCharacters: content.length,
      nextOffset: null,
      ...extra,
    },
  );
}

/** 扫描工具的子树页带完整节点编号与下一页定位。 */
function inspect(id: string, count: number, limit = 2) {
  const nodes = Array.from({ length: limit }, (_, index) => ({
    attributes: {
      id: '1:' + (index + 2),
      name: id + '-' + index,
      characters: material.repeat(count),
    },
    childIds: ['1:' + (index + 3)],
  }));
  return pair(
    id,
    'figma',
    { command: 'inspect-node', nodeId: '1:2', subtree: true, offset: 0, limit },
    {
      ok: true,
      data: {
        cachePath: cache,
        nodeId: '1:2',
        rootNodeId: '1:2',
        subtree: true,
        depth: null,
        truncated: false,
        totalNodes: limit + 1,
        offset: 0,
        nextOffset: limit,
        nodes,
      },
    },
  );
}

/** 与模型守卫一致的消息部分估算，不含固定系统词、工具契约或输出。 */
function cost(messages: BaseMessage[]) {
  return estimateTokens(messages.map((m) => m.toDict()));
}

test('真实工具循环中列会话文件、误读历史目录、路径穿越和缺失均可纠正，随后仍可分页', async () => {
  const archive = fixture();
  const path = '/history/tools/valid.json';
  await archive.save(path, '历史正文');
  const model = new FakeToolCallingModel({
    toolCalls: [
      [
        { id: 'list', name: 'list_files', args: { resource: false } },
        { id: 'directory', name: 'read_file', args: { path: '/history/tools/' } },
        { id: 'invalid', name: 'read_file', args: { path: '/history/../secret.json' } },
        { id: 'missing', name: 'read_file', args: { path: '/history/missing.md' } },
      ],
      [{ id: 'valid', name: 'read_file', args: { path, offset: 1, length: 2 } }],
    ],
  });
  model.bindTools = () => model;
  const forbidden = async (): Promise<never> => assert.fail('历史读取不能回退到业务文件');
  const receipts = new Map<string, string>();
  await runAgent({
    model,
    historyArchive: archive,
    tools: {
      list: async () => ['page.tsx'],
      read: forbidden,
      write: forbidden,
      remove: forbidden,
      figma: forbidden,
      rules: forbidden,
      slices: forbidden,
    },
    messages: [goal],
    instructions: '核对工具回执',
    maxTurns: 4,
    contextBudgetTokens: 100000,
    signal: new AbortController().signal,
    assertLease: async () => {},
    onMessage: async (message) => {
      if (ToolMessage.isInstance(message)) receipts.set(message.tool_call_id, message.text);
    },
  });
  assert.match(receipts.get('list')!, /page\.tsx/);
  for (const id of ['directory', 'invalid', 'missing']) {
    const raw = receipts.get(id)!;
    assert.doesNotMatch(raw, /secret|DEEP_ARCHIVE/);
    const feedback = JSON.parse(raw);
    assert.equal(feedback.code, id === 'missing' ? 'FILE_NOT_FOUND' : 'INVALID_ARGUMENT');
    assert.equal(feedback.action, 'adjust');
    assert.equal(feedback.ok, false);
  }
  const page = JSON.parse(receipts.get('valid')!);
  assert.equal(page.content, '史正');
  assert.equal(page.nextOffset, 3);
  archive.assertHealthy();
});

test('历史回执伪路径不能触发内部读取，真实检查点读取失败仍锁住后续请求', async () => {
  let reads = 0;
  const cause = new Error('storage unavailable');
  const archive = createHistoryArchive({
    checkpoint: {
      config: () => ({}),
      getTuple: async () => {
        reads++;
        throw cause;
      },
    } as never,
    guard: async () => {},
  });
  const history = pair(
    'invalid',
    'list_files',
    {},
    { archived: true, path: '/history/../secret.json' },
  );
  assert.equal(
    await restoreSummary(
      { cutoffIndex: 2, summaryMessage: goal },
      [...history],
      [...history],
      archive,
    ),
    undefined,
  );
  assert.equal(reads, 0);
  archive.assertHealthy();
  await assert.rejects(
    archive.readText('/history/test.json', 0, 1),
    (error) =>
      error instanceof Error && error.message === 'DEEP_ARCHIVE_FAILED' && error.cause === cause,
  );
  assert.equal(reads, 1);
  assert.throws(() => archive.assertHealthy(), /DEEP_ARCHIVE_FAILED/);
  await assert.rejects(archive.readText('/history/', 0, 1), /DEEP_ARCHIVE_FAILED/);
});

test('普通长会话只在摘要触发时索引可信历史，旧 SDK 非法文件名重新生成', async (t) => {
  const old = new HumanMessage('保留旧约束');
  const history = [
    old,
    ...Array.from({ length: 22 }, (_, i) => page('prior-' + i, cache, 75)).flat(),
    goal,
  ];
  const f = runner({ budget: 32000 });
  const { output, stats } = await f.invoke(history, { _summarizationSessionId: '../bad' });
  assert.equal(stats.strategy, 'index');
  assert.equal(f.summaries(), 0);
  assert.ok(output.includes(goal));
  assert.match(output[0].text, /保留旧约束/);
  const markdown = output[0].text.match(/\/history\/session_[a-f0-9]+\.md/)![0];
  assert.ok(await f.archive.load(markdown));
  const snapshot = output[0].text.match(/\/history\/snapshot_[a-f0-9]+\.json/)![0];
  assert.equal(await f.archive.load(snapshot), JSON.stringify(history.map((m) => m.toDict())));
  const restored = await runner({ budget: 32000, archive: f.archive }).invoke(history);
  assert.equal(restored.stats.strategy, 'receipt');
  assert.equal(restored.stats.summaryRequests, 0);
  assert.equal((await runner().invoke(history)).stats.strategy, 'view');
  t.diagnostic(
    `普通长会话 ${stats.beforeTokens} -> ${stats.afterTokens}，模型摘要 ${stats.summaryRequests} 次`,
  );
});

test('扫描累积中等页也计入工作预算，最后工具批次之后有助手文字仍保留完整回执', async (t) => {
  const messages = [
    goal,
    ...Array.from({ length: 45 }, (_, i) => page('medium-' + i, cache, 24)).flat(),
    new AIMessage('待继续核对'),
  ];
  assert.ok(estimateTokens(messages[2].text) < 768);
  const f = runner({ ruleScan: true });
  const { output, stats } = await f.invoke(messages);
  assert.ok(stats.scanReferences > 0);
  assert.ok(stats.afterTokens < stats.beforeTokens);
  assert.equal(output.at(-2), messages.at(-2));
  assert.equal(await f.archive.load(JSON.parse(output[2].text).archivePath), messages[2].text);
  t.diagnostic(
    `中等页扫描 ${stats.beforeTokens} -> ${stats.afterTokens}，归档 ${stats.scanReferences} 页`,
  );
});

test('长历史混合规则、节点和缓存页无需模型摘要，按快照字符偏移回查，重建只复用一致前缀', async (t) => {
  const old = new HumanMessage('旧约束😀，保留所有链接以及 "标题"');
  const failed = pair('failure', 'check_rules', {}, { ok: false, code: 'RULE_FAILED' }, 'error');
  const messages: BaseMessage[] = [
    old,
    ...failed,
    ...inspect('old-node', 35),
    ...page('old-rule', rule, 65),
    ...Array.from({ length: 26 }, (_, i) => page('cache-' + i, cache, 70)).flat(),
    goal,
  ];
  const raw = JSON.stringify(messages.map((m) => m.toDict()));
  for (const budget of [1000000, 40000]) {
    const f = runner({ localEdit: true, budget });
    const { output, stats } = await f.invoke(messages);
    assert.equal(stats.strategy, 'index');
    assert.equal(stats.summaryRequests, 0);
    assert.equal(f.summaries(), 0);
    assert.ok(stats.afterTokens < stats.beforeTokens * 0.55);
    for (const item of [goal, ...failed]) assert.ok(output.includes(item));
    const text = output[0].text;
    assert.match(text, /旧约束😀/);
    assert.match(text, /1:3/);
    assert.match(text, /R01.md/);
    const path = text.match(/\/history\/snapshot_[a-f0-9]+\.json/)![0];
    assert.equal(await f.archive.load(path), raw);
    const records = JSON.parse(text.split('\n').find((line) => line.startsWith('{"files":'))!);
    let checked = 0;
    for (const [index, label, offset] of records.rows) {
      if (!['历史读取', '节点查询'].includes(label)) continue;
      const expected = JSON.stringify(messages[index].toDict());
      assert.equal(
        JSON.parse(await f.archive.readText(path, offset, expected.length)).content,
        expected,
      );
      checked++;
    }
    assert.ok(checked > 10);
    const rebuilt = runner({ localEdit: true, archive: f.archive, budget });
    const restored = await rebuilt.invoke(messages);
    assert.equal(restored.stats.strategy, 'receipt');
    assert.equal(rebuilt.summaries(), 0);
    assert.equal(restored.output[0].text, text);
    assert.equal(JSON.stringify(messages.map((m) => m.toDict())), raw);
    t.diagnostic(
      `混合长历史 budget=${budget}，${stats.beforeTokens} -> ${stats.afterTokens} tokens，首轮/恢复摘要 0/0，逐页回查 ${checked}，准备 ${stats.durationMs}ms`,
    );
  }
});

test('rule_scan 连续八次请求，首次完整读取，后续保留版本、分页及直接可回查证据', async (t) => {
  const scan = runner();
  const baseline = runner({ ruleScan: false });
  const messages: BaseMessage[] = [goal];
  let before = 0,
    after = 0;
  const rounds: number[] = [];
  const writes = new Set<string>();
  const save = scan.archive.save;
  scan.archive.save = async (path, ...args) => {
    assert.ok(!writes.has(path));
    writes.add(path);
    return save(path, ...args);
  };
  for (let i = 0; i < 8; i++) {
    const latest =
      i === 0 ? inspect('initial', 82, 40) : page('read-' + i, i % 2 ? rule : cache, 160);
    messages.push(...latest);
    const raw = JSON.stringify(messages.map((m) => m.toDict()));
    const reference = await baseline.invoke(messages, scanState);
    const { output, stats } = await scan.invoke(messages, scanState);
    assert.equal(stats.scope, 'rule_scan');
    assert.equal(stats.summaryRequests, 0);
    before += cost(reference.output);
    after += cost(output);
    rounds.push(cost(output));
    assert.equal(output.length, messages.length);
    assert.ok(output.includes(goal) && output.includes(latest[1]));
    if (!i) assert.deepEqual(output, reference.output);
    else {
      assert.ok(stats.scanReferences > 0);
      const info = JSON.parse(output[2].text);
      assert.deepEqual(
        info.nodeIds,
        Array.from({ length: 40 }, (_, n) => '1:' + (n + 2)),
      );
      assert.equal(info.nextOffset, 40);
      for (const [index, result] of output.entries()) {
        if (!ToolMessage.isInstance(result) || result === messages[index]) continue;
        const original = messages[index] as ToolMessage;
        const ref = JSON.parse(result.text);
        assert.equal(ref.type, 'scan_evidence_reference');
        assert.ok(!JSON.stringify(result.toDict()).includes(material.trim()));
        assert.equal(result.id, original.id);
        assert.equal(result.tool_call_id, original.tool_call_id);
        assert.deepEqual(result.response_metadata, original.response_metadata);
        assert.equal(await scan.archive.load(ref.archivePath), original.text);
        assert.equal(
          JSON.parse(await scan.archive.readText(ref.archivePath, 0, 500)).content,
          original.text.slice(0, 500),
        );
        if (ref.kind !== 'inspect') assert.equal(ref.sha256, JSON.parse(original.text).sha256);
      }
    }
    assert.equal(JSON.stringify(messages.map((m) => m.toDict())), raw);
  }
  assert.ok(after < before * 0.4, JSON.stringify({ before, after, rounds }));
  assert.ok(writes.size > 1);
  assert.equal(scan.summaries(), 0);
  t.diagnostic(
    `8 次输入估算 ${before} -> ${after} tokens，减少 ${((1 - after / before) * 100).toFixed(1)}%，逐轮 ${rounds.join('/')}, 归档写入 ${writes.size}`,
  );
});

test('扫描仅压缩明确范围，失败、反馈、歧义配对、历史回读、待判断和最新批次不省略', async () => {
  const big = page('big', cache, 1700);
  const last = page('last', rule, 20);
  const scan = runner({ ruleScan: true });
  const messages = [goal, ...big, ...last];
  assert.deepEqual((await runner().invoke(messages)).output, messages);
  const prior = await scan.invoke(messages);
  assert.equal(prior.stats.scanReferences, 1);
  const ref = JSON.parse(prior.output[2].text);
  for (const other of [
    page('extra', rule, 1300, { warning: '重要警告' }),
    page('version', rule, 1300, { sha256: undefined }),
    page('failed', rule, 1300, { ok: false }),
    page('unknown', cache, 1300, { outcome: 'unknown' }),
    page('recheck', ref.archivePath, 1300),
    pair(
      'pending',
      'read_file',
      { path: 'page/rule-hits.json', view: 'scan_pending' },
      { pending: material.repeat(1200) },
    ),
    [big[0], new ToolMessage({ ...big[1], status: 'error' })],
    [big[0], big[1], big[1]],
    [big[0], new ToolMessage({ ...big[1], artifact: { image: 'capture' } })],
    [big[0], new ToolMessage({ ...big[1], name: 'figma' })],
  ]) {
    const history = [goal, ...other, ...last];
    const result = await scan.invoke(history);
    assert.deepEqual(result.output, history);
    assert.equal(result.stats.scanReferences, 0);
  }
  const archive = fixture();
  await archive.save(ref.archivePath, '错误的归档内容');
  await assert.rejects(
    runner({ archive, ruleScan: true }).invoke(messages),
    /DEEP_ARCHIVE_INVALID/,
  );
  archive.load = async () => undefined;
  archive.save = async () => {
    throw new Error('DEEP_ARCHIVE_FAILED');
  };
  await assert.rejects(runner({ archive, ruleScan: true }).invoke(messages), /DEEP_ARCHIVE_FAILED/);
});

test('真实扫描图从策略识别角色，跨轮仅模型视图外置，回查不再压缩或重复执行', async () => {
  const model = new FakeToolCallingModel();
  model.bindTools = () => model;
  const archive = fixture();
  const first = page('large', cache, 1200)[1].text;
  const second = page('small', cache, 4)[1].text;
  const stored: string[] = [];
  let calls = 0,
    reads = 0;
  model._generate = async (messages) => {
    const receipts = messages.filter(ToolMessage.isInstance);
    const i = calls++;
    let path = cache;
    if (i === 1) assert.equal(receipts[0].text, first);
    if (i >= 2) {
      const ref = JSON.parse(receipts[0].text);
      assert.equal(ref.type, 'scan_evidence_reference');
      assert.equal(receipts[1].text, second);
      path = ref.archivePath;
    }
    if (i === 3) assert.equal(JSON.parse(receipts[2].text).content, first);
    const message =
      i < 3
        ? new AIMessage({
            content: '',
            tool_calls: [
              {
                id: 'read-' + i,
                name: 'read_file',
                args: { path, resource: false, offset: 0, length: null },
              },
            ],
          })
        : new AIMessage('完成读取');
    return { generations: [{ message, text: message.text }] };
  };
  const forbidden = async (): Promise<never> => assert.fail('不得执行其他操作');
  const result = await runAgent({
    model,
    reasoningModels: { high: model, low: model },
    specialist: 'rule_scan',
    historyArchive: archive,
    tools: {
      read: async () => (reads++ ? second : first),
      list: forbidden,
      write: forbidden,
      remove: forbidden,
      figma: forbidden,
      rules: forbidden,
      slices: forbidden,
    },
    messages: [goal],
    instructions: '逐页核对规则和设计原文',
    maxTurns: 6,
    contextBudgetTokens: 1000000,
    signal: new AbortController().signal,
    assertLease: async () => {},
    onMessage: async (m) => {
      if (ToolMessage.isInstance(m)) stored.push(m.text);
    },
  });
  assert.deepEqual(stored.slice(0, 2), [first, second]);
  assert.equal(result.usage.summaryRequests, 0);
  assert.equal(reads, 2);
  assert.equal(calls, 4);
});

test('同版本同页直指可见回执，跨请求重算，不为重复读取额外写归档', async () => {
  const f = runner({ ruleScan: true });
  const first = page('read-first', cache, 1600);
  const latest = pair(
    'read-again',
    'read_file',
    { ...first[0].tool_calls![0].args, length: 64000 },
    JSON.parse(first[1].text),
  );
  const save = f.archive.save;
  let saves = 0;
  f.archive.save = async (...args) => {
    saves++;
    return save(...args);
  };
  const { output, stats } = await f.invoke([goal, ...first, ...latest]);
  assert.equal(stats.repeatedReads, 1);
  assert.equal(stats.scanReferences, 0);
  assert.equal(saves, 0);
  assert.equal(JSON.parse(output[2].text).duplicateOfToolCallId, 'read-again');
  assert.equal(output[4], latest[1]);
  assert.equal((await f.invoke([goal, ...first])).output[2], first[1]);
});

test('旧资料含未识别诊断和超长文字时保留模型摘要回退，报告原因且不泄露内容', async () => {
  const f = runner({ localEdit: true });
  const messages = [
    new HumanMessage('旧约束必须完整交接'.repeat(1100)),
    ...page('large', cache, 1500),
    ...page('unknown', cache, 1600, { warning: '历史警告必须保留' }),
    goal,
  ];
  const { output, stats } = await f.invoke(messages);
  assert.equal(stats.strategy, 'summary');
  assert.equal(stats.indexFallback, 'too_large');
  assert.equal(stats.summaryRequests, f.summaries());
  assert.equal(f.summaries(), 1);
  assert.ok(output.includes(goal));
  const path = output[0].text.match(/\/history\/snapshot_[a-f0-9]+\.json/)![0];
  assert.equal(await f.archive.load(path), JSON.stringify(messages.map((m) => m.toDict())));
});
