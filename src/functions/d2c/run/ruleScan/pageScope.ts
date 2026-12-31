import fs from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import { resolveWorkspacePath } from '../../utils/paths';
import { prefix, type Data } from './facts';

/** 与设计工具的节点和实例路径格式一致。 */
function isDesignNodeId(value: string) {
  return (
    typeof value === 'string' && value.length <= 200 && /^I?\d+:\d+(?:;I?\d+:\d+)*$/.test(value)
  );
}

/** 保持已有 Figma 节点缓存命名，拒绝文件路径。 */
export function designNodeFilename(id: string) {
  if (!isDesignNodeId(id)) throw new Error('Invalid design node');
  return id.replace(/:/g, '_');
}

export type PageScope = {
  root: string;
  ids: Set<string>;
  cache: { _depth: null; node: Data };
  frame: Data;
};

/** 只认真实 JSX 属性。动态 ID、重复属性和展开属性都可能改变节点归属。 */
function sourceIds(file: string, source: string) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  if ((tree as ts.SourceFile & { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics.length)
    return;
  const ids = new Set<string>();
  function visit(node: ts.Node): boolean | undefined {
    if (ts.isJsxAttributes(node)) {
      let seen = false;
      for (const attr of node.properties) {
        if (ts.isJsxSpreadAttribute(attr)) return true;
        if (attr.name.getText(tree) !== 'data-node-id') continue;
        const init = attr.initializer;
        const value = init && ts.isJsxExpression(init) ? init.expression : init;
        if (seen || !value || !ts.isStringLiteralLike(value) || !isDesignNodeId(value.text))
          return true;
        seen = true;
        ids.add(value.text);
      }
    }
    return ts.forEachChild(node, visit);
  }
  if (!visit(tree)) return ids;
}

/** 由唯一页面入口和全目录源码反查完整绑定画布。报告、缓存分片和区块名均不参与选根。 */
export async function provePageScope(
  directory: string,
  cache: Data,
  files: string[],
  readStable: (file: string) => Promise<string | undefined>,
): Promise<PageScope | undefined> {
  const canvas = cache.node;
  if (
    canvas?.type !== 'CANVAS' ||
    cache._depth !== null ||
    cache.truncated === true ||
    (cache.truncatedSuspects !== undefined &&
      (!Array.isArray(cache.truncatedSuspects) || cache.truncatedSuspects.length))
  )
    return;
  const sources = files.filter(
    (file) => file.startsWith(directory + '/') && /\.[cm]?[jt]sx?$/i.test(file),
  );
  const entries = sources.filter(
    (file) =>
      path.posix.dirname(file) === directory &&
      /^(index|App|Page)\.[jt]sx$/i.test(path.posix.basename(file)),
  );
  if (entries.length !== 1) return;
  const used = new Set<string>();
  let entryIds: Set<string> | undefined;
  for (const file of sources) {
    const source = await readStable(file);
    if (source === undefined) return;
    if (!source.includes('data-node-id') && !/\.[jt]sx$/i.test(file)) continue;
    const ids = sourceIds(file, source);
    if (!ids) return;
    if (file === entries[0]) entryIds = ids;
    for (const id of ids) used.add(id);
  }
  if (!entryIds?.size) return;

  // 只选择画布的独立画板，绝不把局部组件或少数已实现节点的最近公共祖先当成页面。
  const seen = new Set<string>();
  let frame: Data | undefined;
  const pending: { node: Data; owner?: Data }[] = [{ node: canvas }];
  while (pending.length) {
    const { node, owner } = pending.pop()!;
    if (
      !node ||
      typeof node.id !== 'string' ||
      !node.id ||
      seen.has(node.id) ||
      typeof node.type !== 'string' ||
      !node.type ||
      node.truncated === true ||
      node._depth != null ||
      (node.truncatedSuspects !== undefined &&
        (!Array.isArray(node.truncatedSuspects) || node.truncatedSuspects.length)) ||
      (node.children !== undefined && !Array.isArray(node.children))
    )
      return;
    seen.add(node.id);
    if (used.has(node.id)) {
      if (!owner || owner.type !== 'FRAME' || (frame && owner !== frame)) return;
      frame = owner;
      used.delete(node.id);
    }
    for (const child of node.children ?? []) pending.push({ node: child, owner: owner ?? child });
  }
  if (
    !frame ||
    used.size ||
    !entryIds.has(frame.id) ||
    !isDesignNodeId(frame.id) ||
    !frame.children?.length ||
    [canvas, frame].some(
      (n) => n.visible === false || n.opacity === 0 || ['x', 'img', 'bg'].some((p) => prefix(n, p)),
    )
  )
    return;
  const ids = new Set<string>();
  const nodes = [frame];
  while (nodes.length) {
    const node = nodes.pop()!;
    ids.add(node.id);
    for (const child of node.children ?? []) nodes.push(child);
  }
  // 保留原始父 ID / bbox 供旧指纹逐项核验，隔离同构兄弟画板的列表副本标记。
  return {
    root: frame.id,
    ids,
    frame,
    cache: { _depth: null, node: { ...canvas, children: [frame] } },
  };
}

/** 冻结脚本会合并同稿全部分片，后读分片可覆盖主树。仅在一次性副本暴露已证明的主树。 */
export async function runPageRules(
  directory: string,
  workspace: string,
  product: string,
  fileKey: string,
  scope: PageScope,
  signal: AbortSignal,
  run: (product: string, cwd: string) => Promise<{ code: number; output: string }>,
) {
  const view = await fs.mkdtemp(path.join(directory, 'page-rules-'));
  try {
    const nodes = '.d2c-cache/' + fileKey + '/nodes';
    const original = await resolveWorkspacePath(workspace, nodes);
    const origin = await fs.realpath(workspace);
    await fs.cp(origin, view, {
      recursive: true,
      mode: fs.constants.COPYFILE_FICLONE,
      filter: (source) => {
        signal.throwIfAborted();
        return source !== original && source !== path.join(origin, '.d2c-tmp');
      },
    });
    const target = await resolveWorkspacePath(view, nodes);
    await fs.mkdir(target, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      path.join(target, designNodeFilename(scope.cache.node.id) + '.json'),
      JSON.stringify(scope.cache),
      { mode: 0o600 },
    );
    const result = await run(await resolveWorkspacePath(view, product), view);
    return { ...result, output: result.output.replaceAll(view + '/', workspace + '/') };
  } finally {
    await fs.rm(view, { recursive: true, force: true });
  }
}
