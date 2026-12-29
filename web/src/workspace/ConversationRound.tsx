import { Portrait } from './SessionPeople';
import { formatTime } from './time';
import React, { type ReactNode } from 'react';
import { App, Button } from 'antd';
import Icon from '../components/Icon';
import TimelineActivity from './TimelineActivity';
import ModelChangeNotice from './ModelChangeNotice';
import LazyDetails from './LazyDetails';
import { formatRoundDuration, projectConversationRound } from './roundProjection';
import type { TimelineEntry } from './types';
import { currentActivity } from './currentActivity';

/** 消息作者沿用工作台账号标识及头像颜色。 */
function MessageAuthor({ userId }: { userId?: string }) {
  const name = userId || '你';
  return (
    <>
      <Portrait name={name} identity={userId} title={name} />
      {name}
    </>
  );
}

/** 渲染整轮的可见结果；调用方提供正文 renderer，避免依赖 SessionPanel。 */
export default function ConversationRound({
  entries,
  active,
  onLayoutChange,
  revision,
  renderMessage,
  renderUserActions,
}: {
  entries: TimelineEntry[];
  active: boolean;
  onLayoutChange: () => void;
  revision?: number;
  renderMessage: (entry: TimelineEntry) => ReactNode;
  renderUserActions?: (entry: TimelineEntry) => ReactNode;
}) {
  const { message: feedback } = App.useApp();

  /** 复制消息原文，保留换行与链接；浏览器拒绝剪贴板时给出可操作提示。 */
  async function copyMessage(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      void feedback.success({ key: 'copy-user-message', content: '消息已复制' });
    } catch {
      void feedback.error({
        key: 'copy-user-message',
        content: '复制失败，请选择文字后手动复制',
      });
    }
  }

  const round = projectConversationRound(entries, active);
  if (!entries.length || (!round.answer && !round.foreground.length && !round.process.length))
    return null;
  const duration = formatRoundDuration(round.durationMs);
  const statuses: Record<string, string> = {
    succeeded: '已完成',
    failed: '执行失败',
    interrupted: '已暂停',
    cancelled: '已结束',
    waiting_input: '等待回答',
    queued: '等待执行',
  };
  const label = round.active
    ? '正在处理'
    : `${statuses[round.status ?? ''] ?? '执行过程'} · ${duration}`;
  const timing =
    round.startedAt && round.endedAt
      ? `${round.durationOrigin === 'queued' ? '入队' : '开始执行'} ${round.startedAt} → 结束 ${round.endedAt}；包含排队，扣除等待回答时间`
      : round.waitingAt
        ? `等待回答，计时暂停于 ${round.waitingAt}；回答后继续累计`
        : '缺少完整的轮次起止时间，无法计算耗时';

  /** 复用既有消息样式，renderer 只返回正文；每个事件仍是外层 ol 的直接 li。 */
  function message(entry: TimelineEntry) {
    const isMessage = entry.kind === 'message' || entry.kind === 'text_delta';
    const key =
      isMessage && entry.data.streamId && entry.data.role !== 'user'
        ? JSON.stringify([entry.sessionId, entry.runId, entry.data.streamId, 'assistant'])
        : entry.entryId;
    const at = Date.parse(entry.at);
    return (
      <li
        key={key}
        data-entry-seq={entry.seq}
        className={
          isMessage
            ? `event-message ${entry.data.role === 'user' ? 'from-user' : 'from-agent'}`
            : 'event-activity'
        }
      >
        <div className="event-meta">
          <span>
            {isMessage ? (
              entry.data.role === 'user' ? (
                <MessageAuthor userId={entry.data.authorUserId} />
              ) : (
                <>
                  <img
                    width={29}
                    height={29}
                    className="agent-face"
                    alt=""
                    src="/assets/pixelprint-avatar.png"
                  />
                  PixelPrint
                </>
              )
            ) : (
              `#${entry.seq}`
            )}
          </span>
          <time dateTime={Number.isFinite(at) ? entry.at : undefined}>{formatTime(entry.at)}</time>
        </div>
        {renderMessage(entry)}
        {isMessage &&
          entry.data.role === 'user' &&
          (renderUserActions ||
            (typeof entry.data.text === 'string' && entry.data.text.trim())) && (
            <div className="user-message-actions">
              {typeof entry.data.text === 'string' && entry.data.text.trim() && (
                <Button
                  type="text"
                  size="small"
                  icon={<Icon name="copy" />}
                  aria-label="复制消息"
                  title="复制消息"
                  onClick={() => void copyMessage(entry.data.text as string)}
                >
                  复制
                </Button>
              )}
              {renderUserActions?.(entry)}
            </div>
          )}
      </li>
    );
  }

  const inherited = !entries[0].runId && Boolean(entries[0].data.forkRound);
  const ended =
    inherited || ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(round.status ?? '');
  const process = (
    <li
      key="process"
      className="event-process conversation-round-process"
      data-page-first={entries[0].seq}
      data-page-last={entries.at(-1)!.seq}
    >
      <TimelineActivity
        key={JSON.stringify([entries[0].sessionId, entries[0].runId ?? entries[0].seq, ended])}
        entries={round.process}
        active={round.active}
        revision={revision}
        onLayoutChange={onLayoutChange}
        summary={label}
        summaryTitle={round.active ? '点击查看本轮执行过程' : timing}
        current={round.active ? currentActivity(entries) : undefined}
      />
    </li>
  );
  const hasRun = Boolean(entries[0].runId);
  const isReply = (entry: TimelineEntry) =>
    entry.kind === 'text_delta' || (entry.kind === 'message' && entry.data.role === 'assistant');
  const replies = round.foreground.filter(isReply);
  // 运行截图由服务端作为附件消息发布，不能让后续进度把它挤出可见区。
  const isCapture = (entry: TimelineEntry) =>
    Boolean(entry.data.attachments?.length) &&
    /^(?:运行截图|局部高清对比.*) · 文件修订 r\d+/u.test(entry.data.text ?? '');
  const latestCapture = replies.filter(isCapture).at(-1);
  const texts = replies.filter((entry) => !isCapture(entry));
  const result = texts.at(-1);
  const hasResult =
    (inherited || round.status === 'succeeded') &&
    result?.kind === 'message' &&
    Boolean(result.data.text?.trim()) &&
    !entries.some(
      (entry) =>
        entry.seq > result.seq && (entry.kind === 'tool_call' || entry.data.role === 'user'),
    );
  const visibleReplies = ended ? (hasResult ? [result] : []) : [...texts.slice(-2), latestCapture];
  const folded = new Set(
    replies.filter((entry) => !visibleReplies.includes(entry)).map((entry) => entry.entryId),
  );
  const messages: ReactNode[] = [];
  let older: TimelineEntry[] = [];
  /** 连续的较早正文共用一个折叠入口，用户消息与错误仍保持原来的时间顺序。 */
  function flushOlder() {
    if (!older.length) return;
    const group = older;
    older = [];
    const captures = group.filter(isCapture).length;
    messages.push(
      <li className="event-reply-history" key={`history:${ended}:${group[0].entryId}`}>
        <LazyDetails
          summary={
            <>
              {ended ? '过程回复' : '较早回复'} · {group.length} 条
              {captures > 0 && `（含 ${captures} 张截图）`}
            </>
          }
          onOpenChange={onLayoutChange}
        >
          {() => <ol>{group.map(message)}</ol>}
        </LazyDetails>
      </li>,
    );
  }
  let processAdded = false;
  for (const entry of round.foreground) {
    if (hasRun && !processAdded && isReply(entry)) {
      messages.push(process);
      processAdded = true;
    }
    if (folded.has(entry.entryId)) older.push(entry);
    else {
      flushOlder();
      if (entry.data.role === 'user' && entry.data.switchedModel) {
        messages.push(
          <li key={entry.entryId + '-model-change'}>
            <ModelChangeNotice from={entry.data.previousModel} to={entry.data.switchedModel} />
          </li>,
        );
      }
      messages.push(message(entry));
    }
  }
  flushOlder();
  if (hasRun && !processAdded) messages.push(process);
  // 部分历史轮次只有工具进度或附件。缺少最终正文时，不把过程计划当成结果。
  if (
    hasRun &&
    ended &&
    round.status !== 'interrupted' &&
    !hasResult &&
    !round.foreground.some((entry) => entry.data.failure || entry.data.feedback?.action === 'user')
  ) {
    const summary =
      round.status === 'cancelled'
        ? '本轮已停止。'
        : round.status === 'failed'
          ? '本轮执行失败，请展开执行过程查看原因。'
          : latestCapture
            ? '本轮已生成运行截图，可展开过程回复查看。其他结果尚未确认。'
            : '本轮已结束，未收到结果说明。请展开执行过程查看详情。';
    messages.push(
      <li className="event-message from-agent" key="outcome">
        {summary}
      </li>,
    );
  }
  return <>{messages}</>;
}
