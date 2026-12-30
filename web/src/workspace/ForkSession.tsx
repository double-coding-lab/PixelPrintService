import { PUBLIC_TEAM_ID } from '../../../src/shared/publicTeam';
import PandaLoading from '../components/PandaLoading';
import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Alert, Button, Input, Modal, type ButtonProps } from 'antd';
import { ModelChoice, useModelChoice, type ModelCatalog } from './ModelChoice';
import { saveForkAttachments, saveForkDraft } from './sessionDraft';
import type { MessageAttachment } from './attachments';
import { data, errorMessage, id, page } from './api';
import type { Credential, Session, Workspace } from './types';

export type ForkSource =
  | { kind: 'plaza'; id: string }
  | ({ kind: 'session'; id: string } & (
      | { versionId: string; beforeMessageId?: never }
      | { beforeMessageId: string; versionId?: never }
      | { versionId?: never; beforeMessageId?: never }
    ));
export type ForkSessionProps = {
  source: ForkSource;
  label?: string;
  type?: ButtonProps['type'];
  size?: ButtonProps['size'];
  className?: string;
  sourceName: string;
  preferredWorkspaceId?: string;
  disabled?: boolean;
  onBusy?: (value: boolean) => void;
  onOpenSession: (workspaceId: string, sessionId: string) => void;
};

/** 每次打开新建请求标识；关闭后卸载表单，失败重试保留同一标识与输入。 */
export default function ForkSession(props: ForkSessionProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        disabled={props.disabled}
        type={props.type}
        size={props.size}
        className={props.className}
        onClick={() => setOpen(true)}
      >
        {props.label ?? '创建分支并继续'}
      </Button>
      {open && <ForkDialog {...props} onClose={() => setOpen(false)} />}
    </>
  );
}

