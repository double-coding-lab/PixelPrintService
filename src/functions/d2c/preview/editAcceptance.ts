import path from 'node:path';
import ts from 'typescript';
import { copyEditChanges } from '../run/ruleScan/copyEdit';
import type { PreviewInspectionOptions } from './interaction';

type Label = { selector: string; text: string };
export type EditMinimum = {
  labels: Label[];
  motion: boolean;
  motionSelector?: string;
  fullPage: boolean;
  styleSelector?: string;
};

/** 只推导新引入且唯一的播放器直系容器。无法证明唯一时由模型明确指定。 */
function playerContainer(file: string, content: string) {
  const tree = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  if ((tree as ts.SourceFile & { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics.length)
    return;
  const players: ts.Node[] = [];
  function visit(node: ts.Node) {
    if (
      (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) &&
      /^(?:LottieAsync|Lottie)$/i.test(
        (ts.isJsxElement(node) ? node.openingElement : node).tagName.getText(tree),
      )
    )
      players.push(node);
    ts.forEachChild(node, visit);
  }
  visit(tree);
  const parent = players[0]?.parent;
  if (
    players.length !== 1 ||
    !parent ||
    !ts.isJsxElement(parent) ||
    !/^[a-z][\w-]*$/.test(parent.openingElement.tagName.getText(tree))
  )
    return;
  const attrs = parent.openingElement.attributes.properties;
  if (attrs.some(ts.isJsxSpreadAttribute)) return;
  for (const name of ['data-node-id', 'id', 'className']) {
    const attr = attrs.find((a) => ts.isJsxAttribute(a) && a.name.getText(tree) === name);
    if (
      !attr ||
      !ts.isJsxAttribute(attr) ||
      !attr.initializer ||
      !ts.isStringLiteral(attr.initializer)
    )
      continue;
    const value = attr.initializer.text;
    if (name === 'data-node-id' && /^[\w:;/-]{1,200}$/.test(value))
      return '[data-node-id="' + value + '"]';
    if (/^[a-z_][\w-]{0,199}$/i.test(value)) return (name === 'id' ? '#' : '.') + value;
  }
}

/** 只从本轮保存前后对应文件确定静态文字，平铺同步的相同节点只验一次。 */
export function editMinimum(
  files: Map<string, string>,
  changes: Map<string, string>,
  entry: string,
  request: string,
  scope?: string,
): EditMinimum | undefined {
  if (!changes.size) return;
  const prefix = path.posix.dirname(entry) + '/';
  const labels = new Map<string, string>();
  let motionSelector: string | undefined;
  let staticOnly = true,
    stylesOnly = true,
    structure = false,
    motion = false;
  for (const [file, content] of changes) {
    if (!file.startsWith(prefix)) return;
    const original = files.get(file);
    if (/\.s?css$/i.test(file)) {
      staticOnly = false;
      continue;
    }
    stylesOnly = false;
    const small = original && original.length <= 512000 && content.length <= 512000;
    const copy = small ? copyEditChanges(file, original, content) : undefined;
    if (!copy) {
      staticOnly = false;
      if (!small || /\.[jt]sx?$/.test(file)) {
        structure = true;
        if (
          /\blottie(?:async)?\b|<animated\b/i.test(content) &&
          /播放|动效|动画|lottie|animation/i.test(request) &&
          !/移除|删除|关闭动画|停止播放/.test(request)
        ) {
          motionSelector =
            !motion && small && !/<(?:LottieAsync|Lottie)\b/i.test(original)
              ? playerContainer(file, content)
              : undefined;
          motion = true;
        }
      }
      continue;
    }
    for (const { id, after } of copy) {
      if (
        !/^[\w:;/-]{1,200}$/.test(id) ||
        after.length > 256 ||
        /[\r\n]|&(?:#\d+|\w+);/.test(after) ||
        (labels.has(id) && labels.get(id) !== after)
      ) {
        staticOnly = false;
        continue;
      }
      labels.set(id, after);
    }
  }
  const simple = staticOnly && labels.size <= 6;
  return {
    labels: simple
      ? [...labels].map(([id, text]) => ({ selector: '[data-node-id="' + id + '"]', text }))
      : [],
    motion,
    ...(motionSelector ? { motionSelector } : {}),
    fullPage: structure || (!simple && !stylesOnly) || !scope,
    ...(stylesOnly && scope && /^[\w:;/-]{1,200}$/.test(scope)
      ? { styleSelector: '[data-node-id="' + scope + '"]' }
      : {}),
  };
}

/** 不截掉模型原有的检查。空间不足或有状态切换时，交给独立的默认态预览。 */
export function withEditAssertions(plan: PreviewInspectionOptions, minimum?: EditMinimum) {
  if (!minimum || plan.actions?.some((action) => action.type !== 'expect') || plan.focusSelector)
    return plan;
  const actions = [...(plan.actions ?? [])];
  const layout = [...(plan.layoutChecks ?? [])];
  const selectors = new Set(minimum.labels.map((label) => label.selector));
  if (minimum.styleSelector) selectors.add(minimum.styleSelector);
  for (const selector of selectors) {
    if (
      !actions.some((a) => a.type === 'expect' && a.selector === selector && a.state === 'visible')
    )
      actions.push({ type: 'expect', state: 'visible', selector });
    const text = minimum.labels.find((label) => label.selector === selector)?.text;
    if (
      text !== undefined &&
      !actions.some(
        (a) =>
          a.type === 'expect' && a.selector === selector && a.state === 'text' && a.text === text,
      )
    )
      actions.push({ type: 'expect', state: 'text', text, selector });
    const index = layout.findIndex((c) => c.selector === selector);
    if (index === -1) layout.push({ selector, overflow: true });
    else layout[index] = { ...layout[index], overflow: true };
  }
  if (actions.length > 12 || layout.length > 32) return plan;
  return {
    ...plan,
    ...(minimum.motion && minimum.motionSelector && !plan.animation
      ? { animation: { selector: minimum.motionSelector } }
      : {}),
    ...(minimum.fullPage ? { fullPage: true } : {}),
    ...(actions.length ? { actions } : {}),
    ...(layout.length ? { layoutChecks: layout } : {}),
  };
}
