import { canRetryPreview, PREVIEW_BUILD_MS, PREVIEW_RETRIES, previewRead } from './previewRecovery';
import { data, errorMessage, id } from './api';
import type { FileInfo, Target } from './types';

export type SessionPreviewSummary = {
  previewId: string;
  status: string;
  target: Target;
  entryPath: string;
  fileRevision: number;
  validatedFileRevision?: number;
  waitingForFile?: string;
  localRebuildRequired?: boolean;
  error?: { message: string; code?: string; file?: string; module?: string } | null;
};
export type SessionPreviewState = {
  current: SessionPreviewSummary | null;
  lastReady: SessionPreviewSummary | null;
  entries: string[];
  fileRevision: number;
};

/** 文件列表顺序和报告更新不触发 ensure，源码与资源新增、删除、重命名和修订均参与。 */
export function previewFileKey(files: FileInfo[]) {
  return JSON.stringify(
    files
      .filter((file) => file.kind === 'source' || file.kind === 'asset')
      .map((file) => [file.fileId, file.path, file.revision])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  );
}

/** 只在当前构建尚未完成时跟踪，等待生成文件时继续查询任务是否结束，其余终态停止查询。 */
export function previewBuilding(state: SessionPreviewState | null) {
  return (
    !!state?.current &&
    ['queued', 'building', 'pending', 'running', 'waiting_files'].includes(state.current.status)
  );
}

/** 对齐后端推荐入口规则，组件 index 不参与页面歧义判断。 */
function preferredPreviewEntry(entries: string[]) {
  const pages = entries.filter((entry) =>
    /^(?:src\/)?pages\/[^/]+\/index\.(?:tsx|jsx)$/i.test(entry),
  );
  if (pages.length === 1) return pages[0];
  if (pages.length > 1) return '';
  const conventional = [
    'src/App.tsx',
    'src/App.jsx',
    'App.tsx',
    'App.jsx',
    'src/index.tsx',
    'index.tsx',
  ].filter((entry) => entries.includes(entry));
  return conventional.length === 1 ? conventional[0] : entries.length === 1 ? entries[0] : '';
}

/** 文件变更合并 ensure，SSE 先查状态，仅在本机缺缓存时补建；所有旧请求均隔离，不回写过期响应。 */
export function watchSessionPreview({
  sessionId,
  entryPath,
  onState,
  onError,
  request = data,
  schedule = setTimeout,
  unschedule = clearTimeout,
}: {
  sessionId: string;
  entryPath: string;
  onState: (state: SessionPreviewState) => void;
  onError: (message: string) => void;
  request?: typeof data;
  schedule?: typeof setTimeout;
  unschedule?: typeof clearTimeout;
}) {
  const path = `/sessions/${id(sessionId)}/previews`;
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ensuring = false;
  let refreshPending = false;
  let disposed = false;
  let revision = -1;
  let latestState: SessionPreviewState | null = null;
  let lookupEntry = entryPath;
  let failures = 0;
  let buildingSince = 0;
  let rebuilding: string | undefined;
  let stopped = false;

  /** 清理待执行查询并取消网络请求，服务端幂等构建不受客户端取消影响。 */
  function cancel() {
    if (timer !== undefined) unschedule(timer);
    timer = undefined;
    controller?.abort();
    controller = undefined;
    refreshPending = false;
  }

  /** 仅接受当前文件修订，保留已有成功结果直到新页面可用。 */
  function publish(state: SessionPreviewState) {
    if (state.fileRevision < revision) return;
    if (
      !previewBuilding(state) ||
      state.current?.status === 'waiting_files' ||
      latestState?.current?.previewId !== state.current?.previewId
    )
      buildingSince = 0;
    if (!state.current?.localRebuildRequired) rebuilding = undefined;
    revision = state.fileRevision;
    latestState = state;
    onState(state);
    onError('');
  }

  /** 查询完成后才安排下一次低频跟踪，不并行、不在终态轮询。 */
  async function read(ensure: boolean, retry = false) {
    timer = undefined;
    const active = new AbortController();
    controller = active;
    let retryDelay = 0;
    const query = (url: string, init?: RequestInit) =>
      previewRead(active.signal, (signal) =>
        request<SessionPreviewState>(url, { ...init, signal }),
      );
    try {
      const entry = ensure ? entryPath : lookupEntry;
      const discovered = await query(
        path + (entry ? '?entryPath=' + encodeURIComponent(entry) : ''),
      );
      if (disposed || active.signal.aborted || discovered.fileRevision < revision) return;
      publish(discovered);
      const current = discovered.current;
      // GET 只报告本机缓存缺失。每次缺失只补发一次幂等创建，后续通知仍只查询。
      const missing = current?.localRebuildRequired && current.previewId !== rebuilding;
      if (ensure || missing) {
        const candidate =
          entryPath ||
          current?.entryPath ||
          discovered.lastReady?.entryPath ||
          preferredPreviewEntry(discovered.entries);
        lookupEntry = discovered.entries.includes(candidate) ? candidate : '';
        const valid =
          current?.status === 'ready' &&
          current.entryPath === lookupEntry &&
          (current.validatedFileRevision ?? current.fileRevision) === discovered.fileRevision;
        if (lookupEntry && !valid) {
          const state = await query(path, {
            method: 'POST',
            body: JSON.stringify({ entryPath: lookupEntry, ...(retry ? { retry: true } : {}) }),
          });
          if (disposed || active.signal.aborted) return;
          if (state.current?.localRebuildRequired) rebuilding = state.current.previewId;
          publish(state);
        }
      }
      failures = 0;
    } catch (reason) {
      if (disposed || active.signal.aborted) return;
      if (
        (ensure || previewBuilding(latestState)) &&
        canRetryPreview(reason) &&
        failures < PREVIEW_RETRIES
      )
        retryDelay = 1000 * 2 ** failures++;
      else {
        stopped = true;
        onError(errorMessage(reason));
      }
    } finally {
      if (!disposed && !active.signal.aborted && controller === active) {
        controller = undefined;
        ensuring = false;
        if (previewBuilding(latestState) && latestState?.current?.status !== 'waiting_files') {
          buildingSince ||= Date.now();
          if (Date.now() - buildingSince >= PREVIEW_BUILD_MS) {
            stopped = true;
            onError('预览构建等待超时，请点击刷新重试');
          }
        }
        if (!stopped) {
          if (retryDelay) {
            ensuring = true;
            timer = schedule(() => void read(ensure, retry), retryDelay);
          } else if (refreshPending) {
            refreshPending = false;
            void read(false);
          } else if (previewBuilding(latestState)) {
            timer = schedule(() => void read(false), 5000);
          }
        }
      }
    }
  }

  function restart() {
    cancel();
    stopped = false;
    failures = buildingSince = 0;
    rebuilding = undefined;
    ensuring = true;
  }

  return {
    /** 新修订立即取消旧查询，稳定 800ms 后确保最新输入。 */
    ensure() {
      if (disposed) return;
      restart();
      timer = schedule(() => void read(true), 800);
    },
    /** 只有用户显式刷新才重试失败记录；自动恢复不重排失败任务。 */
    retry() {
      if (disposed) return;
      restart();
      void read(true, true);
    },
    /** 通知合并为当前请求后的纯查询，慢请求与 ensure 均不被重复通知打断。 */
    refresh() {
      if (disposed || stopped) return;
      if (ensuring || controller) {
        refreshPending = true;
        return;
      }
      cancel();
      void read(false);
    },
    /** 会话、入口切换或卸载后停止所有客户端工作。 */
    dispose() {
      disposed = true;
      cancel();
    },
  };
}
