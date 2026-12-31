import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { FakeToolCallingModel } from 'langchain';
import { runAgent } from '../src/functions/d2c/run/agent/agent';
import {
  createIncrementalVerificationMiddleware,
  interactionChange,
  satisfiesInteractionPlan,
  interactionStateEvidence,
} from '../src/functions/d2c/run/agent/incrementalVerification';
import {
  messageToAgentRecords,
  storedHistoryToMessages,
} from '../src/functions/d2c/run/agent/history';
import type { GenerationTools, StoredAgentMessage } from '../src/functions/d2c/run/types';

const actions = [
  { type: 'expect', selector: '#name', state: 'text', text: 'initial' },
  { type: 'click', selector: '#next' },
  { type: 'expect', selector: '#name', state: 'text', text: 'selected' },
];

test('已有源码交互修改单独分类，首次生成和解释不套用交互收尾', () => {
  assert.equal(interactionChange('添加点击名字居中', true), true);
  assert.equal(interactionChange('需循环滚动 并且支持滑动', true), true);
  assert.equal(interactionChange('添加点击名字居中', false), false);
  assert.equal(interactionChange('解释如何实现滚动', true), false);
  assert.equal(interactionChange('请告诉我如何实现滑动', true), false);
  assert.equal(interactionChange('把主题切换成蓝色', true), false);
  assert.equal(interactionChange('修改点击后进行整页验收', true), false);
  assert.equal(interactionChange('重新生成页面并添加点击', true), false);
  assert.equal(satisfiesInteractionPlan('点击名字', actions), true);
  assert.equal(satisfiesInteractionPlan('点击名字', [actions[0]]), false);
  assert.equal(satisfiesInteractionPlan('循环滚动并支持滑动', actions), false);
  const swipes = [-200, 200, -300].flatMap((deltaX) => [
    { type: 'swipe', selector: '#tabs', deltaX, deltaY: 0 },
    { type: 'expect', selector: '#selected', state: 'visible' },
  ]);
  assert.equal(satisfiesInteractionPlan('循环滚动并支持滑动', swipes), true);
  assert.equal(satisfiesInteractionPlan('循环滚动并支持滑动', swipes.slice(0, 4)), false);
});

