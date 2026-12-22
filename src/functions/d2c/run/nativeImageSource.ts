import path from 'node:path';
import ts from 'typescript';

const image = /\.(?:png|jpe?g|gif|webp|avif|bmp|svg|ico)$/i;
const local = /^(?:\.\.?\/|\/?(?:assets|static|images)\/|@Images\/|@\/)/;

/**
 * 仅改写语法树中的静态切图引用。返回 null 表示存在无法安全转换的本地图。
 * 校验时不提供地址表，任何残留引用都要交给生成器纠正。
 */
export function nativeImageSource(
  target: 'rn' | 'xtaro',
  file: string,
  source: string,
  urls?: Readonly<Record<string, string>>,
): string | null {
  if (!/\.[cm]?[jt]sx?$/i.test(file) || !/\.(?:png|jpe?g|gif|webp|avif|bmp|svg|ico)/i.test(source))
    return source;
  const tree = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    /\.[cm]?ts$/i.test(file) ? ts.ScriptKind.TS : ts.ScriptKind.TSX,
  );
  const edits: { start: number; end: number; text: string }[] = [];
  let invalid = false;

  /** 对象的 uri 字段和 src 属性接收字符串，RN source 接收图片源对象。 */
  function replace(
    node: ts.Node,
    ref: string,
    kind: 'source' | 'string' | 'default',
    binding?: string,
  ) {
    const asset = ref.split(/[?#]/, 1)[0];
    if (!image.test(asset) || !local.test(asset)) return;
    const key = asset.startsWith('.')
      ? path.posix.join(path.posix.dirname(file), asset)
      : path.posix.normalize(asset.replace(/^@Images\//, 'assets/').replace(/^@?\//, ''));
    const url = urls?.[key];
    if (key.startsWith('../') || !url || !/^https?:\/\//i.test(url)) {
      invalid = true;
      return;
    }
    const literal = JSON.stringify(url);
    let value =
      kind === 'source' || (kind === 'default' && target === 'rn')
        ? `{ uri: ${literal} }`
        : literal;
    if (binding) value = `const ${binding} = ${value};`;
    else if (ts.isJsxAttribute(node.parent)) value = `{${value}}`;
    edits.push({ start: node.getStart(tree), end: node.end, text: value });
  }
  function visit(node: ts.Node) {
    if (invalid) return;
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      if (clause?.name && !clause.namedBindings && !clause.isTypeOnly)
        replace(node, node.moduleSpecifier.text, 'default', clause.name.text);
      else if (local.test(node.moduleSpecifier.text) && image.test(node.moduleSpecifier.text))
        invalid = true;
      return;
    }
    const required =
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'require' &&
      node.arguments.length === 1;
    const literal = required ? node.arguments[0] : node;
    if (ts.isStringLiteralLike(literal)) {
      const parent = ts.isJsxExpression(node.parent) ? node.parent.parent : node.parent;
      const prop =
        ts.isJsxAttribute(parent) || ts.isPropertyAssignment(parent)
          ? parent.name.getText(tree).replace(/['"]/g, '')
          : '';
      if (prop === 'uri' || prop === 'src') replace(node, literal.text, 'string');
      else if (prop === 'source') replace(node, literal.text, 'source');
      else if (required) replace(node, literal.text, 'default');
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  if (invalid) return null;
  if (!edits.length) return source;
  let cursor = 0;
  const parts: string[] = [];
  for (const edit of edits) {
    parts.push(source.slice(cursor, edit.start), edit.text);
    cursor = edit.end;
  }
  return parts.join('') + source.slice(cursor);
}
