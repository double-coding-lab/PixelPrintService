import {
  Op,
  col,
  fn,
  literal,
  where as sqlWhere,
  type Sequelize,
  type Transaction,
} from 'sequelize';
import { deadlockTransaction } from '@/common/deadlockTransaction';
import type { D2cVersion } from '@/models/D2cVersion';
import type { D2cVersionFile } from '@/models/D2cVersionFile';
import type { D2cPreview } from '@/models/D2cPreview';
import type { D2cTimeline } from '@/models/D2cTimeline';
import type { D2cWorkspace } from '@/models/D2cWorkspace';
import type { D2cSession } from '@/models/D2cSession';
import { authorizeVersion, authorizeVersionSource } from './galleryAccess';
import { automaticVersionRequest, FIRST_GENERATION_REQUEST_ID } from './firstGeneration';
import { ownedSession, requireIdentifier, SessionError } from '../session/access';
import { sameUser } from '../team/access';
import { findOrderedRows } from '../utils/orderedRead';
import type { StorageFileObject } from '@/hooks/tools/storage';
import { contentAttributes, contentModel } from '../content/runtime';
import { createHash, randomUUID } from 'node:crypto';
import { parseTextContentReference } from '../content/store';

const DAY = 86_400_000;

/** 版本资源回收审计白名单；不包含 URL、正文、凭据或上游异常文本。 */
export type VersionRetentionAuditEvent = {
  event:
    | 'version_invalidated'
    | 'object_retained'
    | 'delete_started'
    | 'delete_succeeded'
    | 'delete_failed';
  versionId: string;
  sessionId?: string;
  workspaceId?: string;
  reason: 'VERSION_EXPIRED' | 'VERSION_DELETED';
  observedAt: string;
  attemptId?: string;
  objectId?: string;
  objectName?: string;
  provider?: StorageFileObject['provider'];
  contentSha256?: string;
  bytes?: number;
  durationMs?: number;
  statusCode?: number;
  failureCode?: 'VERSION_OBJECT_DELETE_TIMEOUT' | 'VERSION_OBJECT_DELETE_FAILED';
  outcome?: 'unknown';
  pendingObjectCount?: number;
  retainedObjectCount?: number;
  prunedFileCount?: number;
};
type Version = Pick<
  D2cVersion,
  'status' | 'clientRequestId' | 'createdAt' | 'configSnapshot' | 'error'
>;

/** 只读取保留期元数据。时间戳统一使用 epoch 毫秒；旧自动版本从创建时间起算。 */
export function versionRetention(version: Version) {
  const stored = version.configSnapshot?.retention as Record<string, unknown> | undefined;
  const permanent =
    !automaticVersionRequest(version.clientRequestId) ||
    version.clientRequestId === FIRST_GENERATION_REQUEST_ID ||
    stored?.permanent === true;
  const created = new Date(version.createdAt).getTime();
  const expiresAt = permanent
    ? null
    : typeof stored?.expiresAt === 'number' && Number.isFinite(stored.expiresAt)
      ? stored.expiresAt
      : created + DAY;
  return {
    permanent,
    expiresAt,
    lastUsedAt: typeof stored?.lastUsedAt === 'number' ? stored.lastUsedAt : null,
  };
}

/** 不续期、不恢复过期版本；调用者仍必须先完成对象权限检查。 */
export function assertVersionAvailable(version: Version, now = Date.now()) {
  const reason = version.error?.reason;
  if (reason === 'VERSION_DELETED') throw new SessionError(410, 'VERSION_DELETED', '该版本已删除');
  const retention = versionRetention(version);
  if (
    reason === 'VERSION_EXPIRED' ||
    (!retention.permanent && (!Number.isFinite(retention.expiresAt) || retention.expiresAt! <= now))
  )
    throw new SessionError(410, 'VERSION_EXPIRED', '该版本已过期，请使用仍有效的版本');
  if (version.status !== 'ready')
    throw new SessionError(409, 'VERSION_NOT_READY', '暂存版本尚未就绪');
}

