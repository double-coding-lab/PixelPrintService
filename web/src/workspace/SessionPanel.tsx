import { splitElements, withElements } from './elementReference';
import { PreviewSpaceContext, usePreviewSplit } from './previewSplit';
import { BrowserAdvice } from './BrowserAdvice';
import { hasDesignLink, repositoryRequest, type RepositoryMode } from './repositoryRequest';
import { useModelChoice, ModelChoice } from './ModelChoice';
import { RequestTeamAccess } from './TeamJoinInbox';
import PandaErrorState from '../components/PandaErrorState';
import PandaLoading from '../components/PandaLoading';
import { RepositoryDelivery } from './Repository';
import { useSessionTitle, type SessionTitle } from './useSessionTitle';
import SessionPeople from './SessionPeople';
import DesignToolIcon from '../components/DesignToolIcon';
import ActionMenu from '../components/ActionMenu';
import FailureNotice, { CredentialSettingsShortcut } from './FailureNotice';
import { mayRenameSession } from './managementPermissions';
import DeleteRound from './DeleteRound';
import ForkSession from './ForkSession';
import { SessionBranchContext } from './SessionBranchContext';
import SessionSharing from './SessionSharing';
import SessionMigration, { SessionMigrationNavigation } from './SessionMigration';
import { findPagedEntry, revealPagedOverview } from './pagedContent';
import React, {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { Alert, Button, Input, Skeleton, Tag } from 'antd';
import { data, errorMessage, id, loadFailure, type LoadFailure } from './api';
import {
  applySessionEvent,
  diagnosticsRevision,
  getPendingQuestion,
  describeEvent,
  getEventFailure,
  isRoutineInterruption,
  isTextSnapshot,
  mergeTimeline,
  mergeSessionSnapshot,
  timelineEventKinds,
} from './timeline';
import FilesPanel from './FilesPanel';
import ComposerJsonUpload from './ComposerJsonUpload';
import { splitUploads, withUploads } from './uploadSessionJson';
import type { FileUploadHandle } from './ComposerJsonUpload';
import { UploadCards, useComposerDrop } from './UploadCards';
import MessageImages from './MessageImages';
import { createImageDraft, imageTypes, messageInput, type DraftImage } from './attachments';
import type { Session, TimelineEntry, TimelinePage } from './types';
import Icon from '../components/Icon';
import ConversationView, { ConversationDivider } from './ConversationView';
import MarkdownMessage from '../components/MarkdownMessage';
import LazyDetails from './LazyDetails';
import ConversationRound from './ConversationRound';
import { groupConversationRounds } from './roundProjection';
import MessageQueue from './MessageQueue';
import { useMessageQueue } from './useMessageQueue';
import QuestionPanel from './QuestionPanel';
import DiagnosticsPanel from './DiagnosticsPanel';
import ExecutionProgress from './ExecutionProgress';
import { useSessionDraft } from './useSessionDraft';

/** 只展示投影后的诊断文本，旧事件保持原有时间线文案。 */
export function TimelineEvent({
  entry,
  onLayoutChange,
}: {
  entry: TimelineEntry;
  onLayoutChange?: () => void;
}) {
  if (isRoutineInterruption(entry)) return null;
  if (entry.kind === 'text_delta' && (!isTextSnapshot(entry) || entry.data.status === 'discarded'))
    return null;
  if (
    (entry.kind === 'text_delta' ||
      (entry.kind === 'message' && entry.data?.role === 'assistant')) &&
    typeof entry.data.text === 'string'
  )
    return (
      <>
        <MessageImages attachments={entry.data.attachments} onLoad={onLayoutChange} />
        <MarkdownMessage text={entry.data.text} onLayoutChange={onLayoutChange} />
        {entry.kind === 'text_delta' && (
          <span className="connection" role="status">
            {entry.data.status === 'streaming' ? '正在生成…' : '回复已中断 · 未完成'}
          </span>
        )}
      </>
    );
  if (entry.kind === 'message' && entry.data?.role === 'user') {
    const { text: rawMessage, files } = splitUploads(
      typeof entry.data.text === 'string' ? entry.data.text : '',
    );
    const { text, elements } = splitElements(rawMessage);
    return (
      <>
        <MessageImages attachments={entry.data.attachments} onLoad={onLayoutChange} />
        <UploadCards files={files} />
        <ElementTags elements={elements} />
        {text && <MarkdownMessage text={text} onLayoutChange={onLayoutChange} />}
      </>
    );
  }
  const failure = getEventFailure(entry);
  if (entry.kind === 'run_status' && entry.data.status === 'interrupted')
    return (
      <div className="interruption-notice">
        <span className="interruption-summary">
          <Icon name="pause" />
          {failure ? '执行已暂停，文件和对话已保留' : describeEvent(entry)}
          {failure && <CredentialSettingsShortcut reason={failure.code} />}
        </span>
        {typeof entry.runId === 'string' && /^[\w-]{1,128}$/.test(entry.runId) && (
          <div className="failure-details">
            runId：<code>{entry.runId}</code>
          </div>
        )}
        {failure && (
          <LazyDetails summary="查看详情" onOpenChange={onLayoutChange}>
            {() => (
              <div className="failure-details">
                <div>{failure.suggestion}</div>
                <div>排查编号：{failure.errorId ?? '未提供'}</div>
              </div>
            )}
          </LazyDetails>
        )}
      </div>
    );
  if (!failure) return <span className="event-content">{describeEvent(entry)}</span>;
  return (
    <FailureNotice
      failure={failure}
      title={describeEvent(entry)}
      toolLabel={failure.tool ? failure.tool : undefined}
      onLayoutChange={onLayoutChange}
    />
  );
}

/** 先取得会话归属，再补齐历史并订阅；切换只关闭订阅，不操作后台执行。 */
export default function SessionPanel({
  team = false,
  sessionId,
  workspaceId,
  onDirty,
  onBusy,
  blocked,
  onBack,
  onOpenSession,
  onNameChange,
}: {
  team?: boolean;
  sessionId: string;
  workspaceId: string;
  onDirty: (dirty: boolean) => void;
  onBusy: (busy: boolean) => void;
  blocked?: boolean;
  onBack?: () => void;
  onOpenSession?: (workspaceId: string, sessionId: string) => void;
  onNameChange?: (title: SessionTitle) => void;
}) {
  const migrationNavigation = useContext(SessionMigrationNavigation);
  const followMigration = useRef(migrationNavigation?.follow);
  followMigration.current = migrationNavigation?.follow;
  const migrationPending = useRef(false);
  const [session, setSession] = useState<Session | null>(null);
  useSessionTitle(session, sessionId, workspaceId, onNameChange);
  const [loadedSessionId, setLoadedSessionId] = useState('');
  const [entries, setEntries] = useState<TimelineEntry[]>([]);
  const [hasEarlier, setHasEarlier] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [historyNotice, setHistoryNotice] = useState('');
  const earlierCursor = useRef(0);
  const earlierRequest = useRef<AbortController | null>(null);
  const historyAnchor = useRef<{ height: number; top: number; revealSeq?: number } | null>(null);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [diagnosticsSeq, setDiagnosticsSeq] = useState(0);
  const [connection, setConnection] = useState('正在读取会话');
  const [error, setError] = useState<LoadFailure>();
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [savingName, setSavingName] = useState(false);
  const [nameError, setNameError] = useState('');
  const nameSaving = useRef(false);

  /** 标题写入独立于任务执行，成功后立即更新当前页和左侧菜单。 */
  async function saveName(event: React.FormEvent) {
    event.preventDefault();
    if (nameSaving.current || !mayRenameSession(session)) return;
    if (!nameDraft.trim()) {
      setNameError('请输入会话名称');
      return;
    }
    nameSaving.current = true;
    setSavingName(true);
    setNameError('');
    try {
      const result = await data<Session>(`/sessions/${sessionId}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: nameDraft.trim() }),
      });
      setSession((current) => mergeSessionSnapshot(current, result, sessionId));
      setEditingName(false);
    } catch (reason) {
      setNameError(errorMessage(reason));
    } finally {
      nameSaving.current = false;
      setSavingName(false);
    }
  }
  const [retry, setRetry] = useState(0);
  const [fileRefresh, setFileRefresh] = useState(0);
  const [versionRefresh, setVersionRefresh] = useState(0);
  const [previewRevision, setPreviewRevision] = useState(0);
  const [queueRevision, setQueueRevision] = useState(0);
  const queue = useMessageQueue(sessionId, queueRevision);
  const [images, setImages] = useState<DraftImage[]>([]);
  const [imageError, setImageError] = useState('');
  const imageDraft = useRef<ReturnType<typeof createImageDraft> | null>(null);
  const composer = useRef<React.ComponentRef<typeof Input.TextArea>>(null);
  const imagePicker = useRef<HTMLInputElement | null>(null);
  const sendingLock = useRef(false);
  const [uploadingFiles, setUploadingFiles] = useState(false);
  const [fileUploadError, setFileUploadError] = useState('');
  const attachmentsBlocked = uploadingFiles || images.some((image) => image.status !== 'ready');
  const models = useModelChoice(workspaceId, sessionId, team, true, session?.lastModelId);
  const draft = useSessionDraft(workspaceId, sessionId);
  const { text: draftPrompt, files: uploads } = splitUploads(draft.text);
  const { text: prompt, elements } = splitElements(draftPrompt);
  const currentText = useRef(draft.text);
  currentText.current = draft.text;
  const filePicker = useRef<FileUploadHandle>(null);
  function updateText(next: string) {
    currentText.current = next;
    draft.setText(next);
  }
  function setPrompt(value: string) {
    updateText(withUploads(withElements(value, elements), uploads));
  }
  const drop = useComposerDrop((files) => {
    if (sending) return;
    const pictures = files.filter((f) => imageTypes.includes(f.type));
    const documents = files.filter((f) => !imageTypes.includes(f.type));
    if (pictures.length) imageDraft.current?.add(pictures);
    if (documents.length) filePicker.current?.add(documents);
  });
  const hasMessage = !!draft.text.trim() || images.length > 0;
  const [answerDirty, setAnswerDirty] = useState(false);
  const currentSessionId = useRef(sessionId);
  currentSessionId.current = sessionId;
  const [sending, setSending] = useState(false);
  const [previewHost, setPreviewHost] = useState<HTMLDivElement | null>(null);
  const [outgoing, setOutgoing] = useState<{ text: string; edited: boolean } | null>(null);
  const [controlling, setControlling] = useState(false);
  const resumeRequest = useRef<{ runId: string; clientRequestId: string } | null>(null);
  const [sendError, setSendError] = useState<LoadFailure>();
  const [focused, setFocused] = useState(false);
  const [repositoryMode, setRepositoryMode] = useState<RepositoryMode>('modify');
  const restoring = !!session?.repository && repositoryMode !== 'modify';
  const split = usePreviewSplit(sessionId, 18, session?.repository ? 'repository' : 'design');
  const pending = useRef<{
    content: string;
    attachmentIds?: string[];
    clientRequestId: string;
  } | null>(null);
  const pendingDelivery = useRef<{
    clientRequestId: string;
    mode: 'queue' | 'guidance';
    queued: boolean;
    modelId?: string;
  } | null>(null);
  const mounted = useRef(true);
  const timeline = useRef<HTMLOListElement>(null);
  const followLatest = useRef(true);
  const path = `/sessions/${id(sessionId)}`;
  const waiting = session?.sessionId === sessionId && session.activeRunStatus === 'waiting_input';
  const question = waiting ? getPendingQuestion(session?.pendingQuestion) : null;
  const canStop = Boolean(
    session?.activeRunId && !waiting && session.activeRunStatus !== 'interrupted',
  );
  const canResume = Boolean(session?.activeRunId && session.activeRunStatus === 'interrupted');
  const stopping = session?.activeRunStatus === 'stopping';
  /** 归属以重新鉴权后的摘要为准，不把旧工作区缓存写回当前路由。 */
  function acceptSnapshot(latest: Session) {
    if (!mounted.current || currentSessionId.current !== sessionId) return;
    if (latest.workspaceId !== workspaceId) {
      setLoadedSessionId('');
      setError({ message: '会话已迁移到其他工作区，请进入新位置；未提交内容仍保留。' });
      followMigration.current?.(latest);
      return;
    }
    setSession((current) => mergeSessionSnapshot(current, latest, sessionId));
  }
  const canQueueMessage = hasMessage && !waiting;
  const guideCurrent = Boolean(
    session?.activeRunId &&
      (session.activeRunStatus === 'running' || session.activeRunStatus === 'queued'),
  );
  const actionLabel = canQueueMessage
    ? !guideCurrent && ((session?.activeRunId && !canResume) || queue.items.length)
      ? '加入消息队列'
      : '发送给 Agent'
    : canStop
      ? stopping
        ? '正在暂停执行'
        : session?.activeRunStatus === 'queued'
          ? '取消排队'
          : '暂停执行'
      : canResume
        ? '继续任务'
        : '发送给 Agent';
  /** 停止写入服务端状态；继续复用同一请求标识，断网重试不会重复创建轮次。 */
  async function controlRun(action: 'stop' | 'resume') {
    if (controlling || sending || !session?.activeRunId) return;
    const runId = session.activeRunId;
    if (action === 'resume' && resumeRequest.current?.runId !== runId)
      resumeRequest.current = { runId, clientRequestId: crypto.randomUUID() };
    setControlling(true);
    setSendError(undefined);
    onBusy(true);
    try {
      await data(`${path}/${action}`, {
        method: 'POST',
        body: JSON.stringify(action === 'resume' ? resumeRequest.current : { runId }),
      });
      const latest = await data<Session>(path);
      acceptSnapshot(latest);
      if (action === 'resume') resumeRequest.current = null;
    } catch (reason) {
      if (mounted.current) setSendError(loadFailure(reason));
    } finally {
      onBusy(false);
      if (mounted.current) setControlling(false);
    }
  }
  /** 回答后读回可信摘要；晚到响应不能覆盖新 seq 或另一会话。 */
  async function refreshQuestion() {
    const latest = await data<Session>(path);
    acceptSnapshot(latest);
  }
  /** 会话文本由草稿 hook 隔离恢复，附件和回答状态仅留当前页面。 */
  useEffect(() => {
    setRepositoryMode('modify');
    setImages([]);
    setImageError('');
    setFileUploadError('');
    sendingLock.current = false;
    setSending(false);
    setOutgoing(null);
    setDiagnosticsOpen(false);
    setDiagnosticsSeq(0);
    setAnswerDirty(false);
    pending.current = null;
    pendingDelivery.current = null;
  }, [sessionId]);
  useEffect(() => {
    const draft = createImageDraft({ sessionId, onChange: setImages, onError: setImageError });
    imageDraft.current = draft;
    return () => draft.dispose();
  }, [sessionId]);
  useEffect(() => {
    // 在图片控制器创建、actor核对完成之后交接；上传中的本地图片不会被覆盖。
    if (draft.attachments.length && imageDraft.current) {
      imageDraft.current.restore(draft.takeAttachments());
    }
  }, [sessionId, draft.attachments]);
  /** 缩放、全屏与列宽变化后仍尊重用户是否正在阅读历史。 */
  const followLayout = useCallback(() => {
    requestAnimationFrame(() => {
      if (timeline.current && followLatest.current)
        timeline.current.scrollTop = timeline.current.scrollHeight;
    });
  }, []);
  /** 首次展示历史时定位最新消息；实时更新仅在用户仍靠近底部时跟随。 */
  useLayoutEffect(() => {
    const list = timeline.current;
    if (list && historyAnchor.current) {
      const anchor = historyAnchor.current;
      list.scrollTop = anchor.top + list.scrollHeight - anchor.height;
      historyAnchor.current = null;
      if (anchor.revealSeq !== undefined) {
        const target = findPagedEntry(list, anchor.revealSeq);
        if (target) revealPagedOverview(list, target);
      }
    } else if (list && followLatest.current) list.scrollTop = list.scrollHeight;
  }, [entries, loadedSessionId, previewHost]);
  const hasDraft = !!draft.text || answerDirty || images.length > 0 || uploadingFiles;
  useEffect(() => {
    onDirty(hasDraft);
  }, [hasDraft, onDirty]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  /** 网络失败重试相同内容沿用请求 ID，避免重复排队；收到结果后才清空输入。 */
  async function send(mode?: 'queue') {
    if (
      uploadingFiles ||
      sendingLock.current ||
      sending ||
      controlling ||
      queue.pending ||
      !session
    )
      return;
    const request = repositoryRequest(
      session.repository ? repositoryMode : 'modify',
      draft.text,
      images.length > 0,
    );
    if (request.content === undefined) {
      setSendError({ message: request.error });
      return;
    }
    const input = messageInput(request.content, images, pending.current);
    if (!input) return;
    const delivery: NonNullable<typeof pendingDelivery.current> =
      pendingDelivery.current?.clientRequestId === input.clientRequestId
        ? pendingDelivery.current
        : {
            clientRequestId: input.clientRequestId,
            modelId: mode || !guideCurrent ? models.modelId : undefined,
            mode: mode ?? (guideCurrent ? 'guidance' : 'queue'),
            queued:
              (!!session.activeRunId && !canResume) || queue.items.length > 0 || mode === 'queue',
          };
    if (mode && delivery.mode !== mode) {
      setSendError({ message: '上一条发送尚未确认，请先按原方式重试' });
      return;
    }
    if (
      delivery.mode !== 'guidance' &&
      (!delivery.modelId || models.error || delivery.modelId !== models.modelId)
    ) {
      setSendError({ message: models.error || '上一条发送尚未确认，请使用原模型重试' });
      return;
    }
    const payload = { ...input, ...(delivery.modelId ? { modelId: delivery.modelId } : {}) };
    const clearSentDraft = draft.capture();
    pending.current = input;
    pendingDelivery.current = delivery;
    sendingLock.current = true;
    setSending(true);
    if (session.repository) setOutgoing({ text: input.content, edited: false });
    setSendError(undefined);
    onBusy(true);
    try {
      if (delivery.queued) {
        await queue.submit(payload, delivery.mode);
      } else {
        await data<{ runId: string; status: string }>(`${path}/messages`, {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      }
      clearSentDraft();
      if (!mounted.current || currentSessionId.current !== sessionId) return;
      pending.current = null;
      pendingDelivery.current = null;
      setRepositoryMode('modify');
      imageDraft.current?.clear();
      setOutgoing(null);
      // 已收到发送回执。摘要刷新失败不应让用户重复发送同一条消息。
      try {
        acceptSnapshot(await data<Session>(path));
      } catch {
        if (mounted.current && currentSessionId.current === sessionId)
          setRetry((value) => value + 1);
      }
    } catch (reason) {
      if (mounted.current && currentSessionId.current === sessionId) {
        const problem = loadFailure(reason);
        if (
          problem.reason === 'MODEL_OPTION_UNAVAILABLE' ||
          problem.reason === 'MODEL_CREDENTIAL_UNAVAILABLE'
        ) {
          pending.current = null;
          pendingDelivery.current = null;
          models.refresh();
        }
        setSendError(problem);
      }
    } finally {
      if (currentSessionId.current === sessionId) {
        sendingLock.current = false;
        onBusy(false);
        if (mounted.current) {
          setSending(false);
          setOutgoing(null);
        }
      }
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    let source: EventSource | undefined;
    let checkingLogin = false;
    setError(undefined);
    setConnection('正在补读事件');
    setLoadingEarlier(false);
    setHistoryNotice('');
    /** 首屏只取最新页，完整历史由向前分页读取，实时事件继续按 cursor 补读。 */
    async function connect() {
      const [snapshot, page] = await Promise.all([
        data<Session>(path, { signal: controller.signal }),
        data<TimelinePage>(`${path}/timeline?view=summary&beforeSeq=0&limit=200`, {
          signal: controller.signal,
        }),
      ]);
      if (controller.signal.aborted) return;
      if (snapshot.workspaceId !== workspaceId) {
        acceptSnapshot(snapshot);
        return;
      }
      setSession((current) => mergeSessionSnapshot(current, snapshot, sessionId));
      const history = mergeTimeline([], page.entries, sessionId, Infinity);
      let cursor = page.nextSeq;
      earlierCursor.current = page.previousSeq ?? page.entries[0]?.seq ?? 0;
      setHasEarlier(page.hasMore);
      setHistoryError('');
      /** 补读期间可能已领取或结束轮次，重新取得摘要，避免头部状态落后于历史。 */
      const latest = await data<Session>(path, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (latest.workspaceId !== workspaceId) {
        acceptSnapshot(latest);
        return;
      }
      setSession((current) => mergeSessionSnapshot(current, latest, sessionId));
      setEntries(history);
      setDiagnosticsSeq(diagnosticsRevision(history));
      setFileRefresh((value) => value + 1);
      setVersionRefresh((value) => value + 1);
      setConnection('连接中');
      setLoadedSessionId(sessionId);
      source = new EventSource(`/api/d2c${path}/events?view=summary&afterSeq=${cursor}`);
      source.onopen = () => {
        if (!controller.signal.aborted) setConnection('实时连接正常');
      };
      source.onerror = async () => {
        if (!controller.signal.aborted)
          setConnection(
            source?.readyState === EventSource.CLOSED
              ? '连接已关闭，请重连'
              : '连接断开，正在自动重连',
          );
        /** EventSource 隐藏 HTTP 状态；断线时核对一次登录，401 沿用统一浏览器跳转。 */
        if (controller.signal.aborted || checkingLogin) return;
        checkingLogin = true;
        try {
          const latest = await data<Session>(path, { signal: controller.signal });
          if (
            !controller.signal.aborted &&
            !migrationPending.current &&
            latest.workspaceId !== workspaceId
          ) {
            source?.close();
            acceptSnapshot(latest);
          }
        } catch (reason) {
          if (
            !controller.signal.aborted &&
            [401, 403, 404].includes((reason as { status?: number }).status ?? 0)
          ) {
            source?.close();
            setLoadedSessionId('');
            setSession(null);
            setError(loadFailure(reason));
          }
        } finally {
          checkingLogin = false;
        }
      };
      /** 用户消息与状态沿用同一 cursor；文件变化才刷新文件列表。 */
      const receive = (event: MessageEvent<string>) => {
        if (controller.signal.aborted) return;
        try {
          const entry = JSON.parse(event.data) as TimelineEntry;
          if (
            entry.sessionId !== sessionId ||
            !Number.isSafeInteger(entry.seq) ||
            entry.seq <= 0 ||
            !timelineEventKinds.some((kind) => kind === entry.kind) ||
            !entry.data ||
            typeof entry.data !== 'object'
          )
            return;
          cursor = Math.max(cursor, entry.seq);
          if (entry.kind === 'session_changed') {
            if (entry.data.removedRound) removeRound(entry.data.removedRound);
            const relocation = entry.data as typeof entry.data & { workspaceId?: string };
            if (
              typeof relocation.workspaceId === 'string' &&
              relocation.workspaceId !== workspaceId
            ) {
              // 本页发起的迁移由写请求回执导航，不能让 SSE 抢先卸载弹窗或重复询问草稿。
              if (migrationPending.current) return;
              source?.close();
              setLoadedSessionId('');
              setConnection('会话归属已变更，正在重新核对访问权限');
              void data<Session>(path, { signal: controller.signal }).then(
                (latest) => {
                  if (controller.signal.aborted) return;
                  if (latest.workspaceId === workspaceId) setRetry((value) => value + 1);
                  else acceptSnapshot(latest);
                },
                (reason) => {
                  if (!controller.signal.aborted) {
                    setSession(null);
                    setError(loadFailure(reason));
                  }
                },
              );
              return;
            }
            setSession((current) => applySessionEvent(current, entry));
            return;
          }
          if (entry.kind === 'stage' && entry.data.action === 'message_queue')
            setQueueRevision((value) => value + 1);
          /** 预览完成通知只纯查状态，不进入聊天、流程或触发 ensure。 */
          if (entry.kind === 'preview_changed') {
            if (entry.data.status === 'changed') setPreviewRevision((value) => value + 1);
            setSession((current) => applySessionEvent(current, entry));
            return;
          }
          setDiagnosticsSeq((seq) => diagnosticsRevision([entry], seq));
          setEntries((current) => mergeTimeline(current, [entry], sessionId, Infinity));
          if (
            entry.kind === 'file_changed' ||
            (entry.kind === 'run_status' && entry.data.validation)
          )
            setFileRefresh((value) => value + 1);
          if (entry.kind === 'version_changed') setVersionRefresh((value) => value + 1);
          setSession((current) => applySessionEvent(current, entry));
        } catch {
          source?.close();
          setConnection('事件格式异常，请重连');
        }
      };
      for (const kind of timelineEventKinds) source.addEventListener(kind, receive);
      source.addEventListener('stream_error', () => {
        source?.close();
        setConnection('事件读取失败，请重连');
      });
    }
    connect().catch((reason) => {
      if (!controller.signal.aborted) {
        setError(loadFailure(reason));
        setConnection('连接失败');
      }
    });
    return () => {
      controller.abort();
      earlierRequest.current?.abort();
      earlierRequest.current = null;
      source?.close();
    };
  }, [path, sessionId, workspaceId, retry]);
  /** 删除回执与实时通知可重复到达。取消旧分页请求，保留其余已展开的历史与输入草稿。 */
  function removeRound(removed: NonNullable<TimelineEntry['data']['removedRound']>) {
    if (currentSessionId.current !== sessionId) return;
    earlierRequest.current?.abort();
    setEntries((current) =>
      current.filter((entry) =>
        'runIds' in removed
          ? !entry.runId || !removed.runIds.includes(entry.runId)
          : entry.data.forkRound !== removed.forkRound,
      ),
    );
  }
  /** 自动补读保留阅读位置，点击加载则展开并定位新增记录；切换会话取消请求。 */
  async function loadEarlier(reveal = false) {
    if (!hasEarlier || earlierRequest.current || !earlierCursor.current) return;
    const controller = new AbortController();
    earlierRequest.current = controller;
    setLoadingEarlier(true);
    setHistoryError('');
    if (reveal) setHistoryNotice('');
    try {
      const page = await data<TimelinePage>(
        `${path}/timeline?view=summary&beforeSeq=${earlierCursor.current}&limit=500`,
        { signal: controller.signal },
      );
      if (controller.signal.aborted || currentSessionId.current !== sessionId) return;
      const next = page.previousSeq ?? page.entries[0]?.seq ?? 0;
      if (page.hasMore && (!next || next >= earlierCursor.current))
        throw new Error('历史分页游标无效');
      const loaded = new Set(entries.map((entry) => entry.seq));
      const added = page.entries.filter((entry) => !loaded.has(entry.seq));
      setHistoryNotice(added.length ? '' : '暂无更早记录');
      const list = timeline.current;
      if (list) {
        followLatest.current = false;
        historyAnchor.current = {
          height: list.scrollHeight,
          top: list.scrollTop,
          ...(reveal && added.length ? { revealSeq: added[0].seq } : {}),
        };
      }
      earlierCursor.current = next;
      setHasEarlier(page.hasMore);
      setEntries((current) => mergeTimeline(page.entries, current, sessionId, Infinity));
    } catch (reason) {
      if (!controller.signal.aborted) setHistoryError(errorMessage(reason));
    } finally {
      if (earlierRequest.current === controller) {
        earlierRequest.current = null;
        setLoadingEarlier(false);
      }
    }
  }
  /** 初次历史和最新摘要一起就绪后再展示，避免空态、旧内容及滚动定位闪现。 */
  if (loadedSessionId !== sessionId) {
    return (
      <section className="session-main" aria-busy={!error}>
        <div className="session-loading" role={error ? undefined : 'status'}>
          {error ? (
            <PandaErrorState
              {...error}
              title="聊天记录加载失败"
              action={
                <RequestTeamAccess
                  key={workspaceId + '/' + sessionId}
                  workspaceId={workspaceId}
                  sessionId={sessionId}
                  status={error.status}
                />
              }
              missingTitle="会话不存在"
              onBack={onBack}
              onRetry={() => setRetry((value) => value + 1)}
            />
          ) : (
            <div className="chat-skeleton" aria-label="正在加载聊天记录">
              <div className="chat-skeleton-heading" aria-hidden="true">
                <PandaLoading size={32} />
                <Skeleton.Input active size="small" />
                <Skeleton.Button active size="small" />
              </div>
              <div className="chat-skeleton-messages" aria-hidden="true">
                <div className="chat-skeleton-user">
                  <Skeleton active title={false} paragraph={{ rows: 2, width: ['90%', '65%'] }} />
                </div>
                <div className="chat-skeleton-assistant">
                  <Skeleton
                    active
                    title={{ width: '24%' }}
                    paragraph={{ rows: 4, width: ['96%', '88%', '94%', '58%'] }}
                  />
                </div>
                <div className="chat-skeleton-user">
                  <Skeleton active title={false} paragraph={{ rows: 1, width: '80%' }} />
                </div>
                <div className="chat-skeleton-assistant">
                  <Skeleton
                    active
                    title={{ width: '20%' }}
                    paragraph={{ rows: 3, width: ['92%', '98%', '68%'] }}
                  />
                </div>
              </div>
            </div>
          )}
        </div>
      </section>
    );
  }
  /** 打开会话标题编辑框。 */
  function startRename() {
    setNameDraft(session?.name ?? '');
    setNameError('');
    setEditingName(true);
  }

  return (
    <section className="session-main">
      <DiagnosticsPanel
        key={sessionId}
        sessionId={sessionId}
        open={diagnosticsOpen}
        revision={diagnosticsSeq}
        onClose={() => setDiagnosticsOpen(false)}
      />
      <div className="session-heading">
        <div>
          {editingName && mayRenameSession(session) ? (
            <form className="session-name-edit" onSubmit={saveName}>
              <Input
                autoFocus
                aria-label="会话名称"
                maxLength={200}
                value={nameDraft}
                disabled={savingName}
                onChange={(event) => setNameDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape' && !savingName) {
                    event.stopPropagation();
                    setEditingName(false);
                  }
                }}
              />
              <Button size="small" type="primary" htmlType="submit" loading={savingName}>
                保存
              </Button>
              <Button size="small" disabled={savingName} onClick={() => setEditingName(false)}>
                取消
              </Button>
              {nameError && (
                <span className="session-name-error" role="alert">
                  {nameError}
                </span>
              )}
            </form>
          ) : (
            <h2>
              <button
                type="button"
                className="session-name-button"
                aria-label={mayRenameSession(session) ? '修改会话名称' : '会话名称'}
                disabled={!mayRenameSession(session)}
                title={mayRenameSession(session) ? '点击修改会话名称' : '仅创建者可修改会话名称'}
                onClick={startRename}
              >
                {session?.name ?? '会话'}
              </button>
            </h2>
          )}
          {!session?.repository && (
            <span className="creator-caption">
              <span className="sr-only">作者</span>
              <SessionPeople
                createdUserId={session?.createdUserId}
                creatorName={session?.creatorName}
                collaboratorUserIds={
                  session?.collaboratorUserIds ??
                  entries.flatMap((entry) =>
                    entry.data?.authorUserId ? [entry.data.authorUserId] : [],
                  )
                }
              />
            </span>
          )}
          <span className="pill">{session?.target.toUpperCase() ?? '—'}</span>
          <span className={`session-state${session?.activeRunId ? ' is-running' : ''}`}>
            {waiting
              ? '等待你的回答'
              : session?.activeRunStatus === 'interrupted'
                ? '执行已中断，待处理'
                : session?.activeRunId
                  ? 'Agent 执行中'
                  : '空闲'}
          </span>
        </div>
        <div className="session-heading-actions">
          {session && (
            <RepositoryDelivery
              onPushed={(repository) =>
                setSession((current) =>
                  current?.sessionId === sessionId ? { ...current, repository } : current,
                )
              }
              key={sessionId}
              session={session}
              busy={!!session.activeRunId || !!blocked}
            />
          )}
          {session?.figmaUrl && (
            <a
              className="session-design-link"
              href={session.figmaUrl}
              target="_blank"
              rel="noopener noreferrer"
              title={session.figmaUrl}
            >
              <DesignToolIcon kind="figma" /> Figma 设计稿
            </a>
          )}
          <ActionMenu compact label="会话操作">
            {session && (
              <SessionMigration
                key={sessionId}
                session={session}
                disabled={blocked || editingName || savingName}
                onBusy={(value) => {
                  migrationPending.current = value;
                  onBusy(value);
                }}
              />
            )}
            {session && onOpenSession && (
              <span title={hasDraft ? '请先发送或清除未提交的内容，再创建分支' : undefined}>
                <ForkSession
                  source={{ kind: 'session', id: sessionId }}
                  sourceName={session.name}
                  preferredWorkspaceId={workspaceId}
                  disabled={blocked || hasDraft || editingName}
                  onBusy={onBusy}
                  onOpenSession={onOpenSession}
                />
              </span>
            )}
            <SessionSharing key={sessionId} sessionId={sessionId} />

            <Button
              type="text"
              size="small"
              className="diagnostics-trigger"
              icon={<Icon name="activity" />}
              onClick={() => setDiagnosticsOpen(true)}
              title="查看执行状态、耗时与模型用量"
            >
              执行诊断
            </Button>
          </ActionMenu>
        </div>
      </div>
      {error && <Alert type="error" showIcon title={error.message} className="feedback-alert" />}
      <div
        ref={split.ref}
        className={`session-content${session ? ' resizable-content' : ''}${focused ? ' conversation-focused' : ''}`}
        style={
          {
            '--conversation-left': split.pixels === undefined ? `${split.percent}fr` : '1fr',
            '--conversation-right':
              split.pixels === undefined ? `${100 - split.percent}fr` : `${split.pixels}px`,
          } as CSSProperties
        }
      >
        <ConversationView
          previewHost={previewHost}
          focused={focused}
          onFocusChange={setFocused}
          onLayoutChange={followLayout}
        >
          <section className={session?.repository ? 'timeline repository-timeline' : 'timeline'}>
            {connection !== '实时连接正常' && (
              <p role="status" className="connection">
                {(connection === '连接中' || connection.includes('正在')) && (
                  <PandaLoading size={24} />
                )}
                {connection}
              </p>
            )}
            {!entries.length && !hasEarlier ? (
              <div className="conversation-empty">
                <h3>
                  {session?.repository
                    ? '描述要修改的功能，或引用仓库文件'
                    : '发送设计稿，开始生成'}
                </h3>
              </div>
            ) : (
              <ol
                ref={timeline}
                aria-label="对话记录"
                onScroll={(event) => {
                  const list = event.currentTarget;
                  followLatest.current =
                    list.scrollHeight - list.clientHeight - list.scrollTop <= 64;
                  if (list.scrollTop <= 48 && !historyError) void loadEarlier();
                }}
              >
                {(hasEarlier || historyNotice) && (
                  <li className="timeline-history-control" aria-busy={loadingEarlier}>
                    {hasEarlier && (
                      <Button
                        type="text"
                        size="small"
                        loading={loadingEarlier}
                        disabled={loadingEarlier}
                        onClick={() => void loadEarlier(true)}
                      >
                        {loadingEarlier
                          ? '正在加载历史…'
                          : historyError
                            ? '加载失败，点击重试'
                            : '加载更早记录'}
                      </Button>
                    )}
                    {historyNotice && <span role="status">{historyNotice}</span>}
                  </li>
                )}
                {groupConversationRounds(
                  entries,
                  waiting || session?.activeRunStatus === 'interrupted'
                    ? null
                    : (session?.activeRunId ?? null),
                ).map((round) => (
                  <ConversationRound
                    key={round.key}
                    entries={round.entries}
                    revision={entries.at(-1)?.seq ?? 0}
                    active={round.active}
                    onLayoutChange={followLayout}
                    renderUserActions={
                      session
                        ? (entry) => (
                            <>
                              {entry.messageId && onOpenSession ? (
                                <ForkSession
                                  source={{
                                    kind: 'session',
                                    id: sessionId,
                                    beforeMessageId: entry.messageId,
                                  }}
                                  sourceName={session.name}
                                  preferredWorkspaceId={workspaceId}
                                  label="从此处创建分支"
                                  type="text"
                                  size="small"
                                  disabled={blocked || hasDraft || editingName}
                                  onBusy={onBusy}
                                  onOpenSession={onOpenSession}
                                />
                              ) : null}
                              {entry.data.canDeleteRound &&
                                entry.seq ===
                                  round.entries.find(
                                    (item) => item.kind === 'message' && item.data.role === 'user',
                                  )?.seq && (
                                  <DeleteRound
                                    entry={entry}
                                    disabled={Boolean(blocked || sending || session.activeRunId)}
                                    onDeleted={removeRound}
                                  />
                                )}
                            </>
                          )
                        : undefined
                    }
                    renderMessage={(entry) => (
                      <TimelineEvent entry={entry} onLayoutChange={followLayout} />
                    )}
                  />
                ))}
              </ol>
            )}
          </section>
          <MessageQueue
            items={queue.items}
            pending={queue.pending}
            error={queue.error}
            onRemove={(queueId) => void queue.remove(queueId).catch(() => undefined)}
            onSendNow={(queueId) => void queue.sendNow(queueId).catch(() => undefined)}
            onRetry={queue.refresh}
          />
          <ExecutionProgress
            entries={entries}
            runId={session?.activeRunId}
            status={session?.activeRunStatus}
          />
          {waiting ? (
            question && session?.activeRunId ? (
              <QuestionPanel
                key={`${sessionId}:${session.activeRunId}:${question.questionId}`}
                sessionId={sessionId}
                runId={session.activeRunId}
                question={question}
                onDirty={setAnswerDirty}
                onBusy={onBusy}
                onRefresh={refreshQuestion}
              />
            ) : (
              <Alert type="info" showIcon title="等待业务问题同步，请刷新会话" />
            )
          ) : (
            <section className="composer" aria-label="Agent 对话" {...drop}>
              {session?.repository && (
                <div className="repository-mode" role="group" aria-label="仓库修改方式">
                  <button
                    type="button"
                    disabled={sending}
                    aria-pressed={!restoring}
                    onClick={() => {
                      setRepositoryMode('modify');
                      setSendError(undefined);
                    }}
                  >
                    常规修改
                  </button>
                  <button
                    type="button"
                    disabled={sending}
                    aria-pressed={restoring}
                    onClick={() => {
                      if (!restoring) setRepositoryMode('style');
                      setSendError(undefined);
                    }}
                  >
                    按设计稿还原
                  </button>
                  {restoring &&
                    (images.length || hasDesignLink(prompt) ? (
                      <select
                        value={repositoryMode}
                        disabled={sending}
                        aria-label="还原范围"
                        onChange={(e) =>
                          setRepositoryMode(e.target.value === 'layout' ? 'layout' : 'style')
                        }
                      >
                        <option value="style">只还原样式</option>
                        <option value="layout">还原布局和样式</option>
                      </select>
                    ) : (
                      <small>粘贴截图或带 node-id 的 Figma 链接</small>
                    ))}
                </div>
              )}
              {outgoing && (
                <div className="repository-sending" role="status">
                  <PandaLoading size={22} />
                  <span>正在发送</span>
                  <span>{outgoing.text || '截图'}</span>
                </div>
              )}
              <Input.TextArea
                ref={composer}
                aria-label="给 Agent 的消息"
                value={outgoing && !outgoing.edited ? '' : prompt}
                onChange={(event) => {
                  if (outgoing && !outgoing.edited) setOutgoing({ ...outgoing, edited: true });
                  setPrompt(event.target.value);
                }}
                onPaste={(event) => {
                  const files = Array.from(event.clipboardData.items)
                    .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
                    .map((item) => item.getAsFile())
                    .filter((file): file is File => !!file);
                  if (!files.length) return;
                  event.preventDefault();
                  if (!sending) imageDraft.current?.add(files);
                }}
                onKeyDown={(event) => {
                  if (
                    event.key !== 'Enter' ||
                    event.shiftKey ||
                    event.nativeEvent.isComposing ||
                    event.nativeEvent.keyCode === 229
                  )
                    return;
                  event.preventDefault();
                  if (
                    !event.repeat &&
                    session &&
                    !queue.pending &&
                    !sending &&
                    !controlling &&
                    hasMessage &&
                    !attachmentsBlocked
                  )
                    void send();
                }}
                disabled={sending && !session?.repository}
                autoSize={{ minRows: 1, maxRows: 8 }}
                maxLength={65536}
                placeholder="描述页面或调整需求…"
              />
              <input
                ref={imagePicker}
                type="file"
                accept={imageTypes.join(',')}
                multiple
                hidden
                aria-label="选择反馈截图"
                disabled={sending}
                onChange={(event) => {
                  imageDraft.current?.add(Array.from(event.target.files ?? []));
                  event.target.value = '';
                }}
              />
              {(!outgoing || outgoing.edited) && (
                <ElementTags
                  elements={elements}
                  onRemove={
                    sending
                      ? undefined
                      : (index) =>
                          updateText(
                            withUploads(
                              withElements(
                                prompt,
                                elements.filter((_, i) => i !== index),
                              ),
                              uploads,
                            ),
                          )
                  }
                />
              )}
              <UploadCards
                files={uploads}
                images={images}
                disabled={sending}
                removeFile={(index) =>
                  updateText(
                    withUploads(
                      draftPrompt,
                      uploads.filter((_, i) => i !== index),
                    ),
                  )
                }
                removeImage={(key) => imageDraft.current?.remove(key)}
                retry={(key) => void imageDraft.current?.retry(key)}
              />
              {fileUploadError && (
                <div className="image-upload-error" role="alert">
                  {fileUploadError}
                </div>
              )}
              {imageError && (
                <div className="image-upload-error" role="alert">
                  {imageError}
                </div>
              )}
              {sendError && (
                <Alert
                  type="error"
                  showIcon
                  title={sendError.message}
                  className="feedback-alert"
                  action={<CredentialSettingsShortcut {...sendError} />}
                />
              )}
              <div className="composer-toolbar">
                <Button
                  className="composer-attach"
                  title="添加截图（PNG、JPEG、WebP），也可直接粘贴"
                  aria-label="添加截图"
                  icon={<Icon name="image" />}
                  type="text"
                  size="small"
                  disabled={sending || images.length >= 4}
                  onClick={() => imagePicker.current?.click()}
                >
                  {session?.repository ? null : '添加截图'}
                </Button>
                <ComposerJsonUpload
                  uploadRef={filePicker}
                  key={sessionId}
                  sessionId={sessionId}
                  disabled={
                    sending || controlling || queue.pending || !session || !!session.activeRunId
                  }
                  uploading={uploadingFiles}
                  onUploading={setUploadingFiles}
                  onError={setFileUploadError}
                  onSaved={(file) => {
                    setFileRefresh((v) => v + 1);
                    const { path } = file;
                    const latest = splitUploads(currentText.current);
                    const next = withUploads(latest.text, [...latest.files, file]);
                    if (new TextEncoder().encode(next).length > 65536)
                      throw new Error('文件已保存至 ' + path + '。草稿已满，请缩短后引用该路径。');
                    updateText(next);
                  }}
                />
                <ModelChoice choice={models} disabled={sending || queue.pending} />
                <span
                  className={
                    canResume || session?.activeRunId ? 'muted' : 'muted composer-shortcut'
                  }
                >
                  {canResume
                    ? '已暂停 · 发送新需求，或继续原任务'
                    : session?.activeRunId
                      ? 'Enter 补充当前任务 · Shift+Enter 换行'
                      : 'Enter 发送 · Shift+Enter 换行'}
                </span>
                <div className="composer-actions">
                  {canStop && hasMessage && (
                    <>
                      <Button
                        type="text"
                        size="small"
                        disabled={sending || queue.pending || attachmentsBlocked || stopping}
                        title="当前任务结束后发送"
                        onClick={() => void send('queue')}
                      >
                        稍后发送
                      </Button>
                      <Button
                        type="text"
                        size="small"
                        aria-label="暂停执行"
                        disabled={sending || controlling || stopping}
                        icon={<Icon name="pause" />}
                        onClick={() => void controlRun('stop')}
                      />
                    </>
                  )}
                  {canResume && hasMessage && (
                    <Button
                      type="text"
                      size="small"
                      disabled={sending || controlling || queue.pending}
                      onClick={() => void controlRun('resume')}
                    >
                      继续原任务
                    </Button>
                  )}
                  <Button
                    className="composer-action"
                    aria-label={actionLabel}
                    title={actionLabel}
                    aria-busy={sending || controlling || stopping || queue.pending}
                    type="primary"
                    shape="circle"
                    loading={sending || controlling || stopping || queue.pending}
                    disabled={
                      !session ||
                      sending ||
                      controlling ||
                      stopping ||
                      queue.pending ||
                      (canQueueMessage && attachmentsBlocked) ||
                      (!canQueueMessage &&
                        !canStop &&
                        !canResume &&
                        (!!session.activeRunId || !hasMessage || attachmentsBlocked))
                    }
                    icon={
                      <Icon
                        name={
                          canQueueMessage ? 'send' : canStop ? 'pause' : canResume ? 'play' : 'send'
                        }
                      />
                    }
                    onClick={() =>
                      canQueueMessage
                        ? void send()
                        : canStop
                          ? void controlRun('stop')
                          : canResume
                            ? void controlRun('resume')
                            : void send()
                    }
                  />
                </div>
              </div>
            </section>
          )}
        </ConversationView>
        {session && (
          <ConversationDivider
            value={split.percent}
            maximum={split.maximum}
            onReset={() => {
              split.reset();
              followLayout();
            }}
            onChange={(value) => {
              split.change(value);
              followLayout();
            }}
          />
        )}
        {session && (
          <SessionBranchContext.Provider
            value={
              onOpenSession
                ? {
                    sourceName: session.name,
                    preferredWorkspaceId: workspaceId,
                    disabled: blocked || hasDraft || editingName,
                    onBusy,
                    onOpenSession,
                  }
                : null
            }
          >
            <BrowserAdvice.Provider
              value={
                entries
                  .slice()
                  .reverse()
                  .find((row) => row.kind === 'tool_call' && row.data.name === 'request_click_test')
                  ?.data.detail
              }
            >
              <PreviewSpaceContext.Provider value={split.report}>
                <FilesPanel
                  onLottieImported={() => setPreviewRevision((v) => v + 1)}
                  onLottieDraft={
                    !waiting && !sending && !controlling && !queue.pending
                      ? (instruction) => {
                          const next = [prompt, instruction].filter(Boolean).join('\n\n');
                          if (new TextEncoder().encode(next).length > 65536) {
                            throw new Error('加入使用位置后将超过 64 KiB，请先缩短对话草稿。');
                          }
                          setPrompt(next);
                        }
                      : undefined
                  }
                  onAttachDiagnostics={
                    !waiting && !sending && !controlling && !queue.pending
                      ? (report) => {
                          const next = [prompt, report].filter(Boolean).join('\n\n');
                          if (new TextEncoder().encode(next).length > 65536) {
                            setSendError({ message: '加入诊断后将超过 64 KiB，请先缩短草稿。' });
                            return;
                          }
                          setPrompt(next);
                          setSendError(undefined);
                          requestAnimationFrame(() => composer.current?.focus({ cursor: 'end' }));
                        }
                      : undefined
                  }
                  repository={session.repository}
                  repositoryChat={
                    session.repository
                      ? {
                          mount: setPreviewHost,
                          reference:
                            !waiting && !sending
                              ? (selector: string) => {
                                  const text = withUploads(
                                    withElements(prompt, elements, selector),
                                    uploads,
                                  );
                                  if (new TextEncoder().encode(text).length > 65536) return false;
                                  updateText(text);
                                  requestAnimationFrame(() =>
                                    composer.current?.focus({ cursor: 'end' }),
                                  );
                                  return true;
                                }
                              : undefined,
                        }
                      : undefined
                  }
                  onReference={
                    session.repository && !waiting && !sending
                      ? (path) => {
                          setPrompt(prompt + (prompt ? ' ' : '') + '@' + path + ' ');
                          requestAnimationFrame(() => composer.current?.focus({ cursor: 'end' }));
                        }
                      : undefined
                  }
                  key={sessionId}
                  sessionId={sessionId}
                  refresh={fileRefresh}
                  versionRefresh={versionRefresh}
                  previewRevision={previewRevision}
                  validationState={!session.activeRunId ? session.validationState : null}
                  busy={!!session.activeRunId && session.activeRunStatus !== 'interrupted'}
                />
              </PreviewSpaceContext.Provider>
            </BrowserAdvice.Provider>
          </SessionBranchContext.Provider>
        )}
      </div>
    </section>
  );
}

/** 输入区和已发送消息共用短标签，只有草稿允许移除。 */
function ElementTags({
  elements,
  onRemove,
}: {
  elements: ReturnType<typeof splitElements>['elements'];
  onRemove?: (index: number) => void;
}) {
  if (!elements.length) return null;
  return (
    <div className="composer-elements">
      {elements.map((element, index) => (
        <Tag
          key={element.block}
          title={element.title}
          closable={!!onRemove}
          onClose={(event) => {
            event.preventDefault();
            onRemove?.(index);
          }}
          color="blue"
        >
          <Icon name="pointer" />
          <span>{element.label}</span>
        </Tag>
      ))}
    </div>
  );
}
