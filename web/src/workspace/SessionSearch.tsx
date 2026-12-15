import { useEffect, useId, useRef, useState } from 'react';
import { Alert, Popover, Spin } from 'antd';
import Icon from '../components/Icon';
import { useHeaderPanel } from '../components/HeaderPanels';
import { data, errorMessage, id, page as readPage } from './api';
import type { ActiveSessionSummary } from '../../../shared/activeSessions';
import type { Session } from './types';
const targetLabel = (target: string) => (target === 'rn' ? 'React Native' : 'H5');
import './activeSessions.css';
import './sessionSearch.css';

type Result = Pick<
  ActiveSessionSummary,
  'sessionId' | 'workspaceId' | 'name' | 'workspaceName' | 'target'
>;
const empty = { key: '', rows: [] as Result[], total: 0, loading: false, error: '' };

/** Search only permitted session metadata; all navigation retains the app's draft and busy guards. */
export default function SessionSearch({
  blocked,
  currentSessionId,
  onSelect,
}: {
  blocked: boolean;
  currentSessionId: string;
  onSelect: (workspaceId: string, sessionId: string) => Promise<boolean>;
}) {
  const { open, setOpen } = useHeaderPanel('session-search');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState(empty);
  const [entering, setEntering] = useState('');
  const [entryError, setEntryError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | null>(null);
  const panelId = useId();
  const keyword = search.trim();
  const key = JSON.stringify([keyword, page]);
  const current = state.key === key;
  const loading = !!keyword && (!current || state.loading);
  const rows = current ? state.rows : [];
  const total = current ? state.total : 0;
  const error = entryError || (current ? state.error : '');

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (
        !(event.ctrlKey || event.metaKey) ||
        event.key.toLowerCase() !== 'k' ||
        event.altKey ||
        event.isComposing ||
        document.querySelector('[role="dialog"],.monaco-editor:focus-within')
      )
        return;
      if (!trigger.current || trigger.current.disabled) return;
      event.preventDefault();
      if (open) {
        input.current?.focus();
        input.current?.select();
      } else setOpen(true);
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [open, setOpen]);
  useEffect(() => {
    if (!open) return;
    input.current?.focus();
    const controller = new AbortController();
    request.current = controller;
    setEntryError('');
    setEntering('');
    setState({ ...empty, key, loading: !!keyword });
    // Debounce input and abort old searches immediately, including when the panel closes.
    const timer = keyword
      ? window.setTimeout(() => {
          void readPage<Result>(
            `/sessions?q=${encodeURIComponent(keyword)}&page=${page}&pageSize=20`,
            controller.signal,
          ).then(
            (result) => {
              if (!controller.signal.aborted)
                setState({ ...result, key, loading: false, error: '' });
            },
            (reason) => {
              if (!controller.signal.aborted)
                setState({ ...empty, key, error: errorMessage(reason) });
            },
          );
        }, 250)
      : undefined;
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      if (request.current === controller) request.current = null;
    };
  }, [open, key, keyword, page, retry]);

  /** Recheck access and current workspace before invoking the shared guarded navigation. */
  async function enter(row: Result) {
    const controller = request.current;
    if (blocked || loading || entering || !controller) return;
    setEntering(row.sessionId);
    setEntryError('');
    try {
      const session = await data<Session>(`/sessions/${id(row.sessionId)}`, {
        signal: controller.signal,
      });
      if (!controller.signal.aborted && (await onSelect(session.workspaceId, session.sessionId)))
        setOpen(false);
    } catch (reason) {
      if (!controller.signal.aborted) setEntryError(errorMessage(reason));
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
          className="active-sessions-panel session-search-panel"
          aria-label="搜索会话"
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              const options = Array.from(
                event.currentTarget.querySelectorAll<HTMLButtonElement>(
                  '.active-session-row:not(:disabled)',
                ),
              );
              if (!options.length) return;
              const index = options.findIndex((el) => el === event.target);
              if (index < 0 && event.target !== input.current) return;
              event.preventDefault();
              const next = index + (event.key === 'ArrowDown' ? 1 : -1);
              if (next < 0 || next >= options.length) input.current?.focus();
              else options[next].focus();
            }
            if (
              event.key === 'Enter' &&
              event.target === input.current &&
              rows.length &&
              !blocked &&
              !loading &&
              !entering
            ) {
              event.preventDefault();
              void enter(rows[0]);
            }
            if (event.key === 'Escape') {
              setOpen(false);
              trigger.current?.focus();
            }
          }}
        >
          <div className="active-sessions-heading">
            <h2>搜索会话</h2>
          </div>
          <label className="session-search-input">
            <Icon name="search" />
            <input
              ref={input}
              type="search"
              aria-label="会话名称关键词"
              placeholder="输入会话名称"
              aria-keyshortcuts="ArrowDown Enter"
              maxLength={100}
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
                setPage(1);
                setEntryError('');
              }}
            />
          </label>
          <div className="session-search-summary">
            全部有权限的工作区{keyword && !loading && !error ? ` · ${total} 个结果` : ''}
          </div>
          {error && (
            <Alert
              type="error"
              showIcon
              title={error}
              action={
                <button type="button" onClick={() => setRetry((n) => n + 1)}>
                  重试
                </button>
              }
            />
          )}
          {loading && (
            <div className="active-sessions-loading" role="status">
              <Spin size="small" /> 正在搜索…
            </div>
          )}
          {!keyword && <div className="active-sessions-empty">输入名称，查找所有会话</div>}
          {keyword && !loading && !error && !rows.length && (
            <div className="active-sessions-empty">没有找到匹配的会话</div>
          )}
          <div className="active-sessions-list">
            {rows.map((row) => (
              <button
                type="button"
                key={row.sessionId}
                className="active-session-row"
                disabled={blocked || loading || !!entering}
                aria-current={currentSessionId === row.sessionId ? 'page' : undefined}
                onClick={() => void enter(row)}
              >
                <span className="active-session-copy">
                  <strong>{row.name || '未命名会话'}</strong>
                  <span className="active-session-workspace">
                    {row.workspaceName} · {targetLabel(row.target)}
                  </span>
                </span>
                {entering === row.sessionId ? <Spin size="small" /> : <Icon name="arrow" />}
              </button>
            ))}
          </div>
          {keyword && !error && total > 20 && (
            <div className="active-sessions-pagination">
              <button
                type="button"
                disabled={loading || !!entering || page <= 1}
                onClick={() => setPage((n) => n - 1)}
              >
                上一页
              </button>
              <span>
                {page} / {Math.ceil(total / 20)}
              </span>
              <button
                type="button"
                disabled={loading || !!entering || page * 20 >= total}
                onClick={() => setPage((n) => n + 1)}
              >
                下一页
              </button>
            </div>
          )}
        </section>
      }
    >
      <button
        ref={trigger}
        type="button"
        className="active-sessions-trigger"
        title="搜索会话 (⌘ / Ctrl + K)"
        aria-keyshortcuts="Control+k Meta+k"
        data-header-panel-trigger="session-search"
        disabled={blocked}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
      >
        <Icon name="search" />
        搜索会话
      </button>
    </Popover>
  );
}
