import { posix } from 'node:path';
import ts from 'typescript';
import { allowedSceneKey, type SceneGroup } from '../../../shared/previewScenes';
import { dependencyCandidates, type PreviewSnapshotFile } from './session';

/** 只识别静态参数读取，绝不执行生成代码。 */
function inspectSource(file: ts.SourceFile, groups: Map<string, SceneGroup>, actions: Set<string>) {
  const params = new Set<string>();
  const bindings = new Map<string, string>();
  const labels = new Map<string, SceneGroup>();
  const literal = (n: ts.Node | undefined) =>
    n && (ts.isStringLiteralLike(n) || ts.isNumericLiteral(n)) ? n.text : undefined;
  for (const match of file.text.matchAll(
    /^[ \t]*\/\/[ \t]*@param[ \t]+([\w.-]+)[ \t]+(\S+)[ \t]+(.+)$/gm,
  )) {
    const [, key, label, items] = match;
    if (!allowedSceneKey(key)) continue;
    const options = items
      .split(/\s+/)
      .slice(0, 12)
      .flatMap((item) => {
        const pair = /^([\w.-]{1,64})=([^=]{1,24})$/.exec(item);
        return pair ? [{ value: pair[1], label: pair[2] }] : [];
      });
    labels.set(key, {
      key,
      label: label.slice(0, 24),
      options: [...new Map(options.map((item) => [item.value, item])).values()],
    });
  }
  function unwrap(node: ts.Expression): ts.Expression {
    while (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node)
    )
      node = node.expression;
    return node;
  }
  function container(node: ts.Expression) {
    const value = unwrap(node);
    return (
      (ts.isIdentifier(value) && params.has(value.text)) ||
      (ts.isNewExpression(value) &&
        ts.isIdentifier(value.expression) &&
        value.expression.text === 'URLSearchParams' &&
        /^(?:window\.)?location\.search$/.test(value.arguments?.[0]?.getText(file) ?? '')) ||
      (ts.isCallExpression(value) &&
        ts.isIdentifier(value.expression) &&
        value.expression.text === 'useSearchParams') ||
      (ts.isPropertyAccessExpression(value) && value.name.text === 'params') ||
      (ts.isIdentifier(value) && value.text === 'params' && !bindings.has(value.text))
    );
  }
  function read(node: ts.Expression): string | undefined {
    const value = unwrap(node);
    if (ts.isCallExpression(value) && ts.isPropertyAccessExpression(value.expression)) {
      const fn = value.expression;
      if ((fn.name.text === 'get' && container(fn.expression)) || fn.name.text === 'getParam')
        return literal(value.arguments[0]);
    }
    if (
      ts.isPropertyAccessExpression(value) &&
      value.name.text !== 'get' &&
      container(value.expression)
    )
      return value.name.text;
    if (ts.isElementAccessExpression(value) && container(value.expression))
      return literal(value.argumentExpression);
    if (ts.isIdentifier(value)) return bindings.get(value.text);
  }
  function add(key?: string, value?: string) {
    if (!key || !allowedSceneKey(key) || (!groups.has(key) && groups.size >= 12)) return;
    const group: SceneGroup = groups.get(key) ??
      labels.get(key) ?? { key, label: key, options: [] };
    groups.set(key, group);
    if (
      value &&
      value.length <= 64 &&
      group.options.length < 12 &&
      !group.options.some((o) => o.value === value)
    )
      group.options.push({ value, label: value });
  }
  function visit(n: ts.Node) {
    // useState(() => { try { return ...get(key) } catch { return null } }) 只认静态读取。
    if (
      ts.isVariableDeclaration(n) &&
      ts.isArrayBindingPattern(n.name) &&
      n.initializer &&
      ts.isCallExpression(n.initializer) &&
      /^(?:React\.)?useState$/.test(n.initializer.expression.getText(file))
    ) {
      const first = n.name.elements[0];
      const arg = n.initializer.arguments[0];
      if (first && ts.isBindingElement(first) && ts.isIdentifier(first.name) && arg) {
        const keys = new Set<string>();
        const collect = (node: ts.Node) => {
          if (ts.isFunctionLike(node)) return;
          if (ts.isReturnStatement(node) && node.expression) {
            const key = read(node.expression);
            if (key) keys.add(key);
          } else ts.forEachChild(node, collect);
        };
        if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) {
          if (ts.isBlock(arg.body)) collect(arg.body);
          else {
            const key = read(arg.body);
            if (key) keys.add(key);
          }
        } else {
          const key = read(arg);
          if (key) keys.add(key);
        }
        if (keys.size === 1) {
          const [key] = keys;
          bindings.set(first.name.text, key);
          add(key);
        }
      }
    }
    if (ts.isVariableDeclaration(n) && n.initializer && ts.isIdentifier(n.name)) {
      const init = unwrap(n.initializer);
      if (container(init)) params.add(n.name.text);
      const fallback =
        ts.isBinaryExpression(init) &&
        [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(
          init.operatorToken.kind,
        )
          ? init
          : undefined;
      const key = read(fallback?.left ?? init);
      if (key) {
        bindings.set(n.name.text, key);
        add(key, fallback ? literal(fallback.right) : undefined);
      }
    }
    if (
      ts.isBinaryExpression(n) &&
      ['===', '==', '!==', '!='].includes(n.operatorToken.getText(file))
    ) {
      add(read(n.left), literal(n.right));
      add(read(n.right), literal(n.left));
    }
    if (ts.isSwitchStatement(n)) {
      const key = read(n.expression);
      for (const clause of n.caseBlock.clauses)
        if (ts.isCaseClause(clause)) add(key, literal(clause.expression));
    }
    if (
      ts.isCallExpression(n) ||
      ts.isPropertyAccessExpression(n) ||
      ts.isElementAccessExpression(n)
    )
      add(read(n));
    if ((ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) && actions.size < 16) {
      const element = ts.isJsxElement(n) ? n.openingElement : n;
      const attrs = element.attributes.properties.filter(ts.isJsxAttribute);
      if (attrs.some((a) => ['onPress', 'onClick'].includes(a.name.getText(file)))) {
        const label =
          literal(
            attrs.find((a) => ['aria-label', 'accessibilityLabel'].includes(a.name.getText(file)))
              ?.initializer,
          ) ??
          (ts.isJsxElement(n) && n.children.length === 1 && ts.isJsxText(n.children[0])
            ? n.children[0].text.trim()
            : undefined);
        if (label && label.length <= 32) actions.add(label);
      }
    }
    ts.forEachChild(n, visit);
  }
  visit(file);
}

