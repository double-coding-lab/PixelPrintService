import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'postcss-scss';
import ts from 'typescript';
import { designReferenceTargets } from '../run/regenerateDesignReference';
import { designReferencePaths } from '../run/designReference';
import { designTarget } from '../run/sliceCache';
import { resolveWorkspacePath } from '../utils/paths';
import { editMinimum, type EditMinimum } from './editAcceptance';
import { participates } from './sourcePaths';

type Box = { x: number; y: number; width: number; height: number };
type Layer = { id?: string; visible?: boolean; absoluteBoundingBox?: Box; children?: Layer[] };
export type EditRegion = {
  nodeId: string;
  box: Box;
  designWidth: number;
  designHeight: number;
  digest: string;
  image: Buffer;
};

/** Bound the changed span on both sides. An edit crossing unrelated declarations is not local. */
function span(before: string, after: string) {
  let start = 0,
    end = after.length,
    oldEnd = before.length;
  while (start < end && before[start] === after[start]) start++;
  while (end > start && oldEnd > start && before[oldEnd - 1] === after[end - 1]) {
    end--;
    oldEnd--;
  }
  return { start, end, oldEnd };
}

function styleKey(file: string, code: string, start: number, end: number) {
  if (/\.s?css$/.test(file)) {
    const matches: string[] = [];
    parse(code).walkRules((rule) => {
      if (
        (rule.source?.start?.offset ?? Infinity) <= start &&
        (rule.source?.end?.offset ?? -1) >= end
      ) {
        const key = /^\.([\w-]+)$/.exec(rule.selector)?.[1];
        if (key) matches.push(key);
      }
    });
    return matches.at(-1);
  }
  const tree = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  let key: string | undefined;
  function visit(n: ts.Node) {
    if (n.getStart(tree) > start || n.end < end) return;
    if (
      ts.isPropertyAssignment(n) &&
      ts.isIdentifier(n.name) &&
      ts.isObjectLiteralExpression(n.initializer)
    )
      key = n.name.text;
    ts.forEachChild(n, visit);
  }
  visit(tree);
  return key;
}

