import type { ModelActivity } from './modelActivity';
import { modelCountersSchema, modelRates, type ModelCounters } from '../../../../shared/modelStats';
import { validCacheHit } from './modelActivity';

/** 合并已验证的同来源、同模型统计，丢弃未知字段和不完整的历史记录。 */
function mergeCounters(groups: Iterable<unknown>) {
  const byModel = new Map<string, ModelCounters>();
  for (const group of groups) {
    if (!Array.isArray(group)) continue;
    for (const raw of group) {
      const parsed = modelCountersSchema.safeParse(raw);
      if (!parsed.success) continue;
      const row = parsed.data;
      const key = row.source + ':' + row.model;
      const prior = byModel.get(key);
      if (!prior) byModel.set(key, row);
      else {
        for (const field of Object.keys(row) as Array<keyof ModelCounters>) {
          if (field !== 'source' && field !== 'model') prior[field] += row[field];
        }
      }
    }
  }
  return [...byModel.values()].filter((row) => modelCountersSchema.safeParse(row).success);
}

/** 只合并本轮新采集的请求，旧用量可能跨轮重复，不根据当前模型推断历史来源。 */
export function summarizeModelStats(runs: { usage?: Record<string, unknown> | null }[]) {
  const groups = runs.map(({ usage }) =>
    usage?.trackingVersion === 1 ? usage.modelStats : undefined,
  );
  return mergeCounters(groups).map(modelRates);
}

/** 合并一次请求生命周期；调用方须在租约事务内按 operationId/阶段去重。 */
export function updateModelUsage(prior: Record<string, unknown> | null, event: ModelActivity) {
  const count = (key: string, fallback = 0): number => {
    const value = prior?.[key];
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      ? value
      : fallback;
  };
  const started = event.status === 'started';
  const completed = event.status === 'completed';
  const failed = event.status === 'failed' && !event.interrupted;
  const interrupted = event.status === 'failed' && event.interrupted === true;
  const requests = count('requests') + Number(started);
  const legacyCompleted = prior?.trackingVersion === 1 ? 0 : count('requests');
  const completedRequests = count('completedRequests', legacyCompleted) + Number(completed);
  const failedRequests = count('failedRequests') + Number(failed);
  const interruptedRequests = count('interruptedRequests') + Number(interrupted);
  const reportedRequests = count('reportedRequests') + Number(!!event.tokenUsage && !started);
  const pendingRequests = Math.max(
    0,
    requests - completedRequests - failedRequests - interruptedRequests,
  );
  const tokens = !started ? event.tokenUsage : undefined;
  const firstChunk = completed ? event.firstChunkMs : undefined;
  const hit =
    completed && tokens && validCacheHit(tokens.input_tokens, tokens.cached_tokens)
      ? tokens.cached_tokens
      : undefined;
  const firstTimeout = failed && event.diagnosticFailure?.code === 'MODEL_FIRST_CHUNK_TIMEOUT';
  const totalTimeout = failed && event.diagnosticFailure?.code === 'MODEL_REQUEST_TIMEOUT';
  const stats = {
    firstChunkTimeouts: Number(firstTimeout),
    requestTimeouts: Number(totalTimeout),
    firstChunkSamples: Number(firstChunk !== undefined),
    firstChunkTotalMs: firstChunk ?? 0,
    cacheReportedRequests: Number(hit !== undefined),
    cacheHitTokens: hit ?? 0,
    cacheMissTokens: hit !== undefined && tokens ? tokens.input_tokens - hit : 0,
  };
  const sample =
    (completed || failed) && event.model && event.source
      ? [
          {
            source: event.source,
            model: event.model,
            completedRequests: Number(completed),
            failedRequests: Number(failed),
            ...stats,
          },
        ]
      : [];
  const modelStats = mergeCounters([prior?.modelStats, sample]);
  const cacheReportedRequests = count('cacheReportedRequests') + stats.cacheReportedRequests;
  const firstChunkSamples = count('firstChunkSamples') + stats.firstChunkSamples;
  return {
    trackingVersion: 1,
    ...(modelStats.length && { modelStats }),
    ...(firstChunkSamples && {
      firstChunkSamples,
      firstChunkTotalMs: count('firstChunkTotalMs') + stats.firstChunkTotalMs,
    }),
    firstChunkTimeouts: count('firstChunkTimeouts') + stats.firstChunkTimeouts,
    requestTimeouts: count('requestTimeouts') + stats.requestTimeouts,
    ...(cacheReportedRequests && {
      cacheReportedRequests,
      cacheHitTokens: count('cacheHitTokens') + stats.cacheHitTokens,
      cacheMissTokens: count('cacheMissTokens') + stats.cacheMissTokens,
    }),
    requests,
    completedRequests,
    failedRequests,
    interruptedRequests,
    pendingRequests,
    reportedRequests,
    unreportedRequests: Math.max(0, requests - pendingRequests - reportedRequests),
    summaryRequests: count('summaryRequests') + Number(started && event.scope === 'summary'),
    /** 有部分供应商计数时仅累计已报告部分；完整性必须同时查看 usageComplete。 */
    inputTokens: reportedRequests ? count('inputTokens') + (tokens?.input_tokens ?? 0) : null,
    outputTokens: reportedRequests ? count('outputTokens') + (tokens?.output_tokens ?? 0) : null,
    totalTokens: reportedRequests ? count('totalTokens') + (tokens?.total_tokens ?? 0) : null,
    usageComplete: requests > 0 && reportedRequests === requests,
  };
}
