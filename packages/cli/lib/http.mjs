import { setTimeout as sleep } from 'node:timers/promises';

/** 终端输出清除控制符，避免远程文本注入终端转义序列。 */
export const safeText = (value) =>
  String(value ?? '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

/** 限制响应体积，失败时取消正文读取，不输出原始网关页面或请求凭据。 */
export async function limitedBody(response, maxBytes, signal) {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('平台响应超过客户端读取上限');
  }
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const parts = [];
  let size = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error('平台响应超过客户端读取上限');
      parts.push(Buffer.from(value));
    }
    return Buffer.concat(parts);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** 所有业务请求固定同源、禁重定向，写请求只发一次并沿用请求ID。 */
export class ApiClient {
  constructor(server, token, { fetch: request = globalThis.fetch, signal } = {}) {
    this.server = server;
    this.token = token;
    this.fetch = request;
    this.signal = signal;
    this.secrets = new Set(token ? [token] : []);
  }
  async response(route, options = {}) {
    if (
      !route.startsWith('/api/') ||
      route.includes('\\') ||
      new URL(route, this.server).origin !== this.server
    )
      throw new Error('接口路径无效');
    const signal = AbortSignal.any([
      AbortSignal.timeout(options.timeoutMs || 30000),
      ...(this.signal ? [this.signal] : []),
    ]);
    try {
      const response = await this.fetch(new URL(route, this.server), {
        method: options.body === undefined ? 'GET' : 'POST',
        redirect: 'error',
        signal,
        headers: {
          Accept: options.accept || 'application/json',
          ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
          ...(options.body === undefined
            ? {}
            : { 'Content-Type': 'application/json', 'X-Requested-With': 'PixelPrint' }),
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      });
      if (response.status === 401) {
        await response.body?.cancel();
        throw new Error('登录已失效，请运行 pixelprint login');
      }
      return { response, signal };
    } catch (error) {
      if (this.signal?.aborted) throw error;
      if (error.message === '登录已失效，请运行 pixelprint login') throw error;
      const failure = new Error('无法连接平台或请求超时；写请求不会自动重发，请先查看会话状态', {
        cause: error,
      });
      failure.retryable = true;
      throw failure;
    }
  }
  async json(route, body) {
    const { response, signal } = await this.response(route, { body });
    let bytes;
    try {
      bytes = await limitedBody(response, 16 * 1024 * 1024, signal);
    } catch (error) {
      const failure = new Error(`平台响应读取失败（HTTP ${response.status}）`, { cause: error });
      failure.retryable = !String(error.message).includes('超过客户端读取上限');
      throw failure;
    }
    let value;
    try {
      value = JSON.parse(bytes.toString('utf8'));
    } catch (error) {
      const failure = new Error(`平台返回无效响应（HTTP ${response.status}）`, { cause: error });
      failure.retryable = response.status >= 500 || response.status === 429;
      throw failure;
    }
    if (!response.ok || value.success !== true) {
      let message = typeof value.resultMessage === 'string' ? value.resultMessage : '平台请求失败';
      for (const secret of this.secrets)
        if (secret) message = message.replaceAll(secret, '[已隐藏]');
      const failure = new Error(`${safeText(message).slice(0, 512)}（HTTP ${response.status}）`);
      failure.retryable = response.status >= 500 || response.status === 429;
      throw failure;
    }
    return value;
  }
  async data(route, body) {
    return (await this.json(route, body)).data;
  }
}

/** 等待受总截止时间和用户中断约束，不阻塞后台任务。 */
export async function pause(ms, signal) {
  await sleep(ms, undefined, { signal });
}