/** 使用原生图/持久检查点及合成模型，测试验收收敛而不访问网关。 */
async function scenario(
  kind:
    | 'horizontal-stalled'
    | 'horizontal-pass'
    | 'summary-after-failure'
    | 'supplement-success'
    | 'asset-blocked'
    | 'replace-label'
    | 'planner-timeout'
    | 'planner-cutoff'
    | 'pass'
    | 'fail'
    | 'no-actions'
    | 'mutated'
    | 'guidance'
    | 'guided-result'
    | 'nested'
    | 'reads'
    | 'reads-then-verify'
    | 'visual'
    | 'progress'
    | 'edit-baseline'
    | 'edit-conflict'
    | 'simple-edit'
    | 'repair-progress'
    | 'alternating-reads'
    | 'entry-read'
    | 'assertion-progress'
    | 'deletions',
  batch = false,
) {
  let calls = 0,
    inspections = 0,
    mutations = 0;
  let sourceText = 'ready';
  const edits = [
    { oldText: 'rea', newText: 'chang' },
    { oldText: 'dy', newText: 'ed' },
  ];
  let editAttempts = 0;
  const editScenario = ['edit-baseline', 'edit-conflict', 'simple-edit'].includes(kind);
  const requestText = kind.startsWith('horizontal-')
    ? 'r-1o8lg7c 这个区域可以左右滑动'
    : kind === 'visual' || (editScenario && kind !== 'simple-edit')
      ? '点击名字，保持原有样式不变'
      : '点击名字';
  const sha = () => createHash('sha256').update(sourceText).digest('hex');
  const model = new FakeToolCallingModel();
  model.bindTools = () => model;
  model._generate = async (_messages, options) => {
    calls++;
    const tool = (name: string, args: Record<string, unknown>) =>
      new AIMessage({ content: '', tool_calls: [{ id: `tool-${calls}`, name, args }] });
    if (kind === 'planner-timeout') {
      if (calls === 2) {
        const signal = options?.signal;
        assert.ok(signal);
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 500);
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(signal.reason);
            },
            { once: true },
          );
        });
        assert.fail('补验截止信号没有到达模型');
      }
      const message = new AIMessage('完成');
      return { generations: [{ text: message.text, message }] };
    }
    if (kind === 'planner-cutoff') {
      assert.equal(
        _messages.some((message) => message.text === '历史设计稿'),
        calls === 1,
      );
      assert.ok(_messages.some((message) => message.text === requestText));
      const message = new AIMessage({
        content: '完成',
        response_metadata: calls === 1 ? {} : { finish_reason: 'length' },
      });
      return { generations: [{ text: message.text, message }] };
    }
    if (kind === 'guided-result' && calls === 3) {
      const message = new AIMessage('已更新图片，并验证了选项切换。');
      return { generations: [{ text: message.text, message }] };
    }
    if (kind === 'replace-label') {
      assert.equal(calls, 1);
      const message = tool('inspect_preview', {
        actions: [
          { type: 'expect', selector: '#one .on', state: 'text', text: 'selected' },
          { type: 'click', selector: '#two' },
          { type: 'expect', selector: '#two .on', state: 'text', text: 'selected' },
          { type: 'click', selector: '#one' },
          { type: 'expect', selector: '#one .on', state: 'text', text: 'selected' },
        ],
      });
      return { generations: [{ text: '', message }] };
    }
    if (kind === 'supplement-success') {
      const message = calls === 2 ? new AIMessage('已完成') : tool('inspect_preview', { actions });
      return { generations: [{ text: message.text, message }] };
    }
    if (kind === 'summary-after-failure' || kind.startsWith('horizontal-')) {
      const message =
        kind === 'summary-after-failure'
          ? calls === 1
            ? tool('inspect_preview', { actions })
            : new AIMessage('已经完成')
          : calls % 2
            ? tool('write_file', { path: 'page.tsx', content: 'repair-' + calls })
            : tool('inspect_preview', { actions: horizontal });
      return { generations: [{ text: message.text, message }] };
    }
    if (kind === 'entry-read' && [3, 5, 7].includes(calls)) {
      const message = tool('read_file', { path: 'page.tsx', offset: calls - 3, length: 1 });
      return { generations: [{ text: '', message }] };
    }
    if (kind === 'alternating-reads') {
      const alternate = actions.map((action) =>
        action.type === 'click' ? { ...action, selector: '#other' } : action,
      );
      const message =
        calls % 2 === 0
          ? tool('read_file', { path: `notes-${calls}.md` })
          : tool('inspect_preview', { actions: inspections % 2 ? alternate : actions });
      return { generations: [{ text: '', message }] };
    }
    const message =
      kind === 'reads' || (kind === 'reads-then-verify' && calls <= 9)
        ? tool('read_file', { path: 'page.tsx', length: 2000, offset: 0 })
        : kind === 'no-actions'
          ? new AIMessage('已经完成')
          : (kind === 'mutated' && calls === 1) || (kind === 'guided-result' && calls === 2)
            ? new AIMessage({
                content: '',
                tool_calls: [
                  {
                    id: 'mixed-write',
                    name: 'write_file',
                    args: { path: 'page.tsx', content: 'changed' },
                  },
                  { id: 'mixed-inspect', name: 'inspect_preview', args: { actions } },
                ],
              })
            : tool('inspect_preview', { actions });
    const next =
      kind === 'repair-progress'
        ? calls % 2
          ? tool('write_file', { path: 'page.tsx', content: `repair-${calls}` })
          : tool('inspect_preview', { actions })
        : editScenario && calls === 1
          ? tool('read_file', { path: 'page.tsx' })
          : editScenario && calls === 2
            ? new AIMessage({
                content: '',
                tool_calls: [
                  {
                    id: 'saved-edit-plan',
                    name: 'edit_file',
                    args: batch
                      ? { path: 'page.tsx', edits }
                      : { path: 'page.tsx', oldText: 'ready', newText: 'changed' },
                  },
                  {
                    id: 'saved-action-plan',
                    name: 'inspect_preview',
                    args: { entryPath: 'page.tsx', actions },
                  },
                ],
              })
            : kind === 'edit-baseline'
              ? new AIMessage('视觉一致：布局和间距保持一致。')
              : kind === 'deletions' && calls <= 12
                ? tool('delete_file', { path: `unused-${calls}.tsx` })
                : kind === 'progress' && calls <= 12
                  ? tool('write_file', { path: 'page.tsx', content: `revision-${calls}` })
                  : kind === 'visual'
                    ? [1, 2, 5].includes(calls)
                      ? tool('write_file', { path: 'page.tsx', content: 'changed' })
                      : [3, 6].includes(calls)
                        ? tool('inspect_preview', { actions })
                        : new AIMessage(
                            calls === 4
                              ? '发现视觉变化：标签间距变大。'
                              : '视觉一致：标签恢复了原有间距。',
                          )
                    : message;
    next.id = `model-reasoning-${calls}`;
    next.additional_kwargs.reasoning_content = `private thinking ${calls}`;
    return { generations: [{ text: next.text, message: next }] };
  };
  const tools: GenerationTools = {
    list: async () => ['page.tsx'],
    read: async (_path, _resource, offset = 0) =>
      kind === 'entry-read'
        ? JSON.stringify({
            path: 'page.tsx',
            content: sourceText.slice(offset, offset + 1),
            sha256: sha(),
            totalCharacters: sourceText.length,
            offset,
          })
        : editScenario || kind === 'alternating-reads'
          ? JSON.stringify({
              content: sourceText,
              sha256: sha(),
              totalCharacters: sourceText.length,
              offset: 0,
            })
          : '{}',
    editMany: async (path, fragments, expected) => {
      assert.deepEqual(fragments, edits);
      return tools.edit!(path, 'ready', 'changed', expected);
    },
    edit: async (_path, _old, next, expected) => {
      editAttempts++;
      if (expected !== sha())
        return JSON.stringify({
          type: 'tool_feedback',
          ok: false,
          code: 'EDIT_REVISION_CONFLICT',
          action: 'adjust',
          message: '版本变化，请重新读取',
        });
      assert.equal(sourceText, 'ready');
      sourceText = next;
      mutations++;
      return JSON.stringify({ ok: true, sha256: sha() });
    },
    write: async () => {
      mutations++;
      return '已保存';
    },
    remove: async (path) => {
      mutations++;
      return `已删除：${path}`;
    },
    figma: async () => assert.fail('局部交互不重扫Figma'),
    slices: async () => assert.fail('局部交互不重切图片'),
    rules: async () => assert.fail('局部交互不强制整页merge'),
    preview: {
      needsInspection: async () => false,
      build: async () => '{}',
      inspect: async (_entry, options) => {
        if (kind === 'mutated') assert.equal(mutations, 1, '检查必须在写入完成之后');
        inspections++;
        if (kind === 'edit-conflict' && inspections === 1) sourceText = 'concurrent-change';
        const passed =
          !(kind === 'supplement-success' && inspections === 1) &&
          ![
            'summary-after-failure',
            'fail',
            'edit-conflict',
            'alternating-reads',
            'entry-read',
          ].includes(kind) &&
          (!['repair-progress', 'assertion-progress'].includes(kind) || inspections >= 4);
        return JSON.stringify({
          ok: true,
          fileRevision: kind === 'visual' || editScenario ? mutations : inspections,
          ...(kind === 'visual' || editScenario
            ? { imageRef: 'attachment://' + String(mutations).repeat(64) }
            : {}),
          entryPath: 'page.tsx',
          errors: kind === 'nested' ? [{ code: 'NESTED_SCROLL_CONTAINER_CLIPPED' }] : [],
          missingAssets: kind === 'asset-blocked' ? ['unavailable'] : [],
          interaction: {
            passed,
            steps: options?.actions?.map((action, index) => ({
              type: action.type,
              observed:
                action.type === 'expect' && action.state === 'scrollLeft'
                  ? kind === 'horizontal-pass' && index === 2
                    ? 30
                    : 0
                  : action.type === 'expect' && action.state === 'text'
                    ? action.text
                    : action.type === 'expect' && kind === 'replace-label'
                      ? action.state === 'visible'
                      : undefined,
              passed: passed || (kind === 'assertion-progress' && inspections === 3 && index === 0),
            })),
          },
        });
      },
    },
  };
  const checkpoint = Object.assign(new MemorySaver(), {
    config: (namespace = '') => ({
      configurable: { thread_id: `interaction-${kind}`, checkpoint_ns: namespace },
    }),
  });
  let guided = false;
  const finalIds: string[] = [];
  const history: StoredAgentMessage[] = [];
  const input: Parameters<typeof runAgent>[0] = {
    model,
    bootstrapHistory:
      kind === 'planner-cutoff'
        ? [
            new HumanMessage({ id: 'previous', content: '历史设计稿' }),
            new AIMessage({ id: 'previous-answer', content: '上轮已完成' }),
          ]
        : [],
    messages: [new HumanMessage({ id: 'request', content: requestText })],
    instructions: '仅修改已有页面的交互',
    onMessage: async (message) => {
      for (const record of messageToAgentRecords(message))
        history.push(record.sdkItem as StoredAgentMessage);
      if (AIMessage.isInstance(message) && message.id?.startsWith('model-reasoning-'))
        assert.equal(
          message.additional_kwargs.reasoning_content,
          `private thinking ${message.id.slice('model-reasoning-'.length)}`,
        );
      if (message.id && message.text.includes('尚未通过验证')) finalIds.push(message.id);
    },
    reasoningUserText: requestText,
    reasoningAdmissionId: 'request',
    reasoningContext: { hasSourceFiles: true, hasDesign: true },
    tools,
    ...(kind === 'visual' || editScenario
      ? { resolveImage: async () => ({ mimeType: 'image/png', data: Buffer.from('fixture') }) }
      : {}),
    checkpoint,
    maxTurns: 20,
    contextBudgetTokens: 100000,
    signal: new AbortController().signal,
    assertLease: async () => {},
    ...(kind === 'guidance' || kind === 'guided-result'
      ? {
          readGuidance: async (applied: string[]) => {
            if (!guided && inspections === 1) {
              guided = true;
              return [
                {
                  id: 'new-guidance',
                  message: {
                    role: 'user' as const,
                    id: 'new-guidance',
                    content: kind === 'guided-result' ? '增加点击切换选项' : '点击名字并支持滑动',
                  },
                },
              ];
            }
            return [];
          },
        }
      : {}),
  };
  const result = await runAgent(input);
  storedHistoryToMessages(history);
  return {
    result,
    finalIds,
    rerun: async (id: string, text: string) => {
      const next = await runAgent({
        ...input,
        messages: [new HumanMessage({ id, content: text })],
        reasoningUserText: text,
        reasoningAdmissionId: id.startsWith('resume') ? undefined : id,
      });
      return { next, calls, inspections };
    },
    calls,
    inspections,
    mutations,
    editAttempts,
    sourceText,
    verification: (await checkpoint.getTuple(checkpoint.config()))?.checkpoint.channel_values
      ._pixelprintIncrementalVerification,
  };
}

