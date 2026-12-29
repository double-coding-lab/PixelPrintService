import { createHash } from 'node:crypto';
import type { Sequelize, Transaction } from 'sequelize';
import { isExternalUserId } from '@/common/userIdentity';
import type { D2cRuntimeConfig } from '@/config/d2c';
import type { D2cCredential } from '@/models/D2cCredential';
import { SessionError } from '../session/access';
import {
  createModelCredentialService,
  type CredentialModel,
  type ModelCredentialStatus,
} from './model';

type ModelOption = { id: string; source: 'personal' | 'platform'; modelName: string };

/** 使用稳定的连接身份，配置排序、预算与平台密钥轮换均不影响选项。 */
export function platformModelId(model: CredentialModel) {
  return createHash('sha256')
    .update(JSON.stringify(['platform', model.MODEL_BASE_URL, model.MODEL_NAME]))
    .digest('hex');
}

/** 个人选项只对应一个账号的一次修订，不暴露原始凭据编号。 */
export function personalModelId(userId: string, credentialId: string) {
  return createHash('sha256')
    .update(JSON.stringify(['personal', userId, credentialId]))
    .digest('hex');
}

/** 仅从本人轮次快照派生关联 ID，过期选项由当前名单过滤。 */
export function snapshotModelId(userId: string, snapshot: Record<string, unknown> | null) {
  if (!snapshot) return undefined;
  const { modelCredentialId, MODEL_BASE_URL, MODEL_NAME } = snapshot;
  if (typeof modelCredentialId === 'string') return personalModelId(userId, modelCredentialId);
  if (typeof MODEL_BASE_URL === 'string' && typeof MODEL_NAME === 'string')
    return platformModelId({ MODEL_BASE_URL, MODEL_NAME });
}

/** 仅投影可公开的字段，同一平台连接按执行器的首项匹配语义去重。 */
export function modelOptions(
  userId: string,
  status: ModelCredentialStatus,
  models: readonly CredentialModel[],
) {
  const options: ModelOption[] = [];
  if (status.configured)
    options.push({
      id: personalModelId(userId, status.credentialId),
      source: 'personal',
      modelName: status.modelName,
    });
  if (!isExternalUserId(userId)) {
    const seen = new Set<string>();
    for (const model of models) {
      const id = platformModelId(model);
      if (seen.has(id)) continue;
      seen.add(id);
      options.push({ id, source: 'platform', modelName: model.MODEL_NAME });
    }
  }
  return { options };
}

/** 首次选择只接受最新修订。已排队的个人消息复用服务端固定的修订，仍须本人有效。 */
export async function resolveModelOption(
  mysql: Sequelize,
  transaction: Transaction,
  runtime: D2cRuntimeConfig,
  userId: string,
  teamId: string | null,
  modelId: string,
  queuedCredentialId?: string,
) {
  if (!teamId && !isExternalUserId(userId) && !queuedCredentialId) {
    const model = runtime.modelConfigs.find((entry) => platformModelId(entry) === modelId);
    if (model) return { model, credentialId: null };
  }
  const credentialId =
    queuedCredentialId ??
    (
      await (mysql.models.D2cCredential as typeof D2cCredential).findOne({
        where: { ownerUserId: userId, kind: 'model', status: 'active' },
        attributes: ['credentialId'],
        order: [['revision', 'DESC']],
        transaction,
        lock: transaction.LOCK.UPDATE,
      })
    )?.credentialId;
  if (!credentialId || personalModelId(userId, credentialId) !== modelId)
    throw new SessionError(422, 'MODEL_OPTION_UNAVAILABLE', '所选模型不可用，请刷新后重新选择');
  return { model: runtime.modelConfigs[0], credentialId };
}

/** 在空会话与排队消息写入前校验个人连接，禁止把本人密钥写入消息。 */
export async function checkSelectedCredential(
  mysql: Sequelize,
  transaction: Transaction,
  runtime: D2cRuntimeConfig,
  userId: string,
  credentialId: string | null,
  content?: string,
) {
  if (!credentialId) return;
  const service = createModelCredentialService(
    mysql,
    () => runtime.d2c.secrets,
    () => runtime.modelConfigs,
  );
  const token = await service.getToken(userId, credentialId, undefined, transaction).catch(() => {
    throw new SessionError(422, 'MODEL_CREDENTIAL_UNAVAILABLE', '请先配置本人的有效模型连接');
  });
  if (content?.includes(token))
    throw new SessionError(422, 'INVALID_MESSAGE', '请勿在聊天中提交密钥');
}
