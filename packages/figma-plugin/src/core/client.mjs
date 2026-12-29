import { origin, identifier, sessionLink, terminal } from './source.mjs';
/** Hash only for local retry matching. The server independently verifies the submitted payload. */
async function sha256(text) {
  const bytes = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)),
  );
  return [...bytes].map((n) => n.toString(16).padStart(2, '0')).join('');
}

function checkedName(value) {
  const name = typeof value === 'string' && value.trim();
  if (!name || name.length > 200 || /[\u0000-\u001f\u007f]/.test(name))
    throw Error('名称需为 1 至 200 个可显示字符');
  return name;
}

function checkScope(row, teamId, workspaceId) {
  if ((row?.teamId ?? null) !== teamId || (workspaceId && row?.workspaceId !== workspaceId))
    throw Error('工作区归属已变化，请重新选择');
}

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
    this.pending = [];
    this.logout();
  }
  logout() {
    this.userId = null;
    this.loginNonce = crypto.randomUUID();
    this.token = null;
    this.expiresAt = 0;
  }
  get loggedIn() {
    return Boolean(this.token && this.expiresAt > Date.now());
  }
  async request(path, { body, signal, authorized = true, paginated = false } = {}) {
    const url = new URL(path, this.origin);
    if (!path.startsWith('/api/') || path.includes('\\') || url.origin !== this.origin)
      throw Error('平台请求路径无效');
    if (authorized && !this.loggedIn) throw Error('请先登录 PixelPrint');
    const token = this.token;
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
    signal?.throwIfAborted();
    if (authorized && token !== this.token) throw Error('登录状态已变化，请重新选择');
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
        REQUEST_CONFLICT: '请求内容或目标已变化，请先在平台确认原会话',
        WORKSPACE_SCOPE_CHANGED: '工作区归属已变化，请重新选择',
        WORKSPACE_NOT_FOUND: '工作区不存在或无访问权限',
        TEAM_NOT_FOUND: '团队不存在或无访问权限',
        MODEL_OPTION_UNAVAILABLE: '所选模型不可用，请刷新后重新选择',
        WORKSPACE_NOT_READY: '工作区仍在准备，请稍后重试',
      };
      throw Error(
        messages[envelope.data?.reason] || `平台请求失败（${response.status}），请打开平台查看诊断`,
      );
    }
    signal?.throwIfAborted();
    if (authorized && token !== this.token) throw Error('登录状态已变化，请重新选择');
    return paginated ? { rows: envelope.rows, total: envelope.total } : envelope.data;
  }
  async startLogin(signal) {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const verifier = btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    const challenge = await sha256(verifier);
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
    this.logout();
    this.token = data.token;
    this.expiresAt = data.expiresAt;
    return true;
  }
  /** The list APIs return rows/total on the envelope, never in data. */
  async destinations(kind, page, teamId, signal) {
    if (
      !['teams', 'workspaces'].includes(kind) ||
      !Number.isSafeInteger(page) ||
      page < 1 ||
      page > 1000000
    )
      throw Error('分页参数无效');
    const size = 20;
    const query = new URLSearchParams({ page, pageSize: size });
    if (kind === 'workspaces') {
      if (teamId === null) query.set('scope', 'personal');
      else query.set('teamId', identifier(teamId));
    }
    const { rows, total } = await this.request('/api/d2c/' + kind + '?' + query, {
      paginated: true,
      signal,
    });
    if (!Number.isSafeInteger(total) || total < 0 || !Array.isArray(rows) || rows.length > size)
      throw Error('平台列表格式无效');
    return {
      items: rows.map((row) => {
        if (kind === 'teams') return { id: identifier(row.teamId), name: checkedName(row.name) };
        checkScope(row, teamId);
        return {
          id: identifier(row.workspaceId),
          name: checkedName(row.name),
          disabled: row.status !== 'ready' || !row.activeResourceRevisionId,
        };
      }),
      hasMore: page * size < total && rows.length > 0,
    };
  }
  async createTeam(name, signal) {
    const row = await this.request('/api/d2c/teams', { body: { name: checkedName(name) }, signal });
    return { id: identifier(row?.teamId), name: checkedName(row?.name) };
  }
  async createWorkspace(name, teamId, signal) {
    if (teamId !== null) identifier(teamId);
    const row = await this.request('/api/d2c/workspaces', {
      body: { name: checkedName(name), teamId },
      signal,
    });
    checkScope(row, teamId);
    if (row.status !== 'ready' || !row.activeResourceRevisionId)
      throw Error('工作区尚未就绪，请稍后刷新列表');
    return { id: identifier(row.workspaceId), name: checkedName(row.name) };
  }
  async credentialStatus(signal, teamId = null) {
    const [model, figma] = await Promise.all([
      this.request('/api/d2c/credentials/model/options', { signal }),
      this.request('/api/d2c/credentials/figma/status', { signal }),
    ]);
    if (this.userId && this.userId !== model?.userId) {
      this.logout();
      throw Error('账号已变化，请重新登录并选择工作区');
    }
    this.userId = model?.userId ? identifier(model.userId) : null;
    const options = Array.isArray(model?.options)
      ? model.options
          .filter(
            (item) =>
              typeof item?.id === 'string' &&
              item.id &&
              typeof item.modelName === 'string' &&
              (item.source === 'personal' || (teamId === null && item.source === 'platform')),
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
  async generate(
    {
      source,
      target,
      modelId,
      requirement = '',
      teamId = null,
      workspaceId: selected,
      savePending,
      fresh = false,
    },
    signal,
  ) {
    if (
      !['h5', 'rn'].includes(target) ||
      typeof requirement !== 'string' ||
      requirement.length > 10000
    )
      throw Error('生成参数无效');
    if (teamId !== null) {
      identifier(teamId);
      if (!selected) throw Error('请先选择团队工作区');
    }
    if (selected !== undefined) identifier(selected);
    const status = await this.credentialStatus(signal, teamId);
    if (!status.model || !status.figma)
      throw Error('请检查本人模型权限和 Figma Token，再刷新凭据状态');
    const choice = modelId ?? status.options[0].id;
    if (!status.options.some((item) => item.id === choice))
      throw Error('所选模型不可用，请刷新凭据状态后重新选择');
    let workspaceId = selected;
    if (!workspaceId) {
      const workspace = await this.request('/api/d2c/workspaces/cli', { body: { target }, signal });
      workspaceId = identifier(workspace?.workspaceId);
      if (workspace.cliTarget !== target) throw Error('平台工作区目标协议不匹配，请升级服务端');
      checkScope(workspace, null);
    }
    const started = Date.now();
    for (;;) {
      const ready = await this.request(`/api/d2c/workspaces/${workspaceId}`, { signal });
      checkScope(
        ready,
        teamId,
        selected ?? (ready?.workspaceId === undefined ? undefined : workspaceId),
      );
      if (ready.status === 'ready') {
        if (
          !ready.activeResourceRevisionId &&
          (selected || ready.activeResourceRevisionId === null)
        )
          throw Error('工作区尚未就绪，请刷新列表后重新选择');
        break;
      }
      if (selected) throw Error('工作区尚未就绪，请刷新列表后重新选择');
      if (ready.status === 'failed') throw Error('工作区初始化失败，请打开平台检查');
      if (Date.now() - started > 120000) throw Error('工作区仍在初始化，请稍后重试');
      await delay(1000, signal);
    }
    const body = {
      teamId,
      target,
      modelId: choice,
      figmaUrl: source.url,
      name: source.name,
      ...(requirement.trim() ? { initialMessage: requirement.trim() } : {}),
    };
    // Keep the same key if the default workspace moves or the Figma credential rotates.
    // The server will reject a changed binding instead of silently starting a second generation.
    const fingerprint = await sha256(
      JSON.stringify([this.origin, this.userId ?? this.loginNonce, selected, body]),
    );
    signal?.throwIfAborted();
    const prior = this.pending.find((item) => item.fingerprint === fingerprint);
    const clientRequestId = (!fresh && prior?.clientRequestId) || crypto.randomUUID();
    this.pending = [
      ...this.pending.filter((item) => item !== prior),
      { fingerprint, clientRequestId },
    ].slice(-8);
    await savePending?.();
    signal?.throwIfAborted();
    const session = await this.request(`/api/d2c/workspaces/${workspaceId}/sessions`, {
      body: { ...body, credentialId: identifier(status.credentialId), clientRequestId },
      signal,
    });
    if (session?.workspaceId !== undefined && session.workspaceId !== workspaceId)
      throw Error('会话工作区不匹配，请先在平台确认');
    const result = { workspaceId, sessionId: identifier(session?.sessionId) };
    this.pending = this.pending.filter((item) => item.clientRequestId !== clientRequestId);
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
