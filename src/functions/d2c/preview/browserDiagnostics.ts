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
  type Target = { node: HTMLElement; x: number; y: number };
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
      if (new URL(name).origin === origin) return 'same-origin';
    } catch {}
    return 'external';
  }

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
    return { node, x, y };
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
    HTMLElement.prototype.click.call(node);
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
      !['text', 'hidden', 'pressed', 'expanded', 'selected'].includes(data.check)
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
