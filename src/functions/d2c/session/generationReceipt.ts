import { createHash } from 'node:crypto';
import type { Sequelize, Transaction } from 'sequelize';
import type { D2cRun } from '@/models/D2cRun';
import type { D2cSession } from '@/models/D2cSession';
import type { D2cWorkspace } from '@/models/D2cWorkspace';
import { normalizeUserId, requireTeamMember, sameUser, TeamError } from '../team/access';
import { requireIdentifier, SessionError } from './access';

/** A chosen team is a precondition, never an authorization grant. The workspace is already locked. */
export async function checkGenerationScope(
  mysql: Sequelize,
  transaction: Transaction,
  workspace: D2cWorkspace,
  userId: string,
  teamId: string | null,
) {
  if (teamId !== (workspace.teamId || null))
    throw new SessionError(409, 'WORKSPACE_SCOPE_CHANGED', '工作区归属已变化，请重新选择');
  // ownedWorkspace already checked membership for non-owners. A former member may still own a workspace.
  if (teamId && sameUser(workspace.createdUserId, userId)) {
    try {
      await requireTeamMember(mysql, userId, teamId, transaction);
    } catch (error) {
      if (error instanceof TeamError)
        throw new SessionError(error.statusCode, error.reason, error.message);
      throw error;
    }
  }
}

export function generationConflict() {
  return new SessionError(409, 'REQUEST_CONFLICT', '该生成请求已用于其他内容或会话已不可用');
}

/** UUIDv5 in a generation-specific namespace keeps retries compatible with checkpoint threads. */
function generationSessionId(owner: string, key: string) {
  const bytes = createHash('sha1')
    .update(Buffer.from('32c5d34a8f6642249ce8cdf96368242d', 'hex'))
    .update(JSON.stringify([owner, key]))
    .digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The unique session ID reserves the user/key pair. The first run records the immutable payload digest. */
export async function generationReceipt(
  mysql: Sequelize,
  transaction: Transaction,
  userId: string,
  workspaceId: string,
  teamId: string | null,
  key: string,
  input: {
    target: string;
    name?: string;
    figmaUrl: string | null;
    credentialId?: string;
    modelId?: string;
    initialMessage?: string;
  },
) {
  requireIdentifier(key);
  const owner = normalizeUserId(userId);
  const sessionId = generationSessionId(owner, key);
  const requestHash = createHash('sha256')
    .update(
      JSON.stringify([
        owner,
        key,
        workspaceId,
        teamId,
        input.target,
        input.name?.trim(),
        input.figmaUrl,
        input.credentialId,
        input.modelId,
        input.initialMessage,
      ]),
    )
    .digest('hex');
  // Same-workspace submissions serialize on the workspace lock. Avoid a gap lock on absent IDs.
  const prior = await (mysql.models.D2cSession as typeof D2cSession).findOne({
    where: { sessionId },
    paranoid: false,
    attributes: { exclude: ['contextSummary'] },
    transaction,
  });
  if (prior) {
    if (
      prior.deletedAt ||
      prior.sessionId !== sessionId ||
      prior.workspaceId !== workspaceId ||
      !sameUser(prior.createdUserId, userId)
    )
      throw generationConflict();
    const first = await (mysql.models.D2cRun as typeof D2cRun).findOne({
      where: { sessionId },
      attributes: ['clientRequestId', 'requestedUserId'],
      order: [['id', 'ASC']],
      lock: transaction.LOCK.UPDATE,
      transaction,
    });
    if (first?.clientRequestId !== requestHash || !sameUser(first.requestedUserId, userId))
      throw generationConflict();
  }
  return { sessionId, requestHash, prior };
}
