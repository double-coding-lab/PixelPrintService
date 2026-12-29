import { origin, identifier, sessionLink, terminal } from './source.mjs';
export function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}
export class PlatformClient {
  constructor({ platformOrigin, fetch: request = globalThis.fetch }) {
    this.origin = origin(platformOrigin);
    this.fetch = (url, init) => request.call(globalThis, url, init);
    this.logout();
  }
  logout() {
    this.token = null;
    this.expiresAt = 0;
  }
  get loggedIn() {
    return Boolean(this.token && this.expiresAt > Date.now());
  }
  async request(path, { body, signal, authorized = true } = {}) {
    const url = new URL(path, this.origin);
    if (!path.startsWith('/api/') || path.includes('\\') || url.origin !== this.origin)
      throw Error('平台请求路径无效');
    if (authorized && !this.loggedIn) throw Error('请先登录 PixelPrint');
    let response;
    try {
      response = await this.fetch(url.href, {
        method: body === undefined ? 'GET' : 'POST',
        credentials: 'omit',
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          ...(body === undefined
            ? {}
            : { 'Content-Type': 'application/json', 'X-Requested-With': 'PixelPrint' }),
          ...(authorized ? { Authorization: `Bearer ${this.token}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.any([AbortSignal.timeout(30000), ...(signal ? [signal] : [])]),
      });
    } catch (e) {
      if (signal?.aborted) throw signal.reason;
      throw Error('连接平台失败或超时。写入请求不会自动重发，请先在平台检查是否已创建会话。');
    }
    if (response.status === 401) {
      this.logout();
      await response.body?.cancel();
      throw Error('登录已过期，请重新授权');
    }
    const reader = response.body?.getReader();
    if (!reader) throw Error('平台响应为空');
    let bytes = 0,
      text = '';
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
        if (bytes > 2 * 1024 * 1024) throw Error('平台响应超过读取上限');
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    let envelope;
    try {
      envelope = JSON.parse(text);
    } catch {
      throw Error(`平台响应格式无效（${response.status}）`);
    }
    if (!response.ok || envelope.success !== true) {
      const messages = {
        CROSS_SITE_REQUEST: '平台尚未启用 Figma 插件访问，请升级服务端',
        MODEL_CREDENTIAL_UNAVAILABLE: '请在平台保存自己的模型连接与 API Key',
        CREDENTIAL_UNAVAILABLE: '请在平台保存自己的 Figma Token',
        WORKSPACE_NOT_READY: '工作区仍在准备，请稍后重试',
      };
      throw Error(
        messages[envelope.data?.reason] || `平台请求失败（${response.status}），请打开平台查看诊断`,
      );
    }
    return envelope.data;
  }
  async startLogin(signal) {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const verifier = btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    const challenge = [
      ...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))),
    ]
      .map((n) => n.toString(16).padStart(2, '0'))
      .join('');
    const data = await this.request('/api/cli/auth/start', {
      body: { codeChallenge: challenge },
      signal,
      authorized: false,
    });
    const url = new URL(data?.authUrl);
    if (
      url.origin !== this.origin ||
      url.pathname !== '/auth/cli' ||
      url.username ||
      url.password ||
      url.hash ||
      !/^[A-Za-z0-9_-]{43}$/.test(data?.pollKey)
    )
      throw Error('平台授权响应无效');
    return { url: url.href, pollKey: data.pollKey, verifier };
  }
  async pollLogin({ pollKey, verifier }, signal) {
    const data = await this.request('/api/cli/auth/poll', {
      body: { pollKey, codeVerifier: verifier },
      authorized: false,
      signal,
    });
    if (data?.status === 'pending') return false;
    if (
      data?.status !== 'ok' ||
      typeof data.token !== 'string' ||
      !data.token ||
      /\s/.test(data.token) ||
      !Number.isSafeInteger(data.expiresAt) ||
      data.expiresAt <= Date.now()
    )
      throw Error('授权已失效，请重新登录');
    signal?.throwIfAborted();
    this.token = data.token;
    this.expiresAt = data.expiresAt;
    return true;
  }
  async credentialStatus(signal) {
    const [model, figma] = await Promise.all([
      this.request('/api/d2c/credentials/model/options', { signal }),
      this.request('/api/d2c/credentials/figma/status', { signal }),
    ]);
    const options = Array.isArray(model?.options)
      ? model.options
          .filter(
            (item) =>
              typeof item?.id === 'string' &&
              item.id &&
              typeof item.modelName === 'string' &&
              ['personal', 'platform'].includes(item.source),
          )
          .map(({ id, source, modelName }) => ({ id, source, modelName }))
      : [];
    return {
      options,
      model: options.length > 0,
      figma: figma?.configured === true && typeof figma.credentialId === 'string',
      credentialId: figma?.credentialId,
    };
  }
  async generate({ source, target, modelId, requirement = '' }, signal) {
    if (
      !['h5', 'rn'].includes(target) ||
      typeof requirement !== 'string' ||
      requirement.length > 10000
    )
      throw Error('生成参数无效');
    const status = await this.credentialStatus(signal);
    if (!status.model || !status.figma)
      throw Error('请检查本人模型权限和 Figma Token，再刷新凭据状态');
    const choice = modelId ?? status.options[0].id;
    if (!status.options.some((item) => item.id === choice))
      throw Error('所选模型不可用，请刷新凭据状态后重新选择');
    const workspace = await this.request('/api/d2c/workspaces/cli', { body: { target }, signal });
    const workspaceId = identifier(workspace?.workspaceId);
    if (workspace.cliTarget !== target) throw Error('平台工作区目标协议不匹配，请升级服务端');
    const started = Date.now();
    for (;;) {
      const ready = await this.request(`/api/d2c/workspaces/${workspaceId}`, { signal });
      if (ready.status === 'ready') break;
      if (ready.status === 'failed') throw Error('工作区初始化失败，请打开平台检查');
      if (Date.now() - started > 120000) throw Error('工作区仍在初始化，请稍后重试');
      await delay(1000, signal);
    }
    // Session creation atomically enqueues the first message. Never repeat this write automatically.
    const session = await this.request(`/api/d2c/workspaces/${workspaceId}/sessions`, {
      body: {
        target,
        modelId: choice,
        figmaUrl: source.url,
        name: source.name,
        credentialId: identifier(status.credentialId),
        ...(requirement.trim() ? { initialMessage: requirement.trim() } : {}),
      },
      signal,
    });
    const result = { workspaceId, sessionId: identifier(session?.sessionId) };
    return { ...result, url: sessionLink(this.origin, result) };
  }
  async progress(sessionId, afterSeq, signal) {
    identifier(sessionId);
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw Error('进度游标无效');
    // Read state before the timeline so terminal-state events are drained before returning.
    const session = await this.request(`/api/d2c/sessions/${sessionId}`, { signal });
    const page = await this.request(
      `/api/d2c/sessions/${sessionId}/timeline?afterSeq=${afterSeq}&limit=100`,
      { signal },
    );
    if (!Array.isArray(page?.entries) || page.entries.length > 100) throw Error('平台进度格式无效');
    const entries = page.entries
      .filter(
        (e) =>
          Number.isSafeInteger(e.seq) &&
          e.seq > afterSeq &&
          (!e.sessionId || e.sessionId === sessionId),
      )
      .sort((a, b) => a.seq - b.seq);
    const nextSeq = entries.length ? entries.at(-1).seq : afterSeq;
    if (page.hasMore && nextSeq === afterSeq) throw Error('平台进度游标未前进');
    return {
      entries,
      nextSeq,
      hasMore: Boolean(page.hasMore),
      status: session.activeRunStatus || 'idle',
    };
  }
}
export async function followProgress(client, sessionId, { signal, onUpdate, wait = delay } = {}) {
  let cursor = 0,
    errors = 0;
  while (!signal?.aborted) {
    let page;
    try {
      page = await client.progress(sessionId, cursor, signal);
      errors = 0;
    } catch (error) {
      if (signal?.aborted || !client.loggedIn || ++errors > 3) throw error;
      await wait(1000 * errors, signal);
      continue;
    }
    cursor = page.nextSeq;
    onUpdate?.(page);
    if (!page.hasMore && terminal.has(page.status)) return page;
    if (!page.hasMore) await wait(2000, signal);
  }
}
