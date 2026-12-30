import { hydrateVersionFiles } from '../version/fileSnapshots';
import { assertVersionAvailable, retainReferencedVersion } from '../version/retention';
import { deadlockTransaction } from '@/common/deadlockTransaction';
import { createHash, randomUUID } from 'node:crypto';
import { Op, type Transaction, type Sequelize, type CreationAttributes } from 'sequelize';
import type { D2cRuntimeConfig } from '@/config/d2c';
import { checkSelectedCredential, resolveModelOption } from '../credential/modelOptions';
import type { D2cSession } from '@/models/D2cSession';
import type { D2cWorkspace } from '@/models/D2cWorkspace';
import type { D2cCredential } from '@/models/D2cCredential';
import type { D2cFile } from '@/models/D2cFile';
import type { D2cTimeline } from '@/models/D2cTimeline';
import type { D2cMessageAttachment } from '@/models/D2cMessageAttachment';
import type { D2cVersion } from '@/models/D2cVersion';
import type { D2cVersionFile } from '@/models/D2cVersionFile';
import {
  contentModel,
  prepareTextContent,
  resolveTextContent,
  type PreparedText,
} from '../content/runtime';
import {
  ownedSession,
  ownedWorkspace,
  requireIdentifier,
  requireRevision,
  SessionError,
} from '../session/access';
import { displayPayload, figmaAddress } from '../session/service';
import { forkMessageInfo } from '../session/forkHistory';
import { attachmentSummary } from '../session/attachments';
import { sameUser } from '../team/access';
import { assertArtifactPath } from '../utils/paths';
import { findOrderedRows } from '../utils/orderedRead';
import { publishedSession, requireSharingIdentity } from './access';

export type ForkInput = {
  workspaceId: string;
  credentialId: string;
  modelId?: string;
  clientRequestId: string;
  name?: string;
  versionId?: string;
  beforeMessageId?: string;
};
export type ForkOptions = {
  readConfig?: () => D2cRuntimeConfig;
  readLimits?: () => { textFileBytes: number; filesPerSession: number };
  personalModelCredential?: (userId: string) => Promise<string>;
};
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

