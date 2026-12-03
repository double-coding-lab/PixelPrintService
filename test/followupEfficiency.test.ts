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
import { MemorySaver } from '@langchain/langgraph';
import { FakeToolCallingModel } from 'langchain';
import { createHistoryArchive } from '../src/functions/d2c/run/agent/archive';
import { createHistoricalDesignView } from '../src/functions/d2c/run/agent/historicalDesign';
import { createContextSummary } from '../src/functions/d2c/run/agent/summary';
import {
  initialReasoningDecision,
  updateReasoningState,
} from '../src/functions/d2c/run/agent/reasoning';
import { toolFeedback } from '../src/functions/d2c/run/toolFeedback';
import { estimateTokens } from '../src/functions/d2c/run/agent/tokens';
import { createHash } from 'node:crypto';
import { runAgent } from '../src/functions/d2c/run/agent/agent';
import type { GenerationTools } from '../src/functions/d2c/run/types';

/** Real archive and graph serializer; no paid gateway, database or online task. */
function checkpoint() {
  const saver = Object.assign(new MemorySaver(), {
    config: (namespace = '', id?: string) => ({
      configurable: {
        thread_id: 'design-history',
        checkpoint_ns: namespace,
        ...(id ? { checkpoint_id: id } : {}),
      },
    }),
  });
  return saver;
}

function fixture() {
  return createHistoryArchive({ checkpoint: checkpoint() as never, guard: async () => {} });
}
const admission = new HumanMessage({
  id: 'new-input',
  content: '三个按钮的样式应该是这样的，qiangquan-tab元素不应该被拉伸',
});
/** Persisted public contract from inspect-node, including an old immutable node snapshot. */
function design(id: string, command = 'inspect-node'): BaseMessage[] {
  return [
    new AIMessage({
      id: `request-${id}`,
      content: '查看设计节点',
      additional_kwargs: { reasoning_content: '真实思考保留' },
      tool_calls: [
        { id, name: 'figma', args: { command, fileKey: 'pencil-file', nodeId: 'badge-A' } },
      ],
    }),
    new ToolMessage({
      id: `result-${id}`,
      name: 'figma',
      status: 'success',
      tool_call_id: id,
      content: JSON.stringify({
        ok: true,
        data: {
          cachePath: '.d2c-cache/pencil-file/nodes/root.json',
          nodes: [
            {
              attributes: { id: 'badge-A', constraints: '保留圆角、颜色、间距和文字'.repeat(1800) },
              childIds: [],
            },
          ],
        },
      }),
    }),
  ];
}

test('bounded existing element visual corrections use lighter reasoning; broad changes and failures stay conservative', () => {
  for (const userText of [
    admission.text,
    'https://pencil.ctripcorp.com/design/file?node=WhPie\n三个按钮的样式应该这样，角标不要拉伸',
    '调整标题字体和按钮间距，保持原有布局不变',
  ]) {
    const input = { userText, hasSourceFiles: true };
    assert.equal(initialReasoningDecision(input).task, 'local_visual', userText);
    assert.equal(initialReasoningDecision(input).effort, 'low');
    assert.equal(initialReasoningDecision({ ...input, hasSourceFiles: false }).effort, 'high');
    assert.equal(
      updateReasoningState(input, {
        messages: [
          new AIMessage({
            content: '',
            tool_calls: [{ id: 'rules', name: 'check_rules', args: {} }],
          }),
          new ToolMessage({
            tool_call_id: 'rules',
            content: JSON.stringify(toolFeedback('RULES_FAILED')),
          }),
        ],
      }).decision.effort,
      'high',
    );
  }
  for (const userText of [
    '调整所有按钮样式',
    '调整按钮样式并新增支付逻辑',
    '响应式重构整个布局和标题颜色',
    '修改按钮点击交互和登录接口',
  ])
    assert.equal(
      initialReasoningDecision({ userText, hasSourceFiles: true }).effort,
      'high',
      userText,
    );
});

