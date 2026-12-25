import { randomUUID } from 'node:crypto';
import { Op, type Sequelize, type Transaction } from 'sequelize';
import type { D2cCheckpointCleanup } from '@/models/D2cCheckpointCleanup';
import { TextContentError } from '../content/store';
import { cleanupDeletedSessionBatch, CheckpointManifestMissing } from './checkpointCleanup';
import { cleanupDeletedConversationBatch } from './deletedConversationCleanup';
import type { D2cProcessCleanup } from '@/models/D2cProcessCleanup';

/** 任务与软删除同时提交，进程崩溃也能在重启后续作。 */
export async function enqueueCheckpointCleanup(
  mysql: Sequelize,
  ids: string[],
  transaction: Transaction,
) {
  if (!ids.length) return;
  const jobs = mysql.models.D2cCheckpointCleanup as typeof D2cCheckpointCleanup;
  const availableAt = new Date();
  await jobs.bulkCreate(
    ids.map((sessionId) => ({ sessionId, availableAt, manifestReceipt: null, claimId: null })),
    { transaction },
  );
}

type CleanupReport = (
  sessionId: string,
  result: string,
  detail?: { rowId: string; kind: string },
) => void;
/** 仅输出受控故障分类，不记录对象定位、正文或底层异常文本。 */
function failureCode(error: unknown) {
  if (error instanceof TextContentError) return error.code;
  if (
    error instanceof Error &&
    /^CHECKPOINT_(?:OBJECT_CLEANUP_UNCONFIRMED|CLEANUP_(?:PARENT_MISSING|SESSION_RESTORED|SESSION_ACTIVE|SESSION_CHANGED|ROW_CHANGED|RECEIPT_CONFLICT))$/.test(
      error.message,
    )
  )
    return error.message;
  return 'BATCH_FAILED';
}

/** 短事务领取一个会话的一批任务，过期租约允许其他实例接替。 */
export async function processCheckpointCleanup(
  mysql: Sequelize,
  report: CleanupReport,
  clean = cleanupDeletedSessionBatch,
  clearDrafts?: (sessionId: string) => Promise<void>,
) {
  const jobs = mysql.models.D2cCheckpointCleanup as typeof D2cCheckpointCleanup;
  const claimId = randomUUID();
  const claim = await mysql.transaction(async (transaction) => {
    const row = await jobs.findOne({
      where: { availableAt: { [Op.lte]: new Date() } },
      order: [
        ['availableAt', 'ASC'],
        ['sessionId', 'ASC'],
      ],
      transaction,
      lock: transaction.LOCK.UPDATE,
      skipLocked: true,
    });
    if (!row) return null;
    await row.update({ claimId, availableAt: new Date(Date.now() + 5 * 60_000) }, { transaction });
    return {
      sessionId: row.sessionId,
      conversationDone: row.conversationDone,
    };
  });
  if (!claim) return false;
  const { sessionId } = claim;
  const where = { sessionId, claimId };
  try {
    if (!claim.conversationDone) {
      const conversationDone = await cleanupDeletedConversationBatch(mysql, sessionId, clearDrafts);
      if (conversationDone) {
        // 已交接的文件由到期任务继续回收，已完成的标记可随会话移除。
        await (mysql.models.D2cProcessCleanup as typeof D2cProcessCleanup).destroy({
          where: { sessionId, phase: 'done' },
        });
      }
      await jobs.update({ conversationDone, availableAt: new Date(), claimId: null }, { where });
    } else if (await clean(mysql, sessionId)) {
      if (await jobs.destroy({ where })) report(sessionId, 'COMPLETED');
    } else await jobs.update({ availableAt: new Date(), claimId: null }, { where });
  } catch (error) {
    if (error instanceof CheckpointManifestMissing) {
      report(sessionId, 'CHECKPOINT_CLEANUP_MANIFEST_MISSING', {
        rowId: error.rowId,
        kind: error.kind,
      });
    } else report(sessionId, failureCode(error));
    await jobs.update({ availableAt: new Date(Date.now() + 60_000), claimId: null }, { where });
  }
  return true;
}

/** 单实例串行限速执行；关闭时等待在途批次。 */
export function startCheckpointCleanup(
  mysql: Sequelize,
  report: CleanupReport,
  clearDrafts: ((sessionId: string) => Promise<void>) | undefined,
) {
  let stopped = false;
  let timer: NodeJS.Timeout;
  let running: Promise<void> | undefined;
  function schedule(delay: number) {
    if (stopped) return;
    timer = setTimeout(() => {
      running = processCheckpointCleanup(mysql, report, cleanupDeletedSessionBatch, clearDrafts)
        .then((found) => schedule(found ? 150 : 5000))
        .catch(() => {
          report('', 'QUEUE_UNAVAILABLE');
          schedule(60_000);
        });
    }, delay);
    timer.unref();
  }
  schedule(1000);
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}
