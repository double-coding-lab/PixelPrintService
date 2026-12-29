import { getRetryable } from '@langchain/core/errors';
import { ModelRequestEncodingError } from './requestEncoding';
import { RunExecutionError } from '../errors';
import { diagnoseGatewayFailure } from '../gatewayDiagnostics';

export type ModelRetryPlan = { delayMs: number; attempt: number; rateLimited: boolean };

/** 空原因或 via_upstream 的 400 可短暂重试；已知拒绝原因和参数标识保持终止。 */
function unknownBadRequest(error: object): boolean {
  const diagnostic = diagnoseGatewayFailure(error);
  if (diagnostic.gatewayReason !== '网关未返回可安全识别的原因，请按请求编号查询网关日志')
    return false;
  const body = Object.getOwnPropertyDescriptor(error, 'error')?.value;
  for (const source of [error, body]) {
    if (!source || typeof source !== 'object') continue;
    for (const key of ['code', 'type', 'param']) {
      const value = Object.getOwnPropertyDescriptor(source, key)?.value;
      if (value !== undefined && value !== null && value !== '' && value !== 'via_upstream')
        return false;
    }
  }
  return true;
}

/** 读取响应等待头，兼容SDK的Headers和普通对象；不把上游正文加入事件。 */
function header(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') return;
  if ('get' in headers && typeof headers.get === 'function') {
    const value: unknown = headers.get(name);
    return typeof value === 'string' ? value : undefined;
  }
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  return typeof entry?.[1] === 'string' ? entry[1] : undefined;
}

/** 临时失败最多重试两次；429遵守Retry-After，长等待交回用户，权限与执行资格异常不重试。 */
export function modelRetryPlan(
  error: unknown,
  attempt: number,
  now = Date.now(),
): ModelRetryPlan | undefined {
  if (!Number.isSafeInteger(attempt) || attempt < 0 || attempt >= 2) return;
  let current = error;
  let retryable = false;
  let rateLimited = false;
  let requestedDelay = 0;
  let unknown400 = false;
  const seen = new Set<unknown>();
  for (let depth = 0; current && typeof current === 'object' && depth < 8; depth++) {
    if (seen.has(current)) return;
    seen.add(current);
    if (
      current instanceof RunExecutionError &&
      (current.code === 'MODEL_FIRST_CHUNK_TIMEOUT' || current.code === 'MODEL_REQUEST_TIMEOUT')
    )
      return { delayMs: 250 * (attempt + 1), attempt: attempt + 1, rateLimited: false };
    if (
      current instanceof ModelRequestEncodingError ||
      diagnoseGatewayFailure(current).gatewayCode === 'json_parse_error'
    )
      return;
    if (
      current instanceof RunExecutionError &&
      !(current.code === 'MODEL_REQUEST_FAILED' && current.context.stage === 'model')
    )
      return;
    const value = current as {
      name?: unknown;
      status?: unknown;
      statusCode?: unknown;
      code?: unknown;
      cause?: unknown;
      headers?: unknown;
    };
    if (current instanceof Error) {
      const kind = current.constructor.name;
      if (['APIUserAbortError', 'AbortError'].includes(kind) || current.name === 'AbortError')
        return;
      if (
        ['APIConnectionTimeoutError', 'APIConnectionError'].includes(kind) ||
        (current.name === 'TimeoutError' && getRetryable(current) === true)
      )
        retryable = true;
    }
    const status = value.status ?? value.statusCode;
    if (status === 400) {
      if (!unknownBadRequest(current)) return;
      unknown400 = retryable = true;
    }
    if (typeof status === 'number' && [401, 403, 404].includes(status)) return;
    if (value.status === 429) {
      rateLimited = true;
      const after = header(value.headers, 'retry-after');
      const millis = header(value.headers, 'retry-after-ms');
      let delay: number | undefined;
      if (after !== undefined) {
        const seconds = Number(after);
        delay =
          after.trim() && Number.isFinite(seconds)
            ? seconds >= 0
              ? seconds * 1000
              : undefined
            : Date.parse(after) - now;
      }
      if (
        millis !== undefined &&
        millis.trim() &&
        Number.isFinite(Number(millis)) &&
        Number(millis) >= 0
      )
        delay = Math.max(delay ?? 0, Number(millis));
      if (delay !== undefined && Number.isFinite(delay))
        requestedDelay = Math.max(requestedDelay, Math.max(0, delay));
      else requestedDelay = Math.max(requestedDelay, attempt === 0 ? 5000 : 15000);
    }
    if (typeof value.status === 'number' && [408, 500, 502, 503, 504].includes(value.status))
      retryable = true;
    if (
      typeof value.code === 'string' &&
      [
        'ECONNRESET',
        'ETIMEDOUT',
        'UND_ERR_CONNECT_TIMEOUT',
        'UND_ERR_HEADERS_TIMEOUT',
        'UND_ERR_SOCKET',
      ].includes(value.code)
    )
      retryable = true;
    current = value.cause;
  }
  if (current) return;
  if ((!rateLimited && !retryable) || requestedDelay > 60000) return;
  return {
    delayMs: rateLimited
      ? Math.ceil(requestedDelay)
      : unknown400
        ? [1000, 3000][attempt]
        : 250 * (attempt + 1),
    attempt: attempt + 1,
    rateLimited,
  };
}

/** 保留调用方使用的瞬时故障判定入口，实际等待由重试计划统一决定。 */
export function canRetryModelRequest(error: unknown): boolean {
  return modelRetryPlan(error, 0) !== undefined;
}

/** 只识别 SDK 固定异常类型及网络码，不按任意消息正文猜测超时。 */
export function modelNetworkFailure(
  error: unknown,
): 'NETWORK_TIMEOUT' | 'NETWORK_UNAVAILABLE' | undefined {
  let current = error;
  let result: 'NETWORK_TIMEOUT' | 'NETWORK_UNAVAILABLE' | undefined;
  const seen = new Set<unknown>();
  for (let depth = 0; current && typeof current === 'object' && depth < 8; depth++) {
    if (seen.has(current)) return;
    seen.add(current);
    if (
      current instanceof RunExecutionError &&
      !(current.code === 'MODEL_REQUEST_FAILED' && current.context.stage === 'model')
    )
      return;
    const value = current as { code?: unknown; status?: unknown; cause?: unknown };
    if (typeof value.status === 'number' && [400, 401, 403, 404, 429].includes(value.status))
      return;
    const kind = current instanceof Error ? current.constructor.name : '';
    if (kind === 'APIUserAbortError' || (current instanceof Error && current.name === 'AbortError'))
      return;
    if (
      kind === 'APIConnectionTimeoutError' ||
      (current instanceof Error &&
        current.name === 'TimeoutError' &&
        getRetryable(current) === true) ||
      ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT'].includes(
        String(value.code),
      )
    )
      result = 'NETWORK_TIMEOUT';
    else if (
      !result &&
      (kind === 'APIConnectionError' ||
        ['ECONNRESET', 'UND_ERR_SOCKET'].includes(String(value.code)))
    )
      result = 'NETWORK_UNAVAILABLE';
    current = value.cause;
  }
  return current ? undefined : result;
}
