import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { FakeToolCallingModel } from 'langchain';
import { previewDiagnostic } from '../src/functions/d2c/preview/diagnostics';
import { editMinimum } from '../src/functions/d2c/preview/editAcceptance';
import {
  previewCoverageSchema,
  previewInteractionResultSchema,
  previewLayoutResultSchema,
} from '../src/functions/d2c/preview/interaction';
import { analyzeAcceptanceScope } from '../src/functions/d2c/run/agent/acceptanceScope';
import { runAgent } from '../src/functions/d2c/run/agent/agent';
import { editFileText } from '../src/functions/d2c/run/editFile';
import { toolFeedback } from '../src/functions/d2c/run/toolFeedback';
import type { GenerationTools } from '../src/functions/d2c/run/types';

const entry = 'pages/home/index.tsx';
const question = '只把按钮文案「提交」改为「确定」，保留其余文字、布局和交互不变。';
const original = 'export const Page = () => <button data-node-id="1:2">提交</button>;';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
type Outcome =
  | 'review'
  | 'compile'
  | 'unavailable'
  | 'pass'
  | 'network'
  | 'runtime'
  | 'missingCapture'
  | 'missingRules'
  | 'overflow'
  | 'violation'
  | 'stale';

/** 规则失败与真实工具一致，违规报告嵌在反馈的 report 字符串中。 */
function rules(outcome: Outcome) {
  if (outcome === 'missingRules') return toolFeedback('RULES_FAILED', { detail: '规则报告缺失' });
  const ok = outcome !== 'violation';
  const required =
    'R01 R02 R03 R04 R05 R06 R08 R09 R12 R14 R16 R17 R18 R19 R20 R21 R22 R23 R24'.split(' ');
  const report = {
    ok,
    checked: required,
    passed: ok ? required : required.filter((r) => r !== 'R21'),
    failed: ok ? [] : ['R21'],
    skipped: [],
    warnings: [],
    violations: ok ? [] : [{ rule: 'R21', file: entry, nodeId: '1:2', message: '尺寸偏差' }],
  };
  return ok ? report : { ...toolFeedback('RULES_FAILED'), report: JSON.stringify(report) };
}

/** 截图采集成功与当前修订通过是两件事。保留浏览器真实的断言、覆盖和布局字段。 */
function capture(outcome: Outcome, revision: number, text: string) {
  const fileRevision = outcome === 'stale' ? revision - 1 : revision;
  const errors =
    outcome === 'network'
      ? [{ code: 'CDN_PREFETCH_TIMEOUT' }]
      : outcome === 'runtime'
        ? [{ code: 'PAGE_RUNTIME_ERROR' }]
        : [];
  return {
    ok: true,
    previewId: 'preview-' + fileRevision,
    entryPath: entry,
    fileRevision,
    imageRef: 'preview://capture-' + fileRevision,
    ...(outcome === 'review' ? { visualNotice: '需要确认文字周边留白。' } : {}),
    width: 375,
    height: 900,
    viewport: { width: 375, unit: 'css_px' },
    coverage: previewCoverageSchema.parse({
      mode: 'page',
      documentHeight: 900,
      x: 0,
      y: 0,
      width: 375,
      height: 900,
      viewportHeight: 900,
      nestedScroll: false,
    }),
    minimumChecks: { covered: true, labels: 1, animationRequired: false, fullPage: false },
    interaction: previewInteractionResultSchema.parse({
      passed: true,
      steps: [true, text].map((observed, i) => ({
        step: i + 1,
        type: 'expect',
        passed: true,
        reason: 'matched',
        observed,
      })),
    }),
    layout: previewLayoutResultSchema.parse({
      durationMs: 1,
      checked: 1,
      truncated: false,
      issues:
        outcome === 'overflow'
          ? [{ code: 'overflow', selector: '[data-node-id="1:2"]', expected: 32, actual: 48 }]
          : [],
    }),
    errors,
    missingAssets: [],
  };
}

