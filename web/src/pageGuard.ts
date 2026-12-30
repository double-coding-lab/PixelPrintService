import {
  assetPattern,
  failureCause,
  framePattern,
  pageRoutes,
  type failureKinds,
  type failureScopes,
} from '../../src/shared/pageFailure';

type Kind = (typeof failureKinds)[number];
type Scope = (typeof failureScopes)[number];
export type BoundaryScope = Exclude<Scope, 'startup'>;
declare global {
  interface Window {
    pixelPrintGuard?: { ready: () => void; report: typeof report };
  }
}

function newId() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}
const pageId = newId();
let mounted = false;
let emptySince = 0;
let recoveryId = '';
const recent = new Map<string, { at: number; id: string }>();

/** 只保留本站编译产物的文件名和行列号，丢弃查询参数、外部脚本和源码内容。 */
function assetName(src?: string) {
  if (!src) return;
  try {
    const url = new URL(src, location.href);
    const name = url.pathname.split('/').pop()!;
    if (
      url.origin === location.origin &&
      /^\/(?:assets|src)\//.test(url.pathname) &&
      assetPattern.test(name)
    )
      return name;
  } catch {
    /* 非法资源地址不采集 */
  }
}
function entryScript() {
  return document.querySelector<HTMLScriptElement>('script[type="module"][src]');
}
function uuid(value?: string) {
  return value &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    ? value
    : undefined;
}

/** 监测失败不能触发业务 API 的登录跳转或生成新的未处理异常。 */
function report(
  kind: Kind,
  scope: Scope,
  error?: unknown,
  componentStack?: string | null,
  src?: string,
  position?: string,
) {
  try {
    const exception = error instanceof Error ? error : undefined;
    const cause = failureCause(
      exception?.message ?? (typeof error === 'string' ? error : ''),
      exception?.name ?? '',
    );
    const asset = assetName(src);
    const frames: string[] = [];
    if (asset && position && framePattern.test(asset + position)) frames.push(asset + position);
    for (const match of (exception?.stack ?? '')
      .slice(0, 4096)
      .matchAll(/(https?:\/\/[^\s)]+?)(:\d+:\d+)(?=\)|\s|$)/g)) {
      const file = assetName(match[1]);
      if (file && framePattern.test(file + match[2]) && !frames.includes(file + match[2]))
        frames.push(file + match[2]);
      if (frames.length === 8) break;
    }
    const components = Array.from(
      (componentStack ?? '').slice(0, 2048).matchAll(/^\s*at ([\w$.]{1,64})(?:\s|$)/gm),
      (m) => m[1],
    ).slice(0, 8);
    const [, page, workspace, segment, session] = location.pathname.split('/');
    const route = pageRoutes.find((value) => value === page) ?? 'other';
    const sessionId = route === 'workbench' && segment === 'sessions' ? uuid(session) : undefined;
    const now = Date.now();
    for (const [key, item] of recent) if (now - item.at > 60000) recent.delete(key);
    const key = [kind, scope, cause, asset, frames[0], components[0], route, sessionId].join('|');
    const previous = recent.get(key);
    if (previous) return previous.id;
    if (recent.size >= 12) return;
    const eventId = newId();
    const timings = asset && src ? performance.getEntriesByName(src, 'resource') : [];
    const timing = timings[timings.length - 1] as PerformanceResourceTiming | undefined;
    recent.set(key, { at: now, id: eventId });
    const body = JSON.stringify({
      eventId,
      pageId,
      resourceStatus: timing?.responseStatus,
      kind,
      scope,
      cause,
      entry: assetName(entryScript()?.src),
      asset,
      frames,
      components,
      route,
      workspaceId: route === 'workbench' ? uuid(workspace) : undefined,
      sessionId,
      elapsedMs: Math.round(performance.now()),
      online: navigator.onLine,
      visible: !document.hidden,
    });
    const send = () =>
      void fetch('/api/d2c/frontend-errors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'PixelPrint' },
        credentials: 'same-origin',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        keepalive: true,
        body,
      }).catch(() => {});
    if (navigator.onLine) send();
    else window.addEventListener('online', send, { once: true });
    return eventId;
  } catch {
    return;
  }
}

