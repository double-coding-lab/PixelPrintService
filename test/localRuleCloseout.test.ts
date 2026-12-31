import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { createGenerationTools } from '../src/functions/d2c/run/tools';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph-checkpoint';
import { FakeToolCallingModel } from 'langchain';
import { runAgent, type AgentRunInput } from '../src/functions/d2c/run/agent/agent';
import { firstEditSource, localSourceChange } from '../src/functions/d2c/run/agent/firstEditSource';
import { editFileText } from '../src/functions/d2c/run/editFile';
import type { GenerationTools } from '../src/functions/d2c/run/types';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const source = 'export const label = "ButtonFixture";';
const question = '只把按钮文案改为“确定”';
const path = 'pages/home/index.tsx';
const other = 'pages/other/index.tsx';
const marker = '下方是已完成的 read_file 回执';
function page(content: string, extra = {}) {
  return JSON.stringify({
    content,
    offset: 0,
    totalCharacters: content.length,
    nextOffset: null,
    sha256: hash(content),
    ...extra,
  });
}
function fixture(files = [path], initial = source) {
  let content = initial,
    lists = 0;
  const reads: string[] = [],
    versions: string[] = [];
  const unused = async () => {
    throw Error('UNEXPECTED_TOOL');
  };
  const tools: GenerationTools = {
    list: async () => {
      lists++;
      return files;
    },
    read: async (file, resource, offset, length) => {
      reads.push(file);
      assert.ok(files.includes(file));
      assert.equal(resource, false);
      assert.equal(offset, 0);
      assert.ok(length && length <= 8192);
      return page(content);
    },
    edit: async (file, oldText, newText, sha) => {
      versions.push(sha);
      content = editFileText(file, content, oldText, newText, sha);
      return JSON.stringify({ ok: true, sha256: hash(content) });
    },
    write: unused,
    remove: unused,
    figma: unused,
    slices: unused,
    rules: unused,
  };
  return {
    tools,
    reads,
    versions,
    lists: () => lists,
    content: () => content,
    change: (value: string) => {
      content = value;
    },
  };
}
function previousRead(target: string, content: string) {
  return [
    new AIMessage({
      content: '',
      tool_calls: [{ id: 'read', name: 'read_file', args: { path: target } }],
    }),
    new ToolMessage({ name: 'read_file', tool_call_id: 'read', content: page(content) }),
  ];
}
async function graph(
  tools: GenerationTools,
  reply: (messages: BaseMessage[], round: number) => AIMessage,
  text = question,
  extra: Partial<AgentRunInput> = {},
) {
  const model = new FakeToolCallingModel();
  model.bindTools = () => model;
  let rounds = 0;
  model._generate = async (messages) => {
    const message = reply(messages, ++rounds);
    return { generations: [{ text: message.text, message }] };
  };
  const result = await runAgent({
    model,
    messages: [new HumanMessage({ id: 'admission', content: text })],
    reasoningUserText: text,
    reasoningAdmissionId: 'admission',
    reasoningContext: { hasSourceFiles: true, hasDesign: false },
    instructions: '完成当前要求',
    maxTurns: 4,
    contextBudgetTokens: 100000,
    signal: new AbortController().signal,
    assertLease: async () => {},
    tools,
    ...extra,
  });
  assert.equal(result.usage.requests, rounds);
  return rounds;
}
function saveLabel() {
  return {
    id: 'edit-label',
    name: 'edit_file',
    args: { path, oldText: 'ButtonFixture', newText: '确定', expectedSha256: hash(source) },
  };
}

