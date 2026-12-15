import React, { useState, useEffect, useRef } from 'react';
import { Alert, Empty, Pagination, Skeleton } from 'antd';
import { PUBLIC_TEAM_ID, PUBLIC_TEAM_NAME } from '../../../src/shared/publicTeam';
import type { ActiveSessionSummary } from '../../../shared/activeSessions';
import Icon from '../components/Icon';
import AccountMenu from './AccountMenu';
import CredentialSettings from './CredentialSettings';
import ModelCredentialSettings from './ModelCredentialSettings';
import { recentSessionActor } from './recentSessionActor';

import TeamSettings, { useTeams } from './TeamSettings';
import ActiveSessions from './ActiveSessions';
import RecentSessions from './RecentSessions';
import WorkspaceHome from './WorkspaceHome';
import WorkspaceSwitcher from './WorkspaceSwitcher';
import { data, page, id, errorMessage, type ApiError } from './api';
import { designReferenceFiles, imageUrl } from './DesignReferencePanel';
import {
  readRecentSessions,
  recentSessionsChanged,
  removeRecentSession,
  type RecentSession,
} from './recentSessionHistory';
import type { FileList, WorkspaceScope, Session } from './types';
import SessionPeople from './SessionPeople';
import { coverInset } from './coverInsets';
import './workbench.css';

type Row = Omit<ActiveSessionSummary, 'status' | 'runId'> & {
  status: string;
  createdUserId?: string;
  creatorName?: string;
  collaboratorUserIds?: string[];
};
type Props = {
  page: 'home' | 'detail' | 'works' | 'plaza' | 'rules';
  children: (backLabel: string) => React.ReactNode;
  busy: boolean;
  onBusy: (busy: boolean) => void;
  onHome: React.MouseEventHandler<HTMLAnchorElement>;
  onSelect: (workspace: string, session?: string) => Promise<boolean>;
  onCreate: (workspace: string) => void;
  onWorks: () => void;
  onPlaza: () => void;
  onRules: () => void;
};
const labels: Record<string, string> = {
  idle: '未开始',
  queued: '排队中',
  running: '执行中',
  waiting_input: '等待回答',
  stopping: '停止中',
  completed: '已完成',
  succeeded: '已完成',
  interrupted: '已中断',
  failed: '失败',
  cancelled: '已取消',
  canceled: '已取消',
  paused: '已暂停',
};
const targets = { h5: 'H5', rn: 'RN' };

function time(value: string | number | null) {
  if (!value) return '—';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '—';
  const now = new Date(),
    yesterday = new Date();
  yesterday.setDate(now.getDate() - 1);
  const day =
    date.toDateString() === now.toDateString()
      ? '今天'
      : date.toDateString() === yesterday.toDateString()
        ? '昨天'
        : date.toLocaleDateString('zh-CN', {
            month: 'numeric',
            day: 'numeric',
            ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
          });
  return (
    day +
    ' ' +
    date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  );
}

/** 仅加载进入可视区域的封面，不触发预览重建。 */
function Cover({ row }: { row: RecentSession }) {
  const box = useRef<HTMLSpanElement>(null);
  const [plain, setPlain] = useState(false);
  const [inset, setInset] = useState(0);
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((item) => item.isIntersecting)) return;
      observer.disconnect();
      void data<FileList>('/sessions/' + id(row.sessionId) + '/files', {
        signal: controller.signal,
      })
        .then((list) => {
          if (!controller.signal.aborted)
            setSrc(imageUrl(designReferenceFiles(list.files)[0]?.url));
        })
        .catch(() => {
          /* A session can exist without an exported reference. */
        });
    });
    observer.observe(box.current!);
    return () => {
      observer.disconnect();
      controller.abort();
    };
  }, [row.sessionId]);
  return (
    <span ref={box} className="wb-cover" aria-hidden="true">
      {src ? (
        <>
          <img className="wb-backdrop" src={src} alt="" />
          <span className="wb-screen">
            <img
              key={String(plain)}
              crossOrigin={plain ? undefined : 'anonymous'}
              src={src}
              alt=""
              style={{ width: 100 / (1 - 2 * inset) + '%' }}
              onLoad={(event) => {
                if (!plain) setInset(coverInset(event.currentTarget));
              }}
              onError={() => (plain ? setSrc(undefined) : setPlain(true))}
            />
          </span>
        </>
      ) : (
        <span className="wb-poster">
          <span>
            <Icon name="code" /> {targets[row.target]}
          </span>
          {row.name}
        </span>
      )}
    </span>
  );
}

