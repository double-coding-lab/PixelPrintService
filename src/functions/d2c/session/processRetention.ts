import { randomUUID } from 'node:crypto';
import { IndexHints, Op, type Sequelize, type Transaction } from 'sequelize';
import type { D2cRun } from '@/models/D2cRun';
import type { D2cSession } from '@/models/D2cSession';
import type { D2cProcessCleanup, DetachedPayload } from '@/models/D2cProcessCleanup';
import type { D2cAgentCheckpoint } from '@/models/D2cAgentCheckpoint';
import type { D2cAgentWrite } from '@/models/D2cAgentWrite';
import { checkpointPayloadScope } from '../content/checkpointRuntime';
import { deleteCheckpointObjects } from '../content/checkpointCleanup';
import { cleanupExpiredTimelineBatch } from './timelineRetention';

const hour = 3600000;
export const processRetentionMs = 72 * hour;
const finalStates = ['succeeded', 'failed', 'cancelled'];
const archive = '__pixelprint_internal_history';
const batchSize = 32;
type Report = (event: string, details: Record<string, string | number>) => void;

/** 主键游标分批检查已结束轮次。updatedAt 是终态结算写入时间，后续变更只会推迟回收。 */
export async function discoverExpiredRuns(mysql: Sequelize, cursor: string, now: number) {
  const runs = mysql.models.D2cRun as typeof D2cRun;
  const jobs = mysql.models.D2cProcessCleanup as typeof D2cProcessCleanup;
  const page = await runs.findAll({
    attributes: ['id', 'sessionId', 'runId', 'status', 'updatedAt'],
    where: { id: { [Op.gt]: cursor } },
    order: [['id', 'ASC']],
    limit: 256,
    raw: true,
  });
  const expired = page.filter(
    (row) =>
      row.sessionId &&
      row.runId &&
      finalStates.includes(row.status) &&
      row.updatedAt.getTime() <= now - processRetentionMs,
  );
  if (expired.length) {
    const known = await jobs.findAll({
      attributes: ['runId'],
      where: { runId: expired.map((r) => r.runId!) },
      raw: true,
    });
    const ids = new Set(known.map((r) => r.runId));
    const fresh = expired.filter((r) => !ids.has(r.runId!));
    if (fresh.length)
      await jobs.bulkCreate(
        fresh.map((r) => ({
          runId: r.runId!,
          sessionId: r.sessionId!,
          availableAt: new Date(now),
        })),
        { ignoreDuplicates: true },
      );
  }
  return page.length === 256 ? page[255].id : undefined;
}

/** 旧库没有 runId 列。按同一会话的终态时间划界，后续轮次覆盖过的行不可回收。 */
async function detachRows(
  mysql: Sequelize,
  job: Pick<D2cProcessCleanup, 'sessionId' | 'phase' | 'lastRowId'>,
  endedAt: Date | null,
  transaction: Transaction,
) {
  const checkpoints = (mysql.models.D2cAgentCheckpoint as typeof D2cAgentCheckpoint).scope(
    'checkpointBody',
  );
  const writes = (mysql.models.D2cAgentWrite as typeof D2cAgentWrite).scope('checkpointBody');
  const { sessionId } = job;
  const where = {
    sessionId,
    id: { [Op.gt]: job.lastRowId },
    ...(endedAt && {
      createdAt: { [Op.lte]: endedAt },
      updatedAt: { [Op.lte]: endedAt },
      checkpointNs: { [Op.ne]: archive },
    }),
  };
  const query = {
    where,
    transaction,
    // 限定会话索引，避免 ORDER BY id + FOR UPDATE 沿主键扫描并锁住其他会话。
    indexHints: [
      {
        type: IndexHints.FORCE,
        values: [
          job.phase === 'checkpoint' ? 'uk_d2c_agent_checkpoint_key' : 'uk_d2c_agent_write_key',
        ],
      },
    ],
    lock: transaction.LOCK.UPDATE,
    order: [['id', 'ASC']] as [string, string][],
    limit: batchSize,
    raw: true,
  };
  const identity = ['id', 'namespaceHash', 'checkpointId'];
  const pending: DetachedPayload[] = [];
  const ids: string[] = [];
  let last: string | undefined;
  if (job.phase === 'checkpoint') {
    const rows = await checkpoints.findAll({
      ...query,
      attributes: [...identity, 'checkpointType', 'metadataType', 'checkpointRef', 'metadataRef'],
    });
    for (const row of rows) {
      const { namespaceHash, checkpointId } = row;
      for (const kind of ['checkpoint', 'metadata'] as const) {
        const reference = kind === 'checkpoint' ? row.checkpointRef : row.metadataRef;
        if (reference)
          pending.push({
            identity: {
              sessionId,
              namespaceHash,
              checkpointId,
              kind,
              type: kind === 'checkpoint' ? row.checkpointType : row.metadataType,
            },
            reference,
          });
      }
      ids.push(row.id);
    }
    last = rows.at(-1)?.id;
  } else {
    const rows = await writes.findAll({
      ...query,
      attributes: [...identity, 'taskHash', 'idx', 'valueType', 'valueRef'],
    });
    // 新检查点回放还可能读取父检查点的 TASKS，即使父检查点本身已过期。
    const keys = rows.map((r) => r.checkpointId);
    const kept = keys.length
      ? await checkpoints.findAll({
          attributes: ['namespaceHash', 'checkpointId', 'parentCheckpointId'],
          transaction,
          raw: true,
          where: { sessionId, [Op.or]: [{ checkpointId: keys }, { parentCheckpointId: keys }] },
        })
      : [];
    for (const row of rows) {
      const { namespaceHash, checkpointId, taskHash, idx } = row;
      if (
        kept.some(
          (c) =>
            c.namespaceHash === namespaceHash &&
            (c.checkpointId === checkpointId || c.parentCheckpointId === checkpointId),
        )
      )
        continue;
      if (row.valueRef)
        pending.push({
          identity: {
            sessionId,
            namespaceHash,
            checkpointId,
            kind: 'write',
            taskHash,
            idx,
            type: row.valueType,
          },
          reference: row.valueRef,
        });
      ids.push(row.id);
    }
    last = rows.at(-1)?.id;
  }
  for (const item of pending) {
    if (item.reference.scope !== checkpointPayloadScope(item.identity))
      throw Error('RETENTION_SCOPE');
  }
  if (ids.length) {
    const options = { where: { sessionId, id: ids }, transaction };
    const removed =
      job.phase === 'checkpoint'
        ? await checkpoints.destroy(options)
        : await writes.destroy(options);
    if (removed !== ids.length) throw Error('RETENTION_RACE');
  }
  return { last, pending, removed: ids.length };
}

