import { completeCopyCheck } from '../ruleScan/copyEdit';
import { randomUUID } from 'node:crypto';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { z } from 'zod';
import type { AcceptanceScope } from './acceptanceScope';
import type { GenerationTools } from '../types';
import { previewCoverageSchema } from '../../preview/interaction';
import { resourceIssue } from '../../preview/resourceEvidence';
import { reviewBudgetSchema } from './ruleReviewBudget';
import { inspectionPlan } from './localVerification';
import { interactionIntent } from './followupScope';
import type { Verification } from './incrementalVerification';

export type AcceptanceSnapshot = {
  /** key 包含设计、规则及报告，sourceKey 只描述实际运行产物。 */
  key: string;
  sourceKey: string;
  design: boolean;
  target: string;
  scope: AcceptanceScope;
};
export type AcceptanceStatus = 'passed' | 'failed' | 'pending';
const maxRepairs = 2;

/** 当前请求的改动只能由本轮写入证明，旧页面动作通过不能代替实现。 */
export function needsImplementation(state: Verification) {
  return (
    state.writeUnconfirmed || (!state.sourceChanged && interactionIntent(state.text) === 'change')
  );
}

/** 交互中间件负责收集证据，补实现、补验和停止统一在此判定。 */
export function interactionStep(
  state: Verification,
  event: 'tools' | 'answer',
  horizontal: boolean,
  actionResults = 0,
) {
  const stalled = state.sinceInspection >= 8;
  if (state.repairPending && state.repairRounds >= maxRepairs) return 'finish';
  if (state.repeatedFailures >= (horizontal ? 2 : 3)) return 'finish';
  if (state.pendingEdits?.length || state.pendingInspection) return 'continue';
  if (needsImplementation(state)) {
    if (event === 'tools' && !stalled && !(state.passed && actionResults)) return 'continue';
    return state.implementationReminded ? 'finish' : 'implement';
  }
  if (state.passed) return 'finish';
  if (event === 'tools' && !stalled) return 'continue';
  if (state.awaitingRules) return 'finish';
  if (
    state.sourceChanged &&
    !state.recoveryAttempted &&
    (state.repairPending || state.verificationOnly)
  )
    return 'recover';
  if (state.supplemented || state.verificationOnly || state.reminders >= 1) return 'finish';
  return 'verify';
}

/** 缺少同修订证据时保留待验证；确认的缺陷和缺失证据分别报告。 */
export function interactionStatus(state: Verification, check?: string): AcceptanceStatus {
  if (needsImplementation(state)) return 'pending';
  if (
    (state.confirmedDefect && !state.passed) ||
    state.visualConclusion?.startsWith('发现视觉变化')
  )
    return 'failed';
  const motion = !state.motionObserved && /动画|动效|过渡|animation|transition/iu.test(state.text);
  return state.passed &&
    !state.outstandingRules.length &&
    !check &&
    !motion &&
    (!state.visualConclusion || state.visualConclusion.startsWith('视觉一致')) &&
    (!state.visualBaseline || !!state.visualConclusion)
    ? 'passed'
    : 'pending';
}

type Calls = NonNullable<AIMessage['tool_calls']>;
type Result = { status: AcceptanceStatus; reason: string };
type Decision =
  | { kind: 'execute'; calls: Calls }
  | { kind: 'repair'; reason: string }
  | { kind: 'review'; imageRef: string; reason: string }
  | ({ kind: 'finish' } & Result);
type Review = { file: string; rootNodeId: string; action: string };
type Evidence = Result & {
  review?: Review;
  imageRef?: string;
  retry?: boolean;
  defaultPlan?: Record<string, unknown>;
  visual?: boolean;
};
const pending = (reason: string): Evidence => ({ status: 'pending', reason });
const failed = (reason: string): Evidence => ({ status: 'failed', reason });
const passed: Evidence = { status: 'passed', reason: '' };
const call = (name: string, args: Record<string, unknown>): Calls[number] => ({
  name,
  args,
  id: 'accept-' + randomUUID(),
  type: 'tool_call',
});
const finish = ({ status, reason }: Result): Decision => ({ kind: 'finish', status, reason });
const budgetSchema = z.object({
  admission: z.string(),
  repairs: z.number().int().min(0).max(2),
  scans: z.array(z.string()).max(32),
  pendingScan: z.object({ key: z.string(), file: z.string(), rootNodeId: z.string() }).optional(),
  review: reviewBudgetSchema.default({ inputs: [], tokens: 0 }),
  retries: z.array(z.string()).max(32),
  failedKeys: z.array(z.string()).max(3),
});
export const acceptanceState = z.object({ _pixelprintAcceptance: budgetSchema.optional() });

