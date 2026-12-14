import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Sequelize, Transaction } from 'sequelize';
import type { D2cVersion } from '@/models/D2cVersion';
import type { D2cVersionFile } from '@/models/D2cVersionFile';
import type { D2cPreview } from '@/models/D2cPreview';
import type { StorageFileClient } from '@/hooks/tools/storage';
import { fontFacesSchema, type FontFace } from '@/config/fontFaces';
import { ownedSession, requireIdentifier } from '../session/access';
import { appendSessionEvent } from '../session/service';
import { attachmentMaxBytes, inspectAttachmentImage } from '../session/attachments';
import { runPreviewCapture } from '../preview/capture';
import type { PreviewService } from '../preview/service';
import { defaultPreviewEntry, participates } from '../preview/sourcePaths';
import { assertArtifactPath } from '../utils/paths';
import { findOrderedRows } from '../utils/orderedRead';
import { taskImageDirectory } from '../utils/imageObjectName';
import { assertVersionAvailable, registerVersionObject } from './retention';

const TIMEOUT = 180_000;
const LEASE = TIMEOUT + 30_000;
const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/** 运行截图单独保存状态，不修改版本输入；内部定位永不进入公开摘要。 */
export type RuntimeCapture = Record<string, unknown> & {
  status: 'pending' | 'ready' | 'failed';
};

/** 只公开已就绪图片的受权地址与状态，不泄露对象存储或领取信息。 */
export function versionCaptureSummary(row: Pick<D2cVersion, 'versionId' | 'configSnapshot'>) {
  const capture = row.configSnapshot?.runtimeCapture as RuntimeCapture | undefined;
  const status = ['pending', 'ready', 'failed'].includes(String(capture?.status))
    ? capture!.status
    : null;
  return {
    captureStatus: status,
    coverUrl:
      status === 'ready' ? `/api/d2c/versions/${encodeURIComponent(row.versionId!)}/capture` : null,
    coverKind: status === 'ready' ? ('runtime' as const) : null,
  };
}

/** 截图元数据不参与冻结输入比较，其他配置必须完整保持。 */
function snapshot(value: D2cVersion['configSnapshot']) {
  const result = clone(value ?? {});
  delete result.runtimeCapture;
  delete result.retention;
  return JSON.stringify(result);
}

