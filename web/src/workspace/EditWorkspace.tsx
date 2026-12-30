import PageBoundary from '../components/PageBoundary';
import { updateEditFrame } from './editRefresh';
import { usePreviewHandoff } from './previewRecovery';
import PandaLoading from '../components/PandaLoading';
import PhonePreview, { PhonePreviewButton, usePhonePreview } from './PhonePreview';
import React, {
  useEffect,
  useMemo,
  useRef,
  useCallback,
  useState,
  useSyncExternalStore,
  lazy,
  Suspense,
  type Ref,
} from 'react';
import { Alert, Button, Input, Modal, Select, Segmented } from 'antd';
import EditImageResources from './EditImageResources';
import PreviewInspector, {
  PreviewInspectorButton,
  usePreviewInspector,
  type InspectorSourceRequest,
} from './PreviewInspector';
import {
  EditWorkspaceController,
  editChanges,
  editDirty,
  editNeedsExitConfirmation,
  editPreviewUrl,
  defaultWorkName,
  WORK_NAME_MAX_LENGTH,
  type EditWorkspaceOptions,
} from './editWorkspaceState';
import EditableFileTree from './EditableFileTree';
import { filterEditableFiles } from './editableFiles';
import Icon from '../components/Icon';
import FileTypeIcon from '../components/FileTypeIcon';
import GlobalSearch from './EditorSearch';
import { inspectorSearchFiles, type EditorReveal } from './globalSearch';

export type SourceSearchRequest = InspectorSourceRequest & {
  requestId: string;
};

const CodeEditor = lazy(() => import('./CodeEditor'));

/** 挂载一次对应一次全新副本，关闭后重新进入不会复用上次状态。 */
export default function EditWorkspace({
  sessionId,
  disabled = false,
  initialPath,
  onApplied,
  onSaved,
  sourceSearch,
  sourceName,
  options,
  compact,
  label = '在线编辑',
}: {
  compact?: boolean;
  label?: string;
  options?: EditWorkspaceOptions;
  sourceSearch?: SourceSearchRequest;
  sourceName?: string;
  sessionId: string;
  disabled?: boolean;
  initialPath?: string;
  onApplied: () => void;
  onSaved?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const handledSearch = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!sourceSearch || handledSearch.current === sourceSearch.requestId) return;
    handledSearch.current = sourceSearch.requestId;
    setOpen(true);
  }, [sourceSearch?.requestId]);
  return (
    <>
      <Button
        size="small"
        aria-label={label}
        title={initialPath ? '编辑 ' + initialPath : label}
        type={compact ? 'text' : 'default'}
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        {compact ? <Icon name="edit" /> : label}
      </Button>
      {open && (
        <EditWorkspaceSurface
          key={`${sessionId}:${options?.root ?? 'private'}`}
          options={options}
          sessionId={sessionId}
          initialPath={sourceSearch ? undefined : initialPath}
          sourceSearch={sourceSearch}
          sourceName={sourceName}
          onClose={() => setOpen(false)}
          onSaved={onSaved}
          onApplied={() => {
            onApplied();
            setOpen(false);
          }}
        />
      )}
    </>
  );
}

/** 宽度变化重建 iframe，让 RN 在新视口重新初始化 Dimensions。 */
export function EditWorkspaceFrame({
  revision,
  url,
  width,
  inspectorRef,
  active = true,
  onLoad,
}: {
  revision: number;
  url: string;
  width: string | number;
  inspectorRef: Ref<HTMLIFrameElement>;
  active?: boolean;
  onLoad?: () => void;
}) {
  return (
    <iframe
      key={`${revision}:${url}:${width}`}
      ref={inspectorRef}
      title="临时副本浏览器预览"
      className={active ? undefined : 'edit-workspace-next-frame'}
      aria-hidden={!active}
      onLoad={onLoad}
      src={url}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      style={{ width: width === 'auto' ? '100%' : width }}
    />
  );
}

