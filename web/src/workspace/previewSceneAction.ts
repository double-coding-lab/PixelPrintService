import { sceneQuery } from '../../../src/shared/previewScenes';
import { createInspectorChannel } from './PreviewInspector';

const pending = new WeakSet<HTMLIFrameElement>();
const errors = new Map([
  ['unsupported', '这份预览使用旧模板，请重新构建预览后再切换场景'],
  ['scene-error', '场景切换失败，原预览已保留'],
  ['ambiguous', '预览中有多个同名交互元素，请使用唯一的文本或无障碍标签'],
  ['unavailable', '未找到匹配的可见交互元素，请检查标签、滚动位置或遮挡'],
  ['disabled', '预览中的目标已禁用，无法点击'],
  ['blocked', '禁止场景点击外链、页面跳转、下载或表单控件'],
  ['inspecting', '请先退出元素审查，再点击场景按钮'],
  ['failed', '预览内点击失败，请检查当前页面'],
]);

/** 只允许当前显示的预览参与握手，排除正在后台加载的替换帧。 */
function visible(frame: HTMLIFrameElement, host: Window) {
  if (host.document.hidden || !frame.isConnected || !frame.getClientRects().length) return false;
  for (let node: HTMLElement | null = frame; node; node = node.parentElement) {
    const style = host.getComputedStyle(node);
    if (
      node.hidden ||
      node.getAttribute('aria-hidden') === 'true' ||
      style.visibility !== 'visible' ||
      Number(style.opacity) === 0
    )
      return false;
  }
  return true;
}

/** 仅在场景面板的用户点击回调中调用。成功表示已派发一次点击，不代表页面业务成功。 */
export function runSceneAction(
  frame: HTMLIFrameElement,
  label: string,
  signal: AbortSignal,
): Promise<void> {
  return requestScene(frame, { type: 'pixelprint:scene-click', label }, signal);
}

/** 参数只经当前帧的一次性频道发送，恢复默认使用空串。 */
export async function applyScene(frame: HTMLIFrameElement, query: string, signal: AbortSignal) {
  return requestScene(frame, { type: 'pixelprint:scene-apply', query: sceneQuery(query) }, signal);
}

function requestScene(
  frame: HTMLIFrameElement,
  command:
    | { type: 'pixelprint:scene-click'; label: string }
    | { type: 'pixelprint:scene-apply'; query: string },
  signal: AbortSignal,
) {
  return new Promise<void>((resolve, reject) => {
    const host = frame.ownerDocument.defaultView;
    const child = frame.contentWindow;
    const click = command.type === 'pixelprint:scene-click';
    const cancelled = '场景操作已取消';
    const timeout = '预览响应超时，请确认页面已加载后再试';
    if (signal.aborted) throw new Error(cancelled);
    if (
      click &&
      (typeof command.label !== 'string' || !command.label.trim() || command.label.length > 256)
    )
      throw new Error('场景标签不能为空或超过 256 个字符');
    if (!host || !child || !host.crypto?.getRandomValues || !visible(frame, host))
      throw new Error('当前预览不可见或尚未就绪');
    if (click && host.navigator.userActivation && !host.navigator.userActivation.isActive)
      throw new Error('请在场景面板中手动点击按钮');
    if (pending.has(frame)) throw new Error('当前预览正在执行场景操作，请稍后再试');

    const channel = createInspectorChannel(host.crypto);
    const deadline = Date.now() + 3000;
    let sent = false;
    const abort = () => finish(cancelled);
    const reload = () => finish('预览已切换或重新加载，请重新操作');
    const timer = host.setTimeout(() => finish(timeout), 3000);
    const finish = (error?: string) => {
      host.clearTimeout(timer);
      host.removeEventListener('message', receive);
      frame.removeEventListener('load', reload);
      signal.removeEventListener('abort', abort);
      pending.delete(frame);
      if (error) reject(new Error(error));
      else resolve();
    };
    // opaque iframe 仅能用星号发送。先确认窗口、来源和本次频道，再发送指令。
    const post = (message: { type: string; label?: string; query?: string }) => {
      try {
        child.postMessage({ ...message, channel }, '*');
      } catch {
        finish('无法向当前预览发送场景请求');
      }
    };
    const receive = (event: MessageEvent) => {
      const data = event.data;
      if (
        !event.isTrusted ||
        event.source !== child ||
        event.origin !== 'null' ||
        data?.channel !== channel
      )
        return;
      if (frame.contentWindow !== child || !visible(frame, host)) return reload();
      if (Date.now() >= deadline) return finish(timeout);
      if (!sent && data.type === 'pixelprint:scene-ready' && Object.keys(data).length === 2) {
        sent = true;
        post(click ? { ...command, label: command.label.trim() } : command);
      } else if (
        sent &&
        data.type === 'pixelprint:scene-result' &&
        Object.keys(data).length === 3
      ) {
        if (data.result === (click ? 'clicked' : 'applied')) return finish();
        const error = errors.get(data.result);
        if (error) finish(error);
      }
    };
    pending.add(frame);
    host.addEventListener('message', receive);
    frame.addEventListener('load', reload);
    signal.addEventListener('abort', abort, { once: true });
    post({ type: 'pixelprint:scene-prepare' });
  });
}
