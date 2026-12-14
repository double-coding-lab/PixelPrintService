import {
  assertVersionAvailable,
  versionAvailableWhere,
  versionRetention,
  registerVersionObject,
  retainReferencedVersion,
} from './retention';
import { hydrateVersionFiles } from './fileSnapshots';
import {
  automaticVersionRequest,
  beforeMessageVersion,
  FIRST_GENERATION_REQUEST_ID,
  isPageSource,
  versionChatContext,
  type VersionChatContext,
} from './firstGeneration';
import { visibleVersion } from './galleryAccess';
import type { D2cTimeline } from '@/models/D2cTimeline';
import type { D2cWorkspace } from '@/models/D2cWorkspace';
import type { D2cRun } from '@/models/D2cRun';
import { findOrderedRows } from '../utils/orderedRead';
import { appendSessionEvent } from '../session/service';
import { createGalleryService } from './gallery';
import { createHash, randomUUID } from 'node:crypto';
import { Op, fn, col, where as sqlWhere, type Sequelize, type Transaction } from 'sequelize';
import type { D2cSession } from '@/models/D2cSession';
import type { D2cVersion } from '@/models/D2cVersion';
import type { D2cVersionFile } from '@/models/D2cVersionFile';
import type { D2cFile } from '@/models/D2cFile';
import type { StorageFileClient } from '@/hooks/tools/storage';
import { ownedSession, requireIdentifier, requireRevision, SessionError } from '../session/access';
import { assertArtifactPath } from '../utils/paths';
import { createConfigSnapshot, parseWorkspaceConfigs } from '../utils/config';
import { archiveMissingImageCount, buildVersionArchive, type ArchiveFile } from './archive';
import { isMissingImageAsset } from '../utils/missingImageAsset';
import { contentModel, copyTextStorage, resolveTextContent } from '../content/runtime';

export type VersionInput = { clientRequestId: string; name?: string; baseFileRevision?: number };
type Limits = { textFileBytes: number; filesPerSession: number; uploadBytes: number };
type ArchiveStage = 'snapshot' | 'package' | 'upload' | 'commit';

function archiveFailure(stage: ArchiveStage, error: unknown) {
  const code = error instanceof Error ? error.message : '';
  if (
    ['ARCHIVE_RAW_LIMIT', 'ARCHIVE_ZIP_LIMIT', 'ARCHIVE_FILE_LIMIT', 'ARCHIVE_TEXT_LIMIT'].includes(
      code,
    )
  )
    return { reason: 'VERSION_ARCHIVE_LIMIT', message: '产物超出打包限制，请精简文件后重新暂存' };
  if (['ARCHIVE_CONTENT_FAILED', 'ARCHIVE_DOWNLOAD_FAILED'].includes(code))
    return { reason: 'VERSION_ARCHIVE_READ_FAILED', message: '冻结资源读取失败，请重试' };
  if (
    [
      'VERSION_MANIFEST_CHANGED',
      'VERSION_MANIFEST_INVALID',
      'VERSION_PATH_INVALID',
      'ARCHIVE_INVALID_PATH',
      'ARCHIVE_PATH_CONFLICT',
      'ARCHIVE_INVALID_FILE',
      'ARCHIVE_INTEGRITY_FAILED',
      'VERSION_ARCHIVE_MISMATCH',
    ].includes(code)
  )
    return { reason: 'VERSION_ARCHIVE_INTEGRITY', message: '版本包或冻结文件校验失败，请重试' };
  if (stage === 'upload')
    return { reason: 'VERSION_ARCHIVE_UPLOAD_FAILED', message: '版本包上传失败，请重试' };
  return { reason: 'VERSION_SAVE_FAILED', message: '版本打包未完成，请重试' };
}

type ArchiveFailure = ReturnType<typeof archiveFailure> & {
  errorId: string;
  sessionId: string;
  versionId: string;
  stage: ArchiveStage;
};

/** 冻结和打包重试保留原状态机，仅检查删除/到期，不把 saving 误当无效快照。 */
function assertSnapshotAvailable(row: D2cVersion) {
  assertVersionAvailable({
    status: 'ready',
    clientRequestId: row.clientRequestId,
    createdAt: row.createdAt,
    configSnapshot: row.configSnapshot,
    error: row.error,
  });
}