/** 只使用平台产生的完整工具批次。混合写入不建立验收证明。 */
export function lastChecks(messages: BaseMessage[]) {
  let i = messages.length - 1;
  const results = new Map<string, ToolMessage>();
  while (i >= 0 && ToolMessage.isInstance(messages[i])) {
    const result = messages[i--] as ToolMessage;
    if (results.has(result.tool_call_id)) return;
    results.set(result.tool_call_id, result);
  }
  const source = messages[i];
  if (
    !source ||
    !AIMessage.isInstance(source) ||
    !results.size ||
    source.tool_calls?.length !== results.size
  )
    return;
  const records = [];
  for (const c of source.tool_calls) {
    const r = c.id && results.get(c.id);
    if (!r || r.name !== c.name || !['check_rules', 'inspect_preview'].includes(c.name)) return;
    results.delete(r.tool_call_id);
    let value;
    try {
      value = JSON.parse(r.text);
    } catch {
      /* 归档或损坏的回执不作通过依据。 */
    }
    records.push({ call: c, value: r.status === 'error' ? undefined : value });
  }
  return records;
}

const scan = z.object({
  file: z.string().max(512),
  rootNodeId: z.string().min(1).max(200),
  action: z.enum(['review_pending', 'rescan_scope']),
});
/** 固定规则输出和需要语义判断的缺口分开处理。跳过、缺失、归档均不是成功。 */
export function ruleEvidence(value: any, page: string, target: string): Evidence {
  const diagnostic = scan.safeParse(value?.nativeScanDiagnostic);
  if (value?.code === 'RULES_FAILED' && diagnostic.success) {
    const { file } = diagnostic.data;
    if (
      file.startsWith(page + '/') &&
      /^(?:blocks\/[a-zA-Z0-9_-]+\/)*rule-hits\.json$/.test(file.slice(page.length + 1))
    )
      return { ...pending('规则报告仍有未核实项。'), review: diagnostic.data };
  }
  if (value?.code === 'RULES_FAILED') {
    let report;
    try {
      report = JSON.parse(value.report);
    } catch {
      /* 缺少可信报告 */
    }
    if (
      Array.isArray(report?.violations) &&
      report.violations.some(
        (v: any) =>
          typeof v?.rule === 'string' &&
          !['GATE-native-rule-scan', 'RULES_REPORT_INVALID'].includes(v.rule),
      )
    )
      return failed('整页规则存在违规项。');
    return pending('整页规则缺少完整的扫描或检查结果。');
  }
  if (value?.type === 'tool_feedback' || !completeCopyCheck(JSON.stringify(value ?? {}), target))
    return pending('规则回执未完整覆盖当前目标的必检规则。');
  return passed;
}

/** 截图存在只证明采集执行。真正通过还要求当前入口的浏览器门禁记录。 */
export function browserEvidence(value: any, entry: string, verified: boolean): Evidence {
  if (value?.entryPath && value.entryPath !== entry) return pending('页面与检查入口不匹配。');
  if (!value || value.ok !== true) {
    if (
      value?.status === 'failed' &&
      /^(SYNTAX_ERROR|BUILD_SYNTAX_ERROR|TYPE_ERROR|MODULE_NOT_FOUND)$/.test(value.diagnostic?.code)
    )
      return failed('页面编译失败。');
    return { ...pending('未取得当前页面的有效构建和截图。'), retry: value?.status === 'building' };
  }
  if (
    value.entryPath !== entry ||
    !Array.isArray(value.errors) ||
    !Array.isArray(value.missingAssets) ||
    !value.errors.every((e: any) => typeof e?.code === 'string')
  )
    return pending('截图诊断不完整。');
  const resource = resourceIssue(value);
  if (resource) {
    if (
      value.errors.some((e: any) =>
        [
          'CDN_ASSET_NOT_FOUND',
          'FONT_ASSET_NOT_FOUND',
          'CDN_ASSET_MIME_INVALID',
          'FONT_ASSET_INVALID_FORMAT',
        ].includes(e.code),
      )
    )
      return failed(resource);
    return pending(resource);
  }
  if (
    value.layout?.issues?.length ||
    value.sliceAudit?.failures ||
    value.visualComparison?.findings?.length
  )
    return failed('布局、溢出或切图可见性检查发现异常。');
  if (value.interaction?.passed === false) {
    return Array.isArray(value.interaction.steps) &&
      value.interaction.steps.some(
        (step: { reason?: string }) => step?.reason === 'assertion_failed',
      )
      ? failed('预览操作或文字断言失败。')
      : pending('交互步骤未完整执行。');
  }
  if (
    value.errors.length ||
    value.sliceAudit?.truncated ||
    value.sliceAudit?.unverified ||
    value.layout?.truncated ||
    value.truncated ||
    value.coverage?.reason ||
    value.coverage?.nestedScroll ||
    value.minimumChecks?.covered === false ||
    (value.minimumChecks?.animationRequired && value.animation?.status !== 'changed') ||
    (value.animation && value.animation.status !== 'changed') ||
    !Number.isSafeInteger(value.fileRevision) ||
    !verified ||
    typeof value.imageRef !== 'string' ||
    !value.imageRef ||
    !previewCoverageSchema.safeParse(value.coverage).success
  )
    return pending('当前修订缺少完整的运行、布局或动效证据。');
  const visual = !!(
    value.visualComparison?.uncertain?.length ||
    value.visualWarnings?.length ||
    value.visualNotice
  );
  return { ...passed, visual, imageRef: value.imageRef };
}

