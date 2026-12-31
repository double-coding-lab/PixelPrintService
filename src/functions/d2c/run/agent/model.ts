import { modelTimeoutsSchema } from '../../../../shared/modelTimeout';
import { RunExecutionError } from '../errors';
import { getRetryable } from '@langchain/core/errors';
import { prepareModelRequestInit } from './requestEncoding';
import {
  ChatOpenAICompletions,
  convertMessagesToCompletionsMessageParams,
} from '@langchain/openai';
import type OpenAI from 'openai';
import type { BaseMessage } from '@langchain/core/messages';
import { messageReasoningContent } from './reasoningContent';
import type { ChatModelStreamEvent } from '@langchain/core/language_models/event';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { estimateTokens } from './tokens';
import {
  observeModelIdentity,
  currentReviewRequest,
  validCacheHit,
  observeModelChunk,
  observeModelResponseHeaders,
  observeModelRequestEncoding,
  observeModelProviderFailure,
} from './modelActivity';

export type DeepModelConfig = {
  baseURL: string;
  name: string;
  apiKey: string;
  contextBudgetTokens: number;
  requestTimeoutMs?: number;
  firstChunkTimeoutMs?: number;
  source?: 'platform' | 'user';
  reasoningPolicy?: 'adaptive' | 'provider-default';
};

/** 仅明确支持的 DeepSeek Flash/V4 Pro 调整思考强度，其他型号沿用供应商默认。 */
function supportsAdaptiveReasoning(config: DeepModelConfig): boolean {
  return (
    /^deepseek-(?:flash|v4-pro)$/i.test(config.name) &&
    config.reasoningPolicy !== 'provider-default'
  );
}

/** DeepSeek V4.1 的 tokenizer 按两个换行连接纯文本块，空数组等价于空串。 */
function flattenDeepSeekTextParts(
  message: OpenAI.Chat.ChatCompletionMessageParam,
): OpenAI.Chat.ChatCompletionMessageParam {
  if (!Array.isArray(message.content)) return message;
  const text: string[] = [];
  for (const part of message.content) {
    if (part.type !== 'text' || typeof part.text !== 'string' || Object.keys(part).length !== 2)
      return message;
    text.push(part.text);
  }
  return { ...message, content: text.join('\n\n') };
}

/** 原生流仅以非空正文、思考和工具名称/参数标记首块，忽略角色与用量事件。 */
function observeNativeChunk(event: ChatModelStreamEvent): void {
  if (event.event === 'content-block-delta') {
    if (event.delta.type === 'text-delta') observeModelChunk({ content: event.delta.text });
    if (event.delta.type === 'reasoning-delta')
      observeModelChunk({ content: event.delta.reasoning });
    if (event.delta.type === 'block-delta')
      observeNativeChunk({
        event: 'content-block-start',
        index: event.index,
        content: event.delta.fields,
      });
  }
  if (event.event !== 'content-block-start') return;
  const block = event.content;
  if (block.type === 'text') observeModelChunk({ content: block.text });
  if (block.type === 'reasoning') observeModelChunk({ content: block.reasoning });
  if (block.type === 'tool_call_chunk')
    observeModelChunk({
      tool_call_chunks: [
        {
          name: typeof block.name === 'string' ? block.name : undefined,
          args: typeof block.args === 'string' ? block.args : undefined,
        },
      ],
    });
}

const requestMessages = Symbol('pixelprint.requestMessages');

type StreamChunk = OpenAI.Chat.Completions.ChatCompletionChunk;

/** 部分兼容接口单独报告缓存命中与未命中数，在 SDK 丢弃扩展字段前校验。 */
function cacheDetails(chunk: StreamChunk): StreamChunk {
  const usage = chunk.usage;
  if (
    !usage ||
    !('prompt_cache_hit_tokens' in usage) ||
    usage.prompt_tokens_details?.cached_tokens != null
  )
    return chunk;
  const hit = usage.prompt_cache_hit_tokens;
  const miss = 'prompt_cache_miss_tokens' in usage ? usage.prompt_cache_miss_tokens : undefined;
  if (!validCacheHit(usage.prompt_tokens, hit, miss)) return chunk;
  return {
    ...chunk,
    usage: {
      ...usage,
      prompt_tokens_details: { ...usage.prompt_tokens_details, cached_tokens: hit },
    },
  };
}

/** 在 SDK 交付分片前记录观测时间；主/子模型及摘要复用同一入口。 */
class ObservedChatCompletions extends ChatOpenAICompletions {
  firstChunkTimeoutMs = modelTimeoutsSchema.shape.firstChunkTimeoutMs.parse(undefined);
  source: 'platform' | 'user' = 'platform';