/** 固定 SQL 表别名仅由服务端提供；列表和清理共用同一有效期限条件。 */
function availableSql(alias: 'D2cVersion' | 'dependent', now: number) {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('VERSION_RETENTION_CLOCK_INVALID');
  const c = (name: string) => `\`${alias}\`.\`${name}\``;
  const request = c('clientRequestId');
  const config = c('configSnapshot');
  return `(${request} IS NULL OR ${request} = '${FIRST_GENERATION_REQUEST_ID}' OR
    (${request} NOT LIKE 'auto:run:%' AND ${request} NOT LIKE 'auto:before:%' AND ${request} NOT LIKE 'auto:baseline:%') OR
    JSON_UNQUOTE(JSON_EXTRACT(${config}, '$.retention.permanent')) = 'true' OR
    COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(${config}, '$.retention.expiresAt')) AS UNSIGNED),
      UNIX_TIMESTAMP(${c('createdAt')}) * 1000 + ${DAY}) > ${now})`;
}

/** 列表只按有效性过滤，绝不因为分页、轮询或封面加载更新期限。 */
export function versionAvailableWhere(now = Date.now()) {
  return literal(availableSql('D2cVersion', now));
}

/** 在持有版本行锁的引用事务内永久保留，墓碑保持失效。 */
export async function retainReferencedVersion(
  version: D2cVersion,
  transaction: Transaction,
  at = Date.now(),
) {
  if (
    versionRetention(version).permanent ||
    ['VERSION_EXPIRED', 'VERSION_DELETED'].includes(String(version.error?.reason))
  )
    return;
  await version.update(
    {
      configSnapshot: {
        ...version.configSnapshot,
        retention: {
          ...(version.configSnapshot?.retention as Record<string, unknown> | undefined),
          permanent: true,
          lastUsedAt: at,
          expiresAt: null,
        },
      },
    },
    { transaction },
  );
}