/** 会话分支可选有写权限的工作区，广场分支限本人创建的工作区。 */
function ForkDialog({
  source,
  sourceName,
  preferredWorkspaceId,
  disabled,
  onBusy,
  onOpenSession,
  onClose,
}: ForkSessionProps & { onClose: () => void }) {
  const [clientRequestId] = useState(() => crypto.randomUUID());
  const [name, setName] = useState(() => `${sourceName.slice(0, 197)} 分支`);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [workspaceId, setWorkspaceId] = useState(preferredWorkspaceId ?? '');
  const selectedTeam = workspaces.find((row) => row.workspaceId === workspaceId)?.teamId;
  const [credential, setCredential] = useState<Credential | null>(null);
  const models = useModelChoice(workspaceId, '', false, !!workspaceId);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const fromPlaza = source.kind === 'plaza';
  const pendingRef = useRef(false);
  const mounted = useRef(false);
  const busyCallback = useRef(onBusy);
  busyCallback.current = onBusy;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (pendingRef.current) busyCallback.current?.(false);
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    /** 工作区分页使用顶层 rows/total；筛选在遍历全部可见工作区之后进行。 */
    async function readWorkspaces() {
      const rows: Workspace[] = [];
      for (let current = 1; ; current++) {
        const result = await page<Workspace>(
          `/workspaces?page=${current}&pageSize=20`,
          controller.signal,
        );
        rows.push(...result.rows);
        if (current * 20 >= result.total) break;
        if (!result.rows.length) throw new Error('工作区列表不完整，请重试');
      }
      return rows.filter(
        (workspace) =>
          workspace.status === 'ready' &&
          (workspace.teamId
            ? !fromPlaza || workspace.isOwner === true
            : workspace.isOwner !== false),
      );
    }
    void Promise.all([
      readWorkspaces(),
      data<Credential>('/credentials/figma/status', { signal: controller.signal }),
    ]).then(
      ([rows, status]) => {
        if (controller.signal.aborted) return;
        setWorkspaces(rows);
        setWorkspaceId((selected) =>
          rows.some((workspace) => workspace.workspaceId === selected)
            ? selected
            : (rows.find((workspace) => !workspace.teamId)?.workspaceId ?? ''),
        );
        setCredential(status);
        setLoading(false);
      },
      (reason) => {
        if (controller.signal.aborted) return;
        setError(errorMessage(reason));
        setCredential(null);
        setLoading(false);
      },
    );
    return () => controller.abort();
  }, [reload, fromPlaza]);

  const canCreate =
    !disabled &&
    !loading &&
    !pending &&
    !!workspaceId &&
    credential?.configured &&
    !!models.modelId &&
    !models.error;

  /** 提交前重取本人的凭据 ID，服务端核对来源访问权限、目标工作区和凭据归属。 */
  async function submit() {
    if (pendingRef.current || !canCreate) return;
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 200 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
      setError('分支名称须为 1–200 个字符，且不能包含控制字符');
      return;
    }
    pendingRef.current = true;
    setPending(true);
    onBusy?.(true);
    setError('');
    let created: Pick<Session, 'workspaceId' | 'sessionId'> & {
      draftMessage?: string;
      draftAttachments?: MessageAttachment[];
    };
    const actor = models.userId;
    try {
      const status = await data<Credential>('/credentials/figma/status');
      if (!mounted.current) return;
      setCredential(status);
      if (!status.configured || !status.credentialId) {
        throw new Error('请先在页面顶部配置本人的 Figma 凭据，再重新检查');
      }
      const catalog = await data<ModelCatalog>('/credentials/model/options');
      if (!mounted.current) return;
      if (!actor || catalog.userId !== actor) throw new Error('当前身份已变化，请刷新页面后重试');
      if (!catalog.options.some((item) => item.id === models.modelId)) {
        models.refresh();
        throw new Error('所选模型不可用，请重新选择');
      }
      const path =
        source.kind === 'session'
          ? `/sessions/${id(source.id)}/fork`
          : `/plaza/sessions/${id(source.id)}/forks`;
      created = await data<typeof created>(path, {
        method: 'POST',
        body: JSON.stringify({
          workspaceId,
          name: trimmed,
          credentialId: status.credentialId,
          modelId: models.modelId,
          clientRequestId,
          ...(source.kind === 'session' && source.versionId ? { versionId: source.versionId } : {}),
          ...(source.kind === 'session' && source.beforeMessageId
            ? { beforeMessageId: source.beforeMessageId }
            : {}),
        }),
      });
    } catch (reason) {
      if (mounted.current) {
        if ((reason as { reason?: string })?.reason === 'MODEL_OPTION_UNAVAILABLE')
          models.refresh();
        setError(errorMessage(reason));
      }
      return;
    } finally {
      pendingRef.current = false;
      if (mounted.current) {
        // 父级导航保护在 render 时读取 busy，必须先提交清除状态再导航。
        flushSync(() => {
          setPending(false);
          onBusy?.(false);
        });
      }
    }
    if (!mounted.current) return;
    if (actor && typeof created.draftMessage === 'string') {
      saveForkDraft(actor, created.workspaceId, created.sessionId, created.draftMessage);
    }
    if (actor && Array.isArray(created.draftAttachments)) {
      saveForkAttachments(actor, created.workspaceId, created.sessionId, created.draftAttachments);
    }
    models.created(created.sessionId);
    onClose();
    onOpenSession(created.workspaceId, created.sessionId);
  }

  return (
    <Modal
      title={
        source.kind === 'session' && (source.versionId || source.beforeMessageId)
          ? '创建聊天分支'
          : '创建分支并继续'
      }
      open
      onCancel={() => {
        if (!pendingRef.current) onClose();
      }}
      closable={!pending}
      keyboard={!pending}
      mask={{ closable: !pending }}
      cancelButtonProps={{ disabled: pending }}
      okText="创建分支"
      cancelText="取消"
      confirmLoading={pending}
      okButtonProps={{
        'aria-label': '创建分支',
        disabled: !canCreate,
      }}
      onOk={() => void submit()}
    >
      <div className="compact-form">
        {error && <Alert type="error" showIcon title={error} />}
        <label htmlFor="fork-workspace">{loading && <PandaLoading size={24} />}目标工作区</label>
        <select
          id="fork-workspace"
          disabled={loading || pending || disabled}
          value={workspaceId}
          onChange={(event) => setWorkspaceId(event.target.value)}
        >
          <option value="" disabled>
            {loading ? '正在读取工作区…' : '请选择工作区'}
          </option>
          {workspaces.map((workspace) => (
            <option key={workspace.workspaceId} value={workspace.workspaceId}>
              {workspace.name}
              {workspace.teamId === PUBLIC_TEAM_ID
                ? '（公共空间）'
                : workspace.teamId
                  ? '（团队）'
                  : ''}
            </option>
          ))}
        </select>
        {!loading && !error && !workspaces.length && (
          <Alert
            type="info"
            showIcon
            title={
              fromPlaza
                ? '暂无由你创建且已就绪的工作区，请前往工作台创建或准备工作区。'
                : '暂无可用的目标工作区，请先创建工作区或加入团队。'
            }
          />
        )}
        {selectedTeam && (
          <Alert
            type="warning"
            showIcon
            title={
              selectedTeam === PUBLIC_TEAM_ID
                ? '公共空间的所有用户都能查看新分支的对话、附件和代码。'
                : '目标团队成员可以查看新分支的对话、附件和代码。'
            }
          />
        )}
        <label htmlFor="fork-name">分支名称</label>
        <Input
          id="fork-name"
          maxLength={200}
          value={name}
          disabled={pending || disabled}
          onChange={(event) => setName(event.target.value)}
          onPressEnter={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            event.preventDefault();
            void submit();
          }}
        />
        {!loading && credential && !credential.configured && (
          <Alert
            type="info"
            showIcon
            title="需要本人的 Figma 凭据"
            description="请取消此窗口，在页面顶部的「Figma 凭据」中配置；配置后重新打开窗口，或点击重新检查。"
          />
        )}
        {workspaceId && (
          <>
            <span>分支模型</span>
            {models.loaded && !models.options.length && !models.failed ? (
              <Alert
                type="info"
                showIcon
                title="暂无可用模型"
                description="请在页面顶部的「模型凭据」中配置个人模型后重新检查。"
              />
            ) : (
              <ModelChoice
                choice={models}
                label="分支模型"
                disabled={!!(loading || pending || disabled)}
              />
            )}
          </>
        )}
        <Button
          disabled={pending || loading}
          onClick={() => {
            models.refresh();
            setReload((value) => value + 1);
          }}
        >
          重新检查工作区和凭据
        </Button>
        <p className="muted">
          {source.kind === 'session'
            ? source.beforeMessageId
              ? '恢复这条消息发送前的产物与更早对话。原消息与截图会放入新会话输入框，修改后再发送，不会自动执行。历史基线不可用时无法创建分支。'
              : source.versionId
                ? '从这个冻结版本恢复产物和对应的对话历史，新分支不会自动执行。'
                : '将复制当前会话最新保存的对话和代码到你的工作区。分支使用你自己的 Figma 凭据。'
            : '将复制公开聊天和当前代码，在你的工作区独立继续，使用你自己的 Figma 凭据。源作品保持不变。'}
          选中的模型用于下一条消息，发送前可以更换。
        </p>
      </div>
    </Modal>
  );
}
