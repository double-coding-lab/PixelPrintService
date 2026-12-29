import { createHash } from 'node:crypto';
import { Op, type Sequelize } from 'sequelize';
import type { D2cTimeline } from '@/models/D2cTimeline';
import { publishedSession } from '../sharing/access';
import { findOrderedRows } from '../utils/orderedRead';
import { ownedSession } from './access';

/** 复制展示信息，嵌套分支重新分组，不继承源运行标识或权限。 */
export function forkMessageInfo(
  sessionId: string,
  row: Pick<D2cTimeline, 'seq' | 'runId' | 'displayPayload'>,
) {
  const data = row.displayPayload;
  const group = row.runId
    ? ['run', row.runId]
    : typeof data?.forkRound === 'string'
      ? ['history', data.forkRound]
      : ['single', row.seq];
  const forkRound = createHash('sha256')
    .update(JSON.stringify([sessionId, ...group]))
    .digest('hex');
  const authorUserId = data?.role === 'user' ? data.authorUserId : undefined;
  return typeof authorUserId === 'string' && authorUserId.trim() && authorUserId.length <= 64
    ? { forkRound, authorUserId }
    : { forkRound };
}

/** 旧分支首条消息记录来源，从第二条开始按原顺序复制。只核对当前页，不回写历史。 */
export async function legacyForkInfo(
  mysql: Sequelize,
  userId: string,
  sessionId: string,
  page: D2cTimeline[],
) {
  const result = new Map<number, ReturnType<typeof forkMessageInfo>>();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-/i.test(sessionId)) return result;
  const copies = page.filter(
    (row) =>
      row.kind === 'message' &&
      !row.runId &&
      !row.displayPayload?.forkRound &&
      row.seq! > 1 &&
      row.seq! <= 10001,
  );
  if (!copies.length) return result;
  const first = Math.min(...copies.map((row) => row.seq!));
  const limit = Math.max(...copies.map((row) => row.seq!)) - first + 1;
  if (limit > 500) return result;
  const timeline = mysql.models.D2cTimeline as typeof D2cTimeline;
  try {
    const header = await timeline.findOne({
      where: { sessionId, seq: 1, kind: 'message' },
      attributes: ['sdkItem'],
    });
    const source = header?.sdkItem?.forkSource as
      | { sessionId?: string; shareId?: string; throughSeq?: number }
      | undefined;
    const throughSeq = source?.throughSeq;
    if (!throughSeq || !Number.isSafeInteger(throughSeq) || throughSeq < 1) return result;
    let sourceId: string;
    if (source?.sessionId && source.sessionId !== sessionId) {
      await ownedSession(mysql, userId, source.sessionId, undefined, 'read');
      sourceId = source.sessionId;
    } else if (source?.shareId) {
      const published = await publishedSession(mysql, userId, source.shareId);
      sourceId = published.session.sessionId!;
    } else return result;
    const rows = await findOrderedRows(timeline, 'seq', {
      where: {
        sessionId: sourceId,
        kind: 'message',
        completed: true,
        seq: { [Op.gt]: 0, [Op.lte]: throughSeq },
      },
      attributes: ['seq', 'runId', 'displayPayload'],
      order: [['seq', 'ASC']],
      offset: first - 2,
      limit,
    });
    for (const copy of copies) {
      const row = rows[copy.seq! - first];
      const data = row?.displayPayload;
      if (
        data &&
        data.role === copy.displayPayload?.role &&
        typeof data.text === 'string' &&
        data.text === copy.displayPayload?.text
      )
        result.set(copy.seq!, forkMessageInfo(sessionId, row));
    }
  } catch {
    // 来源删除、失去访问权限或暂时不可用时，仍展示分支自身的消息。
  }
  return result;
}