/** 输出已授权会话的重试信息和公开摘要，存储定位、配置与源码保持私有。 */
function summary(row: D2cVersion, privateView = true) {
  const retention = versionRetention(row);
  const capture =
    row.status === 'ready'
      ? (row.configSnapshot?.runtimeCapture as Record<string, unknown> | undefined)
      : undefined;
  const missingImages =
    row.status === 'ready' ? archiveMissingImageCount(row.configSnapshot) : undefined;
  const validCapture =
    capture?.status === 'ready' &&
    capture.objectLocator &&
    typeof capture.objectLocator === 'object' &&
    !Array.isArray(capture.objectLocator) &&
    Object.keys(capture.objectLocator).length > 0 &&
    typeof capture.sha256 === 'string' &&
    /^[a-f0-9]{64}$/i.test(capture.sha256) &&
    Number.isSafeInteger(capture.size) &&
    Number(capture.size) > 0 &&
    Number.isSafeInteger(capture.width) &&
    Number(capture.width) > 0 &&
    Number.isSafeInteger(capture.height) &&
    Number(capture.height) > 0;
  return {
    versionId: row.versionId!,
    ...(privateView ? { chatContext: versionChatContext(row.configSnapshot) } : {}),
    captureStatus:
      capture?.status === 'ready'
        ? validCapture
          ? ('ready' as const)
          : ('failed' as const)
        : capture?.status === 'pending' || capture?.status === 'failed'
          ? capture.status
          : undefined,
    coverUrl: validCapture
      ? `/api/d2c/versions/${encodeURIComponent(row.versionId!)}/capture`
      : undefined,
    retention,
    ...(missingImages ? { archiveMissingImages: missingImages } : {}),
    name: row.name!,
    status: row.status,
    target: row.target,
    sourceFileRevision: row.sourceFileRevision,
    validationSummary: row.validationSummary,
    createdUserId: row.createdUserId,
    creatorName: row.creatorName,
    createdAt: row.createdAt,
    ...(privateView ? { clientRequestId: row.clientRequestId } : {}),
    error:
      row.status === 'failed'
        ? ['VERSION_EXPIRED', 'VERSION_DELETED'].includes(String(row.error?.reason))
          ? {
              reason: row.error!.reason,
              message: row.error!.reason === 'VERSION_DELETED' ? '该版本已删除' : '该版本已过期',
              retryable: false,
            }
          : automaticVersionRequest(row.clientRequestId) && !row.manifestHash
            ? { reason: row.error?.reason, message: row.error?.message, retryable: false }
            : {
                message:
                  typeof row.error?.errorId === 'string' && typeof row.error?.message === 'string'
                    ? row.error.message
                    : '版本打包未完成，请重试',
                ...(typeof row.error?.errorId === 'string'
                  ? { reason: row.error.reason, errorId: row.error.errorId }
                  : {}),
              }
        : null,
  };
}

/** 冻结版本清单的稳定指纹，不使用当前会话内容替换已冻结文件。 */
function manifest(files: readonly Pick<ArchiveFile, 'path' | 'kind' | 'size' | 'sha256'>[]) {
  return createHash('sha256')
    .update(
      JSON.stringify(
        [...files]
          .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
          .map((file) => [file.path, file.kind, file.size, file.sha256]),
      ),
    )
    .digest('hex');
}