test('真实交互断言通过后立即交付，不再进入模型重复读图或修改', async () => {
  const f = await scenario('pass');
  assert.equal(f.calls, 1);
  assert.equal(f.inspections, 1);
  assert.match(f.result.output, /已在预览中验证/);
});

test('最多一轮验收加两轮复验，失败交回未完成项而非模型无限空转', async () => {
  const f = await scenario('fail');
  assert.equal(f.inspections, 3);
  assert.equal(f.calls, 3);
  assert.match(f.result.output, /尚未通过/);
  assert.doesNotMatch(f.result.output, /已在预览中验证/);
});

test('没有动作证据时不能只凭模型宣称完成，两次收尾后明确未通过', async () => {
  const f = await scenario('no-actions');
  assert.equal(f.calls, 2);
  assert.equal(f.inspections, 0);
  assert.match(f.result.output, /尚未通过/);
});

test('同批写入和验收由平台串行，复用计划且只检查一次', async () => {
  const f = await scenario('mutated');
  assert.equal(f.mutations, 1);
  assert.equal(f.inspections, 1);
  assert.equal(f.calls, 1);
  assert.match(f.result.output, /已在预览中验证/);
});

test('运行中新增滑动要求重新核对验收范围，不复用旧点击通过结论', async () => {
  const f = await scenario('guidance');
  assert.equal(f.inspections, 4, JSON.stringify(f));
  assert.ok(f.finalIds.length > 0);
  assert.ok(
    f.finalIds.every((id) => /^[0-9a-f]{64}$/.test(id)),
    '追加指引后的交付ID也必须适配消息列64字符',
  );
  assert.match(f.result.output, /尚未通过/);
});

