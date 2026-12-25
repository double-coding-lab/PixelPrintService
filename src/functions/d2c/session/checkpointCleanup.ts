import { createHash } from 'node:crypto';
import type { D2cCheckpointCleanup } from '../../../models/D2cCheckpointCleanup';
import { isDeepStrictEqual } from 'node:util';
import type { Sequelize, Transaction } from 'sequelize';
import type { D2cAgentCheckpoint } from '../../../models/D2cAgentCheckpoint';
import type { D2cAgentWrite } from '../../../models/D2cAgentWrite';
import type { D2cSession } from '../../../models/D2cSession';
import { deleteCheckpointObjects } from '../content/checkpointCleanup';
import { checkpointPayloadScope } from '../content/checkpointRuntime';

const batchSize = 16;
const identityFields = ['id', 'namespaceHash', 'checkpointId', 'updatedAt'];
const writeFields = [...identityFields, 'taskHash', 'idx', 'valueType', 'valueRef'];
const checkpointFields = [
  ...identityFields,
  'checkpointType',
  'checkpointRef',
  'metadataType',
  'metadataRef',
];

/** 可审计的分块状态未知错误，只携带数据库行号和列类别。 */
export class CheckpointManifestMissing extends Error {
  constructor(
    readonly rowId: string,
    readonly kind: 'checkpoint' | 'metadata' | 'write',
  ) {
    super('CHECKPOINT_CLEANUP_MANIFEST_MISSING');
  }
}

