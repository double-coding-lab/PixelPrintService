import { discoverPreviewScenes } from './scenes';
import { preferWebpInputs, type WebpLookup } from '../preview/webpInputs';
import { automaticVersion, authorizeVersion } from '../version/galleryAccess';
import { hydrateVersionFiles } from '../version/fileSnapshots';
import { assertVersionAvailable, registerVersionObject, touchVersion } from '../version/retention';
import { previewBuildRevision } from './fingerprint';
import { findOrderedRows } from '../utils/orderedRead';
import { isMissingImageAsset } from '../utils/missingImageAsset';
import { previewDiagnostic, previewFailureDiagnostic, previewFailureDetails } from './diagnostics';
import { PreviewBuildError } from './runner';
import { missingPreviewFile, unchangedMissingPreviewFile } from './session';
import type { D2cRun } from '@/models/D2cRun';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Op, Transaction, fn, col, literal, type Sequelize } from 'sequelize';
import {
  createPreviewCache,
  type PreviewCache,
  type CachedPreviewFile,
  type PreviewArtifactRecord,
} from './cache';
import {
  hydratePreviewSnapshot,
  sessionPreviewInput,
  validateSessionEntry,
  type PreviewSnapshotFile,
} from './session';
import type { D2cPreview } from '@/models/D2cPreview';
import type { D2cWorkspace } from '@/models/D2cWorkspace';
import type { D2cFile } from '@/models/D2cFile';
import type { D2cVersion } from '@/models/D2cVersion';
import type { D2cVersionFile } from '@/models/D2cVersionFile';
import type { StorageFileClient } from '@/hooks/tools/storage';
import { ownedSession, requireIdentifier, SessionError } from '../session/access';
import { assertArtifactPath } from '../utils/paths';
import { taskImageDirectory } from '../utils/imageObjectName';
import { compilerScope, type SessionCompiler } from './sharedCompiler';
import type { createEditAssetCache } from '../edit/assetCache';
import type { runPreviewBuild } from './runner';
import { contentModel, resolveTextContent } from '../content/runtime';

type FileObject = Record<string, unknown>;
type Ticket = { hash: string; expiresAt: number; ownerUserId?: string };
type Manifest = {
  target: 'h5' | 'rn';
  entryPath: string;
  snapshot?: PreviewSnapshotFile[];
  inputHash?: string;
  entries?: string[];
  observedFileRevision?: number;
  dependencyRetry?: boolean;
  recoveryAttempted?: boolean;
  compilerScope?: string;
  queuedAtMs?: number;
  files?: Array<{
    path: string;
    mimeType: string;
    size: number;
    sha256: string;
    object?: FileObject;
  }>;
  tickets?: Ticket[];
  publicToken?: string;
};
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

type RetryPolicy = boolean | 'recover' | { interrupted: string };

/** 只记录排队、分阶段耗时和复用情况，不记录文件或编译输入。 */
function buildTrace(
  row: D2cPreview,
  kind: 'worker' | 'rebuild',
  report?: (details: Record<string, unknown>) => void,
) {
  const started = performance.now();
  const queuedAt = (row.buildManifest as Manifest).queuedAtMs ?? row.createdAt?.getTime?.();
  const queueWaitMs = kind === 'worker' && queuedAt ? Math.max(0, Date.now() - queuedAt) : 0;
  const metrics: Record<string, number> = {};
  const phaseMs: Record<string, number> = {};
  let phase = 'prepare';
  let since = started;
  function change(next: string) {
    if (next === phase) return;
    const now = performance.now();
    phaseMs[phase] = (phaseMs[phase] ?? 0) + Math.round(now - since);
    phase = next;
    since = now;
  }
  return {
    metrics,
    change,
    finish(outcome: string) {
      change('end');
      try {
        report?.({
          sessionId: row.sessionId,
          previewId: row.previewId,
          kind,
          outcome,
          queueWaitMs,
          phaseMs,
          ...metrics,
          totalMs: Math.round(performance.now() - started) + queueWaitMs,
        });
      } catch {
        /* 日志失败不能改变构建结果。 */
      }
    },
  };
}

function shouldRetry(row: D2cPreview, policy: RetryPolicy) {
  if (row.status !== 'failed' || !policy) return false;
  if (policy === true) return true;
  if ((row.buildManifest as Manifest).recoveryAttempted) return false;
  const diagnostic = previewFailureDiagnostic(row.error);
  if (typeof policy === 'object')
    return row.previewId === policy.interrupted && diagnostic.code === 'BUILD_INTERRUPTED';
  return (
    ['BUILD_TIMEOUT', 'BUILD_INTERRUPTED', 'CACHE_WRITE_FAILED'].includes(diagnostic.code) ||
    (diagnostic.code === 'BUILD_FAILED' && !diagnostic.file && !diagnostic.module)
  );
}

/** 预览元信息只投影状态，构建定位、读取票据和固定配置不向页面暴露。 */
function summary(row: D2cPreview) {
  const manifest = row.buildManifest as Manifest;
  return {
    previewId: row.previewId!,
    versionId: row.versionId,
    fileRevision: row.fileRevision,
    validatedFileRevision: manifest.observedFileRevision ?? row.fileRevision,
    ...(manifest.inputHash ? { inputHash: manifest.inputHash } : {}),
    ...(row.sessionId && row.status === 'failed'
      ? { recoveryAvailable: shouldRetry(row, 'recover') }
      : {}),
    status: row.status,
    target: manifest.target,
    entryPath: manifest.entryPath,
    error: row.status === 'failed' ? previewFailureDiagnostic(row.error) : null,
  };
}

