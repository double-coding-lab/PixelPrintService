/** 只在当前隔离文档内保存节点引用，跨窗口只传递有限的数值和枚举。 */
function installPreviewDiagnostics() {
  if (window.parent === window || !/^https?:$/.test(location.protocol)) return;
  const origin = location.origin;
  let blocked = 0;
  let errors = 0;
  let channel = '';
  let expires = 0;
  let highlighted: HTMLElement | undefined;
  const selector = 'button,div[role="button"],span[role="button"],div[role="tab"],span[role="tab"]';
  type Target = {
    node: HTMLElement;
    x: number;
    y: number;
    identity: string;
    handler: HTMLElement['onclick'];
  };
  let targets: Target[] = [];
  let outline: HTMLDivElement | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;

  document.addEventListener('securitypolicyviolation', (event) => {
    if (
      event.isTrusted &&
      ['connect-src', 'script-src', 'img-src', 'font-src', 'style-src'].includes(
        event.effectiveDirective,
      )
    )
      blocked = Math.min(999, blocked + 1);
  });
  window.addEventListener(
    'error',
    (event) => {
      if (
        event.isTrusted &&
        event.target instanceof Element &&
        event.target.matches('img,script,link')
      )
        errors = Math.min(999, errors + 1);
    },
    true,
  );

  /** 地址仅在本地用于同源判断。 */
  function scope(name: string) {
    try {
      if (new URL(name, location.href).origin === origin) return 'same-origin';
    } catch {}
    return 'external';
  }

  // 仅观察页面已经发起的调用，不改地址、请求选项或安全策略。编号只在本文档有效。
  type RequestSample = {
    seq: number;
    operation: number;
    direct: boolean;
    method: string;
    scope: string;
    kind: string;
    status: number;
    ms: number;
    code: number | null;
  };
  const requests: RequestSample[] = [];
  let sequence = 0;
  let dispatching = false;
  // 只在本页按请求方法和去除参数的路径分组，对外仅给出首次请求序号。
  const operations = new Map<string, number>();
  function operation(url: string, method: string) {
    try {
      const { origin, pathname } = new URL(url, location.href);
      if (origin === 'null' || pathname.length > 1024) return sequence;
      const key = method + ' ' + origin + pathname;
      const prior = operations.get(key);
      if (prior) return prior;
      if (operations.size === 64) operations.delete(operations.keys().next().value!);
      operations.set(key, sequence);
    } catch {}
    return sequence;
  }
  function knownCode(payload: unknown) {
    if (payload && typeof payload === 'object') {
      for (const key of ['code', 'errorCode', 'statusCode']) {
        const raw = (payload as Record<string, unknown>)[key];
        if ((typeof raw === 'number' || typeof raw === 'string') && /^-?\d{1,6}$/.test(String(raw)))
          return Number(raw);
      }
    }
    return null;
  }
  function start(kind: 'fetch' | 'xhr', url: string, method: string) {
    const upper = method.toUpperCase();
    const entry: RequestSample = {
      seq: ++sequence,
      operation: operation(url, upper),
      direct: dispatching,
      kind,
      scope: scope(url),
      method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(upper)
        ? upper
        : 'OTHER',
      ms: 0,
      status: 0,
      code: null,
    };
    const began = performance.now();
    return (status: number) => {
      entry.status = status;
      entry.ms = Math.min(60000, Math.round(performance.now() - began));
      requests.push(entry);
      if (requests.length > 16) requests.shift();
      return entry;
    };
  }
  // 应用自己解析 JSON 时旁读数值码，绝不复制、预读或消费流。
  const fetched = new WeakMap<Response, RequestSample>();
  const originalFetch = window.fetch;
  const originalJson = Response.prototype.json;
  window.fetch = function (input, init) {
    const promise = originalFetch.apply(this, arguments as unknown as Parameters<typeof fetch>);
    try {
      const req = input instanceof Request ? input : null;
      const finish = start(
        'fetch',
        req?.url ?? String(input),
        init?.method ?? req?.method ?? 'GET',
      );
      void promise.then(
        (response) => {
          fetched.set(response, finish(response.status));
        },
        () => {
          finish(0);
        },
      );
    } catch {}
    return promise;
  };
  Response.prototype.json = function () {
    const promise = originalJson.call(this);
    const entry = fetched.get(this);
    if (entry)
      void promise
        .then(
          (payload) => {
            entry.code = knownCode(payload);
          },
          () => {},
        )
        .catch(() => {});
    return promise;
  };
  const xhr = XMLHttpRequest.prototype;
  const open = xhr.open,
    sendRequest = xhr.send;
  const pending = new WeakMap<XMLHttpRequest, { method: string; url: string }>();
  xhr.open = function (this: XMLHttpRequest, method: string, url: string | URL) {
    Reflect.apply(open, this, arguments);
    pending.set(this, { method, url: String(url) });
  } as typeof open;
  xhr.send = function () {
    const info = pending.get(this);
    if (!info) return Reflect.apply(sendRequest, this, arguments);
    const finish = start('xhr', info.url, info.method);
    const onEnd = () => {
      const entry = finish(this.status);
      try {
        if (this.responseType === 'json') entry.code = knownCode(this.response);
        else if (
          (!this.responseType || this.responseType === 'text') &&
          /application\/json/i.test(this.getResponseHeader('content-type') ?? '') &&
          this.responseText.length <= 16384
        ) {
          entry.code = knownCode(JSON.parse(this.responseText));
        }
      } catch {}
    };
    this.addEventListener('loadend', onEnd, { once: true });
    try {
      return Reflect.apply(sendRequest, this, arguments);
    } catch (error) {
      this.removeEventListener('loadend', onEnd);
      finish(0);
      throw error;
    }
  };

  /** 浏览器可能隐藏状态码，0 表示未知。只发送近期的有界资源记录。 */
  function send(result: 'snapshot' | 'passed' | 'failed' | 'stale', requestChannel: string) {
    const entries = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
    const network = entries.slice(-16).map((entry) => ({
      scope: scope(entry.name),
      kind: ['img', 'script', 'link', 'css', 'fetch', 'xmlhttprequest'].includes(
        entry.initiatorType,
      )
        ? entry.initiatorType
        : 'other',
      status: entry.responseStatus >= 100 && entry.responseStatus <= 599 ? entry.responseStatus : 0,
      ms: Math.min(60000, Math.max(0, Math.round(entry.duration))),
    }));
    window.parent.postMessage(
      {
        type: 'pixelprint:diagnostics-result',
        channel: requestChannel,
        result,
        network,
        requests,
        blocked,
        errors,
        truncated: entries.length > 16,
        targets: result === 'snapshot' ? targets.map(({ x, y }) => ({ x, y })) : [],
      },
      origin,
    );
  }

  /** 排除链接、表单、禁用控件和被其他元素遮挡的目标。 */
  function locate(node: HTMLElement): Target | null {
    if (
      !node.isConnected ||
      !node.matches(selector) ||
      node.closest(
        'a,form,label,[inert],[hidden],[contenteditable],[aria-hidden="true"],[aria-disabled="true"],:disabled',
      ) ||
      (node instanceof HTMLButtonElement && (node.form || node.type === 'reset')) ||
      node.querySelector('a,input,select,textarea,button,[contenteditable]')
    )
      return null;
    const rect = node.getBoundingClientRect();
    const x = Math.floor(rect.x + rect.width / 2);
    const y = Math.floor(rect.y + rect.height / 2);
    if (
      !rect.width ||
      !rect.height ||
      x < 0 ||
      y < 0 ||
      x >= innerWidth ||
      y >= innerHeight ||
      x > 16384 ||
      y > 16384 ||
      document.elementFromPoint(x, y)?.closest(selector) !== node
    )
      return null;
    for (let parent: HTMLElement | null = node; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.visibility !== 'visible' || Number(style.opacity) === 0) return null;
    }
    // 只在当前文档内保留目标语义。图标和 aria-labelledby 也可能代表真正的操作。
    const linked = (node.getAttribute('aria-labelledby') ?? '').trim().split(/\s+/);
    if (linked.length > 8) return null;
    const attributes = [
      'id',
      'class',
      'role',
      'type',
      'name',
      'value',
      'data-action',
      'data-testid',
      'aria-controls',
      'aria-label',
      'aria-labelledby',
      'title',
      'onclick',
    ];
    const labels = [
      node.innerText,
      node.getAttribute('aria-label'),
      node.title,
      ...linked.map((id) => document.getElementById(id)?.textContent),
      ...Array.from(node.querySelectorAll('img[alt], [aria-label], [title], svg title'), (inner) =>
        [
          inner.getAttribute('aria-label'),
          inner.getAttribute('alt'),
          inner.getAttribute('title'),
          inner.matches('svg title') ? inner.textContent : '',
        ].join(' '),
      ),
    ];
    const visible = labels
      .join('')
      .normalize('NFKC')
      .replace(/[\s\p{Cf}]/gu, '');
    if (!visible || visible.length > 256) return null;
    const fields = attributes.map((key) => node.getAttribute(key));
    const words = [...labels, ...fields, node.textContent]
      .join(' ')
      .normalize('NFKC')
      .replace(/[\p{Cf}\p{Mn}]/gu, '')
      .replace(/([a-z])([A-Z])/g, '$1 $2');
    if (
      words.length > 4096 ||
      /支付|付款|下单|删除|退出|提交|领取|购买|充值|确认订单|登录|登陆|注销|转账|提现|清空|退款|授权|发布|发送|订阅|结算|解绑|重置密码/.test(
        words.replace(/[\s\p{P}\p{S}]/gu, ''),
      ) ||
      /(?:^|[^a-z])(?:pay(?:ment)?|checkout|place[\s_-]*order|buy|purchase|delete|remove|submit|transfer|charge|recharge|refund|claim|confirm[\s_-]*order|sign[\s_-]*(?:in|out|up)|log[\s_-]*(?:in|out)|authorize|unsubscribe|subscribe|publish|send)(?:$|[^a-z])/i.test(
        words,
      )
    )
      return null;
    return { node, x, y, identity: JSON.stringify([labels, fields]), handler: node.onclick };
  }

  /** 扫描只授权一次点击，过期、重扫或关闭立即丢弃节点及标记。 */
  function reset() {
    channel = '';
    targets = [];
    highlighted = undefined;
    outline?.remove();
    clearTimeout(timeout);
  }

  /** 预览高亮不改变原节点的属性和事件。 */
  function highlight(node: HTMLElement) {
    highlighted = node;
    outline ??= document.createElement('div');
    outline.setAttribute('aria-hidden', 'true');
    const { x, y, width, height } = node.getBoundingClientRect();
    outline.style.cssText =
      'position:fixed;pointer-events:none;z-index:2147483647;outline:3px solid #2563eb;' +
      `left:${x}px;top:${y}px;width:${width}px;height:${height}px`;
    document.documentElement.append(outline);
  }

  /** 使用同一个节点的前后状态完成断言。文字只在本地比较，不进入消息。 */
  function click(node: HTMLElement, check: string, requestChannel: string) {
    const observe = () => {
      if (check === 'hidden')
        return (
          !node.isConnected ||
          !node.getClientRects().length ||
          getComputedStyle(node).visibility === 'hidden'
        );
      if (check === 'text') return node.innerText;
      return node.getAttribute('aria-' + check);
    };
    const before = observe();
    const initial = sequence;
    dispatching = true;
    try {
      HTMLElement.prototype.click.call(node);
    } finally {
      dispatching = false;
    }
    if (check === 'response') {
      const end = performance.now() + 4000;
      const poll = () => {
        const observed = requests.some(
          (row) => row.seq > initial && row.direct && row.status >= 200 && row.status < 300,
        );
        if (!observed && performance.now() < end) setTimeout(poll, 100);
        else send(observed ? 'passed' : 'failed', requestChannel);
      };
      poll();
      return;
    }
    setTimeout(() => {
      const after = observe();
      const passed =
        check === 'hidden'
          ? after === true && before === false
          : node.isConnected &&
            before !== after &&
            (check === 'text' || after === 'true' || after === 'false');
      send(passed ? 'passed' : 'failed', requestChannel);
    }, 500);
  }

  window.addEventListener('pagehide', reset);
  window.addEventListener('message', (event) => {
    if (!event.isTrusted || event.source !== window.parent || event.origin !== origin) return;
    const data = event.data;
    if (
      !data ||
      data.type !== 'pixelprint:diagnostics' ||
      typeof data.channel !== 'string' ||
      !/^[0-9a-f]{32}$/.test(data.channel)
    )
      return;
    const size = Object.keys(data).length;
    if (data.action === 'scan' && size === 3) {
      reset();
      channel = data.channel;
      expires = performance.now() + 30000;
      timeout = setTimeout(reset, 30000);
      const candidates = document.querySelectorAll<HTMLElement>(selector);
      for (let i = 0; i < Math.min(candidates.length, 256); i++) {
        const node = candidates[i];
        const target = locate(node);
        if (target) targets.push(target);
        if (targets.length === 12) break;
      }
      send('snapshot', channel);
      return;
    }
    if (data.channel !== channel) return;
    if (data.action === 'close' && size === 3) return reset();
    if (!Number.isInteger(data.index)) return;
    const target = targets[data.index];
    if (!target) return;
    const current = locate(target.node);
    if (
      !current ||
      current.identity !== target.identity ||
      current.handler !== target.handler ||
      current.x !== target.x ||
      current.y !== target.y ||
      performance.now() > expires
    ) {
      reset();
      return send('stale', data.channel);
    }
    if (data.action === 'highlight' && size === 4) return highlight(target.node);
    if (
      data.action !== 'click' ||
      target.node !== highlighted ||
      size !== 5 ||
      !['text', 'hidden', 'pressed', 'expanded', 'selected', 'response'].includes(data.check)
    )
      return;
    reset();
    click(target.node, data.check, data.channel);
  });
}

/** 与审查器共用网关 nonce，尽早捕获资源失败，不修改任何缓存产物。 */
export function previewDiagnosticsScript(nonce: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(nonce)) throw new Error('INVALID_DIAGNOSTICS_NONCE');
  return `<script nonce="${nonce}" data-pixelprint-diagnostics>{const __name=(value)=>value;(${installPreviewDiagnostics.toString()})();}</script>`;
}