  /** 从发起请求计时，首个有效增量只解除首包限制。总时限包含连接和完整流。 */
  private async openStream(
    request: OpenAI.Chat.ChatCompletionCreateParamsStreaming,
    options: OpenAI.RequestOptions,
  ): Promise<AsyncIterable<StreamChunk>> {
    const started = performance.now();
    const controller = new AbortController();
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
    const attempt = observeModelIdentity(this.model, this.source);
    const firstMs = this.firstChunkTimeoutMs;
    const totalMs = this.timeout!;
    const timeoutError = (first: boolean, cause?: unknown) =>
      new RunExecutionError(
        first ? 'MODEL_FIRST_CHUNK_TIMEOUT' : 'MODEL_REQUEST_TIMEOUT',
        {
          stage: 'model',
          modelWait: {
            model: this.model,
            source: this.source,
            limitMs: first ? firstMs : totalMs,
            attempt: attempt ?? 1,
          },
        },
        cause,
      );
    const firstTimer =
      firstMs <= totalMs
        ? setTimeout(() => controller.abort(timeoutError(true)), firstMs)
        : undefined;
    let stream: AsyncIterable<StreamChunk>;
    try {
      stream = await super.completionWithRetry(request, { ...options, signal });
      signal.throwIfAborted();
    } catch (error) {
      clearTimeout(firstTimer);
      signal.throwIfAborted();
      // 连接阶段 SDK 自带总超时；无活动上下文的直接调用沿用 SDK 异常。
      if (attempt && error instanceof Error && error.name === 'TimeoutError' && getRetryable(error))
        throw timeoutError(false, error);
      throw error;
    }
    // SDK 收到响应头即撤销超时，读取正文只能使用剩余预算。
    const remaining = totalMs - (performance.now() - started);
    const totalTimer = setTimeout(
      () => controller.abort(timeoutError(false)),
      Math.max(0, remaining),
    );
    async function* read() {
      let receivedOutput = false;
      try {
        if (remaining <= 0) controller.abort(timeoutError(false));
        signal.throwIfAborted();
        for await (const chunk of stream) {
          signal.throwIfAborted();
          if (!receivedOutput)
            for (const { delta } of chunk.choices ?? []) {
              if (!delta) continue;
              const reasoning = 'reasoning_content' in delta ? delta.reasoning_content : undefined;
              if (
                observeModelChunk({
                  content: delta.content,
                  additional_kwargs: { reasoning_content: reasoning },
                  tool_call_chunks: delta.tool_calls?.map((tool) => ({
                    name: tool.function?.name,
                    args: tool.function?.arguments,
                  })),
                })
              ) {
                receivedOutput = true;
                clearTimeout(firstTimer);
                break;
              }
            }
          yield cacheDetails(chunk);
        }
        // SDK 可能将中断转换成正常结束，禁止把部分输出登记为完成。
        signal.throwIfAborted();
      } catch (error) {
        signal.throwIfAborted();
        throw error;
      } finally {
        clearTimeout(firstTimer);
        clearTimeout(totalTimer);
      }
    }
    return read();
  }

  /** 请求私有元数据随调用选项传递，避免并发主/子请求串用历史。 */
  override _generate(...args: Parameters<ChatOpenAICompletions['_generate']>) {
    args[1] = Object.assign({}, args[1], { [requestMessages]: args[0] });
    args[1].options = Object.assign({}, args[1].options, { [requestMessages]: args[0] });
    return super._generate(...args);
  }

