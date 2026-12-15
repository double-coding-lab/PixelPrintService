import type { Session } from './types';

export type RecentSession = Pick<Session, 'sessionId' | 'workspaceId' | 'name' | 'target'> & {
  openedAt: number;
};
export const recentSessionsChanged = 'pixelprint:recent-sessions';
const pending = new Set<string>();
const prefix = 'pixelprint.recent-sessions.v1:';
const memory = new Map<string, RecentSession[]>();
const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,199}$/.test(value);

/** 仅投影显示元数据；损坏或超大缓存不进入界面，始终按账号划分。 */
export function readRecentSessions(actor: string): RecentSession[] {
  if (!actor) return [];
  if (pending.has(actor)) return memory.get(actor) ?? [];
  try {
    const raw = localStorage.getItem(prefix + encodeURIComponent(actor));
    if (raw === null) return memory.get(actor) ?? [];
    if (raw.length > 65536) return [];
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    return value
      .slice(0, 200)
      .flatMap((row) => {
        if (
          !row ||
          !validId(row.sessionId) ||
          !validId(row.workspaceId) ||
          typeof row.name !== 'string' ||
          !['h5', 'rn'].includes(row.target) ||
          !Number.isSafeInteger(row.openedAt) ||
          row.openedAt <= 0 ||
          row.openedAt > Date.now() + 300000 ||
          seen.has(row.sessionId)
        )
          return [];
        seen.add(row.sessionId);
        return [
          {
            sessionId: row.sessionId,
            workspaceId: row.workspaceId,
            name: row.name.slice(0, 200),
            target: row.target,
            openedAt: row.openedAt,
          } as RecentSession,
        ];
      })
      .sort((a, b) => b.openedAt - a.openedAt)
      .slice(0, 20);
  } catch {
    return memory.get(actor) ?? [];
  }
}

/** 存储不可用时本页退化为内存记录，不阻止用户正常打开会话。 */
function save(actor: string, rows: RecentSession[]) {
  if (!actor) return;
  memory.set(actor, rows);
  try {
    localStorage.setItem(prefix + encodeURIComponent(actor), JSON.stringify(rows));
    pending.delete(actor);
  } catch {
    pending.add(actor);
  }
  window.dispatchEvent(new Event(recentSessionsChanged));
}

/** 仅由已通过鉴权的会话读取结果记录，不保存设计稿、正文或凭据。 */
export function rememberSession(
  actor: string,
  session: Pick<RecentSession, 'sessionId' | 'workspaceId' | 'name' | 'target'>,
  now = Date.now(),
) {
  if (!actor || !validId(session.sessionId) || !validId(session.workspaceId)) return;
  save(
    actor,
    [
      {
        sessionId: session.sessionId,
        workspaceId: session.workspaceId,
        name: session.name.slice(0, 200),
        target: session.target,
        openedAt: now,
      },
      ...readRecentSessions(actor).filter((row) => row.sessionId !== session.sessionId),
    ].slice(0, 20),
  );
}

/** 清理只影响本人本浏览器的快捷记录，不删除服务器会话。 */
export function removeRecentSession(actor: string, sessionId?: string) {
  save(
    actor,
    sessionId ? readRecentSessions(actor).filter((row) => row.sessionId !== sessionId) : [],
  );
}

/** 改名只更新已有记录，不改变打开时间、排序或恢复已清除的记录。 */
export function renameRecentSession(
  actor: string,
  sessionId: string,
  workspaceId: string,
  name: string,
) {
  const rows = readRecentSessions(actor);
  const row = rows.find((item) => item.sessionId === sessionId && item.workspaceId === workspaceId);
  if (!row || row.name === name) return;
  save(
    actor,
    rows.map((item) => (item === row ? { ...item, name: name.slice(0, 200) } : item)),
  );
}
