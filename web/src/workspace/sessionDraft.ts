import type { MessageAttachment } from './attachments';
type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
type SavedDraft = { text: string; version: string };
/** 存储不可用时的分支草稿交接，同样必须在身份核对后才能取出。 */
const forkDrafts = new Map<string, string>();
/** 截图只在当前页面内存中交接，不进入local/sessionStorage；身份确认后才可读。 */
const forkAttachments = new Map<string, MessageAttachment[]>();
const noAttachments: MessageAttachment[] = [];

/** 只保留服务端公开DTO字段，使用新会话与当前actor作为不可交叉的定位。 */
export function saveForkAttachments(
  actor: string,
  workspaceId: string,
  sessionId: string,
  attachments: readonly MessageAttachment[],
) {
  if (!actor || !Array.isArray(attachments) || !attachments.length) return;
  if (forkAttachments.size >= 50) forkAttachments.delete(forkAttachments.keys().next().value!);
  forkAttachments.set(
    draftKey(actor, workspaceId, sessionId),
    attachments.slice(0, 4).map((item) => ({
      attachmentId: item?.attachmentId,
      url: item?.url,
      mimeType: item?.mimeType,
      width: item?.width,
      height: item?.height,
      size: item?.size,
    })),
  );
}
const draftKey = (actor: string, workspace: string, session: string) =>
  `pixelprint:chat-draft:v1:${JSON.stringify([actor, workspace, session])}`;

/** 只向已确认身份的新会话保存文本；导航前写入，禁止匿名持久化。 */
export function saveForkDraft(
  actor: string,
  workspaceId: string,
  sessionId: string,
  text: string,
  storage?: () => StorageLike | undefined,
) {
  if (!actor || text.length > 65536) return;
  const draft = createSessionDraft(workspaceId, sessionId, storage);
  draft.bindActor(actor);
  draft.setText(text);
  if (forkDrafts.size >= 50) forkDrafts.delete(forkDrafts.keys().next().value!);
  forkDrafts.set(draftKey(actor, workspaceId, sessionId), text);
}

/** 只缓存聊天文本；身份未知时仅留内存，不使用跨用户的匿名持久化键。 */
export function createSessionDraft(
  workspaceId: string,
  sessionId: string,
  storage: () => StorageLike | undefined = () => window.localStorage,
) {
  let key: string | undefined;
  let text = '';
  let revision = 0;
  let version = '';
  let savedVersion = '';

  function read(): SavedDraft | undefined {
    try {
      const value = key && storage()?.getItem(key);
      if (!value) return;
      const saved = JSON.parse(value) as SavedDraft;
      if (
        typeof saved?.text === 'string' &&
        saved.text.length <= 65536 &&
        typeof saved.version === 'string'
      )
        return saved;
    } catch {
      // 禁用存储、配额耗尽或损坏缓存都不影响输入。
    }
  }

  function persist() {
    if (!key) return;
    try {
      const target = storage();
      if (!target) return;
      if (text) target.setItem(key, JSON.stringify({ text, version }));
      else target.removeItem(key);
      savedVersion = text ? version : '';
    } catch {
      // 当前草稿仍留在内存，输入和发送继续可用。
    }
  }

  return {
    get text() {
      return text;
    },
    get attachments() {
      return key ? (forkAttachments.get(key) ?? noAttachments) : noAttachments;
    },
    /** 只交接一次；未知身份、其他工作区或会话无法取走附件。 */
    takeAttachments() {
      if (!key) return noAttachments;
      const attachments = forkAttachments.get(key) ?? noAttachments;
      forkAttachments.delete(key);
      return attachments;
    },
    /** 身份只绑定一次；等待身份时的新输入（包括手动清空）优先于历史缓存。 */
    bindActor(actorKey: string) {
      if (key || !actorKey) return;
      key = draftKey(actorKey, workspaceId, sessionId);
      const forkText = forkDrafts.get(key);
      forkDrafts.delete(key);
      const saved = read();
      savedVersion = saved?.version ?? '';
      if (!revision) {
        text = forkText ?? saved?.text ?? '';
        version = saved?.version ?? '';
      } else persist();
    },
    setText(value: string) {
      text = value;
      revision++;
      version = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}-${revision}`;
      persist();
    },
    snapshot: () => revision,
    /** 仅确认过的那版输入可清空；编辑后改回同文、切走重进及其他标签页均有版本保护。 */
    clearIfUnchanged(sentRevision: number) {
      if (revision !== sentRevision) return false;
      const saved = read();
      if (saved && saved.version !== savedVersion) return false;
      text = '';
      revision++;
      persist();
      return true;
    },
  };
}