test('验收预算随原生检查点恢复，继续不重置，新的明确任务才重新核验', async () => {
  const f = await scenario('fail');
  const resumed = await f.rerun('resume', '继续');
  assert.equal(resumed.inspections, 3);
  assert.equal(resumed.calls, 3);
  assert.match(resumed.next.output, /尚未通过/);
  const platformResume = await f.rerun(
    'resume-platform',
    '继续当前任务。先核对已保存文件和工具结果，保留既有产物，不重复执行结果未知的副作用；按当前会话上下文继续。',
  );
  assert.equal(platformResume.inspections, 3);
  assert.equal(platformResume.calls, 3);
  assert.match(platformResume.next.output, /尚未通过/);
  const next = await f.rerun('new-request', '点击名字并修复选中态');
  assert.equal(next.inspections, 6);
  assert.equal(next.calls, 6);
});

test('静态列表三次滑动加body可见不能证明循环；真实状态变化与回环才能通过', () => {
  const plan = [
    { type: 'expect', selector: '#selected', state: 'text', text: 'last' },
    ...[-100, 100, -100].flatMap((deltaX, i) => [
      { type: 'swipe', selector: '#tabs', deltaX, deltaY: 0 },
      { type: 'expect', selector: '#selected', state: 'text', text: i === 1 ? 'last' : 'first' },
    ]),
  ];
  const steps = plan.map((action) => ({
    passed: true,
    observed: 'text' in action ? action.text : undefined,
  }));
  assert.equal(interactionStateEvidence('循环滑动', plan, steps), true);
  const fake = plan.map((action) =>
    action.type === 'expect' ? { type: 'expect', selector: 'body', state: 'visible' } : action,
  );
  assert.equal(
    interactionStateEvidence(
      '循环滑动',
      fake,
      fake.map(() => ({ passed: true, observed: true })),
    ),
    false,
  );
  assert.equal(
    interactionStateEvidence(
      '循环滑动',
      plan,
      plan.map(() => ({ passed: true, observed: 'last' })),
    ),
    false,
  );
});