test('old design nodes archive losslessly while current reads, real thinking and requirements stay intact', async () => {
  const archive = fixture(),
    view = createHistoricalDesignView(archive, 1000000);
  const messages = [...design('old'), admission, ...design('current')];
  const original = JSON.stringify(messages.map((m) => m.toDict()));
  const prepared = await view(messages, admission.id);
  const reference = JSON.parse(prepared[1].text);
  assert.equal(reference.type, 'historical_design_reference');
  let offset = 0,
    body = '';
  while (true) {
    const page = JSON.parse(await archive.readText(reference.archivePath, offset, 1000));
    body += page.content;
    if (page.nextOffset === null) break;
    offset = page.nextOffset;
  }
  assert.equal(body.length, reference.characters);
  assert.equal(createHash('sha256').update(body).digest('hex'), reference.sha256);
  assert.deepEqual(JSON.parse(body), {
    request: messages[0].toDict(),
    result: messages[1].toDict(),
  });
  assert.equal(prepared[0], messages[0]);
  assert.equal(prepared[2], admission);
  assert.equal(prepared[4], messages[4]);
  assert.equal(JSON.stringify(messages.map((m) => m.toDict())), original);
  assert.ok(
    estimateTokens(prepared.map((m) => m.toDict())) <
      estimateTokens(messages.map((m) => m.toDict())) * 0.6,
  );
  assert.deepEqual(
    await view(messages, admission.id),
    prepared,
    'repeated request reuses the complete archive',
  );
});

test('missing or duplicate boundary, failure, unknown result, side effects and ambiguous calls keep original bodies', async () => {
  const archive = fixture(),
    view = createHistoricalDesignView(archive, 1000000);
  const failed = design('failed');
  (failed[1] as ToolMessage).status = 'error';
  const unknown = design('unknown');
  (unknown[1] as ToolMessage).content = JSON.stringify({ data: { nodes: [] } });
  const ambiguous = design('same');
  for (const messages of [
    [...design('no-boundary')],
    [...design('duplicate-boundary'), admission, admission],
    [...failed, admission],
    [...unknown, admission],
    [...design('export', 'export-image'), admission],
    [...ambiguous, ...ambiguous, admission],
  ])
    assert.deepEqual(await view(messages, admission.id), messages);
});

test('archive failure and corrupted cache stop preparation rather than silently discard design', async () => {
  const archive = fixture();
  const messages = [...design('old'), admission];
  await assert.rejects(
    createHistoricalDesignView(
      {
        ...archive,
        save: async () => {
          throw Error('SAVE_FAILED');
        },
      },
      1000000,
    )(messages, admission.id),
    /SAVE_FAILED/,
  );
  await assert.rejects(
    createHistoricalDesignView({ ...archive, load: async () => 'damaged' }, 1000000)(
      messages,
      admission.id,
    ),
    /DEEP_ARCHIVE_INVALID/,
  );
});

test('real summary middleware reduces old design input before handler and avoids an unnecessary model summary', async () => {
  const archive = fixture(),
    model = new FakeToolCallingModel();
  model._generate = async () => {
    throw Error('UNEXPECTED_SUMMARY');
  };
  const messages = [...design('old'), admission, ...design('current')];
  const middleware = createContextSummary({
    archive,
    model,
    budget: 1000000,
    signal: new AbortController().signal,
    beforeRequest: async () => {},
    recordUsage: () => {},
    overhead: () => 0,
    historicalSourceInputId: admission.id,
  });
  let checked = false;
  await middleware.wrapModelCall!(
    {
      model,
      messages,
      systemMessage: new SystemMessage('固定用户约束'),
      tools: [],
      state: {},
    } as never,
    (async (request: { messages: BaseMessage[] }) => {
      assert.equal(JSON.parse(request.messages[1].text).type, 'historical_design_reference');
      assert.equal(request.messages[2], admission);
      assert.equal(request.messages[4], messages[4]);
      checked = true;
      return new AIMessage('只修改当前按钮');
    }) as never,
  );
  assert.ok(checked);
});