/** Search and paginate the full authorized set, independently of local history. */
function SessionTable({
  query,
  busy,
  enter,
}: {
  query: string;
  busy: boolean;
  enter: (row: Row) => void;
}) {
  const [number, setNumber] = useState(1);
  const [retry, setRetry] = useState(0);
  const [list, setList] = useState<{ rows: Row[]; total: number }>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setList(undefined);
    setError('');
    const timer = window.setTimeout(
      () => {
        void page<Row>(
          '/sessions?' + new URLSearchParams({ page: String(number), pageSize: '20', q: query }),
          controller.signal,
        ).then(
          (result) => {
            if (controller.signal.aborted) return;
            const last = Math.max(1, Math.ceil(result.total / 20));
            if (number > last) setNumber(last);
            else setList(result);
          },
          (reason) => {
            if (!controller.signal.aborted) setError(errorMessage(reason));
          },
        );
      },
      query ? 250 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [number, query, retry]);
  return (
    <section aria-label="全部会话">
      <div className="wb-heading">
        <h2>{query ? '搜索结果' : '全部会话'}</h2>
        <button aria-label="刷新会话" onClick={() => setRetry((n) => n + 1)}>
          <Icon name="refresh" />
        </button>
      </div>
      {error ? (
        <Alert type="error" title={error} />
      ) : !list ? (
        <Skeleton active />
      ) : !list.rows.length ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={query ? '没有匹配的会话' : '暂无会话，点击「新建会话」开始'}
        />
      ) : (
        <>
          <div className="wb-row wb-columns">
            <span>类型</span>
            <span>会话名称</span>
            <span>工作区</span>
            <span>作者 / 协作者</span>
            <span>状态</span>
            <span>更新时间</span>
          </div>
          {list.rows.map((row) => (
            <button
              key={row.sessionId}
              className="wb-row"
              disabled={busy}
              onClick={() => enter(row)}
            >
              <span>
                <b className={'wb-type ' + row.target}>
                  <Icon name="file" />
                  {targets[row.target]}
                </b>
              </span>
              <strong title={row.name}>{row.name}</strong>
              <span title={row.workspaceName}>
                <Icon name="folder" />
                {row.workspaceName}
              </span>
              <SessionPeople {...row} />
              <span>{labels[row.status] ?? '—'}</span>
              <span>{time(row.updatedAt)}</span>
              <Icon name="arrow" />
            </button>
          ))}
          {list.total > 20 && (
            <Pagination
              current={number}
              total={list.total}
              pageSize={20}
              showSizeChanger={false}
              onChange={setNumber}
            />
          )}
        </>
      )}
    </section>
  );
}

