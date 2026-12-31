import { diagnosticModelSchema, modelSourceSchema } from '../../../../shared/modelTimeout';
import type { ReviewRequest } from './ruleReviewBudget';
import { attachRequestEncoding, type RequestEncodingDiagnostic } from './requestEncoding';
import type { ModelRetryPlan } from './modelRetry';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  diagnoseGatewayFailure,
  attachGatewayFailure,
  type GatewayDiagnostics,
} from '../gatewayDiagnostics';
import { beginFailureOccurrence, diagnoseRunFailure, runFailureSchema } from '../errors';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { modelPreparationSchema } from './modelPreparation';

/** 仅接受供应商明确返回的完整计数，缺失或非法值不估算为零。 */
const tokenCountsSchema = z.object({
  input_tokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  output_tokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  total_tokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});

const tokenUsageSchema = tokenCountsSchema.extend({
  cached_tokens: z.number().int().nonnegative().safe().optional().catch(undefined),
});

/** 只接受真实且一致的输入缓存计数。 */
export function validCacheHit(input: number, hit: unknown, miss?: unknown): hit is number {
  return (
    Number.isSafeInteger(input) &&
    typeof hit === 'number' &&
    Number.isSafeInteger(hit) &&
    hit >= 0 &&
    hit <= input &&
    (miss == null || miss === input - hit)
  );
}

/** 流式聚合可能重复累计原始 usage，优先取与输入同源的 SDK 计数。 */
function modelTokens(result: unknown) {
  const message = result as {
    usage_metadata?: { input_token_details?: { cache_read?: unknown } };
    response_metadata?: {
      usage?: {
        prompt_tokens?: unknown;
        prompt_cache_hit_tokens?: unknown;
        prompt_cache_miss_tokens?: unknown;
        prompt_tokens_details?: { cached_tokens?: unknown };
      };
    };
  } | null;
  const parsed = tokenCountsSchema.safeParse(message?.usage_metadata);
  if (!parsed.success) return;
  const tokens = parsed.data;
  const sdkHit = message?.usage_metadata?.input_token_details?.cache_read;
  if (validCacheHit(tokens.input_tokens, sdkHit)) return { ...tokens, cached_tokens: sdkHit };
  const raw = message?.response_metadata?.usage;
  if (raw?.prompt_tokens != null && raw.prompt_tokens !== tokens.input_tokens) return tokens;
  const hit = raw?.prompt_cache_hit_tokens ?? raw?.prompt_tokens_details?.cached_tokens;
  return validCacheHit(tokens.input_tokens, hit, raw?.prompt_cache_miss_tokens)
    ? { ...tokens, cached_tokens: hit }
    : tokens;
}

/** 请求编号只允许短标识，拒绝 URL、控制字符和常见凭据前缀。 */
export const gatewayRequestIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/)
  .refine((value) => !/^(?:sk-|figd_|bearer|token|api[-_]?key)/i.test(value));