/** 固定失败码；禁止把 Node 异常、上游地址或凭据保存为原因。 */
class CaptureFailure extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** 单键版本 SQL 租约跨实例领取；构建、截图和上传不持有数据库事务。 */
export function createVersionCaptureService(
  mysql: Sequelize,
  options: {
    previews: () => Promise<PreviewService>;
    binary: () => Pick<StorageFileClient, 'uploadFile' | 'downloadFile'>;
    notify?: (sessionId: string, seq: number) => void;
    readFontFaces?: () => readonly FontFace[];
    capture?: typeof runPreviewCapture;
    clock?: () => number;
  },
) {
  const versions = mysql.models.D2cVersion as typeof D2cVersion;
  const files = mysql.models.D2cVersionFile as typeof D2cVersionFile;
  const previews = mysql.models.D2cPreview as typeof D2cPreview;
  const now = options.clock ?? Date.now;

  /** 始终按工作区→会话→版本锁序检查当前权限与来源，迁移或删除不能发布。 */
  async function owned(userId: string, sessionId: string, versionId: string, tx: Transaction) {
    const { session } = await ownedSession(mysql, userId, sessionId, tx);
    const row = await versions.findOne({
      where: { versionId, sessionId, workspaceId: session.workspaceId, status: 'ready' },
      transaction: tx,
      lock: tx.LOCK.UPDATE,
    });
    return { row, session };
  }

  /** 时间线与截图状态同事务提交；通知异常不回滚已经保存的截图。 */
  async function changed(
    session: Awaited<ReturnType<typeof owned>>['session'],
    version: D2cVersion,
    tx: Transaction,
  ) {
    const seq = await appendSessionEvent(mysql, session, tx, {
      kind: 'version_changed',
      displayPayload: {
        versionId: version.versionId,
        name: version.name ?? '',
        status: version.status,
      },
    });
    tx.afterCommit(() => {
      try {
        options.notify?.(session.sessionId!, seq);
      } catch {
        // SSE 补读可以恢复通知。
      }
    });
  }

  return {
    /** 可重复调度；未过期领取与 ready 直接跳过，过期领取以新 attempt 防止旧实例发布。 */
    async capture(userId: string, sessionId: string, versionId: string, signal?: AbortSignal) {
      requireIdentifier(userId);
      requireIdentifier(sessionId);
      requireIdentifier(versionId);
      const attemptId = randomUUID();
      const baseline = await mysql.transaction(async (tx) => {
        const { row } = await owned(userId, sessionId, versionId, tx);
        if (!row?.archiveObject) return null;
        assertVersionAvailable(row, now());
        const state = row.configSnapshot?.runtimeCapture as RuntimeCapture | undefined;
        if (state?.status === 'ready') return null;
        if (state?.status === 'pending' && Number(state.leaseUntil) > now()) return null;
        const input = {
          manifestHash: row.manifestHash,
          config: snapshot(row.configSnapshot),
          sourceFileRevision: row.sourceFileRevision,
          target: row.target,
          workspaceId: row.workspaceId,
          imageDirectory: taskImageDirectory(row),
        };
        await row.update(
          {
            configSnapshot: {
              ...clone(row.configSnapshot ?? {}),
              runtimeCapture: { status: 'pending', attemptId, leaseUntil: now() + LEASE },
            },
          },
          { transaction: tx },
        );
        return input;
      });
      if (!baseline) return;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TIMEOUT);
      const cancel = () => controller.abort();
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) controller.abort();
      const deadline = now() + TIMEOUT;
      /** 所有外部等待都有共同截止时间；迟到结果仍不能写回。 */
      async function bounded<T>(work: () => Promise<T>): Promise<T> {
        if (controller.signal.aborted || now() >= deadline)
          throw new CaptureFailure(signal?.aborted ? 'CAPTURE_CANCELLED' : 'CAPTURE_TIMEOUT');
        let abort!: () => void;
        const stopped = new Promise<never>((_, reject) => {
          abort = () =>
            reject(new CaptureFailure(signal?.aborted ? 'CAPTURE_CANCELLED' : 'CAPTURE_TIMEOUT'));
          controller.signal.addEventListener('abort', abort, { once: true });
        });
        try {
          return await Promise.race([work(), stopped]);
        } finally {
          controller.signal.removeEventListener('abort', abort);
        }
      }
      async function frozen() {
        const rows = await findOrderedRows(files, 'pathHash', {
          where: { versionId },
          order: [['pathHash', 'ASC']],
        });
        for (const file of rows) {
          if (
            !file.path ||
            assertArtifactPath(file.path) !== file.path ||
            file.pathHash !== sha(file.path) ||
            !['source', 'asset', 'attachment'].includes(file.kind ?? '') ||
            !Number.isSafeInteger(file.size) ||
            file.size! < 0 ||
            !/^[a-f0-9]{64}$/.test(file.sha256 ?? '')
          )
            throw new CaptureFailure('CAPTURE_SNAPSHOT_INVALID');
        }
        const hash = sha(
          JSON.stringify(
            [...rows]
              .sort((a, b) => (a.path! < b.path! ? -1 : a.path! > b.path! ? 1 : 0))
              .map((file) => [file.path, file.kind, file.size, file.sha256]),
          ),
        );
        if (hash !== baseline!.manifestHash) throw new CaptureFailure('CAPTURE_SNAPSHOT_CHANGED');
        return rows;
      }
      /** 发布与失败都要复查领取权；输入变化只发布固定失败码，不污染新快照。 */
      async function finish(value: RuntimeCapture) {
        await mysql.transaction(async (tx) => {
          const { row, session } = await owned(userId, sessionId, versionId, tx);
          const state = row?.configSnapshot?.runtimeCapture as RuntimeCapture | undefined;
          if (!row || state?.attemptId !== attemptId || Number(state.leaseUntil) <= now()) return;
          if (value.status === 'ready') assertVersionAvailable(row, now());
          if (
            row.workspaceId !== baseline!.workspaceId ||
            row.manifestHash !== baseline!.manifestHash ||
            row.sourceFileRevision !== baseline!.sourceFileRevision ||
            row.target !== baseline!.target ||
            snapshot(row.configSnapshot) !== baseline!.config
          )
            value = { status: 'failed', reason: 'CAPTURE_SNAPSHOT_CHANGED' };
          if (value.status === 'ready' && (controller.signal.aborted || now() >= deadline))
            value = {
              status: 'failed',
              reason: signal?.aborted ? 'CAPTURE_CANCELLED' : 'CAPTURE_TIMEOUT',
            };
          await row.update(
            {
              configSnapshot: { ...clone(row.configSnapshot ?? {}), runtimeCapture: clone(value) },
            },
            { transaction: tx },
          );
          await changed(session, row, tx);
        });
      }
      let phase = 'CAPTURE_PREVIEW_FAILED';
      try {
        const rows = await bounded(frozen);
        const entryPath = defaultPreviewEntry(
          rows
            .filter(
              (file) =>
                file.kind === 'source' && participates(file) && /\.[jt]sx$/i.test(file.path!),
            )
            .map((file) => file.path!),
        );
        if (!entryPath) throw new CaptureFailure('CAPTURE_ENTRY_UNAVAILABLE');
        const service = await bounded(options.previews);
        let preview: { previewId: string; status: string } = await bounded(() =>
          service.create(userId, versionId, entryPath),
        );
        for (;;) {
          if (preview.status === 'ready') break;
          if (preview.status === 'failed') throw new CaptureFailure('CAPTURE_BUILD_FAILED');
          await bounded(() => delay(500, undefined, { signal: controller.signal }));
          preview = await bounded(() => service.get(userId, preview.previewId));
        }
        const record = await bounded(() =>
          previews.findOne({ where: { previewId: preview.previewId } }),
        );
        if (
          !record ||
          record.sessionId ||
          record.versionId !== versionId ||
          record.manifestHash !== baseline.manifestHash ||
          record.fileRevision !== baseline.sourceFileRevision ||
          snapshot(record.configSnapshot) !== baseline.config
        )
          throw new CaptureFailure('CAPTURE_SNAPSHOT_CHANGED');
        const bundle = await bounded(() => service.captureInputs(userId, preview.previewId));
        if (
          bundle.entryPath !== entryPath ||
          bundle.target !== baseline.target ||
          bundle.fileRevision !== baseline.sourceFileRevision
        )
          throw new CaptureFailure('CAPTURE_SNAPSHOT_CHANGED');
        phase = 'CAPTURE_RENDER_FAILED';
        const image = await bounded(() =>
          (options.capture ?? runPreviewCapture)({
            files: bundle.files,
            target: bundle.target,
            width: 375,
            signal: controller.signal,
            fontFaces: fontFacesSchema.parse(options.readFontFaces?.() ?? []),
          }),
        );
        if (image.errors.length || image.missingAssets.length)
          throw new CaptureFailure('CAPTURE_RENDER_INCOMPLETE');
        const shape = inspectAttachmentImage(image.image);
        if (
          shape.mimeType !== 'image/png' ||
          shape.width !== 375 ||
          shape.width !== image.width ||
          shape.height !== image.height ||
          image.image.length > attachmentMaxBytes
        )
          throw new CaptureFailure('CAPTURE_IMAGE_INVALID');
        phase = 'CAPTURE_UPLOAD_FAILED';
        const binary = options.binary();
        const objectLocator = await bounded(async () => {
          const locator = await binary.uploadFile({
            content: image.image,
            contentType: 'image/png',
            fileName: `${baseline.imageDirectory}/封面.png`,
            renameOnConflict: true,
            webpRequired: true,
            signal: controller.signal,
          });
          // 即使截图已超时，迟到回执仍先登记，后续发布不得绕过根版本状态检查。
          await registerVersionObject(mysql, versionId, locator);
          return locator;
        });
        const stored = await bounded(() =>
          binary.downloadFile(objectLocator, {
            signal: controller.signal,
            maxBytes: attachmentMaxBytes,
          }),
        );
        const storedShape = inspectAttachmentImage(stored);
        if (
          stored.length > attachmentMaxBytes ||
          storedShape.mimeType !== 'image/png' ||
          storedShape.width !== shape.width ||
          storedShape.height !== shape.height ||
          objectLocator.size !== stored.length ||
          objectLocator.sha256 !== sha(stored) ||
          objectLocator.mimeType !== 'image/png'
        )
          throw new CaptureFailure('CAPTURE_IMAGE_INVALID');
        await bounded(frozen);
        await bounded(() =>
          finish({
            status: 'ready',
            objectLocator,
            size: stored.length,
            sha256: sha(stored),
            mimeType: 'image/png',
            width: shape.width,
            height: shape.height,
            entryPath,
            sourceFileRevision: baseline.sourceFileRevision,
          }),
        );
      } catch (error) {
        try {
          await finish({
            status: 'failed',
            reason: error instanceof CaptureFailure ? error.reason : phase,
          });
        } catch {
          // 删除、撤权或数据库不可用时不发布；租约过期后可安全重新领取。
        }
      } finally {
        clearTimeout(timer);
        controller.abort();
        signal?.removeEventListener('abort', cancel);
      }
    },
  };
}
