import { useModelChoice, ModelChoice } from './ModelChoice';
import { RequestTeamAccess } from './TeamJoinInbox';
import PandaErrorState from '../components/PandaErrorState';
import PandaLoading, { PandaSkeleton } from '../components/PandaLoading';
import { remote, RepositoryPicker } from './Repository';
import { refreshRecentSessions } from './recentSessionHistory';
import DesignToolIcon from '../components/DesignToolIcon';
import { formatCreatorLabel } from './creatorLabel';
import {
  mayRenameWorkspace,
  mayChangeWorkspaceTeam,
  mayDeleteSession,
} from './managementPermissions';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Alert, App, Button, Input, Modal, Radio } from 'antd';
import { data, errorMessage, id, loadFailure, type LoadFailure } from './api';
import { useSessionList } from './useSessionTitle';
import { useConfirm } from '../components/useConfirm';
import SessionPanel from './SessionPanel';
import { CredentialSettingsShortcut } from './FailureNotice';
import type { Session, Target, Workspace } from './types';
import Icon from '../components/Icon';
import CollapsibleNav from '../components/CollapsibleNav';
import SessionMenuItem from './SessionMenuItem';
import { TeamSelect, useTeams, WorkspaceAttribution } from './TeamSettings';

/** 工作区切换由父组件 key 隔离，过期请求不能覆盖另一个工作区的界面。 */
export default function WorkspacePanel({
  initialCreate = false,
  workspaceId,
  sessionId,
  onSelect,
  onOpenSession,
  onBack,
  onDirty,
  onBusy,
  blocked,
  onDeleted,
}: {
  initialCreate?: boolean;
  workspaceId: string;
  sessionId: string;
  onSelect: (sessionId: string, replace?: boolean) => void;
  onOpenSession: (workspaceId: string, sessionId: string) => void;
  onBack?: () => void;
  onDirty: (dirty: boolean) => void;
  onBusy: (busy: boolean) => void;
  blocked: boolean;
  onDeleted: (sessionId: string) => void;
}) {
  const { message } = App.useApp();
  const confirm = useConfirm();
  const path = `/workspaces/${id(workspaceId)}`;
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const list = useSessionList(workspace ? `${path}/sessions` : null);
  const [loadError, setLoadError] = useState<LoadFailure>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [teamId, setTeamId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [settingsError, setSettingsError] = useState('');
  const savingRef = useRef(false);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [designName, setDesignName] = useState('');
  const [repositoryName, setRepositoryName] = useState<string>();
  const [suggestedName, setSuggestedName] = useState('');
  const [repo, setRepo] = useState(false);
  const [repoReady, setRepoReady] = useState(false);
  const [creationError, setCreationError] = useState<LoadFailure>();
  const [creating, setCreating] = useState(false);
  const models = useModelChoice(workspaceId, '', !!workspace?.teamId, creating && !repo);
  const name = repo ? (repositoryName ?? suggestedName) : designName;
  const setName = repo ? setRepositoryName : setDesignName;
  function closeCreation() {
    setCreationError(undefined);
    setCreating(false);
    setRepositoryName(undefined);
    setSuggestedName('');
    setRepoReady(false);
  }
  const defaultResolved = useRef(false);
  const [search, setSearch] = useState('');
  const [target, setTarget] = useState<Target>('h5');
  const [requirement, setRequirement] = useState('');
  const [figmaUrl, setFigmaUrl] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [navCollapsed, setNavCollapsed] = useState(false);
  const directory = useTeams();
  const canRename = mayRenameWorkspace(workspace);
  const canMove = mayChangeWorkspaceTeam(workspace);
  const rename = canRename && nameDraft.trim() !== workspace?.name;
  const move = canMove && teamId !== (workspace?.teamId ?? null);
  const knownTeam = !teamId || directory.teams.some((team) => team.teamId === teamId);
  const canSave =
    !!workspace &&
    !blocked &&
    !saving &&
    (rename || move) &&
    (!rename || !!nameDraft.trim()) &&
    (!move || (!directory.loading && !directory.error && knownTeam));

  /** 只在首次进入无会话定位的工作区时选默认项，深链、翻页和手动选择保持原定位。 */
  useEffect(() => {
    if (defaultResolved.current) return;
    if (sessionId) {
      defaultResolved.current = true;
      return;
    }
    if (blocked || pending || !workspace || list.loading || list.error || list.number !== 1) return;
    if (initialCreate && workspace.status === 'ready') {
      defaultResolved.current = true;
      setCreating(true);
    } else if (list.rows.length) {
      defaultResolved.current = true;
      onSelect(list.rows[0].sessionId, true);
    } else if (workspace.status === 'ready') {
      defaultResolved.current = true;
      setCreating(true);
    }
  }, [
    sessionId,
    initialCreate,
    blocked,
    pending,
    workspace,
    list.loading,
    list.error,
    list.number,
    list.rows,
    onSelect,
  ]);

  /** 先改名再转移归属，避免转移后权限变化。部分成功时保留已保存的名称，重试只提交剩余改动。 */
  async function saveSettings(event: FormEvent) {
    event.preventDefault();
    if (!canSave || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setSettingsError('');
    onBusy(true);
    let renamed = false;
    try {
      if (rename) {
        const updated = await data<Workspace>(path, {
          method: 'PATCH',
          body: JSON.stringify({ name: nameDraft.trim() }),
        });
        setWorkspace((current) => (current ? { ...current, name: updated.name } : current));
        setNameDraft(updated.name);
        renamed = true;
      }
      if (move) {
        await data(path + '/team', { method: 'PUT', body: JSON.stringify({ teamId }) });
        setWorkspace((current) => (current ? { ...current, teamId } : current));
        setRefresh((value) => value + 1);
      }
      setSettingsOpen(false);
      void message.success('工作区设置已保存');
    } catch (reason) {
      setSettingsError((renamed ? '名称已保存，归属修改失败。' : '') + errorMessage(reason));
    } finally {
      if (renamed || move) directory.workspaceChanged();
      savingRef.current = false;
      setSaving(false);
      onBusy(false);
    }
  }

  /** 确认删除后由服务端取消未完成的任务并软删除会话。 */
  async function remove(session: Session) {
    if (pending || blocked || !mayDeleteSession(session)) return;
    setPending(true);
    onBusy(true);
    setError('');
    try {
      if (
        !(await confirm({
          title: `删除会话「${session.name}」？`,
          content: '删除后，未完成的任务会取消，未保存的草稿会丢失。已保存的文件和对话历史会保留。',
          okText: '删除会话',
          danger: true,
        }))
      )
        return;
      await data(`/sessions/${id(session.sessionId)}`, { method: 'DELETE' });
      refreshRecentSessions();
      onDeleted(session.sessionId);
      list.first();
      void message.success('会话已删除，数据保留');
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setPending(false);
      onBusy(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    data<Workspace>(path, { signal: controller.signal }).then(
      (value) => {
        if (!controller.signal.aborted) {
          setWorkspace(value);
          setLoadError(undefined);
          setError('');
        }
      },
      (reason) => {
        if (controller.signal.aborted) return;
        const failure = loadFailure(reason);
        if (failure.status === 404 || failure.status === 403) setWorkspace(null);
        setLoadError(failure);
      },
    );
    return () => controller.abort();
  }, [path, refresh]);

  /** 有设计稿时由服务端在入队时选择发起人的有效凭据。 */
  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || blocked || (repo && !repoReady)) return;
    if (!repo && figmaUrl.trim() && models.error) {
      setCreationError({ message: models.error });
      return;
    }
    setPending(true);
    onBusy(true);
    setCreationError(undefined);
    let createdSessionId: string | undefined;
    try {
      const session = await data<Session>(
        repo ? path + '/repository-sessions' : path + '/sessions',
        {
          method: 'POST',
          body: JSON.stringify(
            repo
              ? { name: name.trim() || suggestedName, remote: remote(event.currentTarget) }
              : {
                  name: name.trim(),
                  ...(models.modelId && !models.error ? { modelId: models.modelId } : {}),
                  target,
                  ...(figmaUrl.trim()
                    ? {
                        figmaUrl: figmaUrl.trim(),
                        startGeneration: true,
                        ...(requirement.trim() ? { initialMessage: requirement.trim() } : {}),
                      }
                    : {}),
                },
          ),
        },
      );
      setDesignName('');
      closeCreation();
      setRequirement('');
      setFigmaUrl('');
      list.first();
      createdSessionId = session.sessionId;
      if (!repo) models.created(createdSessionId);
      void message.success('会话已创建');
    } catch (reason) {
      setCreationError(loadFailure(reason));
    } finally {
      setPending(false);
      onBusy(false);
    }
    if (createdSessionId) onSelect(createdSessionId);
  }

  if (!workspace) {
    return (
      <section className="workspace-body">
        <div className="workspace-empty">
          {loadError ? (
            <PandaErrorState
              {...loadError}
              title="工作区加载失败"
              action={
                <RequestTeamAccess
                  key={workspaceId + '/' + sessionId}
                  workspaceId={workspaceId}
                  sessionId={sessionId}
                  status={loadError.status}
                />
              }
              missingTitle="此工作区不可用"
              onBack={onBack}
              onRetry={() => {
                setLoadError(undefined);
                setRefresh((value) => value + 1);
              }}
            />
          ) : (
            <div className="workspace-empty-content" role="status" aria-label="正在加载工作区">
              <PandaSkeleton active paragraph={{ rows: 3 }} />
            </div>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="workspace-body">
      <Modal
        title="工作区设置"
        open={settingsOpen}
        width={440}
        footer={null}
        closable={!saving}
        keyboard={!saving}
        onCancel={() => !saving && setSettingsOpen(false)}
      >
        <form className="compact-form" onSubmit={saveSettings}>
          <label htmlFor="workspace-settings-name">工作区名称</label>
          <Input
            id="workspace-settings-name"
            aria-label="工作区名称"
            value={nameDraft}
            maxLength={200}
            disabled={saving || !canRename}
            onChange={(event) => setNameDraft(event.target.value)}
            status={canRename && !nameDraft.trim() ? 'error' : undefined}
          />
          {canRename && !nameDraft.trim() && (
            <span role="alert" className="session-name-error">
              请输入工作区名称
            </span>
          )}
          <label>工作区归属</label>
          {canMove ? (
            <TeamSelect
              value={teamId}
              onChange={setTeamId}
              disabled={saving || !!directory.error}
            />
          ) : (
            workspace && <WorkspaceAttribution workspace={workspace} />
          )}
          {move && teamId && knownTeam && (
            <p className="muted">
              保存后，目标空间的成员可查看和编辑此工作区的全部会话。
              {workspaceId.startsWith('cli-') &&
                '后续 CLI 和插件默认生成的会话仍保存在个人工作区。'}
            </p>
          )}
          {canMove && directory.error && (
            <Alert
              type="error"
              showIcon
              title={directory.error}
              action={<Button onClick={directory.reload}>刷新团队</Button>}
            />
          )}
          {canMove && !directory.loading && !directory.error && !knownTeam && (
            <Alert
              type="warning"
              showIcon
              title="原团队不可用，归属将保持不变。请选择其他团队后再转移。"
            />
          )}
          {workspace && (
            <span className="creator-caption workspace-creator">
              创建人：{formatCreatorLabel(workspace.createdUserId, workspace.creatorName)} · 配置 r
              {workspace.configRevision ?? '—'}
            </span>
          )}
          {settingsError && <Alert type="error" showIcon title={settingsError} />}
          <div className="workspace-settings-actions">
            {onBack && (
              <Button
                type="link"
                disabled={blocked || saving}
                onClick={() => {
                  setSettingsOpen(false);
                  onBack();
                }}
                aria-label="返回工作区"
              >
                返回工作区列表
              </Button>
            )}
            <Button disabled={saving} onClick={() => setSettingsOpen(false)}>
              {canRename || canMove ? '取消' : '关闭'}
            </Button>
            {(canRename || canMove) && (
              <Button
                htmlType="submit"
                type="primary"
                loading={saving}
                disabled={!canSave}
                autoInsertSpace={false}
              >
                保存
              </Button>
            )}
          </div>
        </form>
      </Modal>
      {(error || loadError) && (
        <Alert
          type="error"
          showIcon
          title={error || loadError?.message}
          className="feedback-alert"
        />
      )}
      <div className={navCollapsed ? 'session-layout nav-collapsed' : 'session-layout'}>
        <CollapsibleNav
          className="session-navigation"
          label="会话导航"
          current={
            sessionId
              ? `当前会话：${list.rows.find((session) => session.sessionId === sessionId)?.name ?? sessionId}`
              : '尚未选择会话'
          }
          collapsed={navCollapsed}
          onToggle={() => setNavCollapsed((value) => !value)}
        >
          <aside className="sessions">
            <div className="section-heading">
              <h2>
                会话 <span className="count">{list.total}</span>
              </h2>
              <Button
                type="text"
                size="small"
                title="工作区设置"
                aria-label="工作区设置"
                icon={<Icon name="settings" />}
                disabled={!workspace}
                onClick={() => {
                  setNameDraft(workspace?.name ?? '');
                  setTeamId(workspace?.teamId ?? null);
                  setSettingsError('');
                  setSettingsOpen(true);
                  if (canMove) directory.reload();
                }}
              />
              <button
                className="quiet icon-button"
                aria-label="刷新会话列表"
                title="刷新会话列表"
                onClick={() => {
                  setRefresh((value) => value + 1);
                  list.reload();
                }}
              >
                <Icon name="refresh" />
              </button>
            </div>
            <button
              className="create-button session-create"
              disabled={blocked || pending}
              onClick={() => setCreating(true)}
            >
              <Icon name="plus" /> 新建会话
            </button>
            <Modal
              title="新建会话"
              open={creating}
              destroyOnHidden
              onCancel={() => !pending && closeCreation()}
              footer={null}
              width={540}
              centered
              afterOpenChange={(visible) => {
                if (visible) document.getElementById('session-figma')?.focus();
              }}
            >
              <form className="compact-form new-session-form" onSubmit={create}>
                <Radio.Group
                  disabled={pending}
                  value={repo}
                  onChange={(e) => {
                    setRepositoryName(undefined);
                    setSuggestedName('');
                    setRepo(e.target.value);
                    setCreationError(undefined);
                  }}
                  optionType="button"
                  options={[
                    { value: false, label: '设计稿生成' },
                    { value: true, label: '仓库开发' },
                  ]}
                />
                {repo ? (
                  <RepositoryPicker
                    workspace={path}
                    disabled={pending || blocked}
                    onReady={setRepoReady}
                    onSuggestedName={setSuggestedName}
                  />
                ) : (
                  <>
                    <label htmlFor="session-figma" className="design-address-label">
                      <DesignToolIcon kind="figma" /> Figma 地址（可选）
                    </label>
                    <input
                      id="session-figma"
                      type="url"
                      value={figmaUrl}
                      disabled={pending}
                      onChange={(event) => {
                        setCreationError(undefined);
                        setFigmaUrl(event.target.value);
                      }}
                      placeholder="https://www.figma.com/design/…"
                    />
                    {!!figmaUrl.trim() && (
                      <>
                        <label htmlFor="session-requirement">生成需求（可选）</label>
                        <Input.TextArea
                          id="session-requirement"
                          value={requirement}
                          onChange={(event) => setRequirement(event.target.value)}
                          autoSize={{ minRows: 2, maxRows: 5 }}
                          disabled={pending}
                          placeholder="创建后直接生成，留空则按设计稿默认生成"
                        />
                      </>
                    )}
                    <label>生成模型</label>
                    <ModelChoice choice={models} disabled={pending} label="生成模型" />
                    <span id="session-target-label">开发平台</span>
                    <Radio.Group
                      aria-labelledby="session-target-label"
                      className="platform-options"
                      name="session-target"
                      value={target}
                      disabled={pending || blocked}
                      onChange={(event) => {
                        if (event.target.value === 'h5' || event.target.value === 'rn')
                          setTarget(event.target.value);
                      }}
                    >
                      <Radio value="h5">H5 / React</Radio>
                      <Radio value="rn">React Native</Radio>
                    </Radio.Group>
                  </>
                )}
                <label htmlFor="session-name">会话名称（可选）</label>
                <input
                  id="session-name"
                  placeholder={repo ? '留空使用仓库名称' : '留空使用设计稿名称'}
                  maxLength={200}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
                {creationError && (
                  <Alert
                    type="error"
                    showIcon
                    title={creationError.message}
                    action={<CredentialSettingsShortcut {...creationError} />}
                  />
                )}
                <div className="dialog-actions">
                  <Button htmlType="button" disabled={pending} onClick={closeCreation}>
                    取消
                  </Button>
                  <button
                    type="submit"
                    aria-busy={pending}
                    disabled={
                      pending || blocked || workspace?.status !== 'ready' || (repo && !repoReady)
                    }
                  >
                    {pending ? (
                      <>
                        <PandaLoading size={24} /> 创建中…
                      </>
                    ) : repo ? (
                      '创建并运行'
                    ) : (
                      '创建会话'
                    )}
                  </button>
                </div>
              </form>
            </Modal>
            <label className="nav-search">
              <Icon name="search" />
              <input
                type="search"
                aria-label="筛选当前页会话"
                placeholder="查找会话"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </label>
            {sessionId && list.error && (
              <Alert type="error" showIcon title={list.error} className="feedback-alert" />
            )}
            {list.loading && (
              <p role="status" className="muted">
                <PandaLoading /> 正在加载会话…
              </p>
            )}
            {!list.loading && !list.error && !list.rows.length && (
              <p className="empty">还没有会话。</p>
            )}
            <nav className="item-list" aria-label="会话列表">
              {list.rows
                .filter((session) => session.name.toLowerCase().includes(search.toLowerCase()))
                .map((session) => (
                  <div
                    className="list-row"
                    key={session.sessionId}
                    title={
                      session.creatorName || session.createdUserId
                        ? `创建人：${formatCreatorLabel(session.createdUserId, session.creatorName)}`
                        : undefined
                    }
                  >
                    <SessionMenuItem
                      session={session}
                      selected={sessionId === session.sessionId}
                      disabled={blocked || pending}
                      onSelect={() => onSelect(session.sessionId)}
                    />
                    {mayDeleteSession(session) && (
                      <button
                        className="row-delete icon-button"
                        title="删除会话"
                        disabled={blocked || pending}
                        aria-label={`删除会话：${session.name}`}
                        onClick={() => void remove(session)}
                      >
                        <Icon name="trash" />
                      </button>
                    )}
                  </div>
                ))}
            </nav>
            <div className="pager">
              <button
                className="quiet"
                disabled={list.loading || list.number === 1}
                onClick={() => list.setNumber(list.number - 1)}
              >
                上一页
              </button>
              <span>{list.number}</span>
              <button
                className="quiet"
                disabled={list.loading || list.number * 20 >= list.total}
                onClick={() => list.setNumber(list.number + 1)}
              >
                下一页
              </button>
            </div>
          </aside>
        </CollapsibleNav>
        {sessionId ? (
          <SessionPanel
            team={!!workspace.teamId}
            onBack={onBack}
            key={sessionId}
            sessionId={sessionId}
            workspaceId={workspaceId}
            onDirty={onDirty}
            onBusy={onBusy}
            blocked={blocked}
            onOpenSession={(destinationId, forkId) => {
              if (destinationId === workspaceId) list.first();
              onOpenSession(destinationId, forkId);
            }}
            onNameChange={list.updateTitle}
          />
        ) : (
          <div className="workspace-empty" aria-busy={list.loading || !workspace}>
            {list.loading ? (
              <div className="workspace-empty-content" role="status" aria-label="正在加载默认会话">
                <PandaSkeleton active paragraph={{ rows: 3 }} />
              </div>
            ) : list.error ? (
              <PandaErrorState
                title="会话列表加载失败"
                message={list.error}
                status={list.errorStatus}
                onRetry={list.reload}
                retryLabel="重新加载会话"
              />
            ) : (
              <div className="workspace-empty-content">
                {!list.rows.length && (
                  <img width="118" src="/assets/pixelprint-stack.png" alt="PixelPrint" />
                )}
                <p className="muted">
                  {list.rows.length ? (
                    <>
                      <PandaLoading size={32} /> 正在打开会话…
                    </>
                  ) : (
                    '创建第一个会话，开始设计与生成。'
                  )}
                </p>
                <button
                  className="welcome-cta"
                  disabled={blocked || workspace?.status !== 'ready'}
                  onClick={() => setCreating(true)}
                >
                  <Icon name="plus" /> 新建会话
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
