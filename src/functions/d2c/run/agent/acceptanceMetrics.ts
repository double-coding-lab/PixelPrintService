import { z } from 'zod';
import type { ModelActivity } from './modelActivity';

export type AcceptancePhase = 'generation' | 'acceptance' | 'unattributed';
type Time = number | null;
type Interval = [number, number];
type ToolEvent = {
  name?: string;
  callId?: string;
  agentId?: string | null;
  status: 'started' | 'completed' | 'failed' | 'interrupted';
  recovered?: boolean;
};
type Tool = {
  name: string;
  phase: AcceptancePhase;
  start: Time;
  ended?: boolean;
  interval?: Interval;
};
type Request = {
  phase: AcceptancePhase;
  owner?: string;
  scope: ModelActivity['scope'];
  ended?: boolean;
  interval?: Interval;
  tokens?: ModelActivity['tokenUsage'];
};

const checks = new Set(['static_analysis', 'check_rules', 'build_preview', 'inspect_preview']);
const generation = new Set([
  'write_file',
  'edit_file',
  'delete_file',
  'prepare_slices',
  'import_lottie',
  'figma',
]);
const coordination = new Set(['wait_subagents', 'delegate_agent', 'ask_user', 'report_progress']);

/** 仅合并同阶段实测区间。并行检查、主子重叠和内嵌的浏览器分段均不能重复计时。 */
function duration(samples: { interval?: Interval }[]) {
  const ranges = samples.flatMap((sample) => (sample.interval ? [sample.interval] : []));
  if (!ranges.length) return null;
  let end = -Infinity;
  let total = 0;
  for (const [from, to] of ranges.sort(([a], [b]) => a - b)) {
    total += Math.max(0, to - Math.max(from, end));
    end = Math.max(end, to);
  }
  return Math.round(total);
}

/** 一轮一个实例，主子共享。phase 只取请求发起时的平台判定，不能由模型正文指定。 */
export function createAcceptanceMetrics({ complete = true } = {}) {
  const requests = new Map<string, Request>();
  const tools = new Map<string, Tool>();
  const phases = new Map<string, AcceptancePhase>();
  const pending = new Map<string, { calls: Set<string>; phase: AcceptancePhase }>();
  const initial = complete ? 'generation' : 'unattributed';

  /** 续作或新指令切断旧工具证据，已发生的请求仍按原阶段结算。 */
  function resetPhase(agentId: string | null = null) {
    const owner = agentId ?? 'main';
    const batch = pending.get(owner);
    if (batch) {
      for (const key of batch.calls) tools.get(key)!.ended = true;
      pending.delete(owner);
    }
    phases.set(owner, 'unattributed');
  }

  /** 按 operationId 锁定发起时归属，失败、重试、摘要和未结束请求均按实际次数计。 */
  function recordModel(
    event: ModelActivity,
    phase?: AcceptancePhase,
    at: Time = performance.now(),
  ) {
    const owner =
      event.agentId ??
      (event.scope === 'generation' || (event.scope === 'summary' && event.agentId === null)
        ? 'main'
        : undefined);
    let request = requests.get(event.operationId);
    if (!request) {
      // 无身份的旧子请求、单独的结束回执及无明确阶段的摘要不能继承主图状态。
      const inferred =
        owner && event.scope !== 'summary'
          ? (phases.get(owner) ?? (owner === 'main' ? initial : 'unattributed'))
          : 'unattributed';
      request = {
        owner,
        scope: event.scope,
        phase: owner && event.status === 'started' ? (phase ?? inferred) : 'unattributed',
      };
      requests.set(event.operationId, request);
    }
    if (request.owner !== owner || request.scope !== event.scope) request.phase = 'unattributed';
    if (event.status === 'started' || request.ended) return;
    request.ended = true;
    request.tokens = event.tokenUsage;
    if (at !== null && event.durationMs !== undefined) {
      request.interval = [at - event.durationMs, at];
    }
  }

  /** 每个 agent 单独配对。纯验收批次完成后才切换，写入、混合批次及补写历史隔断旧证据。 */
  function recordTool(event: ToolEvent, at: Time = performance.now()) {
    const owner = event.agentId ?? 'main';
    const { name, callId, status } = event;
    let batch = pending.get(owner);
    if (!callId) {
      if (batch) batch.phase = 'unattributed';
      phases.set(owner, 'unattributed');
      return;
    }
    const key = JSON.stringify([owner, callId]);
    const previous = tools.get(key);
    if (previous?.ended || (previous && status === 'started')) return;
    if (status === 'started' && name) {
      const phase = checks.has(name)
        ? 'acceptance'
        : generation.has(name) || name === 'read_file' || name === 'list_files'
          ? 'generation'
          : 'unattributed';
      tools.set(key, { name, phase, start: at });
      if (!batch) {
        batch = { calls: new Set(), phase };
        pending.set(owner, batch);
      } else if (batch.phase !== phase) batch.phase = 'unattributed';
      batch.calls.add(key);
      phases.set(owner, 'unattributed');
      return;
    }
    batch?.calls.delete(key);
    if (!batch?.calls.size) pending.delete(owner);
    if (!previous || !batch || (name && name !== previous.name) || event.recovered) {
      if (batch) batch.phase = 'unattributed';
      if (previous) previous.ended = true;
      phases.set(owner, 'unattributed');
      return;
    }
    previous.ended = true;
    if (previous.start !== null && at !== null && at >= previous.start) {
      previous.interval = [previous.start, at];
    }
    if (status !== 'completed') batch.phase = 'unattributed';
    if (!batch.calls.size) phases.set(owner, batch.phase);
  }

  /** 已知部分单独累计，未报告保留 null。只有完整采集且确有模型记录才可确认其他阶段为零。 */
  function snapshot() {
    const models = [...requests.values()];
    const actions = [...tools.values()].filter((tool) => !coordination.has(tool.name));
    const known = complete && models.length > 0 && !models.some((m) => m.phase === 'unattributed');
    const summarize = (phase: AcceptancePhase) => {
      const calls = models.filter((request) => request.phase === phase);
      const executed = actions.filter((tool) => tool.phase === phase);
      const reported = calls.flatMap(({ tokens }) => (tokens ? [tokens] : []));
      const count = calls.length || known ? calls.length : null;
      const tokens = (key: 'input_tokens' | 'output_tokens' | 'total_tokens') =>
        reported.length
          ? reported.reduce((sum, usage) => sum + usage[key], 0)
          : count === 0
            ? 0
            : null;
      const all = [...calls, ...executed];
      return {
        durationMs: duration(all),
        modelDurationMs: duration(calls),
        toolDurationMs: duration(executed),
        timingComplete: complete && all.length > 0 && all.every((sample) => !!sample.interval),
        toolCalls: executed.length || (complete && actions.length) ? executed.length : null,
        modelCalls: count,
        reportedRequests: count === null ? null : reported.length,
        inputTokens: tokens('input_tokens'),
        outputTokens: tokens('output_tokens'),
        totalTokens: tokens('total_tokens'),
        usageComplete:
          complete &&
          count !== null &&
          count === reported.length &&
          (known || phase === 'unattributed'),
      };
    };
    return {
      generation: summarize('generation'),
      acceptance: summarize('acceptance'),
      unattributed: summarize('unattributed'),
    };
  }
  return { recordModel, recordTool, resetPhase, snapshot };
}