test('内部滚动覆盖提示不阻止真实动作断言通过', async () => {
  const f = await scenario('nested');
  assert.equal(f.inspections, 1);
  assert.match(f.result.output, /已在预览中验证/);
});
test('首次截图前连续读取无新验收也有界交回，不抛模型轮次耗尽异常', async () => {
  const f = await scenario('reads');
  assert.equal(f.calls, 10);
  assert.equal(f.inspections, 0);
  assert.match(f.result.output, /尚未通过/);
});

test('连续无进展的工具结果后保留独立验收机会', async () => {
  const f = await scenario('reads-then-verify');
  assert.equal(f.calls, 10);
  assert.equal(f.inspections, 1);
  assert.match(f.result.output, /已在预览中验证/);
});

test('拖动过程中切换必须有松手前两处同一选中状态的观测', () => {
  const sample = (atStep: number, text: string) => ({
    atStep,
    expect: { type: 'expect', state: 'text', selector: '#selected', text },
  });
  const plan = [
    sample(1, '初始').expect,
    { type: 'swipe', selector: '#tabs', during: [sample(3, '第二项'), sample(8, '第三项')] },
    sample(1, '第三项').expect,
  ];
  const evidence = [
    { observed: '初始' },
    {
      during: [
        { atStep: 3, observed: '第二项' },
        { atStep: 8, observed: '第三项' },
      ],
    },
    { observed: '第三项' },
  ];
  const requirement = '支持滑动滚动 滑动的过程中 也需要选择当前滑动的经过的名字';
  assert.equal(interactionStateEvidence(requirement, plan, evidence), true);
  assert.equal(interactionStateEvidence(requirement, plan, [evidence[0], {}, evidence[2]]), false);
});

