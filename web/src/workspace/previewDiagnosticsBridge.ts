import {
  browserChecks as checks,
  observationTitle,
  requestLine,
  validBrowserRequest,
  type BrowserRequest,
} from '../../../src/shared/browserObservation';
export { checks };
export type Check = keyof typeof checks;
type Sample = { scope: 'same-origin' | 'external'; kind: string; status: number; ms: number };
type Point = { x: number; y: number };
export type Snapshot = {
  result: 'snapshot' | 'passed' | 'failed' | 'stale';
  network: Sample[];
  requests?: BrowserRequest[];
  truncated: boolean;
  blocked: number;
  errors: number;
  targets: Point[];
};
const kinds = ['img', 'script', 'link', 'css', 'fetch', 'xmlhttprequest', 'other'];

function fields(data: unknown, keys: string[]): data is Record<string, unknown> {
  return (
    !!data &&
    typeof data === 'object' &&
    Object.getPrototypeOf(data) === Object.prototype &&
    Object.keys(data).length === keys.length &&
    keys.every((key) => Object.hasOwn(data, key))
  );
}
function bounded(n: unknown, max: number): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= max;
}

/** 只接收本次请求所属的 opaque iframe；拒绝扩展字段及异常数组。 */
export function readDiagnostics(
  event: Pick<MessageEvent, 'source' | 'origin' | 'data'>,
  source: Window | null,
  channel: string,
): Snapshot | null {
  if (
    !source ||
    event.source !== source ||
    event.origin !== 'null' ||
    !/^[0-9a-f]{32}$/.test(channel)
  )
    return null;
  const data: unknown = event.data;
  if (
    !fields(data, [
      'type',
      'channel',
      'network',
      ...(data && typeof data === 'object' && Object.hasOwn(data, 'requests') ? ['requests'] : []),
      'truncated',
      'blocked',
      'errors',
      'targets',
      'result',
    ]) ||
    data.type !== 'pixelprint:diagnostics-result' ||
    data.channel !== channel ||
    !Array.isArray(data.network) ||
    data.network.length > 16 ||
    !Array.isArray(data.targets) ||
    data.targets.length > 12 ||
    typeof data.truncated !== 'boolean' ||
    !bounded(data.blocked, 999) ||
    !bounded(data.errors, 999) ||
    (data.result !== 'snapshot' &&
      data.result !== 'passed' &&
      data.result !== 'failed' &&
      data.result !== 'stale') ||
    (data.result !== 'snapshot' && data.targets.length)
  )
    return null;
  const requests: BrowserRequest[] = [];
  if (Object.hasOwn(data, 'requests')) {
    if (!Array.isArray(data.requests) || data.requests.length > 16) return null;
    for (const row of data.requests) {
      if (!validBrowserRequest(row)) return null;
      requests.push(row);
    }
  }
  const network: Sample[] = [];
  const targets: Point[] = [];
  for (const entry of data.network) {
    if (
      !fields(entry, ['kind', 'status', 'ms', 'scope']) ||
      (entry.scope !== 'same-origin' && entry.scope !== 'external') ||
      typeof entry.kind !== 'string' ||
      !kinds.includes(entry.kind) ||
      !bounded(entry.status, 599) ||
      (entry.status !== 0 && entry.status < 100) ||
      !bounded(entry.ms, 60000)
    )
      return null;
    network.push({ scope: entry.scope, kind: entry.kind, status: entry.status, ms: entry.ms });
  }
  for (const point of data.targets) {
    if (!fields(point, ['x', 'y']) || !bounded(point.x, 16384) || !bounded(point.y, 16384))
      return null;
    targets.push({ x: point.x, y: point.y });
  }
  return {
    network,
    requests,
    targets,
    blocked: data.blocked,
    errors: data.errors,
    truncated: data.truncated,
    result: data.result,
  };
}

