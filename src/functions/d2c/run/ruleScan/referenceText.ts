import fs from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import { resolveWorkspacePath } from '../../utils/paths';

/** 字面量必须落在实际 JSX 标签上；同一 ID 的每次引用都要能核实为同一文案。 */
function collectLabels(file: string, source: string, labels: Map<string, string | null>) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const verified = new Map<number, string>();
  function visit(node: ts.Node) {
    if (ts.isJsxElement(node) && node.children.length === 1) {
      const child = node.children[0];
      const text = ts.isJsxText(child)
        ? child.text.trim()
        : ts.isJsxExpression(child) && child.expression && ts.isStringLiteralLike(child.expression)
          ? child.expression.text
          : '';
      const attrs = node.openingElement.attributes.properties;
      const ids = attrs.filter(
        (a) => ts.isJsxAttribute(a) && a.name.getText(tree) === 'data-node-id',
      );
      const id = ids[0];
      if (
        text &&
        ids.length === 1 &&
        !attrs.some(ts.isJsxSpreadAttribute) &&
        ts.isJsxAttribute(id) &&
        id.initializer &&
        ts.isStringLiteral(id.initializer)
      )
        verified.set(id.getStart(tree), text);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  // 与固定 R21 反向扫描相同。注释、字符串和无法证明的重复使用不能借用另一次有效引用。
  for (const match of source.matchAll(/data-node-id=["']([^"']+)["']/g)) {
    const id = match[1],
      text = verified.get(match.index) ?? null;
    labels.set(id, labels.has(id) && labels.get(id) !== text ? null : text);
  }
}

type Node = {
  id?: string;
  type?: string;
  characters?: string;
  visible?: boolean;
  children?: Node[];
};

/** 在当前受保护的同稿完整缓存上验证来源；只返回小型 ID 列表，不改源码、资源或规则报告。 */
export async function blockReferenceTextIds(
  workspace: string,
  block: string,
  fileKey: string,
  roots: Set<string>,
  files: string[],
) {
  const labels = new Map<string, string | null>();
  for (const file of files) {
    if (file.startsWith(block + '/') && /\.[jt]sx$/.test(file)) {
      const source = await fs.readFile(await resolveWorkspacePath(workspace, file), 'utf8');
      collectLabels(file, source, labels);
    }
  }
  if (!labels.size) return [];
  const prefix = `.d2c-cache/${fileKey}/nodes/`;
  const candidates = new Map<string, string>();
  const seen = new Set<string>(),
    duplicates = new Set<string>();
  for (const file of files) {
    if (path.posix.dirname(file) + '/' !== prefix || !file.endsWith('.json')) continue;
    const raw = await fs.readFile(await resolveWorkspacePath(workspace, file), 'utf8');
    let cache;
    try {
      cache = JSON.parse(raw);
    } catch {
      return [];
    }
    const root = cache?.node?.id;
    if (typeof root !== 'string') return [];
    const complete =
      roots.has(root) &&
      file === prefix + root.replace(/:/g, '_') + '.json' &&
      cache._depth === null &&
      (cache.truncatedSuspects === undefined ||
        (Array.isArray(cache.truncatedSuspects) && !cache.truncatedSuspects.length));
    const pending: { node: Node; visible: boolean }[] = [{ node: cache.node, visible: true }];
    while (pending.length) {
      const { node, visible } = pending.pop()!;
      if (
        !node ||
        typeof node.id !== 'string' ||
        typeof node.type !== 'string' ||
        (node.children !== undefined && !Array.isArray(node.children))
      )
        return [];
      const id = node.id;
      if (roots.has(id) || labels.has(id)) {
        if (seen.has(id)) duplicates.add(id);
        seen.add(id);
      }
      const shown = visible && node.visible !== false;
      if (
        complete &&
        shown &&
        node.type === 'TEXT' &&
        typeof node.characters === 'string' &&
        node.characters.length &&
        id.length <= 200 &&
        !id.includes('\0') &&
        labels.get(id) === node.characters
      )
        candidates.set(id, root);
      for (const child of node.children ?? []) pending.push({ node: child, visible: shown });
    }
  }
  return [...candidates]
    .filter(([id, root]) => !duplicates.has(id) && !duplicates.has(root))
    .map(([id]) => id);
}
