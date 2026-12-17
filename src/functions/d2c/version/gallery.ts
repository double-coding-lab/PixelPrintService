import { displayBytes, displayUrls, type DisplayLookup } from '../images/display';
import { automaticVersion, authorizeVersion, galleryVisibility } from './galleryAccess';
import { findOrderedRows } from '../utils/orderedRead';
import { createHash } from 'node:crypto';
import { Op, literal, type Sequelize } from 'sequelize';
import type { D2cVersion } from '@/models/D2cVersion';
import type { D2cVersionFile } from '@/models/D2cVersionFile';
import { PUBLIC_TEAM_ID } from '../../../shared/publicTeam';
import type { StorageFileClient } from '@/hooks/tools/storage';
import { ownedWorkspace, requireIdentifier, SessionError } from '../session/access';
import type { D2cSession } from '@/models/D2cSession';
import { assertArtifactPath } from '../utils/paths';
import { assetUrl } from '../utils/assetUrls';
import { normalizeUserId, requireTeamMember, sameUser, TeamError } from '../team/access';
import { contentModel, resolveTextContent } from '../content/runtime';
import { workCoverAttributes, workCoverPattern, workCoverUrl } from '../utils/workCover';
import { versionCaptureSummary } from './capture';
import { archiveMissingImageCount } from './archive';
import { attachmentMaxBytes, inspectAttachmentImage } from '../session/attachments';
import { hydrateVersionFiles } from './fileSnapshots';
import {
  assertVersionAvailable,
  touchVersion,
  versionAvailableWhere,
  createVersionRetentionService,
  versionRetention,
} from './retention';
import { ownedSession } from '../session/access';

export type GalleryScope = 'mine' | 'all' | 'team';

/** 公开投影只取展示字段，不返回配置、会话定位、内部报告或存储参数。 */
function metadata(row: D2cVersion, userId: string) {
  const state = row.validationSummary?.status;
  const missingImages = archiveMissingImageCount(row.configSnapshot);
  return {
    versionId: row.versionId,
    canDelete: sameUser(row.createdUserId, userId),
    name: row.name,
    target: row.target,
    createdUserId: row.createdUserId,
    creatorName: row.creatorName,
    createdAt: row.createdAt,
    status: 'ready' as const,
    sourceFileRevision: row.sourceFileRevision,
    retention: versionRetention(row),
    ...versionCaptureSummary(row),
    ...(missingImages ? { archiveMissingImages: missingImages } : {}),
    validationSummary: {
      status: ['passed', 'failed', 'stale', 'not_checked'].includes(String(state))
        ? state
        : 'not_checked',
    },
  };
}