/** claim 过期允许重入。对象操作在事务外，数据库删除必须再次确认父会话和同一行快照。 */
export async function cleanupDeletedSessionBatch(
  mysql: Sequelize,
  sessionId: string,
): Promise<boolean> {
  const sessions = mysql.models.D2cSession as typeof D2cSession;
  // 显式查询引用列；缺列必须失败，不能把外置行误当作纯 BLOB 行。
  const writes = (mysql.models.D2cAgentWrite as typeof D2cAgentWrite).scope('checkpointBody');
  const checkpoints = (mysql.models.D2cAgentCheckpoint as typeof D2cAgentCheckpoint).scope(
    'checkpointBody',
  );

  /** 两个事务均先锁父行；异常由队列退避重试。 */
  async function lockParent(transaction: Transaction) {
    const parent = await sessions.findOne({
      where: { sessionId },
      transaction,
      lock: transaction.LOCK.UPDATE,
      paranoid: false,
      attributes: ['sessionId', 'deletedAt', 'activeRunId'],
    });
    if (!parent || parent.sessionId !== sessionId)
      throw new Error('CHECKPOINT_CLEANUP_PARENT_MISSING');
    if (!parent.deletedAt) throw new Error('CHECKPOINT_CLEANUP_SESSION_RESTORED');
    if (parent.activeRunId !== null) throw new Error('CHECKPOINT_CLEANUP_SESSION_ACTIVE');
    return parent.deletedAt.getTime();
  }

  for (let count = 0; ; count++) {
    const probe = count === batchSize;
    const snapshot = await mysql.transaction(async (transaction) => {
      const deletedAt = await lockParent(transaction);
      const query = { where: { sessionId }, transaction, lock: transaction.LOCK.UPDATE, raw: true };
      const write = await writes.findOne({
        ...query,
        order: ['namespaceHash', 'checkpointId', 'taskHash', 'idx'],
        attributes: probe ? ['id'] : writeFields,
      });
      if (write) return { kind: 'write' as const, row: write, deletedAt };
      const row = await checkpoints.findOne({
        ...query,
        order: ['namespaceHash', 'checkpointId'],
        attributes: probe ? ['id'] : checkpointFields,
      });
      return row && { kind: 'checkpoint' as const, row, deletedAt };
    });
    if (!snapshot) return true;
    if (probe) return false;
    const { row, deletedAt } = snapshot;
    const where = { sessionId, id: row.id };
    const jobs = mysql.models.D2cCheckpointCleanup as typeof D2cCheckpointCleanup;
    const kind =
      snapshot.kind === 'write'
        ? 'write'
        : snapshot.row.checkpointRef !== null
          ? 'checkpoint'
          : 'metadata';
    const reference =
      snapshot.kind === 'write'
        ? snapshot.row.valueRef
        : kind === 'checkpoint'
          ? snapshot.row.checkpointRef
          : snapshot.row.metadataRef;
    const identity = {
      sessionId,
      namespaceHash: row.namespaceHash,
      checkpointId: row.checkpointId,
    };
    const keepMetadata =
      snapshot.kind === 'checkpoint' && kind === 'checkpoint' && snapshot.row.metadataRef !== null;

    /** 对象 I/O 后重新锁父会话和子行，回执和最终删除仅适用于最初的快照。 */
    const lockSnapshot = async (transaction: Transaction) => {
      if ((await lockParent(transaction)) !== deletedAt)
        throw new Error('CHECKPOINT_CLEANUP_SESSION_CHANGED');
      const query = { where, transaction, lock: transaction.LOCK.UPDATE, raw: true };
      const current =
        snapshot.kind === 'write'
          ? await writes.findOne({ ...query, attributes: writeFields })
          : await checkpoints.findOne({ ...query, attributes: checkpointFields });
      if (current && !isDeepStrictEqual(current, row))
        throw new Error('CHECKPOINT_CLEANUP_ROW_CHANGED');
      return current;
    };
    let receipt: string | undefined;
    let missing = false;
    if (reference !== null) {
      const scope = checkpointPayloadScope(
        snapshot.kind === 'write'
          ? {
              ...identity,
              kind: 'write',
              type: snapshot.row.valueType,
              taskHash: snapshot.row.taskHash,
              idx: snapshot.row.idx,
            }
          : {
              ...identity,
              kind,
              type: kind === 'checkpoint' ? snapshot.row.checkpointType : snapshot.row.metadataType,
            },
      );
      // 哈希绑定表/行、载荷类型和完整不可变引用，单个会话任务依序处理各引用。
      const token = createHash('sha256')
        .update(
          JSON.stringify([deletedAt, row.id, scope, reference], (_key, value: unknown) => {
            if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
            const record = value as Record<string, unknown>;
            return Object.fromEntries(
              Object.keys(record)
                .sort()
                .map((key) => [key, record[key]]),
            );
          }),
        )
        .digest('hex');
      const result = await deleteCheckpointObjects(mysql, reference, scope, async () => {
        await mysql.transaction(async (transaction) => {
          if (!(await lockSnapshot(transaction))) throw new Error('CHECKPOINT_CLEANUP_ROW_CHANGED');
          const job = await jobs.findOne({
            where: { sessionId },
            attributes: ['sessionId', 'manifestReceipt'],
            transaction,
            lock: transaction.LOCK.UPDATE,
          });
          if (!job || (job.manifestReceipt !== null && job.manifestReceipt !== token))
            throw new Error('CHECKPOINT_CLEANUP_RECEIPT_CONFLICT');
          if (job.manifestReceipt !== token)
            await job.update({ manifestReceipt: token }, { transaction });
        });
        receipt = token;
      });
      if (result === 'manifest-missing') {
        receipt = token;
        missing = true;
      } else if (result !== 'already-absent' && result !== 'deleted') {
        throw new Error('CHECKPOINT_OBJECT_CLEANUP_UNCONFIRMED');
      }
    }

    await mysql.transaction(async (transaction) => {
      if (!(await lockSnapshot(transaction))) return;
      if (receipt) {
        // 回执消费与删行（或清除第一个引用）同事务。只有匹配的回执能证明缺清单前全部分块已处理。
        const [matched] = await jobs.update(
          { manifestReceipt: null },
          { where: { sessionId, manifestReceipt: receipt }, transaction },
        );
        if (matched !== 1) {
          if (missing) throw new CheckpointManifestMissing(String(row.id), kind);
          throw new Error('CHECKPOINT_CLEANUP_RECEIPT_CONFLICT');
        }
      }
      if (snapshot.kind === 'write') await writes.destroy({ where, transaction });
      else if (keepMetadata)
        await checkpoints.update({ checkpointRef: null }, { where, transaction });
      else await checkpoints.destroy({ where, transaction });
    });
  }
}