export type AcceptanceMetrics = ReturnType<ReturnType<typeof createAcceptanceMetrics>['snapshot']>;

type TimelineRow = {
  seq?: number | null;
  kind?: string | null;
  createdAt?: unknown;
  toolCallId?: string | null;
  displayPayload?: Record<string, unknown> | null;
};
const childId = z.string().uuid();
const counter = z.number().int().safe().nonnegative();
// 独立投影历史统计字段，避免加载执行器配置，也不保留提示词、参数或工具正文。
const receipt = z.object({
  operationId: z.string().uuid(),
  agentId: childId.nullable().optional(),
  scope: z.enum(['generation', 'summary', 'ui', 'review', 'design', 'rule_scan']),
  status: z.enum(['started', 'completed', 'failed']),
  durationMs: counter.optional().catch(undefined),
  tokenUsage: z
    .object({
      input_tokens: counter,
      output_tokens: counter,
      total_tokens: counter,
    })
    .optional()
    .catch(undefined),
});

/** 单轮历史按 seq 重放。支持诊断查询省略 kind 的模型及子图行，截断窗口须传 complete:false。 */
export function buildAcceptanceMetrics(rows: readonly TimelineRow[], { complete = true } = {}) {
  const metrics = createAcceptanceMetrics({ complete });
  for (const row of [...rows].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))) {
    const data = row.displayPayload ?? {};
    const raw = row.createdAt;
    const time =
      raw instanceof Date ? raw.getTime() : typeof raw === 'string' ? Date.parse(raw) : NaN;
    const at = Number.isFinite(time) ? time : null;
    if (row.kind === 'model_status' || (!row.kind && data.operationId)) {
      const parsed = receipt.safeParse(data);
      if (parsed.success) metrics.recordModel(parsed.data, undefined, at);
      continue;
    }
    const child = data.stage === 'subagent' && (!row.kind || row.kind === 'stage');
    if (child) {
      const id = childId.safeParse(data.agentId);
      if (!id.success) continue;
      const message = data.message as { role?: unknown } | undefined;
      if (data.status === 'started' || (data.status === 'message' && message?.role === 'user'))
        metrics.resetPhase(id.data);
      if (typeof data.status !== 'string' || !data.status.startsWith('tool_')) continue;
    } else if (row.kind !== 'tool_call' && row.kind !== 'tool_result') continue;
    const name = child ? data.tool : data.name;
    const callId = row.toolCallId ?? data.callId;
    const status = child
      ? String(data.status).slice(5)
      : row.kind === 'tool_call'
        ? 'started'
        : data.status;
    metrics.recordTool(
      {
        agentId: child ? String(data.agentId) : null,
        name: typeof name === 'string' ? name : undefined,
        callId: typeof callId === 'string' ? callId : undefined,
        status:
          status === 'started'
            ? 'started'
            : status === 'completed' && !data.feedback
              ? 'completed'
              : 'failed',
        recovered: data.recovered === true,
      },
      at,
    );
  }
  return metrics.snapshot();
}