/** 每次真实 edit_file 都换一份快照。模型若再次获准发言就会请求写入，便于发现误触发的修复。 */
async function exercise(...outcomes: Outcome[]) {
  let content = original;
  let revision = 0;
  let passingRevision = 0;
  let ruleRevision = 0;
  let requests = 0;
  const inspected: number[] = [];
  const checked: number[] = [];
  const outcome = () => outcomes[revision - 1] ?? 'pass';
  const unused = async () => assert.fail('意外调用其他工具');
  const tools: GenerationTools = {
    list: async () => [entry],
    read: async () =>
      JSON.stringify({
        content,
        offset: 0,
        totalCharacters: content.length,
        nextOffset: null,
        sha256: hash(content),
      }),
    write: unused,
    remove: unused,
    figma: unused,
    slices: unused,
    edit: async (path, oldText, newText, sha) => {
      assert.equal(path, entry);
      content = editFileText(path, content, oldText, newText, sha);
      revision++;
      return JSON.stringify({ ok: true, path, sha256: hash(content) });
    },
    acceptanceSnapshot: async () =>
      revision
        ? {
            design: true,
            target: 'h5',
            key: hash('design:' + content),
            sourceKey: hash(content),
            scope: analyzeAcceptanceScope({
              baseline: [{ path: entry, content: original }],
              files: [{ path: entry, content }],
            }),
          }
        : undefined,
    localPreviewTarget: async () => (revision ? { entry, design: true } : undefined),
    localCopyEvidence: async () => ({
      historical: 0,
      change: { id: '1:2', before: '提交', after: content.match(/>([^<>]*)<\/button>/)?.[1] ?? '' },
    }),
    localRulesPassed: async () => revision > 0 && ruleRevision === revision,
    rules: async (path, mode) => {
      assert.equal(path, 'pages/home');
      assert.equal(mode, 'merge');
      checked.push(revision);
      const report = rules(outcome());
      if (report.ok) ruleRevision = revision;
      return JSON.stringify(report);
    },
    preview: {
      build: unused,
      minimum: () =>
        editMinimum(
          new Map([[entry, original]]),
          new Map([[entry, content]]),
          entry,
          question,
          '1:2',
        ),
      needsInspection: async () => revision > 0 && inspected.at(-1) !== revision,
      latestPassingCapture: () =>
        revision > 0 && passingRevision === revision
          ? { entry, page: true, interaction: false, revision }
          : undefined,
      inspect: async (path) => {
        assert.equal(path, entry);
        inspected.push(revision);
        if (outcome() === 'compile' || outcome() === 'unavailable') {
          return JSON.stringify({
            ok: false,
            status: 'failed',
            entryPath: entry,
            fileRevision: revision,
            previewId: 'preview-' + revision,
            diagnostic: previewDiagnostic(
              outcome() === 'compile'
                ? { code: 'SYNTAX_ERROR', file: entry, line: 1 }
                : { code: 'DOCKER_UNAVAILABLE' },
            ),
          });
        }
        const label = tools.preview?.minimum?.(entry)?.labels[0];
        assert.equal(label?.selector, '[data-node-id="1:2"]');
        assert.ok(label && content.includes('>' + label.text + '</button>'));
        const report = capture(outcome(), revision, label.text);
        if (!report.errors.length && !report.layout.issues.length && outcome() !== 'missingCapture')
          passingRevision = report.fileRevision;
        return JSON.stringify(report);
      },
    },
  };
  const labels = [
    '提交',
    ...(outcomes[0] === 'compile' ? ['确', '确定'] : ['确定', '确定！', '确定！！']),
  ];
  const model = new FakeToolCallingModel();
  model.bindTools = () => model;
  model._generate = async () => {
    requests++;
    if (requests === 2 && outcome() === 'review') {
      const message = new AIMessage('一致：文字可见且周边留白完整');
      return { generations: [{ text: message.text, message }] };
    }
    const message = new AIMessage({
      content: '',
      tool_calls: [
        {
          name: 'edit_file',
          id: 'save-' + requests,
          args: {
            path: entry,
            expectedSha256: hash(content),
            oldText: labels[revision],
            newText: labels[revision + 1] ?? '不应继续修改',
          },
        },
      ],
    });
    return { generations: [{ text: message.text, message }] };
  };
  const result = await runAgent({
    model,
    messages: [new HumanMessage({ id: 'admission', content: question })],
    reasoningAdmissionId: 'admission',
    reasoningUserText: question,
    reasoningContext: { hasSourceFiles: true, hasDesign: true },
    resolveImage: async (ref) =>
      ref === 'preview://capture-1'
        ? {
            mimeType: 'image/png',
            data: Buffer.from(
              'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
              'base64',
            ),
          }
        : null,
    instructions: '完成本轮文案修改。',
    maxTurns: 10,
    contextBudgetTokens: 100000,
    signal: new AbortController().signal,
    assertLease: async () => {},
    tools,
  });
  const revisions = outcomes.map((_, i) => i + 1);
  assert.equal(requests, outcomes.length + Number(outcomes.includes('review')), result.output);
  assert.equal(result.usage.requests, requests);
  assert.equal(revision, outcomes.length);
  assert.deepEqual(checked, revisions);
  assert.deepEqual(inspected, revisions);
  assert.ok(result.acceptance, result.output);
  assert.equal(result.acceptance.metrics.generation.modelCalls, 1);
  assert.equal(result.acceptance.metrics.acceptance.modelCalls, requests - 1);
  return { status: result.acceptance.status, output: result.output, content };
}

test('出现视觉疑点时只复核一次，禁止重查整页和重复截图', async () => {
  const result = await exercise('review');
  assert.equal(result.status, 'passed', result.output);
});

test('有设计稿的纯文案修改由平台直接验收，验收模型调用为零', async () => {
  const result = await exercise('pass');
  assert.equal(result.content, original.replace('提交', '确定'));
  assert.equal(result.status, 'passed');
  assert.match(result.output, /验收通过/);
});

for (const outcome of [
  'network',
  'runtime',
  'missingCapture',
  'missingRules',
  'unavailable',
] as const) {
  test('环境不可用、运行异常或缺少证据，不能触发修复或通过 ' + outcome, async () => {
    const result = await exercise(outcome);
    assert.equal(result.content, original.replace('提交', '确定'));
    assert.equal(result.status, 'pending');
    assert.match(result.output, /待验证/);
    assert.doesNotMatch(result.output, /验收通过/);
  });
}

test('连续三次溢出只允许两轮修复，最后一轮仍须复验并报告失败', async () => {
  const result = await exercise('overflow', 'overflow', 'overflow');
  assert.equal(result.status, 'failed');
  assert.match(result.output, /验收失败/);
});

test('规则违规修复后，新规则通过不能与上一修订的截图拼成通过', async () => {
  const result = await exercise('violation', 'stale');
  assert.equal(result.status, 'pending');
  assert.doesNotMatch(result.output, /验收通过/);
});

test('修复溢出后，当前截图通过也不能沿用上一修订的规则结果', async () => {
  const result = await exercise('overflow', 'missingRules');
  assert.equal(result.status, 'pending');
  assert.doesNotMatch(result.output, /验收通过/);
});

test('编译明确报告源码错误时允许修复，重新取得当前修订的完整证据后通过', async () => {
  const result = await exercise('compile', 'pass');
  assert.equal(result.content, original.replace('提交', '确定'));
  assert.equal(result.status, 'passed');
  assert.match(result.output, /验收通过/);
});
