import { injectEditRefresh } from './editRefresh';
import { previewDiagnosticsScript } from './browserDiagnostics';
import { previewDebuggerScript } from './debugger';

/** 注入预览点选器和单次场景点击桥，不访问主站 DOM、不修改生成源码。 */
function installInspector() {
  if (window.parent === window) return;
  /** 预览由同源主站嵌入；使用浏览器地址，避免 HTTPS 网关后的内部 HTTP 地址导致握手失败。 */
  const parentOrigin = window.location.origin;
  let enabled = false;
  let channel = '';
  let hovered: Element | null = null;
  let pinned: Element | null = null;
  let hoverVisible = false;
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  /** 更换目标、退出或滚动时取消旧目标的延迟展示。 */
  function cancelHover() {
    clearTimeout(hoverTimer);
    hoverTimer = undefined;
  }
  const overlay = document.createElement('div');
  overlay.setAttribute('aria-hidden', 'true');
  overlay.style.cssText =
    'position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #4478d7;background:rgba(68,120,215,.12);box-sizing:border-box;display:none;';
  document.documentElement.append(overlay);

  /** 只向创建此iframe的主站窗口发送展示字段，绝不传递HTML或表单值。 */
  function send(value: Record<string, unknown>) {
    window.parent.postMessage({ ...value, channel }, parentOrigin);
  }

  /** 临时详情随鼠标离开立即收起，点击固定的详情由退出操作释放。 */
  function hideHover() {
    cancelHover();
    if (hoverVisible) send({ type: 'pixelprint:inspect-clear' });
    hoverVisible = false;
  }

  /** 悬停与点击使用独立模式，父页面据此决定浮窗生命周期。 */
  function publish(element: Element, mode: 'hover' | 'pinned') {
    hoverVisible = mode === 'hover';
    send({ type: 'pixelprint:inspect-element', mode, element: describe(element) });
  }

  /** 高亮层为固定定位，不参加页面布局；失效目标与关闭状态均隐藏。 */
  function highlight(element: Element | null) {
    hovered = element;
    if (!enabled || !element?.isConnected) {
      overlay.style.display = 'none';
      return;
    }
    const rect = element.getBoundingClientRect();
    Object.assign(overlay.style, {
      display: 'block',
      left: `${rect.x}px`,
      top: `${rect.y}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    });
  }

  /** 组合可复制的短选择器，处理数字、冒号等需要CSS转义的名称。 */
  function selector(element: Element) {
    const parts: string[] = [];
    let current: Element | null = element;
    for (let depth = 0; current && depth < 5; depth++, current = current.parentElement) {
      const tag = current.localName;
      if (current.id) {
        parts.unshift(`#${CSS.escape(current.id).slice(0, 200)}`);
        break;
      }
      const classes = [...current.classList]
        .slice(0, 3)
        .map((name) => `.${CSS.escape(name).slice(0, 200)}`)
        .join('');
      let part = tag + classes;
      if (current.parentElement) {
        const siblings = [...current.parentElement.children].filter(
          (node) => node.localName === tag,
        );
        if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(current) + 1})`;
      }
      parts.unshift(part);
    }
    return parts.join(' > ').slice(0, 2000);
  }

  /** 提取DOM类名与常用计算样式；RN Web同样展示其实际DOM，不虚构源码类名。 */
  function describe(element: Element) {
    const rect = element.getBoundingClientRect();
    const computed = getComputedStyle(element);
    const names = [
      'display',
      'position',
      'color',
      'background-color',
      'font-size',
      'font-weight',
      'line-height',
      'width',
      'height',
      'margin',
      'padding',
      'gap',
      'flex-direction',
      'align-items',
      'justify-content',
      'border-radius',
    ];
    const styleName = element
      .closest('[data-pp-style], [data-node-id]')
      ?.getAttribute('data-pp-style');
    return {
      ...(styleName && /^[\w$-]{1,120}$/.test(styleName) ? { styleName } : {}),
      tagName: element.localName.slice(0, 100),
      id: element.id.slice(0, 500),
      className: (element.getAttribute('class') ?? '').slice(0, 4000),
      nodeId: (
        element.getAttribute('data-node-id') ??
        element.parentElement?.closest('[data-node-id]')?.getAttribute('data-node-id') ??
        ''
      ).slice(0, 200),
      selector: selector(element),
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      styles: Object.fromEntries(
        names.map((name) => [name, computed.getPropertyValue(name).slice(0, 500)]),
      ),
    };
  }

  /** 只计算当前视口内实际可点的区域，排除透明祖先、隐藏节点和遮挡。 */
  function sceneVisible(node: HTMLElement) {
    if (document.hidden || node.closest('[hidden],[aria-hidden="true" i]')) return false;
    for (let current: HTMLElement | null = node; current; current = current.parentElement) {
      const style = getComputedStyle(current);
      if (style.visibility !== 'visible' || style.display === 'none' || Number(style.opacity) === 0)
        return false;
    }
    const rect = node.getBoundingClientRect();
    const left = Math.max(rect.left, 0);
    const top = Math.max(rect.top, 0);
    const right = Math.min(rect.right, innerWidth);
    const bottom = Math.min(rect.bottom, innerHeight);
    if (right <= left || bottom <= top) return false;
    const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
    return node.contains(hit);
  }

  /** 标签只参与精确比较，绝不拼接选择器。React 的非原生点击控件也可能只有 onclick 属性。 */
  function clickScene(label: string) {
    if (enabled) return 'inspecting';
    let target: HTMLElement | undefined;
    const disabled = ':disabled,[disabled],[aria-disabled="true" i],[inert]';
    let foundDisabled = false;
    for (const node of document.querySelectorAll('body *')) {
      if (!(node instanceof HTMLElement)) continue;
      if (
        typeof node.onclick !== 'function' &&
        !node.matches(
          'button,a[href],summary,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="switch"],[role="checkbox"],[role="radio"],[role="option"]',
        )
      )
        continue;
      if (node.getAttribute('aria-label')?.trim() !== label && node.innerText.trim() !== label)
        continue;
      // 可见的禁用项也参与重名判断，避免误点另一个同名控件。
      if (node.closest(disabled)) foundDisabled = true;
      if (!sceneVisible(node) || getComputedStyle(node).pointerEvents === 'none') continue;
      if (target) return 'ambiguous';
      target = node;
    }
    if (!target) return foundDisabled ? 'disabled' : 'unavailable';
    if (target.closest(disabled)) return 'disabled';

    // 仅放行当前文档的锚点。覆盖包裹控件的链接、表单外关联按钮和可转发点击的 label。
    const link = target.closest('a');
    const controls = 'form,label,input,select,textarea,[form],[formaction],[contenteditable]';
    if (
      target.closest(controls) ||
      target.querySelector(controls + ',a,button') ||
      (link &&
        (link.matches('[target],[download],[ping]') ||
          (link.hasAttribute('href') && !link.getAttribute('href')?.startsWith('#'))))
    )
      return 'blocked';
    HTMLElement.prototype.click.call(target);
    return 'clicked';
  }

  // 独立握手不改变审查频道。命令只能在同一文档中消费一次，过期或重载后失效。
  let sceneChannel = '';
  let sceneExpires = 0;
  /** 只接受主窗口、主站origin及固定消息形状，opaque iframe通过显式握手频道隔离实例。 */
  window.addEventListener('message', (event) => {
    if (event.source !== window.parent || event.origin !== parentOrigin) return;
    const value = event.data;
    if (
      !value ||
      typeof value.channel !== 'string' ||
      !/^[a-zA-Z0-9_-]{16,100}$/.test(value.channel)
    )
      return;
    if (value.type === 'pixelprint:scene-prepare') {
      if (!event.isTrusted || Object.keys(value).length !== 2) return;
      sceneChannel = value.channel;
      sceneExpires = Date.now() + 3000;
      window.parent.postMessage(
        { type: 'pixelprint:scene-ready', channel: sceneChannel },
        parentOrigin,
      );
      return;
    }
    if (value.type === 'pixelprint:scene-apply') {
      if (
        !event.isTrusted ||
        value.channel !== sceneChannel ||
        Date.now() >= sceneExpires ||
        Object.keys(value).length !== 3 ||
        typeof value.query !== 'string' ||
        value.query.length > 2048 ||
        new URLSearchParams(value.query).toString() !== value.query
      )
        return;
      sceneChannel = '';
      const apply = (window as Window & { __ppApplyScene?: (query: string) => void })
        .__ppApplyScene;
      let result = 'unsupported';
      if (typeof apply === 'function') {
        try {
          apply(value.query);
          result = 'applied';
        } catch {
          result = 'scene-error';
        }
      }
      window.parent.postMessage(
        { type: 'pixelprint:scene-result', channel: value.channel, result },
        parentOrigin,
      );
      return;
    }
    if (value.type === 'pixelprint:scene-click') {
      if (
        !event.isTrusted ||
        value.channel !== sceneChannel ||
        Date.now() >= sceneExpires ||
        Object.keys(value).length !== 3 ||
        typeof value.label !== 'string' ||
        !value.label.trim() ||
        value.label.length > 256
      )
        return;
      sceneChannel = '';
      let result = 'failed';
      try {
        result = clickScene(value.label.trim());
      } catch {
        // 不向主站返回页面异常、控件内容或其他任意字符串。
      }
      window.parent.postMessage(
        { type: 'pixelprint:scene-result', channel: value.channel, result },
        parentOrigin,
      );
      return;
    }
    if (value.type !== 'pixelprint:inspect-command' || typeof value.enabled !== 'boolean') return;
    if (channel !== value.channel || !value.enabled || value.clearSelection === true) pinned = null;
    channel = value.channel;
    enabled = value.enabled;
    hideHover();
    highlight(enabled ? pinned : null);
    send({ type: 'pixelprint:inspect-state', enabled });
  });
  document.addEventListener(
    'pointermove',
    (event) => {
      if (!enabled || pinned || !(event.target instanceof Element) || event.target === overlay)
        return;
      if (event.target === hovered) return;
      hideHover();
      const target = event.target;
      highlight(target);
      hoverTimer = setTimeout(() => {
        hoverTimer = undefined;
        if (enabled && hovered === target && target.isConnected) publish(target, 'hover');
      }, 450);
    },
    true,
  );
  document.addEventListener(
    'click',
    (event) => {
      if (!enabled || !(event.target instanceof Element) || event.target === overlay) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      cancelHover();
      pinned = event.target;
      highlight(pinned);
      publish(pinned, 'pinned');
    },
    true,
  );
  document.addEventListener(
    'keydown',
    (event) => {
      if (enabled && event.key === 'Escape') {
        pinned = null;
        hideHover();
        highlight(null);
        send({ type: 'pixelprint:inspect-dismiss' });
      }
    },
    true,
  );
  document.addEventListener(
    'pointerout',
    (event) => {
      if (!pinned && (!event.relatedTarget || event.target === hovered)) {
        hideHover();
        highlight(null);
      }
    },
    true,
  );
  window.addEventListener(
    'scroll',
    () => {
      hideHover();
      highlight(pinned);
      if (pinned?.isConnected) publish(pinned, 'pinned');
    },
    true,
  );
  window.addEventListener('resize', () => {
    hideHover();
    highlight(pinned);
    if (pinned?.isConnected) publish(pinned, 'pinned');
  });
  window.addEventListener(
    'pagehide',
    () => {
      cancelHover();
      overlay.remove();
    },
    { once: true },
  );
  send({ type: 'pixelprint:inspect-ready' });
}

/** 读取已校验HTML后附加每次响应独立nonce的可信脚本，不改变缓存或版本摘要。 */
export function injectPreviewInspector(
  content: Buffer,
  parentOrigin: string,
  nonce: string,
  debuggerUrl?: string,
) {
  if (!/^[a-zA-Z0-9_-]+$/.test(nonce)) throw new Error('INVALID_INSPECTOR_NONCE');
  const origin = new URL(parentOrigin).origin;
  if (!/^https?:$/.test(new URL(origin).protocol)) throw new Error('INVALID_INSPECTOR_ORIGIN');
  /** tsx开发编译会给内层函数加入__name；运行环境不依赖宿主编译器辅助函数。 */
  const script =
    (debuggerUrl ? previewDebuggerScript(origin, debuggerUrl, nonce) : '') +
    `<script nonce="${nonce}" data-pixelprint-inspector>{const __name=(value)=>value;(${installInspector.toString()})();}</script>`;
  /** 基础留白由工作台外层承担；低优先级重置允许生成页面显式定义自身布局。 */
  const baseline =
    '<style data-pixelprint-preview-base>:where(html,body){margin:0;padding:0}*{scrollbar-width:none!important}*::-webkit-scrollbar{display:none!important;width:0!important;height:0!important}</style>';
  const diagnostics = previewDiagnosticsScript(nonce);
  const source = injectEditRefresh(content.toString('utf8'), nonce, debuggerUrl);
  const head = /<head(?:\s[^>]*)?>(?:\s*<meta\s[^>]*>)*/i;
  const hasHead = head.test(source);
  const html = hasHead
    ? source.replace(head, (opening) => opening + baseline + diagnostics)
    : source;
  const tools = hasHead ? script : diagnostics + script;
  const closingBody = /<\/body\s*>\s*(?:<\/html\s*>)?\s*$/i.exec(html);
  return Buffer.from(
    closingBody
      ? html.slice(0, closingBody.index) + tools + html.slice(closingBody.index)
      : html + tools,
  );
}