/** 用户共享已暂存版本；手动版本独立读取，自动版本沿用来源会话权限。 */
export function createGalleryService(
  mysql: Sequelize,
  binary: () => Pick<StorageFileClient, 'downloadFile'>,
) {
  const versions = mysql.models.D2cVersion as typeof D2cVersion;
  const files = mysql.models.D2cVersionFile as typeof D2cVersionFile;

  /** 登录身份由外层 账号认证 提供，读取前核对版本就绪状态与当前访问权。 */
  async function ready(userId: string, versionId: string) {
    requireIdentifier(userId);
    requireIdentifier(versionId);
    const row = await versions.findOne({ where: { versionId } });
    if (!row) throw new SessionError(404, 'VERSION_NOT_FOUND', '暂存版本不存在');
    // 保持未就绪作品的既有隐藏契约；过期/删除墓碑单独返回明确的 410。
    if (
      row.status !== 'ready' &&
      !['VERSION_EXPIRED', 'VERSION_DELETED'].includes(String(row.error?.reason))
    )
      throw new SessionError(404, 'VERSION_NOT_FOUND', '暂存版本不存在');
    await authorizeVersion(mysql, userId, row);
    assertVersionAvailable(row);
    if (!row.archiveObject) throw new SessionError(404, 'VERSION_NOT_FOUND', '暂存版本不存在');
    return row;
  }

  /** 来源跳转复用工作区读权限，只查询存活会话的定位，不影响孤立版本读取。 */
  async function sourceSession(row: D2cVersion, userId: string) {
    if (!row.sessionId || !row.workspaceId) return null;
    try {
      requireIdentifier(row.sessionId);
      requireIdentifier(row.workspaceId);
      const session = await (mysql.models.D2cSession as typeof D2cSession).findOne({
        where: { sessionId: row.sessionId, workspaceId: row.workspaceId },
        attributes: ['sessionId', 'workspaceId'],
      });
      if (!session) return null;
      await ownedWorkspace(mysql, userId, row.workspaceId, undefined, 'read');
      return { sessionId: row.sessionId, workspaceId: row.workspaceId };
    } catch (error) {
      if (error instanceof SessionError && [404, 422].includes(error.statusCode)) return null;
      throw error;
    }
  }

  /** 检查冻结文件路径和摘要键，不允许内部文件混入共享资源。 */
  function fileMetadata(row: D2cVersionFile, guarded = false) {
    try {
      if (
        !row.path ||
        assertArtifactPath(row.path) !== row.path ||
        !row.pathHash ||
        createHash('sha256').update(row.path).digest('hex') !== row.pathHash ||
        !['source', 'asset', 'attachment'].includes(row.kind ?? '') ||
        !Number.isSafeInteger(row.size) ||
        row.size! < 0
      )
        throw new Error();
    } catch {
      throw new SessionError(503, 'VERSION_FILE_INVALID', '版本文件信息无效');
    }
    return {
      fileId: row.pathHash!,
      path: row.path!,
      kind: row.kind!,
      size: row.size!,
      mimeType: row.mimeType,
      revision: 1,
      url:
        row.kind !== 'source' && row.objectLocator
          ? guarded
            ? protectedAsset(row.versionId!, row.pathHash!)
            : assetUrl(row.objectLocator)
          : null,
    };
  }

  function protectedAsset(versionId: string, fileId: string) {
    return `/api/d2c/versions/${encodeURIComponent(versionId)}/assets/${fileId}`;
  }

  return {
    /** 团队范围按工作区归属筛选并保留软删工作区版本，不以版本操作者推断团队。 */
    async list(
      userId: string,
      scope: GalleryScope,
      page = 1,
      pageSize = 12,
      teamId?: string,
      lookup?: DisplayLookup,
    ) {
      requireIdentifier(userId);
      if (
        !['mine', 'all', 'team'].includes(scope) ||
        !Number.isSafeInteger(page) ||
        page < 1 ||
        page > 1000000 ||
        !Number.isSafeInteger(pageSize) ||
        pageSize < 1 ||
        pageSize > 50
      )
        throw new SessionError(422, 'INVALID_PAGE', '作品查询参数无效');
      if (scope === 'team') {
        if (teamId === undefined)
          throw new SessionError(422, 'TEAM_ID_REQUIRED', '请选择要查看的团队');
        try {
          await requireTeamMember(mysql, userId, teamId);
        } catch (error) {
          if (error instanceof TeamError)
            throw new SessionError(error.statusCode, error.reason, error.message);
          throw error;
        }
      }
      const replacements = {
        galleryViewer: normalizeUserId(userId),
        publicTeam: PUBLIC_TEAM_ID,
        galleryTeam: teamId ?? null,
      };
      const where = {
        status: 'ready',
        ...(scope === 'mine' ? { createdUserId: userId } : {}),
        [Op.and]: [
          galleryVisibility(),
          versionAvailableWhere(),
          ...(scope === 'team'
            ? [
                literal(
                  'EXISTS (SELECT 1 FROM d2c_workspace wt WHERE wt.workspaceId = D2cVersion.workspaceId AND wt.teamId = :galleryTeam)',
                ),
              ]
            : []),
        ],
      };
      const query = { where, replacements };
      const rows = await findOrderedRows(versions, 'versionId', {
        ...query,
        attributes: [
          'versionId',
          'clientRequestId',
          'name',
          'target',
          'createdUserId',
          'creatorName',
          'createdAt',
          'sourceFileRevision',
          'validationSummary',
          'configSnapshot',
        ],
        order: [
          ['createdAt', 'DESC'],
          ['versionId', 'DESC'],
        ],
        limit: pageSize,
        offset: (page - 1) * pageSize,
      });
      const coverFiles = rows.length
        ? await files.findAll({
            where: {
              versionId: { [Op.in]: rows.map((row) => row.versionId!) },
              kind: { [Op.in]: ['asset', 'attachment'] },
              path: { [Op.regexp]: workCoverPattern },
            },
            attributes: ['versionId', ...workCoverAttributes],
          })
        : [];
      // 一页只查询选中的直链封面，自动版本继续走私有资源路由。
      const covers = new Map(
        rows.map((row) => [
          row.versionId,
          versionCaptureSummary(row).coverUrl ??
            workCoverUrl(
              coverFiles.filter((file) => file.versionId === row.versionId),
              automaticVersion(row)
                ? (file) => protectedAsset(row.versionId!, file.pathHash!)
                : undefined,
            ),
        ]),
      );
      const urls = await displayUrls(
        coverFiles.filter((file) => {
          const selected = covers.get(file.versionId);
          return (
            selected &&
            !selected.startsWith('/') &&
            file.objectLocator &&
            assetUrl(file.objectLocator) === selected
          );
        }),
        lookup,
      );
      return {
        rows: rows.map((row) => {
          const runtime = versionCaptureSummary(row);
          const fallback = covers.get(row.versionId) ?? null;
          return {
            ...metadata(row, userId),
            coverUrl: runtime.coverUrl ?? fallback,
            ...(!runtime.coverUrl && fallback && urls.has(fallback)
              ? { webpUrl: urls.get(fallback) }
              : {}),
            coverKind: runtime.coverUrl ? 'runtime' : fallback ? 'design' : null,
          };
        }),
        total: await versions.count(query),
        page,
        pageSize,
      };
    },
    /** 冻结文件保持独立，只为有源会话权限的用户提供来源跳转定位。 */
    async get(userId: string, versionId: string, lookup?: DisplayLookup) {
      const row = await ready(userId, versionId);
      const rows = await findOrderedRows(files, 'pathHash', {
        where: { versionId },
        order: [['pathHash', 'ASC']],
      });
      const runtime = versionCaptureSummary(row);
      const fallback = workCoverUrl(
        rows,
        automaticVersion(row)
          ? (file) => protectedAsset(row.versionId!, file.pathHash!)
          : undefined,
      );
      const urls = await displayUrls(rows, automaticVersion(row) ? undefined : lookup);
      const used = await touchVersion(mysql, userId, versionId);
      return {
        ...metadata(used, userId),
        coverUrl: runtime.coverUrl ?? fallback,
        coverKind: runtime.coverUrl ? 'runtime' : fallback ? 'design' : null,
        sourceSession: await sourceSession(row, userId),
        files: rows
          .filter((file) => file.kind !== 'internal')
          .map((file) => {
            const info = fileMetadata(file, automaticVersion(row));
            const webpUrl = info.url && urls.get(info.url);
            return webpUrl ? { ...info, webpUrl } : info;
          }),
      };
    },
    /** 实际运行封面独立授权；校验冻结登记及真实 PNG，绝不回退到设计图。 */
    async capture(userId: string, versionId: string, display?: Parameters<typeof displayBytes>[1]) {
      const row = await ready(userId, versionId);
      const capture = row.configSnapshot?.runtimeCapture as Record<string, unknown> | undefined;
      if (capture?.status !== 'ready' || !capture.objectLocator)
        throw new SessionError(404, 'VERSION_CAPTURE_NOT_FOUND', '运行截图尚未就绪');
      try {
        if (
          capture.mimeType !== 'image/png' ||
          capture.width !== 375 ||
          capture.sourceFileRevision !== row.sourceFileRevision ||
          !Number.isSafeInteger(capture.size) ||
          Number(capture.size) <= 0 ||
          Number(capture.size) > attachmentMaxBytes ||
          !/^[a-f0-9]{64}$/.test(String(capture.sha256))
        )
          throw new Error();
        const webp = await displayBytes(capture, display);
        if (webp) {
          let valid = false;
          try {
            const shape = inspectAttachmentImage(webp);
            valid =
              shape.mimeType === 'image/webp' &&
              shape.width === capture.width &&
              shape.height === capture.height;
          } catch {
            /* 无效副本回退原图 */
          }
          if (valid) {
            const current = await ready(userId, versionId);
            if (JSON.stringify(current.configSnapshot?.runtimeCapture) !== JSON.stringify(capture))
              throw new Error();
            return { content: webp, mimeType: 'image/webp' as const };
          }
        }
        const content = await binary().downloadFile(capture.objectLocator, {
          maxBytes: attachmentMaxBytes,
        });
        const shape = inspectAttachmentImage(content);
        if (
          content.length !== capture.size ||
          createHash('sha256').update(content).digest('hex') !== capture.sha256 ||
          shape.mimeType !== 'image/png' ||
          shape.width !== capture.width ||
          shape.height !== capture.height
        )
          throw new Error();
        /** 下载期间删除版本或撤回权限后不得再发图。 */
        const current = await ready(userId, versionId);
        if (JSON.stringify(current.configSnapshot?.runtimeCapture) !== JSON.stringify(capture))
          throw new Error();
        return { content, mimeType: 'image/png' as const };
      } catch (error) {
        if (error instanceof SessionError && error.statusCode === 410) throw error;
        throw new SessionError(503, 'VERSION_CAPTURE_INVALID', '运行截图读取或校验失败');
      }
    },
    /** 删除只撤销根版本；有效依赖的 canonical 文件由保留服务继续保护。 */
    remove: createVersionRetentionService(mysql).remove,
    /** 显式进入/放大版本才调用；外部列表、封面加载和后台轮询均不调用。 */
    async use(userId: string, sessionId: string, versionId: string) {
      const row = await touchVersion(mysql, userId, versionId, { sessionId });
      return { versionId: row.versionId, used: true as const, retention: versionRetention(row) };
    },
    /** 私有 ZIP 路由的前置检查，不续期。 */
    async check(userId: string, versionId: string, sessionId?: string) {
      const row = await ready(userId, versionId);
      if (sessionId) {
        await ownedSession(mysql, userId, sessionId, undefined, 'read');
        if (row.sessionId !== sessionId)
          throw new SessionError(404, 'VERSION_NOT_FOUND', '暂存版本不存在');
      }
      return { versionId: row.versionId };
    },
    /** 源码只读展示，先校验冻结字节，不返回二进制定位和私有配置。 */
    async file(userId: string, versionId: string, pathHash: string) {
      const version = await ready(userId, versionId);
      if (!/^[a-f0-9]{64}$/.test(pathHash))
        throw new SessionError(422, 'INVALID_FILE', '文件标识无效');
      const row = await contentModel(mysql, files).findOne({ where: { versionId, pathHash } });
      if (!row || row.kind !== 'source')
        throw new SessionError(404, 'VERSION_FILE_NOT_FOUND', '源码文件不存在');
      const info = fileMetadata(row);
      let content: string | null;
      try {
        const [hydrated] = await hydrateVersionFiles(mysql, version, [row]);
        /** Frozen references retain the originating scope; authorization is on the version. */
        content = await resolveTextContent(mysql, hydrated);
        if (
          typeof content !== 'string' ||
          row.objectLocator !== null ||
          Buffer.byteLength(content) !== row.size ||
          createHash('sha256').update(content).digest('hex') !== row.sha256
        )
          throw new Error();
      } catch {
        throw new SessionError(503, 'VERSION_FILE_INVALID', '版本文件校验失败');
      }
      await touchVersion(mysql, userId, versionId);
      return { ...info, content };
    },
    /** 私有图片和附件通过受权路由读取，不把永久存储地址交给作品库。 */
    async asset(
      identity: string,
      versionId: string,
      pathHash: string,
      display?: Parameters<typeof displayBytes>[1],
    ) {
      const version = await ready(identity, versionId);
      if (!automaticVersion(version) || !/^[a-f0-9]{64}$/.test(pathHash))
        throw new SessionError(404, 'VERSION_FILE_NOT_FOUND', '版本资源不存在');
      const file = await files.findOne({
        where: { versionId, pathHash, kind: { [Op.in]: ['asset', 'attachment'] } },
      });
      if (!file?.objectLocator)
        throw new SessionError(404, 'VERSION_FILE_NOT_FOUND', '版本资源不存在');
      fileMetadata(file, true);
      const webp = await displayBytes(file, display);
      if (webp) {
        await ready(identity, versionId);
        return { content: webp, mimeType: 'image/webp' };
      }
      const content = await binary().downloadFile(file.objectLocator);
      if (
        content.length !== file.size ||
        createHash('sha256').update(content).digest('hex') !== file.sha256
      )
        throw new SessionError(503, 'VERSION_FILE_INVALID', '版本文件校验失败');
      // 图片可能由列表中的设计封面自动请求；明确查看通过 use POST 续期。
      await ready(identity, versionId);
      return {
        content,
        mimeType:
          file.mimeType && /^image\/(?:png|jpeg|webp|gif|avif)$/.test(file.mimeType)
            ? file.mimeType
            : 'application/octet-stream',
      };
    },
    /** 通过版本可见性检查后下载冻结 ZIP。 */
    async archive(userId: string, versionId: string) {
      const row = await ready(userId, versionId);
      try {
        const content = await binary().downloadFile(row.archiveObject!);
        if (
          content.length !== row.archiveObject!.size ||
          createHash('sha256').update(content).digest('hex') !== row.archiveObject!.sha256
        )
          throw new Error();
        await touchVersion(mysql, userId, versionId);
        const suffix = archiveMissingImageCount(row.configSnapshot) ? '-missing-images' : '';
        return { content, fileName: `pixelprint-${row.versionId}${suffix}.zip` };
      } catch (error) {
        if (error instanceof SessionError && error.statusCode === 410) throw error;
        throw new SessionError(503, 'VERSION_DOWNLOAD_FAILED', '版本包读取失败，请稍后重试');
      }
    },
  };
}
