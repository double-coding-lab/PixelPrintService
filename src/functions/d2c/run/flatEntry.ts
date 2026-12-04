import type { Comment, Declaration, Rule } from 'postcss';
import { flatModuleAlreadyApplied, flatLiteralUpdate, plainFlatComment } from './flatLiteral';
import { flatStyleValues } from './flatStyleValues';
import fs from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import { parse } from 'postcss-scss';
import { resolveWorkspacePath } from '../utils/paths';
import { injectFontFaces } from './fontFaces';
import { ToolIssue, toolIssue } from './toolFeedback';

export type FlatSourceUpdate = { path: string; previous: string; content: string };

/** A flat merge copies JSX and stylesheet sections. Locate copies in their owning page only. */
export async function planFlatUpdate(
  workspace: string,
  relative: string,
  content: string,
  assembly?: { initialPaths: ReadonlySet<string>; syncedPaths: ReadonlySet<string> },
) {
  const match = /^(.*?)((?:blocks\/[^/]+\/)+)index\.(tsx|jsx|(?:module\.)?(?:scss|css|less))$/.exec(
    relative,
  );
  if (!match || (match[1] && !match[1].endsWith('/'))) return;
  const [, prefix, hierarchy, extension] = match;
  const read = async (name: string) =>
    fs.readFile(await resolveWorkspacePath(workspace, name), 'utf8');
  let previous: string;
  try {
    previous = await read(relative);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (previous === content) return;
  const conflict = (detail: string): never => {
    throw toolIssue(
      'EDIT_MATCH_INVALID',
      'VALIDATION_FAILED',
      { stage: 'tool', tool: 'write_file' },
      {
        path: relative,
        detail: `平铺入口同步：${detail}。请核对页面与区块的当前源码，定点整合后再使用页面入口截图。`,
      },
    );
  };
  const directory = prefix ? await resolveWorkspacePath(workspace, prefix.slice(0, -1)) : workspace;
  const neighbors = await fs.readdir(directory, { withFileTypes: true });
  const entries = neighbors
    .filter((item) => item.isFile() && /\.[jt]sx$/.test(item.name))
    .map((item) => prefix + item.name);
  if (!entries.length) {
    // The original flat layout kept blocks/ alongside the page directory.
    for (const item of neighbors) {
      if (!item.isDirectory() || item.name === 'blocks' || item.name.startsWith('.')) continue;
      const sibling = prefix + item.name;
      const names = await fs.readdir(await resolveWorkspacePath(workspace, sibling));
      entries.push(
        ...names
          .filter((name) => /^(?:index|App|Page)\.[jt]sx$/i.test(name))
          .map((name) => sibling + '/' + name),
      );
    }
  }
  if (!entries.length) return;
  const conventional = entries.filter((name) => /(?:^|\/)(?:index|App|Page)\.[jt]sx$/i.test(name));
  const candidates = conventional.length ? conventional : entries;
  const isJsx = /sx$/.test(extension);
  const blockDirectory = prefix + hierarchy.slice(0, -1);
  const files = isJsx
    ? [relative]
    : (await fs.readdir(path.dirname(await resolveWorkspacePath(workspace, relative))))
        .filter((name) => /^index\.[jt]sx$/.test(name))
        .map((name) => prefix + hierarchy + name);
  // Styles may be revised several times before their sibling JSX exists.
  if (!files.length) return;
  const blockSources = await Promise.all(files.map((file) => (isJsx ? previous : read(file))));
  const trees = blockSources.map((text) => sourceTree(text, false));
  const roots = trees.flatMap(returnedJsx);
  const aliases = hierarchy.split('/').filter((_, i) => i % 2 === 1);
  for (const entry of candidates) {
    const page = await read(entry);
    const tree = sourceTree(page, false);
    const imports = tree.statements.flatMap((node) =>
      ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)
        ? [node.moduleSpecifier.text]
        : [],
    );
    const imported = imports
      .filter((name) => name.startsWith('.'))
      .map((name) => path.posix.join(path.posix.dirname(entry), name));
    if (
      imported.some((name) => {
        if (!name.split('/').includes('blocks')) return false;
        const directory = name.replace(/\/index(?:\.[jt]sx?)?$/, '');
        return directory === blockDirectory || blockDirectory.startsWith(directory + '/');
      }) ||
      (!isJsx && imported.includes(relative))
    )
      continue;
    const { mismatchedLabel, candidatesInPage, marked } = blockNodes(tree, roots, aliases);
    // A path in the restored snapshot can still contain only a page shell. Require
    // an anchor for historical files and an actual copied subtree for new files.
    const previouslySynced = assembly?.syncedPaths.has(relative);
    const historical =
      !assembly ||
      previouslySynced ||
      (assembly.initialPaths.has(entry) && assembly.initialPaths.has(relative));
    if (previouslySynced && candidates.length === 1 && !candidatesInPage.length)
      return conflict(`${entry} 中已同步的区块根节点已变化`);
    if (
      !candidatesInPage.length ||
      (!historical &&
        !candidatesInPage.some((node) => roots.some((root) => equivalentJsx(node, root))) &&
        !(
          isJsx &&
          candidatesInPage.some((node) =>
            returnedJsx(sourceTree(content, false)).some((root) => equivalentJsx(node, root)),
          )
        ))
    )
      continue;
    if (candidates.length !== 1) return conflict('存在多个候选页面入口');
    if (mismatchedLabel) return conflict(`${entry} 中区块标记与根节点归属不一致`);
    if (files.length !== 1 || roots.length !== 1) return conflict('无法唯一定位区块返回的 JSX');
    if (candidatesInPage.length !== 1)
      return conflict(`${entry} 中区块根节点匹配 ${candidatesInPage.length} 次`);
    assertParsed(tree);
    assertParsed(trees[0]);
    const root = roots[0],
      block = blockSources[0],
      target = candidatesInPage[0];
    if (isJsx) {
      const wrapsChange = changedRange(block, content);
      const updatedTree = sourceTree(content);
      const next = returnedJsx(updatedTree);
      if (next.length !== 1) return conflict('无法唯一定位修改后的区块 JSX');
      if (!wrapsChange(root, next[0])) {
        const updatedPage = flatLiteralUpdate(
          trees[0],
          updatedTree,
          tree,
          root,
          target,
          wrapsChange,
          next[0],
        );
        const rootId = attribute(root, 'data-node-id');
        if (
          updatedPage === undefined &&
          !(
            marked &&
            rootId &&
            rootId === attribute(next[0], 'data-node-id') &&
            rootId === attribute(target, 'data-node-id') &&
            flatModuleAlreadyApplied(trees[0], updatedTree, tree, root, next[0], target)
          )
        )
          return conflict(
            `改动超出 JSX，无法证明静态常量唯一、值一致且仅由目标子树引用；请先 read_file 读取 ${relative} 与 ${entry}，若本次仅改说明，请保留原说明；数据修改请仅替换区块中唯一 const 的初始化值。不要删除页面仍引用的常量或重写整个页面；共享依赖需显式整合`,
          );
        return {
          block: { path: relative, previous, content },
          page: { path: entry, previous: page, content: updatedPage ?? page },
        };
      }
      let original = root;
      let replacement = next[0];
      let destination = target;
      // A nested flat slot or a separate hand edit elsewhere in this block may differ.
      // Narrow only when the complete source delta lies inside one stable descendant.
      const oldNodes = identifiedDescendants(root);
      const nextNodes = identifiedDescendants(replacement);
      const pageNodes = identifiedDescendants(target);
      for (const [id, old] of oldNodes) {
        const updated = nextNodes.get(id);
        const copy = pageNodes.get(id);
        if (old && updated && copy && wrapsChange(old, updated)) {
          original = old;
          replacement = updated;
          destination = copy;
        }
      }
      const after = replacement.getText();
      // Do not introduce block-local bindings or unresolved child slots into the page scope.
      const unsafe = !safeExpressions(original, replacement) || /<__SUBSLOT__\b/.test(after);
      const alreadyApplied = !unsafe && equivalentJsx(destination, replacement);
      if (unsafe || (!alreadyApplied && !equivalentJsx(destination, original))) {
        // Reuse the identity indexes above. Ordinary successful JSX edits take the original path.
        const idsChanged =
          [...oldNodes.keys()].some((id) => !nextNodes.has(id)) ||
          [...nextNodes.keys()].some((id) => !oldNodes.has(id));
        const evidence = idsChanged
          ? flatLabelIds(original, replacement, destination, pageNodes)
          : undefined;
        if (evidence === undefined)
          return conflict(
            unsafe
              ? '新 JSX 依赖区块上下文或未展开的子区块'
              : `页面中的区块已有独立修改；请 read_file 读取 ${entry} 与 ${relative} 后定位实际运行差异。若仅改说明，请保留说明原文；不要重复写入同一批片段`,
          );
        return {
          block: { path: relative, previous, content },
          page: { path: entry, previous: page, content: evidence },
        };
      }
      return {
        block: { path: relative, previous, content },
        page: {
          path: entry,
          previous: page,
          content: alreadyApplied
            ? page
            : page.slice(0, destination.getStart()) + after + page.slice(destination.end),
        },
      };
    }
    const styleImports = imports.filter(
      (name) =>
        name.startsWith('./') && !name.slice(2).includes('/') && name.endsWith('.' + extension),
    );
    if (!styleImports.length && assembly && !previouslySynced) return;
    if (styleImports.length !== 1) return conflict(`${entry} 没有唯一匹配的同目录样式导入`);
    const stylePath = path.posix.join(path.posix.dirname(entry), styleImports[0]);
    let stylesheet: string;
    try {
      stylesheet = await read(stylePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && assembly && !previouslySynced)
        return;
      throw error;
    }
    const oldCss = injectFontFaces(relative, previous, []).trim();
    const newCss = injectFontFaces(relative, content, []).trim();
    const spans = styleSpans(stylesheet, oldCss);
    if (spans && /\/\/|\/\*/.test(oldCss) && /\/\/|\/\*/.test(newCss)) {
      let documented: string | undefined;
      try {
        const restored = styleWithOriginalNotes(oldCss, newCss);
        if (restored !== undefined) {
          documented = flatStyleValues(oldCss, restored, stylesheet);
          if (documented === undefined) return conflict('附带说明的样式值无法唯一同步');
        }
      } catch (error) {
        if (error instanceof ToolIssue) throw error;
        return conflict('样式说明包含工具指令或无法解析');
      }
      if (documented !== undefined)
        return {
          block: { path: relative, previous, content },
          page: { path: stylePath, previous: stylesheet, content: documented },
        };
    }
    if (spans && (spans.length !== 1 || stylesheet.includes(newCss))) {
      let updated: string | undefined;
      try {
        // A new section may contain its entire old section (for example an appended rule).
        // Check ownership before replaying the old span, which would duplicate the addition.
        const complete = newCss && stylesheet.includes(newCss) && styleSpans(stylesheet, newCss);
        if (complete && complete.length === 1) {
          const selectors = (text: string) =>
            parse(text)
              .nodes.filter((n) => n.type !== 'comment')
              .map((n) => (n.type === 'rule' ? n.selector : null));
          const oldNames = selectors(oldCss),
            newNames = selectors(newCss);
          const [start, end] = complete[0];
          const containsOld = spans.length === 1 && start <= spans[0][0] && end >= spans[0][1];
          if (
            oldNames.length &&
            !oldNames.includes(null) &&
            !newNames.includes(null) &&
            new Set(oldNames).size === oldNames.length &&
            new Set(newNames).size === newNames.length &&
            (containsOld || JSON.stringify(oldNames) === JSON.stringify(newNames)) &&
            !/@(?:import|use|forward)\b|url\s*\(/i.test(newCss)
          )
            updated = stylesheet;
          else if (spans.length === 1) return conflict('无法证明新旧样式段归属一致');
        }
        if (updated === undefined && spans.length !== 1)
          updated = flatStyleValues(oldCss, newCss, stylesheet);
      } catch (error) {
        if (error instanceof ToolIssue) throw error;
        return conflict('无法解析平铺样式声明');
      }
      if (updated !== undefined)
        return {
          block: { path: relative, previous, content },
          page: { path: stylePath, previous: stylesheet, content: updated },
        };
    }
    if (!previouslySynced && assembly && (spans === undefined || (!historical && !oldCss))) return;
    if (!spans || spans.length !== 1)
      return conflict(`${stylePath} 中旧样式段匹配 ${spans?.length ?? 0} 次`);
    if (/@(?:import|use|forward)\b|url\(\s*(?!['"]?(?:https?:|data:|\/|#))[^\s]/i.test(newCss))
      return conflict('区块样式含相对依赖，需要核对页面中的解析位置');
    try {
      const newRules = parse(newCss).nodes.filter((node) => node.type === 'rule');
      const oldSelectors = new Set(
        parse(oldCss).nodes.flatMap((node) => (node.type === 'rule' ? [node.selector] : [])),
      );
      const added = new Set(
        newRules.map((rule) => rule.selector).filter((name) => !oldSelectors.has(name)),
      );
      if (
        added.size &&
        parse(stylesheet).nodes.some((node) => node.type === 'rule' && added.has(node.selector))
      )
        return conflict('新增选择器在入口中已有独立样式');
    } catch (error) {
      if (error instanceof ToolIssue) throw error;
      return conflict('新样式无法解析');
    }
    const [start, end] = spans[0];
    return {
      block: { path: relative, previous, content },
      page: {
        path: stylePath,
        previous: stylesheet,
        content: stylesheet.slice(0, start) + newCss + stylesheet.slice(end),
      },
    };
  }
}

type Element = ts.JsxElement | ts.JsxSelfClosingElement | ts.JsxFragment;
function blockNodes(tree: ts.SourceFile, roots: Element[], aliases: string[]) {
  const marker = aliases.map((name) => 'sub-' + name).join(' > ');
  let mismatchedLabel = false;
  let marked = false;
  const candidatesInPage: Element[] = [];
  function visit(node: ts.Node) {
    if (element(node)) {
      const siblings: readonly ts.JsxChild[] =
        node.parent && (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))
          ? node.parent.children
          : [];
      const index = siblings.indexOf(node);
      let i = index - 1;
      while (i >= 0 && ts.isJsxText(siblings[i]) && !siblings[i].getText().trim()) i--;
      const label =
        i >= 0 && ts.isJsxExpression(siblings[i])
          ? /^\{\/\*\s*---\s*block:\s*(.*?)\s*---\s*\*\/\}$/s
              .exec(siblings[i].getText())?.[1]
              ?.split(/\s*>\s*/)
              .map((part) => part.replace(/(?:\s+·\s+[^>]+|\s*[（(][^>()（）]*[）)])$/u, ''))
              .join(' > ')
          : undefined;
      const alias = aliases[aliases.length - 1];
      if (ts.isJsxSelfClosingElement(node) && node.tagName.getText() === '__SUBSLOT__') return;
      const identified = roots.some((root) => {
        const rootId = attribute(root, 'data-node-id');
        const rootClass = attribute(root, 'className');
        return rootId
          ? attribute(node, 'data-node-id') === rootId
          : rootClass
              ?.split(/\s+/)
              .some((name) => name === alias || name.startsWith(alias + '-')) &&
              attribute(node, 'className') === rootClass;
      });
      if (label === marker) marked = true;
      if (identified && label && label !== marker) mismatchedLabel = true;
      if (identified || label === marker) candidatesInPage.push(node);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return { mismatchedLabel, candidatesInPage, marked };
}
function element(node: ts.Node): node is Element {
  return ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node);
}
function sourceTree(source: string, strict = true) {
  const tree = ts.createSourceFile(
    'flat.tsx',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  if (strict) assertParsed(tree);
  return tree;
}
function assertParsed(tree: ts.SourceFile) {
  if ((tree as ts.SourceFile & { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics.length)
    throw toolIssue(
      'EDIT_MATCH_INVALID',
      'VALIDATION_FAILED',
      { stage: 'tool', tool: 'write_file' },
      { detail: '平铺同步无法解析当前 JSX，请核对页面和区块。' },
    );
}
/** Select a top-level component return, excluding JSX returned by nested callbacks. */
function returnedJsx(tree: ts.SourceFile) {
  const roots: Element[] = [];
  function inspect(node: ts.Node) {
    if (ts.isReturnStatement(node) || ts.isArrowFunction(node)) {
      let value = ts.isReturnStatement(node) ? node.expression : node.body;
      while (value && ts.isParenthesizedExpression(value)) value = value.expression;
      if (value && element(value)) {
        roots.push(value);
        return;
      }
    }
    if (!element(node)) ts.forEachChild(node, inspect);
  }
  inspect(tree);
  return roots;
}
function identifiedDescendants(root: Element) {
  const ids = new Map<string, Element | null>();
  function visit(node: ts.Node) {
    if (element(node)) {
      const id = attribute(node, 'data-node-id');
      if (id) ids.set(id, ids.has(id) ? null : node);
    }
    ts.forEachChild(node, visit);
  }
  ts.forEachChild(root, visit);
  return ids;
}
function attribute(node: Element, name: string) {
  if (ts.isJsxFragment(node)) return;
  const tag = ts.isJsxElement(node) ? node.openingElement : node;
  for (const attr of tag.attributes.properties)
    if (
      ts.isJsxAttribute(attr) &&
      attr.name.getText() === name &&
      attr.initializer &&
      ts.isStringLiteral(attr.initializer)
    )
      return attr.initializer.text;
}
/** Compare the unchanged prefix and suffix once, including imports and surrounding handlers. */
function changedRange(before: string, after: string) {
  const length = Math.min(before.length, after.length);
  let prefix = 0,
    suffix = 0;
  while (prefix < length && before[prefix] === after[prefix]) prefix++;
  while (suffix < length && before[before.length - 1 - suffix] === after[after.length - 1 - suffix])
    suffix++;
  return (old: ts.Node, next: ts.Node) =>
    old.getStart() === next.getStart() &&
    old.getStart() <= prefix &&
    before.length - old.end === after.length - next.end &&
    before.length - old.end <= suffix;
}
/** Disregard indentation only in whitespace-only, multiline JSX text nodes. */
function comparable(node: Element) {
  const source = node.getSourceFile();
  let start = node.getStart();
  let text = '';
  function visit(child: ts.Node) {
    if (ts.isJsxText(child) && /^\s*[\r\n]\s*$/.test(child.getFullText())) {
      text += source.text.slice(start, child.pos) + '\n';
      start = child.end;
    } else ts.forEachChild(child, visit);
  }
  visit(node);
  return text + source.text.slice(start, node.end);
}
function equivalentJsx(a: Element, b: Element) {
  return comparable(a) === comparable(b);
}
/** A flat page can have its own notes and indentation around copied conditional labels.
 * Match only unique static text leaves; splice only the literal evidence attribute in the page.
 */
function flatLabelIds(
  before: Element,
  after: Element,
  page: Element,
  pageIds: ReturnType<typeof identifiedDescendants>,
) {
  type Label = { node: ts.JsxElement; id?: ts.JsxAttribute };
  function labels(root: Element) {
    const found = new Map<string, Label | null>();
    function visit(node: ts.Node, owner: string | undefined) {
      if (ts.isJsxElement(node) && node.children.length === 1 && ts.isJsxText(node.children[0])) {
        const tag = node.openingElement;
        const props = tag.attributes.properties;
        const id = props.find(
          (p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === 'data-node-id',
        );
        const text = node.children[0]
          .getFullText()
          .replace(/^[ \t]*\r?\n[ \t]*|[ \t]*\r?\n[ \t]*$/g, '');
        if (
          attribute(node, 'className') &&
          /^[a-z][\w-]*$/.test(tag.tagName.getText()) &&
          text &&
          !/[\r\n]/.test(text) &&
          props.length === (id ? 2 : 1) &&
          (!id || /^\s+data-node-id\s*=\s*(?:"[\w./:-]+"|'[\w./:-]+')$/.test(id.getFullText()))
        ) {
          const source = root.getSourceFile().text;
          const opening = id
            ? source.slice(tag.getStart(), id.pos) + source.slice(id.end, tag.end)
            : tag.getText();
          const key = JSON.stringify([owner, opening, text, node.closingElement.getText()]);
          found.set(key, found.has(key) ? null : { node, id });
        }
      }
      const nextOwner = (element(node) && attribute(node, 'data-node-id')) || owner;
      ts.forEachChild(node, (child) => visit(child, nextOwner));
    }
    const rootId = attribute(root, 'data-node-id');
    ts.forEachChild(root, (child) => visit(child, rootId));
    return found;
  }
  const next = labels(after);
  const changes: { key: string; old: Label; updated: Label }[] = [];
  const block = before.getSourceFile().text,
    desiredBlock = after.getSourceFile().text;
  let oldEnd = 0,
    nextEnd = 0;
  for (const [key, old] of labels(before)) {
    const updated = next.get(key);
    if (!old || !updated || old.id?.getText() === updated.id?.getText()) continue;
    if (
      updated.node.getStart() < nextEnd ||
      block.slice(oldEnd, old.node.getStart()) !==
        desiredBlock.slice(nextEnd, updated.node.getStart())
    )
      return;
    changes.push({ key, old, updated });
    oldEnd = old.node.end;
    nextEnd = updated.node.end;
  }
  if (!changes.length || block.slice(oldEnd) !== desiredBlock.slice(nextEnd)) return;

  const copies = labels(page);
  const removals: ts.JsxAttribute[] = [];
  for (const { key, old, updated } of changes) {
    const copy = copies.get(key);
    if (!copy) return;
    const prior = attribute(old.node, 'data-node-id');
    const desired = attribute(updated.node, 'data-node-id');
    const current = attribute(copy.node, 'data-node-id');
    if (prior && pageIds.has(prior) && pageIds.get(prior) !== copy.node) return;
    if (current && pageIds.get(current) !== copy.node) return;
    if (current === desired) continue;
    // A removal has a positive identity witness. A new binding needs the original
    // subtree proof or a page-first edit, never a guess based on a label alone.
    if (!prior || desired !== undefined || current !== prior || !copy.id) return;
    removals.push(copy.id);
  }
  let result = page.getSourceFile().text;
  for (const id of removals.sort((a, b) => b.pos - a.pos))
    result = result.slice(0, id.pos) + result.slice(id.end);
  return result;
}

/** Only reuse dynamic expressions and component names already present in the copied JSX. */
function safeExpressions(oldRoot: Element, nextRoot: Element) {
  function dependencies(root: Element) {
    const values = new Set<string>();
    function visit(node: ts.Node) {
      if (ts.isJsxExpression(node) && node.expression) {
        if (!ts.isLiteralExpression(node.expression)) values.add(node.expression.getText());
        return;
      }
      if (ts.isJsxSpreadAttribute(node)) values.add(node.getText());
      if (
        (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
        !/^[a-z][\w-]*$/.test(node.tagName.getText())
      )
        values.add(node.tagName.getText());
      ts.forEachChild(node, visit);
    }
    visit(root);
    return values;
  }
  const existing = dependencies(oldRoot);
  return [...dependencies(nextRoot)].every((value) => existing.has(value));
}
/** A rule's immediately preceding comment lines and a declaration's same-line trailing
 * comment have an unambiguous owner. Ignore changes to their prose only for changed values. */
function styleNotes(rule: Rule, decl: Declaration) {
  const notes: Comment[] = [];
  let node = rule.prev();
  let line = rule.source!.start!.line;
  while (
    node?.type === 'comment' &&
    node.source!.end!.line + 1 === line &&
    node.prev()?.source?.end?.line !== node.source!.start!.line
  ) {
    notes.unshift(node);
    line = node.source!.start!.line;
    node = node.prev();
  }
  const trailing = decl.next();
  if (trailing?.type === 'comment' && trailing.source!.start!.line === decl.source!.end!.line)
    notes.push(trailing);
  return notes;
}

/** Restore paired source notes before the existing whole-delta and unique-page-value proof.
 * Only the block keeps the new comments; page offsets always come from its own declarations. */
function styleWithOriginalNotes(before: string, after: string) {
  const oldTree = parse(before),
    nextTree = parse(after);
  const notes = new Map<Comment, string>();
  // Looking up by position is only a pairing hint. flatStyleValues still has to
  // prove selector/property uniqueness and reproduce the complete normalized delta.
  for (const [r, oldRule] of oldTree.nodes.entries()) {
    const rule = nextTree.nodes[r];
    if (oldRule.type !== 'rule' || rule?.type !== 'rule' || oldRule.selector !== rule.selector)
      continue;
    for (const [d, old] of oldRule.nodes.entries()) {
      const next = rule.nodes[d];
      if (
        old.type !== 'decl' ||
        next?.type !== 'decl' ||
        old.prop !== next.prop ||
        old.value === next.value
      )
        continue;
      const original = styleNotes(oldRule, old),
        desired = styleNotes(rule, next);
      if (original.length !== desired.length) continue;
      for (const [i, note] of desired.entries()) {
        const prior = original[i];
        if (prior.parent?.type !== note.parent?.type) continue;
        const a = before.slice(prior.source!.start!.offset, prior.source!.end!.offset);
        const b = after.slice(note.source!.start!.offset, note.source!.end!.offset);
        if (a === b) continue;
        if (a.slice(0, 2) !== b.slice(0, 2) || !plainFlatComment(a) || !plainFlatComment(b))
          throw new Error('style comment directive');
        notes.set(note, a);
      }
    }
  }
  if (!notes.size) return;
  for (const [note, original] of [...notes].sort(
    ([a], [b]) => b.source!.start!.offset - a.source!.start!.offset,
  ))
    after =
      after.slice(0, note.source!.start!.offset) + original + after.slice(note.source!.end!.offset);
  return after;
}

/** Match whole top-level rules, never a substring inside a comment, selector or nested rule. */
function styleSpans(page: string, oldCss: string) {
  if (!oldCss) return [];
  try {
    const nodes = parse(page).nodes;
    const blockNodes = parse(oldCss).nodes;
    const count = blockNodes.length;
    const selectors = new Set(
      blockNodes.filter((node) => node.type === 'rule').map((node) => node.selector),
    );
    const shared = nodes.filter((node) => node.type === 'rule' && selectors.has(node.selector));
    if (!shared.length && !page.includes(oldCss)) return undefined;
    if (
      !selectors.size ||
      shared.length !== blockNodes.filter((node) => node.type === 'rule').length
    )
      return [];
    const spans: [number, number][] = [];
    for (let i = 0; count && i + count <= nodes.length; i++) {
      const start = nodes[i].source!.start!.offset;
      const end = nodes[i + count - 1].source!.end!.offset;
      if (page.slice(start, end) === oldCss) spans.push([start, end]);
    }
    return spans;
  } catch {
    return [];
  }
}

/** Locate the owner for a direct page edit. This is advisory and never writes back into a block. */
export async function flatEditTarget(
  workspace: string,
  edited: string,
  content: string,
  known: ReadonlySet<string>,
) {
  if (
    edited.split('/').includes('blocks') ||
    !/\.(?:[jt]sx|scss|css|less)$/.test(edited) ||
    !known.has(edited)
  )
    return;
  const dir = path.posix.dirname(edited);
  const scripts = [...known].filter(
    (name) => path.posix.dirname(name) === dir && /\.[jt]sx$/.test(name),
  );
  const conventional = scripts.filter((name) =>
    /^(index|App|Page)\.[jt]sx$/i.test(path.posix.basename(name)),
  );
  const entries = conventional.length ? conventional : scripts;
  if (entries.length !== 1) return;
  const entry = entries[0],
    jsx = /\.[jt]sx$/.test(edited);
  if (jsx && entry !== edited) return;
  const blocks = [...known].filter(
    (name) =>
      /(?:^|\/)blocks\/[^/]+\/index\.[jt]sx$/.test(name) &&
      [dir, path.posix.dirname(dir)].includes(
        name.split('/').slice(0, name.split('/').indexOf('blocks')).join('/') || '.',
      ),
  );
  if (!blocks.length) return;
  const read = async (name: string) =>
    fs.readFile(await resolveWorkspacePath(workspace, name), 'utf8');
  const previous = await read(edited);
  if (previous === content) return;
  const tree = sourceTree(jsx ? previous : await read(entry));
  const next = jsx ? sourceTree(content) : undefined;
  const imports = tree.statements.flatMap((node) =>
    ts.isImportDeclaration(node) &&
    ts.isStringLiteral(node.moduleSpecifier) &&
    node.moduleSpecifier.text.startsWith('.')
      ? [path.posix.join(dir, node.moduleSpecifier.text)]
      : [],
  );
  if (!jsx && !imports.includes(edited)) return;
  const hits = new Set<string>();
  for (const file of blocks) {
    const directory = path.posix.dirname(file);
    if (
      imports.some(
        (name) =>
          directory === name.replace(/\/index(?:\.[jt]sx?)?$/, '') ||
          directory.startsWith(name + '/'),
      )
    )
      continue;
    const blockTree = sourceTree(await read(file), false);
    const roots = returnedJsx(blockTree);
    if (roots.length !== 1) continue;
    const parts = file.split('/');
    const aliases = parts.slice(parts.indexOf('blocks')).filter((_, i) => i % 2 === 1);
    const { mismatchedLabel, candidatesInPage } = blockNodes(tree, roots, aliases);
    if (mismatchedLabel || candidatesInPage.length !== 1) continue;
    const target = candidatesInPage[0];
    if (next) {
      const changed = blockNodes(next, roots, aliases);
      if (
        !changed.mismatchedLabel &&
        changed.candidatesInPage.length === 1 &&
        !equivalentJsx(target, changed.candidatesInPage[0])
      )
        hits.add(file);
      else if (
        flatLiteralUpdate(
          tree,
          next,
          blockTree,
          target,
          roots[0],
          (a, b) => a.getText() !== b.getText(),
        ) !== undefined
      )
        hits.add(file);
    } else {
      const suffix = edited.endsWith('.module' + path.posix.extname(edited))
        ? '.module' + path.posix.extname(edited)
        : path.posix.extname(edited);
      const style = directory + '/index' + suffix;
      if (
        known.has(style) &&
        !imports.includes(style) &&
        flatStyleValues(previous, content, await read(style), 'hint') !== undefined
      )
        hits.add(style);
    }
  }
  if (hits.size === 1) return [...hits][0];
}