/** 删除事务已锁定父记录；将仍有效的自动结果转为永久保留，保留原有访问范围。 */
export async function retainSessionArtifacts(
  mysql: Sequelize,
  workspaceId: string,
  sessionIds: readonly string[],
  transaction: Transaction,
) {
  if (!sessionIds.length) return;
  const versions = mysql.models.D2cVersion as typeof D2cVersion;
  const rows = await versions.findAll({
    where: {
      workspaceId,
      sessionId: { [Op.in]: [...sessionIds] },
      status: 'ready',
      [Op.and]: [sqlWhere(fn('LOCATE', 'auto:run:', col('clientRequestId')), 1)],
    },
    attributes: ['id', 'versionId', 'clientRequestId', 'createdAt', 'configSnapshot', 'error'],
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  const at = Date.now();
  for (const row of rows) {
    const { expiresAt } = versionRetention(row);
    if (expiresAt !== null && expiresAt > at) await retainReferencedVersion(row, transaction, at);
  }
}

/** 实际使用才续期；传入事务复用调用者的版本锁，永不延长已过期或已删除版本。 */
export async function touchVersion(
  mysql: Sequelize,
  userId: string,
  versionId: string,
  options: { transaction?: Transaction; sessionId?: string; now?: number } = {},
): Promise<D2cVersion> {
  requireIdentifier(userId);
  requireIdentifier(versionId);
  let sourceVersion: D2cVersion | undefined;
  if (!options.transaction) {
    const initial = await (mysql.models.D2cVersion as typeof D2cVersion).findOne({
      where: { versionId },
    });
    if (!initial) throw new SessionError(404, 'VERSION_NOT_FOUND', '暂存版本不存在');
    const at = options.now ?? Date.now();
    await authorizeVersion(mysql, userId, initial, undefined, at);
    if (versionRetention(initial).permanent && !options.sessionId) return initial;
    if (automaticVersionRequest(initial.clientRequestId)) sourceVersion = initial;
  }
  const run = async (transaction: Transaction) => {
    if (options.sessionId) await ownedSession(mysql, userId, options.sessionId, transaction);
    else if (sourceVersion)
      await authorizeVersionSource(mysql, userId, sourceVersion, transaction, true);
    const version = await (mysql.models.D2cVersion as typeof D2cVersion).findOne({
      where: { versionId, ...(options.sessionId ? { sessionId: options.sessionId } : {}) },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!version) throw new SessionError(404, 'VERSION_NOT_FOUND', '暂存版本不存在');
    const now = options.now ?? Date.now();
    await authorizeVersion(mysql, userId, version, transaction, now);
    const retention = versionRetention(version);
    if (!retention.permanent) {
      await version.update(
        {
          configSnapshot: {
            ...JSON.parse(JSON.stringify(version.configSnapshot ?? {})),
            retention: {
              ...JSON.parse(JSON.stringify(version.configSnapshot?.retention ?? {})),
              permanent: false,
              lastUsedAt: now,
              expiresAt: now + DAY,
            },
          },
        },
        { transaction },
      );
    }
    return version;
  };
  return options.transaction ? run(options.transaction) : mysql.transaction(run);
}

function objectKey(value: StorageFileObject) {
  return JSON.stringify([value.provider, value.fileName]);
}
function uniqueObjects(values: unknown[]): StorageFileObject[] {
  const result = new Map<string, StorageFileObject>();
  for (const value of values) {
    const object = value as StorageFileObject | null;
    if (
      !object ||
      !['local', 's3'].includes(object.provider) ||
      typeof object.fileName !== 'string' ||
      !object.fileName ||
      /[\\%?#:\u0000-\u001f\u007f]/u.test(object.fileName) ||
      object.fileName.split('/').some((part) => !part.trim() || part === '.' || part === '..') ||
      typeof object.url !== 'string' ||
      !/^[a-f0-9]{64}$/.test(object.sha256) ||
      !Number.isSafeInteger(object.size) ||
      object.size <= 0
    )
      continue;
    result.set(objectKey(object), JSON.parse(JSON.stringify(object)));
  }
  return [...result.values()];
}

/** 图片及无法确认类型的对象保留；只让格式明确的非图片文件进入远端回收。 */
function sharedImageObject(object: StorageFileObject): boolean {
  return (
    object.mimeType?.toLowerCase().startsWith('image/') === true ||
    !/\.(?:zip|html|js|css|json|woff2?|ttf|otf|eot|mp4|webm|mp3|wav)$/i.test(object.fileName)
  );
}

/** 先合并图片身份证据再去重，避免旧回执缺少 MIME 时覆盖已知的图片属性。 */
function partitionObjects(values: unknown[], retained: unknown[]) {
  const known = uniqueObjects(retained);
  const images = new Set(known.map(objectKey));
  for (const value of values) {
    const [object] = uniqueObjects([value]);
    if (object && sharedImageObject(object)) images.add(objectKey(object));
  }
  return {
    retained: uniqueObjects([...values, ...known]).filter((value) => images.has(objectKey(value))),
    reclaimable: uniqueObjects(values).filter((value) => !images.has(objectKey(value))),
  };
}

/** 图片保留定位供引用审计，独占文件才登记回收；不要求 ready、不改变使用期限。 */
export async function registerVersionObject(
  mysql: Sequelize,
  versionId: string,
  locator: StorageFileObject,
): Promise<void> {
  requireIdentifier(versionId);
  const [object] = uniqueObjects([locator]);
  if (!object) throw new SessionError(503, 'VERSION_OBJECT_INVALID', '版本对象回执无效');
  const versions = mysql.models.D2cVersion as typeof D2cVersion;
  const source = await versions.findOne({
    where: { versionId },
    attributes: ['versionId', 'workspaceId', 'sessionId'],
  });
  if (!source) throw new SessionError(404, 'VERSION_NOT_FOUND', '暂存版本不存在');
  await mysql.transaction(async (transaction) => {
    // 来源可能已软删，记账不依赖其权限或存活；有来源时仍遵守业务写入锁序。
    if (source.workspaceId) {
      await (mysql.models.D2cWorkspace as typeof D2cWorkspace).findOne({
        where: { workspaceId: source.workspaceId },
        attributes: ['workspaceId'],
        transaction,
        lock: transaction.LOCK.UPDATE,
        paranoid: false,
      });
      if (source.sessionId)
        await (mysql.models.D2cSession as typeof D2cSession).findOne({
          where: { sessionId: source.sessionId },
          attributes: ['sessionId'],
          transaction,
          lock: transaction.LOCK.UPDATE,
          paranoid: false,
        });
    }
    const row = await versions.findOne({
      where: { versionId },
      attributes: [
        'id',
        'versionId',
        'status',
        'clientRequestId',
        'createdAt',
        'configSnapshot',
        'error',
      ],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!row) throw new SessionError(404, 'VERSION_NOT_FOUND', '暂存版本不存在');
    const config = JSON.parse(JSON.stringify(row.configSnapshot ?? {}));
    const retention = (config.retention ?? {}) as Record<string, unknown>;
    const lifetime = versionRetention(row);
    const invalid =
      ['VERSION_EXPIRED', 'VERSION_DELETED'].includes(String(row.error?.reason)) ||
      (!lifetime.permanent &&
        (!Number.isFinite(lifetime.expiresAt) || lifetime.expiresAt! <= Date.now()));
    const key = partitionObjects(
      [object],
      Array.isArray(retention.retainedImageObjects) ? retention.retainedImageObjects : [],
    ).retained.some((value) => objectKey(value) === objectKey(object))
      ? 'retainedImageObjects'
      : invalid
        ? 'pendingObjects'
        : 'ownedObjects';
    const needsCleanup = key === 'pendingObjects';
    const previous = Array.isArray(retention[key]) ? (retention[key] as unknown[]) : [];
    const values = uniqueObjects([...previous, object]);
    if (
      JSON.stringify(previous) === JSON.stringify(values) &&
      (!needsCleanup || retention.cleanupPending === true)
    )
      return;
    await row.update(
      {
        configSnapshot: {
          ...config,
          retention: {
            ...retention,
            [key]: values,
            ...(needsCleanup ? { cleanupPending: true } : {}),
          },
        },
      },
      { transaction },
    );
  });
}

/** 清理过期版本及可证明独占的文件；图片定位保留供共享引用审计。 */
export function createVersionRetentionService(
  mysql: Sequelize,
  options: {
    now?: () => number;
    batchSize?: number;
    onBackgroundError?: () => void;
    onAudit?: (event: VersionRetentionAuditEvent) => void | Promise<void>;
    deleteObject?: (locator: StorageFileObject) => Promise<void>;
  } = {},
) {
  const versions = mysql.models.D2cVersion as typeof D2cVersion;
  const files = mysql.models.D2cVersionFile as typeof D2cVersionFile;
  const previews = mysql.models.D2cPreview as typeof D2cPreview;
  const now = options.now ?? Date.now;
  const batchSize = Number.isSafeInteger(options.batchSize)
    ? Math.max(1, Math.min(50, options.batchSize!))
    : 20;
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<{ expired: number; pruned: number }> | undefined;
  let closed = false;

  /** 日志失败不影响删除结果；对象使用稳定摘要及有界安全 basename 关联。 */
  function audit(
    event: VersionRetentionAuditEvent['event'],
    row: Pick<D2cVersion, 'versionId' | 'sessionId' | 'workspaceId' | 'error'>,
    locator?: StorageFileObject,
    details: Partial<
      Pick<
        VersionRetentionAuditEvent,
        | 'attemptId'
        | 'durationMs'
        | 'statusCode'
        | 'failureCode'
        | 'outcome'
        | 'pendingObjectCount'
        | 'retainedObjectCount'
        | 'prunedFileCount'
      >
    > = {},
  ) {
    if (!options.onAudit) return;
    try {
      const name = locator?.fileName.split('/').at(-1);
      void Promise.resolve(
        options.onAudit({
          event,
          versionId: row.versionId!,
          ...(row.sessionId ? { sessionId: row.sessionId } : {}),
          ...(row.workspaceId ? { workspaceId: row.workspaceId } : {}),
          reason: row.error?.reason === 'VERSION_DELETED' ? 'VERSION_DELETED' : 'VERSION_EXPIRED',
          observedAt: new Date(now()).toISOString(),
          ...(locator
            ? {
                objectId: createHash('sha256').update(objectKey(locator)).digest('hex'),
                ...(name && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/.test(name)
                  ? { objectName: name }
                  : {}),
                provider: locator.provider,
                contentSha256: locator.sha256,
                bytes: locator.size,
              }
            : {}),
          ...details,
        }),
      ).catch(() => {});
    } catch {
      /* 审计日志不参与业务成功或失败判定。 */
    }
  }

  function pendingObjects(row: D2cVersion) {
    const values = (row.configSnapshot?.retention as Record<string, unknown> | undefined)
      ?.pendingObjects;
    return uniqueObjects(Array.isArray(values) ? values : []);
  }
  function uniqueBodies(values: unknown[]) {
    return [...new Map(values.map((value) => [JSON.stringify(value), value])).values()];
  }

  /** 先锁定有界待办；网络在事务外。成功后重锁根版本按对象身份移除，失败保留定位。 */
  async function drainObjects(versionId: string) {
    const deleteObject = options.deleteObject;
    const attempt = randomUUID();
    const claimed = await mysql.transaction(async (transaction) => {
      const row = await versions.findOne({
        where: { versionId },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!row || !['VERSION_EXPIRED', 'VERSION_DELETED'].includes(String(row.error?.reason)))
        return;
      const retention = row.configSnapshot?.retention as Record<string, unknown>;
      if (Number(retention.deleteLeaseUntil) > now()) return;
      const pending = Array.isArray(retention.pendingObjects) ? retention.pendingObjects : [];
      const { retained: images, reclaimable } = partitionObjects(
        pending,
        Array.isArray(retention.retainedImageObjects) ? retention.retainedImageObjects : [],
      );
      const moved = pending.length !== reclaimable.length;
      const values = deleteObject ? reclaimable.slice(0, 2) : [];
      if (!values.length && !moved) return;
      const remaining = moved ? await files.count({ where: { versionId }, transaction }) : 0;
      await row.update(
        {
          configSnapshot: {
            retention: {
              ...retention,
              ...(moved
                ? {
                    pendingObjects: reclaimable,
                    retainedImageObjects: uniqueObjects([
                      ...(Array.isArray(retention.retainedImageObjects)
                        ? retention.retainedImageObjects
                        : []),
                      ...images,
                    ]),
                    cleanupPending: remaining > 0 || reclaimable.length > 0,
                    ...(!reclaimable.length ? { deleteReason: null } : {}),
                  }
                : {}),
              ...(values.length
                ? { deleteAttemptId: attempt, deleteLeaseUntil: now() + 30_000 }
                : {}),
            },
          },
        },
        { transaction },
      );
      const protectedKeys = new Set(images.map(objectKey));
      return {
        row,
        values,
        retained: uniqueObjects(pending).filter((object) => protectedKeys.has(objectKey(object))),
      };
    });
    if (!claimed) return;
    for (const locator of claimed.retained)
      audit('object_retained', claimed.row, locator, { attemptId: attempt });
    const batch = claimed.values;
    if (!batch.length || !deleteObject) return;
    const deleted = new Set<string>();
    for (const locator of batch) {
      if (closed) break;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const started = performance.now();
      let deleting = false;
      try {
        // 领取后仍可能收到迟到图片回执；每个网络删除前重新核对物理对象身份。
        const ownership = await mysql.transaction(async (transaction) => {
          const row = await versions.findOne({
            where: { versionId },
            transaction,
            lock: transaction.LOCK.UPDATE,
          });
          const retention = row?.configSnapshot?.retention as Record<string, unknown> | undefined;
          if (
            !row ||
            retention?.deleteAttemptId !== attempt ||
            !['VERSION_EXPIRED', 'VERSION_DELETED'].includes(String(row.error?.reason))
          )
            return 'unavailable';
          return partitionObjects(
            [locator],
            Array.isArray(retention.retainedImageObjects) ? retention.retainedImageObjects : [],
          ).reclaimable.length
            ? 'owned'
            : 'shared';
        });
        if (ownership === 'unavailable') break;
        if (ownership === 'shared') {
          audit('object_retained', claimed.row, locator, { attemptId: attempt });
          deleted.add(objectKey(locator));
          continue;
        }
        deleting = true;
        audit('delete_started', claimed.row, locator, { attemptId: attempt });
        await Promise.race([
          deleteObject(locator),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('VERSION_OBJECT_DELETE_TIMEOUT')), 10_000);
          }),
        ]);
        deleted.add(objectKey(locator));
        audit('delete_succeeded', claimed.row, locator, {
          attemptId: attempt,
          durationMs: Math.max(0, Math.round(performance.now() - started)),
        });
      } catch (error) {
        if (deleting) {
          const status = (error as { statusCode?: unknown } | null)?.statusCode;
          audit('delete_failed', claimed.row, locator, {
            attemptId: attempt,
            durationMs: Math.max(0, Math.round(performance.now() - started)),
            failureCode:
              error instanceof Error && error.message === 'VERSION_OBJECT_DELETE_TIMEOUT'
                ? 'VERSION_OBJECT_DELETE_TIMEOUT'
                : 'VERSION_OBJECT_DELETE_FAILED',
            ...(typeof status === 'number' &&
            Number.isInteger(status) &&
            status >= 100 &&
            status <= 599
              ? { statusCode: status }
              : {}),
            outcome: 'unknown',
          });
        }
        /* 定位持久保留，只写固定失败原因。 */
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    await mysql.transaction(async (transaction) => {
      const row = await versions.findOne({
        where: { versionId },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      const retention = row?.configSnapshot?.retention as Record<string, unknown> | undefined;
      if (
        !row ||
        retention?.deleteAttemptId !== attempt ||
        !['VERSION_EXPIRED', 'VERSION_DELETED'].includes(String(row.error?.reason))
      )
        return;
      const pending = pendingObjects(row).filter((value) => !deleted.has(objectKey(value)));
      const remaining = await files.count({ where: { versionId }, transaction });
      const next: Record<string, unknown> = {
        ...retention,
        pendingObjects: pending,
        cleanupPending: remaining > 0 || pending.length > 0,
        deleteReason: pending.length ? 'VERSION_OBJECT_DELETE_FAILED' : null,
      };
      delete next.deleteAttemptId;
      delete next.deleteLeaseUntil;
      await row.update({ configSnapshot: { retention: next } }, { transaction });
    });
  }

  /** 旧记录在失效前补记当时已落盘的版本引用。 */
  async function hasRecordedReference(row: D2cVersion, transaction: Transaction) {
    if (!row.sessionId || !row.versionId || !row.manifestHash) return false;
    const timeline = mysql.models.D2cTimeline as typeof D2cTimeline;
    const baseline = await timeline.findOne({
      where: {
        sessionId: row.sessionId,
        kind: { [Op.in]: ['message', 'stage'] },
        'sdkItem.branchBaseline.versionId': row.versionId,
      },
      attributes: ['entryId'],
      transaction,
    });
    if (baseline) return true;
    const fork = await timeline.findOne({
      where: {
        runId: null,
        seq: 1,
        kind: 'message',
        'sdkItem.forkSource.sessionId': row.sessionId,
        'sdkItem.forkSource.versionId': row.versionId,
      },
      attributes: ['entryId'],
      transaction,
    });
    if (fork) return true;
    return Boolean(
      await versions.findOne({
        where: {
          sessionId: row.sessionId,
          target: row.target,
          [Op.and]: [
            sqlWhere(
              fn(
                'JSON_CONTAINS',
                fn('JSON_EXTRACT', col('configSnapshot'), literal("'$.fileReferences.*'")),
                fn('JSON_QUOTE', row.versionId),
              ),
              1,
            ),
          ],
        },
        attributes: ['versionId'],
        transaction,
      }),
    );
  }

  /** 只保留有效版本直接引用的 canonical 行，供用户主动删除后的快照继续读取。 */
  async function prune(versionId: string, transaction: Transaction, at: number) {
    requireIdentifier(versionId);
    // versionId 经标识符校验后才进入 SQL，JSON 路径中的 pathHash 来自被删行而不是客户端。
    const retained = `EXISTS (SELECT 1 FROM d2c_version dependent
      WHERE dependent.status IN ('ready', 'saving', 'failed') AND ${availableSql('dependent', at)}
      AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(dependent.error, '$.reason')), '') NOT IN ('VERSION_EXPIRED', 'VERSION_DELETED')
      AND JSON_UNQUOTE(JSON_EXTRACT(dependent.configSnapshot,
        CONCAT('$.fileReferences."', d2c_version_file.pathHash, '"'))) = '${versionId}')`;
    const references = await contentModel(mysql, files).findAll({
      where: { versionId },
      attributes: contentAttributes(mysql, ['pathHash']),
      transaction,
    });
    const removed = await files.destroy({
      where: { versionId, [Op.and]: [literal(`NOT ${retained}`)] },
      transaction,
    });
    const remaining = await files.findAll({
      where: { versionId },
      attributes: ['pathHash'],
      transaction,
    });
    const kept = new Set(remaining.map((file) => file.pathHash));
    return {
      removed,
      pending: remaining.length > 0,
      bodies: references
        .filter((file) => !kept.has(file.pathHash) && file.contentRef)
        .map((file) => parseTextContentReference(file.contentRef)),
    };
  }

  /** 持有同一根版本锁后失效；已复制会话和当前源文件不在此清理范围内。 */
  async function invalidate(
    row: D2cVersion,
    reason: 'VERSION_EXPIRED' | 'VERSION_DELETED',
    transaction: Transaction,
  ) {
    // 旧快照的引用即将清除，先把这次已发生过的引用记到正文所属版本。
    const references = (row.configSnapshot?.fileReferences ?? {}) as Record<string, unknown>;
    const ownerIds = [...new Set(Object.values(references))].filter(
      (id): id is string => typeof id === 'string' && id !== row.versionId,
    );
    if (ownerIds.length && row.sessionId) {
      const owners = await versions.findAll({
        where: {
          versionId: { [Op.in]: ownerIds },
          sessionId: row.sessionId,
          target: row.target,
        },
        order: [['versionId', 'ASC']],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      for (const owner of owners) await retainReferencedVersion(owner, transaction, now());
    }
    const registered = await previews.findAll({
      where: { versionId: row.versionId, sessionId: null },
      attributes: ['previewId', 'buildManifest'],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    const compiled: unknown[] = [];
    const unverified: unknown[] = [];
    for (const preview of registered) {
      const manifest = preview.buildManifest as {
        files?: Array<{ object?: StorageFileObject; size?: number; sha256?: string }>;
      } | null;
      for (const file of manifest?.files ?? []) {
        const object = file.object;
        if (!object) continue;
        if (
          preview.previewId &&
          typeof object.fileName === 'string' &&
          object.fileName.split('/').at(-1)!.startsWith(`preview-${preview.previewId}-`) &&
          object.size === file.size &&
          object.sha256 === file.sha256
        )
          compiled.push(object);
        else unverified.push({ previewId: preview.previewId, objectLocator: object });
      }
    }
    const stored = row.configSnapshot?.retention as Record<string, unknown> | undefined;
    const candidates = [
      ...(Array.isArray(stored?.pendingObjects) ? stored.pendingObjects : []),
      ...(Array.isArray(
        (row.configSnapshot?.retention as Record<string, unknown> | undefined)?.ownedObjects,
      )
        ? ((row.configSnapshot!.retention as Record<string, unknown>).ownedObjects as unknown[])
        : []),
      ...compiled,
      row.archiveObject,
      (row.configSnapshot?.runtimeCapture as Record<string, unknown> | undefined)?.objectLocator,
    ];
    const partitioned = partitionObjects(
      candidates,
      Array.isArray(stored?.retainedImageObjects) ? stored.retainedImageObjects : [],
    );
    const retention: Record<string, unknown> &
      ReturnType<typeof versionRetention> & { pendingObjects: StorageFileObject[] } = {
      ...stored,
      ...versionRetention(row),
      pendingObjects: partitioned.reclaimable,
      retainedImageObjects: partitioned.retained,
      retainedPreviewObjects: uniqueBodies([
        ...(Array.isArray(
          (row.configSnapshot?.retention as Record<string, unknown> | undefined)
            ?.retainedPreviewObjects,
        )
          ? ((row.configSnapshot!.retention as Record<string, unknown>)
              .retainedPreviewObjects as unknown[])
          : []),
        ...unverified,
      ]),
    };
    delete retention.ownedObjects;
    await previews.destroy({ where: { versionId: row.versionId }, transaction });
    await row.update(
      {
        status: 'failed',
        archiveObject: null,
        validationSummary: null,
        configSnapshot: { retention: { ...retention, invalidatedAt: now(), cleanupPending: true } },
        error: { reason, message: reason === 'VERSION_EXPIRED' ? '该版本已过期' : '该版本已删除' },
      },
      { transaction },
    );
    // 冻结引用的创建者必须持有 canonical 版本锁。锁释放前不得新增引用。
    const result = await prune(row.versionId!, transaction, now());
    await row.update(
      {
        configSnapshot: {
          retention: {
            ...retention,
            invalidatedAt: now(),
            cleanupPending: result.pending || retention.pendingObjects.length > 0,
            retainedSharedBodies: uniqueBodies([
              ...(Array.isArray(retention.retainedSharedBodies)
                ? retention.retainedSharedBodies
                : []),
              ...result.bodies,
            ]),
          },
        },
      },
      { transaction },
    );
    if (options.onAudit)
      transaction.afterCommit(() => {
        audit('version_invalidated', row, undefined, {
          pendingObjectCount: retention.pendingObjects.length,
          retainedObjectCount: partitioned.retained.length,
          prunedFileCount: result.removed,
        });
        const prior = new Set(
          uniqueObjects(
            Array.isArray(stored?.retainedImageObjects) ? stored.retainedImageObjects : [],
          ).map(objectKey),
        );
        for (const object of partitioned.retained)
          if (!prior.has(objectKey(object))) audit('object_retained', row, object);
      });
    return result.removed;
  }

  /** 单次最多处理 batchSize 个根版本；失败根再扫时仍按当前有效依赖逐行保留正文。 */
  async function cleanup() {
    if (closed) return { expired: 0, pruned: 0 };
    if (running) return running;
    running = (async () => {
      const at = now();
      const rows = await findOrderedRows(versions, 'versionId', {
        where: {
          [Op.or]: [
            {
              status: { [Op.in]: ['ready', 'saving', 'failed'] },
              [Op.and]: [
                literal(`NOT ${availableSql('D2cVersion', at)}`),
                literal(
                  "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(`D2cVersion`.`error`, '$.reason')), '') NOT IN ('VERSION_EXPIRED', 'VERSION_DELETED')",
                ),
              ],
            },
            {
              status: 'failed',
              'error.reason': { [Op.in]: ['VERSION_EXPIRED', 'VERSION_DELETED'] },
              'configSnapshot.retention.cleanupPending': true,
            },
          ],
        },
        attributes: ['versionId'],
        order: [
          ['updatedAt', 'ASC'],
          ['versionId', 'ASC'],
        ],
        limit: batchSize,
      });
      let expired = 0,
        pruned = 0;
      for (const candidate of rows) {
        if (closed) break;
        const outcome = await deadlockTransaction(
          mysql,
          async (transaction) => {
            const row = await versions.findOne({
              where: { versionId: candidate.versionId },
              transaction,
              lock: transaction.LOCK.UPDATE,
            });
            if (!row) return;
            const time = now();
            const invalid = ['VERSION_EXPIRED', 'VERSION_DELETED'].includes(
              String(row.error?.reason),
            );
            if (invalid) {
              if (
                (row.configSnapshot?.retention as Record<string, unknown> | undefined)
                  ?.cleanupPending !== true
              )
                return;
              const result = await prune(row.versionId!, transaction, time);
              // 仅移动清理游标，不能改 lastUsedAt 或 expiresAt。
              await row.update(
                {
                  configSnapshot: {
                    ...JSON.parse(JSON.stringify(row.configSnapshot ?? {})),
                    retention: {
                      ...(row.configSnapshot?.retention as object),
                      checkedAt: time,
                      cleanupPending: result.pending || pendingObjects(row).length > 0,
                      retainedSharedBodies: uniqueBodies([
                        ...(Array.isArray(
                          (row.configSnapshot?.retention as Record<string, unknown>)
                            ?.retainedSharedBodies,
                        )
                          ? ((row.configSnapshot!.retention as Record<string, unknown>)
                              .retainedSharedBodies as unknown[])
                          : []),
                        ...result.bodies,
                      ]),
                    },
                  },
                },
                { transaction },
              );
              return { expired: 0, pruned: result.removed };
            } else if (['ready', 'saving', 'failed'].includes(row.status)) {
              const retention = versionRetention(row);
              if (
                !retention.permanent &&
                (!Number.isFinite(retention.expiresAt) || retention.expiresAt! <= time)
              ) {
                if (await hasRecordedReference(row, transaction)) {
                  await retainReferencedVersion(row, transaction, time);
                  return;
                }
                return {
                  expired: 1,
                  pruned: await invalidate(row, 'VERSION_EXPIRED', transaction),
                };
              }
            }
          },
          { retryDeadlocks: true },
        );
        expired += outcome?.expired ?? 0;
        pruned += outcome?.pruned ?? 0;
        if (!closed) await drainObjects(candidate.versionId!);
      }
      return { expired, pruned };
    })();
    try {
      return await running;
    } finally {
      running = undefined;
    }
  }

  return {
    cleanup,
    /** 启动立即扫一次，之后固定每分钟；关闭等待本轮事务完成。 */
    start() {
      if (timer || closed) return;
      const tick = () => {
        void cleanup().catch(() => {
          try {
            options.onBackgroundError?.();
          } catch {
            /* 固定通知，不透出异常。 */
          }
        });
      };
      timer = setInterval(tick, 60_000);
      timer.unref();
      tick();
    },
    async close() {
      closed = true;
      if (timer) clearInterval(timer);
      await running;
    },
    /** 创建者主动删除不被聊天引用阻止；保留轻量墓碑和仍被有效版本复用的文件。 */
    async remove(userId: string, versionId: string) {
      requireIdentifier(userId);
      requireIdentifier(versionId);
      return deadlockTransaction(
        mysql,
        async (transaction) => {
          const row = await versions.findOne({
            where: { versionId },
            transaction,
            lock: transaction.LOCK.UPDATE,
          });
          if (!row || !sameUser(row.createdUserId, userId))
            throw new SessionError(404, 'VERSION_NOT_FOUND', '暂存版本不存在');
          if (row.status === 'saving')
            throw new SessionError(409, 'VERSION_NOT_READY', '暂存版本尚未就绪');
          await invalidate(row, 'VERSION_DELETED', transaction);
          return { versionId, deleted: true as const };
        },
        { retryDeadlocks: true },
      );
    },
  };
}