/** 即使 React 未下载或根节点被移除，仍能提供可用的恢复入口。 */
function recover(id?: string) {
  if (recoveryId) return;
  recoveryId = id || 'unknown';
  const show = () => {
    if (!recoveryId) return;
    const panel = document.createElement('section');
    panel.id = 'pp-page-recovery';
    panel.setAttribute('role', 'alert');
    panel.style.cssText =
      'position:fixed;inset:0;z-index:2147483647;display:grid;place-content:center;text-align:center;gap:16px;background:white;color:#16253c;font:15px system-ui';
    const message = document.createElement('strong');
    message.textContent = navigator.onLine
      ? '页面暂时无法显示，请重新加载'
      : '网络连接已断开，请联网后重新加载';
    const button = document.createElement('button');
    button.style.cssText =
      'justify-self:center;background:#124fff;color:white;border:none;border-radius:8px;padding:10px 24px;cursor:pointer';
    button.textContent = '重新加载';
    button.onclick = () => location.reload();
    panel.append(message, button);
    if (id) panel.append('故障编号 ' + id);
    document.body.append(panel);
  };
  if (document.body) show();
  else document.addEventListener('DOMContentLoaded', show, { once: true });
}
function clearRecovery() {
  if (recoveryId) document.getElementById('pp-page-recovery')?.remove();
  recoveryId = '';
  emptySince = 0;
}

window.pixelPrintGuard = {
  ready() {
    mounted = true;
    clearRecovery();
  },
  report,
};
window.addEventListener(
  'error',
  (event) => {
    const target = event.target;
    if (target instanceof HTMLScriptElement || target instanceof HTMLLinkElement) {
      const script = target instanceof HTMLScriptElement;
      if (!script && !['stylesheet', 'modulepreload'].includes(target.rel)) return;
      const src = script ? target.src : target.href;
      if (!assetName(src)) return;
      const entry = script && target === entryScript();
      const id = report(
        entry ? 'entry' : !script && target.rel === 'stylesheet' ? 'stylesheet' : 'chunk',
        mounted ? 'root' : 'startup',
        undefined,
        null,
        src,
      );
      if (entry && !mounted) {
        recover(id);
        // 只在入口模块未能加载时刷新一次，避免刷新循环以及丢失编辑中的内容。
        try {
          const key = 'pp-entry-reload';
          if (navigator.onLine && Date.now() - Number(sessionStorage.getItem(key)) > 60000) {
            sessionStorage.setItem(key, String(Date.now()));
            location.reload();
          }
        } catch {
          /* 禁用存储时只提供手动恢复 */
        }
      }
    } else if (event instanceof ErrorEvent) {
      report(
        'runtime',
        mounted ? 'root' : 'startup',
        event.error ?? event.message,
        null,
        event.filename,
        ':' + event.lineno + ':' + event.colno,
      );
    }
  },
  true,
);
window.addEventListener('unhandledrejection', (event) =>
  report('rejection', mounted ? 'root' : 'startup', event.reason),
);
window.addEventListener('vite:preloadError', (event) =>
  report('chunk', mounted ? 'root' : 'startup', (event as Event & { payload?: unknown }).payload),
);

/** 连续空白才接管，后台标签页和正常的短暂路由切换不触发。 */
function checkPage() {
  if (document.hidden) {
    emptySince = 0;
    return;
  }
  if (!mounted) {
    if (!recoveryId && performance.now() >= 20000) recover(report('startup_timeout', 'startup'));
    return;
  }
  const root = document.getElementById('root');
  const first = root?.firstElementChild;
  // 工作台容器即使存在也可能已被清空或隐藏，避免扫描整棵会话 DOM。
  const content = first?.matches('main.wb') ? first : root;
  if (
    content &&
    (content.childElementCount || content.textContent?.trim()) &&
    (!first ||
      first.nextElementSibling ||
      first.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) !== false)
  ) {
    clearRecovery();
    return;
  }
  emptySince ||= performance.now();
  if (!recoveryId && performance.now() - emptySince >= 3000) recover(report('empty_root', 'root'));
}
setInterval(checkPage, 1500);
document.addEventListener('visibilitychange', checkPage);