/** Model selection is exercised through the actual agent loop, not just the classifier. */
for (const failure of [false, true]) {
  test(`local visual follows the real graph and preserves rule escalation: ${failure}`, async () => {
    const selected: string[] = [];
    let called = false;
    const models = Object.fromEntries(
      ['low', 'high'].map((effort) => {
        const model = new FakeToolCallingModel();
        model.bindTools = () => model;
        model._generate = async (messages) => {
          selected.push(effort);
          assert.ok(
            messages.some((message) => message.text.includes('本轮是已有元素的局部样式调整')),
          );
          const response =
            failure && !called
              ? new AIMessage({
                  content: '',
                  tool_calls: [
                    {
                      id: 'check',
                      name: 'check_rules',
                      args: { path: 'pages/home', mode: 'merge' },
                    },
                  ],
                })
              : new AIMessage('已核对本次按钮样式');
          called = true;
          return { generations: [{ text: response.text, message: response }] };
        };
        return [effort, model];
      }),
    ) as { low: FakeToolCallingModel; high: FakeToolCallingModel };
    const tools: GenerationTools = {
      list: async () => [],
      read: async () => '',
      write: async () => '',
      remove: async () => '',
      figma: async () => '',
      slices: async () => '',
      rules: async () => JSON.stringify(toolFeedback('RULES_FAILED')),
    };
    await runAgent({
      model: models.low,
      reasoningModels: models,
      reasoningUserText: admission.text,
      reasoningAdmissionId: admission.id,
      reasoningContext: { hasSourceFiles: true, hasDesign: true },
      messages: [admission],
      instructions: '只修改当前按钮，保留用户约束',
      maxTurns: 5,
      contextBudgetTokens: 100000,
      signal: new AbortController().signal,
      assertLease: async () => {},
      tools,
    });
    assert.deepEqual(selected, failure ? ['low', 'high'] : ['low']);
  });
}

/** Two roots of one document, both selected explicitly by the normal figma tool schema. */
const designFile = 'https://www.figma.com/design/shared/offer';
const blockUrl = designFile + '?node-id=1-2';
const statesUrl = designFile + '?node-id=1-3';
const couponEdit = new HumanMessage({
  id: 'coupon-edit',
  content: `补上抢券区的背景图，卡片随券数量拉伸（${blockUrl}）。按另一个节点还原优惠券按钮四态（${statesUrl}）。`,
});

function fetchedTree(id: string, name: string) {
  return JSON.stringify({
    ok: true,
    data: {
      cached: false,
      _depth: null,
      truncatedSuspects: [],
      node: {
        id,
        name,
        type: 'FRAME',
        children: (id === '1:3'
          ? ['可领取', '已领取', '已抢光', '未开始']
          : ['顶部', '拉伸区域', '底部']
        ).map((label, index) => ({
          id: id + index,
          name: label,
          type: 'FRAME',
          description: '样式细节'.repeat(550),
        })),
      },
    },
  });
}

