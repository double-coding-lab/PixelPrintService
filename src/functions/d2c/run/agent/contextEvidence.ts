import { z } from 'zod';
import { sourcePage } from './incrementalContext';

const cachePath = /^\.d2c-cache\/[\w-]+\/nodes\/[\w.-]+\.json$/u;
const inspection = z.object({
  cachePath: z.string().regex(cachePath),
  rootNodeId: z.string().min(1),
  nodeId: z.string().min(1),
  truncated: z.boolean(),
  nodes: z
    .array(
      z
        .object({
          attributes: z.object({ id: z.string().min(1) }),
          childIds: z.array(z.string()),
        })
        .strict(),
    )
    .min(1),
});
const inspected = z
  .object({
    ok: z.literal(true),
    data: z.union([
      inspection.extend({ depth: z.number().int().min(1).max(2) }).strict(),
      inspection
        .extend({
          depth: z.null(),
          subtree: z.literal(true),
          totalNodes: z.number().int().positive(),
          offset: z.number().int().nonnegative(),
          nextOffset: z.number().int().positive().nullable(),
          truncated: z.literal(false),
        })
        .strict(),
    ]),
  })
  .strict();

/** 仅识别固定资料、完整缓存文件和平台节点查询。目录、待判断、警告或异常协议均不裁剪。 */
export function contextEvidence(name: string, args: Record<string, unknown>, text: string) {
  if (name === 'read_file') {
    const { path, resource, view } = args;
    if (typeof path !== 'string' || (view != null && view !== 'full')) return;
    const fixed =
      resource === true &&
      /^\/resources\/(?:[\w.-]+\/)*[\w.-]+\.md$/u.test(path) &&
      !path.split('/').some((part) => part === '.' || part === '..');
    if (!fixed && !((resource === undefined || resource === false) && cachePath.test(path))) return;
    const page = sourcePage(text, path);
    if (!page?.sha256 || !page.content || (args.offset != null && args.offset !== page.offset))
      return;
    return {
      kind: fixed ? ('resource' as const) : ('cache' as const),
      path,
      resource: fixed,
      sha256: page.sha256,
      offset: page.offset,
      length: page.content.length,
      totalCharacters: page.totalCharacters,
      nextOffset: page.nextOffset,
    };
  }
  if (name !== 'figma' || args.command !== 'inspect-node') return;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return;
  }
  const result = inspected.safeParse(value);
  if (!result.success) return;
  const { nodes, ...page } = result.data.data;
  if (page.nodeId !== args.nodeId || 'subtree' in page !== (args.subtree === true)) return;
  if ('subtree' in page) {
    const end = page.offset + nodes.length;
    if (
      page.offset !== (args.offset ?? 0) ||
      end > page.totalNodes ||
      page.nextOffset !== (end === page.totalNodes ? null : end)
    )
      return;
  } else if (page.depth !== (args.depth ?? 1)) return;
  const nodeIds = nodes.map((item) => item.attributes.id);
  if (
    new Set(nodeIds).size !== nodes.length ||
    (!('offset' in page && page.offset) && nodeIds[0] !== page.nodeId)
  )
    return;
  return { kind: 'inspect' as const, ...page, nodeIds };
}
