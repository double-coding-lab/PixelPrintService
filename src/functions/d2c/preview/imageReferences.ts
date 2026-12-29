import ts from 'typescript';

const image = /\.(?:avif|gif|ico|jpe?g|png|svg|webp)(?:[?#]|$)/i;

/** 仅折叠字符串表达式，绝不求值函数、属性或页面代码。域名必须完整出现在原文中。 */
function joinedImages(text: string, limit: number) {
  const urls = new Set<string>();
  const bindings = new Map<string, string>();
  const ast = ts.createSourceFile(
    'bundle.js',
    text,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.JS,
  );
  let budget = 150_000;
  function resolve(node: ts.Expression, depth = 0): string | undefined {
    if (depth > 16 || --budget < 0) return;
    if (ts.isStringLiteralLike(node)) return node.text.length <= 2048 ? node.text : undefined;
    if (ts.isIdentifier(node)) return bindings.get(node.text);
    if (ts.isParenthesizedExpression(node)) return resolve(node.expression, depth + 1);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = resolve(node.left, depth + 1);
      const right = resolve(node.right, depth + 1);
      if (left !== undefined && right !== undefined && left.length + right.length <= 2048)
        return left + right;
    }
    if (ts.isTemplateExpression(node)) {
      let value = node.head.text;
      for (const span of node.templateSpans) {
        const part = resolve(span.expression, depth + 1);
        if (part === undefined || value.length + part.length + span.literal.text.length > 2048)
          return;
        value += part + span.literal.text;
      }
      return value;
    }
  }

  /** Vite 的模块级常量有时在压缩后成为 var。只收集同一作用域中已出现的静态声明。 */
  function visit(node: ts.Node) {
    if (--budget < 0 || urls.size >= limit || ts.isFunctionLike(node) || ts.isBlock(node)) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const value = resolve(node.initializer);
      if (value !== undefined) bindings.set(node.name.text, value);
      else bindings.delete(node.name.text);
    }
    if (
      ts.isTemplateExpression(node) ||
      (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
    ) {
      const url = resolve(node);
      if (url && image.test(url) && /^https?:\/\//.test(url)) urls.add(url);
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return urls;
}

/** 直链走原扫描路径，仅在包含目录前缀的 JS 包中补全模板和字符串拼接。 */
export function* imageReferences(
  files: Array<{ content: Buffer; mimeType: string }>,
  limit: number,
) {
  let parseBytes = 4 * 1024 * 1024;
  for (const file of files) {
    if (!/^(?:text\/|application\/(?:javascript|json)|image\/svg\+xml)/.test(file.mimeType))
      continue;
    const raw = file.content.toString('utf8');
    const text = raw.replace(/\\\//g, '/').replace(/&amp;/g, '&');
    const canParse = /javascript/.test(file.mimeType) && file.content.length <= parseBytes;
    const prefixes = new Set<string>();
    const pending = new Set<string>();
    for (const [literal] of text.matchAll(/https?:\/\/[^\s"'`<>()\\]+/g)) {
      if (literal.length > 2048 || literal.includes('${')) continue;
      const directory = literal.endsWith('/');
      if (
        canParse &&
        prefixes.size < limit &&
        /^https?:\/\/[^/?#]+(?:\/[^?#]*)?$/.test(literal) &&
        (directory || !image.test(literal))
      ) {
        prefixes.add(directory ? literal : literal + '/');
        if (!directory) pending.add(literal);
      } else if (!directory) yield literal;
    }
    if (!prefixes.size) continue;
    parseBytes -= file.content.length;
    try {
      for (const url of joinedImages(raw, limit)) {
        // 目录可省略末尾斜线，也允许文件名包含子目录。只匹配完整路径段。
        const end = url.search(/[?#]/);
        let pos = url.indexOf('/', url.indexOf('://') + 3);
        for (let i = 0; i < 32 && pos >= 0 && (end < 0 || pos < end); i++) {
          if (prefixes.has(url.slice(0, pos + 1))) {
            pending.delete(url.slice(0, pos));
            yield url;
            break;
          }
          pos = url.indexOf('/', pos + 1);
        }
      }
    } catch {
      // 极深或损坏的产物仍使用直链与本次任务登记的切图。
    }
    yield* pending;
  }
}