test('平台用改前画面复核最新修订，发现间距变化时补一次修正', async () => {
  const f = await scenario('visual');
  assert.equal(f.mutations, 2);
  assert.equal(f.inspections, 5);
  assert.equal(f.calls, 7);
  assert.match(f.result.output, /已在预览中验证/);
  assert.match(f.result.output, /视觉一致：标签恢复了原有间距/);
});

test('持续保存新源码版本超过八步仍可完成实现再验收', async () => {
  const f = await scenario('progress');
  assert.equal(f.mutations, 12);
  assert.equal(f.inspections, 1);
  assert.equal(f.calls, 13);
  assert.match(f.result.output, /已在预览中验证/);
});

test('改前截图后复用绑定版本的编辑和动作计划，不再要求模型生成补丁', async () => {
  const f = await scenario('edit-baseline');
  assert.equal(f.editAttempts, 1);
  assert.equal(f.mutations, 1);
  assert.equal(f.inspections, 3);
  assert.equal(f.calls, 3);
  assert.match(f.result.output, /视觉一致/);
});
test('同文件多处编辑跨改前截图保留整批参数和原始版本', async () => {
  const applied = await scenario('edit-baseline', true);
  assert.equal(applied.editAttempts, 1);
  assert.equal(applied.sourceText, 'changed');
  assert.equal(applied.mutations, 1);
  const stale = await scenario('edit-conflict', true);
  assert.equal(stale.editAttempts, 1);
  assert.equal(stale.mutations, 0);
  assert.equal(stale.sourceText, 'concurrent-change');
});
test('截图期间发生并发修改时，保留的编辑按旧摘要拒绝，不覆盖新内容', async () => {
  const f = await scenario('edit-conflict');
  assert.equal(f.editAttempts, 1);
  assert.equal(f.mutations, 0);
  assert.equal(f.sourceText, 'concurrent-change');
  assert.match(f.result.output, /尚未通过/);
});

test('连续成功清理源码计为进展，不在八步时禁止后续实现', async () => {
  const f = await scenario('deletions');
  assert.equal(f.mutations, 12);
  assert.equal(f.inspections, 1);
  assert.match(f.result.output, /已在预览中验证/);
});
test('恢复时核对完整历史，已发出的编辑不会因继续消息遮住回执而重发', async () => {
  const edit = {
    id: 'issued-edit',
    name: 'edit_file' as const,
    args: { path: 'page.tsx', oldText: 'old', newText: 'new', expectedSha256: 'a'.repeat(64) },
  };
  for (const status of ['saved', 'unknown', 'mixed']) {
    const known = status !== 'unknown';
    const mixed = status === 'mixed';
    const batch = mixed
      ? [edit, { ...edit, id: 'second-edit', args: { ...edit.args, path: 'other.tsx' } }]
      : [edit];
    const middleware = createIncrementalVerificationMiddleware({
      admissionId: 'request',
      userText: '点击名字',
      hasSourceFiles: true,
      finish: async () => assert.fail('恢复核对不提前收口'),
    });
    const before = middleware.beforeModel;
    assert.ok(before && typeof before === 'object' && 'hook' in before);
    const state = {
      _pixelprintIncrementalVerification: {
        admissionId: 'request',
        text: '点击名字',
        enabled: true,
        baselineAttempted: true,
        pendingEdits: batch,
        pendingEditInspection: { actions },
      },
      messages: [
        new HumanMessage({ id: 'request', content: '点击名字' }),
        new AIMessage({ content: '', tool_calls: batch }),
        ...(known
          ? [
              new ToolMessage({
                tool_call_id: edit.id,
                name: 'edit_file',
                content: JSON.stringify({ ok: true, sha256: 'b'.repeat(64) }),
              }),
            ]
          : []),
        ...(mixed
          ? [
              new ToolMessage({
                tool_call_id: 'second-edit',
                name: 'edit_file',
                content: JSON.stringify({
                  type: 'tool_feedback',
                  ok: false,
                  code: 'EDIT_REVISION_CONFLICT',
                  action: 'adjust',
                }),
              }),
            ]
          : []),
        new HumanMessage({ id: 'resume', content: '继续' }),
      ],
    };
    const result = (await before.hook(state as never, {} as never)) as any;
    assert.equal(result._pixelprintIncrementalVerification.pendingEdits, undefined);
    if (known) assert.equal(result._pixelprintIncrementalVerification.sourceChanged, true);
    if (known && !mixed)
      assert.deepEqual(
        result._pixelprintIncrementalVerification.pendingInspection.actions,
        actions,
      );
    else {
      assert.equal(result._pixelprintIncrementalVerification.pendingInspection, undefined);
      if (!known) {
        assert.equal(result._pixelprintIncrementalVerification.sourceChanged, true);
        assert.equal(result._pixelprintIncrementalVerification.writeUnconfirmed, true);
        assert.equal(result._pixelprintIncrementalVerification.passed, false);
        assert.match(result.messages[0].text, /结果未确认/);
      }
    }
  }
});

