import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { projectConfig } from '../../../config/project';
import { deliverCreatorReminder } from './creatorReminder';
const settings = z.object({
  enabled: z.literal(true),
  appId: z.string().min(1),
  appSecret: z.string().min(1),
  recipientUserIds: z.record(z.string(), z.string().min(1)),
});

/** 自托管账号通过显式映射私信创建人，未绑定的账号仅使用站内信。 */
export async function notifyTeamCreator(
  _app: FastifyInstance,
  notice: { ownerId: string; requestId: string },
) {
  const raw = projectConfig.runtime.d2c.feishuNotification;
  if (!raw || typeof raw !== 'object' || !('enabled' in raw) || raw.enabled !== true) return;
  const config = settings.parse(raw);
  if (!Object.hasOwn(config.recipientUserIds, notice.ownerId)) return;
  const recipient = config.recipientUserIds[notice.ownerId];
  async function post(path: string, body: unknown, bearer?: string) {
    const response = await fetch('https://open.feishu.cn/open-apis/' + path, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: {
        'Content-Type': 'application/json',
        ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}),
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error('飞书服务不可用');
    const result = await response.json();
    if (result.code !== 0) throw new Error('飞书服务拒绝请求');
    return result;
  }
  const auth = await post('auth/v3/tenant_access_token/internal', {
    app_id: config.appId,
    app_secret: config.appSecret,
  });
  if (typeof auth.tenant_access_token !== 'string' || !auth.tenant_access_token)
    throw new Error('飞书认证失败');
  await deliverCreatorReminder(
    notice.requestId,
    recipient,
    projectConfig.server.publicUrl,
    (body) => post('im/v1/messages?receive_id_type=user_id', body, auth.tenant_access_token),
  );
}