/** 固定命名空间的 UUIDv5 同时满足重试幂等和 Agent 检查点的 UUID 契约。 */
function forkSessionId(parts: string[]) {
  const digest = createHash('sha1')
    .update(Buffer.from('503f72c1ec8544129bdab9757a19bbdf', 'hex'))
    .update(JSON.stringify(parts))
    .digest();
  digest[6] = (digest[6]! & 0x0f) | 0x50;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** 公开产物与广场文件树采用同一受控路径范围；固定包、缓存和内部文件不进入分支。 */
function artifact(file: Pick<D2cFile, 'kind' | 'path'>) {
  try {
    return (
      ['source', 'asset', 'attachment'].includes(file.kind!) &&
      typeof file.path === 'string' &&
      !file.path.endsWith('/') &&
      Buffer.byteLength(file.path) <= 1024 &&
      assertArtifactPath(file.path) === file.path
    );
  } catch {
    return false;
  }
}
function summary(session: D2cSession) {
  return {
    workspaceId: session.workspaceId!,
    sessionId: session.sessionId!,
    name: session.name,
    target: session.target,
    fileRevision: session.fileRevision,
    timelineSeq: session.timelineSeq,
    activeRunId: session.activeRunId,
    validationState: session.validationState,
  };
}

/** 设计地址仅从已公开正文提取，源会话的私有元数据与配置不复制。 */
function publicFigma(messages: Array<{ text: string }>) {
  for (const message of messages)
    for (const match of message.text.matchAll(/https:\/\/(?:www\.)?figma\.com\/[^\s<>"')]+/g)) {
      try {
        const url = new URL(match[0]);
        if (
          !url.username &&
          !url.password &&
          !url.port &&
          !url.hash &&
          url.href.length <= 2048 &&
          ![...url.searchParams.keys()].some((key) => /token|auth|secret|key/i.test(key))
        )
          return url.href;
      } catch {
        /* 正文中的非URL片段不是会话设计元数据。 */
      }
    }
  return null;
}

export async function forkPublishedSession(
  mysql: Sequelize,
  userId: string,
  shareId: string,
  input: ForkInput,
  options: ForkOptions = {},
  creatorName?: string,
) {
  return forkSession(mysql, userId, { shareId }, input, options, creatorName);
}

/** 两种入口共用复制流程。只有分享入口按发布令牌授权。 */
export async function forkSession(
  mysql: Sequelize,
  userId: string,
  from: { shareId: string } | { sessionId: string },
  input: ForkInput,
  options: ForkOptions = {},
  creatorName?: string,
) {
  requireSharingIdentity(userId);
  requireIdentifier(input.workspaceId);
  requireIdentifier(input.credentialId);
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      input.clientRequestId,
    )
  )
    throw new SessionError(422, 'INVALID_INPUT', '创建请求标识无效');
  const sessions = mysql.models.D2cSession as typeof D2cSession;
  const workspaces = mysql.models.D2cWorkspace as typeof D2cWorkspace;
  const credentials = mysql.models.D2cCredential as typeof D2cCredential;
  const files = mysql.models.D2cFile as typeof D2cFile;
  const timeline = mysql.models.D2cTimeline as typeof D2cTimeline;
  const attachments = mysql.models.D2cMessageAttachment as typeof D2cMessageAttachment;
  const direct = 'sessionId' in from;
  if (input.versionId && input.beforeMessageId)
    throw new SessionError(422, 'INVALID_INPUT', '只能选择一个分支起点');
  if ((input.versionId || input.beforeMessageId) && !direct)
    throw new SessionError(422, 'INVALID_INPUT', '历史版本分支须从原会话创建');
  if (input.versionId) requireIdentifier(input.versionId);
  if (input.beforeMessageId) requireIdentifier(input.beforeMessageId);
  /** 原消息只作为新会话草稿，不作为已执行历史重新提交。 */
  async function draftEntry(transaction?: Transaction) {
    if (!input.beforeMessageId || !direct) return undefined;
    const entry = await timeline.findOne({
      where: {
        sessionId: from.sessionId,
        messageId: input.beforeMessageId,
        kind: 'message',
        completed: true,
      },
      transaction,
    });
    if (entry?.displayPayload?.role !== 'user' || typeof entry.displayPayload.text !== 'string')
      throw new SessionError(404, 'MESSAGE_NOT_FOUND', '原消息不存在或不可创建分支');
    return entry;
  }
  const workspace = await ownedWorkspace(mysql, userId, input.workspaceId);
  // 会话分支沿用工作区写权限，广场另限目标创建者。事务内复核归属，防止准备期间可见范围变化。
  const destinationTeamId = workspace.teamId || null;
  if (!direct && !sameUser(workspace.createdUserId, userId))
    throw new SessionError(403, 'OWNED_WORKSPACE_REQUIRED', '请选择由你创建的工作区');
  if (workspace.status !== 'ready' || !workspace.activeResourceRevisionId)
    throw new SessionError(409, 'WORKSPACE_NOT_READY', '工作区尚未就绪');
  function readSource(transaction?: Transaction) {
    return direct
      ? ownedSession(mysql, userId, from.sessionId, transaction, transaction ? 'write' : 'read')
      : publishedSession(mysql, userId, from.shareId, transaction);
  }
  const sessionId = forkSessionId([
    direct ? 'session-fork' : 'plaza-fork',
    userId,
    direct ? from.sessionId : from.shareId,
    input.workspaceId,
    input.clientRequestId,
    ...(input.versionId ? ['version', input.versionId] : []),
    ...(input.beforeMessageId ? ['before', input.beforeMessageId] : []),
  ]);
  async function previousFork(transaction?: Transaction) {
    const row = await sessions.findOne({
      where: { sessionId, workspaceId: input.workspaceId, createdUserId: userId },
      paranoid: !direct,
      transaction,
      ...(transaction ? { lock: transaction.LOCK.UPDATE } : {}),
    });
    if (!row) return null;
    if (direct) await readSource(transaction);
    if (row.deletedAt)
      throw new SessionError(409, 'FORK_DELETED', '该请求创建的分支已删除，请重新发起创建');
    return {
      ...summary(row),
      ...(input.beforeMessageId
        ? {
            draftMessage: (await draftEntry(transaction))?.displayPayload?.text,
            draftAttachments: await savedDraftAttachments(transaction),
          }
        : {}),
    };
  }
  /** 幂等重试只返回本分支尚未发送的图片，不重复创建或借用来源附件身份。 */
  async function savedDraftAttachments(transaction?: Transaction) {
    const selected = await draftEntry(transaction);
    const refs = selected?.displayPayload?.attachments ?? [];
    if (!Array.isArray(refs) || refs.length > 4)
      throw new SessionError(503, 'ATTACHMENT_CORRUPT', '原消息截图不可恢复');
    const result: ReturnType<typeof attachmentSummary>[] = [];
    for (const ref of refs) {
      const row = await attachments.findOne({
        where: {
          attachmentId: hash(JSON.stringify([sessionId, 'draft', ref.attachmentId])),
          sessionId,
          userId,
        },
        transaction,
      });
      if (row && !row.messageId && row.expiresAt && row.expiresAt.getTime() > Date.now())
        result.push(attachmentSummary(row));
    }
    return result;
  }
  const existing = await previousFork();
  if (existing) return existing;
  const source = await readSource();
  const selectedMessage = await draftEntry();
  const baseline = selectedMessage?.sdkItem?.branchBaseline as
    | { versionId?: unknown; throughSeq?: unknown }
    | undefined;
  if (
    baseline &&
    (typeof baseline.versionId !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(baseline.versionId) ||
      !Number.isSafeInteger(baseline.throughSeq) ||
      Number(baseline.throughSeq) < 0 ||
      Number(baseline.throughSeq) >= selectedMessage!.seq!)
  )
    throw new SessionError(409, 'BASELINE_UNAVAILABLE', '这条消息的历史基线不可恢复');
  const versions = mysql.models.D2cVersion as typeof D2cVersion | undefined;
  const versionFiles = mysql.models.D2cVersionFile as typeof D2cVersionFile | undefined;
  const pinned =
    input.versionId || input.beforeMessageId
      ? await versions?.findOne({
          where: {
            sessionId: source.session.sessionId!,
            ...(input.versionId || baseline
              ? { versionId: input.versionId ?? (baseline!.versionId as string) }
              : {
                  clientRequestId: `auto:before:${input.beforeMessageId}`,
                }),
          },
        })
      : null;
  const context = pinned?.configSnapshot?.chatContext as Record<string, unknown> | undefined;
  if (pinned) assertVersionAvailable(pinned);
  if (
    (input.versionId || input.beforeMessageId) &&
    (!pinned ||
      !versionFiles ||
      !context ||
      !Object.hasOwn(context, 'figmaUrl') ||
      !['ready', 'saving'].includes(pinned.status ?? '') ||
      (input.versionId && pinned.status !== 'ready') ||
      !Number.isSafeInteger(context.throughSeq) ||
      Number(context.throughSeq) < 0 ||
      Number(context.throughSeq) > source.session.timelineSeq! ||
      (input.beforeMessageId &&
        !baseline &&
        (context.boundary !== 'before' || context.messageId !== input.beforeMessageId)))
  )
    throw new SessionError(
      409,
      'BASELINE_UNAVAILABLE',
      '这条历史记录没有可恢复的产物和对话快照，请选择已有版本或从当前会话创建分支',
    );
  const throughSeq = baseline
    ? Number(baseline.throughSeq)
    : pinned
      ? Number(context!.throughSeq)
      : source.session.timelineSeq!;
  const sourceFileRevision = pinned ? pinned.sourceFileRevision! : source.session.fileRevision!;
  requireRevision(sourceFileRevision);
  const draft = selectedMessage?.displayPayload?.text as string | undefined;
  const sourceAddress =
    pinned && context && Object.hasOwn(context, 'figmaUrl')
      ? typeof context.figmaUrl === 'string'
        ? context.figmaUrl
        : null
      : (source.session.figmaUrl ?? null);
  const ownCredential = await credentials.findOne({
    where: {
      credentialId: input.credentialId,
      ownerUserId: userId,
      kind: 'figma',
      status: 'active',
    },
  });
  if (!ownCredential || ownCredential.ownerUserId !== userId || ownCredential.status !== 'active')
    throw new SessionError(422, 'CREDENTIAL_UNAVAILABLE', '请先配置自己的 Figma Token');
  // 未传 modelId 的旧客户端沿用本人凭据绑定，显式选择只在目标工作区事务中解析。
  let legacyCredentialId: string | null = null;
  if (input.modelId === undefined) {
    if (!options.personalModelCredential)
      throw new SessionError(503, 'MODEL_CREDENTIAL_UNAVAILABLE', '个人模型凭据服务尚未就绪');
    legacyCredentialId = await options.personalModelCredential(userId);
  }
  if (!['h5', 'rn'].includes(source.session.target ?? ''))
    throw new SessionError(503, 'SOURCE_INVALID', '来源目标无效');
  requireRevision(source.session.fileRevision);
  requireRevision(source.session.timelineSeq);
  const defaultName =
    (source.session.name || (direct ? '会话' : '广场作品'))
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .trim()
      .slice(0, 193) + ' · 分支';
  const name = (input.name ?? defaultName).trim();
  if (!name || name.length > 200 || /[\u0000-\u001f\u007f]/.test(name))
    throw new SessionError(422, 'INVALID_NAME', '分支名称须为1至200个字符');
  const limits = options.readLimits?.() ?? { textFileBytes: 104857600, filesPerSession: 2000 };
  const fileQuery = {
    where: { kind: { [Op.in]: ['source', 'asset', 'attachment'] } },
    limit: limits.filesPerSession + 1,
  };
  let candidateFiles: Array<D2cFile | D2cVersionFile> = pinned
    ? await contentModel(mysql, versionFiles!).findAll({
        ...fileQuery,
        where: { ...fileQuery.where, versionId: pinned.versionId! },
      })
    : await contentModel(mysql, files).findAll({
        ...fileQuery,
        where: { ...fileQuery.where, sessionId: source.session.sessionId! },
      });
  if (pinned)
    candidateFiles = await hydrateVersionFiles(mysql, pinned, candidateFiles as D2cVersionFile[]);
  if (candidateFiles.length > limits.filesPerSession)
    throw new SessionError(413, 'FORK_TOO_LARGE', '来源文件超过当前工作区限额');
  const sourceFiles = candidateFiles.filter(artifact);
  if (pinned) {
    const fingerprint = hash(
      JSON.stringify(
        [...sourceFiles]
          .sort((a, b) => (a.path! < b.path! ? -1 : a.path! > b.path! ? 1 : 0))
          .map((file) => [file.path, file.kind, file.size, file.sha256]),
      ),
    );
    if (fingerprint !== pinned.manifestHash)
      throw new SessionError(409, 'BASELINE_UNAVAILABLE', '版本文件已不完整，无法创建历史分支');
  }
  const fileIds = new Map<string, string>();
  const preparedFiles: Array<CreationAttributes<D2cFile>> = [];
  let bytes = 0;
  for (const file of sourceFiles) {
    if (
      file.pathHash !== hash(file.path!) ||
      !Number.isSafeInteger(file.size) ||
      file.size! < 0 ||
      !/^[a-f0-9]{64}$/.test(file.sha256 ?? '')
    )
      throw new SessionError(503, 'FILE_CORRUPT', '来源文件元数据无效');
    bytes += file.size!;
    if (bytes > 128 * 1024 * 1024 || (!file.objectLocator && file.size! > limits.textFileBytes))
      throw new SessionError(413, 'FORK_TOO_LARGE', '来源文件超过分支复制限额');
    const fileId = randomUUID();
    if ('fileId' in file && typeof file.fileId === 'string') fileIds.set(file.fileId, fileId);
    let stored: PreparedText = { content: null };
    if (!file.objectLocator) {
      const content = await resolveTextContent(
        mysql,
        file,
        pinned ? undefined : `session:${source.session.sessionId}`,
      );
      if (
        typeof content !== 'string' ||
        Buffer.byteLength(content) !== file.size ||
        hash(content) !== file.sha256
      )
        throw new SessionError(503, 'FILE_CORRUPT', '来源文件完整性校验失败');
      stored = await prepareTextContent(mysql, `session:${sessionId}`, content);
    } else if (file.content !== null || file.contentRef != null)
      throw new SessionError(503, 'FILE_CORRUPT', '来源文件存储状态无效');
    preparedFiles.push({
      fileId,
      sessionId,
      path: file.path,
      pathHash: file.pathHash,
      kind: file.kind,
      ...stored,
      objectLocator: file.objectLocator ? structuredClone(file.objectLocator) : null,
      mimeType: file.mimeType,
      size: file.size,
      sha256: file.sha256,
      revision: 1,
    });
  }
  const messages: Array<{
    role: 'user' | 'assistant';
    text: string;
    attachments?: Array<Record<string, any>>;
    messageId: string | null;
    info: ReturnType<typeof forkMessageInfo>;
  }> = [];
  let after = 0,
    historyBytes = 0;
  while (after < throughSeq) {
    const rows = await findOrderedRows(timeline, 'seq', {
      where: {
        sessionId: source.session.sessionId!,
        kind: 'message',
        completed: true,
        seq: { [Op.gt]: after, [Op.lte]: throughSeq },
      },
      attributes: ['seq', 'kind', 'runId', 'messageId', 'displayPayload'],
      order: [['seq', 'ASC']],
      limit: 250,
    });
    if (!rows.length) break;
    for (const row of rows) {
      const value = displayPayload('message', row.displayPayload) as {
        role: 'user' | 'assistant';
        text: string;
        attachments?: Array<Record<string, any>>;
      };
      historyBytes += Buffer.byteLength(JSON.stringify(value));
      if (messages.length >= 10000 || historyBytes > 16 * 1024 * 1024)
        throw new SessionError(413, 'FORK_TOO_LARGE', '来源对话超过分支复制限额');
      messages.push({ ...value, messageId: row.messageId, info: forkMessageInfo(sessionId, row) });
    }
    const next = rows.at(-1)!.seq!;
    if (next <= after) throw new SessionError(503, 'TIMELINE_CORRUPT', '来源对话序号无效');
    after = next;
  }
  const copiedAttachments: Array<Record<string, any>> = [];
  const copiedAttachmentIds = new Set<string>();
  const sourceMessageIds = new Set(messages.map((message) => message.messageId));
  const entries: Array<Record<string, any>> = [];
  const provenance = {
    ...from,
    fileRevision: sourceFileRevision,
    throughSeq,
    ...(pinned ? { versionId: pinned.versionId } : {}),
    ...(input.beforeMessageId ? { beforeMessageId: input.beforeMessageId } : {}),
  };
  const addMessage = (
    role: 'user' | 'assistant',
    text: string,
    refs: Array<Record<string, any>> = [],
    extra = {},
    info?: ReturnType<typeof forkMessageInfo>,
  ) => {
    const messageId = randomUUID();
    const content =
      role === 'user' && refs.length
        ? [
            { type: 'input_text', text },
            ...refs.map((ref) => ({ type: 'input_image', attachmentId: ref.attachmentId })),
          ]
        : text;
    entries.push({
      entryId: randomUUID(),
      sessionId,
      runId: null,
      seq: entries.length + 1,
      kind: 'message',
      messageId,
      toolCallId: null,
      completed: true,
      displayPayload: displayPayload('message', {
        role,
        text,
        ...info,
        ...(refs.length ? { attachments: refs } : {}),
      }),
      sdkItem: { type: 'message', role, id: messageId, status: 'completed', content, ...extra },
    });
    return messageId;
  };
  addMessage(
    'assistant',
    direct
      ? `此会话基于《${source.session.name || '未命名会话'}》${pinned ? '的固定版本' : ''}创建分支。来源文件修订 r${sourceFileRevision}，对话截至序号 ${throughSeq}。${input.beforeMessageId ? '原消息已放入输入框，修改后发送才会执行。' : ''}`
      : `此会话基于广场作品《${source.session.name || '未命名作品'}》创建独立分支。来源：/plaza/${from.shareId}；文件修订 r${source.session.fileRevision}，公开对话截至序号 ${source.session.timelineSeq}。历史正文仅作上下文，原作者的凭据、工具执行状态与检查点未继承。`,
    [],
    { forkSource: provenance },
  );
  for (const message of messages) {
    const refs = [];
    const attachmentRows = [];
    for (const ref of message.attachments ?? []) {
      const expected = `/api/d2c/sessions/${source.session.sessionId}/attachments/${ref.attachmentId}`;
      if (ref.url !== expected)
        throw new SessionError(503, 'ATTACHMENT_CORRUPT', '来源附件引用无效');
      const row = await attachments.findOne({
        where: { sessionId: source.session.sessionId!, attachmentId: ref.attachmentId },
      });
      if (
        !row ||
        !row.messageId ||
        !sourceMessageIds.has(row.messageId) ||
        !messages.some(
          (message) =>
            message.messageId === row.messageId &&
            message.attachments?.some(
              (value) => value.attachmentId === ref.attachmentId && value.url === expected,
            ),
        ) ||
        row.expiresAt ||
        !row.objectLocator ||
        row.size !== ref.size ||
        row.width !== ref.width ||
        row.height !== ref.height ||
        row.mimeType !== ref.mimeType ||
        !/^[a-f0-9]{64}$/.test(row.sha256)
      )
        throw new SessionError(503, 'ATTACHMENT_CORRUPT', '来源附件不可复制');
      const attachmentId = hash(JSON.stringify([sessionId, ref.attachmentId]));
      refs.push({
        ...ref,
        attachmentId,
        url: `/api/d2c/sessions/${sessionId}/attachments/${attachmentId}`,
      });
      if (!copiedAttachmentIds.has(attachmentId)) {
        copiedAttachmentIds.add(attachmentId);
        attachmentRows.push({
          attachmentId,
          sessionId,
          userId,
          fileName: row.fileName,
          mimeType: row.mimeType,
          width: row.width,
          height: row.height,
          size: row.size,
          sha256: row.sha256,
          objectLocator: structuredClone(row.objectLocator),
          expiresAt: null,
        });
      }
    }
    let text = message.text;
    for (const [oldId, newId] of fileIds)
      text = text.replaceAll(
        `/api/d2c/sessions/${source.session.sessionId}/files/${oldId}`,
        `/api/d2c/sessions/${sessionId}/files/${newId}`,
      );
    for (let i = 0; i < refs.length; i++)
      text = text.replaceAll(message.attachments![i].url, refs[i].url);
    const messageId = addMessage(message.role, text, refs, {}, message.info);
    copiedAttachments.push(...attachmentRows.map((row) => ({ ...row, messageId })));
  }
  const draftAttachments: ReturnType<typeof attachmentSummary>[] = [];
  const draftRefs = selectedMessage?.displayPayload?.attachments ?? [];
  if (!Array.isArray(draftRefs) || draftRefs.length > 4)
    throw new SessionError(503, 'ATTACHMENT_CORRUPT', '原消息截图不可恢复');
  for (const ref of draftRefs) {
    const row = await attachments.findOne({
      where: { sessionId: source.session.sessionId!, attachmentId: ref.attachmentId },
    });
    if (
      !row ||
      row.messageId !== selectedMessage!.messageId ||
      row.expiresAt ||
      !row.objectLocator ||
      ref.url !== `/api/d2c/sessions/${source.session.sessionId}/attachments/${row.attachmentId}` ||
      row.size !== ref.size ||
      row.width !== ref.width ||
      row.height !== ref.height ||
      row.mimeType !== ref.mimeType ||
      !/^[a-f0-9]{64}$/.test(row.sha256)
    )
      throw new SessionError(503, 'ATTACHMENT_CORRUPT', '原消息截图不可恢复');
    const copy = {
      attachmentId: hash(JSON.stringify([sessionId, 'draft', row.attachmentId])),
      sessionId,
      userId,
      messageId: null,
      fileName: row.fileName,
      mimeType: row.mimeType,
      width: row.width,
      height: row.height,
      size: row.size,
      sha256: row.sha256,
      objectLocator: structuredClone(row.objectLocator),
      expiresAt: new Date(Date.now() + 86_400_000),
    };
    copiedAttachments.push(copy);
    draftAttachments.push(attachmentSummary(copy as D2cMessageAttachment));
  }
  async function commit(transaction: Transaction) {
    // 同时锁双方工作区，按稳定标识排序，保持跨工作区分支的锁序一致。
    await workspaces.findAll({
      where: {
        workspaceId: {
          [Op.in]: [...new Set([input.workspaceId, source.session.workspaceId!])].sort(),
        },
      },
      attributes: ['workspaceId'],
      order: [['workspaceId', 'ASC']],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    const target = await ownedWorkspace(mysql, userId, input.workspaceId, transaction);
    if (
      (target.teamId || null) !== destinationTeamId ||
      (!direct && !sameUser(target.createdUserId, userId)) ||
      target.status !== 'ready' ||
      !target.activeResourceRevisionId
    )
      throw new SessionError(409, 'WORKSPACE_NOT_READY', '目标工作区状态已变化');
    const repeated = await previousFork(transaction);
    if (repeated) return repeated;
    const current = await readSource(transaction);
    if (
      current.session.sessionId !== source.session.sessionId ||
      current.session.workspaceId !== source.session.workspaceId ||
      (!pinned &&
        direct &&
        (current.session.timelineSeq !== source.session.timelineSeq ||
          current.session.target !== source.session.target)) ||
      (!pinned && current.session.fileRevision !== source.session.fileRevision) ||
      (!pinned && direct && (current.session.figmaUrl ?? null) !== sourceAddress)
    )
      throw new SessionError(409, 'SOURCE_CHANGED', '来源会话已更新，请重试创建分支');
    if (pinned) {
      const lockedVersion = await versions!.findOne({
        where: { versionId: pinned.versionId, sessionId: source.session.sessionId },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (
        !lockedVersion ||
        lockedVersion.manifestHash !== pinned.manifestHash ||
        lockedVersion.sourceFileRevision !== sourceFileRevision ||
        lockedVersion.status === 'failed'
      )
        throw new SessionError(409, 'BASELINE_UNAVAILABLE', '固定版本已不可用，请重新选择');
      assertVersionAvailable(lockedVersion);
      await retainReferencedVersion(lockedVersion, transaction);
    }
    const credential = await credentials.findOne({
      where: {
        credentialId: input.credentialId,
        ownerUserId: userId,
        kind: 'figma',
        status: 'active',
      },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!credential || credential.ownerUserId !== userId || credential.status !== 'active')
      throw new SessionError(422, 'CREDENTIAL_UNAVAILABLE', '请先配置自己的 Figma Token');
    let modelCredentialId = legacyCredentialId;
    if (input.modelId !== undefined) {
      if (!options.readConfig)
        throw new SessionError(503, 'RUNTIME_UNAVAILABLE', '执行配置尚未就绪');
      const runtime = options.readConfig();
      const selected = await resolveModelOption(
        mysql,
        transaction,
        runtime,
        userId,
        target.teamId,
        input.modelId,
      );
      modelCredentialId = selected.credentialId;
      await checkSelectedCredential(mysql, transaction, runtime, userId, modelCredentialId);
    } else if (direct) {
      const model = await credentials.findOne({
        where: {
          credentialId: legacyCredentialId,
          ownerUserId: userId,
          kind: 'model',
          status: 'active',
        },
        attributes: ['credentialId'],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!model?.credentialId)
        throw new SessionError(422, 'MODEL_CREDENTIAL_UNAVAILABLE', '请先配置自己的模型 Token');
    }
    const session = await sessions.create(
      {
        sessionId,
        workspaceId: input.workspaceId,
        createdUserId: userId,
        creatorName: creatorName?.trim().slice(0, 100) || null,
        name,
        target: source.session.target,
        figmaUrl: direct ? figmaAddress(sourceAddress ?? undefined) : publicFigma(messages),
        credentialId: input.credentialId,
        modelCredentialId,
        fileRevision: preparedFiles.length ? 1 : 0,
        timelineSeq: entries.length,
        activeRunId: null,
        contextSummary: null,
        summaryThroughSeq: 0,
        validationState: { status: 'not_checked' },
      },
      { transaction },
    );
    if (preparedFiles.length) await files.bulkCreate(preparedFiles, { transaction });
    if (copiedAttachments.length)
      await attachments.bulkCreate(copiedAttachments as never, { transaction });
    await timeline.bulkCreate(entries as never, { transaction });
    return {
      ...summary(session),
      ...(draft !== undefined ? { draftMessage: draft, draftAttachments } : {}),
    };
  }
  return deadlockTransaction(mysql, commit, { retryDeadlocks: true });
}
