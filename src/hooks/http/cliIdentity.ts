import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { projectConfig } from '@/config/project';
import { isExternalUserId } from '@/common/userIdentity';
import type { SessionIdentity } from './identity';

const audience = 'pixelprint-cli';

/** CLI 使用独立签名域，不能与浏览器 Cookie 或其他用途的 HMAC 令牌互换。 */
function signature(payload: string) {
  return createHmac('sha256', projectConfig.auth.sessionSecret)
    .update('pixelprint-cli-v1\0')
    .update(payload)
    .digest('base64url');
}

/** 验证当前账号/提供方配置，签发和读取都不延长原浏览器身份的有效期。 */
function identity(value: Record<string, unknown>, now: number): SessionIdentity | null {
  const seconds = Math.floor(now / 1000);
  if (
    value.aud !== audience ||
    value.iss !== new URL(projectConfig.server.publicUrl).origin ||
    typeof value.sub !== 'string' ||
    !value.sub ||
    !Number.isSafeInteger(value.iat) ||
    !Number.isSafeInteger(value.exp) ||
    Number(value.iat) > seconds ||
    Number(value.exp) <= seconds ||
    Number(value.exp) <= Number(value.iat) ||
    Number(value.exp) - Number(value.iat) > projectConfig.auth.sessionTtlSeconds
  )
    return null;
  if (value.provider === 'local') {
    const user = projectConfig.auth.users.find((user) => user.id === value.sub);
    return user && !isExternalUserId(user.id)
      ? { id: user.id, name: user.name, provider: 'local', expiresAt: Number(value.exp) * 1000 }
      : null;
  }
  if (
    !isExternalUserId(value.sub) ||
    typeof value.name !== 'string' ||
    !value.name ||
    value.name.length > 160 ||
    /[\u0000-\u001f\u007f]/u.test(value.name)
  )
    return null;
  if (
    (value.provider === 'github' &&
      projectConfig.auth.github?.enabled &&
      value.sub.startsWith('github-')) ||
    (value.provider === 'guest' &&
      projectConfig.auth.guest?.enabled &&
      value.sub.startsWith('guest-') &&
      Number(value.exp) - Number(value.iat) <=
        Math.min(
          projectConfig.auth.sessionTtlSeconds,
          projectConfig.auth.guest.ttlSeconds ?? 86400,
        ))
  )
    return {
      id: value.sub,
      name: value.name,
      provider: value.provider,
      expiresAt: Number(value.exp) * 1000,
    };
  return null;
}

/** 仅供浏览器授权桥使用；expiresAt 来自已经验证的 Cookie，不接受客户端自报身份。 */
export function createCliToken(profile: SessionIdentity, now = Date.now()): string | null {
  const claims = {
    aud: audience,
    iss: new URL(projectConfig.server.publicUrl).origin,
    sub: profile.id,
    name: profile.name,
    provider: profile.provider,
    iat: Math.floor(now / 1000),
    exp: Math.floor(profile.expiresAt / 1000),
    jti: randomUUID(),
  };
  if (!identity(claims, now)) return null;
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${payload}.${signature(payload)}`;
}

/** 只接受 CLI 签名域与指定 audience；普通会话令牌作为 Bearer 必须拒绝。 */
export function readCliIdentity(
  token: string | undefined,
  now = Date.now(),
): SessionIdentity | null {
  if (!token || token.length > 4096) return null;
  const parts = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!parts || !timingSafeEqual(Buffer.from(parts[2]), Buffer.from(signature(parts[1]))))
    return null;
  try {
    const decoded = Buffer.from(parts[1], 'base64url');
    if (decoded.toString('base64url') !== parts[1]) return null;
    return identity(JSON.parse(decoded.toString('utf8')), now);
  } catch {
    return null;
  }
}