test('局部多节点还原按实际证据选模，保留当前节点、旧失败和最终预览图', async () => {
  const old = new AIMessage({
    content: '',
    tool_calls: [
      { id: 'old-fetch', name: 'figma', args: { command: 'fetch-node', figmaUrl: blockUrl } },
    ],
  });
  const oldResult = new ToolMessage({
    tool_call_id: 'old-fetch',
    name: 'figma',
    content: fetchedTree('1:2', '旧抢券区'),
  });
  const priorFailure = new ToolMessage({
    tool_call_id: 'old-rule',
    name: 'check_rules',
    content: JSON.stringify({ ...toolFeedback('RULES_FAILED'), report: '旧区块节点未匹配' }),
  });
  const view: string[] = [];
  const selected: string[] = [];
  const modelFor = (effort: 'low' | 'high') => {
    const model = new FakeToolCallingModel();
    model.bindTools = () => model;
    model._generate = async (messages) => {
      const step = selected.length;
      selected.push(effort);
      const lookup = (id: string) =>
        messages.find((m) => ToolMessage.isInstance(m) && m.tool_call_id === id);
      const reference = JSON.parse(lookup('old-fetch')!.text);
      assert.equal(reference.nodeId, '1:2');
      assert.match(reference.archivePath, /^\/history\/design_/);
      assert.ok(estimateTokens(lookup('old-fetch')!.text) < estimateTokens(oldResult.text) / 2);
      assert.equal(lookup('old-rule')!.text, priorFailure.text);
      assert.ok(messages.some((m) => m.text === couponEdit.text));
      if (step === 2) {
        assert.match(lookup('lookup-states')!.text, /样式细节/);
        assert.match(lookup('lookup-block')!.text, /样式细节/);
      }
      if (step === 3) {
        for (const id of ['lookup-block', 'lookup-states']) {
          const ref = JSON.parse(lookup(id)!.text);
          view.push(ref.nodeId);
          assert.deepEqual(
            ref.children.map((node: { name: string }) => node.name),
            id === 'lookup-block'
              ? ['顶部', '拉伸区域', '底部']
              : ['可领取', '已领取', '已抢光', '未开始'],
          );
          assert.match(ref.archivePath, /^\/history\/design_/);
        }
      }
      if (step === 4) assert.match(JSON.stringify(messages), /data:image\/png;base64/);
      const steps = [
        [{ id: 'list', name: 'list_files', args: { resource: false } }],
        [
          {
            id: 'lookup-block',
            name: 'figma',
            args: { command: 'fetch-node', figmaUrl: blockUrl },
          },
          {
            id: 'lookup-states',
            name: 'figma',
            args: { command: 'fetch-node', figmaUrl: statesUrl },
          },
        ],
        [
          {
            id: 'save',
            name: 'write_file',
            args: {
              path: 'pages/home/index.tsx',
              content: 'export default function Coupon(){return null;}',
            },
          },
        ],
      ];
      // The normal delivery guard requests a screenshot when a source write is still dirty.
      const message = steps[step]
        ? new AIMessage({ content: '', tool_calls: steps[step] })
        : new AIMessage('核对当前入口');
      return { generations: [{ text: message.text, message }] };
    };
    return model;
  };
  const models = { low: modelFor('low'), high: modelFor('high') };
  let dirty = false;
  let inspections = 0;
  await runAgent({
    checkpoint: checkpoint() as never,
    model: models.low,
    reasoningModels: models,
    reasoningUserText: couponEdit.text,
    reasoningAdmissionId: couponEdit.id,
    reasoningContext: { hasSourceFiles: true, hasDesign: true },
    bootstrapHistory: [
      old,
      oldResult,
      new AIMessage({
        content: '',
        tool_calls: [{ id: 'old-rule', name: 'check_rules', args: {} }],
      }),
      priorFailure,
    ],
    messages: [couponEdit],
    instructions: '修改已有抢券区',
    maxTurns: 8,
    contextBudgetTokens: 100000,
    signal: new AbortController().signal,
    assertLease: async () => {},
    resolveImage: async () => ({
      mimeType: 'image/png',
      data: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRFsAAAAASUVORK5CYII=',
        'base64',
      ),
    }),
    tools: {
      list: async () => ['pages/home/index.tsx'],
      read: async () => '',
      remove: async () => '',
      slices: async () => '',
      rules: async () => '',
      figma: async (_command, args) =>
        args.figmaUrl === blockUrl ? fetchedTree('1:2', '卡片背景') : fetchedTree('1:3', '四态'),
      write: async () => {
        dirty = true;
        return '已保存';
      },
      preview: {
        build: async () => '{}',
        needsInspection: async () => dirty,
        inspect: async () => {
          dirty = false;
          inspections++;
          return JSON.stringify({
            ok: true,
            entryPath: 'pages/home/index.tsx',
            fileRevision: 2,
            imageRef: 'preview://' + 'b'.repeat(64),
          });
        },
      },
    },
  });
  assert.deepEqual(selected, ['low', 'low', 'high', 'low', 'high']);
  assert.deepEqual(view, ['1:2', '1:3']);
  assert.equal(inspections, 1);
});

