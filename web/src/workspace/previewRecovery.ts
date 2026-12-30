import { useLayoutEffect, useRef } from 'react';
import type { ApiError } from './api';

export const PREVIEW_LOAD_MS = 15_000;
export const PREVIEW_BUILD_MS = 180_000;
export const PREVIEW_RETRIES = 2;

/** 只重试短暂网络与服务故障，权限、已过期副本和参数错误直接展示。 */
export function canRetryPreview(reason: unknown) {
  const status = (reason as ApiError | undefined)?.status;
  return !status || status === 408 || status === 429 || status >= 500;
}

/** 只为读取状态和获取票据设时限；切换入口或保存仍由调用方立即取消。 */
export async function previewRead<T>(
  signal: AbortSignal,
  read: (signal: AbortSignal) => Promise<T>,
) {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), PREVIEW_LOAD_MS);
  try {
    return await read(AbortSignal.any([signal, timeout.signal]));
  } catch (error) {
    if (timeout.signal.aborted) throw new Error('读取预览超时');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** 错误页同样会触发 load。只交接完成加载且收到当前沙箱内置脚本握手的候选帧。 */
export function usePreviewHandoff(
  url: string | undefined,
  onReady: () => void,
  onTimeout: () => void,
  onInvalidLink?: () => void,
) {
  const frame = useRef<HTMLIFrameElement>(null);
  const callbacks = useRef({ onReady, onTimeout, onInvalidLink });
  callbacks.current = { onReady, onTimeout, onInvalidLink };
  const loaded = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    if (!url) return;
    let load = false;
    let handshake = false;
    let done = false;
    const timer = setTimeout(() => {
      done = true;
      callbacks.current.onTimeout();
    }, PREVIEW_LOAD_MS);
    const check = () => {
      if (done || !load || !handshake) return;
      done = true;
      clearTimeout(timer);
      callbacks.current.onReady();
    };
    const receive = (event: MessageEvent) => {
      if (
        event.origin !== 'null' ||
        !event.source ||
        event.source !== frame.current?.contentWindow ||
        frame.current?.getAttribute('src') !== url ||
        done
      )
        return;
      if (
        event.data?.type === 'pixelprint:preview-link-invalid' &&
        callbacks.current.onInvalidLink
      ) {
        done = true;
        clearTimeout(timer);
        callbacks.current.onInvalidLink();
        return;
      }
      if (event.data?.type !== 'pixelprint:inspect-ready') return;
      handshake = true;
      check();
    };
    loaded.current = () => {
      load = true;
      check();
    };
    window.addEventListener('message', receive);
    return () => {
      clearTimeout(timer);
      loaded.current = undefined;
      window.removeEventListener('message', receive);
    };
  }, [url]);
  return {
    frame,
    onLoad: () => {
      if (url && frame.current?.getAttribute('src') === url) loaded.current?.();
    },
  };
}