/** 复用版本两表与Storage，冻结事务和外部上传分离，失败可按原请求重建。 */
export function createVersionService(
  mysql: Sequelize,
  options: {
    readLimits: () => Limits;
    binary: () => Pick<StorageFileClient, 'uploadFile' | 'downloadFile'>;
    notify?: (sessionId: string, seq: number) => void;
    onBackgroundError?: () => void;
    onArchiveFailure?: (failure: ArchiveFailure) => void;
    captureVersion?: (userId: string, sessionId: string, versionId: string) => Promise<void>;
  },
) {
  const versions = mysql.models.D2cVersion as typeof D2cVersion;
  const versionFiles = mysql.models.D2cVersionFile as typeof D2cVersionFile;
  const files = mysql.models.D2cFile as typeof D2cFile;
  if (!versions || !versionFiles || !files)
    throw new SessionError(503, 'MODELS_UNAVAILABLE', '版本模型尚未注册');

  /** 所有版本更新沿用工作区→会话→版本锁序，并核对来源会话。 */
  async function ownedVersion(
    userId: string,
    sessionId: string,
    versionId: string,
    transaction?: Transaction,
  ) {
    requireIdentifier(versionId);
    const { workspace } = await ownedSession(mysql, userId, sessionId, transaction);
    const row = await versions.findOne({
      where: { versionId, sessionId, workspaceId: workspace.workspaceId },
      transaction,
      ...(transaction ? { lock: transaction.LOCK.UPDATE } : {}),
    });
    if (!row) throw new SessionError(404, 'VERSION_NOT_FOUND', '暂存版本不存在');
    return row;
  }

  /** 读取冻结文件，并校验文件元数据；完整字节由打包器和存储客户端核对。 */
  async function frozen(versionId: string): Promise<ArchiveFile[]> {
    const rows = await findOrderedRows(contentModel(mysql, versionFiles), 'pathHash', {
      where: { versionId },
      order: [['pathHash', 'ASC']],
    });
    const version = await versions.findOne({ where: { versionId } });
    if (!version) throw new SessionError(404, 'VERSION_NOT_FOUND', '暂存版本不存在');
    const hydrated = await hydrateVersionFiles(mysql, version, rows);
    return hydrated.map((row) => {
      if (
        !row.path ||
        row.size === null ||
        !row.sha256 ||
        !['source', 'asset', 'attachment'].includes(row.kind ?? '')
      )
        throw new Error('VERSION_MANIFEST_INVALID');
      if (createHash('sha256').update(row.path).digest('hex') !== row.pathHash)
        throw new Error('VERSION_PATH_INVALID');
      return {
        path: row.path,
        kind: row.kind as ArchiveFile['kind'],
        ...copyTextStorage(mysql, row),
        objectLocator: row.objectLocator,
        mimeType: row.mimeType,
        size: row.size,
        sha256: row.sha256,
      };
    });
  }

  const jobs = new Set<Promise<void>>();
  const captures = new Map<string, Promise<void>>();

  /** 截图独立于归档结算；本机去重，跨实例领取由截图服务裁定。 */
  async function captureReady(row: D2cVersion) {
    if (!options.captureVersion || beforeMessageVersion(row.clientRequestId)) return;
    if (captures.has(row.versionId!)) return captures.get(row.versionId!);
    const task = Promise.resolve()
      .then(() => options.captureVersion!(row.createdUserId!, row.sessionId!, row.versionId!))
      .catch(() => {
        try {
          options.onBackgroundError?.();
        } catch {
          /* 截图异常不改变 ready。 */
        }
      })
      .finally(() => captures.delete(row.versionId!));
    captures.set(row.versionId!, task);
    return task;
  }

  let timer: ReturnType<typeof setInterval> | undefined;
  let recovering: Promise<void> | undefined;
  let savingCursor: string | undefined;
  let closed = false;

  /** 完成状态与时间线同事务保存，通知仅在提交后发布。 */
  async function changed(sessionId: string, row: D2cVersion, transaction: Transaction) {
    /** 调用方已通过ownedVersion持有工作区和会话锁，此处直接读取同事务实例。 */
    const session = await (mysql.models.D2cSession as typeof D2cSession).findOne({
      where: { sessionId },
      transaction,
    });
    if (!session) throw new SessionError(404, 'SESSION_NOT_FOUND', '会话不存在');
    const seq = await appendSessionEvent(mysql, session, transaction, {
      kind: 'version_changed',
      displayPayload: { versionId: row.versionId, name: row.name, status: row.status },
    });
    transaction.afterCommit(() => {
      try {
        options.notify?.(sessionId, seq);
      } catch {
        /** 通知异常不改变已提交版本。 */
      }
    });
  }

  /** 进程重启或旧持有者失效后，以原请求及冻结快照接回未完成打包。 */
  async function recover() {
    if (closed || recovering) return recovering;
    recovering = (async () => {
      const rows = await findOrderedRows(versions, 'versionId', {
        where: {
          status: 'saving',
          ...(savingCursor ? { versionId: { [Op.gt]: savingCursor } } : {}),
        },
        order: [['versionId', 'ASC']],
        limit: 100,
      });
      // 每次有界扫描继续前进；有效租约或失权记录不能永久挡住后续任务，扫完再从头重查。
      if (!rows.length) savingCursor = undefined;
      for (const row of rows) {
        if (closed || jobs.size >= 2) break;
        savingCursor = row.versionId!;
        if (Number(row.error?.leaseUntil ?? 0) > Date.now()) continue;
        try {
          await service.enqueue(row.createdUserId!, row.sessionId!, {
            clientRequestId: row.clientRequestId!,
            name: row.name!,
            baseFileRevision: row.sourceFileRevision!,
          });
        } catch {
          try {
            options.onBackgroundError?.();
          } catch {
            /** 日志失败不阻止后续扫描。 */
          }
        }
      }
      if (!closed && options.captureVersion && jobs.size < 2) {
        const pending = await findOrderedRows(versions, 'versionId', {
          where: {
            status: 'ready',
            'configSnapshot.runtimeCapture.status': 'pending',
            [Op.and]: [visibleVersion(), versionAvailableWhere()],
          },
          order: [['createdAt', 'ASC']],
          limit: 20,
        });
        for (const row of pending) {
          if (closed || jobs.size >= 2) break;
          const capture = row.configSnapshot?.runtimeCapture as Record<string, unknown> | undefined;
          if (captures.has(row.versionId!) || Number(capture?.leaseUntil ?? 0) > Date.now())
            continue;
          const job = captureReady(row);
          jobs.add(job);
          void job.finally(() => jobs.delete(job));
        }
      }
    })().finally(() => {
      recovering = undefined;
    });
    return recovering;
  }

  /** 调用方已锁定工作区和会话；只冻结文件，上传在事务提交后进行。 */
  async function freeze(
    userId: string,
    workspace: D2cWorkspace,
    session: D2cSession,
    transaction: Transaction,
    input: VersionInput,
    packingLease: Record<string, unknown> | null,
    context: VersionChatContext = {
      throughSeq: session.timelineSeq,
      boundary: 'after',
      figmaUrl: session.figmaUrl ?? null,
    },
  ) {
    const sessionId = session.sessionId!;
    const requestedName = input.name?.trim();
    /** 与Agent文件写入共用会话锁；仅冻结已提交文件，不修改执行状态或租约。 */
    if (input.baseFileRevision !== undefined && session.fileRevision !== input.baseFileRevision)
      throw new SessionError(409, 'FILE_REVISION_CONFLICT', '文件已更新，请刷新后再暂存');
    const rows = await findOrderedRows(contentModel(mysql, files), 'pathHash', {
      where: { sessionId },
      transaction,
      lock: transaction.LOCK.UPDATE,
      order: [['pathHash', 'ASC']],
    });
    function prepareSnapshot() {
      if (!workspace.activeResourceRevisionId || !session.target)
        throw new SessionError(503, 'RESOURCE_UNAVAILABLE', '工作区固定资源尚未就绪');
      const snapshot: ArchiveFile[] = rows
        .filter((row) => row.kind !== 'internal')
        .map((row) => {
          if (
            !row.path ||
            row.size === null ||
            !row.sha256 ||
            !['source', 'asset', 'attachment'].includes(row.kind ?? '')
          )
            throw new SessionError(503, 'FILE_CORRUPT', '产物文件元数据无效');
          try {
            assertArtifactPath(row.path);
          } catch {
            throw new SessionError(503, 'FILE_CORRUPT', '产物文件路径无效');
          }
          if (createHash('sha256').update(row.path).digest('hex') !== row.pathHash)
            throw new SessionError(503, 'FILE_CORRUPT', '产物文件路径摘要无效');
          return {
            path: row.path,
            kind: row.kind as ArchiveFile['kind'],
            ...copyTextStorage(mysql, row),
            objectLocator: row.objectLocator,
            mimeType: row.mimeType,
            size: row.size,
            sha256: row.sha256,
          };
        });
      if (
        context.boundary !== 'before' &&
        !snapshot.some((file) => file.kind === 'source' && isPageSource(file.path))
      )
        throw new SessionError(422, 'NO_SOURCE_FILES', '当前没有可暂存的源码文件');
      const limits = options.readLimits();
      if (
        snapshot.length > limits.filesPerSession ||
        snapshot.reduce((total, file) => total + file.size, 0) > 64 * 1024 * 1024
      )
        throw new SessionError(422, 'VERSION_TOO_LARGE', '产物超出版本包限额');
      const config = createConfigSnapshot(
        parseWorkspaceConfigs(workspace.configJson),
        session.target,
        workspace.configRevision,
        workspace.activeResourceRevisionId,
      );
      return {
        snapshot,
        config: {
          ...config,
          chatContext: context,
          ...(context.boundary === 'after' ? { runtimeCapture: { status: 'pending' } } : {}),
        },
        failure: null,
      };
    }
    // Only convert local snapshot/limit errors. Database errors must still roll back the transaction.
    let prepared:
      | ReturnType<typeof prepareSnapshot>
      | {
          snapshot: ArchiveFile[];
          config: Record<string, unknown>;
          failure: { reason: string; message: string };
        };
    try {
      prepared = prepareSnapshot();
    } catch (error) {
      if (
        !automaticVersionRequest(input.clientRequestId) ||
        context.boundary === 'before' ||
        !(error instanceof SessionError)
      )
        throw error;
      prepared = {
        snapshot: [],
        config: { chatContext: context, runtimeCapture: { status: 'pending' } },
        failure:
          error instanceof SessionError
            ? { reason: error.reason, message: error.message }
            : { reason: 'VERSION_NOT_ARCHIVABLE', message: '生成已完成，此修订无法归档' },
      };
    }
    const { snapshot, config, failure } = prepared;
    let permanent =
      !automaticVersionRequest(input.clientRequestId) ||
      input.clientRequestId === FIRST_GENERATION_REQUEST_ID ||
      context.boundary === 'before';
    if (!permanent && context.boundary === 'after') {
      const first = await (mysql.models.D2cTimeline as typeof D2cTimeline).findOne({
        where: {
          sessionId,
          kind: 'version_changed',
          [Op.or]: [
            { messageId: FIRST_GENERATION_REQUEST_ID },
            sqlWhere(fn('LOCATE', 'auto:run:', col('messageId')), 1),
          ],
        },
        attributes: ['entryId'],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      permanent = !first;
    }
    const usedAt = Date.now();
    const retention = {
      permanent,
      lastUsedAt: usedAt,
      expiresAt: permanent ? null : usedAt + 24 * 60 * 60 * 1000,
    };

    /** 会话锁内分配名称，版本序号区分同一文件修订的多次暂存；重试沿用原记录。 */
    const existing = await versions.findAll({
      where: { sessionId },
      attributes: ['name'],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    const names = new Set(existing.map((version) => version.name));
    if (requestedName && names.has(requestedName))
      throw new SessionError(409, 'VERSION_NAME_EXISTS', '当前会话已存在同名版本，请使用其他名称');
    let name = requestedName;
    if (!name) {
      let sequence = existing.length + 1;
      do {
        const suffix = ` · r${session.fileRevision} · v${sequence++}`;
        name = `${(session.name?.trim() || '未命名会话').slice(0, 200 - suffix.length)}${suffix}`;
      } while (names.has(name));
    }
    const versionId = randomUUID();
    const references: Record<string, string> = {};
    if (snapshot.some((file) => file.kind === 'source')) {
      const [previous] = await findOrderedRows(versions, 'versionId', {
        where: { sessionId, target: session.target, manifestHash: { [Op.ne]: null } },
        order: [
          ['createdAt', 'DESC'],
          ['versionId', 'DESC'],
        ],
        limit: 1,
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (previous) {
        const previousFiles = await contentModel(mysql, versionFiles).findAll({
          where: { versionId: previous.versionId },
          transaction,
          lock: transaction.LOCK.UPDATE,
        });
        const indexed = new Map(previousFiles.map((file) => [file.pathHash, file]));
        const inherited = previous.configSnapshot?.fileReferences as
          | Record<string, unknown>
          | undefined;
        const owners = new Map<string, D2cVersion | null>([[previous.versionId!, previous]]);
        for (const file of snapshot) {
          if (file.kind !== 'source') continue;
          const pathHash = createHash('sha256').update(file.path).digest('hex');
          const prior = indexed.get(pathHash);
          if (
            !prior ||
            prior.kind !== file.kind ||
            prior.path !== file.path ||
            prior.size !== file.size ||
            prior.sha256 !== file.sha256
          )
            continue;
          const ownerId = inherited?.[pathHash] ?? previous.versionId;
          if (typeof ownerId !== 'string' || ownerId === versionId) continue;
          if (!owners.has(ownerId))
            owners.set(
              ownerId,
              await versions.findOne({
                where: { versionId: ownerId, sessionId, target: session.target },
                transaction,
                lock: transaction.LOCK.UPDATE,
              }),
            );
          const owner = owners.get(ownerId);
          if (
            !owner ||
            ['VERSION_EXPIRED', 'VERSION_DELETED'].includes(String(owner.error?.reason)) ||
            (owner.configSnapshot?.fileReferences as Record<string, unknown> | undefined)?.[
              pathHash
            ]
          )
            continue;
          const original =
            ownerId === previous.versionId
              ? prior
              : await contentModel(mysql, versionFiles).findOne({
                  where: { versionId: ownerId, pathHash },
                  transaction,
                  lock: transaction.LOCK.UPDATE,
                });
          if (
            !original ||
            original.kind !== 'source' ||
            original.path !== file.path ||
            original.size !== file.size ||
            original.sha256 !== file.sha256 ||
            original.objectLocator ||
            (typeof original.content !== 'string' && original.contentRef == null)
          )
            continue;
          references[pathHash] = ownerId;
        }
        for (const ownerId of new Set(Object.values(references))) {
          const owner = owners.get(ownerId);
          if (owner) await retainReferencedVersion(owner, transaction, usedAt);
        }
      }
    }
    const version = await versions.create(
      {
        versionId,
        sessionId,
        workspaceId: workspace.workspaceId,
        clientRequestId: input.clientRequestId,
        name,
        target: session.target,
        createdUserId: userId,
        creatorName: null,
        sourceFileRevision: session.fileRevision,
        resourceRevisionId: workspace.activeResourceRevisionId,
        configRevision: workspace.configRevision,
        configSnapshot: {
          ...config,
          retention,
          ...(Object.keys(references).length ? { fileReferences: references } : {}),
        } as unknown as Record<string, unknown>,
        validationSummary: session.validationState,
        manifestHash: failure ? null : manifest(snapshot),
        status: failure
          ? 'failed'
          : beforeMessageVersion(input.clientRequestId)
            ? 'ready'
            : 'saving',
        archiveObject: null,
        error: failure ?? packingLease,
      },
      { transaction },
    );
    for (const file of snapshot) {
      const pathHash = createHash('sha256').update(file.path).digest('hex');
      await versionFiles.create(
        {
          ...file,
          ...(references[pathHash] ? { content: null, contentRef: null, objectLocator: null } : {}),
          versionId,
          pathHash,
        },
        { transaction },
      );
    }
    return version;
  }

  const service = {
    /** 入队持锁事务仅记录版本锚点；未变化的修订共用同一不可变文件快照。 */
    async freezeBeforeMessage(
      userId: string,
      messageId: string,
      session: D2cSession,
      workspace: D2cWorkspace,
      transaction: Transaction,
    ): Promise<{ versionId: string; throughSeq: number }> {
      requireIdentifier(userId);
      requireIdentifier(messageId);
      if (
        session.workspaceId !== workspace.workspaceId ||
        !session.target ||
        !workspace.activeResourceRevisionId
      )
        throw new SessionError(503, 'RESOURCE_UNAVAILABLE', '工作区固定资源尚未就绪');
      const throughSeq = session.timelineSeq;
      const current = createConfigSnapshot(
        parseWorkspaceConfigs(workspace.configJson),
        session.target,
        workspace.configRevision,
        workspace.activeResourceRevisionId,
      );
      const candidates = await findOrderedRows(versions, 'versionId', {
        where: {
          sessionId: session.sessionId,
          workspaceId: workspace.workspaceId,
          sourceFileRevision: session.fileRevision,
          configRevision: workspace.configRevision,
          resourceRevisionId: workspace.activeResourceRevisionId,
          target: session.target,
          status: 'ready',
        },
        order: [
          ['createdAt', 'DESC'],
          ['versionId', 'DESC'],
        ],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      const available = (row: D2cVersion) => {
        try {
          assertSnapshotAvailable(row);
          return true;
        } catch (error) {
          if (
            error instanceof SessionError &&
            ['VERSION_EXPIRED', 'VERSION_DELETED'].includes(error.reason)
          )
            return false;
          throw error;
        }
      };
      const usable = (row: D2cVersion) => {
        if (!available(row)) return false;
        const config = row.configSnapshot;
        const context = config?.chatContext as VersionChatContext | undefined;
        return Boolean(
          row.manifestHash &&
            /^[a-f0-9]{64}$/i.test(row.manifestHash) &&
            versionChatContext(config) &&
            context?.figmaUrl === (session.figmaUrl ?? null) &&
            config?.hash === current.hash &&
            config?.target === current.target &&
            config?.configRevision === current.configRevision &&
            config?.resourceRevisionId === current.resourceRevisionId,
        );
      };
      const existing = candidates.find(usable);
      if (existing) {
        await retainReferencedVersion(existing, transaction);
        return { versionId: existing.versionId!, throughSeq };
      }
      // 将设计绑定也纳入身份，避免只更换设计稿时复用历史设计地址。
      const identity = JSON.stringify([
        session.sessionId,
        session.fileRevision,
        workspace.configRevision,
        workspace.activeResourceRevisionId,
        current.hash,
        session.figmaUrl ?? null,
      ]);
      let clientRequestId = `auto:baseline:${createHash('sha256').update(identity).digest('hex').slice(0, 48)}`;
      let prior = await versions.findOne({
        where: { sessionId: session.sessionId, clientRequestId },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      // 已到期/删除的锚点不能续命；保留旧不可变文件，另建本修订的新存活快照。
      while (prior && !available(prior)) {
        clientRequestId = `auto:baseline:${createHash('sha256').update(`${identity}:${prior.versionId}`).digest('hex').slice(0, 48)}`;
        prior = await versions.findOne({
          where: { sessionId: session.sessionId, clientRequestId },
          transaction,
          lock: transaction.LOCK.UPDATE,
        });
      }
      if (prior)
        throw new SessionError(
          409,
          'BASELINE_UNAVAILABLE',
          '当前修订的冻结基线无效，请恢复原版本后重试',
        );
      const version = await freeze(
        userId,
        workspace,
        session,
        transaction,
        { clientRequestId },
        null,
        {
          throughSeq,
          boundary: 'before',
          figmaUrl: session.figmaUrl ?? null,
        },
      );
      return { versionId: version.versionId!, throughSeq };
    },
    /** 保留原装配钩子名；成功且产物实际变化的轮次在释放租约前冻结。 */
    async freezeFirstGeneration(
      run: D2cRun,
      session: D2cSession,
      workspace: D2cWorkspace,
      transaction: Transaction,
    ) {
      const actor = run.requestedUserId;
      if (!actor || !run.runId) return;
      const clientRequestId = `auto:run:${run.runId}`;
      const marker = {
        sessionId: session.sessionId,
        kind: 'version_changed',
        messageId: clientRequestId,
      };
      const timeline = mysql.models.D2cTimeline as typeof D2cTimeline;
      if (
        await timeline.findOne({
          where: marker,
          attributes: ['entryId'],
          transaction,
          lock: transaction.LOCK.UPDATE,
        })
      )
        return;
      if (
        await versions.findOne({
          where: { sessionId: session.sessionId, clientRequestId },
          transaction,
          lock: transaction.LOCK.UPDATE,
        })
      )
        return;
      let sourceChanged = run.baseFileRevision !== session.fileRevision;
      let previousId = run.resumeFromRunId;
      const visited = new Set<string>();
      while (!sourceChanged && previousId && !visited.has(previousId)) {
        visited.add(previousId);
        const previous = await (mysql.models.D2cRun as typeof D2cRun).findOne({
          where: { runId: previousId, sessionId: session.sessionId },
          transaction,
          lock: transaction.LOCK.UPDATE,
        });
        if (!previous) break;
        sourceChanged = previous.baseFileRevision !== session.fileRevision;
        previousId = previous.resumeFromRunId;
      }
      if (!sourceChanged) return;
      const sourceRows = await files.findAll({
        where: { sessionId: session.sessionId, kind: { [Op.ne]: 'internal' } },
        attributes: ['path', 'pathHash', 'kind', 'size', 'sha256'],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!sourceRows.some((file) => file.kind === 'source' && isPageSource(file.path))) return;
      const fingerprint = sourceRows.every(
        (file) =>
          file.path && file.pathHash === createHash('sha256').update(file.path).digest('hex'),
      )
        ? manifest(sourceRows as ArchiveFile[])
        : undefined;
      const priorResults = await findOrderedRows(versions, 'versionId', {
        where: { sessionId: session.sessionId },
        attributes: [
          'versionId',
          'clientRequestId',
          'manifestHash',
          'configRevision',
          'resourceRevisionId',
          'target',
          'status',
          'createdAt',
          'configSnapshot',
          'error',
        ],
        order: [
          ['createdAt', 'DESC'],
          ['versionId', 'DESC'],
        ],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      const latestResult = priorResults.find(
        (row) =>
          row.clientRequestId === FIRST_GENERATION_REQUEST_ID ||
          row.clientRequestId?.startsWith('auto:run:'),
      );
      if (
        fingerprint &&
        latestResult?.manifestHash === fingerprint &&
        latestResult.configRevision === workspace.configRevision &&
        latestResult.resourceRevisionId === workspace.activeResourceRevisionId &&
        latestResult.target === session.target
      ) {
        try {
          assertSnapshotAvailable(latestResult);
          return;
        } catch (error) {
          if (
            !(
              error instanceof SessionError &&
              ['VERSION_EXPIRED', 'VERSION_DELETED'].includes(error.reason)
            )
          )
            throw error;
        }
      }
      const version = await freeze(
        actor,
        workspace,
        session,
        transaction,
        { clientRequestId },
        null,
        {
          throughSeq: session.timelineSeq,
          boundary: 'after',
          runId: run.runId,
          figmaUrl: session.figmaUrl ?? null,
        },
      );
      await appendSessionEvent(mysql, session, transaction, {
        runId: run.runId,
        kind: 'version_changed',
        messageId: clientRequestId,
        displayPayload: {
          versionId: version.versionId,
          name: version.name,
          status: version.status,
        },
      });
      // 已提交的 saving 记录由既有恢复扫描器打包；不读取下一轮的工作区。
    },
    /** HTTP入口只等待冻结快照，打包上传由服务端继续执行。 */
    enqueue(
      userId: string,
      sessionId: string,
      input: VersionInput,
    ): Promise<ReturnType<typeof summary>> {
      if (closed)
        throw new SessionError(503, 'VERSION_SERVICE_CLOSED', '版本服务正在关闭，请稍后重试');
      return service.save(userId, sessionId, input, true);
    },
    /** 默认应用启动恢复扫描；无需浏览器保活或重新提交。 */
    start() {
      if (closed || timer) return;
      const tick = () => {
        void recover().catch(() => {
          try {
            options.onBackgroundError?.();
          } catch {
            /** 日志仅用于诊断。 */
          }
        });
      };
      timer = setInterval(tick, 15000);
      timer.unref();
      tick();
    },
    /** 等待已接收的本实例打包，便于应用关闭和独立脚本验收。 */
    async drain() {
      await Promise.all([...jobs, ...captures.values()]);
    },
    /** 停止恢复扫描，等待本实例已接收的后台打包完成。 */
    async close() {
      closed = true;
      if (timer) clearInterval(timer);
      await recovering;
      await service.drain();
    },
    recover,
    gallery: createGalleryService(mysql, options.binary),
    /** 任何执行状态均可冻结已保存文件；省略基础修订时取锁内最新修订，重试使用原快照。 */
    async save(
      userId: string,
      sessionId: string,
      input: VersionInput,
      background = false,
    ): Promise<ReturnType<typeof summary>> {
      if (!automaticVersionRequest(input.clientRequestId)) requireIdentifier(input.clientRequestId);
      if (input.baseFileRevision !== undefined) requireRevision(input.baseFileRevision);
      if (
        input.name !== undefined &&
        (typeof input.name !== 'string' ||
          input.name.trim().length > 200 ||
          (input.name.trim() && /[\u0000-\u001f\u007f]/u.test(input.name)))
      )
        throw new SessionError(422, 'INVALID_NAME', '版本名称无效');
      const requestedName = input.name?.trim();
      const attemptId = randomUUID();
      const claim = () => ({ attemptId, leaseUntil: Date.now() + 120000 });
      const value = await mysql.transaction(async (transaction) => {
        const { workspace, session } = await ownedSession(mysql, userId, sessionId, transaction);
        const prior = await versions.findOne({
          where: { sessionId, clientRequestId: input.clientRequestId },
          transaction,
          lock: transaction.LOCK.UPDATE,
        });
        if (prior) {
          assertSnapshotAvailable(prior);
          if (
            prior.createdUserId !== userId ||
            (requestedName && prior.name !== requestedName) ||
            (input.baseFileRevision !== undefined &&
              prior.sourceFileRevision !== input.baseFileRevision)
          )
            throw new SessionError(409, 'REQUEST_CONFLICT', '相同请求标识不能用于不同版本内容');
          if (automaticVersionRequest(prior.clientRequestId) && !prior.manifestHash)
            throw new SessionError(
              422,
              'VERSION_NOT_ARCHIVABLE',
              '首次生成的修订无法归档；可手动保存当前修订',
            );
          if (prior.status === 'saving' && Number(prior.error?.leaseUntil) > Date.now()) {
            if (background) return prior;
            throw new SessionError(409, 'VERSION_SAVING', '此版本仍在打包，请稍后刷新列表');
          }
          if (prior.status !== 'ready')
            await prior.update({ status: 'saving', error: claim() }, { transaction });
          return prior;
        }
        // Reserved IDs may retry an existing frozen version, but cannot create or restore one.
        if (automaticVersionRequest(input.clientRequestId))
          throw new SessionError(404, 'VERSION_NOT_FOUND', '自动版本不存在');
        return freeze(userId, workspace, session, transaction, input, claim());
      });
      if (value.status === 'ready' || (background && value.error?.attemptId !== attemptId))
        return summary(value);
      /** 耗时工作只读取已提交的冻结快照，HTTP连接不参与其生命周期。 */
      async function pack() {
        let lost = false;
        let stage: ArchiveStage = 'snapshot';
        let missingImages = 0;
        let renewing: Promise<void> | undefined;
        /** 元数据短租约避免多实例同时打同一版本；心跳失败后禁止提交上传结果。 */
        async function renew() {
          await mysql.transaction(async (transaction) => {
            const row = await ownedVersion(userId, sessionId, value.versionId!, transaction);
            if (row.status !== 'saving' || row.error?.attemptId !== attemptId)
              throw new Error('VERSION_CLAIM_LOST');
            await row.update({ error: claim() }, { transaction });
          });
        }
        const timer = setInterval(() => {
          if (renewing || lost) return;
          renewing = renew()
            .catch(() => {
              lost = true;
            })
            .finally(() => {
              renewing = undefined;
            });
        }, 30000);
        timer.unref();
        try {
          const snapshot = await frozen(value.versionId!);
          if (manifest(snapshot) !== value.manifestHash)
            throw new Error('VERSION_MANIFEST_CHANGED');
          stage = 'package';
          const client = options.binary();
          const content = await buildVersionArchive(
            snapshot,
            (locator) => client.downloadFile(locator),
            options.readLimits(),
            (file) => resolveTextContent(mysql, file),
            (file, error) => {
              if (!isMissingImageAsset(file, error)) return false;
              missingImages++;
              return true;
            },
          );
          if (lost) throw new Error('VERSION_CLAIM_LOST');
          await renew();
          stage = 'upload';
          const object = await client.uploadFile({
            content,
            fileName: `version-${value.versionId}-${randomUUID()}.zip`,
            contentType: 'application/zip',
          });
          await registerVersionObject(mysql, value.versionId!, object);
          if (
            object.sha256 !== createHash('sha256').update(content).digest('hex') ||
            object.size !== content.length
          )
            throw new Error('VERSION_ARCHIVE_MISMATCH');
          stage = 'commit';
          const current = await mysql.transaction(async (transaction) => {
            const row = await ownedVersion(userId, sessionId, value.versionId!, transaction);
            if (row.status === 'ready') return row;
            if (lost || row.error?.attemptId !== attemptId) throw new Error('VERSION_CLAIM_LOST');
            await row.update(
              {
                status: 'ready',
                archiveObject: object,
                error: null,
                ...(missingImages
                  ? {
                      configSnapshot: {
                        ...row.configSnapshot,
                        archiveMissingImages: missingImages,
                      },
                    }
                  : {}),
              },
              { transaction },
            );
            await changed(sessionId, row, transaction);
            return row;
          });
          return current;
        } catch (error) {
          const failure = { ...archiveFailure(stage, error), errorId: randomUUID() };
          try {
            options.onArchiveFailure?.({
              ...failure,
              sessionId,
              versionId: value.versionId!,
              stage,
            });
          } catch {
            /** 日志写入故障不影响版本失败状态。 */
          }
          const settled = await mysql.transaction(async (transaction) => {
            const row = await ownedVersion(userId, sessionId, value.versionId!, transaction);
            if (row.status === 'ready') return row;
            if (row.error?.attemptId === attemptId) {
              await row.update({ status: 'failed', error: failure }, { transaction });
              await changed(sessionId, row, transaction);
            }
            return null;
          });
          if (settled) return settled;
          throw new SessionError(
            503,
            'VERSION_SAVE_FAILED',
            '版本快照已保留，打包或上传失败，请重试',
          );
        } finally {
          clearInterval(timer);
          await renewing;
        }
      }
      async function packAndCapture() {
        const row = await pack();
        if (row.status === 'ready') await captureReady(row);
        return summary(row);
      }
      if (!background) return packAndCapture();
      const result = summary(value);
      const job = new Promise<ReturnType<typeof summary>>((resolve, reject) => {
        setImmediate(() => {
          void packAndCapture().then(resolve, reject);
        });
      }).then(
        () => undefined,
        () => {
          try {
            options.onBackgroundError?.();
          } catch {
            /** 后台失败已保存，日志不覆盖结果。 */
          }
        },
      );
      jobs.add(job);
      void job.finally(() => jobs.delete(job));
      return result;
    },

    /** 按已授权会话列全部成员版本；失败和准备中的快照也保留供重试。 */
    async list(userId: string, sessionId: string, page = 1, pageSize = 10) {
      const { workspace } = await ownedSession(mysql, userId, sessionId);
      if (
        !Number.isSafeInteger(page) ||
        page < 1 ||
        !Number.isSafeInteger(pageSize) ||
        pageSize < 1 ||
        pageSize > 50
      )
        throw new SessionError(422, 'INVALID_PAGE', '分页参数无效');
      const where = {
        sessionId,
        workspaceId: workspace.workspaceId,
        [Op.and]: [visibleVersion(), versionAvailableWhere()],
      };
      const rows = await findOrderedRows(versions, 'versionId', {
        where,
        order: [
          ['createdAt', 'DESC'],
          ['versionId', 'DESC'],
        ],
        limit: pageSize,
        offset: (page - 1) * pageSize,
      });
      return {
        rows: rows.map((row) => summary(row)),
        total: await versions.count({ where }),
        page,
        pageSize,
      };
    },

    /** 下载只读取已上传的固定ZIP，校验完成后以附件返回，不重新打包当前会话。 */
    async archive(userId: string, sessionId: string, versionId: string) {
      const row = await ownedVersion(userId, sessionId, versionId);
      assertSnapshotAvailable(row);
      if (row.status !== 'ready' || !row.archiveObject)
        throw new SessionError(409, 'VERSION_NOT_READY', '版本包尚未就绪，请稍后刷新或重试');
      try {
        const content = await options.binary().downloadFile(row.archiveObject);
        if (
          content.length !== row.archiveObject.size ||
          createHash('sha256').update(content).digest('hex') !== row.archiveObject.sha256
        )
          throw new Error('VERSION_ARCHIVE_CORRUPT');
        const suffix = archiveMissingImageCount(row.configSnapshot) ? '-missing-images' : '';
        return { content, fileName: `pixelprint-${row.versionId}${suffix}.zip` };
      } catch {
        throw new SessionError(503, 'VERSION_DOWNLOAD_FAILED', '版本包读取失败，请稍后重试');
      }
    },
  };
  return service;
}
export type VersionService = ReturnType<typeof createVersionService>;
