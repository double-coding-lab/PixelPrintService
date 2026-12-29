import PandaErrorState from '../components/PandaErrorState';
import PandaLoading, { PandaSkeleton } from '../components/PandaLoading';
import { formatCreatorLabel } from './creatorLabel';
import { mayDeleteWorkspace } from './managementPermissions';
import { useEffect, useRef, useState } from 'react';
import { Alert, App, Button, Empty, Input, Pagination, Tooltip } from 'antd';
import { PUBLIC_TEAM_ID, PUBLIC_TEAM_NAME } from '../../../src/shared/publicTeam';
import Icon from '../components/Icon';
import { useConfirm } from '../components/useConfirm';
import { data, errorMessage, id } from './api';
import { openTeamCreation, useTeams, useWorkspaceList, WorkspaceAttribution } from './TeamSettings';
import type { Team, Workspace, WorkspaceScope } from './types';
import './workspaceHome.css';
import DesignUsage from './DesignUsage';

/** 只按当前已授权的分页结果分组，团队名称取自当前用户可访问目录。 */
export function workspaceGroups(rows: Workspace[], teams: Team[]) {
  const groups = new Map<string, { scope: WorkspaceScope; name: string; rows: Workspace[] }>();
  for (const workspace of rows) {
    const teamId = workspace.teamId || null;
    const key = teamId ?? '';
    if (!groups.has(key))
      groups.set(key, {
        scope: teamId ? `team:${teamId}` : 'personal',
        name: teamId ? teams.find((team) => team.teamId === teamId)?.name || '团队' : '个人空间',
        rows: [],
      });
    groups.get(key)!.rows.push(workspace);
  }
  // 个人、公开团队、其余已读团队；组内保留服务端原排序。
  const order = ['', PUBLIC_TEAM_ID, ...teams.map((team) => team.teamId)];
  return [...groups.entries()]
    .sort(([a], [b]) => {
      const rank = (key: string) => (order.includes(key) ? order.indexOf(key) : order.length);
      return rank(a) - rank(b);
    })
    .map(([, group]) => group);
}