/** 会话锁内撤下所有旧上下文，包括可能引用已删消息的归档。只交接对象引用，不在事务内发网络请求。 */
export async function resetConversationCheckpoints(
  mysql: Sequelize,
  sessionId: string,
  transaction: Transaction,
) {
  const jobs = mysql.models.D2cProcessCleanup as typeof D2cProcessCleanup;
  for (const phase of ['checkpoint', 'write'] as const) {
    let lastRowId = '0';
    for (;;) {
      const { last, pending } = await detachRows(
        mysql,
        { sessionId, phase, lastRowId },
        null,
        transaction,
      );
      if (!last) break;
      lastRowId = last;
      // 独立回收批次不占用正常轮次的到期任务，引用清空后由消费端移除。
      if (pending.length)
        await jobs.create(
          {
            sessionId,
            runId: 'chat-' + randomUUID(),
            phase: 'write',
            availableAt: new Date(),
            pending,
          },
          { transaction },
        );
    }
  }
}

/** 过期任务按批推进，保留正常会话的历史归档。 */
async function detachBatch(
  mysql: Sequelize,
  job: D2cProcessCleanup,
  endedAt: Date,
  transaction: Transaction,
) {
  const { last, pending, removed } = await detachRows(mysql, job, endedAt, transaction);
  const done = !last && job.phase === 'write';
  if (last)
    await job.update(
      { lastRowId: last, pending: pending.length ? pending : null },
      { transaction },
    );
  else
    await job.update(
      { phase: job.phase === 'checkpoint' ? 'write' : 'done', lastRowId: '0' },
      { transaction },
    );
  return { removed, done };
}

/** 父会话、执行、清理任务按固定顺序加锁。同一批只在事务中交接引用，远端 I/O 在提交后执行。 */
export async function retireBatch(mysql: Sequelize, claim: D2cProcessCleanup, now: number) {
  const sessions = mysql.models.D2cSession as typeof D2cSession;
  const runs = mysql.models.D2cRun as typeof D2cRun;
  const jobs = mysql.models.D2cProcessCleanup as typeof D2cProcessCleanup;
  const { sessionId, runId, claimId } = claim;
  return mysql.transaction(async (transaction) => {
    const lock = { transaction, lock: transaction.LOCK.UPDATE };
    const session = await sessions.findOne({
      ...lock,
      paranoid: false,
      attributes: ['sessionId', 'activeRunId', 'deletedAt'],
      where: { sessionId },
    });
    const run = await runs.findOne({
      ...lock,
      where: { sessionId, runId },
      attributes: ['runId', 'status', 'updatedAt', 'leaseOwner', 'leaseExpiresAt'],
    });
    const job = await jobs.findOne({ ...lock, where: { runId, sessionId, claimId } });
    if (!job || job.pending?.length) return 0;
    if (!session || session.deletedAt || !run) {
      await job.destroy({ transaction });
      return 0;
    }
    if (
      session.activeRunId !== null ||
      !finalStates.includes(run.status) ||
      run.leaseOwner ||
      run.leaseExpiresAt ||
      !(run.updatedAt.getTime() <= now - processRetentionMs) ||
      // 即使旧数据缺少 activeRunId，也不能回收同一会话里仍可能用于恢复的状态。
      (await runs.findOne({
        ...lock,
        attributes: ['id'],
        where: {
          sessionId,
          [Op.or]: [
            { status: { [Op.notIn]: finalStates } },
            { leaseOwner: { [Op.ne]: null } },
            { leaseExpiresAt: { [Op.ne]: null } },
          ],
        },
      }))
    ) {
      await job.update({ claimId: null, availableAt: new Date(now + hour) }, { transaction });
      return 0;
    }
    let removed = 0;
    let done = false;
    if (job.phase === 'timeline') {
      if (await cleanupExpiredTimelineBatch(mysql, sessionId, runId, transaction)) {
        await job.update({ phase: 'checkpoint' }, { transaction });
      }
    } else if (job.phase === 'checkpoint' || job.phase === 'write') {
      ({ removed, done } = await detachBatch(mysql, job, run.updatedAt, transaction));
    } else throw Error('RETENTION_PHASE');
    if (done) {
      // 不改变原结束时间，避免诊断计时、到期时间受后台清理影响。
      await runs.update(
        { checkpoint: null, pendingInteraction: null, updatedAt: run.updatedAt },
        { where: { sessionId, runId }, transaction, silent: true },
      );
    }
    await job.update({ claimId: null, availableAt: done ? null : new Date(now) }, { transaction });
    return removed;
  });
}