function jsxTargets(
  file: string,
  code: string,
  range?: { start: number; end: number },
  key?: string,
) {
  const tree = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const found: string[][] = [];
  function visit(n: ts.Node, parents: string[]) {
    if (range && (n.getStart(tree) > range.start || n.end < range.end)) return;
    const opening = ts.isJsxElement(n)
      ? n.openingElement
      : ts.isJsxSelfClosingElement(n)
        ? n
        : undefined;
    if (opening) {
      const attrs = opening.attributes.properties;
      const attr = attrs.find(
        (a) => ts.isJsxAttribute(a) && a.name.getText(tree) === 'data-node-id',
      );
      const id = attr
        ?.getText(tree)
        .match(/^data-node-id\s*=\s*\{?\s*["']([\w:;/-]{1,200})["']/)?.[1];
      if (id) parents = [...parents, id];
      if (key) {
        if (
          attrs.some(
            (a) =>
              ts.isJsxAttribute(a) &&
              /^(?:style|className)$/.test(a.name.getText(tree)) &&
              a.initializer
                ?.getText(tree)
                .split(/[^\w-]+/)
                .includes(key),
          )
        )
          found.push(parents);
      } else if (id) found[0] = parents;
    }
    ts.forEachChild(n, (c) => visit(c, parents));
  }
  visit(tree, []);
  return found;
}

/** Only current, existing page or block sources can nominate a comparison region. */
export function editNode(
  files: Map<string, string>,
  changes: Map<string, string>,
  request: string,
) {
  if (
    !changes.size ||
    changes.size > 6 ||
    /全局|整页|全页|整张|整个页面|全量|全部|所有|跨模块|多个区块|共享|公共样式|全站|重构|换肤|主题切换|(?:full|whole|entire)[ -]page|global|shared|all (?:buttons|cards|components)/i.test(
      request,
    )
  )
    return;
  const paths: string[][] = [];
  const dirs = new Set<string>();
  let margins = false;
  for (const [file, code] of changes) {
    const before = files.get(file);
    if (
      !before ||
      !code ||
      code.length > 512000 ||
      before.length > 512000 ||
      !/(?:^|\/)(pages|blocks)\//.test(file) ||
      /(?:^|\/)(common|shared|global|theme|reset|base)(?:[./]|$)/i.test(file)
    )
      return;
    const dir = path.posix.dirname(file);
    dirs.add(dir);
    const { start, end, oldEnd } = span(before, code);
    if (Math.max(oldEnd, end) - start > 12000) return;
    margins ||= /margin/i.test(code.slice(Math.max(0, start - 24), end));
    if (/\.[jt]sx$/.test(file)) {
      const current = jsxTargets(file, code, { start, end })[0];
      const original = jsxTargets(file, before, { start, end: oldEnd })[0];
      if (!current?.length || current.at(-1) !== original?.at(-1)) return;
      paths.push(current);
    } else {
      if (!/\/(?:styles?|index)(?:\.module)?\.(?:s?css|[jt]s)$/.test(file)) return;
      const key = styleKey(file, code, start, end);
      if (!key || key !== styleKey(file, before, start, oldEnd)) return;
      const matches: string[][] = [];
      for (const [name, source] of files) {
        if (path.posix.dirname(name) !== dir || !/\.[jt]sx$/.test(name)) continue;
        const jsx = changes.get(name) ?? source;
        if (jsx.length > 512000) return;
        matches.push(...jsxTargets(name, jsx, undefined, key));
      }
      if (!matches.length) return;
      paths.push(...matches);
    }
  }
  // H5 flat delivery can write the same block into the owning page as well.
  if (
    dirs.size > 1 &&
    (dirs.size !== 2 || ![...dirs].some((d) => [...dirs].some((p) => d.startsWith(p + '/blocks/'))))
  )
    return;
  const common = paths[0].slice();
  for (const ids of paths)
    while (common.length && !common.every((id, i) => ids[i] === id)) common.pop();
  if (!common.length) return;
  if (margins && paths.every((p) => p.length === common.length)) {
    if (common.length < 2) return;
    common.pop();
  }
  return common.at(-1);
}

/** Read only the bound design's cached, digest-verified baseline. Never fetch a new export. */
async function region(
  workspace: string,
  address: string,
  nodeId: string,
): Promise<EditRegion | undefined> {
  const { fileKey, rootNodeId } = designTarget(address);
  if (nodeId === rootNodeId) return;
  async function read(relative: string, limit: number) {
    const name = await resolveWorkspacePath(workspace, relative);
    if ((await fs.stat(name)).size > limit) throw new Error('REGION_LIMIT');
    return fs.readFile(name);
  }
  const rootFile = path
    .basename(designReferencePaths(fileKey, rootNodeId).image, '.png')
    .slice('root-'.length);
  const cache = JSON.parse(
    (
      await read('.d2c-cache/' + fileKey + '/nodes/' + rootFile + '.json', 16 * 1024 * 1024)
    ).toString(),
  );
  const root: Layer = cache.node ?? cache.nodes?.[rootNodeId]?.document ?? cache.document ?? cache;
  if (root.id !== rootNodeId) return;
  // A canvas can have several baseline images. Only the owning visible frame is valid.
  const targets = new Set(designReferenceTargets(root));
  const queue: { layer: Layer; frame?: Layer }[] = [{ layer: root }];
  let box: Box | undefined;
  let owner: Layer | undefined;
  for (let i = 0; queue.length; i++) {
    if (i >= 12000) return;
    const item = queue.pop()!;
    const layer = item.layer;
    if (layer.visible === false) continue;
    const frame = layer.id && targets.has(layer.id) ? layer : item.frame;
    if (layer.id === nodeId) {
      if (box || !frame || frame === layer || !layer.absoluteBoundingBox) return;
      box = layer.absoluteBoundingBox;
      owner = frame;
    }
    for (const child of layer.children ?? []) queue.push({ layer: child, frame });
  }
  const origin = owner?.absoluteBoundingBox;
  if (!owner?.id || !origin || origin.width <= 0 || origin.height <= 0) return;
  const paths = designReferencePaths(fileKey, owner.id);
  const meta = JSON.parse((await read(paths.metadata, 65536)).toString());
  if (
    meta.fileKey !== fileKey ||
    meta.rootNodeId !== owner.id ||
    meta.imagePath !== paths.image ||
    meta.requestedVersion !== new URL(address).searchParams.get('version-id')
  )
    return;
  if (meta.designLastModified) {
    const current = JSON.parse(
      (await read('.d2c-cache/' + fileKey + '/meta.json', 1024 * 1024)).toString(),
    );
    if (current.lastModified !== meta.designLastModified) return;
  }
  if (!box || box.width <= 0 || box.height <= 0) return;
  const relative = {
    x: box.x - origin.x,
    y: box.y - origin.y,
    width: box.width,
    height: box.height,
  };
  if (
    ![...Object.values(relative), origin.width, origin.height].every(Number.isFinite) ||
    relative.x < 0 ||
    relative.y < 0 ||
    relative.x + relative.width > origin.width + 1 ||
    relative.y + relative.height > origin.height + 1
  )
    return;
  const image = await read(paths.image, 10 * 1024 * 1024);
  const digest = createHash('sha256').update(image).digest('hex');
  if (digest !== meta.sha256) return;
  const { inspectAttachmentImage } = await import('../session/attachments');
  const shape = inspectAttachmentImage(image);
  if (Math.abs(shape.height - (shape.width * origin.height) / origin.width) > 3) return;
  return {
    nodeId,
    box: relative,
    designWidth: origin.width,
    designHeight: origin.height,
    digest,
    image,
  };
}

export function editRegionTracker(
  workspace: string,
  address: string | null,
  originals: { path: string; content: string | null }[],
) {
  const files = new Map(originals.filter((f) => !!f.content).map((f) => [f.path, f.content!]));
  const changes = new Map<string, string>();
  let memo: { entry: string; request: string; result?: EditMinimum } | undefined;
  /** 源码定位与设计截图是否可用相互独立。 */
  function scope(request: string, entry: string) {
    if (!address || request.length >= 1500) return;
    try {
      for (const name of changes.keys())
        if (!name.startsWith(path.posix.dirname(entry) + '/')) return;
      return editNode(files, changes, request);
    } catch {
      return;
    }
  }
  return {
    track(path: string, content: string) {
      if (!participates({ path, kind: 'source' }) || /\/rule-hits\.json$/.test(path)) return;
      memo = undefined;
      if (files.get(path) === content) changes.delete(path);
      else changes.set(path, content);
    },
    scope,
    minimum(request: string, entry: string) {
      if (memo?.request === request && memo.entry === entry) return memo.result;
      const result = editMinimum(files, changes, entry, request, scope(request, entry));
      memo = { entry, request, result };
      return result;
    },
    async resolve(request: string, entry: string, id = scope(request, entry)) {
      if (!address || !id) return;
      try {
        return await region(workspace, address, id);
      } catch {
        /* 缓存或解析失败时继续使用整页验证。 */
      }
    },
  };
}