  override completionWithRetry(
    request: OpenAI.Chat.ChatCompletionCreateParamsStreaming,
    options?: OpenAI.RequestOptions,
  ): Promise<AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>>;
  override completionWithRetry(
    request: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming,
    options?: OpenAI.RequestOptions,
  ): Promise<OpenAI.Chat.Completions.ChatCompletion>;
  /** SDK 转换遗漏供应商思考字段；仅回传模型真实返回的字符串，不构造思考正文。 */
  override completionWithRetry(
    request: OpenAI.Chat.ChatCompletionCreateParams,
    options?: OpenAI.RequestOptions & { [requestMessages]?: BaseMessage[] },
  ) {
    const { [requestMessages]: messages, ...sdkOptions } = options ?? {};
    if (messages?.some((message) => messageReasoningContent(message) !== undefined)) {
      request = {
        ...request,
        messages: messages.flatMap((message) => {
          const converted = convertMessagesToCompletionsMessageParams({
            messages: [message],
            model: this.model,
          });
          const reasoning = messageReasoningContent(message);
          if (reasoning !== undefined)
            for (const item of converted)
              if (item.role === 'assistant') Object.assign(item, { reasoning_content: reasoning });
          return converted;
        }),
      };
    }
    /** DeepSeek 工具协议要求每条助手消息都有字符串；旧历史和平台消息仅补空值。 */
    if (request.tools?.length && /^(?:deepseek\/)?deepseek(?:-|$)/i.test(this.model)) {
      request = {
        ...request,
        messages: request.messages.map((item) =>
          item.role === 'assistant' &&
          typeof (item as { reasoning_content?: unknown }).reasoning_content !== 'string'
            ? { ...item, reasoning_content: '' }
            : item,
        ),
      };
    }
    // 避免部分 V4.1 服务端在复制 Pydantic 内容迭代器时返回 400。
    if (/^(?:deepseek\/)?deepseek-(?:flash$|v4\.1(?:-|$))/i.test(this.model))
      request = { ...request, messages: request.messages.map(flattenDeepSeekTextParts) };
    const review = currentReviewRequest();
    if (review) {
      const limit = review.beforeSend(request);
      request =
        request.max_completion_tokens != null
          ? { ...request, max_completion_tokens: Math.min(limit, request.max_completion_tokens) }
          : { ...request, max_tokens: Math.min(limit, request.max_tokens ?? limit) };
    }
    const result = request.stream
      ? this.openStream(request, sdkOptions)
      : super.completionWithRetry(
          request as OpenAI.Chat.ChatCompletionCreateParamsNonStreaming,
          sdkOptions,
        );
    return result.catch((error: unknown) => {
      observeModelProviderFailure(error);
      throw error;
    });
  }

  /** 原生内容块事件路径与普通分片路径共用计时上下文，不读取 provider 原始载荷。 */
  override async *_streamChatModelEvents(
    ...args: Parameters<ChatOpenAICompletions['_streamChatModelEvents']>
  ) {
    args[1] = Object.assign({}, args[1], { [requestMessages]: args[0] });
    try {
      for await (const event of super._streamChatModelEvents(...args)) {
        observeNativeChunk(event);
        yield event;
      }
    } catch (error) {
      observeModelProviderFailure(error);
      throw error;
    }
  }

  /** 不缓存或改写流，保留 SDK 的用量、工具、回调及取消行为。 */
  override async *_streamResponseChunks(
    ...args: Parameters<ChatOpenAICompletions['_streamResponseChunks']>
  ) {
    args[1] = Object.assign({}, args[1], { [requestMessages]: args[0] });
    try {
      for await (const chunk of super._streamResponseChunks(...args)) {
        observeModelChunk(chunk.message);
        yield chunk;
      }
    } catch (error) {
      observeModelProviderFailure(error);
      throw error;
    }
  }
}

/** 内网网关沿用 Chat Completions 协议，单次输出上限由网关默认值决定。 */
export function createDeepModel(config: DeepModelConfig, effort?: 'low' | 'high') {
  const { requestTimeoutMs, firstChunkTimeoutMs } = modelTimeoutsSchema.parse({
    requestTimeoutMs: config.requestTimeoutMs,
    firstChunkTimeoutMs: config.firstChunkTimeoutMs,
  });
  const model = new ObservedChatCompletions({
    model: config.name,
    apiKey: config.apiKey,
    configuration: {
      baseURL: config.baseURL.replace(/\/chat\/completions\/?$/, ''),
      /** fetch 收到 HTTP 响应即可保存编号，流失败或取消时仍能使用。 */
      fetch: async (url, init) => {
        const prepared = prepareModelRequestInit(init);
        if (prepared.diagnostic) observeModelRequestEncoding(prepared.diagnostic);
        const response = await globalThis.fetch(url, prepared.init);
        observeModelResponseHeaders(response.headers, response.status);
        return response;
      },
    },
    streaming: true,
    streamUsage: true,
    maxRetries: 0,
    timeout: requestTimeoutMs,
    callbacks: [],
    ...(effort && supportsAdaptiveReasoning(config)
      ? { modelKwargs: { reasoning_effort: effort } }
      : {}),
  });
  /** 框架内部和平台预算使用同一离线估算，真实用量仍由网关报告。 */
  model.firstChunkTimeoutMs = firstChunkTimeoutMs;
  model.source = config.source ?? 'platform';
  model.getNumTokens = async (content) => estimateTokens(content);
  return model;
}

/** 同配置构造低/高思考模型，不发起请求；未知模型或供应商默认策略不创建变体。 */
export function createDeepReasoningModels(
  config: DeepModelConfig,
): { low: BaseChatModel; high: BaseChatModel } | undefined {
  if (!supportsAdaptiveReasoning(config)) return undefined;
  return { low: createDeepModel(config, 'low'), high: createDeepModel(config, 'high') };
}
