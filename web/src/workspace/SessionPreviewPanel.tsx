import PreviewScenes, { usePreviewScene } from './PreviewScenes';
import {
  canRetryPreview,
  PREVIEW_RETRIES,
  PREVIEW_BUILD_MS,
  previewRead,
  usePreviewHandoff,
} from './previewRecovery';
import PandaLoading from '../components/PandaLoading';
import PhonePreview, {
  PhonePreviewButton,
  PhonePreviewSettingsButton,
  usePhonePreview,
} from './PhonePreview';
import React, { useEffect, useRef, useState } from 'react';
import { Alert, Button, Skeleton, Tooltip } from 'antd';
import Icon from '../components/Icon';
import { data, errorMessage, id } from './api';
import { PreviewErrorDetails, validPreviewTicket } from './PreviewPanel';
import {
  previewBuilding,
  previewFileKey,
  watchSessionPreview,
  type SessionPreviewState,
  type SessionPreviewSummary,
} from './sessionPreview';

import PreviewInspector, {
  PreviewInspectorButton,
  PreviewInspectorToggle,
  usePreviewInspector,
} from './PreviewInspector';

import type { FileInfo } from './types';
import type { InspectorSourceRequest, PreviewDiagnosticsRenderer } from './PreviewInspector';

type Frame = { url: string; expiresAt: string; preview: SessionPreviewSummary };
type SessionFrame = Frame & { sessionId: string };

/** 双缓冲保留旧 iframe 节点，新票据页面完成加载后才交接。 */
export function SessionPreviewFrames({
  shown,
  incoming,
  width,
  onReady,
  inspectorRef,
  incomingRef,
}: {
  shown: Frame | null;
  incoming: Frame | null;
  width: string | number;
  onReady: (frame: Frame) => void;
  inspectorRef?: React.Ref<HTMLIFrameElement>;
  incomingRef?: React.Ref<HTMLIFrameElement>;
}) {
  return (
    <div className="session-preview-frames">
      {[shown, incoming]
        .filter(
          (frame, index, frames): frame is Frame =>
            !!frame && (index === 0 || frame.url !== frames[0]?.url),
        )
        .map((frame) => (
          <iframe
            key={frame.url}
            ref={frame.url === shown?.url ? inspectorRef : incomingRef}
            title={frame.url === shown?.url ? '当前会话浏览器预览' : '正在加载新版预览'}
            className={frame.url === shown?.url ? '' : 'session-preview-incoming'}
            aria-hidden={frame.url !== shown?.url}
            tabIndex={frame.url === shown?.url ? 0 : -1}
            src={frame.url}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            style={{ width: width === 'auto' ? '100%' : width }}
            onLoad={() => {
              if (frame.url === incoming?.url) {
                onReady(frame);
              }
            }}
          />
        ))}
    </div>
  );
}

/** 显式恢复固定批次，只读跟踪本机重建；切换会话或修订后忽略旧响应。 */
function RestorePreview({ previewId, onReady }: { previewId: string; onReady: () => void }) {
  const request = useRef<AbortController | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [failure, setFailure] = useState('');
  useEffect(() => () => request.current?.abort(), []);

  async function restore() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setFailure('');
    setRestoring(true);
    const url = `/previews/${id(previewId)}`;
    try {
      const read = (path: string, init?: RequestInit) =>
        previewRead(controller.signal, (signal) =>
          data<SessionPreviewSummary>(path, { ...init, signal }),
        );
      let result = await read(url + '/restore', { method: 'POST', body: '{}' });
      const deadline = Date.now() + PREVIEW_BUILD_MS;
      while (result.localRebuildRequired && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        controller.signal.throwIfAborted();
        result = await read(url);
      }
      controller.signal.throwIfAborted();
      if (result.status !== 'ready')
        throw new Error(result.error?.message || '预览尚未恢复，请稍后重试');
      onReady();
    } catch (reason) {
      if (!controller.signal.aborted) setFailure(errorMessage(reason));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setRestoring(false);
    }
  }
  return (
    <div>
      <Button size="small" loading={restoring} onClick={restore}>
        恢复上次成功预览
      </Button>
      {failure && <span role="alert">{failure}</span>}
    </div>
  );
}

