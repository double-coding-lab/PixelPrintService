import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { rememberSession, refreshRecentSessions } from './recentSessionHistory';
import type { Session } from './types';
import { useList } from './useList';

export type SessionTitle = Pick<Session, 'sessionId' | 'name' | 'timelineSeq'>;

/** 仅同步详情已经接受的标题，首屏、重连、自动命名和手动改名走同一路径。 */
export function useSessionTitle(
  session: Session | null,
  sessionId: string,
  workspaceId: string,
  onChange?: (title: SessionTitle) => void,
) {
  const recorded = useRef<string | undefined>(undefined);
  const published = useRef<SessionTitle | undefined>(undefined);
  useEffect(() => {
    if (!session || session.sessionId !== sessionId || session.workspaceId !== workspaceId) return;
    const { name, timelineSeq } = session;
    const changed = published.current?.sessionId !== sessionId || published.current.name !== name;
    if (changed) {
      published.current = { sessionId, name, timelineSeq };
      onChange?.(published.current);
    }

    if (recorded.current !== sessionId) {
      void rememberSession(sessionId).catch(() => {});
      recorded.current = sessionId;
    } else if (changed) {
      refreshRecentSessions();
    }
  }, [session, sessionId, workspaceId, onChange]);
}

/** 工作区内保留详情标题，避免迟到的分页响应覆盖新名称；更新的列表快照仍优先。 */
export function useSessionList(path: Parameters<typeof useList>[0]) {
  const list = useList<Session>(path);
  const [titles, setTitles] = useState(() => new Map<string, SessionTitle>());
  const updateTitle = useCallback((title: SessionTitle) => {
    setTitles((previous) => {
      const old = previous.get(title.sessionId);
      if (old && old.timelineSeq > title.timelineSeq) return previous;
      return new Map(previous).set(title.sessionId, title);
    });
  }, []);
  const rows = useMemo(
    () =>
      list.rows.map((row) => {
        const title = titles.get(row.sessionId);
        return title && title.timelineSeq >= row.timelineSeq && title.name !== row.name
          ? { ...row, name: title.name }
          : row;
      }),
    [list.rows, titles],
  );
  return { ...list, rows, updateTitle };
}
