import ts from 'typescript';

export type CopyChange = { id: string; before: string; after: string; branch?: string };

type Slot = { literal: ts.JsxText | ts.StringLiteralLike; branch?: string };

/** 仅沿三元表达式的结果分支取静态文案。条件、括号与引号均留在逐字比较的源码中。 */
function literalSlots(expr: ts.Expression, slots: Slot[], branch = ''): boolean {
  if (ts.isParenthesizedExpression(expr)) return literalSlots(expr.expression, slots, branch);
  if (ts.isConditionalExpression(expr))
    return (
      literalSlots(expr.whenTrue, slots, branch + 'T') &&
      literalSlots(expr.whenFalse, slots, branch + 'F')
    );
  if (!ts.isStringLiteralLike(expr) || !expr.text.trim()) return false;
  slots.push({ literal: expr, branch: branch || undefined });
  return true;
}

/** 掩去唯一节点的直接文案，保留属性、注释、依赖、分支条件与其他全部字节。 */
function textSlots(file: string, source: string) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  if ((tree as ts.SourceFile & { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics.length)
    return;
  const parts: string[] = [];
  const labels: { id: string; text: string; value: string; branch?: string }[] = [];
  const idsSeen = new Map<string, number>();
  let offset = 0;
  let ambiguous = false;
  function visit(node: ts.Node, allowText = true) {
    if (ts.isJsxAttribute(node) && node.name.getText(tree) === 'data-node-id') {
      const init = node.initializer;
      const value = init && ts.isJsxExpression(init) ? init.expression : init;
      if (value && ts.isStringLiteralLike(value))
        idsSeen.set(value.text, (idsSeen.get(value.text) ?? 0) + 1);
      else ambiguous = true;
    }
    if (allowText && ts.isJsxElement(node)) {
      const children = node.children.filter((c) => !ts.isJsxText(c) || c.text.trim());
      const child = children[0];
      const attributes = node.openingElement.attributes.properties;
      const ids = attributes.filter(
        (a) => ts.isJsxAttribute(a) && a.name.getText(tree) === 'data-node-id',
      );
      const id = ids[0];
      if (
        children.length === 1 &&
        ids.length === 1 &&
        !attributes.some(ts.isJsxSpreadAttribute) &&
        ts.isJsxAttribute(id) &&
        id.initializer &&
        ts.isStringLiteral(id.initializer)
      ) {
        const slots: Slot[] = [];
        if (ts.isJsxText(child)) slots.push({ literal: child });
        else if (
          ts.isJsxExpression(child) &&
          !child.dotDotDotToken &&
          child.expression &&
          !literalSlots(child.expression, slots)
        )
          slots.length = 0;
        for (const { literal, branch } of slots) {
          const quoted = !ts.isJsxText(literal);
          const start = quoted ? literal.getStart(tree) + 1 : literal.pos;
          const end = literal.end - Number(quoted);
          parts.push(source.slice(offset, start));
          labels.push({
            id: id.initializer.text,
            text: source.slice(start, end),
            value: literal.text,
            branch,
          });
          offset = end;
        }
      }
    }
    ts.forEachChild(node, (child) =>
      visit(
        child,
        allowText &&
          !ts.isJsxAttribute(node) &&
          !ts.isJsxSpreadAttribute(node) &&
          !(ts.isConditionalExpression(node) && child === node.condition),
      ),
    );
  }
  visit(tree);
  if (ambiguous) return;
  parts.push(source.slice(offset));
  return { parts, labels, idsSeen };
}

/** 比较保存前后的真实源码；不根据用户措辞、工具名或模型自报缩小检查范围。 */
export function copyEditChanges(file: string, before: string, after: string) {
  if (!/\.[jt]sx$/.test(file)) return;
  const a = textSlots(file, before);
  const b = textSlots(file, after);
  if (!a || !b || a.parts.length !== b.parts.length || a.parts.some((s, i) => s !== b.parts[i]))
    return;
  const changed: CopyChange[] = [];
  for (const [i, label] of a.labels.entries()) {
    const next = b.labels[i];
    if (label.id !== next.id || label.branch !== next.branch) return;
    if (label.text === next.text) continue;
    if (!label.id.trim() || a.idsSeen.get(label.id) !== 1 || b.idsSeen.get(label.id) !== 1) return;
    changed.push({
      id: label.id,
      before: label.value,
      after: next.value,
      ...(label.branch ? { branch: label.branch } : {}),
    });
  }
  if (changed.length) return changed;
}

/** 同一节点修改多个分支时对外只报告一次，分支文案仅供本轮核验。 */
export function copyEditNodes(file: string, before: string, after: string) {
  const changes = copyEditChanges(file, before, after);
  if (changes) return [...new Set(changes.map((change) => change.id))];
}

/** 增量路径也必须取得冻结脚本的全部规则结果，崩溃警告不能算已执行。 */
export function completeCopyCheck(
  output: string,
  target: string,
  mode: 'merge' | 'block' = 'merge',
) {
  let report;
  try {
    report = JSON.parse(output);
  } catch {
    return false;
  }
  return (
    report?.ok === true &&
    Array.isArray(report.violations) &&
    !report.violations.length &&
    Array.isArray(report.failed) &&
    !report.failed.length &&
    completeRuleSet(report, target, mode)
  );
}

/** 通过项和失败项必须恰好覆盖全部冻结规则，不能遗漏、重复或跳过。 */
export function completeRuleSet(
  report: Record<string, unknown>,
  target: string,
  mode: 'merge' | 'block',
) {
  if (!Array.isArray(report?.passed) || !Array.isArray(report.failed)) return false;
  const required =
    'R01 R02 R03 R04 R05 R06 R08 R09 R12 R14 R16 R17 R18 R19 R20 R21 R22 R23 R24'.split(' ');
  if (target !== 'h5') {
    required.push('RN01', 'RN02', 'RN03', 'RN04');
    if (mode === 'merge') {
      if (
        (report.imageCoverage as { requiredFailures?: number } | undefined)?.requiredFailures !== 0
      )
        return false;
      required.push('RN-IMAGE-COVERAGE');
    }
  }
  return (
    Array.isArray(report.skipped) &&
    report.skipped.length === 0 &&
    [report.checked, [...report.passed, ...report.failed]].every(
      (list) =>
        Array.isArray(list) &&
        list.length === required.length &&
        required.every((id) => list.includes(id)),
    ) &&
    Array.isArray(report.warnings) &&
    report.warnings.every(
      (warning: { reason?: string }) =>
        typeof warning?.reason === 'string' && !/rule crashed|skipped via/i.test(warning.reason),
    )
  );
}