/** 新入口首帧加载完成才替换旧画面，过期 iframe 的回调不能恢复旧入口。 */
export function EditWorkspacePreviewFrames({
  url,
  revision,
  width,
  inspectorRef,
  onShown,
  expiresAt,
  entryPath,
  onTimeout,
  stopped,
}: {
  url: string | null;
  revision: number;
  width: string | number;
  inspectorRef: Ref<HTMLIFrameElement>;
  onShown?: (url: string) => void;
  expiresAt?: string;
  entryPath?: string | null;
  onTimeout?: (url: string) => void;
  stopped?: boolean;
}) {
  // Keep the mounted src/key separate from the last acknowledged ticket.
  const [shown, setShown] = useState<{
    url: string;
    revision: number;
    latest: string;
    entryPath?: string | null;
    expiry: number;
  } | null>(null);
  const [reload, setReload] = useState<string | null>(null);
  const active = useRef<HTMLIFrameElement | null>(null);
  const bind = useCallback(
    (node: HTMLIFrameElement | null) => {
      active.current = node;
      if (typeof inspectorRef === 'function') return inspectorRef(node);
      if (inspectorRef) inspectorRef.current = node;
    },
    [inspectorRef],
  );
  const currentUrl = useRef(url);
  currentUrl.current = url;
  const expiry = Date.parse(expiresAt ?? '');
  const incoming = url && url !== shown?.latest ? url : null;
  const refresh =
    incoming &&
    shown &&
    entryPath === shown.entryPath &&
    revision > shown.revision &&
    incoming !== reload &&
    Math.min(expiry, shown.expiry) > Date.now()
      ? incoming
      : null;
  useEffect(() => {
    if (!refresh || !shown || !active.current) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    let cancelled = false;
    updateEditFrame(active.current, refresh, revision, controller.signal)
      .catch(() => false)
      .then((ok) => {
        clearTimeout(timer);
        if (cancelled || currentUrl.current !== refresh) return;
        if (!ok || controller.signal.aborted || Math.min(expiry, shown.expiry) <= Date.now()) {
          setReload(refresh);
          return;
        }
        setShown({ ...shown, latest: refresh });
        onShown?.(refresh);
      });
    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [refresh, shown, revision, expiry, onShown]);
  const frames = shown ? [shown] : [];
  const next =
    incoming && !refresh
      ? { url: incoming, latest: incoming, revision, entryPath, expiry }
      : undefined;
  if (next) frames.push(next);
  const handoff = usePreviewHandoff(
    next?.url,
    () => {
      if (!next || next.url !== currentUrl.current) return;
      setShown(next);
      onShown?.(next.url);
    },
    () => {
      if (next) onTimeout?.(next.url);
    },
  );
  return (
    <>
      {frames.map((frame) => (
        <EditWorkspaceFrame
          key={frame.url}
          revision={frame.revision}
          url={frame.url}
          width={width}
          active={frame.url === shown?.url}
          inspectorRef={frame.url === shown?.url ? bind : handoff.frame}
          onLoad={frame.url === next?.url ? handoff.onLoad : undefined}
        />
      ))}
      {!shown && !stopped && (
        <p className="edit-workspace-empty">
          {url ? (
            '正在加载所选页面…'
          ) : (
            <>
              <PandaLoading size={64} /> 正在准备预览…
            </>
          )}
        </p>
      )}
    </>
  );
}

/** 编辑器与独立沙盒并排；仅保存副本，应用动作显式提交当前已保存修订。 */
export function EditWorkspaceSurface({
  initialPath,
  sessionId,
  sourceSearch,
  sourceName,
  onClose,
  onApplied,
  onSaved,
  options,
  embedded = false,
  onDirty,
  onBusy,
}: {
  embedded?: boolean;
  initialPath?: string;
  onDirty?: (value: boolean) => void;
  onBusy?: (value: boolean) => void;
  options?: EditWorkspaceOptions;
  sessionId: string;
  onClose: () => void;
  onApplied: () => void;
  onSaved?: () => void;
  sourceSearch?: SourceSearchRequest;
  sourceName?: string;
}) {
  const [controller] = useState(() => new EditWorkspaceController(sessionId, undefined, options));
  const detached = !!options?.detached;
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const { copy, files, entryPath, pending, error } = state;
  const [selectedPath, setSelectedPath] = useState(initialPath ?? '');
  const [resourceView, setResourceView] = useState<'source' | 'images'>('source');
  const [confirmClose, setConfirmClose] = useState(false);
  const [naming, setNaming] = useState(false);
  const [workName, setWorkName] = useState('');
  const [nameError, setNameError] = useState('');
  const submittingName = useRef(false);
  const [searchOpen, setSearchOpen] = useState(!!sourceSearch);
  const [searchQuery, setSearchQuery] = useState(sourceSearch?.query ?? '');
  const [searchProperty, setSearchProperty] = useState(sourceSearch?.property);
  const [searchFocus, setSearchFocus] = useState(0);
  const [inspectorSearch, setInspectorSearch] = useState(!!sourceSearch);
  const [sourceSearchVersion, setSourceSearchVersion] = useState(0);
  const [reveal, setReveal] = useState<EditorReveal>();
  const revealSequence = useRef(0);
  /** 搜索请求只改变导航状态，保留当前 controller 及其未保存源码。 */
  const locateSource = useCallback((request: InspectorSourceRequest) => {
    setResourceView('source');
    setInspectorSearch(true);
    setSearchQuery(request.query);
    setSearchProperty(request.property);
    setSourceSearchVersion((prior) => prior + 1);
    setSearchOpen(true);
    setSearchFocus((prior) => prior + 1);
  }, []);
  useEffect(() => {
    if (sourceSearch) locateSource(sourceSearch);
  }, [sourceSearch?.requestId, locateSource]);
  useEffect(() => {
    /** 捕获 Monaco 的快捷键前打开并聚焦当前副本搜索。 */
    const shortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        event.stopPropagation();
        setResourceView('source');
        setInspectorSearch(false);
        setSearchProperty(undefined);
        setSearchOpen(true);
        setSearchFocus((prior) => prior + 1);
      }
    };
    window.addEventListener('keydown', shortcut, true);
    return () => window.removeEventListener('keydown', shortcut, true);
  }, []);
  const width = 'auto';
  const editable = useMemo(() => filterEditableFiles(files), [files]);
  const searchFiles = useMemo(
    () => (inspectorSearch ? inspectorSearchFiles(editable) : editable),
    [editable, inspectorSearch],
  );
  const selected =
    editable.find((file) => file.path === (selectedPath || entryPath)) ?? editable[0];
  const dirtyPaths = editable
    .filter((file) => copy?.files.find((old) => old.path === file.path)?.content !== file.content)
    .map((file) => file.path);
  const dirty = editDirty(state);
  const changes = editChanges(state);
  const needsExitConfirmation =
    editNeedsExitConfirmation(state) ||
    !!state.resumePending ||
    (detached && !!copy && state.originalEntryPath !== entryPath);
  const readOnly = pending === 'applying' || pending === 'library' || !!state.resumePending;
  /** 关闭按钮、Esc 和退出共用未应用改动保护。 */
  const requestClose = () => {
    if (pending === 'applying' || pending === 'library' || naming) return;
    if (needsExitConfirmation) setConfirmClose(true);
    else onClose();
  };
  useEffect(() => {
    onDirty?.(needsExitConfirmation || naming);
  }, [needsExitConfirmation, naming, onDirty]);
  useEffect(() => {
    onBusy?.(pending === 'library');
  }, [pending, onBusy]);
  useEffect(
    () => () => {
      onDirty?.(false);
      onBusy?.(false);
    },
    [onDirty, onBusy],
  );
  const url = copy && !state.previewError && !state.recovering ? editPreviewUrl(copy) : null;
  const [displayedUrl, setDisplayedUrl] = useState<string | null>(null);
  const onPreviewShown = useCallback(
    (value: string) => {
      controller.previewShown(value);
      setDisplayedUrl(value);
    },
    [controller],
  );
  const phone = usePhonePreview(!!displayedUrl);
  const inspector = usePreviewInspector(`${sessionId}:${copy?.editId}:${displayedUrl}:${width}`);
  const entryOptions = useMemo(
    () => copy?.entries.map((path) => ({ label: path, value: path })) ?? [],
    [copy?.entries],
  );

  /** 命名确认后才保存；请求失败保留弹窗和输入，提交期间保持单写入。 */
  const saveNamedWork = async () => {
    if (submittingName.current || pending || state.resumePending) return;
    const name = workName.trim();
    if (!name || name.length > WORK_NAME_MAX_LENGTH) {
      setNameError(`请输入 1–${WORK_NAME_MAX_LENGTH} 字符的作品名称`);
      return;
    }
    submittingName.current = true;
    setNameError('');
    try {
      if (await controller.saveToLibrary(name)) {
        setNaming(false);
        onSaved?.();
      } else {
        setNameError(controller.getSnapshot().error || '保存失败，请重试');
      }
    } finally {
      submittingName.current = false;
    }
  };

  useEffect(() => {
    void controller.open();
    return () => controller.dispose();
  }, [controller]);

  useEffect(() => {
    if (!needsExitConfirmation) return;
    /** 刷新或关闭页面也提醒保存后尚未应用的改动。 */
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [needsExitConfirmation]);

  return (
    <EditWorkspaceShell
      embedded={embedded}
      open
      title="在线编辑"
      className="edit-workspace-modal"
      width="calc(100vw - 40px)"
      style={{ top: 20 }}
      closable={pending !== 'applying' && pending !== 'library'}
      keyboard={pending !== 'applying' && pending !== 'library' && !confirmClose && !naming}
      mask={{ closable: false }}
      onCancel={requestClose}
      footer={
        <div className="edit-workspace-footer">
          <div className="edit-workspace-change-status">
            {changes.length > 0 && (
              <details className="edit-workspace-changes">
                <summary>{changes.length} 个文件有改动</summary>
                <div className="edit-workspace-change-list" aria-label="编辑改动汇总">
                  {changes.map((change) => (
                    <button
                      key={change.path}
                      type="button"
                      title={change.path}
                      onClick={() => setSelectedPath(change.path)}
                    >
                      <FileTypeIcon path={change.path} />
                      <span>{change.path}</span>
                      <small>
                        {change.restored
                          ? '已还原 · 待保存'
                          : change.saved
                            ? detached
                              ? '已保存副本'
                              : '已保存 · 未应用'
                            : '未保存'}
                      </small>
                    </button>
                  ))}
                </div>
              </details>
            )}
            <span className="muted" role="status">
              {state.applyPhase === 'pausing'
                ? '正在等待 Agent 暂停…'
                : state.applyPhase === 'writing'
                  ? '正在应用文件…'
                  : state.applyPhase === 'resuming'
                    ? '文件已应用，正在继续 Agent…'
                    : state.resumePending
                      ? '文件已应用 · Agent 尚未继续'
                      : dirty
                        ? '有未保存修改'
                        : changes.length
                          ? detached
                            ? '副本有改动'
                            : '已保存副本，尚未应用'
                          : copy
                            ? state.librarySaved
                              ? '已保存为作品'
                              : '暂无改动'
                            : '正在创建副本…'}
            </span>
          </div>
          {!embedded && (
            <Button
              disabled={pending === 'applying' || pending === 'library'}
              onClick={requestClose}
            >
              退出
            </Button>
          )}
          <Button
            disabled={!copy || !!pending || state.resumePending}
            loading={pending === 'saving'}
            onClick={() => void controller.save()}
          >
            保存并预览
          </Button>
          {detached ? (
            <>
              <Button href={controller.downloadPath()} disabled={!controller.downloadPath()}>
                下载 ZIP
              </Button>
              <Button
                type="primary"
                disabled={!copy || !!pending || !!state.resumePending || naming}
                loading={pending === 'library'}
                onClick={() => {
                  setWorkName(
                    defaultWorkName(
                      state.savedWork?.name ?? sourceName,
                      !!state.savedWork || !!options?.root?.startsWith('/my-works/'),
                    ),
                  );
                  setNameError('');
                  setNaming(true);
                }}
              >
                保存为作品
              </Button>
            </>
          ) : (
            <Button
              type="primary"
              disabled={!copy || dirty || !!pending}
              loading={pending === 'applying'}
              onClick={async () => {
                if (await controller.apply()) onApplied();
              }}
            >
              {state.resumePending ? '重试继续 Agent' : '应用到当前工作区'}
            </Button>
          )}
        </div>
      }
    >
      {error && <Alert type="error" showIcon title={error} />}
      {detached && state.savedWork && (
        <p role="status">
          已保存为作品{' '}
          <a href={`/plaza/saved/${encodeURIComponent(state.savedWork.workId)}`}>查看作品</a>
        </p>
      )}
      {!copy ? (
        <div className="edit-workspace-empty" role="status">
          {pending === 'opening' ? (
            <>
              <PandaLoading size={64} /> 正在准备代码与预览…
            </>
          ) : (
            <Button
              onClick={() => {
                controller.dispose();
                void controller.open();
              }}
            >
              重新加载
            </Button>
          )}
        </div>
      ) : (
        <div className="edit-workspace-layout">
          <aside className="edit-workspace-sidebar">
            <div className="edit-resource-switch">
              <Segmented
                block
                aria-label="副本资源类型"
                value={resourceView}
                onChange={setResourceView}
                options={[
                  { label: '源码', value: 'source' },
                  { label: `图片 ${copy.images?.length ?? 0}`, value: 'images' },
                ]}
              />
            </div>
            {resourceView === 'images' && <EditImageResources images={copy.images ?? []} />}
            {!searchOpen && resourceView === 'source' && (
              <div className="editor-search-launch">
                <Button
                  size="small"
                  type="text"
                  icon={<Icon name="search" />}
                  onClick={() => {
                    setInspectorSearch(false);
                    setSearchProperty(undefined);
                    setSearchOpen(true);
                    setSearchFocus((prior) => prior + 1);
                  }}
                >
                  全文搜索
                </Button>
                <small>Ctrl/⌘ ⇧ F</small>
              </div>
            )}
            <div
              className="editor-search-tree-host"
              hidden={searchOpen || resourceView !== 'source'}
              style={{ display: searchOpen || resourceView !== 'source' ? 'none' : 'flex' }}
            >
              <EditableFileTree
                files={editable}
                selectedPath={selected?.path ?? ''}
                onSelect={setSelectedPath}
                dirtyPaths={dirtyPaths}
                readOnly={readOnly}
              />
            </div>
            {searchOpen && resourceView === 'source' && (
              <GlobalSearch
                key={sourceSearchVersion}
                files={searchFiles}
                query={searchQuery}
                property={searchProperty}
                focusRequest={searchFocus}
                onQueryChange={(query) => {
                  setInspectorSearch(false);
                  setSearchQuery(query);
                }}
                onClose={() => setSearchOpen(false)}
                onSelect={(match) => {
                  setSelectedPath(match.path);
                  setReveal({ ...match, requestId: ++revealSequence.current });
                }}
              />
            )}
          </aside>
          <section className="edit-workspace-editor" aria-label="副本源码编辑">
            {selected ? (
              <PageBoundary
                scope="editor"
                fallback={
                  <textarea
                    aria-label="简易源码编辑器"
                    value={selected.content}
                    readOnly={readOnly}
                    onChange={(event) => controller.changeFile(selected.path, event.target.value)}
                    style={{
                      width: '100%',
                      height: '100%',
                      minHeight: 240,
                      resize: 'none',
                      fontFamily: 'monospace',
                      padding: 12,
                    }}
                  />
                }
              >
                <Suspense
                  fallback={
                    <p className="edit-workspace-empty">
                      <PandaLoading size={64} /> 正在加载编辑器…
                    </p>
                  }
                >
                  <CodeEditor
                    scope={`${sessionId}-${copy.editId}`}
                    files={editable}
                    path={selected.path}
                    reveal={reveal}
                    readOnly={readOnly}
                    onChange={(path, value) => controller.changeFile(path, value)}
                    onSave={() => void controller.save()}
                  />
                </Suspense>
              </PageBoundary>
            ) : (
              <p className="edit-workspace-empty">没有可编辑的源文件</p>
            )}
          </section>
          <section className="edit-workspace-preview" aria-label="副本调试预览">
            <div className="edit-workspace-toolbar">
              <Select
                aria-label="预览入口"
                placeholder="选择入口"
                value={entryPath}
                disabled={!!pending || state.resumePending}
                loading={pending === 'saving'}
                showSearch
                optionFilterProp="label"
                onChange={(value) => void controller.selectEntry(value)}
                options={entryOptions}
              />
              <PreviewInspectorButton inspector={inspector} />
              <PhonePreviewButton preview={phone} />
            </div>
            <div className="edit-workspace-preview-status" role="status" aria-live="polite">
              {state.previewError
                ? '预览暂停'
                : state.recovering
                  ? '正在恢复预览…'
                  : pending === 'saving'
                    ? '正在保存副本并切换预览…'
                    : copy.preview.status === 'building'
                      ? `正在构建 ${copy.entryPath ?? '所选入口'}…`
                      : copy.preview.status === 'failed'
                        ? '预览构建失败'
                        : url
                          ? displayedUrl !== url
                            ? `正在加载 ${copy.entryPath}…`
                            : `当前预览：${copy.entryPath}`
                          : '保存后生成预览'}
            </div>
            {state.previewError && (
              <Alert
                type="error"
                showIcon
                title={state.previewError}
                action={
                  <Button
                    size="small"
                    onClick={() => controller.retryPreview()}
                    disabled={!!pending}
                  >
                    重试预览
                  </Button>
                }
              />
            )}
            {copy.preview.status === 'failed' && copy.preview.error && (
              <Alert type="error" showIcon title={copy.preview.error} />
            )}
            <PhonePreview
              preview={phone}
              loading={
                !state.error &&
                !state.previewError &&
                copy.preview.status !== 'failed' &&
                (state.recovering ||
                  pending === 'saving' ||
                  copy.preview.status === 'building' ||
                  (!!url && displayedUrl !== url))
                  ? {
                      title:
                        pending === 'saving'
                          ? '正在切换页面…'
                          : copy.preview.status === 'building'
                            ? '正在构建预览…'
                            : '正在加载页面…',
                      entryPath,
                    }
                  : undefined
              }
            >
              <div className="edit-workspace-stage">
                <EditWorkspacePreviewFrames
                  key={width}
                  expiresAt={copy.preview.expiresAt}
                  entryPath={copy.entryPath}
                  url={url}
                  revision={copy.revision}
                  width={width}
                  inspectorRef={inspector.frameRef}
                  onShown={onPreviewShown}
                  onTimeout={(value) => controller.retryPreview(value)}
                  stopped={
                    !!state.previewError ||
                    copy.preview.status === 'failed' ||
                    copy.preview.status === 'idle'
                  }
                />
              </div>
            </PhonePreview>
            <PreviewInspector inspector={inspector} onLocateSource={locateSource} />
          </section>
        </div>
      )}
      <Modal
        open={naming}
        title="保存为作品"
        okText="保存作品"
        cancelText="取消"
        confirmLoading={!!pending}
        okButtonProps={{ disabled: !!pending || !!state.resumePending }}
        cancelButtonProps={{ disabled: !!pending }}
        closable={!pending}
        keyboard={!pending}
        mask={{ closable: false }}
        onCancel={() => {
          if (!pending && !submittingName.current) setNaming(false);
        }}
        onOk={() => void saveNamedWork()}
      >
        <label htmlFor="edit-work-name">作品名称</label>
        <Input
          id="edit-work-name"
          autoFocus
          value={workName}
          maxLength={WORK_NAME_MAX_LENGTH}
          disabled={!!pending}
          status={nameError ? 'error' : undefined}
          aria-invalid={!!nameError}
          aria-describedby={nameError ? 'edit-work-name-error' : undefined}
          onChange={(event) => {
            setWorkName(event.target.value);
            setNameError('');
          }}
          onPressEnter={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            void saveNamedWork();
          }}
        />
        {nameError && (
          <p id="edit-work-name-error" role="alert">
            {nameError}
          </p>
        )}
      </Modal>
      <Modal
        open={confirmClose}
        title={
          detached
            ? '副本尚未保存为作品，确定退出？'
            : state.resumePending
              ? 'Agent 尚未继续，确定退出？'
              : '改动尚未应用，确定退出？'
        }
        width={460}
        mask={{ closable: false }}
        onCancel={() => setConfirmClose(false)}
        footer={[
          <Button key="discard" danger onClick={onClose}>
            {state.resumePending ? '保持暂停并退出' : '放弃改动并退出'}
          </Button>,
          <Button key="continue" type="primary" autoFocus onClick={() => setConfirmClose(false)}>
            继续编辑
          </Button>,
        ]}
      >
        <p>
          {detached
            ? '退出会丢弃未保存为作品的副本改动。'
            : state.resumePending
              ? '文件已应用到当前工作区。退出后可在对话中继续任务。'
              : '退出会丢弃临时副本中的改动。保存并预览不会应用到当前工作区。'}
        </p>
        {changes.length > 0 && (
          <ul className="edit-workspace-exit-files" aria-label="尚未应用的文件">
            {changes.map((change) => (
              <li key={change.path}>
                <FileTypeIcon path={change.path} />
                <span>{change.path}</span>
              </li>
            ))}
          </ul>
        )}
      </Modal>
    </EditWorkspaceShell>
  );
}

/** 广场直接嵌入同一编辑器，私有工作区沿用弹窗及原有退出保护。 */
function EditWorkspaceShell({
  embedded,
  children,
  footer,
  ...modal
}: Omit<React.ComponentProps<typeof Modal>, 'footer'> & {
  embedded: boolean;
  footer?: React.ReactNode;
}) {
  if (!embedded)
    return (
      <Modal {...modal} footer={footer}>
        {children}
      </Modal>
    );
  return (
    <div className="edit-workspace-inline">
      <div className="edit-workspace-inline-actions">{footer}</div>
      <div className="edit-workspace-inline-body">{children}</div>
    </div>
  );
}
