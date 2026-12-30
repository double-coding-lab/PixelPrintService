import { Op, type Sequelize, type Transaction } from 'sequelize';
import type { D2cRun } from '@/models/D2cRun';
import type { D2cTimeline } from '@/models/D2cTimeline';
import { sameUser } from '../team/access';
import { ownedSession, requireRevision, SessionError } from './access';
import { resetConversationCheckpoints } from './processRetention';
import { appendSessionEvent } from './service';

/** 清空同一提问在队列中的全部副本，保留请求占位，避免旧重试重新投递。 */
async function redactQueue(
  timeline: typeof D2cTimeline,
  sessionId: string,
  ids: string[],
  transaction: Transaction,
) {
  if (!ids.length) return;
  const rows = await timeline.findAll({
    where: {
      sessionId,
      kind: 'stage',
      'displayPayload.action': 'message_queue',
      'displayPayload.queueId': { [Op.in]: ids },
    },
    attributes: ['seq', 'displayPayload'],
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  for (const row of rows) {
    const data = row.displayPayload!;
    if (!ids.includes(String(data.queueId))) continue;
    const { action, queueId, clientRequestId, actorUserId, mode, createdAt } = data;
    await timeline.update(
      {
        sdkItem: null,
        displayPayload: {
          action,
          queueId,
          clientRequestId,
          actorUserId,
          mode,
          createdAt,
          status: 'deleted',
          content: '',
        },
      },
      { where: { sessionId, seq: row.seq }, transaction },
    );
  }
}

/** 用不可复用的提问序号定位一轮，包含中断后继续的执行，不按相邻序号推测归属。 */
export async function deleteChatRound(
  mysql: Sequelize,
  userId: string,
  sessionId: string,
  seq: number,
) {
  requireRevision(seq, false);
  const timeline = mysql.models.D2cTimeline as typeof D2cTimeline;
  const runs = mysql.models.D2cRun as typeof D2cRun;
  return mysql.transaction(async (transaction) => {
    const { session } = await ownedSession(mysql, userId, sessionId, transaction);
    const lock = { transaction, lock: transaction.LOCK.UPDATE };
    const owner = sameUser(session.createdUserId, userId);
    const input = await timeline.findOne({ ...lock, where: { sessionId, seq, kind: 'message' } });
    if (
      !input ||
      input.displayPayload?.role !== 'user' ||
      input.displayPayload.questionId ||
      !input.completed
    )
      throw new SessionError(404, 'ROUND_NOT_FOUND', '这条提问不存在或已删除');
    const jobs = await runs.findAll({
      ...lock,
      where: { sessionId },
      attributes: [
        'runId',
        'resumeFromRunId',
        'requestedUserId',
        'status',
        'leaseOwner',
        'leaseExpiresAt',
      ],
    });
    if (
      session.activeRunId ||
      jobs.some(
        (job) =>
          !['succeeded', 'failed', 'cancelled'].includes(job.status) ||
          job.leaseOwner ||
          job.leaseExpiresAt,
      )
    )
      throw new SessionError(409, 'SESSION_BUSY', '请先结束当前任务，再删除对话');
    const forbidden = () =>
      new SessionError(403, 'ROUND_DELETE_FORBIDDEN', '仅提问人或会话创建者可以删除本轮对话');
    let removal: { runIds: string[] } | { forkRound: string };
    if (input.runId) {
      const root = jobs.find((job) => job.runId === input.runId);
      if (!root || root.resumeFromRunId || input.sdkItem?.id === input.messageId)
        throw new SessionError(409, 'ROUND_NOT_ROOT', '请从本轮最初的提问删除对话');
      if (!owner && !sameUser(root.requestedUserId, userId)) throw forbidden();
      const children = new Map<string, string[]>();
      for (const job of jobs)
        if (job.resumeFromRunId && job.runId) {
          const list = children.get(job.resumeFromRunId) ?? [];
          list.push(job.runId);
          children.set(job.resumeFromRunId, list);
        }
      const chain = new Set([input.runId]);
      for (const parent of chain) for (const child of children.get(parent) ?? []) chain.add(child);
      const runIds = [...chain];
      const where = { sessionId, runId: { [Op.in]: runIds } };
      const messages = await timeline.findAll({
        ...lock,
        where: { ...where, kind: 'message', 'displayPayload.role': 'user' },
        attributes: ['messageId', 'displayPayload'],
      });
      if (
        !owner &&
        messages.some((row) => {
          const author = row.displayPayload?.authorUserId ?? row.displayPayload?.authorEid;
          return typeof author === 'string' && !sameUser(author, userId);
        })
      )
        throw new SessionError(
          403,
          'ROUND_DELETE_FORBIDDEN',
          '本轮含其他成员的消息，请联系会话创建者删除',
        );
      await redactQueue(
        timeline,
        sessionId,
        messages.flatMap((row) => (row.messageId ? [row.messageId] : [])),
        transaction,
      );
      // 保留文件、版本、绑定等独立事件及运行用量，清除可回放的对话和中间状态。
      const keep = ['session_changed', 'file_changed', 'preview_changed', 'version_changed'];
      await timeline.destroy({ where: { ...where, kind: { [Op.notIn]: keep } }, transaction });
      await timeline.update(
        { runId: null },
        { where: { ...where, kind: { [Op.in]: keep } }, transaction },
      );
      await runs.update(
        { checkpoint: null, pendingInteraction: null },
        { where, transaction, silent: true },
      );
      removal = { runIds };
    } else {
      const forkRound = input.displayPayload.forkRound;
      if (!owner) throw forbidden();
      if (typeof forkRound !== 'string' || !/^[a-f0-9]{64}$/.test(forkRound))
        throw new SessionError(409, 'ROUND_NOT_ROOT', '旧分支缺少轮次标记，无法安全删除');
      await timeline.destroy({
        where: { sessionId, runId: null, kind: 'message', 'displayPayload.forkRound': forkRound },
        transaction,
      });
      removal = { forkRound };
    }
    await resetConversationCheckpoints(mysql, sessionId, transaction);
    await session.update({ contextSummary: null, summaryThroughSeq: 0 }, { transaction });
    const timelineSeq = await appendSessionEvent(mysql, session, transaction, {
      kind: 'session_changed',
      displayPayload: { removedRound: removal },
    });
    return { sessionId, timelineSeq, removedRound: removal };
  });
}