/** 不可变版本预览服务；登录用户申请作品长期链接或私有会话短时票据。 */
export function createPreviewService(
  mysql: Sequelize,
  options: {
    imageVariants?: WebpLookup;
    binary: () => StorageFileClient;
    run: typeof runPreviewBuild;
    runSession?: SessionCompiler;
    assetCache?: Pick<ReturnType<typeof createEditAssetCache>, 'read'>;
    timing?: (details: Record<string, unknown>) => void;
    readLimits: () => { textFileBytes: number; filesPerSession: number; uploadBytes: number };
    report?: (phase: string, reason: string, details?: Record<string, unknown>) => void;
    cache?: PreviewCache;
    notify?: (sessionId: string) => void;
  },
) {
  const previews = mysql.models.D2cPreview as typeof D2cPreview;
  const versions = mysql.models.D2cVersion as typeof D2cVersion;
  const versionFiles = contentModel(mysql, mysql.models.D2cVersionFile as typeof D2cVersionFile);
  const cache = options.cache ?? createPreviewCache();
  const shutdown = new AbortController();
  const listeners = new Set<(sessionId: string) => void>();
  const rebuilding = new Map<string, Promise<void>>();
  const rebuildErrors = new Map<
    string,
    {
      diagnostic: ReturnType<typeof previewFailureDiagnostic>;
      retryAt: number;
      recoveryAttempted: boolean;
    }
  >();

  /** Runtime and enforced limits isolate outputs; file revisions alone never identify builds. */
  async function runtimeRevision(target: string) {
    const { textFileBytes, filesPerSession, uploadBytes } = options.readLimits();
    return sha(
      JSON.stringify([
        target,
        await previewBuildRevision(),
        textFileBytes,
        filesPerSession,
        uploadBytes,
      ]),
    );
  }

  /** 版本预览以冻结版本的来源决定授权，历史手动版本保持共享。 */
  async function previewVersion(row: D2cPreview) {
    const version = await versions.findOne({
      where: { versionId: row.versionId, status: 'ready' },
      attributes: [
        'versionId',
        'sessionId',
        'workspaceId',
        'clientRequestId',
        'status',
        'createdAt',
        'configSnapshot',
        'error',
      ],
    });
    if (!version) throw new SessionError(404, 'PREVIEW_NOT_FOUND', '预览不存在');
    assertVersionAvailable(version);
    return version;
  }

  async function authorize(userId: string, row: D2cPreview) {
    if (row.sessionId) {
      await ownedSession(mysql, userId, row.sessionId, undefined, 'read');
      return false;
    }
    const version = await previewVersion(row);
    await authorizeVersion(mysql, userId, version);
    return !automaticVersion(version);
  }

  /** 会话父目录固定；输入修订叶子保持不可变，旧 iframe 仍可读取原来的分块。 */
  function cacheKey(row: D2cPreview) {
    const value = row.buildManifest as Manifest;
    return `sessions/${row.sessionId}/${sha(value.entryPath)}/${value.inputHash}`;
  }

  /** 旧扁平缓存按原摘要迁入会话目录，升级服务不要求重新编译。 */
  async function cacheAvailable(row: D2cPreview) {
    const key = cacheKey(row);
    if (await cache.has(key)) {
      rebuildErrors.delete(key);
      return true;
    }
    const value = row.buildManifest as Manifest;
    const legacy = sha(
      JSON.stringify([row.sessionId, value.inputHash, row.runtimeRevision, value.entryPath]),
    );
    return cache.migrate(legacy, key);
  }

  /** 状态/静态读取剔除源码快照；实际编译和票据写入仍读取完整清单。 */
  const metadataAttributes = {
    exclude: ['buildManifest'],
    include: [
      [fn('JSON_REMOVE', col('buildManifest'), literal("'$.snapshot'")), 'buildManifest'] as [
        ReturnType<typeof fn>,
        string,
      ],
    ],
  };
  const headAttributes = {
    exclude: ['buildManifest'],
    include: [
      [
        fn(
          'JSON_REMOVE',
          col('buildManifest'),
          literal("'$.snapshot'"),
          literal("'$.files'"),
          literal("'$.tickets'"),
        ),
        'buildManifest',
      ] as [ReturnType<typeof fn>, string],
    ],
  };

  /** 排队排序只携带领取所需元信息，避免源码快照耗尽 MySQL 排序内存。 */
  const claimAttributes = [
    'id',
    'previewId',
    'sessionId',
    [
      fn(
        'JSON_OBJECT',
        literal("'entryPath'"),
        fn('JSON_EXTRACT', col('buildManifest'), literal("'$.entryPath'")),
      ),
      'buildManifest',
    ] as [ReturnType<typeof fn>, string],
  ];

  /** 本地 miss 不向调用方声称 ready；纯查询不会启动构建。 */
  async function visible(row: D2cPreview, activeRunId?: string | null) {
    const value = summary(row);
    if (row.sessionId && row.status === 'ready' && !(await cacheAvailable(row))) {
      const failure = rebuildErrors.get(cacheKey(row));
      return failure
        ? {
            ...value,
            status: 'failed' as const,
            error: {
              ...failure.diagnostic,
              message:
                failure.diagnostic.code === 'BUILD_TIMEOUT'
                  ? '预览重建超时，请点击刷新重试。'
                  : `本机预览重建失败。${failure.diagnostic.message}`,
            },
            retryAt: failure.retryAt,
            recoveryAvailable: !failure.recoveryAttempted,
          }
        : { ...value, status: 'queued' as const, localRebuildRequired: true as const };
    }
    if (
      row.sessionId &&
      row.status === 'failed' &&
      activeRunId &&
      value.error?.code === 'MODULE_NOT_FOUND'
    ) {
      const run = await (mysql.models.D2cRun as typeof D2cRun).findOne({
        where: { runId: activeRunId, sessionId: row.sessionId },
        attributes: ['status'],
      });
      if (run && ['queued', 'running'].includes(run.status)) {
        const full = await find(row.previewId!);
        const waitingForFile = missingPreviewFile(
          value.error,
          (full.buildManifest as Manifest).snapshot ?? [],
        );
        if (waitingForFile)
          return { ...value, status: 'waiting_files', error: null, waitingForFile };
      }
    }
    return value;
  }

  /** 通知失败不影响已提交的状态；主 Agent 可接入 SSE 唤醒。 */
  function notify(sessionId: string) {
    for (const listener of [options.notify, ...listeners]) {
      if (!listener) continue;
      try {
        void Promise.resolve(listener(sessionId)).catch(() => undefined);
      } catch {
        /* 单个监听器异常不阻断其他订阅，也不改变已提交的状态。 */
      }
    }
  }

  /** 状态通知只在所属事务提交之后发送。 */
  function changed(row: D2cPreview, transaction: Transaction) {
    if (row.sessionId) transaction.afterCommit(() => notify(row.sessionId!));
  }

  /** 所有状态和票据修改都持有该预览行锁。 */
  async function find(previewId: string, transaction?: Transaction, full = true) {
    requireIdentifier(previewId);
    const row = await previews.findOne({
      where: { previewId },
      ...(!full ? { attributes: metadataAttributes } : {}),
      transaction,
      ...(transaction ? { lock: transaction.LOCK.UPDATE } : {}),
    });
    if (!row) throw new SessionError(404, 'PREVIEW_NOT_FOUND', '预览不存在');
    return row;
  }
  /** 只读取同作用域最近失败的一个完整快照；记录本身即可在重启后恢复等待证据。 */
  async function dependencyFailure(
    prior: D2cPreview | undefined,
    input: {
      target: string;
      configSnapshot: Record<string, unknown>;
      resourceRevisionId: string;
      snapshot: PreviewSnapshotFile[];
      entryPath: string | null;
    },
    transaction?: Transaction,
  ) {
    if (
      prior?.status !== 'failed' ||
      (prior.buildManifest as Manifest).entryPath !== input.entryPath ||
      (prior.buildManifest as Manifest).target !== input.target ||
      prior.configSnapshot?.hash !== input.configSnapshot.hash ||
      prior.configSnapshot?.configRevision !== input.configSnapshot.configRevision ||
      prior.resourceRevisionId !== input.resourceRevisionId ||
      previewFailureDiagnostic(prior.error).code !== 'MODULE_NOT_FOUND'
    )
      return null;
    const full = await find(prior.previewId!, transaction);
    return full.status === 'failed' &&
      input.entryPath &&
      unchangedMissingPreviewFile(
        previewFailureDiagnostic(full.error),
        (full.buildManifest as Manifest).snapshot ?? [],
        input.snapshot,
        input.entryPath,
      )
      ? full
      : null;
  }

  /** 根据固定版本准备输入，逐个核验正文或二进制，内部资料不进入构建。 */
  async function inputs(row: D2cPreview, signal: AbortSignal, onFile?: (path: string) => void) {
    let rows = row.sessionId
      ? (row.buildManifest as Manifest).snapshot
      : await findOrderedRows(versionFiles, 'pathHash', {
          where: { versionId: row.versionId },
          order: [['pathHash', 'ASC']],
        });
    if (!rows) throw new Error('INPUT_SNAPSHOT_MISSING');
    if (!row.sessionId) {
      const version = await versions.findOne({ where: { versionId: row.versionId } });
      if (!version) throw new Error('INPUT_VERSION_MISSING');
      rows = await hydrateVersionFiles(mysql, version, rows as D2cVersionFile[]);
    }
    const files: Array<{ path: string; content: Buffer }> = [];
    const limits = options.readLimits();
    let bytes = 0;
    for (const file of rows.filter((file) => file.kind !== 'internal')) {
      signal.throwIfAborted();
      if (
        !file.path ||
        assertArtifactPath(file.path) !== file.path ||
        ('pathHash' in file && sha(file.path) !== file.pathHash)
      )
        throw new Error('INPUT_PATH');
      if (!['source', 'asset', 'attachment'].includes(file.kind ?? ''))
        throw new Error('INPUT_KIND');
      onFile?.(file.path);
      const text =
        file.kind === 'source'
          ? await resolveTextContent(
              mysql,
              file,
              row.sessionId ? `session:${row.sessionId}` : undefined,
              signal,
            )
          : null;
      let content: Buffer | null = typeof text === 'string' ? Buffer.from(text) : null;
      if (file.kind !== 'source' && file.objectLocator) {
        try {
          const download = () => options.binary().downloadFile(file.objectLocator!, { signal });
          content =
            row.sessionId && options.assetCache && file.sha256 && file.size != null
              ? await options.assetCache.read(
                  { sha256: file.sha256, size: file.size },
                  download,
                  signal,
                )
              : await download();
        } catch (error) {
          signal.throwIfAborted();
          if (!isMissingImageAsset(file, error)) throw error;
          const diagnostic = previewDiagnostic({ code: 'MODULE_NOT_FOUND', file: file.path });
          try {
            options.report?.('input', 'PREVIEW_IMAGE_MISSING', {
              previewId: row.previewId,
              ...(diagnostic?.file ? { artifactPath: diagnostic.file } : {}),
            });
          } catch {
            // 日志失败不阻断构建；真实本地导入缺失仍由编译器诊断，不伪造图片字节。
          }
          continue;
        }
      }
      signal.throwIfAborted();
      if (!content || content.length !== file.size || sha(content) !== file.sha256)
        throw new Error('INPUT_CORRUPT');
      if (file.kind === 'source' && content.length > limits.textFileBytes)
        throw new Error('INPUT_LIMIT');
      bytes += content.length;
      if (bytes > 64 * 1024 * 1024 || files.length >= limits.filesPerSession)
        throw new Error('INPUT_LIMIT');
      files.push({ path: file.path, content });
    }
    return preferWebpInputs(files, rows, options.imageVariants);
  }
  /** 统一固定输入和模板参数，重建也绝不读取最新会话文件。 */
  async function build(
    row: D2cPreview,
    signal: AbortSignal,
    progress?: (phase: string, artifactPath?: string) => void,
    metrics?: Record<string, number>,
  ) {
    const manifest = row.buildManifest as Manifest;
    const config = row.configSnapshot?.config as
      | { unit?: { outputUnit?: string; outputBase?: number } }
      | undefined;
    progress?.('input');
    const files = await inputs(row, signal, (file) => progress?.('input', file));
    progress?.('build', manifest.entryPath);
    signal.throwIfAborted();
    const input: Parameters<typeof runPreviewBuild>[0] = {
      files,
      target: manifest.target,
      entryPath: manifest.entryPath,
      unit: {
        outputUnit: manifest.target === 'h5' || config?.unit?.outputUnit === 'vw' ? 'vw' : 'px',
        outputBase: Number(config?.unit?.outputBase ?? 750),
      },
      signal,
    };
    // 历史批次没有授权范围摘要，冻结版本也始终使用独立构建。
    if (row.sessionId && manifest.compilerScope && options.runSession)
      return options.runSession(manifest.compilerScope, input, metrics);
    return options.run(input);
  }

  /** 发布前核验输出白名单、重复路径和体积；版本与会话共用同一约束。 */
  function validateBuilt(files: CachedPreviewFile[]) {
    if (!files.some((file) => file.path === 'index.html') || files.length > 500)
      throw new Error('BUILD_OUTPUT');
    const paths = new Set<string>();
    let total = 0;
    for (const file of files) {
      if (
        !file.path ||
        file.path.startsWith('/') ||
        /[\\\x00-\x1f:%?#]/.test(file.path) ||
        file.path.split('/').some((part) => !part || part === '..' || part.startsWith('.')) ||
        !/\.(?:html|js|css|json|png|jpe?g|gif|webp|avif|svg|woff2?|ttf|otf|eot|ico|mp4|webm|mp3|wav)$/i.test(
          file.path,
        ) ||
        paths.has(file.path)
      )
        throw new Error('BUILD_OUTPUT');
      paths.add(file.path);
      total += file.content.length;
      if (total > Math.min(options.readLimits().uploadBytes, 30000000))
        throw new Error('BUILD_LIMIT');
    }
  }

  /** ready 在其他实例并不意味着本机有文件；本机重建合并且保留数据库票据。 */
  function rebuild(row: D2cPreview, retry: RetryPolicy = false) {
    const key = cacheKey(row);
    if (typeof retry === 'object' && retry.interrupted !== row.previewId) return;
    if (rebuilding.has(key)) return rebuilding.get(key)!;
    const prior = rebuildErrors.get(key);
    if (typeof retry === 'object' && prior?.diagnostic.code !== 'BUILD_INTERRUPTED') return;
    if (prior && retry !== true) {
      if (retry ? prior.recoveryAttempted : Date.now() < prior.retryAt) return;
    }
    rebuildErrors.delete(key);
    const started = performance.now();
    const recovering = !!prior && (retry === 'recover' || typeof retry === 'object');

    /** 同一缓存键只运行一个任务。每次重新读取同一冻结快照，不受会话后续修改影响。 */
    async function attempt(timeoutMs: number, second = false): Promise<void> {
      const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(timeoutMs)]);
      const trace = buildTrace(row, 'rebuild', options.timing);
      let outcome = 'ready';
      let phase = 'cache_probe';
      let artifactPath: string | undefined;
      let phaseStart = performance.now();
      try {
        if (await cache.has(key)) return;
        signal.throwIfAborted();
        phase = 'snapshot';
        trace.change(phase);
        const frozen = await find(row.previewId!, undefined, true);
        const built = await build(
          frozen,
          signal,
          (next, file) => {
            if (next !== phase) phaseStart = performance.now();
            phase = next;
            artifactPath = file;
            trace.change(next);
          },
          trace.metrics,
        );
        signal.throwIfAborted();
        phase = 'output';
        trace.change(phase);
        artifactPath = undefined;
        validateBuilt(built);
        phase = 'cache';
        trace.change(phase);
        await cache.write(key, built);
        notify(row.sessionId!);
      } catch (error) {
        const failure = error instanceof PreviewBuildError ? error : undefined;
        const diagnostic = previewFailureDiagnostic({
          phase,
          reason: shutdown.signal.aborted
            ? 'BUILD_INTERRUPTED'
            : signal.aborted
              ? 'BUILD_TIMEOUT'
              : failure?.reason,
          diagnostic: failure?.diagnostic,
        });
        outcome = diagnostic.code;
        const elapsedMs = Math.ceil(performance.now() - started);
        // 保留原有首次 120 秒额度。预留进程清理、轮询和取票时间，避免两次完整超时。
        const remaining = Math.min(30_000, 155_000 - elapsedMs);
        const retryTimeout =
          diagnostic.code === 'BUILD_TIMEOUT' &&
          !second &&
          !recovering &&
          !failure?.cleanupFailed &&
          (phase === 'input' || phase === 'build') &&
          remaining > 0;
        try {
          options.report?.(
            phase,
            retryTimeout ? 'PREVIEW_REBUILD_RETRY' : 'PREVIEW_REBUILD_FAILED',
            {
              previewId: row.previewId,
              sessionId: row.sessionId,
              ...(artifactPath ? { artifactPath } : {}),
              ...previewFailureDetails(error),
              ...(diagnostic.code === 'BUILD_TIMEOUT'
                ? {
                    attempt: second ? 2 : 1,
                    elapsedMs,
                    phaseMs: Math.round(performance.now() - phaseStart),
                  }
                : {}),
            },
          );
        } catch {
          /* 日志不改变重建状态。 */
        }
        if (retryTimeout && !shutdown.signal.aborted) return attempt(remaining, true);
        rebuildErrors.set(key, {
          diagnostic,
          retryAt: Date.now() + 30_000,
          recoveryAttempted: second || recovering || (retry !== true && !!prior?.recoveryAttempted),
        });
        if (rebuildErrors.size > 1000) rebuildErrors.delete(rebuildErrors.keys().next().value!);
        notify(row.sessionId!);
      } finally {
        trace.finish(outcome);
      }
    }

    const task = Promise.resolve()
      .then(() => attempt(120_000))
      .finally(() => {
        rebuilding.delete(key);
      });
    rebuilding.set(key, task);
    return task;
  }

  /** miss 明确返回重建原因，后台构建不能在请求中运行未隔离代码。 */
  async function requireCache(row: D2cPreview) {
    if (await cacheAvailable(row)) return;
    throw cacheMiss(row);
  }

  function cacheMiss(row: D2cPreview) {
    const pending = rebuild(row);
    const message = pending
      ? '本机预览缓存已失效，正在重建，请稍后重试'
      : '本机重建暂未成功，请在 30 秒后重新访问，或立即在会话预览中重试构建。';
    return new SessionError(409, 'PREVIEW_CACHE_MISS', message);
  }

  /** 同一入口按最近匹配的文件修订选择成功批次，分别报告可显示与可恢复的结果。 */
  async function successfulPreviews(rows: D2cPreview[], current: D2cPreview | null) {
    // 当前输入可能回到了更早的批次，优先展示完全匹配的产物。
    if (current?.status === 'ready' && (await cacheAvailable(current)))
      return { lastReady: summary(current) };
    const revision = (row: D2cPreview) =>
      (row.buildManifest as Manifest).observedFileRevision ?? row.fileRevision!;
    const successful = rows
      .filter((row) => row.status === 'ready')
      .sort((a, b) => revision(b) - revision(a));
    const restorePreviewId =
      current?.status === 'ready'
        ? current.previewId
        : current?.status === 'failed'
          ? successful[0]?.previewId
          : undefined;
    let lastReady: ReturnType<typeof summary> | null = null;
    for (const row of successful) {
      if (row.previewId !== current?.previewId && (await cacheAvailable(row))) {
        lastReady = summary(row);
        break;
      }
    }
    return { lastReady, ...(restorePreviewId ? { restorePreviewId } : {}) };
  }

  /** 修订与配置未变时只读轻量元数据，不搬运所有源码或历史构建文件。 */
  async function cachedSessionPreview(
    userId: string,
    sessionId: string,
    entryPath: string | undefined,
    create: boolean,
    retry: RetryPolicy = false,
  ) {
    const result = await mysql.transaction(
      { isolationLevel: Transaction.ISOLATION_LEVELS.REPEATABLE_READ },
      async (transaction) => {
        const { workspace: authorized, session } = await ownedSession(
          mysql,
          userId,
          sessionId,
          transaction,
          'read',
        );
        const workspace = await (mysql.models.D2cWorkspace as typeof D2cWorkspace).findOne({
          where: { workspaceId: authorized.workspaceId },
          attributes: ['workspaceId', 'configRevision', 'activeResourceRevisionId'],
          transaction,
        });
        if (!workspace || !session.target) return null;
        const rows = await findOrderedRows(previews, 'previewId', {
          where: { sessionId, runtimeRevision: await runtimeRevision(session.target) },
          attributes: headAttributes,
          order: [
            ['fileRevision', 'DESC'],
            ['createdAt', 'DESC'],
            ['id', 'DESC'],
          ],
          transaction,
        });
        const current = rows.find((row) => {
          const manifest = row.buildManifest as Manifest;
          return (
            (entryPath === undefined || manifest.entryPath === entryPath) &&
            (manifest.observedFileRevision ?? row.fileRevision) === session.fileRevision &&
            row.configSnapshot?.configRevision === workspace.configRevision &&
            row.resourceRevisionId === workspace.activeResourceRevisionId &&
            row.error?.reason !== 'PREVIEW_SUPERSEDED'
          );
        });
        if (!current) return null;
        if (create && shouldRetry(current, retry)) return null;
        const manifest = current.buildManifest as Manifest;
        const entries =
          manifest.entries ??
          (
            await (mysql.models.D2cFile as typeof D2cFile).findAll({
              where: { sessionId, kind: 'source' },
              attributes: ['path'],
              transaction,
            })
          ).flatMap((file) =>
            typeof file.path === 'string' && /\.(?:tsx|jsx)$/i.test(file.path) ? [file.path] : [],
          );
        const history = rows.filter(
          (row) => (row.buildManifest as Manifest).entryPath === manifest.entryPath,
        );
        return {
          row: current,
          entries,
          fileRevision: session.fileRevision,
          ...(await successfulPreviews(history, current)),
          activeRunId: session.activeRunId,
        };
      },
    );
    if (!result) return null;
    const { row, activeRunId, ...state } = result;
    const localRebuild =
      create &&
      row.status === 'ready' &&
      state.lastReady?.previewId !== row.previewId &&
      !!rebuild(row, retry);
    return {
      ...(localRebuild ? { localRebuild: true } : {}),
      current:
        state.lastReady?.previewId === row.previewId
          ? summary(row)
          : await visible(row, activeRunId),
      ...state,
    };
  }

  /** 查询和创建共用一致性快照；会话锁合并同入口重复 POST 与过时排队输入。 */
  async function sessionPreview(
    userId: string,
    sessionId: string,
    entryPath: string | undefined,
    create: boolean,
    retry: RetryPolicy = false,
  ) {
    validateSessionEntry(entryPath);
    const cached = await cachedSessionPreview(userId, sessionId, entryPath, create, retry);
    if (cached) return cached;
    const result = await mysql.transaction(
      { isolationLevel: Transaction.ISOLATION_LEVELS.REPEATABLE_READ },
      async (transaction) => {
        const input = await sessionPreviewInput(
          mysql,
          userId,
          sessionId,
          entryPath,
          transaction,
          options.readLimits(),
          create,
        );
        const revision = await runtimeRevision(input.session.target!);
        const inputHash = sha(JSON.stringify([input.fingerprint, input.entryPath, revision]));
        const rows = await findOrderedRows(previews, 'previewId', {
          where: { sessionId },
          attributes: headAttributes,
          order: [
            ['fileRevision', 'DESC'],
            ['createdAt', 'DESC'],
            ['id', 'DESC'],
          ],
          transaction,
          ...(create ? { lock: transaction.LOCK.UPDATE } : {}),
        });
        const matching = rows.filter(
          (row) =>
            (row.buildManifest as Manifest).entryPath === input.entryPath &&
            row.runtimeRevision === revision,
        );
        let current = input.entryPath
          ? (matching.find(
              (row) =>
                (row.buildManifest as Manifest).inputHash === inputHash &&
                row.error?.reason !== 'PREVIEW_SUPERSEDED',
            ) ?? null)
          : null;
        // Only inspect the latest result for this entry/runtime. Never resurrect an older
        // missing-file failure over a newer syntax error, success or in-flight build.
        const blocked =
          !current && retry !== true
            ? await dependencyFailure(
                matching.find((row) => row.error?.reason !== 'PREVIEW_SUPERSEDED'),
                { ...input, target: input.session.target! },
                transaction,
              )
            : null;
        current ??= blocked;
        // Keep the original failed snapshot/hash/revision as evidence. A blocked newer
        // revision has not been compiled; no database row or process-local cache is needed.
        if (
          create &&
          current &&
          !blocked &&
          (typeof retry !== 'object' || shouldRetry(current, retry))
        ) {
          const latest = await find(current.previewId!, transaction);
          const requeue = shouldRetry(latest, retry);
          await latest.update(
            {
              ...(requeue
                ? {
                    status: 'queued',
                    error: null,
                    leaseOwner: null,
                    leaseExpiresAt: null,
                  }
                : {}),
              configSnapshot: input.configSnapshot,
              buildManifest: {
                ...latest.buildManifest,
                entries: input.entries,
                observedFileRevision: input.session.fileRevision,
                ...(requeue
                  ? {
                      queuedAtMs: Date.now(),
                      compilerScope: compilerScope(
                        userId,
                        sessionId,
                        input.configSnapshot,
                        options.readLimits(),
                      ),
                      recoveryAttempted: retry !== true,
                    }
                  : {}),
                dependencyRetry:
                  retry === true || (latest.buildManifest as Manifest).dependencyRetry === true,
              },
            },
            { transaction },
          );
          current = latest;
          if (requeue) changed(current, transaction);
        }
        // 延迟到达的恢复请求不能为新输入创建任务或撤销新队列。
        if (create && input.entryPath && !current && typeof retry !== 'object') {
          for (const row of matching.filter((row) => row.status === 'queued')) {
            await row.update(
              { status: 'failed', error: { reason: 'PREVIEW_SUPERSEDED' } },
              { transaction },
            );
            changed(row, transaction);
          }
          current = await previews.create(
            {
              previewId: randomUUID(),
              sessionId,
              versionId: null,
              fileRevision: input.session.fileRevision,
              manifestHash: inputHash,
              configSnapshot: input.configSnapshot,
              resourceRevisionId: input.resourceRevisionId,
              runtimeRevision: revision,
              status: 'queued',
              leaseOwner: null,
              leaseExpiresAt: null,
              error: null,
              buildManifest: {
                target: input.session.target!,
                entryPath: input.entryPath,
                inputHash,
                queuedAtMs: Date.now(),
                compilerScope: compilerScope(
                  userId,
                  sessionId,
                  input.configSnapshot,
                  options.readLimits(),
                ),
                entries: input.entries,
                observedFileRevision: input.session.fileRevision,
                dependencyRetry: retry === true,
                snapshot: input.snapshot,
              },
            },
            { transaction },
          );
          changed(current, transaction);
        }
        return {
          currentRow: current,
          activeRunId: input.session.activeRunId,
          ...(await successfulPreviews(matching, current)),
          entries: input.entries,
          fileRevision: input.session.fileRevision,
        };
      },
    );
    const { currentRow, activeRunId, ...rest } = result;
    const localRebuild =
      create &&
      currentRow?.status === 'ready' &&
      !(await cacheAvailable(currentRow)) &&
      !!rebuild(currentRow, retry);
    return {
      current: currentRow ? await visible(currentRow, activeRunId) : null,
      ...(localRebuild ? { localRebuild: true } : {}),
      ...rest,
    };
  }

  return {
    /** 订阅提交后的会话预览变化；返回退订函数，供路由生命周期释放。 */
    subscribe(listener: (sessionId: string) => void) {
      if (shutdown.signal.aborted) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** 当前会话预览幂等入队；没有可用入口时返回 current:null。 */
    createSession(
      userId: string,
      sessionId: string,
      entryPath?: string,
      retry: RetryPolicy = false,
    ) {
      return sessionPreview(userId, sessionId, entryPath, true, retry);
    },
    /** 只读查询一致性输入和本机可用的最近成功结果，不触发编译。 */
    existingSession(userId: string, sessionId: string, entryPath?: string) {
      return sessionPreview(userId, sessionId, entryPath, false);
    },
    /** 内部截图读取：先校验会话归属，缺失缓存显式唤醒本机重建，不开放 HTTP。 */
    async captureInputs(userId: string, previewId: string, mode: 'manifest' | 'files' = 'files') {
      requireIdentifier(userId);
      const row = await find(previewId, undefined, false);
      await authorize(userId, row);
      if (row.status !== 'ready')
        throw new SessionError(409, 'PREVIEW_NOT_READY', '预览尚未构建完成');
      const manifest = row.buildManifest as Manifest;
      let files: CachedPreviewFile[];
      let records: PreviewArtifactRecord[];
      if (row.sessionId) {
        await requireCache(row);
        try {
          ({ files, records } = await cache.readBundle(cacheKey(row), mode === 'files'));
        } catch {
          throw cacheMiss(row);
        }
      } else {
        files = [];
        records = (manifest.files ?? []).map(({ path, mimeType, size, sha256 }) => ({
          path,
          mimeType,
          size,
          sha256,
        }));
        for (const file of manifest.files ?? []) {
          const content = await options
            .binary()
            .downloadFile(file.object!)
            .catch(() => {
              throw new SessionError(503, 'PREVIEW_READ_FAILED', '预览资源读取失败');
            });
          if (content.length !== file.size || sha(content) !== file.sha256)
            throw new SessionError(503, 'PREVIEW_READ_FAILED', '预览资源读取失败');
          if (mode === 'files') files.push({ path: file.path, content, mimeType: file.mimeType });
        }
      }
      return {
        files,
        records,
        target: manifest.target,
        entryPath: manifest.entryPath,
        fileRevision: row.fileRevision,
        ...(manifest.inputHash ? { inputHash: manifest.inputHash } : {}),
      };
    },
    /** 停止本机重建并等待已接收的任务释放隔离执行器。 */
    async close() {
      shutdown.abort();
      await Promise.all(rebuilding.values());
      listeners.clear();
    },
    /** 清理只触及可再生成的编译目录。 */
    cleanup() {
      return cache.cleanup();
    },
    /** 入队只保存固定版本和入口；不修改版本、不启动请求内构建。 */
    async create(userId: string, versionId: string, entryPath: string, actualUse = false) {
      requireIdentifier(userId);
      requireIdentifier(versionId);
      try {
        if (assertArtifactPath(entryPath) !== entryPath || !/\.(?:tsx|jsx)$/i.test(entryPath))
          throw new Error();
      } catch {
        throw new SessionError(422, 'INVALID_ENTRY', '请选择实际的 TSX 或 JSX 页面入口');
      }
      if (actualUse) await touchVersion(mysql, userId, versionId);
      return mysql.transaction(async (transaction) => {
        const version = await versions.findOne({
          where: { versionId, status: 'ready' },
          transaction,
          lock: transaction.LOCK.UPDATE,
        });
        if (!version?.archiveObject || !version.target)
          throw new SessionError(404, 'VERSION_NOT_FOUND', '暂存版本不存在');
        await authorizeVersion(mysql, userId, version, transaction);
        const entry = await versionFiles.findOne({
          where: { versionId, pathHash: sha(entryPath), kind: 'source' },
          transaction,
          lock: transaction.LOCK.UPDATE,
        });
        if (entry?.path !== entryPath)
          throw new SessionError(422, 'INVALID_ENTRY', '版本中不存在该源码入口');
        const revision = await runtimeRevision(version.target);
        const existingRows = await findOrderedRows(previews, 'previewId', {
          where: { versionId, status: { [Op.in]: ['queued', 'building', 'ready'] } },
          order: [['createdAt', 'DESC']],
          transaction,
          lock: transaction.LOCK.UPDATE,
        });
        const existing = existingRows.find(
          (item) =>
            (item.buildManifest as Manifest)?.entryPath === entryPath &&
            item.runtimeRevision === revision,
        );
        if (existing) return summary(existing);
        const row = await previews.create(
          {
            previewId: randomUUID(),
            versionId,
            sessionId: null,
            fileRevision: version.sourceFileRevision,
            manifestHash: version.manifestHash,
            configSnapshot: version.configSnapshot,
            resourceRevisionId: version.resourceRevisionId,
            runtimeRevision: revision,
            status: 'queued',
            leaseOwner: null,
            leaseExpiresAt: null,
            buildManifest: { target: version.target, entryPath },
            error: null,
          },
          { transaction },
        );
        return summary(row);
      });
    },
    /** 只读查找当前版本/入口/运行修订的已有预览，不加写锁、不入队或触发构建。 */
    async existing(userId: string, versionId: string, entryPath: string) {
      requireIdentifier(userId);
      requireIdentifier(versionId);
      try {
        if (assertArtifactPath(entryPath) !== entryPath || !/\.(?:tsx|jsx)$/i.test(entryPath))
          throw new Error();
      } catch {
        throw new SessionError(422, 'INVALID_ENTRY', '请选择实际的 TSX 或 JSX 页面入口');
      }
      const version = await versions.findOne({ where: { versionId, status: 'ready' } });
      if (!version?.archiveObject || !version.target)
        throw new SessionError(404, 'VERSION_NOT_FOUND', '暂存版本不存在');
      await authorizeVersion(mysql, userId, version);
      const entry = await versionFiles.findOne({
        where: { versionId, pathHash: sha(entryPath), kind: 'source' },
      });
      if (entry?.path !== entryPath)
        throw new SessionError(422, 'INVALID_ENTRY', '版本中不存在该源码入口');
      const rows = await findOrderedRows(previews, 'previewId', {
        where: {
          versionId,
          runtimeRevision: await runtimeRevision(version.target),
          status: { [Op.in]: ['queued', 'building', 'ready'] },
        },
        order: [['createdAt', 'DESC']],
      });
      const row = rows.find((item) => (item.buildManifest as Manifest)?.entryPath === entryPath);
      return row ? summary(row) : null;
    },
    /** 构建状态读取面向所有登录用户，不返回其他用户的私有会话信息。 */
    async get(userId: string, previewId: string) {
      requireIdentifier(userId);
      const row = await find(previewId, undefined, false);
      await authorize(userId, row);
      return visible(row);
    },
    /** 显式恢复同一不可变会话预览；不切换当前源码，不修改共享构建状态。 */
    async recoverLocal(userId: string, previewId: string, mode: 'manual' | 'recover' = 'recover') {
      requireIdentifier(userId);
      const row = await find(previewId, undefined, false);
      await authorize(userId, row);
      if (
        mode === 'manual' &&
        (!row.sessionId ||
          row.status !== 'ready' ||
          row.runtimeRevision !== (await runtimeRevision((row.buildManifest as Manifest).target)))
      )
        throw new SessionError(409, 'PREVIEW_NOT_READY', '此预览无法恢复');
      const localRebuild =
        !!row.sessionId &&
        row.status === 'ready' &&
        !(await cacheAvailable(row)) &&
        !!rebuild(row, mode === 'manual' ? true : 'recover');
      return { current: await visible(row), localRebuild };
    },
    /** 仅按用户显式请求解析当前会话的冻结预览，不申请新票据或触发编译。 */
    async scenes(actor: string, previewId: string) {
      requireIdentifier(actor);
      const row = await find(previewId);
      await authorize(actor, row);
      if (!row.sessionId || row.status !== 'ready')
        throw new SessionError(409, 'PREVIEW_NOT_READY', '会话预览尚未就绪');
      const { entryPath, snapshot } = row.buildManifest as Manifest;
      const scope = sha(JSON.stringify([actor, row.sessionId, entryPath]));
      const scenes = await discoverPreviewScenes(
        entryPath,
        snapshot ?? [],
        async (file) =>
          (await hydratePreviewSnapshot(mysql, [file], `session:${row.sessionId}`))[0].content,
      );
      return { scope, ...scenes };
    },
    /** 作品链接持久复用；私有短票据保存摘要并绑定用户，读取时重新验证访问权。 */
    async ticket(userId: string, previewId: string) {
      requireIdentifier(userId);
      const initial = await find(previewId, undefined, false);
      const publicVersion = await authorize(userId, initial);
      if (!initial.sessionId && initial.versionId)
        await touchVersion(mysql, userId, initial.versionId);
      return mysql.transaction(async (transaction) => {
        const row = await find(previewId, transaction);
        if (row.status !== 'ready')
          throw new SessionError(409, 'PREVIEW_NOT_READY', '预览尚未构建完成');
        if (row.sessionId) await requireCache(row);
        const value = row.buildManifest as Manifest;
        if (publicVersion) {
          const token = value.publicToken ?? randomBytes(32).toString('hex');
          if (!value.publicToken)
            await row.update({ buildManifest: { ...value, publicToken: token } }, { transaction });
          return {
            url: `/${value.target === 'h5' ? 'H5_Preview' : 'RN_Preview'}/${previewId}/${token}/index.html`,
            expiresAt: null,
          };
        }
        const token = randomBytes(32).toString('hex'),
          expiresAt = Date.now() + 300000;
        const tickets = (value.tickets ?? []).filter((ticket) => ticket.expiresAt > Date.now());
        if (tickets.length >= 1024)
          throw new SessionError(429, 'PREVIEW_TICKET_LIMIT', '当前预览访问较多，请稍后重试');
        await row.update(
          {
            buildManifest: {
              ...value,
              tickets: [...tickets, { hash: sha(token), expiresAt, ownerUserId: userId }],
            },
          },
          { transaction },
        );
        return {
          url: `/${value.target === 'h5' ? 'H5_Preview' : 'RN_Preview'}/${previewId}/${token}/index.html`,
          expiresAt: new Date(expiresAt).toISOString(),
        };
      });
    },
    /** 读取已登记资产；票据不具备其他预览、源码或API读取能力。 */
    async asset(target: 'h5' | 'rn', previewId: string, token: string, path: string) {
      if (!/^[a-f0-9]{64}$/.test(token))
        throw new SessionError(404, 'PREVIEW_NOT_FOUND', '预览资源不存在');
      const row = await find(previewId, undefined, false),
        manifest = row.buildManifest as Manifest;
      const version = row.sessionId ? undefined : await previewVersion(row);
      const publicVersion = !!version && !automaticVersion(version);
      const ticket = manifest.tickets?.find(
        (ticket) => ticket.hash === sha(token) && (publicVersion || ticket.expiresAt > Date.now()),
      );
      const permanent = publicVersion && manifest.publicToken === token;
      if (
        row.status !== 'ready' ||
        manifest.target !== target ||
        (!ticket && !permanent) ||
        (!publicVersion && !ticket?.ownerUserId)
      )
        throw new SessionError(404, 'PREVIEW_NOT_FOUND', '预览链接已失效，请刷新预览');
      if (version && !publicVersion) await authorizeVersion(mysql, ticket!.ownerUserId!, version);
      if (row.sessionId) {
        await authorize(ticket!.ownerUserId!, row);
        await requireCache(row);
        try {
          return await cache.read(cacheKey(row), path);
        } catch (error) {
          if (error instanceof Error && error.message === 'CACHE_FILE_NOT_FOUND')
            throw new SessionError(404, 'PREVIEW_FILE_NOT_FOUND', '预览资源不存在');
          throw cacheMiss(row);
        }
      }
      const file = manifest.files?.find((file) => file.path === path);
      if (!file) throw new SessionError(404, 'PREVIEW_FILE_NOT_FOUND', '预览资源不存在');
      let content: Buffer;
      try {
        content = await options.binary().downloadFile(file.object!);
        if (content.length !== file.size || sha(content) !== file.sha256) throw new Error();
      } catch {
        throw new SessionError(503, 'PREVIEW_READ_FAILED', '预览资源读取失败');
      }
      if (!publicVersion) {
        if (ticket!.expiresAt <= Date.now())
          throw new SessionError(404, 'PREVIEW_NOT_FOUND', '预览链接已失效，请刷新预览');
        await authorizeVersion(mysql, ticket!.ownerUserId!, await previewVersion(row));
      }
      return { content, mimeType: file.mimeType };
    },
    /** 数据库领取防止同一个构建被多实例重复执行，失效租约结算失败不重放。 */
    async work(signal: AbortSignal) {
      const owner = randomUUID();
      const row = await mysql.transaction(async (transaction) => {
        const expired = await previews.findAll({
          attributes: ['id', 'previewId', 'sessionId'],
          where: { status: 'building', leaseExpiresAt: { [Op.lt]: new Date() } },
          transaction,
          lock: transaction.LOCK.UPDATE,
        });
        for (const item of expired) {
          await item.update(
            {
              status: 'failed',
              leaseOwner: null,
              leaseExpiresAt: null,
              error: { reason: 'BUILD_INTERRUPTED', phase: 'lease_expired' },
            },
            { transaction },
          );
          changed(item, transaction);
        }
        const candidates = await previews.findAll({
          attributes: ['id', 'previewId', 'sessionId'],
          where: { status: 'queued' },
          order: [
            ['createdAt', 'ASC'],
            ['previewId', 'ASC'],
          ],
          transaction,
          lock: transaction.LOCK.UPDATE,
        });
        const active = await previews.findAll({
          attributes: claimAttributes,
          where: { status: 'building' },
          transaction,
          lock: transaction.LOCK.UPDATE,
        });
        let next: D2cPreview | undefined;
        for (const candidate of candidates) {
          if (
            candidate.sessionId &&
            active.some((item) => item.sessionId === candidate.sessionId)
          ) {
            const metadata = await previews.findOne({
              where: { previewId: candidate.previewId },
              attributes: claimAttributes,
              transaction,
              lock: transaction.LOCK.UPDATE,
            });
            if (
              active.some(
                (item) =>
                  item.sessionId === candidate.sessionId &&
                  (item.buildManifest as Manifest).entryPath ===
                    (metadata?.buildManifest as Manifest)?.entryPath,
              )
            )
              continue;
          }
          next = candidate;
          break;
        }
        if (!next) return null;
        const selected = await find(next.previewId!, transaction);
        await selected.update(
          { status: 'building', leaseOwner: owner, leaseExpiresAt: new Date(Date.now() + 300000) },
          { transaction },
        );
        changed(selected, transaction);
        return selected;
      });
      if (!row) return false;
      const previewId = row.previewId!;
      const controller = new AbortController();
      const trace = buildTrace(row, 'worker', options.timing);
      let interruption = 'worker_shutdown';
      let outcome = 'ready';
      let abortReason = 'BUILD_INTERRUPTED';
      const stop = () => controller.abort();
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
      const timeout = setTimeout(() => {
        if (controller.signal.aborted) return;
        abortReason = 'BUILD_TIMEOUT';
        stop();
      }, 120000);
      /** 续租和结算只读取租约与状态，避免反复加载源码。 */
      async function settle(values: Record<string, unknown>) {
        return mysql.transaction(async (transaction) => {
          const current = await previews.findOne({
            where: { previewId },
            attributes: ['id', 'previewId', 'sessionId', 'status', 'leaseOwner'],
            transaction,
            lock: transaction.LOCK.UPDATE,
          });
          if (current?.status !== 'building' || current.leaseOwner !== owner)
            throw new Error('LEASE_LOST');
          await current.update(values, { transaction });
          if (values.status) changed(current, transaction);
        });
      }
      let heartbeat: Promise<void> | undefined;
      let missedHeartbeat = false;
      const timer = setInterval(() => {
        if (heartbeat || controller.signal.aborted) return;
        heartbeat = settle({ leaseExpiresAt: new Date(Date.now() + 300000) })
          .then(() => {
            missedHeartbeat = false;
          })
          .catch((error) => {
            if (controller.signal.aborted) return;
            const lost = error instanceof Error && error.message === 'LEASE_LOST';
            // 5 分钟租期覆盖 120 秒构建。允许一次瞬时故障，明确失权立即停止。
            if (!lost && !missedHeartbeat) {
              missedHeartbeat = true;
              trace.metrics.heartbeatMisses = (trace.metrics.heartbeatMisses ?? 0) + 1;
              return;
            }
            interruption = lost ? 'lease_lost' : 'heartbeat_failed';
            stop();
          })
          .finally(() => {
            heartbeat = undefined;
          });
      }, 30000);
      timer.unref();
      let phase = 'input';
      try {
        const manifest = row.buildManifest as Manifest;
        // A newer snapshot may already be queued when the preceding build first
        // reports its missing dependency. Recheck that evidence before compiling.
        if (row.sessionId && !manifest.dependencyRetry) {
          controller.signal.throwIfAborted();
          const history = await findOrderedRows(previews, 'previewId', {
            where: { sessionId: row.sessionId, runtimeRevision: row.runtimeRevision },
            attributes: headAttributes,
            order: [
              ['fileRevision', 'DESC'],
              ['createdAt', 'DESC'],
              ['id', 'DESC'],
            ],
          });
          const blocked = await dependencyFailure(
            history.find(
              (item) =>
                item.previewId !== row.previewId &&
                (item.buildManifest as Manifest).entryPath === manifest.entryPath &&
                item.error?.reason !== 'PREVIEW_SUPERSEDED',
            ),
            {
              target: manifest.target,
              configSnapshot: row.configSnapshot!,
              resourceRevisionId: row.resourceRevisionId!,
              snapshot: manifest.snapshot ?? [],
              entryPath: manifest.entryPath,
            },
          );
          controller.signal.throwIfAborted();
          if (blocked) {
            outcome = 'dependency_blocked';
            await settle({
              status: 'failed',
              leaseOwner: null,
              leaseExpiresAt: null,
              error: { ...blocked.error, dependencyPreviewId: blocked.previewId },
            });
            return true;
          }
        }
        const built = await build(
          row,
          controller.signal,
          (stage) => {
            phase = stage;
            trace.change(stage);
          },
          trace.metrics,
        );
        controller.signal.throwIfAborted();
        phase = 'output';
        trace.change(phase);
        validateBuilt(built);
        if (row.sessionId) {
          phase = 'cache';
          trace.change(phase);
          await cache.write(cacheKey(row), built);
        }
        phase = row.sessionId ? 'cache' : 'upload';
        trace.change(phase);
        const frozenVersion =
          row.versionId && built.some((file) => file.mimeType.startsWith('image/'))
            ? await versions.findOne({ where: { versionId: row.versionId } })
            : null;
        const output: NonNullable<Manifest['files']> = [];
        for (const file of built) {
          controller.signal.throwIfAborted();
          const object = row.sessionId
            ? undefined
            : await options.binary().uploadFile({
                content: file.content,
                fileName:
                  frozenVersion && file.mimeType.startsWith('image/')
                    ? `${taskImageDirectory(frozenVersion)}/preview/${file.path}`
                    : `preview-${row.previewId}-${randomUUID()}.${file.path.split('.').at(-1)}`,
                contentType: file.mimeType.split(';', 1)[0].trim(),
                renameOnConflict: file.mimeType.startsWith('image/'),
              });
          if (
            object &&
            (object.size !== file.content.length || object.sha256 !== sha(file.content))
          )
            throw new Error('UPLOAD_RECEIPT');
          if (object && row.versionId) await registerVersionObject(mysql, row.versionId, object);
          output.push({
            path: file.path,
            mimeType: file.mimeType,
            size: file.content.length,
            sha256: sha(file.content),
            ...(object ? { object } : {}),
          });
        }
        controller.signal.throwIfAborted();
        phase = 'publish';
        trace.change(phase);
        await settle({
          status: 'ready',
          leaseOwner: null,
          leaseExpiresAt: null,
          error: null,
          buildManifest: { ...manifest, files: output, tickets: [] },
        });
      } catch (error) {
        const reason = controller.signal.aborted
          ? abortReason
          : error instanceof Error && /^[A-Z_]{1,64}$/.test(error.message)
            ? error.message
            : 'BUILD_FAILED';
        outcome = reason;
        options.report?.(phase, reason, {
          ...(reason === 'BUILD_INTERRUPTED'
            ? { interruption }
            : reason === 'PREVIEW_BUILD_CANCELLED'
              ? { interruption: 'runner_cancelled' }
              : {}),
          previewId: row.previewId,
          sessionId: row.sessionId,
          ...previewFailureDetails(error),
        });
        if (error instanceof PreviewBuildError && error.cleanupFailed)
          options.report?.('cleanup', 'PREVIEW_CLEANUP_FAILED');
        await settle({
          status: 'failed',
          leaseOwner: null,
          leaseExpiresAt: null,
          error: {
            phase,
            reason,
            ...(error instanceof PreviewBuildError && error.cleanupFailed
              ? { cleanupFailed: true }
              : {}),
            ...(error instanceof PreviewBuildError && error.diagnostic
              ? { diagnostic: previewDiagnostic(error.diagnostic) }
              : {}),
          },
        }).catch(() => undefined);
      } finally {
        clearTimeout(timeout);
        clearInterval(timer);
        trace.finish(outcome);
        signal.removeEventListener('abort', stop);
        await heartbeat;
      }
      return true;
    },
    /** 后台领取异常使用固定诊断上报，不输出 SQL、快照或数据库连接信息。 */
    reportWorkerFailure(error: unknown) {
      const code = (error as { original?: { code?: unknown } } | null)?.original?.code;
      try {
        options.report?.('claim', 'PREVIEW_CLAIM_FAILED', {
          ...(typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? { causeCode: code } : {}),
        });
      } catch {
        /* 诊断上报失败不阻断后续领取。 */
      }
    },
  };
}
export type PreviewService = ReturnType<typeof createPreviewService>;

/** 本地只持有执行取消句柄；排队与构建状态都以MySQL为准。 */
export function startPreviewWorker(service: PreviewService) {
  const controller = new AbortController();
  let running: Promise<unknown> | undefined;
  const tick = () => {
    if (!running && !controller.signal.aborted)
      running = service
        .work(controller.signal)
        .catch((error) => service.reportWorkerFailure(error))
        .finally(() => {
          running = undefined;
        });
  };
  let cleaning: Promise<unknown> | undefined;
  /** 容量写入时强制检查，定期扫描同时回收无新写入时的过期结果。 */
  const clean = () => {
    cleaning ??= service
      .cleanup()
      .catch(() => undefined)
      .finally(() => {
        cleaning = undefined;
      });
  };
  const cleanupTimer = setInterval(clean, 60000);
  cleanupTimer.unref();
  clean();
  const timer = setInterval(tick, 1000);
  timer.unref();
  tick();
  return {
    async close() {
      clearInterval(timer);
      clearInterval(cleanupTimer);
      controller.abort();
      await running;
      await service.close();
      await cleaning;
    },
  };
}
