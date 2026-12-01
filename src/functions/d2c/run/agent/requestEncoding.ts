import { createHash } from 'node:crypto';

/** 请求摘要只保留数字、固定枚举和散列，正文及动态键名始终留在请求内。 */
export type RequestEncodingDiagnostic = {
  bodyChanged: boolean;
  bytes: number;
  sha256: string;
  repairedCodeUnits: number;
  repairedStrings: number;
  repairedMessageIndexes: number[];
};
const failures = new WeakMap<object, RequestEncodingDiagnostic>();

/** 本地编码错误使用固定说明，避免解析器异常回显请求正文。 */
export class ModelRequestEncodingError extends Error {
  constructor() {
    super('MODEL_REQUEST_ENCODING_INVALID');
    this.name = 'ModelRequestEncodingError';
  }
}

/** 错误对象仅作内存关联；不向供应商异常、原始历史或数据库正文附加字段。 */
export function attachRequestEncoding(error: unknown, diagnostic?: RequestEncodingDiagnostic) {
  if (error && typeof error === 'object' && diagnostic) failures.set(error, diagnostic);
}

/** 只返回本模块创建的可信摘要，不读取异常上的任意同名属性。 */
export function requestEncodingFailure(error: unknown) {
  return error && typeof error === 'object' ? failures.get(error) : undefined;
}

/**
 * 在 SDK 序列化后检查字符串值；保留合法中文、emoji、字面反斜杠和嵌套代码转义。
 * 孤立代理字符替换为 U+FFFD；异常对象键拒绝发送，避免修复后重名覆盖。
 */
export function prepareModelRequestBody(body: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new ModelRequestEncodingError();
  }
  let repairedCodeUnits = 0;
  let repairedStrings = 0;
  const messageIndexes = new Set<number>();
  /** 只遍历 JSON 数据；传入对象来自 JSON.parse，不能调用供应商 getter。 */
  function visit(value: unknown, messageIndex?: number): unknown {
    if (typeof value === 'string') {
      const fixed = value.replace(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu,
        () => {
          repairedCodeUnits++;
          return '\uFFFD';
        },
      );
      if (fixed !== value) {
        repairedStrings++;
        if (messageIndex !== undefined) messageIndexes.add(messageIndex);
      }
      return fixed;
    }
    if (!value || typeof value !== 'object') return value;
    for (const key of Object.keys(value)) {
      if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(key))
        throw new ModelRequestEncodingError();
      (value as Record<string, unknown>)[key] = visit(
        (value as Record<string, unknown>)[key],
        value === (parsed as { messages?: unknown })?.messages && /^\d+$/.test(key)
          ? Number(key)
          : messageIndex,
      );
    }
    return value;
  }
  visit(parsed);
  const output = repairedCodeUnits ? JSON.stringify(parsed) : body;
  return {
    body: output,
    diagnostic: {
      bodyChanged: output !== body,
      bytes: Buffer.byteLength(output),
      sha256: createHash('sha256').update(output).digest('hex'),
      repairedCodeUnits,
      repairedStrings,
      repairedMessageIndexes: [...messageIndexes].slice(0, 32),
    } satisfies RequestEncodingDiagnostic,
  };
}

/** 未修复正文时原样透传 SDK 的 init 和 headers，只有实际替换字符才更新字节长度。 */
export function prepareModelRequestInit(init?: RequestInit) {
  if (typeof init?.body !== 'string') return { init, diagnostic: undefined };
  const prepared = prepareModelRequestBody(init.body);
  if (!prepared.diagnostic.bodyChanged) return { init, diagnostic: prepared.diagnostic };
  let headers = init.headers;
  const inspected = new Headers(headers);
  if (inspected.has('content-length')) {
    inspected.set('content-length', String(prepared.diagnostic.bytes));
    headers = inspected;
  }
  return { init: { ...init, headers, body: prepared.body }, diagnostic: prepared.diagnostic };
}