test('简单交互即使支持图片也不强制补改前截图或额外视觉模型轮次', async () => {
  const f = await scenario('simple-edit');
  assert.equal(f.calls, 2);
  assert.equal(f.inspections, 1);
  assert.equal(f.mutations, 1);
  assert.equal(f.sourceText, 'changed');
  assert.match(f.result.output, /已在预览中验证/);
});

test('真实修复进展允许超过三次检查，重复相同失败仍有界结束', async () => {
  const f = await scenario('repair-progress');
  assert.equal(f.mutations, 4);
  assert.equal(f.inspections, 4);
  assert.equal(f.calls, 8);
  assert.match(f.result.output, /已在预览中验证/);
});

test('弹窗开关、表单值和选中状态用同一对象的真实变化验收', () => {
  for (const [before, after, observations] of [
    [{ state: 'hidden' }, { state: 'visible' }, [false, true]],
    [{ state: 'visible' }, { state: 'hidden' }, [true, false]],
    [{ state: 'value', value: 'a' }, { state: 'value', value: 'b' }, ['a', 'b']],
    [{ state: 'checked', value: false }, { state: 'checked', value: true }, [false, true]],
  ] as const) {
    const plan = [
      { type: 'expect', selector: '#target', ...before },
      { type: 'click', selector: '#button' },
      { type: 'expect', selector: '#target', ...after },
    ];
    const steps = [{ observed: observations[0] }, {}, { observed: observations[1] }];
    assert.equal(satisfiesInteractionPlan('点击按钮', plan), true);
    assert.equal(interactionStateEvidence('点击按钮', plan, steps), true);
    assert.equal(interactionStateEvidence('点击按钮', plan, [steps[0], {}, steps[0]]), false);
    assert.equal(
      interactionStateEvidence(
        '点击按钮',
        [{ ...plan[0], selector: '#other' }, ...plan.slice(1)],
        steps,
      ),
      false,
    );
  }
});

test('交替动作计划和读取不同的无关文件仍在三次失败后交回', async () => {
  const f = await scenario('alternating-reads');
  assert.equal(f.inspections, 3);
  assert.equal(f.calls, 5);
  assert.match(f.result.output, /尚未通过/);
});

test('失败后取得更多真实断言证据可以继续复验', async () => {
  const f = await scenario('assertion-progress');
  assert.equal(f.inspections, 4);
  assert.equal(f.mutations, 0);
  assert.match(f.result.output, /已在预览中验证/);
});

test('旧检查点恢复后沿用已消耗的失败次数', async () => {
  const middleware = createIncrementalVerificationMiddleware({
    userText: '点击名字',
    hasSourceFiles: true,
    finish: async () => {},
  });
  const before = middleware.beforeModel;
  assert.ok(before && typeof before === 'object' && 'hook' in before);
  for (const budget of [
    { inspections: 2 },
    { inspections: 5, repeatedFailures: 2, failureKey: 'old' },
  ]) {
    const result = (await before.hook(
      {
        _pixelprintIncrementalVerification: { text: '点击名字', enabled: true, ...budget },
        messages: [
          new AIMessage({
            content: '',
            tool_calls: [{ id: 'next', name: 'inspect_preview', args: { actions } }],
          }),
          new ToolMessage({ tool_call_id: 'next', content: JSON.stringify({ ok: false }) }),
        ],
      } as never,
      {} as never,
    )) as any;
    assert.equal(result.jumpTo, 'end');
    assert.match(result.messages[0].text, /尚未通过/);
  }
});