/** 客户端观测耗时，不包含可直接测量的网关内部排队指标。 */
const durationSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/** 只记录模型调用元数据，摘要、工具参数和供应商正文均不进入诊断事件。 */
export const modelActivitySchema = z.object({
  operationId: z.string().uuid(),
  model: diagnosticModelSchema.optional().catch(undefined),
  source: modelSourceSchema.optional().catch(undefined),
  agentId: z.string().uuid().nullable().optional(),
  retryIndex: z.number().int().min(0).max(2).optional(),
  scope: z.enum(['generation', 'summary', 'design', 'review', 'rule_scan', 'ui']),
  status: z.enum(['started', 'completed', 'failed']),
  diagnosticFailure: runFailureSchema.optional(),
  requestEncoding: z
    .object({
      bodyChanged: z.boolean().optional(),
      bytes: z.number().int().nonnegative(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      repairedCodeUnits: z.number().int().nonnegative(),
      repairedStrings: z.number().int().nonnegative(),
      repairedMessageIndexes: z.array(z.number().int().nonnegative()).max(32),
    })
    .optional(),
  requestedReasoningEffort: z.enum(['low', 'high']).optional(),
  reasoningEscalated: z.boolean().optional(),
  durationMs: durationSchema.optional(),
  preparation: modelPreparationSchema.optional(),
  startedSaveMs: durationSchema.optional(),
  gatewayRequestId: gatewayRequestIdSchema.optional(),
  firstChunkMs: durationSchema.optional(),
  afterFirstChunkMs: durationSchema.optional(),
  interrupted: z.boolean().optional(),
  retryAfterMs: z.number().int().min(0).max(60000).optional(),
  retryAttempt: z.number().int().min(1).max(2).optional(),
  rateLimited: z.boolean().optional(),
  tokenUsage: tokenUsageSchema.optional(),
  finishReason: z.string().max(40).optional(),
  outputTextBytes: z.number().int().nonnegative().optional(),
  toolCallCount: z.number().int().nonnegative().optional(),
});
export type ModelActivity = z.infer<typeof modelActivitySchema>;
/** 提交给网关的请求参数，不表示供应商已采纳或实际使用的思考强度。 */
export type ModelRequestMetadata = Pick<
  ModelActivity,
  'requestedReasoningEffort' | 'reasoningEscalated' | 'retryIndex' | 'preparation'
>;

/** 异步请求各自隔离，仅保留单调时钟与安全编号，不保存任何分片正文。 */
const requestTiming = new AsyncLocalStorage<{
  reviewRequest?: ReviewRequest;
  retryIndex?: number;
  model?: string;
  source?: ModelActivity['source'];
  firstChunkAt?: number;
  gatewayRequestId?: string;
  closed?: boolean;
  requestEncoding?: RequestEncodingDiagnostic;
  providerFailure?: GatewayDiagnostics;
  modelResponseStatus?: number;
}>();

/** 在实际 SDK 调用处绑定来源与模型，重试次数仅取当前请求的上下文。 */
export function observeModelIdentity(model: string, source: NonNullable<ModelActivity['source']>) {
  const timing = requestTiming.getStore();
  if (!timing || timing.closed) return;
  timing.model = diagnosticModelSchema.safeParse(model).data;
  timing.source = source;
  return (timing.retryIndex ?? 0) + 1;
}

/** 仅本次自动补审可设置输出限额，不修改并发共享的模型实例或观测事件。 */
export function currentReviewRequest() {
  return requestTiming.getStore()?.reviewRequest;
}

/** 记录本次实际发送字节的摘要；并发请求各自隔离，不持有正文。 */
export function observeModelRequestEncoding(diagnostic: RequestEncodingDiagnostic): void {
  const timing = requestTiming.getStore();
  if (timing && !timing.closed) timing.requestEncoding = diagnostic;
}

/** 在 SDK 原生流边界捕获白名单诊断，错误正文和原始异常不留在请求上下文。 */
export function observeModelProviderFailure(error: unknown): void {
  const timing = requestTiming.getStore();
  if (timing && !timing.closed)
    timing.providerFailure = { ...timing.providerFailure, ...diagnoseGatewayFailure(error) };
}

/** 仅投影已知响应编号头；响应头和响应体均不进入事件或上下文。 */
export function observeModelResponseHeaders(headers: Headers, status?: number): void {
  const timing = requestTiming.getStore();
  if (!timing || timing.closed) return;
  if (Number.isInteger(status) && status! >= 100 && status! <= 599)
    timing.modelResponseStatus = status;
  if (timing.gatewayRequestId) return;
  for (const name of ['x-request-id', 'request-id', 'x-ms-request-id']) {
    const id = gatewayRequestIdSchema.safeParse(headers.get(name));
    if (id.success) {
      timing.gatewayRequestId = id.data;
      return;
    }
  }
}

/**
 * SDK 产出分片时调用；空角色块、结束块和纯用量块不算实际模型输出。
 * 正文、思考或工具名称/参数的首个非空分片均计时，不读取最终聚合消息猜首包。
 */
export function observeModelChunk(message: {
  content?: unknown;
  additional_kwargs?: Record<string, unknown>;
  tool_call_chunks?: { name?: string; args?: string }[];
}): boolean {
  const timing = requestTiming.getStore();
  const nonempty = (value: unknown) => typeof value === 'string' && value.length > 0;
  const output =
    nonempty(message.content) ||
    nonempty(message.additional_kwargs?.reasoning_content) ||
    message.tool_call_chunks?.some((chunk) => nonempty(chunk.name) || nonempty(chunk.args)) ===
      true;
  if (output && timing && !timing.closed && timing.firstChunkAt === undefined)
    timing.firstChunkAt = performance.now();
  return output;
}

/**
 * 包裹一次实际模型请求，用单调时钟测量耗时；记录失败不能被当作模型成功。
 * metadata 仅投影请求思考参数，起止及失败事件共用同一快照，不记录实际推理内容。
 */
export async function observeModelRequest<T>(
  scope: ModelActivity['scope'],
  action: () => T | Promise<T>,
  publish?: (event: ModelActivity) => Promise<void>,
  signal?: AbortSignal,
  retry?: (error: unknown) => ModelRetryPlan | undefined,
  metadata?: ModelRequestMetadata & { reviewRequest?: ReviewRequest },
): Promise<T> {
  // 没有事件订阅者时，出站预算仍须生效。
  if (!publish)
    return metadata?.reviewRequest
      ? requestTiming.run({ reviewRequest: metadata.reviewRequest }, action)
      : action();
  const requestMetadata = modelActivitySchema
    .pick({
      requestedReasoningEffort: true,
      reasoningEscalated: true,
      retryIndex: true,
      preparation: true,
    })
    .parse(metadata ?? {});
  const operationId = randomUUID();
  const saveStarted = performance.now();
  await publish({ operationId, scope, status: 'started', ...requestMetadata });
  const startedSaveMs = Math.max(0, Math.round(performance.now() - saveStarted));
  const started = performance.now();
  const timing: NonNullable<ReturnType<typeof requestTiming.getStore>> = {
    retryIndex: requestMetadata.retryIndex,
    reviewRequest: metadata?.reviewRequest,
  };
  /** 在持久化和重试分类前固定终点，诊断存储耗时不计入模型耗时。 */
  const finishTiming = () => {
    timing.closed = true;
    const ended = performance.now();
    return {
      ...(timing.model && timing.source ? { model: timing.model, source: timing.source } : {}),
      durationMs: Math.round(ended - started),
      ...(timing.requestEncoding ? { requestEncoding: timing.requestEncoding } : {}),
      ...(timing.gatewayRequestId ? { gatewayRequestId: timing.gatewayRequestId } : {}),
      ...(timing.firstChunkAt !== undefined
        ? {
            firstChunkMs: Math.round(timing.firstChunkAt - started),
            afterFirstChunkMs:
              Math.round(ended - started) - Math.round(timing.firstChunkAt - started),
          }
        : {}),
    };
  };
  let result: T;
  try {
    result = await requestTiming.run(timing, action);
  } catch (error) {
    attachRequestEncoding(error, timing.requestEncoding);
    if (timing.providerFailure || timing.modelResponseStatus !== undefined)
      attachGatewayFailure(error, {
        ...diagnoseGatewayFailure(error),
        ...timing.providerFailure,
        ...(timing.modelResponseStatus === undefined
          ? {}
          : { modelResponseStatus: timing.modelResponseStatus }),
        ...(timing.gatewayRequestId ? { gatewayRequestId: timing.gatewayRequestId } : {}),
      });
    const measured = finishTiming();
    const failedRequestId = gatewayRequestIdSchema.safeParse(
      diagnoseGatewayFailure(error).gatewayRequestId,
    );
    /** 原始模型/取消错误优先，失效租约不绕过事务补写失败事件。 */
    const plan = signal?.aborted ? undefined : retry?.(error);
    let diagnosticFailure: ModelActivity['diagnosticFailure'];
    if (!signal?.aborted) {
      beginFailureOccurrence(error);
      diagnosticFailure = diagnoseRunFailure(error, 'MODEL_REQUEST_FAILED', {
        stage: 'model',
      }).failure;
    }
    await publish({
      operationId,
      scope,
      status: 'failed',
      ...(diagnosticFailure ? { diagnosticFailure } : {}),
      ...requestMetadata,
      startedSaveMs,
      ...(plan
        ? { retryAfterMs: plan.delayMs, retryAttempt: plan.attempt, rateLimited: plan.rateLimited }
        : {}),
      ...measured,
      ...(!measured.gatewayRequestId && failedRequestId.success
        ? { gatewayRequestId: failedRequestId.data }
        : {}),
      ...(signal?.aborted ? { interrupted: true } : {}),
    }).catch((publishError) => {
      /** 允许重试的请求必须先保存失败/等待状态，存储失败不能被重试吞掉。 */
      if (plan && !signal?.aborted) throw publishError;
    });
    throw error;
  }
  const measured = finishTiming();
  const usage = modelTokens(result);
  /** 只保存长度和结束分类，识别空响应或截断，不保存正文或内部推理。 */
  const message = result as {
    text?: unknown;
    tool_calls?: unknown[];
    response_metadata?: { finish_reason?: unknown };
  } | null;
  const finishReason = message?.response_metadata?.finish_reason;
  await publish({
    operationId,
    scope,
    status: 'completed',
    ...requestMetadata,
    startedSaveMs,
    ...measured,
    ...(usage ? { tokenUsage: usage } : {}),
    ...(['stop', 'length', 'tool_calls', 'content_filter'].includes(String(finishReason))
      ? { finishReason: String(finishReason) }
      : {}),
    ...(typeof message?.text === 'string'
      ? { outputTextBytes: Buffer.byteLength(message.text) }
      : {}),
    ...(Array.isArray(message?.tool_calls) ? { toolCallCount: message.tool_calls.length } : {}),
  });
  return result;
}