/** 附入对话的内容只由白名单字段与主站已确认的操作组成。 */
export function diagnosticReport(data: Snapshot, action?: { point: Point; check: Check }) {
  const lines = [
    observationTitle,
    `资源计时${data.truncated ? '（仅最近 16 条）' : ''} · 加载错误 ${data.errors} · CSP 拦截 ${data.blocked}`,
    data.network
      .map(({ scope, kind, status, ms }) => `${scope} ${kind} ${status || '状态未知'} ${ms}ms`)
      .join('，') || '暂无资源计时记录',
  ];
  lines.push(...(data.requests ?? []).map(requestLine));
  if (data.result === 'stale') lines.push('目标已失效，未点击。');
  else if (action && data.result !== 'snapshot') {
    const { point, check } = action;
    if (check === 'response') {
      lines.push(
        `点击视口 (${point.x}, ${point.y})，4 秒内${data.result === 'passed' ? '观察到新请求返回 HTTP 2xx' : '未观察到新请求返回 HTTP 2xx'}。仅统计点击时同步发起的请求，无法确认异步请求或业务结果。`,
      );
    } else
      lines.push(
        `点击视口 (${point.x}, ${point.y})，500ms 后断言「${checks[check]}」${data.result === 'passed' ? '通过' : '失败'}。`,
      );
  }
  return lines.join('\n');
}

/** 每次打开只绑定一个可见预览。重载、关闭或超时后，旧消息失去接收资格。 */
export function bindDiagnostics(
  frame: HTMLIFrameElement,
  notify: (data: Snapshot, report: string) => void,
  invalidate: () => void,
) {
  const host = frame.ownerDocument.defaultView!;
  const source = frame.contentWindow;
  const url = frame.src;
  const channel = Array.from(host.crypto.getRandomValues(new Uint8Array(16)), (x) =>
    x.toString(16).padStart(2, '0'),
  ).join('');
  let phase: 'scan' | 'ready' | 'click' | 'done' | 'closed' = 'scan';
  let action: { point: Point; check: Check } | undefined;
  let points: Point[] = [];
  let timer: number | undefined;
  function current() {
    return (
      phase !== 'closed' &&
      !!source &&
      frame.isConnected &&
      frame.contentWindow === source &&
      frame.src === url &&
      frame.getAttribute('sandbox') === 'allow-scripts' &&
      !host.document.hidden &&
      !frame.closest('[hidden],[aria-hidden="true"],[inert]') &&
      !!frame.getClientRects().length &&
      host.getComputedStyle(frame).visibility === 'visible'
    );
  }
  /** opaque origin 必须使用星号，命令中没有地址、凭据或用户文本。 */
  function send(command: string, args = {}) {
    source?.postMessage({ type: 'pixelprint:diagnostics', channel, action: command, ...args }, '*');
  }
  function close() {
    if (phase === 'closed') return;
    phase = 'closed';
    host.clearTimeout(timer);
    host.removeEventListener('message', receive);
    host.document.removeEventListener('visibilitychange', expire);
    frame.removeEventListener('load', expire);
    send('close');
  }
  function expire() {
    close();
    invalidate();
  }
  function receive(event: MessageEvent) {
    if (!event.isTrusted || event.source !== source || phase === 'done') return;
    const data = readDiagnostics(event, source, channel);
    if (!data || !current()) return;
    if (data.result === 'snapshot' && phase === 'scan') {
      phase = 'ready';
      points = data.targets;
    } else if (
      (phase === 'click' && data.result !== 'snapshot') ||
      (phase === 'ready' && data.result === 'stale')
    ) {
      phase = 'done';
    } else return;
    host.clearTimeout(timer);
    if (phase === 'ready' && points.length) timer = host.setTimeout(expire, 30000);
    notify(data, diagnosticReport(data, action));
  }
  host.addEventListener('message', receive);
  frame.addEventListener('load', expire);
  host.document.addEventListener('visibilitychange', expire);
  timer = host.setTimeout(expire, 3000);
  if (current()) send('scan');
  return {
    close,
    current,
    highlight(index: number) {
      if (phase === 'ready' && current() && points[index]) send('highlight', { index });
    },
    confirmClick(index: number, check: Check) {
      const point = points[index];
      if (phase !== 'ready' || !current() || !point || !Object.hasOwn(checks, check)) return false;
      if (
        !host.confirm(
          `在当前预览点击一次高亮控件 (${point.x}, ${point.y}) 并验证「${checks[check]}」？`,
        )
      )
        return false;
      if (!current()) return false;
      phase = 'click';
      action = { point, check };
      host.clearTimeout(timer);
      timer = host.setTimeout(expire, check === 'response' ? 5500 : 3000);
      send('click', { index, check });
      return true;
    },
  };
}
