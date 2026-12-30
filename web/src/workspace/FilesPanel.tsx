import PandaLoading from '../components/PandaLoading';
import { withDisplayImages } from './displayImage';
import EditImageResources from './EditImageResources';
import FileTypeIcon from '../components/FileTypeIcon';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Input, Tree, Segmented, Typography, Tag, Button } from 'antd';
import PreviewDiagnostics from './PreviewDiagnostics';
import SessionPreviewPanel from './SessionPreviewPanel';
import { data, errorMessage, id } from './api';
import FilePreview from './FilePreview';
import VersionsPanel from './VersionsPanel';
import ValidationNotice from './ValidationNotice';
import type { FileList } from './types';
import Icon from '../components/Icon';
import { buildSourceFileTree, directoryKeys, isCodeFile, isPreviewImage } from './fileTree';
import EditWorkspace from './EditWorkspace';
import LottieImport from './LottieImport';
import RepositorySnapshot from './RepositorySnapshot';
import DesignReferencePanel from './DesignReferencePanel';
import type { InspectorSourceRequest } from './PreviewInspector';
import { regenerateDesignReferenceCommand } from '../../../src/shared/designReferenceCommand';

/** 文件列表均可选择查看；文本内容只读，元数据修订驱动预览刷新。 */
export default function FilesPanel({
  repository,
  repositoryChat,
  onReference,
  onAttachDiagnostics,
  sessionId,
  refresh,
  onLottieDraft,
  onLottieImported,
  versionRefresh = 0,
  previewRevision = 0,
  busy = false,
  validationState,
}: {
  onAttachDiagnostics?: (report: string) => void;
  onReference?: (path: string) => void;
  repository?: import('./types').Session['repository'];
  repositoryChat?: React.ComponentProps<typeof SessionPreviewPanel>['repositoryChat'];
  sessionId: string;
  refresh: number;
  onLottieDraft?: (instruction: string) => void;
  onLottieImported?: () => void;
  versionRefresh?: number;
  previewRevision?: number;
  busy?: boolean;
  validationState?: Record<string, unknown> | null;
}) {
  const [resourceView, setResourceView] = useState<string | number>('files');
  const [view, setView] = useState<string | number>(repository ? 'source' : 'preview');
  const [sourceSearch, setSourceSearch] = useState<
    (InspectorSourceRequest & { requestId: string }) | undefined
  >();
  const [list, setList] = useState<FileList | null>(null);
  const [listSessionId, setListSessionId] = useState('');
  const [selected, setSelected] = useState('');
  const [reload, setReload] = useState(0);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState<string[]>([]);
  const importedPath = useRef<string | undefined>(undefined);
  const initialized = useRef(false);
  const regenerateRequest = useRef<string | null>(null);
  const displayFiles = useMemo(() => [...(list?.files ?? []), ...(list?.webpFiles ?? [])], [list]);
  const images = (list?.files ?? []).filter(isPreviewImage).map((file) => ({
    path: file.path,
    size: file.size,
    mimeType: file.mimeType ?? 'application/octet-stream',
    url: file.url ?? null,
    webpUrl: file.webpUrl,
  }));
  const [showAll, setShowAll] = useState(false);
  const visibleFiles = useMemo(() => {
    const files = list?.files ?? [];
    return showAll ? files : files.filter(isCodeFile);
  }, [list, showAll]);
  const tree = useMemo(
    () => buildSourceFileTree(visibleFiles, showAll ? (list?.webpFiles ?? []) : [], search),
    [list, visibleFiles, showAll, search],
  );
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    data<FileList>(`/sessions/${id(sessionId)}/files`, { signal: controller.signal }).then(
      (value) => {
        if (!controller.signal.aborted) {
          setList(withDisplayImages(value));
          setListSessionId(sessionId);
          const imported =
            importedPath.current && value.files.find((file) => file.path === importedPath.current);
          if (!initialized.current || imported) {
            initialized.current = true;
            setExpanded(
              buildSourceFileTree(value.files, value.webpFiles ?? [])
                .filter((node) => !node.isLeaf)
                .map((node) => node.key),
            );
          }
          if (imported) {
            importedPath.current = undefined;
            setSelected(imported.fileId);
          } else
            setSelected((prior) =>
              [...value.files, ...(value.webpFiles ?? [])].some((file) => file.fileId === prior)
                ? prior
                : '',
            );
          setError('');
          setLoading(false);
        }
      },
      (reason) => {
        if (!controller.signal.aborted) {
          setError(errorMessage(reason));
          setLoading(false);
        }
      },
    );
    return () => controller.abort();
  }, [sessionId, refresh, reload]);
  const originals = useMemo(() => new Set(list?.files), [list]);
  const chosen =
    listSessionId === sessionId && list?.files.find((file) => file.fileId === selected);
  const mapped = (path: string) => [repository?.root, path].filter(Boolean).join('/');
  const showFile = view === 'source' && resourceView === 'files' && chosen;
  const location = repository && (showFile ? mapped(showFile.path) : '/' + repository.root);
  return (
    <section className="files-panel">
      {repository && (
        <div className="repo-meta">
          <div>
            <Typography.Text
              className="repository-name"
              title={repository.url}
              ellipsis
              copyable={{ text: repository.url, tooltips: ['复制仓库地址', '已复制'] }}
            >
              {repository.url
                .split('/')
                .filter(Boolean)
                .at(-1)
                ?.replace(/\.git$/, '')}
            </Typography.Text>
            <Tag title={repository.branch}>{repository.branch}</Tag>
            {repository.newBranch && (
              <Tag title={repository.newBranch}>→ {repository.newBranch}（待创建）</Tag>
            )}
            <code title={repository.sha}>{repository.sha.slice(0, 8)}</code>
          </div>
          <div>
            <span>{showFile ? '仓库路径' : '项目目录'}</span>
            <Typography.Text ellipsis={{ tooltip: location }} copyable={{ text: location }}>
              {location}
            </Typography.Text>
            {showFile && onReference && (
              <Button size="small" type="link" onClick={() => onReference(showFile.path)}>
                引用到对话
              </Button>
            )}
            <RepositorySnapshot
              key={JSON.stringify([
                sessionId,
                repository,
                list?.fileRevision,
                busy,
                loading,
                error,
              ])}
              sessionId={sessionId}
              source={repository}
              fileRevision={listSessionId === sessionId ? list?.fileRevision : undefined}
              busy={busy || loading || !!error}
            />
          </div>
        </div>
      )}
      {error && <Alert type="error" showIcon title={error} className="feedback-alert" />}
      <SessionPreviewPanel
        onSceneDraft={onLottieDraft}
        renderDiagnostics={(frame) => (
          <PreviewDiagnostics frame={frame} onAttach={onAttachDiagnostics} />
        )}
        repositoryMode={!!repository}
        repositoryChat={repositoryChat}
        tabs={
          <>
            {' '}
            <Segmented
              size="small"
              aria-label="会话产物视图"
              value={view}
              onChange={setView}
              options={[
                { label: '运行预览', value: 'preview' },
                { label: repository ? '代码仓库' : '源码与资源', value: 'source' },
                ...(repository ? [] : [{ label: '设计稿截图', value: 'design' }]),
              ]}
            />
            <div className="session-files-actions">
              <EditWorkspace
                compact
                key={sessionId}
                sessionId={sessionId}
                initialPath={showFile && showFile.kind === 'source' ? showFile.path : undefined}
                disabled={
                  listSessionId !== sessionId || !list?.files.some((file) => file.kind === 'source')
                }
                sourceSearch={sourceSearch}
                onApplied={() => setReload((value) => value + 1)}
              />
              <VersionsPanel
                key={`versions:${sessionId}`}
                sessionId={sessionId}
                refresh={versionRefresh}
              />
            </div>
          </>
        }
        key={sessionId}
        sessionId={sessionId}
        files={listSessionId === sessionId ? list?.files : undefined}
        busy={busy}
        previewRevision={previewRevision}
        active={view === 'preview'}
        onLocateSource={
          listSessionId === sessionId && list?.files.some((file) => file.kind === 'source')
            ? (request) => setSourceSearch({ ...request, requestId: crypto.randomUUID() })
            : undefined
        }
      />
      {view === 'design' && (
        <DesignReferencePanel
          key={`design:${sessionId}`}
          files={listSessionId === sessionId ? list?.files : undefined}
          loading={loading}
          busy={busy}
          onRegenerate={async () => {
            regenerateRequest.current ??= crypto.randomUUID();
            await data(`/sessions/${id(sessionId)}/messages`, {
              method: 'POST',
              body: JSON.stringify({
                clientRequestId: regenerateRequest.current,
                content: regenerateDesignReferenceCommand,
              }),
            });
            regenerateRequest.current = null;
          }}
        />
      )}
      {view === 'source' && (
        <div className="session-resource-switch">
          <Segmented
            size="small"
            aria-label="源码资源分类"
            value={resourceView}
            onChange={setResourceView}
            options={[
              { label: '文件目录', value: 'files' },
              { label: `图片 ${images.length}`, value: 'images' },
            ]}
          />
          <LottieImport
            key={sessionId}
            sessionId={sessionId}
            revision={!loading && listSessionId === sessionId ? list?.fileRevision : undefined}
            busy={busy}
            paths={list?.files.map((file) => file.path) ?? []}
            onDraft={onLottieDraft}
            onReload={() => setReload((n) => n + 1)}
            onImported={({ path }) => {
              importedPath.current = path;
              setSearch('');
              setResourceView('files');
              setReload((n) => n + 1);
              onLottieImported?.();
            }}
          />
        </div>
      )}
      {view === 'source' && resourceView === 'images' && (
        <div className="session-image-gallery">
          <EditImageResources key={sessionId} images={images} label="会话图片资源" />
        </div>
      )}
      <div className="files-layout" hidden={view !== 'source' || resourceView !== 'files'}>
        <nav className="file-list" aria-label="会话文件">
          <div className="file-tree-heading">
            <h3>
              文件{' '}
              <span className="count">{showAll ? displayFiles.length : visibleFiles.length}</span>
              {validationState && <ValidationNotice state={validationState} />}
            </h3>
            <button
              type="button"
              className="quiet icon-button"
              aria-label="刷新文件列表"
              title="刷新文件列表"
              disabled={loading}
              aria-busy={loading}
              onClick={() => setReload((value) => value + 1)}
            >
              <Icon name="refresh" />
            </button>
          </div>
          <div className="file-tree-toolbar">
            <Input.Search
              size="small"
              placeholder="搜索文件"
              aria-label="搜索文件"
              allowClear
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            <div className="file-tree-actions">
              <button
                type="button"
                className="quiet"
                aria-pressed={showAll}
                onClick={() => setShowAll(!showAll)}
              >
                {showAll ? '仅看代码' : '显示全部'}
              </button>
              <button
                className="quiet"
                type="button"
                disabled={!!search.trim()}
                onClick={() => setExpanded(expanded.length ? [] : directoryKeys(tree))}
              >
                {expanded.length ? '收起目录' : '展开目录'}
              </button>
            </div>
          </div>
          <div className="file-tree-scroll">
            {loading && !list && (
              <p className="muted">
                <PandaLoading /> 正在加载文件…
              </p>
            )}
            {list && !list.files.length && <p className="empty">暂无文件</p>}
            {!!displayFiles.length && !tree.length && (
              <p className="empty">
                {!showAll && !visibleFiles.length ? '暂无代码文件' : '没有匹配的文件。'}
              </p>
            )}
            <Tree.DirectoryTree
              showIcon
              icon={(node) => (
                <FileTypeIcon
                  path={(node as { data?: { file?: { path: string } } }).data?.file?.path ?? ''}
                  directory={!node.isLeaf}
                  expanded={node.expanded}
                />
              )}
              blockNode
              treeData={tree}
              expandedKeys={search.trim() ? directoryKeys(tree) : expanded}
              onExpand={(keys) => setExpanded(keys.map(String))}
              selectedKeys={selected ? [selected] : []}
              onSelect={(keys, info) => {
                if (info.node.isLeaf && keys[0]) setSelected(String(keys[0]));
              }}
              titleRender={(node) => (
                <span
                  className="file-tree-name"
                  title={
                    node.file && repository && originals.has(node.file)
                      ? mapped(node.file.path)
                      : (node.file?.path ?? node.title)
                  }
                >
                  {node.title}
                </span>
              )}
            />
          </div>
        </nav>
        {selected && list ? (
          <FilePreview
            key={selected}
            sessionId={sessionId}
            fileId={selected}
            current={displayFiles.find((file) => file.fileId === selected)}
          />
        ) : (
          <div className="editor-empty">选择文件查看</div>
        )}
      </div>
    </section>
  );
}
