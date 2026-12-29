/** Also runs in Figma's sandbox, without browser URL or storage globals. */
export function safeHttpsLink(value) {
  if (
    typeof value !== 'string' ||
    value.length > 2048 ||
    /[\s\\\u0000-\u001f\u007f]/.test(value) ||
    !/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:[/?#]|$)/.test(value)
  )
    return false;
  if (value.slice(8).split(/[/?#]/)[0].includes('@')) return false;
  try {
    const [before, fragment = ''] = value.split('#');
    if (/token|secret|api.?key/i.test(decodeURIComponent(fragment))) return false;
    return !(before.split('?')[1] || '')
      .split('&')
      .some((part) =>
        /token|secret|api.?key|authorization/i.test(decodeURIComponent(part.split('=')[0])),
      );
  } catch {
    return false;
  }
}
export function cleanSettings(raw = {}) {
  const valid = (id) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id);
  const pending = Array.isArray(raw?.pending)
    ? raw.pending
        .filter(
          (item) =>
            typeof item?.fingerprint === 'string' &&
            /^[a-f0-9]{64}$/.test(item.fingerprint) &&
            valid(item.clientRequestId),
        )
        .slice(-8)
        .map(({ fingerprint, clientRequestId }) => ({ fingerprint, clientRequestId }))
    : [];
  return {
    ...(pending.length ? { pending } : {}),
    platformOrigin:
      safeHttpsLink(raw?.platformOrigin) && /^https:\/\/[A-Za-z0-9.:-]+$/.test(raw.platformOrigin)
        ? raw.platformOrigin
        : '',
    link: safeHttpsLink(raw?.link) ? raw.link : '',
    target: raw?.target === 'rn' ? 'rn' : 'h5',
    lastSession:
      valid(raw?.lastSession?.workspaceId) && valid(raw?.lastSession?.sessionId)
        ? { workspaceId: raw.lastSession.workspaceId, sessionId: raw.lastSession.sessionId }
        : null,
  };
}