test('局部设计的高思考可随参数纠正回落，规则失败保持升级', () => {
  const input = { userText: couponEdit.text, hasSourceFiles: true, admissionId: couponEdit.id };
  const messages: BaseMessage[] = [couponEdit];
  const append = (id: string, name: string, args: Record<string, unknown>, content: string) => {
    messages.push(
      new AIMessage({ content: '', tool_calls: [{ id, name, args }] }),
      new ToolMessage({ tool_call_id: id, name, content }),
    );
  };
  append('node', 'figma', { command: 'fetch-node' }, fetchedTree('1:3', '四态'));
  const evidence = updateReasoningState(input, { messages });
  assert.equal(evidence.decision.effort, 'high');
  append(
    'arguments',
    'figma',
    { command: 'inspect-node' },
    JSON.stringify(toolFeedback('INVALID_ARGUMENT')),
  );
  const correction = updateReasoningState(input, { messages, _pixelprintReasoning: evidence });
  assert.equal(correction.decision.effort, 'low');
  append('check', 'check_rules', {}, JSON.stringify(toolFeedback('RULES_FAILED')));
  const failure = updateReasoningState(input, { messages, _pixelprintReasoning: correction });
  append('list', 'list_files', {}, '[]');
  assert.equal(
    updateReasoningState(input, { messages, _pixelprintReasoning: failure }).decision.reason,
    'rules_failed',
  );
  for (const userText of ['整页重构并支持四态按钮', '按节点还原优惠券按钮四态并接入支付接口'])
    assert.equal(initialReasoningDecision({ ...input, userText }).effort, 'high');
  assert.equal(initialReasoningDecision({ ...input, hasSourceFiles: false }).effort, 'high');
});

test('浅层树、截断、资源告警、未知结果保持完整，并可从归档回读同稿的每个原始节点', async () => {
  const archive = fixture(),
    view = createHistoricalDesignView(archive, 100000);
  const full = JSON.parse(fetchedTree('1:2', '背景'));
  const payloads = [
    full,
    JSON.parse(fetchedTree('1:3', '状态')),
    { ...full, data: { ...full.data, _depth: 2 } },
    { ...full, data: { ...full.data, truncatedSuspects: ['1:2'] } },
    { ...full, data: { ...full.data, resourceWarnings: ['字体替代'] } },
    { ...full, outcome: 'unknown' },
  ];
  const history = payloads.flatMap((payload, i) => {
    const id = 'fetched-' + i;
    return [
      new AIMessage({
        content: '',
        tool_calls: [
          {
            id,
            name: 'figma',
            args: { command: 'fetch-node', figmaUrl: i === 1 ? statesUrl : blockUrl },
          },
        ],
      }),
      new ToolMessage({ tool_call_id: id, name: 'figma', content: JSON.stringify(payload) }),
    ];
  });
  const messages = [...history, couponEdit];
  const result = await view(messages, couponEdit.id, 0, true);
  for (const index of [1, 3]) {
    const ref = JSON.parse(result[index].text);
    assert.equal(
      JSON.parse((await archive.load(ref.archivePath))!).result.data.content,
      messages[index].text,
    );
  }
  assert.deepEqual(result.slice(4), messages.slice(4));
  assert.deepEqual(await view(messages, couponEdit.id), messages);
});