/** 删除回执与当前引用绑定。崩溃后已删除的普通文件可重放，缺少分块清单必须核对回执。 */
export async function drainDetachedBatch(
  mysql: Sequelize,
  job: D2cProcessCleanup,
  remove = deleteCheckpointObjects,
) {
  const jobs = mysql.models.D2cProcessCleanup as typeof D2cProcessCleanup;
  const { runId, sessionId, claimId } = job;
  const where = { runId, sessionId, claimId };
  const pending = job.pending ?? [];
  let receipt = job.manifestReceipt;
  for (const [index, item] of pending.entries()) {
    if (item.identity.sessionId !== sessionId) throw Error('RETENTION_SCOPE');
    const scope = checkpointPayloadScope(item.identity);
    const objectId = item.reference.objectId;
    if (typeof objectId !== 'string') throw Error('RETENTION_OBJECT');
    const result = await remove(mysql, item.reference, scope, async () => {
      const [changed] = await jobs.update({ manifestReceipt: objectId }, { where });
      if (!changed && receipt !== objectId) throw Error('RETENTION_LEASE');
      receipt = objectId;
    });
    if (result === 'manifest-missing' && receipt !== objectId) throw Error('RETENTION_MANIFEST');
    // 每份分块清单都需单独确认，普通对象整批确认即可。
    if (receipt === objectId) {
      const [changed] = await jobs.update(
        { manifestReceipt: null, pending: pending.slice(index + 1) },
        { where },
      );
      if (!changed) throw Error('RETENTION_LEASE');
      receipt = null;
    }
  }
  await jobs.update({ pending: null, claimId: null, availableAt: new Date() }, { where });
}

/** 每个领取者只处理一批。租约失效或关机后，其他实例可接续处理。 */
export async function processExpiredRun(mysql: Sequelize, report: Report) {
  const jobs = mysql.models.D2cProcessCleanup as typeof D2cProcessCleanup;
  const now = Date.now();
  const job = await mysql.transaction(async (transaction) => {
    const row = await jobs.findOne({
      where: { availableAt: { [Op.lte]: new Date(now) } },
      order: [
        ['availableAt', 'ASC'],
        ['runId', 'ASC'],
      ],
      transaction,
      lock: transaction.LOCK.UPDATE,
      skipLocked: true,
    });
    if (!row) return null;
    return row.update(
      { claimId: randomUUID(), availableAt: new Date(now + 5 * 60000) },
      { transaction },
    );
  });
  if (!job) return false;
  const { runId, sessionId, claimId } = job;
  try {
    const files = job.pending?.length ?? 0;
    const rows = files ? 0 : await retireBatch(mysql, job, now);
    if (files) await drainDetachedBatch(mysql, job);
    if (files || rows) report('RECLAIMED', { runId, sessionId, rows, files });
  } catch {
    report('RETRY', { runId, sessionId });
    await jobs.update(
      { claimId: null, availableAt: new Date(now + 60000) },
      { where: { runId, claimId } },
    );
  }
  return true;
}

/** 每小时按主键补扫，包括升级前已有的终态轮次。发现和消费各自推进，避免长队列阻塞扫描。 */
export function startProcessRetention(mysql: Sequelize, report: Report) {
  let stopped = false;
  let cursor = '0',
    nextScan = 0;
  let timer: NodeJS.Timeout;
  let running: Promise<void> | undefined;
  async function tick() {
    let delay = 5000;
    try {
      if (Date.now() >= nextScan) {
        const next = await discoverExpiredRuns(mysql, cursor, Date.now());
        cursor = next ?? '0';
        if (!next) nextScan = Date.now() + hour;
        else delay = 250;
      }
      if (!stopped && (await processExpiredRun(mysql, report))) delay = 150;
    } catch {
      report('UNAVAILABLE', {});
      delay = 60000;
    }
    if (!stopped) schedule(delay);
  }
  function schedule(delay: number) {
    timer = setTimeout(() => {
      running = tick();
    }, delay);
    timer.unref();
  }
  schedule(5000);
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}
