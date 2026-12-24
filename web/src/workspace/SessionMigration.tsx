import PandaLoading from '../components/PandaLoading';
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { Alert, Button, Modal } from 'antd';
import { data, errorMessage, id, page } from './api';
import { mayRenameSession } from './managementPermissions';
import { useTeams } from './TeamSettings';
import type { Session, Workspace } from './types';
import './sessionMigration.css';

/** 主应用提供已有离开保护，成功跳转不再次询问同一份草稿。 */
export const SessionMigrationNavigation = createContext<{
  prepare: () => Promise<boolean>;
  complete: (session: Session) => void;
  follow: (session: Session) => void;
} | null>(null);

/** 运行状态独立核对，避免摘要缺少 activeRunId 时误开放入口。 */
export function migrationRunning(session: Session) {
  return (
    ['queued', 'running', 'stopping', 'waiting_input', 'interrupted'].includes(
      session.activeRunStatus ?? '',
    ) || !!session.activeRunId
  );
}

/** 迁移保留会话标识；工作区目录的读取权限与最终写入权限分别核对。 */
export default function SessionMigration({
  session,
  disabled,
  onBusy,
}: {
  session: Session;
  disabled?: boolean;
  onBusy: (busy: boolean) => void;
}) {
  const navigation = useContext(SessionMigrationNavigation);
  const directory = useTeams();
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Workspace[]>([]);
  const [target, setTarget] = useState('');
  const [loading, setLoading] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const locked = useRef(false);
  const mounted = useRef(false);
  const busyCallback = useRef(onBusy);
  busyCallback.current = onBusy;
  const running = migrationRunning(session);
  const runningHint =
    session.activeRunStatus === 'interrupted'
      ? '中断轮次需先“结束当前轮次”，再迁移会话'
      : '请等待当前任务结束后迁移；仅停止执行仍可能保留未结束轮次';
  const allowed = mayRenameSession(session);
  const latest = useRef({ disabled, running, allowed });
  latest.current = { disabled, running, allowed };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (locked.current) busyCallback.current(false);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setRows([]);
    setTarget('');
    setLoading(true);
    setError('');
    /** 不使用顶部的归属筛选，遍历服务端当前授权的全部分页。 */
    async function load() {
      const workspaces = new Map<string, Workspace>();
      let count = 0;
      for (let number = 1; ; number++) {
        const result = await page<Workspace>(
          `/workspaces?page=${number}&pageSize=100`,
          controller.signal,
        );
        for (const workspace of result.rows) workspaces.set(workspace.workspaceId, workspace);
        count += result.rows.length;
        if (count >= result.total) break;
        if (!result.rows.length) throw new Error('工作区列表不完整，请重新读取');
      }
      if (controller.signal.aborted) return;
      setRows([...workspaces.values()].filter((row) => row.workspaceId !== session.workspaceId));
      setLoading(false);
    }
    void load().catch((reason) => {
      if (!controller.signal.aborted) {
        setError(errorMessage(reason));
        setLoading(false);
      }
    });
    return () => controller.abort();
  }, [open, reload, session.workspaceId]);

  const destinations = rows.filter(
    (row) =>
      row.status === 'ready' &&
      (row.isOwner === true ||
        (!!row.teamId && directory.teams.some((team) => team.teamId === row.teamId))),
  );

  /** 离开获准后才写入；失败保留选择和草稿，不自动重试有副作用的请求。 */
  async function migrate() {
    if (
      locked.current ||
      disabled ||
      running ||
      !allowed ||
      !navigation ||
      loading ||
      directory.loading ||
      directory.error ||
      !destinations.some((row) => row.workspaceId === target)
    )
      return;
    locked.current = true;
    setPending(true);
    setError('');
    let moved: Session | undefined;
    let ownsBusy = false;
    try {
      if (!(await navigation.prepare()) || !mounted.current) return;
      if (latest.current.disabled || latest.current.running || !latest.current.allowed) return;
      ownsBusy = true;
      onBusy(true);
      moved = await data<Session>(`/sessions/${id(session.sessionId)}/migrate`, {
        method: 'POST',
        body: JSON.stringify({ workspaceId: target, expectedWorkspaceId: session.workspaceId }),
      });
    } catch (reason) {
      if (mounted.current) setError(errorMessage(reason));
    } finally {
      locked.current = false;
      if (ownsBusy) onBusy(false);
      if (mounted.current) setPending(false);
    }
    if (moved && mounted.current) {
      setOpen(false);
      directory.workspaceChanged();
      navigation.complete(moved);
    }
  }

  if (!allowed || !navigation) return null;
  return (
    <>
      <Button
        size="small"
        disabled={disabled || running}
        title={running ? runningHint : undefined}
        onClick={() => setOpen(true)}
      >
        迁移到工作区
      </Button>
      <Modal
        title="迁移会话到工作区"
        open={open}
        onCancel={() => {
          if (!locked.current) setOpen(false);
        }}
        closable={!pending}
        keyboard={!pending}
        mask={{ closable: !pending }}
        cancelText="取消"
        okText="确认迁移"
        confirmLoading={pending}
        cancelButtonProps={{ disabled: pending }}
        okButtonProps={{
          disabled:
            disabled ||
            running ||
            loading ||
            directory.loading ||
            !!directory.error ||
            !target ||
            !destinations.some((row) => row.workspaceId === target),
        }}
        onOk={() => void migrate()}
      >
        <div className="session-migration-form">
          <Alert
            type="warning"
            showIcon
            title="迁移将改变会话的访问范围"
            description="目标工作区成员可访问此会话及其对话、文件，原工作区成员可能失去访问权限。会话 ID 保持不变。迁移只改变私有会话及自动版本的来源访问权限，手动版本和广场公开生命周期独立。已公开发布的作品及已下载内容不会因迁移撤回。"
          />
          {session.repository && (
            <p>
              已导入的仓库代码和未推送的修改会随会话共享。迁移不会推送代码，也不会转移仓库凭据。
            </p>
          )}
          {(error || directory.error) && (
            <Alert type="error" showIcon title={error || directory.error} />
          )}
          {running && <Alert type="info" title={runningHint} />}
          <p>迁移前需处理待发送消息，并等待版本保存完成。中断轮次需先“结束当前轮次”。</p>
          <label htmlFor="session-migration-target">
            {loading && <PandaLoading size={24} />}目标工作区
          </label>
          <select
            id="session-migration-target"
            value={target}
            disabled={loading || directory.loading || pending || disabled || running}
            onChange={(event) => setTarget(event.target.value)}
          >
            <option value="" disabled>
              {loading ? '正在读取工作区…' : '请选择工作区'}
            </option>
            {destinations.map((row) => (
              <option key={row.workspaceId} value={row.workspaceId}>
                {row.name}（
                {row.teamId
                  ? directory.teams.find((team) => team.teamId === row.teamId)?.name || '团队'
                  : '个人'}
                ）
              </option>
            ))}
          </select>
          {!loading && !directory.loading && !error && !directory.error && !destinations.length && (
            <p>暂无可迁移的目标工作区。</p>
          )}
          <Button
            disabled={pending || loading}
            onClick={() => {
              setReload((value) => value + 1);
              directory.reload();
            }}
          >
            重新读取工作区
          </Button>
        </div>
      </Modal>
    </>
  );
}