/** 按入口遍历有限的静态依赖，避免读取图片、无关页面或整个对话历史。 */
export async function discoverPreviewScenes(
  entry: string,
  snapshot: PreviewSnapshotFile[],
  load: (file: PreviewSnapshotFile) => Promise<string | null>,
) {
  const files = new Map(
    snapshot
      .filter((f) => f.kind === 'source' && /\.[jt]sx?$/.test(f.path))
      .map((f) => [f.path, f]),
  );
  const pending = new Set([entry]);
  const groups = new Map<string, SceneGroup>();
  const actions = new Set<string>();
  let remaining = 1024 * 1024;
  for (const path of pending) {
    const file = files.get(path);
    if (!file || file.size > remaining) continue;
    remaining -= file.size;
    const text = await load(file);
    if (!text) continue;
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    inspectSource(source, groups, actions);
    for (const stmt of source.statements) {
      if (pending.size >= 16) break;
      if (
        !(ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) ||
        !stmt.moduleSpecifier ||
        !ts.isStringLiteral(stmt.moduleSpecifier)
      )
        continue;
      const spec = stmt.moduleSpecifier.text;
      if (!spec.startsWith('.')) continue;
      const dep = dependencyCandidates(posix.join(posix.dirname(path), spec)).find((p) =>
        files.has(p),
      );
      if (dep) pending.add(dep);
    }
  }
  return { groups: [...groups.values()].filter((g) => g.options.length), actions: [...actions] };
}
