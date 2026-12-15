import { useEffect, useId, useRef, useState } from 'react';
import { Alert, Popover, Spin, Tooltip } from 'antd';
import { useHeaderPanel } from '../components/HeaderPanels';
import Icon from '../components/Icon';
import { data, errorMessage, id, type ApiError } from './api';
import { recentSessionActor } from './recentSessionActor';
import {
  readRecentSessions,
  recentSessionsChanged,
  removeRecentSession,
  type RecentSession,
} from './recentSessionHistory';
import type { Session } from './types';
import './activeSessions.css';
import './recentSessions.css';

const targetLabel = (target: string) => (target === 'rn' ? 'React Native' : 'H5');

/** 本地快捷历史；点击时核验会话当前归属，导航统一经过草稿保护。 */
export default function RecentSessions({
  blocked,
  currentSessionId,
  onSelect,
}: {
  blocked: boolean;
  currentSessionId: string;
  onSelect: (workspaceId: string, sessionId: string) => Promise<boolean>;
}) {
  const { open, setOpen } = useHeaderPanel('recent');
  const [actor, setActor] = useState('');
  const [rows, setRows] = useState<RecentSession[]>([]);
  const [loading, setLoading] = useState(false);
  const [entering, setEntering] = useState('');
  const [error, setError] = useState('');
  const panelId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    request.current = controller;
    setActor('');
    setRows([]);
    setError('');
    setLoading(true);
    void recentSessionActor(controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return;
        if (!value) throw new Error('无法确认当前账号，请刷新后重试');
        setActor(value);
        setRows(readRecentSessions(value));
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(errorMessage(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => {
      controller.abort();
      request.current = null;
      setEntering('');
    };
  }, [open]);
  useEffect(() => {
    if (!open || !actor) return;
    const refresh = () => setRows(readRecentSessions(actor));
    window.addEventListener(recentSessionsChanged, refresh);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener(recentSessionsChanged, refresh);
      window.removeEventListener('storage', refresh);
    };
  }, [open, actor]);

  async function enter(row: RecentSession) {
    const controller = request.current;
    if (blocked || entering || !controller || !actor) return;
    setEntering(row.sessionId);
    setError('');
    try {
      const current = await data<Session>(`/sessions/${id(row.sessionId)}`, {
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (await onSelect(current.workspaceId, current.sessionId)) setOpen(false);
    } catch (reason) {
      if (controller.signal.aborted) return;
      if ([403, 404].includes((reason as ApiError).status ?? 0)) {
        removeRecentSession(actor, row.sessionId);
        setError('该会话已删除或暂时无法访问，已移除这条记录。');
      } else setError(errorMessage(reason));
    } finally {
      if (!controller.signal.aborted) setEntering('');
    }
  }

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger="click"
      placement="bottomRight"
      arrow={false}
      styles={{ container: { padding: 0 } }}
      content={
        <section
          id={panelId}
          className="active-sessions-panel"
          aria-label="最近打开的会话"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              setOpen(false);
              trigger.current?.focus();
            }
          }}
        >
          <div className="active-sessions-heading recent-sessions-heading">
            <div className="recent-sessions-title">
              <h2>
                最近打开 <span>{rows.length}</span>
              </h2>
              <Tooltip
                title="仅保留当前账号在本浏览器最近打开的20个会话"
                trigger={['hover', 'focus', 'click']}
              >
                <button type="button" className="recent-sessions-help" aria-label="最近打开说明">
                  ?
                </button>
              </Tooltip>
            </div>
            <button
              type="button"
              className="recent-sessions-clear"
              disabled={!rows.length || loading || !!entering}
              onClick={() => removeRecentSession(actor)}
            >
              清空记录
            </button>
          </div>
          {error && <Alert type="info" title={error} />}
          {loading && (
            <div className="active-sessions-loading" role="status">
              <Spin size="small" /> 正在读取…
            </div>
          )}
          {!loading && !error && !rows.length && (
            <div className="active-sessions-empty">
              还没有最近打开的会话，进入一个会话后会自动记录。
            </div>
          )}
          <div className="active-sessions-list">
            {rows.map((row) => (
              <div className="recent-session-item" key={row.sessionId}>
                <button
                  type="button"
                  className="active-session-row"
                  disabled={blocked || loading || !!entering}
                  aria-current={currentSessionId === row.sessionId ? 'page' : undefined}
                  onClick={() => void enter(row)}
                >
                  <span className="active-session-copy">
                    <strong>{row.name || '未命名会话'}</strong>
                    <span className="active-session-workspace">
                      {targetLabel(row.target)} ·{' '}
                      <time dateTime={new Date(row.openedAt).toISOString()}>
                        {new Date(row.openedAt).toLocaleString('zh-CN', {
                          month: 'numeric',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </time>
                      {currentSessionId === row.sessionId ? ' · 当前会话' : ''}
                    </span>
                  </span>
                  {entering === row.sessionId ? <Spin size="small" /> : <Icon name="arrow" />}
                </button>
                <button
                  type="button"
                  className="recent-session-remove"
                  aria-label={`移除记录：${row.name || '未命名会话'}`}
                  disabled={!!entering}
                  onClick={() => removeRecentSession(actor, row.sessionId)}
                >
                  <Icon name="trash" />
                </button>
              </div>
            ))}
          </div>
        </section>
      }
    >
      <button
        ref={trigger}
        type="button"
        className="active-sessions-trigger"
        title="最近打开的会话"
        data-header-panel-trigger="recent"
        disabled={blocked}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
      >
        <Icon name="history" /> 最近打开
      </button>
    </Popover>
  );
}
