import { useEffect, useState } from 'react';
import { data, id, errorMessage } from './api';
import type { Session } from './types';

export type RecentSession = Pick<Session, 'sessionId' | 'workspaceId' | 'name' | 'target'> & {
  openedAt: number;
};
export const recentSessionsChanged = 'pixelprint:recent-sessions';

/** 记录变更只通知其他视图重新鉴权读取，不在浏览器持久化会话信息。 */
export function refreshRecentSessions() {
  window.dispatchEvent(new Event(recentSessionsChanged));
}
export async function rememberSession(sessionId: string) {
  await data('/recent-sessions/' + id(sessionId), { method: 'POST' });
  refreshRecentSessions();
}
export async function removeRecentSession(sessionId?: string) {
  await data('/recent-sessions' + (sessionId ? '/' + id(sessionId) : ''), { method: 'DELETE' });
  refreshRecentSessions();
}

/** 每次打开和返回窗口时重查，旧请求不可覆盖移除或清空后的结果。 */
export function useRecentSessions(enabled: boolean, limit = 20) {
  const [rows, setRows] = useState<RecentSession[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    setRows([]);
    if (!enabled) return;
    let controller: AbortController | undefined;
    function refresh() {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      setLoading(true);
      setError('');
      void data<RecentSession[]>('/recent-sessions', { signal })
        .then((items) => {
          if (!signal.aborted) setRows(items.slice(0, limit));
        })
        .catch((reason) => {
          if (!signal.aborted) {
            setRows([]);
            setError(errorMessage(reason));
          }
        })
        .finally(() => {
          if (!signal.aborted) setLoading(false);
        });
    }
    refresh();
    window.addEventListener(recentSessionsChanged, refresh);
    window.addEventListener('focus', refresh);
    return () => {
      controller?.abort();
      window.removeEventListener(recentSessionsChanged, refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [enabled, limit]);
  return { rows, loading, error };
}
