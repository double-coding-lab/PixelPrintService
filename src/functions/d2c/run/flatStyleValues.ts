import { parse } from 'postcss-scss';
import type { Declaration, Root } from 'postcss';

type Edit = { start: number; end: number; text: string };
function apply(source: string, edits: Edit[]) {
  for (const edit of edits.sort((a, b) => b.start - a.start))
    source = source.slice(0, edit.start) + edit.text + source.slice(edit.end);
  return source;
}
/** Match only simple CSS word/length lists. Leave comments, separators and priority untouched. */
function tokens(source: string, decl: Declaration) {
  const start = decl.source!.start!.offset + decl.prop.length + (decl.raws.between ?? ':').length;
  const raw = decl.raws.value?.raw ?? decl.value;
  if (source.slice(start, start + raw.length) !== raw) return;
  const result: Edit[] = [];
  const pattern = /\s+|\/\*[\s\S]*?\*\/|(?:-?(?:\d*\.\d+|\d+)(?:%|[a-zA-Z]+)?|[a-zA-Z][\w-]*)/gy;
  let end = 0;
  while (end < raw.length) {
    const match = pattern.exec(raw);
    if (!match) return;
    if (!/^\s|^\/\*/.test(match[0]))
      result.push({ start: start + end, end: start + pattern.lastIndex, text: match[0] });
    end = pattern.lastIndex;
  }
  return result;
}
function declarations(tree: Root) {
  const result: Declaration[] = [];
  tree.walkDecls((node) => {
    result.push(node);
  });
  return result;
}
function uniqueDeclaration(tree: Root, selector: string, prop: string) {
  const rules = tree.nodes.filter((node) => node.type === 'rule' && node.selector === selector);
  if (rules.length !== 1 || rules[0].type !== 'rule') return;
  const found = rules[0].nodes.filter(
    (node) => node.type === 'decl' && node.prop.toLowerCase() === prop.toLowerCase(),
  );
  if (found.length === 1 && found[0].type === 'decl') return found[0];
}

/** Replay only value-token edits in unique top-level selectors. Verify the entire source delta
 * before returning a page so one unsafe declaration rejects the whole batch. */
export function flatStyleValues(before: string, after: string, page: string) {
  const oldTree = parse(before),
    nextTree = parse(after),
    pageTree = parse(page);
  const oldDecls = declarations(oldTree),
    nextDecls = declarations(nextTree);
  if (oldDecls.length !== nextDecls.length) return;
  const blockEdits: Edit[] = [],
    pageEdits: Edit[] = [];
  for (const [i, old] of oldDecls.entries()) {
    const next = nextDecls[i];
    if (old.value === next.value) continue;
    const rule = old.parent;
    if (
      rule?.type !== 'rule' ||
      rule.parent !== oldTree ||
      uniqueDeclaration(oldTree, rule.selector, old.prop) !== old ||
      uniqueDeclaration(nextTree, rule.selector, old.prop) !== next
    )
      return;
    const copy = uniqueDeclaration(pageTree, rule.selector, old.prop);
    if (!copy || !!copy.important !== !!old.important) return;
    const a = tokens(before, old),
      b = tokens(after, next),
      c = tokens(page, copy);
    if (!a || !b || !c || a.length !== b.length || a.length !== c.length) return;
    for (const [j, token] of a.entries()) {
      if (c[j].text !== token.text) return;
      if (b[j].text === token.text) continue;
      blockEdits.push({ ...token, text: b[j].text });
      pageEdits.push({ ...c[j], text: b[j].text });
    }
  }
  if (blockEdits.length && apply(before, blockEdits) === after) return apply(page, pageEdits);
}
