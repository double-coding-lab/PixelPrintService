import { useEffect, useId, useRef, useState } from 'react';
import { Alert, Popover, Spin, Tooltip } from 'antd';
import { useHeaderPanel } from '../components/HeaderPanels';
import Icon from '../components/Icon';
import { data, errorMessage, id, type ApiError } from './api';
import {
  useRecentSessions,
  refreshRecentSessions,
  removeRecentSession,
  type RecentSession,
} from './recentSessionHistory';
import { useSessionCover } from './useSessionCover';
import type { Session } from './types';
import './activeSessions.css';
import './recentSessions.css';

function Thumbnail({ sessionId }: { sessionId: string }) {
  const { box, src, onFailure } = useSessionCover(sessionId);
  return (
    <span ref={box} className="recent-thumb" aria-hidden="true">
      {src ? <img src={src} alt="" decoding="async" onError={onFailure} /> : <Icon name="code" />}
    </span>
  );
}

/** 服务端快捷历史；点击时核验会话当前归属，导航统一经过草稿保护。 */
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
  const { rows, loading, error: loadError } = useRecentSessions(open);
  const [entering, setEntering] = useState('');
  const [error, setError] = useState('');
  const panelId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    request.current = controller;
    setError('');
    return () => {
      controller.abort();
      request.current = null;
      setEntering('');
    };
  }, [open]);
  async function remove(sessionId?: string) {
    const current = request.current;
    if (!current || entering) return;
    setEntering(sessionId || 'clear');
    setError('');
    try {
      await removeRecentSession(sessionId);
    } catch (reason) {
      if (!current.signal.aborted) setError(errorMessage(reason));
    } finally {
      if (!current.signal.aborted) setEntering('');
    }
  }
  async function enter(row: RecentSession) {
    const controller = request.current;
    if (blocked || entering || !controller) return;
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
        refreshRecentSessions();
        setError('该会话已删除或暂时无法访问，已刷新最近记录。');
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
          className="active-sessions-panel recent-panel"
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
                title="显示当前账号最近打开的 20 个可访问会话"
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
              onClick={() => void remove()}
            >
              清空记录
            </button>
          </div>
          {(error || loadError) && <Alert type="info" title={error || loadError} />}
          {loading && (
            <div className="active-sessions-loading" role="status">
              <Spin size="small" /> 正在读取…
            </div>
          )}
          {!loading && !loadError && !error && !rows.length && (
            <div className="active-sessions-empty">
              还没有最近打开的会话，进入一个会话后会自动记录。
            </div>
          )}
          <div className="active-sessions-list">
            {rows.map((row) => (
              <div className="recent-session-item" key={row.sessionId} data-target={row.target}>
                <button
                  type="button"
                  className="active-session-row"
                  disabled={blocked || loading || !!entering}
                  aria-current={currentSessionId === row.sessionId ? 'page' : undefined}
                  onClick={() => void enter(row)}
                >
                  {open && <Thumbnail sessionId={row.sessionId} />}
                  <span className="active-session-copy">
                    <strong title={row.name}>{row.name || '未命名会话'}</strong>
                    <span className="active-session-workspace">
                      <span className="recent-kind">{{ h5: 'H5', rn: 'RN' }[row.target]}</span>
                      <time dateTime={new Date(row.openedAt).toISOString()}>
                        {new Date(row.openedAt).toLocaleString('zh-CN', {
                          month: 'numeric',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </time>
                      {currentSessionId === row.sessionId && (
                        <span className="recent-current">当前会话</span>
                      )}
                    </span>
                  </span>
                  {entering === row.sessionId && <Spin size="small" />}
                </button>
                <button
                  type="button"
                  className="recent-session-remove"
                  aria-label={`移除记录：${row.name || '未命名会话'}`}
                  disabled={!!entering}
                  onClick={() => void remove(row.sessionId)}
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