test('局部修改保存后平台并行验收，模型一次收到真实规则与截图结果', async () => {
  const f = fixture();
  let rulesStarted = false;
  let previewStarted = false;
  let release!: () => void;
  const open = new Promise<void>((resolve) => {
    release = resolve;
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const waitForBoth = () => {
    timeout ??= setTimeout(release, 5000);
    if (rulesStarted && previewStarted) release();
    return open;
  };
  try {
    f.tools.localPreviewTarget = async () => ({ entry: path, design: true });
    f.tools.localSelfCheckEligible = async () => false;
    f.tools.rules = async (dir, mode) => {
      assert.equal(dir, 'pages/home');
      assert.equal(mode, 'merge');
      assert.match(f.content(), /确定/);
      rulesStarted = true;
      await waitForBoth();
      assert.equal(previewStarted, true);
      return JSON.stringify({ ok: true, violations: [] });
    };
    f.tools.preview = {
      needsInspection: async () => !previewStarted,
      build: async () => assert.fail(),
      inspect: async (entry) => {
        assert.equal(entry, path);
        assert.match(f.content(), /确定/);
        previewStarted = true;
        await waitForBoth();
        assert.equal(rulesStarted, true);
        return JSON.stringify({ ok: true, fileRevision: 9, entryPath: path });
      },
    };
    const rounds = await graph(f.tools, (messages, round) => {
      if (round === 1) return new AIMessage({ content: '', tool_calls: [saveLabel()] });
      const results = messages.filter(ToolMessage.isInstance).map((m) => m.name);
      assert.deepEqual(results.slice(-2).sort(), ['check_rules', 'inspect_preview']);
      return new AIMessage('已核对改动。');
    });
    assert.equal(rounds, 2);
  } finally {
    clearTimeout(timeout);
  }
});

for (const scenario of [
  'first-failed',
  'different-revision',
  'retry-one',
  'rules-failed',
  'same-dialog',
  'passed',
]) {
  test('两个弹窗独立验收，核对全部目标、修订和规则 ' + scenario, async () => {
    const f = fixture();
    const plans = ['rules', 'pay'].map((name, i) => {
      const id = scenario === 'same-dialog' ? 'pay' : name;
      return {
        name: 'inspect_preview',
        id: 'check-' + i,
        args: {
          entryPath: path,
          actions: [
            { type: 'expect', state: 'hidden', selector: '#' + id },
            { type: 'click', selector: '#show-' + id },
            { type: 'expect', state: 'visible', selector: '#' + id },
          ],
        },
      };
    });
    f.tools.localPreviewTarget = async () => ({ entry: path, design: true });
    f.tools.localSelfCheckEligible = async () => false;
    f.tools.rules = async () =>
      JSON.stringify(
        scenario === 'rules-failed'
          ? { ok: false, violations: [{ rule: 'LAYOUT' }] }
          : { ok: true, violations: [] },
      );
    const checked: string[] = [];
    const outputs: string[] = [];
    f.tools.preview = {
      needsInspection: async () => false,
      build: async () => assert.fail(),
      inspect: async (entry, options) => {
        assert.match(f.content(), /确定/);
        const actions = options!.actions!;
        const selector = actions[0].selector;
        assert.ok(selector);
        const passed =
          selector === '#pay' ||
          (scenario !== 'first-failed' && (scenario !== 'retry-one' || checked.includes(selector)));
        checked.push(selector);
        const fileRevision = scenario === 'different-revision' && selector === '#rules' ? 8 : 9;
        return JSON.stringify({
          ok: true,
          fileRevision,
          entryPath: entry,
          interaction: {
            passed,
            steps: actions.map((action, i) => ({
              type: action.type,
              passed: passed || i !== 1,
              observed: i === 2,
              reason: !passed && i === 1 ? 'not_visible' : 'completed',
            })),
          },
        });
      },
    };
    await graph(
      f.tools,
      (_messages, round) =>
        round === 1
          ? new AIMessage({ content: '', tool_calls: [saveLabel(), ...plans] })
          : scenario === 'retry-one' && round === 2
            ? new AIMessage({ content: '', tool_calls: [{ ...plans[0], id: 'retry' }] })
            : new AIMessage('请核对结果。'),
      '点击按钮打开两个弹窗',
      {
        onMessage: async (m) => {
          if (AIMessage.isInstance(m)) outputs.push(m.text);
        },
      },
    );
    assert.deepEqual(checked, [
      scenario === 'same-dialog' ? '#pay' : '#rules',
      '#pay',
      ...(scenario === 'retry-one' ? ['#rules', '#pay'] : []),
    ]);
    assert.match(
      outputs.at(-1)!,
      ['passed', 'retry-one'].includes(scenario) ? /已在预览中验证/ : /尚未通过验证/,
    );
  });
}

/** 页面入口用于最终截图，局部规则调用沿本轮实际写入区块执行。 */
test('局部请求的页面merge收敛至实际修改区块，通过后复用同修订截图与规则', async () => {
  const f = fixture();
  const directory = 'pages/home/blocks/card';
  const checks: unknown[][] = [];
  let captured = false;
  f.tools.localSelfCheckEligible = async () => false;
  f.tools.localRuleDirectory = async () => directory;
  f.tools.localRulesPassed = async () => checks.length === 1;
  f.tools.rules = async (...args) => {
    checks.push(args);
    return JSON.stringify({ ok: true, violations: [] });
  };
  f.tools.preview = {
    build: async () => assert.fail('无需额外构建'),
    needsInspection: async () => false,
    latestPassingCapture: () =>
      captured ? { entry: path, page: true, interaction: false } : undefined,
    inspect: async () => {
      captured = true;
      return JSON.stringify({ ok: true, entryPath: path, fileRevision: 2 });
    },
  };
  await graph(
    f.tools,
    (messages, round) => {
      if (round === 1 || round === 3)
        return new AIMessage({
          content: '',
          tool_calls: [
            {
              name: 'check_rules',
              id: 'rules-' + round,
              args: { path: 'pages/home', mode: 'merge' },
            },
          ],
        });
      if (round === 2) {
        const result = messages.filter(ToolMessage.isInstance).at(-1)!;
        assert.deepEqual(JSON.parse(result.text).actualScope, { path: directory, mode: 'block' });
      }
      if (round === 2)
        return new AIMessage({
          content: '',
          tool_calls: [
            {
              name: 'inspect_preview',
              id: 'final-shot',
              args: { entryPath: path },
            },
          ],
        });
      assert.equal(round, 4);
      const receipt = JSON.parse(messages.filter(ToolMessage.isInstance).at(-1)!.text);
      assert.equal(receipt.reused, true);
      assert.equal(receipt.scope, 'local');
      return new AIMessage('本轮文案与最终截图已核对，完成。');
    },
    question,
    { maxTurns: 8 },
  );
  assert.deepEqual(checks, [[directory, 'block']]);
});

test('明确全量验收和其他页面保持请求范围，不套用局部区块结果', async () => {
  for (const text of [question + '，请执行整页规则验收', question]) {
    const f = fixture();
    f.tools.localSelfCheckEligible = async () => false;
    f.tools.localRuleDirectory = async () => 'pages/home/blocks/card';
    const checks: unknown[][] = [];
    f.tools.rules = async (...args) => {
      checks.push(args);
      return '{"ok":true}';
    };
    const requested = text === question ? 'pages/other' : 'pages/home';
    await graph(
      f.tools,
      (_messages, round) =>
        round === 1
          ? new AIMessage({
              content: '',
              tool_calls: [
                { name: 'check_rules', id: 'explicit', args: { path: requested, mode: 'merge' } },
              ],
            })
          : new AIMessage('已核对'),
      text,
    );
    assert.deepEqual(checks, [[requested, 'merge']]);
  }
});

for (const scenario of ['missing-screenshot', 'missing-rules', 'passed']) {
  test('局部验收结论只使用保存后的当前证据 ' + scenario, async () => {
    const f = fixture();
    let inspected = false;
    let checked = false;
    const output: string[] = [];
    f.tools.localPreviewTarget = async () =>
      f.content() === source ? undefined : { entry: path, design: true };
    f.tools.localSelfCheckEligible = async () => false;
    f.tools.localRulesPassed = async () => checked && scenario !== 'missing-rules';
    f.tools.rules = async () => {
      checked = true;
      return JSON.stringify({
        ok: scenario !== 'missing-rules',
        violations: scenario === 'missing-rules' ? [{ rule: 'R11' }] : [],
      });
    };
    f.tools.preview = {
      build: async () => assert.fail(),
      inspect: async () => {
        inspected = true;
        return JSON.stringify({ ok: true, fileRevision: 1, entryPath: path });
      },
      needsInspection: async () => f.content() !== source && !inspected,
      latestPassingCapture: () =>
        inspected && scenario !== 'missing-screenshot'
          ? { entry: path, page: true, interaction: false }
          : undefined,
    };
    const count = await graph(
      f.tools,
      (_, round) =>
        round === 1
          ? new AIMessage({ content: '', tool_calls: [saveLabel()] })
          : new AIMessage('全部通过'),
      question,
      {
        onMessage: async (m) => {
          if (AIMessage.isInstance(m) && m.text) output.push(m.text);
        },
      },
    );
    assert.equal(count, 2);
    assert.ok(inspected && checked);
    if (scenario === 'passed') assert.equal(output.at(-1), '全部通过');
    else {
      assert.ok(!output.includes('全部通过'));
      assert.match(output.at(-1)!, scenario === 'missing-rules' ? /规则通过记录/ : /预览证据/);
    }
  });
}

for (const explicit of [false, true]) {
  test(
    '连续四次保存只验最终修订，' + (explicit ? '显式采样计划留到保存后执行' : '提前收尾仍强制补验'),
    async (t) => {
      const f = fixture();
      const inspected: number[] = [];
      const checked: number[] = [];
      const generation = () => f.versions.length;
      const outputs: string[] = [];
      f.tools.localPreviewTarget = async () =>
        generation() ? { entry: path, design: true } : undefined;
      f.tools.localRulesPassed = async () => checked.at(-1) === generation();
      f.tools.rules = async () => {
        checked.push(generation());
        return JSON.stringify({ ok: true, violations: [] });
      };
      f.tools.preview = {
        minimum: () => ({ motion: true, labels: [], fullPage: true }),
        build: async () => assert.fail(),
        needsInspection: async () => generation() > 0 && inspected.at(-1) !== generation(),
        inspect: async (entry, options) => {
          inspected.push(generation());
          if (explicit) assert.equal(options?.animation?.selector, '.player');
          return JSON.stringify({ ok: true, entryPath: entry, fileRevision: generation() });
        },
        latestPassingCapture: () =>
          inspected.at(-1) === generation()
            ? { entry: path, page: true, interaction: false }
            : undefined,
      };
      await graph(
        f.tools,
        (_, round) => {
          if (round > 4) return new AIMessage('验收完成');
          const edit = {
            id: 'edit-' + round,
            name: 'edit_file',
            args: {
              path,
              oldText: round === 1 ? 'ButtonFixture' : 'Fixture' + (round - 1),
              newText: 'Fixture' + round,
              expectedSha256: hash(f.content()),
            },
          };
          return new AIMessage({
            content: '',
            tool_calls: [
              edit,
              ...(round === 4 && explicit
                ? [
                    {
                      id: 'shot',
                      name: 'inspect_preview',
                      args: { entryPath: path, animation: { selector: '.player' } },
                    },
                    {
                      id: 'rules',
                      name: 'check_rules',
                      args: { path: 'pages/home', mode: 'merge' },
                    },
                  ]
                : []),
            ],
          });
        },
        '只测试本页计分区的 Lottie 播放。复用已导入的 lottie/gold-arrow-local.js，在 pages/home/index.tsx 的 homeScorePredict 位置使用 @example/components 的 LottieAsync，jsonLoader 动态 import 该本地模块，保留原静态图片资源和布局。验证运行预览能播放。若当前预览缺少组件包，恢复该页面原状并报告具体原因。不要改动其他区域或发布。',
        {
          maxTurns: 8,
          onMessage: async (m) => {
            if (AIMessage.isInstance(m) && m.text) outputs.push(m.text);
          },
        },
      );
      t.diagnostic(JSON.stringify({ checked, inspected }));
      assert.deepEqual(checked, [4]);
      assert.deepEqual(inspected, [4]);
      assert.deepEqual(outputs, ['验收完成']);
    },
  );
}

for (const scenario of [
  'clean',
  'historical',
  'missing',
  'ambiguous',
  'extra',
  'screenshot',
  'refresh',
]) {
  test('精确单文案只在当前规则和可见性证据均完整时平台收尾 ' + scenario, async () => {
    const f = fixture();
    let checked = false,
      inspected = false,
      images = 0,
      checks = 0;
    const output: string[] = [];
    f.tools.localPreviewTarget = async () =>
      f.content() === source ? undefined : { entry: path, design: true };
    f.tools.localSelfCheckEligible = async () => false;
    f.tools.localRulesPassed = async () => checked && scenario === 'clean';
    f.tools.rules = async () => {
      checks++;
      checked = true;
      return JSON.stringify({ ok: scenario === 'clean' });
    };
    f.tools.localCopyEvidence = async () =>
      checked && scenario !== 'missing'
        ? {
            historical: scenario === 'clean' ? 0 : 4,
            change: { id: '1:2', before: 'ButtonFixture', after: '确定' },
          }
        : undefined;
    f.tools.preview = {
      build: async () => assert.fail(),
      inspect: async () => {
        images++;
        inspected = scenario !== 'refresh' || images > 1;
        return JSON.stringify({ ok: true, fileRevision: 1, entryPath: path });
      },
      minimum: () => ({
        motion: false,
        fullPage: false,
        labels: [
          {
            selector: '[data-node-id="1:2"]',
            text: scenario === 'ambiguous' ? '别的文字' : '确定',
          },
        ],
      }),
      needsInspection: async () => f.content() !== source && !inspected,
      latestPassingCapture: () =>
        inspected && scenario !== 'screenshot'
          ? { entry: path, page: true, interaction: false }
          : undefined,
    };
    const count = await graph(
      f.tools,
      (_, round) =>
        round === 1
          ? new AIMessage({ content: '', tool_calls: [saveLabel()] })
          : new AIMessage('完成'),
      '只把查询区出发站文案「ButtonFixture」改为「确定」，保留其余文字、布局和交互不变。' +
        (scenario === 'extra' ? '请检查文字。' : ''),
      {
        onMessage: async (m) => {
          if (AIMessage.isInstance(m) && m.text) output.push(m.text);
        },
      },
    );
    if (scenario !== 'extra') assert.ok(checked && inspected);
    if (scenario === 'refresh') {
      assert.equal(images, 2);
      assert.equal(checks, 1);
    }
    if (['clean', 'historical', 'refresh'].includes(scenario))
      assert.equal(count, 1, JSON.stringify(output));
    else {
      assert.ok(count >= 2);
      assert.ok(!output.some((value) => value.startsWith('文案已替换')));
    }
    if (scenario === 'historical') assert.match(output.at(-1)!, /整页检查仍未通过.*4 条/);
  });
}

for (const passed of [true, false]) {
  test('入口修改后区块补审成功，平台补一次同页 merge 并保留结果 ' + passed, async () => {
    const f = fixture();
    const checks: string[] = [];
    const summaries: string[] = [];
    let captures = 0;
    f.tools.localPreviewTarget = async () =>
      f.content() === source
        ? undefined
        : { entry: path, design: true, needsPageMerge: checks.at(-1) === 'block' };
    f.tools.localSelfCheckEligible = async () => false;
    f.tools.localRulesPassed = async () => passed && checks.at(-1) === 'merge';
    f.tools.localRuleIssue = async () => '整页合并检查未通过。';
    f.tools.rules = async (dir, mode) => {
      assert.equal(dir, 'pages/home');
      checks.push(mode);
      const ok = mode === 'block' || passed;
      return JSON.stringify({ ok, violations: ok ? [] : [{ rule: 'R21' }] });
    };
    f.tools.preview = {
      build: async () => assert.fail(),
      inspect: async () => {
        captures++;
        return JSON.stringify({ ok: true, fileRevision: 2, entryPath: path });
      },
      needsInspection: async () => !captures && f.content() !== source,
      latestPassingCapture: () =>
        captures ? { entry: path, page: true, interaction: false } : undefined,
    };
    const count = await graph(
      f.tools,
      (_, round) =>
        round === 1
          ? new AIMessage({
              content: '',
              tool_calls: [
                saveLabel(),
                { id: 'narrow', name: 'check_rules', args: { path: 'pages/home', mode: 'block' } },
              ],
            })
          : new AIMessage('全部通过'),
      question,
      {
        onMessage: async (m) => {
          if (AIMessage.isInstance(m) && m.text) summaries.push(m.text);
        },
      },
    );
    assert.equal(count, 2);
    assert.deepEqual(checks, ['block', 'merge']);
    assert.equal(captures, 1);
    if (passed) assert.equal(summaries.at(-1), '全部通过');
    else assert.match(summaries.at(-1)!, /整页合并检查未通过/);
  });
}