/** 决策只依赖当前工作区和工具回执。模型不能写入预算或指定平台通过状态。 */
export function createAcceptanceController(admission: string) {
  let budget: z.infer<typeof budgetSchema> = {
    admission,
    repairs: 0,
    scans: [],
    review: { inputs: [], tokens: 0 },
    retries: [],
    failedKeys: [],
  };
  const pages = new Map<
    string,
    { key: string; sourceKey: string; rules?: Evidence; browser?: Evidence; revision?: number }
  >();
  let repairing: string | undefined;
  let active = false;
  let plans: Calls = [];
  let pendingReview: Evidence | undefined;
  let lastResult: Result | undefined;
  let reads = 0;
  const seen = new Set<string>();
  const issued = new Set<string>();
  function repair(key: string, reason: string): Decision {
    if (budget.repairs >= maxRepairs || budget.failedKeys.includes(key))
      return finish(failed(reason));
    budget.repairs++;
    budget.failedKeys.push(key);
    repairing = key;
    reads = 0;
    return { kind: 'repair', reason };
  }
  function restore(value: unknown) {
    const parsed = budgetSchema.safeParse(value);
    if (!parsed.success || parsed.data.admission !== admission) return;
    budget = parsed.data;
    if (budget.pendingScan) {
      // 进程中断时子请求可能已经计费，不能重新发放额度。仍可收取后台结果和复用程序报告。
      active = true;
      budget.review.stopped = true;
    }
  }
  async function decide(input: {
    snapshot: AcceptanceSnapshot;
    tools: GenerationTools;
    messages: BaseMessage[];
    canScan: boolean;
    fullPage: boolean;
    interaction?: boolean;
    force?: boolean;
    delivery?: () => Promise<{ problems: string[] }>;
    requireReview?: boolean;
  }): Promise<Decision | undefined> {
    const { snapshot: s, tools, messages } = input;
    const batch = lastChecks(messages);
    if (!active && !input.force && !batch) return;
    active = true;
    const { scope, key } = s;
    if (repairing === s.sourceKey || budget.failedKeys.includes(s.sourceKey))
      return finish(lastResult ?? failed('修复没有改变已检查的源码。'));
    if (scope.status === 'failed') {
      const error = scope.diagnostics[0];
      const reason = error
        ? '静态检查失败 ' +
          error.path +
          (error.line ? ' 第 ' + error.line + ' 行' : '') +
          ' ' +
          error.code +
          ' ' +
          error.message
        : '静态检查失败。';
      return repair(s.sourceKey, reason);
    }
    if (scope.status !== 'checked' || !scope.affectedEntries.length)
      return finish(
        pending(
          scope.status === 'unchanged'
            ? '未检测到与基线不同的运行源码。'
            : '未能完整确认变更范围或依赖。' + (scope.diagnostics[0]?.code ?? ''),
        ),
      );
    if (budget.review.stopped)
      return finish(pending('规则补审预算已用尽、输入重复或上次补审中断，未确认完整规则报告。'));
    if (budget.pendingScan?.key === key)
      return finish(pending('补审没有产生新的有效规则输入，已停止重复扫描。'));
    budget.pendingScan = undefined;
    repairing = undefined;
    const preview = tools.preview;
    if (!preview) return finish(pending('未接入运行预览。'));
    const capture = preview.latestPassingCapture?.();
    const currentEntries = scope.affectedEntries;
    if (currentEntries.length > 16)
      return finish(pending('变更范围过大，无法在单轮完成所有页面的验收。'));
    for (const entry of currentEntries) {
      const previous = pages.get(entry);
      if (previous?.key !== key) {
        // 仅规则报告变更时，只有预览服务仍认可同一修订，才能沿用运行证据。
        const valid =
          previous?.sourceKey === s.sourceKey &&
          previous.browser?.status === 'passed' &&
          previous.revision !== undefined &&
          capture?.entry === entry &&
          capture.revision === previous.revision;
        pages.set(entry, {
          key,
          sourceKey: s.sourceKey,
          ...(valid ? { browser: previous.browser, revision: previous.revision } : {}),
        });
      }
    }
    // 按真实入口配对。跨页批次不能用最后一次截图证明其他入口。
    for (const { call: c, value } of batch ?? []) {
      if (!c.id || seen.has(c.id)) continue;
      seen.add(c.id);
      const path = value?.actualScope ?? c.args;
      const entry =
        c.name === 'inspect_preview'
          ? (c.args.entryPath ??
            value?.entryPath ??
            (currentEntries.length === 1 ? currentEntries[0] : undefined))
          : currentEntries.find((p) => p.slice(0, p.lastIndexOf('/')) === path.path);
      if (!entry || !currentEntries.includes(entry)) continue;
      const state = pages.get(entry)!;
      if (c.name === 'check_rules' && path.mode === 'merge')
        state.rules = ruleEvidence(value, path.path, s.target);
      if (c.name === 'inspect_preview') {
        const verified =
          !!capture &&
          capture.entry === entry &&
          capture.revision === value?.fileRevision &&
          (!input.fullPage || capture.page) &&
          (!c.args.actions?.length || capture.interaction);
        const result = browserEvidence(value, entry, verified);
        state.revision = value?.fileRevision;
        if (
          !state.browser ||
          state.browser.retry ||
          result.status === 'failed' ||
          (result.status === 'pending' && state.browser.status === 'passed')
        )
          state.browser = result;
        else if (result.visual) state.browser.visual = true;
        const args = inspectionPlan.safeParse(c.args);
        // 聚焦截图不能证明默认态。仅在有效的只读采集明确缺少最低检查时补齐一次；
        // 不重放操作、不覆盖失败项，也不丢失布局和动效断言。
        if (
          state.browser === result &&
          result.status === 'pending' &&
          !input.interaction &&
          args.success &&
          args.data.focusSelector &&
          !args.data.actions?.length &&
          value?.ok === true &&
          value.entryPath === entry &&
          value.minimumChecks?.covered === false &&
          value.interaction?.focus?.passed === true &&
          value.errors?.length === 0 &&
          value.missingAssets?.length === 0 &&
          !value.truncated &&
          !value.coverage?.reason &&
          !value.coverage?.nestedScroll &&
          !value.layout?.truncated &&
          !value.sliceAudit?.truncated &&
          !value.sliceAudit?.unverified &&
          (!args.data.animation || value.animation?.status === 'changed')
        ) {
          const { focusSelector: _focus, ...checks } = args.data;
          result.retry = true;
          result.defaultPlan = {
            ...checks,
            entryPath: entry,
            ...(input.fullPage ? { fullPage: true } : {}),
          };
        }
        if (
          args.success &&
          !input.interaction &&
          !plans.some(
            (p) => JSON.stringify(p.args) === JSON.stringify({ ...args.data, entryPath: entry }),
          )
        )
          plans.push(call('inspect_preview', { ...args.data, entryPath: entry }));
      }
    }
    const gaps: Evidence[] = [];
    for (const entry of currentEntries) {
      const state = pages.get(entry)!;
      const page = entry.slice(0, entry.lastIndexOf('/'));
      const checks: Calls = [];
      if (s.design && !state.rules) {
        if (!page || !entry.includes('/')) return finish(pending('缺少可校验的页面规则目录。'));
        checks.push(call('check_rules', { path: page, mode: 'merge' }));
      }
      if (!input.interaction && !state.browser) {
        const saved = plans.filter((p) => p.args.entryPath === entry);
        checks.push(
          ...(saved.length
            ? saved.map((p) => call(p.name, p.args))
            : [
                call('inspect_preview', {
                  entryPath: entry,
                  ...(input.fullPage ? { fullPage: true } : {}),
                }),
              ]),
        );
      }
      if (checks.length) {
        const id = JSON.stringify([key, entry, checks.map((c) => c.name)]);
        if (issued.has(id)) return finish(pending('当前检查未返回可配对的结果，已停止重复执行。'));
        issued.add(id);
        return { kind: 'execute', calls: checks };
      }
      const rule = state.rules;
      if (rule?.review) {
        const { file, rootNodeId, action } = rule.review;
        const id = JSON.stringify([s.sourceKey, file, rootNodeId]);
        if (input.canScan && !budget.scans.includes(id) && budget.scans.length < 32) {
          budget.scans.push(id);
          budget.pendingScan = { key, file, rootNodeId };
          return {
            kind: 'execute',
            calls: [
              call('delegate_agent', {
                role: 'rule_scan',
                nodeId: rootNodeId,
                writePaths: [file],
                task:
                  action === 'review_pending'
                    ? '按原生 scan_pending 只补齐当前报告的未决判断，保留其余有效证据。'
                    : '仅复核当前绑定根的规则报告，优先复用通过指纹核验的结果，不扫描其他范围。',
              }),
            ],
          };
        }
      }
      if (state.browser?.retry && !input.interaction) {
        const id = JSON.stringify([s.sourceKey, entry]);
        const plan = plans.find((p) => p.args.entryPath === entry);
        if (
          !budget.retries.includes(id) &&
          budget.retries.length < 32 &&
          !plans.some((p) => p.args.entryPath === entry && p.args.actions?.length)
        ) {
          budget.retries.push(id);
          return {
            kind: 'execute',
            calls: [
              call(
                'inspect_preview',
                state.browser.defaultPlan ?? plan?.args ?? { entryPath: entry },
              ),
            ],
          };
        }
      }
      if (rule?.status === 'failed') {
        const historical = (await tools.localCopyEvidence?.(entry))?.historical;
        if (historical && historical > 0)
          return finish(
            failed('整页仍有 ' + historical + ' 条与当前文案无关的历史违规，未自动改动其他区域。'),
          );
      }
      if (rule && rule.status !== 'passed') gaps.push(rule);
      if (state.browser && state.browser.status !== 'passed') gaps.push(state.browser);
    }
    const problem = gaps.find((r) => r.status === 'failed');
    if (problem) return repair(s.sourceKey, problem.reason);
    if (gaps.length) return finish(gaps[0]);
    if (input.interaction) return finish(pending('交互已执行，整体规则与当前修订仍未完成配对。'));
    const delivery = await input.delivery?.();
    if (delivery?.problems.length) return repair(s.sourceKey, delivery.problems[0]);
    for (const entry of currentEntries) {
      const proof = pages.get(entry)!.browser;
      if (!proof) return finish(pending('缺少当前页面检查记录。'));
      if (proof.imageRef && (proof.visual || input.requireReview)) {
        pendingReview = proof;
        return {
          kind: 'review',
          imageRef: proof.imageRef,
          reason: '核对当前截图与要求，报告明确的视觉缺陷或无法确认的部分。',
        };
      }
    }
    const existing = scope.historicalDiagnostics?.[0];
    return finish({
      status: 'passed',
      reason:
        '已核对受影响页面的静态检查、构建与运行证据。' +
        (s.design ? '整页规则检查通过。' : '') +
        (existing
          ? '另有与修改前一致的历史类型提示，首项为 ' +
            existing.path +
            (existing.line ? ' 第 ' + existing.line + ' 行' : '') +
            ' ' +
            existing.code +
            '。'
          : ''),
    });
  }
  return {
    restore,
    checkpoint: () => structuredClone(budget),
    active: () => active,
    repairing: () => !!repairing,
    waiting: () => !!budget.pendingScan,
    /** 仅本控制器正在等待的报告能使用自动补审额度，普通委派不受影响。 */
    reviewBudget(file: string, rootNodeId?: string | null) {
      const scan = budget.pendingScan;
      if (scan && scan.file === file && scan.rootNodeId === rootNodeId) return budget.review;
    },
    async next(input: Parameters<typeof decide>[0]) {
      const result = await decide(input);
      if (result?.kind === 'repair') lastResult = failed(result.reason);
      return result;
    },
    /** 复审只能提供单项判断，最终结论仍由平台合并。 */
    review(text: string) {
      if (!pendingReview) return;
      pendingReview.imageRef = undefined;
      const match = /^(一致|缺陷|待验证)[：:]([^\n]{1,240})$/u.exec(text.trim());
      if (match?.[1] !== '一致')
        Object.assign(
          pendingReview,
          match?.[1] === '缺陷'
            ? failed(match[2])
            : pending(match?.[2] ?? '未取得明确的视觉复核结论。'),
        );
      pendingReview = undefined;
    },
    problem: () => lastResult?.reason ?? '上次修复尚未完成。',
    allowRead: () => ++reads <= 2,
  };
}