test('失败后读取实际入口的新版本允许复验，换页读取同一版本不再刷新', async () => {
  const f = await scenario('entry-read');
  assert.equal(f.inspections, 5);
  assert.equal(f.calls, 8);
  assert.match(f.result.output, /尚未通过/);
});

const horizontal = [
  { type: 'expect', selector: '#seat', state: 'scrollLeft', max: 0 },
  { type: 'swipe', selector: '#seat', deltaX: -80, deltaY: 0 },
  { type: 'expect', selector: '#seat', state: 'scrollLeft', min: 1 },
];

test('坐席区左右滑动只接受同一容器的横向手势与实际位移', async () => {
  const text = 'r-1o8lg7c 这个区域可以左右滑动';
  assert.equal(satisfiesInteractionPlan(text, horizontal), true);
  assert.equal(
    satisfiesInteractionPlan(text, [
      horizontal[0],
      { ...horizontal[1], deltaX: 0, deltaY: 80 },
      horizontal[2],
    ]),
    false,
  );
  assert.equal(
    satisfiesInteractionPlan(text, [
      horizontal[0],
      horizontal[1],
      { ...horizontal[2], selector: '#other' },
    ]),
    false,
  );
  assert.equal(
    satisfiesInteractionPlan(text, [
      horizontal[0],
      { type: 'scroll', selector: '#seat', x: 30, y: 0 },
      horizontal[2],
    ]),
    false,
  );
  const ok = await scenario('horizontal-pass');
  assert.equal(ok.inspections, 1);
  assert.match(ok.result.output, /已在预览中验证/);
  const failed = await scenario('horizontal-stalled');
  assert.equal(failed.inspections, 2);
  assert.equal(failed.mutations, 2);
  assert.equal(failed.calls, 4);
  assert.match(failed.result.output, /横向滚动尚未通过.*内容横向移动/s);
});
test('当前版本已有失败记录，结束前仅补一次受限验证，无法通过时说明具体操作', async () => {
  const f = await scenario('summary-after-failure');
  assert.equal(f.calls, 3);
  assert.match(f.result.output, /点击.*运行预览/);
  assert.doesNotMatch(f.result.output, /拖动|回环|居中|浏览器证据|已保存/);
  assert.match(f.result.output, /尚未通过/);
});
test('补验模型输出被截断时不重新规划', async () => {
  const f = await scenario('planner-cutoff');
  assert.equal(f.calls, 2);
  assert.match(f.result.output, /尚未通过/);
});

test('独立补验超时会取消模型调用且保留未通过结论', async (t) => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => timeout(ms === 60_000 ? 50 : ms));
  const f = await scenario('planner-timeout');
  assert.equal(f.calls, 2);
  assert.match(f.result.output, /尚未通过/);
});

test('追加交互验证通过后，回到原任务并保留合并总结', async () => {
  const f = await scenario('guided-result');
  assert.equal(f.mutations, 1);
  assert.equal(f.inspections, 2);
  assert.equal(f.calls, 3);
  assert.equal(f.result.output, '已更新图片，并验证了选项切换。');
});

test('补验成功覆盖提前收尾的说法，不重复写入', async () => {
  const f = await scenario('supplement-success');
  assert.equal(f.calls, 3);
  assert.equal(f.inspections, 2);
  assert.equal(f.mutations, 0);
  assert.match(f.result.output, /已在预览中验证点击/);
});
test('不同子元素显示同一标签时，自动补测原标签显隐，无需追加模型调用', async () => {
  const f = await scenario('replace-label');
  assert.equal(f.inspections, 2);
  assert.equal(f.calls, 1);
  assert.match(f.result.output, /已在预览中验证点击/);
});

test('当前修订的动作断言通过但资源缺失，不重放操作，也不宣称整体验收通过', async () => {
  const f = await scenario('asset-blocked');
  assert.equal(f.inspections, 1);
  assert.match(f.result.output, /操作断言通过.*资源未加载.*整体尚未通过验证/);
  assert.doesNotMatch(f.result.output, /已在预览中验证/);
});
