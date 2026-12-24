import { Op, col, fn } from 'sequelize';
import type { D2cTimeline } from '@/models/D2cTimeline';

const pageSize = 256;
const sweepIntervalMs = 60_000;
const maxHints = 2048;

type Hint = { sessionId: string; seq: number; queueId: string };

/**
 * 扫描游标只跨过已检查的主键页。先读最新一页，后续分别追新增和向前补历史。
 * 自增号分配和事务提交可能乱序，历史读完后定期再补查。进程重启可从时间线重建。
 */
export function createQueueDiscovery(timeline: typeof D2cTimeline) {
  let newest: string | undefined;
  let before: string | undefined;
  let nextSweep = 0;
  const ready: Hint[] = [];
  const retry = new Map<string, Hint>();
  let retryFirst = false;

  /** LIMIT 作用于主键范围本身，只有本页 stage 主键参与 JSON 条件判断。 */
  async function page(direction: 'ASC' | 'DESC', cursor?: string) {
    const rows = await timeline.findAll({
      attributes: ['id', 'kind'],
      where: cursor === undefined ? {} : { id: { [direction === 'ASC' ? Op.gt : Op.lt]: cursor } },
      order: [['id', direction]],
      limit: pageSize,
      raw: true,
    });
    const ids = rows.filter((row) => row.kind === 'stage').map((row) => row.id);
    if (ids.length) {
      const matches = await timeline.findAll({
        where: {
          id: { [Op.in]: ids },
          'displayPayload.action': 'message_queue',
          'displayPayload.status': { [Op.in]: ['queued', 'guidance_pending'] },
        },
        attributes: [
          'sessionId',
          'seq',
          [fn('JSON_UNQUOTE', fn('JSON_EXTRACT', col('displayPayload'), '$.queueId')), 'queueId'],
        ],
        raw: true,
      });
      for (const row of matches) {
        const queueId = 'queueId' in row ? row.queueId : undefined;
        if (row.sessionId && row.seq && typeof queueId === 'string')
          ready.push({ sessionId: row.sessionId, seq: row.seq, queueId });
      }
    }
    return rows;
  }

  /** 积压页先消费完再翻页。忙会话轮转重试，只保留定位信息，投递仍由会话锁内的 FIFO 决定。 */
  async function candidates(limit: number) {
    if (limit <= 0) return new Set<string>();
    if (!ready.length) {
      if (newest !== undefined) {
        const recent = await page('ASC', newest);
        newest = recent.at(-1)?.id ?? newest;
      }
      if (newest === undefined || before !== undefined || Date.now() >= nextSweep) {
        const history = await page('DESC', before);
        newest ??= history[0]?.id;
        before = history.length === pageSize ? history.at(-1)?.id : undefined;
        if (before === undefined) nextSweep = Date.now() + sweepIntervalMs;
      }
    }
    // 持续写入时也给忙会话留重试机会，limit=1 时两个来源交替处理。
    const reserve = Math.min(
      retry.size,
      ready.length ? Math.floor(limit / 2) + Number(limit === 1 && retryFirst) : limit,
    );
    retryFirst = !retryFirst;
    const batch = ready.slice(0, limit - reserve);
    const freshCount = batch.length;
    for (const hint of retry.values()) {
      if (batch.length >= limit) break;
      batch.push(hint);
    }
    const sessions = new Set<string>();
    for (const hint of batch) {
      const { sessionId, queueId, seq } = hint;
      // 仅查该会话在候选之后的首次状态变更，已投递或删除的旧事件不进入加锁流程。
      const later = await timeline.findOne({
        where: {
          sessionId,
          seq: { [Op.gt]: seq },
          kind: 'stage',
          'displayPayload.action': 'message_queue',
          'displayPayload.queueId': queueId,
        },
        attributes: ['seq'],
        order: [['seq', 'ASC']],
      });
      if (retry.get(queueId)?.seq === seq) retry.delete(queueId);
      if (later) continue;
      sessions.add(sessionId);
      retry.set(queueId, hint);
      if (retry.size > maxHints) retry.delete(retry.keys().next().value!);
    }
    ready.splice(0, freshCount);
    return sessions;
  }

  return {
    candidates,
    /** 软删除保留历史事件，不能让已失效的会话长期占用每轮的重试名额。 */
    forget(sessionId: string) {
      for (const [id, hint] of retry) if (hint.sessionId === sessionId) retry.delete(id);
    },
  };
}
