/** 工作台仅分享有界的观测字段。目标标识只用于匹配本次建议，不能授权执行。 */
export const browserChecks = {
  text: '目标文字变化',
  hidden: '目标消失或隐藏',
  pressed: '按下状态变化',
  expanded: '展开状态变化',
  selected: '选中状态变化',
  response: '点击直接发起的请求在 4 秒内返回 HTTP 2xx',
} as const;
export type BrowserCheck = keyof typeof browserChecks;
export type BrowserRequest = {
  seq: number;
  operation: number;
  direct: boolean;
  kind: 'fetch' | 'xhr';
  scope: 'same-origin' | 'external';
  method: string;
  status: number;
  ms: number;
  code: number | null;
};
export const observationTitle = '【当前浏览器预览 · 脱敏诊断】';

/** iframe 消息和用户附入对话的记录都需要独立校验。 */
export function validBrowserRequest(input: unknown): input is BrowserRequest {
  if (
    !input ||
    typeof input !== 'object' ||
    Object.getPrototypeOf(input) !== Object.prototype ||
    Object.keys(input).length !== 9 ||
    !['seq', 'operation', 'direct', 'scope', 'kind', 'method', 'status', 'ms', 'code'].every((k) =>
      Object.hasOwn(input, k),
    )
  )
    return false;
  const row = input as BrowserRequest;
  return (
    Number.isSafeInteger(row.seq) &&
    row.seq > 0 &&
    Number.isSafeInteger(row.operation) &&
    row.operation > 0 &&
    row.operation <= row.seq &&
    typeof row.direct === 'boolean' &&
    (row.kind === 'fetch' || row.kind === 'xhr') &&
    (row.scope === 'same-origin' || row.scope === 'external') &&
    ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD', 'OTHER'].includes(row.method) &&
    Number.isInteger(row.status) &&
    (row.status === 0 || (row.status >= 100 && row.status < 600)) &&
    Number.isInteger(row.ms) &&
    row.ms >= 0 &&
    row.ms <= 60000 &&
    (row.code === null || (Number.isInteger(row.code) && Math.abs(row.code) <= 999999))
  );
}

export function requestLine(row: BrowserRequest) {
  return `#${row.seq} ${row.method} ${row.scope} ${row.kind} · HTTP ${row.status || '未知'} · ${row.ms}ms · 业务码 ${row.code ?? '未知'} · 接口 #${row.operation} · ${row.direct ? '点击直接发起' : '来源未确认'}`;
}

/** 只提取最后一次附加中的固定格式字段。其他聊天文字不能成为工具输出。 */
export function readObservation(text: string) {
  const start = text.lastIndexOf(observationTitle);
  if (start === -1) return;
  const lines = text.slice(start, start + 4096).split('\n');
  const summary = lines[1]?.match(
    /^资源计时(?:（仅最近 16 条）)? · 加载错误 (\d{1,3}) · CSP 拦截 (\d{1,3})$/,
  );
  if (!summary) return;
  const requests: BrowserRequest[] = [];
  let target: string | undefined;
  for (const line of lines.slice(3, 21)) {
    const point = line.match(/^建议目标 ([a-f0-9]{16})$/);
    if (point) {
      target = point[1];
      break;
    }
    const hit = line.match(
      /^#(\d{1,16}) ([A-Z]+) (same-origin|external) (fetch|xhr) · HTTP (\d{3}|未知) · (\d{1,5})ms · 业务码 (-?\d{1,6}|未知) · 接口 #(\d{1,16}) · (点击直接发起|来源未确认)$/,
    );
    if (!hit || requests.length >= 16) break;
    const row = {
      seq: Number(hit[1]),
      operation: Number(hit[8]),
      direct: hit[9] === '点击直接发起',
      method: hit[2],
      scope: hit[3],
      kind: hit[4],
      status: Number(hit[5]) || 0,
      ms: Number(hit[6]),
      code: hit[7] === '未知' ? null : Number(hit[7]),
    };
    if (!validBrowserRequest(row)) return;
    requests.push(row);
  }
  return { errors: Number(summary[1]), blocked: Number(summary[2]), requests, target };
}
