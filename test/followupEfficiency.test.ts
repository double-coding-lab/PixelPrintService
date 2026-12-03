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
function fixture() {
  const saver = Object.assign(new MemorySaver(), {
    config: (namespace = '', id?: string) => ({
      configurable: {
        thread_id: 'design-history',
        checkpoint_ns: namespace,
        ...(id ? { checkpoint_id: id } : {}),
      },
    }),
  });
  return createHistoryArchive({ checkpoint: saver as never, guard: async () => {} });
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
