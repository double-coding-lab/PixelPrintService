import type { Session, Workspace } from './types';

/** 服务端能力优先；旧工作区摘要仅允许原创建者的兼容操作。 */
export const mayRenameWorkspace = (workspace?: Workspace | null) =>
  workspace?.canRename ?? workspace?.isOwner === true;
export const mayChangeWorkspaceTeam = (workspace?: Workspace | null) =>
  workspace?.canChangeTeam ?? workspace?.isOwner === true;
export const mayDeleteWorkspace = (workspace?: Workspace | null) =>
  workspace?.canDelete ?? workspace?.isOwner === true;

/** 会话创建者不能由客户端猜测；缺少能力字段时保持管理入口关闭。 */
export const mayRenameSession = (session?: Session | null) => session?.canRename === true;
export const mayDeleteSession = (session?: Session | null) => session?.canDelete === true;