/** 当前源码自动预览，成功页面在新 iframe 加载完成前持续保留。 */
export default function SessionPreviewPanel({
  sessionId,
  files,
  previewRevision,
  busy = false,
  active,
  tabs,
  onSceneDraft,
  onLocateSource,
  renderDiagnostics,
  repositoryChat,
  repositoryMode = !!repositoryChat,
}: {
  sessionId: string;
  files?: FileInfo[];
  previewRevision: number;
  busy?: boolean;
  active: boolean;
  tabs?: React.ReactNode;
  renderDiagnostics?: PreviewDiagnosticsRenderer;
  onSceneDraft?: (text: string) => void;
  onLocateSource?: (request: InspectorSourceRequest) => void;
  repositoryMode?: boolean;
  repositoryChat?: {
    mount: (host: HTMLDivElement | null) => void;
    reference?: (selector: string) => boolean;
  };
}) {
  const [entryPath, setEntryPath] = useState('');
  const selectedEntry = files?.some((file) => file.path === entryPath) ? entryPath : '';
  const fileKey = files ? previewFileKey(files) : undefined;
  const [state, setState] = useState<SessionPreviewState | null>(null);
  const [observedEntry, setObservedEntry] = useState<string | null>(null);
  const [queryError, setError] = useState('');
  const [frameError, setFrameError] = useState('');
  const error = queryError || frameError;
  const frameFailures = useRef(0);
  const [retry, setRetry] = useState(0);
  const [ticketRetry, setTicketRetry] = useState(0);
  const [shownFrame, setShown] = useState<SessionFrame | null>(null);
  const [incomingFrame, setIncoming] = useState<SessionFrame | null>(null);
  const shown = shownFrame?.sessionId === sessionId ? shownFrame : null;
  const scope = JSON.stringify([sessionId, selectedEntry]);
  const [sceneOpen, setSceneOpen] = useState(!repositoryMode);
  useEffect(() => {
    setSceneOpen(!repositoryMode);
  }, [sessionId, repositoryMode]);
  const width = 'auto';
  const phone = usePhonePreview(active && !!shown);
  const [chatOpen, setChatOpen] = useState(false);
  const fullChat = phone.fullscreen ? repositoryChat : undefined;
  useEffect(() => {
    if (!phone.fullscreen) setChatOpen(false);
  }, [phone.fullscreen]);
  const {
    scene,
    apply,
    clear,
    failure: sceneError,
  } = usePreviewScene(scope, shown, phone.root, active);
  const watcher = useRef<ReturnType<typeof watchSessionPreview> | null>(null);
  const currentState = observedEntry === scope ? state : null;
  const candidate =
    currentState?.current?.status === 'ready' ? currentState.current : currentState?.lastReady;
  const ready =
    candidate && (!selectedEntry || candidate.entryPath === selectedEntry) ? candidate : undefined;
  const incoming =
    incomingFrame?.sessionId === sessionId && incomingFrame.preview.previewId === ready?.previewId
      ? incomingFrame
      : null;
  const frameKey = JSON.stringify([scope, ready?.previewId]);
  const latestFrame = useRef({ key: frameKey, incoming });
  latestFrame.current = { key: frameKey, incoming };
  const building = previewBuilding(currentState);
  const waiting = currentState?.current?.status === 'waiting_files';
  const loading =
    !error &&
    currentState?.current?.status !== 'failed' &&
    (!currentState ||
      building ||
      !!incoming ||
      (!!ready && ready.previewId !== shown?.preview.previewId));
  const [awaitingPick, setAwaitingPick] = useState(false);
  const sceneButton = (
    <button
      type="button"
      className="pp-scene-toggle"
      aria-label="场景测试"
      title="场景测试"
      aria-expanded={sceneOpen && !!shown}
      disabled={!shown}
      onClick={() => {
        if (inspector.enabled) inspector.toggle();
        setSceneOpen((open) => !open);
      }}
    >
      <svg
        viewBox="0 0 24 24"
        width="17"
        height="17"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M9 3h6M10 3v6l-6 10q-1 2 2 2h12q3 0 2-2L14 9V3M7 14h10" />
      </svg>
      <span>场景测试</span>
      {!!scene?.query && <i />}
    </button>
  );
  const inspector = usePreviewInspector(
    `${sessionId}:${selectedEntry}:${shown?.url ?? ''}:${width}:${scene?.revision ?? 0}`,
    active,
    !shown || (loading && !waiting),
  );

  // 首次点选先预留审查宽度，关闭浮窗后保留连续点选能力。
  useEffect(() => {
    if (!inspector.enabled || inspector.mode === 'pinned') setAwaitingPick(false);
  }, [inspector.enabled, inspector.mode]);
  useEffect(() => {
    const watch = watchSessionPreview({
      sessionId,
      entryPath: selectedEntry,
      onState: (value) => {
        setState(value);
        setObservedEntry(scope);
      },
      onError: setError,
    });
    watcher.current = watch;
    return () => watch.dispose();
  }, [sessionId, selectedEntry]);

  useEffect(() => {
    if (fileKey !== undefined) watcher.current?.ensure();
  }, [sessionId, selectedEntry, fileKey]);

  useEffect(() => {
    if (retry) watcher.current?.retry();
  }, [retry]);

  useEffect(() => {
    if (previewRevision) watcher.current?.refresh();
  }, [previewRevision]);

  useEffect(() => {
    frameFailures.current = 0;
    setFrameError('');
  }, [frameKey]);

  const handoff = usePreviewHandoff(
    incoming?.url,
    () => {
      if (!incoming || incoming !== latestFrame.current.incoming) return;
      frameFailures.current = 0;
      setShown(incoming);
      setIncoming(null);
    },
    () => {
      setIncoming(null);
      if (++frameFailures.current <= PREVIEW_RETRIES) setTicketRetry((value) => value + 1);
      else setFrameError('预览页面加载超时，请点击刷新重试');
    },
    () => {
      if (!incoming || incoming !== latestFrame.current.incoming) return;
      setIncoming(null);
      if (++frameFailures.current === 1) setTicketRetry((value) => value + 1);
      else setFrameError('预览链接已失效，请刷新预览或检查会话权限');
    },
  );

  useEffect(() => {
    if (!ready || frameError) return;
    // 内容回退可命中较早的 previewId；当前监视器与 frameKey 已隔离迟到的响应。
    const controller = new AbortController();
    let renewal: ReturnType<typeof setTimeout>;
    let failures = 0;
    const current = () => !controller.signal.aborted && latestFrame.current.key === frameKey;
    const issue = async () => {
      try {
        const ticket = await previewRead(controller.signal, (signal) =>
          data<{ url: string; expiresAt: string }>(`/previews/${id(ready.previewId)}/ticket`, {
            method: 'POST',
            body: '{}',
            signal,
          }),
        );
        if (!current()) return;
        if (!validPreviewTicket(ticket, ready.previewId, ready.target))
          throw new Error('预览票据无效或已到期');
        if (ticket.url === shown?.url) {
          setShown({ ...ticket, preview: ready, sessionId });
          setIncoming(null);
        } else setIncoming({ ...ticket, preview: ready, sessionId });
        renewal = setTimeout(
          () => setTicketRetry((value) => value + 1),
          Math.max(1000, (Date.parse(ticket.expiresAt) - Date.now()) * 0.8),
        );
      } catch (reason) {
        if (!current()) return;
        const miss = (reason as { status?: number })?.status === 409;
        if (failures < PREVIEW_RETRIES && (miss || canRetryPreview(reason))) {
          if (miss) watcher.current?.refresh();
          renewal = setTimeout(issue, 1000 * 2 ** failures++);
        } else {
          if ([401, 403, 404].includes((reason as { status?: number })?.status ?? 0))
            setShown(null);
          setFrameError(errorMessage(reason));
        }
      }
    };
    void issue();
    return () => {
      controller.abort();
      clearTimeout(renewal);
      setIncoming(null);
    };
  }, [frameKey, ticketRetry, frameError]);

  /** 丢弃当前面板的内存帧和票据。网关响应为 no-store，无需访问工作台共享存储。 */
  function resetFrame() {
    if (!shown || loading || ready?.previewId !== shown.preview.previewId) return;
    frameFailures.current = 0;
    setFrameError('');
    setShown(null);
    setIncoming(null);
    setTicketRetry((value) => value + 1);
  }

  const entrySelector = !!state && (state.entries.length > 1 || !!selectedEntry) && (
    <label className="session-entry-select">
      页面入口
      <select
        aria-label="当前会话预览入口"
        value={selectedEntry || state.current?.entryPath || ''}
        onChange={(event) => {
          setError('');
          clear();
          setEntryPath(event.target.value);
        }}
      >
        <option value="">请选择页面入口</option>
        {state.entries.map((entry) => (
          <option key={entry} value={entry}>
            {entry}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <>
      <div className="session-files-tabs">
        {tabs}
        {active && (
          <div
            className="session-preview-toolbar preview-actions"
            role="group"
            aria-label="运行预览操作"
          >
            {ready?.target === 'rn' && (
              <Tooltip
                title="RN Web 兼容预览，实际效果以原生端为准。"
                trigger={['hover', 'focus', 'click']}
              >
                <Button
                  className="session-preview-info"
                  type="text"
                  size="small"
                  shape="circle"
                  aria-label="RN Web 预览说明"
                  icon={<Icon name="info" />}
                />
              </Tooltip>
            )}
            {!phone.fullscreen && entrySelector}
            <Button
              title="刷新"
              icon={<Icon name="refresh" />}
              size="small"
              onClick={() => {
                frameFailures.current = 0;
                setFrameError('');
                setError('');
                setRetry((value) => value + 1);
                setTicketRetry((value) => value + 1);
              }}
            >
              刷新
            </Button>
            <PreviewInspectorButton
              inspector={{
                ...inspector,
                toggle: () => {
                  setSceneOpen(false);
                  setAwaitingPick(!inspector.enabled);
                  inspector.toggle();
                },
              }}
              renderDiagnostics={renderDiagnostics}
            />
            {!phone.fullscreen && sceneButton}
            <PhonePreviewSettingsButton preview={phone} />
            <PhonePreviewButton preview={phone} />
          </div>
        )}
      </div>
      <section className="session-preview" aria-label="当前会话运行预览" hidden={!active}>
        <div className="session-preview-body" aria-busy={loading}>
          {sceneError && <Alert type="warning" title={sceneError} />}
          {error && <Alert type="error" showIcon title={error} />}
          {waiting && (
            <Alert
              type="info"
              showIcon
              title="等待生成文件保存，保存后将自动更新预览"
              description={currentState?.current?.waitingForFile}
            />
          )}
          {currentState?.current?.status === 'failed' &&
            (currentState.current.error?.code === 'MODULE_NOT_FOUND' ? (
              <details key={scope} className="session-preview-dependency">
                <summary>
                  {busy ? '预览暂缺依赖，文件更新后自动重试' : '预览缺少依赖，查看详情'}
                </summary>
                <div>{currentState.current.error.message}</div>
                <PreviewErrorDetails error={currentState.current.error} />
              </details>
            ) : (
              <Alert
                type="error"
                showIcon
                title={
                  currentState.current.error?.message || '预览构建失败，后续文件更新将自动重试'
                }
                description={<PreviewErrorDetails error={currentState.current.error} />}
              />
            ))}
          {repositoryMode &&
            currentState?.current?.status === 'failed' &&
            currentState.restorePreviewId &&
            (shown?.preview.previewId === currentState.restorePreviewId &&
            ready?.previewId === currentState.restorePreviewId &&
            !frameError ? (
              <span role="status">正在显示上次成功预览</span>
            ) : (
              <RestorePreview
                key={JSON.stringify([
                  scope,
                  currentState.fileRevision,
                  currentState.restorePreviewId,
                ])}
                previewId={currentState.restorePreviewId}
                onReady={() => {
                  setFrameError('');
                  watcher.current?.refresh();
                  if (ready?.previewId === currentState.restorePreviewId)
                    setTicketRetry((value) => value + 1);
                }}
              />
            ))}
          {!shown &&
            !error &&
            !waiting &&
            currentState?.current?.status !== 'failed' &&
            (loading ? (
              <div className="session-preview-loading" role="status" aria-live="polite">
                <div className="session-preview-loading-heading">
                  <PandaLoading size={96} />
                  <span>
                    {waiting ? '等待文件保存…' : building ? '正在构建预览…' : '正在加载预览…'}
                  </span>
                </div>
                {!!ready && (
                  <div className="session-preview-loading-skeleton">
                    <Skeleton active title paragraph={{ rows: 4 }} />
                  </div>
                )}
              </div>
            ) : (
              <div className="session-preview-empty" role="status">
                {state?.entries.length ? '选择页面入口' : '暂无预览'}
              </div>
            ))}
          <PreviewInspector
            inspector={inspector}
            onLocateSource={onLocateSource}
            portalRoot={phone.fullscreen ? phone.root.current : null}
            onReference={
              fullChat?.reference
                ? (selector) => {
                    if (fullChat.reference?.(selector)) {
                      inspector.toggle();
                      setChatOpen(true);
                    }
                  }
                : undefined
            }
          />
          <PhonePreview
            preview={phone}
            inspecting={inspector.enabled && (awaitingPick || inspector.mode === 'pinned')}
            settingsMode="popover"
            scenePanel={
              sceneOpen &&
              shown && (
                <PreviewScenes
                  key={shown.preview.previewId}
                  previewId={shown.preview.previewId}
                  entryPath={shown.preview.entryPath}
                  query={scene && scene.entryPath === shown.preview.entryPath ? scene.query : ''}
                  frameRoot={phone.root}
                  onClose={() => setSceneOpen(false)}
                  onDraft={onSceneDraft}
                  onApply={apply}
                />
              )
            }
            onResetFrame={
              shown && ready?.previewId === shown.preview.previewId && !loading && !error
                ? resetFrame
                : undefined
            }
            toolbarStart={
              phone.fullscreen && (
                <>
                  {fullChat && (
                    <Button
                      size="small"
                      aria-expanded={chatOpen}
                      onClick={() => setChatOpen(!chatOpen)}
                      icon={<Icon name="chat" />}
                    >
                      {chatOpen ? '收起对话' : '对话'}
                    </Button>
                  )}
                  {entrySelector}
                  {sceneButton}
                  <PreviewInspectorToggle inspector={inspector} />
                </>
              )
            }
            sidebar={
              fullChat &&
              chatOpen && <div className="repository-preview-chat" ref={fullChat.mount} />
            }
            loading={
              shown && loading && !waiting
                ? {
                    title: building ? '正在构建预览…' : '正在切换页面…',
                    entryPath: selectedEntry || ready?.entryPath,
                  }
                : undefined
            }
          >
            <SessionPreviewFrames
              inspectorRef={inspector.frameRef}
              shown={shown}
              incoming={incoming}
              width={width}
              incomingRef={handoff.frame}
              onReady={(frame) => {
                if (frame === latestFrame.current.incoming) handoff.onLoad();
              }}
            />
          </PhonePreview>
        </div>
      </section>
    </>
  );
}
