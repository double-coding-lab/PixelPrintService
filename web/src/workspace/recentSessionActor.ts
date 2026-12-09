/** 当前账号使用服务端身份；GitHub、本地账号和临时访客分别隔离。 */
export async function recentSessionActor(signal: AbortSignal): Promise<string | undefined> {
  const response = await fetch('/auth/me', {
    signal,
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
  });
  if (!response.ok) throw new Error('无法确认当前账号，请刷新后重试');
  const user = (await response.json()) as { userId?: string };
  return typeof user?.userId === 'string' && user.userId ? user.userId : undefined;
}
