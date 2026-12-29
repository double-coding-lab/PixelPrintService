import { z } from 'zod';
import { diagnosticModelSchema, modelSourceSchema } from './modelTimeout';

const count = z.number().int().nonnegative().safe();

/** 只保存可相加的样本数和总量，跨轮合并后再求比率。 */
export const modelCountersSchema = z
  .object({
    source: modelSourceSchema,
    model: diagnosticModelSchema,
    completedRequests: count,
    failedRequests: count,
    firstChunkTimeouts: count,
    requestTimeouts: count,
    firstChunkSamples: count,
    firstChunkTotalMs: count,
    cacheReportedRequests: count,
    cacheHitTokens: count,
    cacheMissTokens: count,
  })
  .refine(
    (row) =>
      row.firstChunkSamples <= row.completedRequests &&
      row.cacheReportedRequests <= row.completedRequests &&
      row.firstChunkTimeouts + row.requestTimeouts <= row.failedRequests &&
      Number.isSafeInteger(row.cacheHitTokens + row.cacheMissTokens) &&
      Number.isSafeInteger(row.completedRequests + row.failedRequests),
  );

export type ModelCounters = z.infer<typeof modelCountersSchema>;

/** 取消、未结束的请求不参与成功率。缓存命中率只按已报告的输入 Token 加权。 */
export function modelRates(row: ModelCounters) {
  const finished = row.completedRequests + row.failedRequests;
  const reportedInput = row.cacheHitTokens + row.cacheMissTokens;
  return {
    ...row,
    successRate: finished ? row.completedRequests / finished : null,
    averageFirstChunkMs: row.firstChunkSamples
      ? row.firstChunkTotalMs / row.firstChunkSamples
      : null,
    cacheHitRate:
      row.cacheReportedRequests && reportedInput ? row.cacheHitTokens / reportedInput : null,
  };
}
