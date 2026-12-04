/** 主稿根决定正向覆盖，区块根只缩小 block；参考证据独立追加，不能充当校验根。 */
export function blockRuleScopeArgs(
  mode: 'block' | 'merge',
  blockRoot: string | undefined,
  pageRoot: string | undefined,
  cache: { _depth?: unknown; node?: { id?: string }; truncatedSuspects?: unknown } | undefined,
): string[] {
  const complete =
    pageRoot &&
    cache?._depth === null &&
    cache.node?.id === pageRoot &&
    (cache.truncatedSuspects === undefined ||
      (Array.isArray(cache.truncatedSuspects) && !cache.truncatedSuspects.length));
  return [
    ...(complete ? ['--main-root', pageRoot] : []),
    ...(mode === 'block' && blockRoot ? ['--root', blockRoot] : []),
  ];
}