/** 首页与顶部切换器共享查询范围，切换团队不改变当前会话或扩大读取权限。 */
export default function WorkspaceHome({
  onSelect,
  onCreate,
  disabled,
  onBusy,
}: {
  onSelect: (workspaceId: string) => void;
  onCreate?: () => void;
  disabled: boolean;
  onBusy: (busy: boolean) => void;
}) {
  const { message } = App.useApp();
  const confirm = useConfirm();
  const removing = useRef(false);
  const [pendingId, setPendingId] = useState('');
  const [deleteError, setDeleteError] = useState('');
  const list = useWorkspaceList();
  const directory = useTeams();
  const teams = directory.teams.filter((item) => item.teamId !== PUBLIC_TEAM_ID);
  const scope = directory.workspaceScope;
  const [query, setQuery] = useState({ scope, text: '' });
  useEffect(() => setQuery({ scope, text: '' }), [scope]);
  const search = query.scope === scope ? query.text : '';
  const rows = list.rows.filter((row) =>
    row.name.toLowerCase().includes(search.trim().toLowerCase()),
  );
  const groups = workspaceGroups(rows, directory.teams);
  const team = scope.startsWith('team:')
    ? directory.teams.find((item) => item.teamId === scope.slice(5))
    : null;
  const title =
    scope === 'all'
      ? '全部工作区'
      : scope === 'personal'
        ? '个人工作区'
        : team?.name || '团队工作区';
  const visibility =
    scope === 'personal'
      ? '仅你可见'
      : scope === 'all'
        ? '按空间归属分组'
        : team?.isPublic || team?.teamId === PUBLIC_TEAM_ID
          ? '所有用户与访客可协作'
          : '团队成员可协作';

  /** 沿用已有软删除接口；取消或失败保留列表，成功通知所有工作区入口刷新。 */
  async function remove(workspace: Workspace) {
    if (disabled || removing.current || !mayDeleteWorkspace(workspace)) return;
    removing.current = true;
    setPendingId(workspace.workspaceId);
    setDeleteError('');
    onBusy(true);
    try {
      if (
        !(await confirm({
          title: `删除工作区「${workspace.name}」？`,
          content:
            '工作区及下属会话将从列表隐藏，已保存的文件和历史仍保留。有未结束任务时不能删除，暂不提供恢复入口。',
          okText: '删除工作区',
          danger: true,
        }))
      )
        return;
      await data(`/workspaces/${id(workspace.workspaceId)}`, { method: 'DELETE' });
      directory.workspaceChanged();
      list.first();
      void message.success('工作区已删除，数据保留');
    } catch (reason) {
      setDeleteError(errorMessage(reason));
    } finally {
      removing.current = false;
      setPendingId('');
      onBusy(false);
    }
  }

  /** 空间选择只改变已有分页查询，创建入口随后沿用这一归属。 */
  function scopeButton(
    value: WorkspaceScope,
    label: string,
    icon: 'folder' | 'panels',
    pending = false,
  ) {
    return (
      <button
        type="button"
        className="workspace-space-button"
        key={value}
        aria-pressed={scope === value}
        disabled={pending}
        title={label}
        onClick={() => directory.setWorkspaceScope(value)}
      >
        <Icon name={icon} />
        <span>{label}</span>
        {scope === value && <span className="workspace-space-marker" aria-hidden="true" />}
      </button>
    );
  }

  return (
    <section className="workspace-home" aria-label="工作区">
      {onCreate && (
        <div className="workspace-home-heading">
          <div>
            <h1>工作区</h1>
            <p>个人项目与团队协作，各有空间。</p>
          </div>
          <Button type="primary" icon={<Icon name="plus" />} disabled={disabled} onClick={onCreate}>
            新建工作区
          </Button>
        </div>
      )}
      <div className="workspace-home-layout">
        <aside className="workspace-spaces" aria-label="空间导航">
          <nav aria-label="工作区范围">
            <div className="workspace-space-primary">
              {scopeButton('all', '全部工作区', 'panels')}
              {scopeButton('personal', '个人空间', 'folder')}
              {scopeButton(
                `team:${PUBLIC_TEAM_ID}`,
                PUBLIC_TEAM_NAME,
                'panels',
                directory.loading ||
                  !directory.teams.some((item) => item.teamId === PUBLIC_TEAM_ID),
              )}
            </div>
            <div className="workspace-spaces-heading">
              <span>团队空间</span>
              <Tooltip title="新建团队">
                <Button
                  type="text"
                  size="small"
                  aria-label="新建团队"
                  icon={<Icon name="plus" />}
                  disabled={disabled}
                  onClick={() =>
                    openTeamCreation((created) => {
                      if (created) directory.setWorkspaceScope(`team:${created.teamId}`);
                    })
                  }
                />
              </Tooltip>
            </div>
            <div className="workspace-team-spaces" aria-busy={directory.loading}>
              {teams.map((item) =>
                scopeButton(`team:${item.teamId}`, item.name, 'panels', directory.loading),
              )}
              {!teams.length && (
                <span className="workspace-spaces-empty">
                  {directory.loading ? (
                    <>
                      <PandaLoading size={24} /> 正在加载团队…
                    </>
                  ) : directory.error ? (
                    '团队加载失败'
                  ) : (
                    '暂无团队'
                  )}
                </span>
              )}
            </div>
          </nav>
          <DesignUsage disabled={disabled} />
          {directory.error && (
            <Button size="small" type="text" onClick={directory.reload}>
              重新加载团队
            </Button>
          )}
        </aside>
        <div className="workspace-home-content">
          <div className="workspace-home-toolbar">
            <div className="workspace-scope-heading">
              <h2>{title}</h2>
              {!list.loading && !list.error && <span>{list.total} 个工作区</span>}
              <small>{visibility}</small>
            </div>
            <div className="workspace-home-tools">
              <Input
                placeholder="筛选本页工作区"
                aria-label="筛选本页工作区"
                prefix={<Icon name="search" />}
                allowClear
                value={search}
                onChange={(event) => setQuery({ scope, text: event.target.value })}
              />
              <Tooltip title="刷新工作区与团队">
                <Button
                  type="text"
                  icon={<Icon name="refresh" />}
                  aria-label="刷新工作区"
                  loading={list.loading}
                  onClick={list.reload}
                />
              </Tooltip>
            </div>
          </div>
          {(deleteError || (!list.error && directory.error)) && (
            <Alert type="error" showIcon title={deleteError || directory.error} />
          )}
          <div className="workspace-home-list" aria-busy={list.loading}>
            {list.loading ? (
              <div className="workspace-home-loading" role="status" aria-label="正在加载工作区">
                <PandaSkeleton active paragraph={{ rows: 3 }} title={false} />
              </div>
            ) : list.error ? (
              <PandaErrorState
                title="工作区加载失败"
                message={list.error}
                status={list.errorStatus}
                onRetry={list.reload}
                retryLabel="重新加载工作区"
              />
            ) : !rows.length ? (
              <div className="workspace-home-empty">
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description={search ? '没有匹配的工作区' : '此空间还没有工作区'}
                />
                {!search && onCreate && (
                  <Button disabled={disabled} onClick={onCreate} icon={<Icon name="plus" />}>
                    新建工作区
                  </Button>
                )}
              </div>
            ) : (
              groups.map((group) => (
                <section
                  className="workspace-home-group"
                  key={group.scope}
                  aria-label={`${group.name}工作区`}
                >
                  {scope === 'all' && (
                    <div className="workspace-group-heading">
                      <h3>{group.name}</h3>
                      <span>本页 {group.rows.length} 项</span>
                    </div>
                  )}
                  <div className="workspace-home-grid">
                    {group.rows.map((workspace) => (
                      <div className="workspace-home-card" key={workspace.workspaceId}>
                        <button
                          type="button"
                          className="workspace-home-row"
                          disabled={disabled}
                          onClick={() => onSelect(workspace.workspaceId)}
                        >
                          <span className="workspace-home-folder">
                            <Icon name="folder" />
                          </span>
                          <span className="workspace-home-name">
                            <strong>{workspace.name}</strong>
                            <WorkspaceAttribution workspace={workspace} />
                            <span
                              className="creator-caption"
                              title={formatCreatorLabel(
                                workspace.createdUserId,
                                workspace.creatorName,
                              )}
                            >
                              创建人：
                              {formatCreatorLabel(workspace.createdUserId, workspace.creatorName)}
                            </span>
                          </span>
                          {workspace.status !== 'ready' && (
                            <span className="workspace-home-status">
                              {workspace.status === 'preparing'
                                ? '准备中'
                                : workspace.status === 'failed'
                                  ? '准备失败'
                                  : workspace.status}
                            </span>
                          )}
                          <Icon name="chevron" />
                        </button>
                        {mayDeleteWorkspace(workspace) && (
                          <Tooltip title="删除工作区">
                            <Button
                              className="workspace-home-delete"
                              type="text"
                              danger
                              aria-label={`删除工作区：${workspace.name}`}
                              icon={<Icon name="trash" />}
                              loading={pendingId === workspace.workspaceId}
                              disabled={disabled || !!pendingId}
                              onClick={() => void remove(workspace)}
                            />
                          </Tooltip>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
              ))
            )}
          </div>
          {list.total > 20 && (
            <Pagination
              current={list.number}
              total={list.total}
              pageSize={20}
              showSizeChanger={false}
              onChange={list.setNumber}
              disabled={list.loading}
            />
          )}
        </div>
      </div>
    </section>
  );
}
