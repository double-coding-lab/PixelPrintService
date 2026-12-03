import { safeHttpsLink } from './settings.mjs';
export function origin(value) {
  const url = new URL(value);
  if (!safeHttpsLink(value) || url.pathname !== '/' || url.search || url.hash)
    throw Error('平台地址须为 HTTPS 根地址');
  return url.origin;
}
export function designSource(link, selection) {
  if (selection?.ids?.length !== 1 || !/^\d+:\d+$/.test(selection.ids[0]))
    throw Error('请选择一个页面画板或设计节点');
  let url;
  try {
    url = new URL(link);
  } catch {
    throw Error('请填写当前 Figma 稿件链接');
  }
  if (
    !safeHttpsLink(link) ||
    !['figma.com', 'www.figma.com'].includes(url.hostname) ||
    url.port ||
    !/^\/(design|file)\/[A-Za-z0-9]+(?:\/|$)/.test(url.pathname)
  )
    throw Error('请填写有效 Figma 稿件链接');
  if (selection.fileKey && url.pathname.split('/')[2] !== selection.fileKey)
    throw Error('链接与当前 Figma 文件不一致');
  url.search = '';
  url.hash = '';
  url.searchParams.set('node-id', selection.ids[0].replace(':', '-'));
  return { url: url.href, name: String(selection.name || selection.ids[0]).slice(0, 200) };
}
export function identifier(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value))
    throw Error('平台返回的标识无效');
  return value;
}
export function sessionLink(platform, session) {
  return `${origin(platform)}/workbench/${identifier(session.workspaceId)}/sessions/${identifier(session.sessionId)}`;
}
export const terminal = new Set([
  'succeeded',
  'failed',
  'cancelled',
  'interrupted',
  'waiting_input',
  'idle',
]);
export const stateLabel = (status) =>
  ({
    queued: '等待执行',
    running: '正在生成',
    waiting_input: '需要回答，请打开会话',
    succeeded: '已完成',
    failed: '执行失败',
    interrupted: '已中断',
    cancelled: '已取消',
    idle: '空闲',
    stopping: '正在停止',
  })[status] || '状态未知';