export default function Workbench({
  page,
  children,
  busy,
  onBusy,
  onHome,
  onSelect,
  onCreate,
  onWorks,
  onPlaza,
  onRules,
}: Props) {
  const directory = useTeams();
  const [folders, setFolders] = useState(false);
  const [query, setQuery] = useState('');
  const [actor, setActor] = useState('');

  const [recent, setRecent] = useState<RecentSession[]>([]);
  const [error, setError] = useState('');
  const [opening, setOpening] = useState(false);
  const keyword = query.trim();
  const strip = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: true, end: true });
  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    const measure = () =>
      setEdges({
        start: el.scrollLeft <= 1,
        end: el.scrollLeft + el.clientWidth >= el.scrollWidth - 1,
      });
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    el.addEventListener('scroll', measure);
    measure();
    return () => {
      observer.disconnect();
      el.removeEventListener('scroll', measure);
    };
  }, [recent, folders, keyword, page]);
  function slide(direction: number) {
    const el = strip.current;
    if (el)
      el.scrollBy({
        left: direction * (el.clientWidth + parseFloat(getComputedStyle(el).columnGap)),
        behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
      });
  }
  const search = useRef<HTMLInputElement>(null);
  const entry = useRef<AbortController | null>(null);

  useEffect(() => {
    if (page !== 'home') return;
    const controller = new AbortController();
    void recentSessionActor(controller.signal)
      .then((user) => {
        if (user && !controller.signal.aborted) setActor(user);
      })
      .catch(() => {});
    const shortcut = (e: KeyboardEvent) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        e.key.toLowerCase() === 'k' &&
        !document.querySelector('[role="dialog"]')
      ) {
        e.preventDefault();
        search.current?.focus();
        search.current?.select();
      }
    };
    window.addEventListener('keydown', shortcut);
    return () => {
      controller.abort();
      entry.current?.abort();
      window.removeEventListener('keydown', shortcut);
    };
  }, [page]);
  useEffect(() => {
    if (!actor) return;
    const update = () => setRecent(readRecentSessions(actor).slice(0, 10));
    update();
    window.addEventListener('storage', update);
    window.addEventListener(recentSessionsChanged, update);
    return () => {
      window.removeEventListener('storage', update);
      window.removeEventListener(recentSessionsChanged, update);
    };
  }, [actor]);
  async function enter(row: RecentSession | Row) {
    if (busy || entry.current) return;
    const controller = new AbortController();
    entry.current = controller;
    setOpening(true);
    setError('');
    try {
      const fresh = await data<Session>('/sessions/' + id(row.sessionId), {
        signal: controller.signal,
      });
      if (!controller.signal.aborted) await onSelect(fresh.workspaceId, fresh.sessionId);
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (actor && [403, 404].includes((reason as ApiError).status ?? 0))
        removeRecentSession(actor, row.sessionId);
      setError(errorMessage(reason));
    } finally {
      entry.current = null;
      if (!controller.signal.aborted) setOpening(false);
    }
  }
  async function show(scope?: WorkspaceScope) {
    if (page !== 'home' && !(await onSelect(''))) return;
    setQuery('');
    setError('');
    setFolders(scope !== undefined);
    directory.setWorkspaceScope(scope ?? 'all');
  }
  const detail = page === 'detail';

  const spaces: [WorkspaceScope, string][] = [
    ['personal', '个人空间'],
    ...directory.teams.map((t): [WorkspaceScope, string] => [
      ('team:' + t.teamId) as WorkspaceScope,
      t.teamId === PUBLIC_TEAM_ID ? PUBLIC_TEAM_NAME : t.name,
    ]),
  ];
  const blocked = busy || opening;
  const shortcuts = { blocked, currentSessionId: '', onSelect };
  return (
    <main className={detail ? 'wb wb-collapsed' : 'wb'}>
      <aside
        key={detail ? 'overlay' : 'fixed'}
        className="wb-side"
        id="workbench-navigation"
        popover={detail ? 'auto' : undefined}
      >
        <a href="/" onClick={onHome} aria-label="返回首页">
          <img
            className="wb-logo"
            width="180"
            height="45"
            src="/assets/pixelprint-logo.png"
            alt="PixelPrint"
          />
        </a>
        <nav aria-label="主导航">
          <button
            disabled={blocked}
            aria-current={detail || (page === 'home' && !folders) ? 'page' : undefined}
            onClick={() => show()}
          >
            <Icon name="home" />
            工作台
          </button>
          <button
            aria-current={page === 'works' ? 'page' : undefined}
            disabled={blocked}
            onClick={onWorks}
          >
            <Icon name="layers" />
            作品库
          </button>
          <button
            aria-current={page === 'plaza' ? 'page' : undefined}
            disabled={blocked}
            onClick={onPlaza}
          >
            <Icon name="compass" />
            广场
          </button>
          <button
            disabled={blocked}
            aria-current={page === 'rules' ? 'page' : undefined}
            onClick={onRules}
          >
            <Icon name="sliders" />
            规则
          </button>
        </nav>
        <div className="wb-spaces">
          <button
            disabled={blocked}
            onClick={() => show('all')}
            aria-current={
              page === 'home' && folders && directory.workspaceScope === 'all' ? 'page' : undefined
            }
          >
            我的工作区 <Icon name="chevron" />
          </button>
          {spaces.map(([scope, label]) => (
            <button
              key={scope}
              title={label}
              disabled={blocked}
              aria-current={
                page === 'home' && folders && directory.workspaceScope === scope
                  ? 'page'
                  : undefined
              }
              onClick={() => show(scope)}
            >
              <Icon name="folder" />
              <span>{label}</span>
            </button>
          ))}
        </div>
        {!detail && (
          <footer>
            <TeamSettings sidebar />
            <CredentialSettings />
            <ModelCredentialSettings />
          </footer>
        )}
      </aside>
      {page !== 'home' ? (
        children(folders ? '返回工作区列表' : '返回会话列表')
      ) : (
        <div className="wb-content">
          <header className="wb-tools">
            <label>
              <Icon name="search" />
              <input
                ref={search}
                type="search"
                aria-label="搜索会话"
                placeholder="搜索会话"
                value={query}
                maxLength={100}
                onChange={(e) => {
                  setFolders(false);
                  setQuery(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setQuery('');
                }}
              />
              <kbd>{/Mac/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'}</kbd>
            </label>

            <ActiveSessions {...shortcuts} />
            <AccountMenu />
          </header>
          {error && <Alert type="error" title={error} closable onClose={() => setError('')} />}
          <div className="wb-heading">
            <h1>{folders ? '我的工作区' : keyword ? '查找会话' : '最近打开'}</h1>
            {!folders && !keyword && <RecentSessions {...shortcuts} />}
            {!folders && !keyword && recent.length > 3 && (
              <div className="wb-slide">
                <button aria-label="上一组会话" disabled={edges.start} onClick={() => slide(-1)}>
                  <Icon name="arrow" />
                </button>
                <button aria-label="下一组会话" disabled={edges.end} onClick={() => slide(1)}>
                  <Icon name="arrow" />
                </button>
              </div>
            )}
            <WorkspaceSwitcher
              selected=""
              startSession
              blocked={blocked}
              onSelect={onCreate}
              onBusy={onBusy}
              onDeleted={() => {}}
            />
          </div>
          {folders ? (
            <WorkspaceHome
              disabled={blocked}
              onBusy={onBusy}
              onSelect={(w) => void onSelect(w)}
              onCreate={() => window.dispatchEvent(new Event('pixelprint:create-workspace'))}
            />
          ) : (
            <>
              {!keyword && (
                <div className="wb-recent" ref={strip}>
                  {recent.map((row) => (
                    <button key={row.sessionId} disabled={blocked} onClick={() => void enter(row)}>
                      <Cover row={row} />
                      <strong>{row.name}</strong>
                      <time>{time(row.openedAt)}</time>
                    </button>
                  ))}
                  {!recent.length && <p>打开过的会话会在这里显示。</p>}
                </div>
              )}
              <SessionTable key={keyword} query={keyword} busy={blocked} enter={enter} />
            </>
          )}
        </div>
      )}
    </main>
  );
}
