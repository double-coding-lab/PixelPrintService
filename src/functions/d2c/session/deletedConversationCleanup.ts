import { createHash } from 'node:crypto';
import { Op, literal, type Sequelize } from 'sequelize';
import type { D2cRun } from '../../../models/D2cRun';
import type { D2cSession } from '../../../models/D2cSession';
import type { D2cTimeline } from '../../../models/D2cTimeline';
import { createRedisCommand } from '../edit/store';

const batchSize = 64;
const terminal = ['succeeded', 'failed', 'cancelled'] as const;

/** 只清普通会话在线编辑正文键。无正文时索引与票据已不可读，沿用其两小时绝对期限。 */
export function createDeletedSessionDraftCleaner(redis: Parameters<typeof createRedisCommand>[0]) {
  return async (sessionId: string): Promise<void> => {
    // 与 createRedisEditStore 默认命名空间一致；DEL 单键原子执行，不把草稿/图片快照读回进程。
    const key =
      'pixelprint:edit:v1:session:' + createHash('sha256').update(sessionId).digest('hex');
    await createRedisCommand(redis)(key, ['DEL', key]);
  };
}

/** 单次最多清理 64 行对话或轮次。父会话锁与正常写入/软删除串行，Redis 失败可重试。 */
export async function cleanupDeletedConversationBatch(
  mysql: Sequelize,
  sessionId: string,
  clearDrafts?: (sessionId: string) => Promise<void>,
): Promise<boolean> {
  const sessions = mysql.models.D2cSession as typeof D2cSession;
  const runs = mysql.models.D2cRun as typeof D2cRun;
  const timeline = mysql.models.D2cTimeline as typeof D2cTimeline;
  return mysql.transaction(async (transaction) => {
    const query = { where: { sessionId }, transaction, lock: transaction.LOCK.UPDATE };
    const parent = await sessions.findOne({
      ...query,
      paranoid: false,
      attributes: ['id', 'sessionId', 'deletedAt', 'activeRunId'],
    });
    if (!parent || parent.sessionId !== sessionId || !parent.deletedAt)
      throw new Error('DELETED_CONVERSATION_SESSION_NOT_DELETED');
    if (
      parent.activeRunId !== null ||
      (await runs.findOne({
        ...query,
        attributes: ['id'],
        where: {
          sessionId,
          [Op.or]: [
            { status: { [Op.notIn]: [...terminal] } },
            { leaseOwner: { [Op.ne]: null } },
            { leaseExpiresAt: { [Op.ne]: null } },
          ],
        },
      }))
    )
      throw new Error('DELETED_CONVERSATION_SESSION_ACTIVE');

    // 旧版本保留策略依赖 branchBaseline / forkSource。只投影保留所需的三个标识，
    // 不加载 sdkItem、displayPayload、运行快照或其内嵌的对话及图片引用。
    const rows = await timeline.findAll({
      ...query,
      where: {
        sessionId,
        [Op.and]: literal(
          "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(sdkItem, '$.deletedConversationVersionAnchor')), '') <> 'retained'",
        ),
      },
      attributes: [
        'id',
        'kind',
        'runId',
        'seq',
        [
          literal("JSON_UNQUOTE(JSON_EXTRACT(sdkItem, '$.branchBaseline.versionId'))"),
          'baselineVersion',
        ],
        [literal("JSON_UNQUOTE(JSON_EXTRACT(sdkItem, '$.forkSource.versionId'))"), 'forkVersion'],
        [literal("JSON_UNQUOTE(JSON_EXTRACT(sdkItem, '$.forkSource.sessionId'))"), 'forkSession'],
      ],
      order: [['seq', 'ASC']],
      limit: batchSize,
    });
    const removeIds: string[] = [];
    for (const row of rows) {
      const baseline = row.get('baselineVersion');
      const forkVersion = row.get('forkVersion');
      const forkSession = row.get('forkSession');
      const baselineAnchor = (row.kind === 'message' || row.kind === 'stage') && baseline;
      const forkAnchor =
        row.kind === 'message' && row.seq === 1 && row.runId === null && forkSession && forkVersion;
      if (!baselineAnchor && !forkAnchor) {
        removeIds.push(row.id);
        continue;
      }
      await timeline.update(
        {
          messageId: null,
          toolCallId: null,
          runId: null,
          displayPayload: null,
          sdkItem: {
            deletedConversationVersionAnchor: 'retained',
            ...(baselineAnchor ? { branchBaseline: { versionId: baseline } } : {}),
            ...(forkAnchor
              ? { forkSource: { versionId: forkVersion, sessionId: forkSession } }
              : {}),
          },
        },
        { where: { sessionId, id: row.id }, transaction },
      );
    }
    if (removeIds.length)
      await timeline.destroy({ where: { sessionId, id: { [Op.in]: removeIds } }, transaction });
    const remaining = batchSize - rows.length;
    if (remaining === 0) return false;
    const removed = await runs.destroy({
      where: { sessionId, status: { [Op.in]: [...terminal] } },
      transaction,
      limit: remaining,
    });
    if (removed === remaining) return false;

    await sessions.update(
      { contextSummary: null, summaryThroughSeq: 0, validationState: null },
      {
        where: {
          sessionId,
          id: parent.id,
          [Op.or]: [
            { contextSummary: { [Op.ne]: null } },
            { summaryThroughSeq: { [Op.ne]: 0 } },
            { validationState: { [Op.ne]: null } },
          ],
        },
        paranoid: false,
        transaction,
      },
    );
    await clearDrafts?.(sessionId);
    return true;
  });
}
