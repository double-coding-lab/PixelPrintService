import ts from 'typescript';

/** Only ordinary data literals are comparable. Never evaluate workspace expressions. */
function literal(node: ts.Expression): string {
  function value(expr: ts.Expression): unknown {
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
    if (expr.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (expr.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (expr.kind === ts.SyntaxKind.NullKeyword) return null;
    if (
      ts.isNumericLiteral(expr) ||
      (ts.isPrefixUnaryExpression(expr) &&
        expr.operator === ts.SyntaxKind.MinusToken &&
        ts.isNumericLiteral(expr.operand))
    ) {
      const n = ts.isNumericLiteral(expr)
        ? Number(expr.text)
        : -Number(expr.operand.getText().replaceAll('_', ''));
      if (Number.isFinite(n)) return { number: Object.is(n, -0) ? '-0' : String(n) };
    }
    if (ts.isArrayLiteralExpression(expr)) return expr.elements.map(value);
    if (ts.isObjectLiteralExpression(expr)) {
      const keys = new Set<string>();
      const entries = expr.properties.map((prop) => {
        if (
          !ts.isPropertyAssignment(prop) ||
          !(
            ts.isIdentifier(prop.name) ||
            ts.isStringLiteral(prop.name) ||
            ts.isNumericLiteral(prop.name)
          )
        )
          throw new Error('nonliteral property');
        const key = prop.name.text;
        if (key === '__proto__' || keys.has(key)) throw new Error('ambiguous key');
        keys.add(key);
        return [key, value(prop.initializer)];
      });
      return { entries };
    }
    throw new Error('nonliteral expression');
  }
  return JSON.stringify(value(node));
}

/** External modules only: an unexported, uniquely bound const cannot be imported by other files. */
function moduleConstants(tree: ts.SourceFile) {
  if (!ts.isExternalModule(tree)) return [];
  return tree.statements.flatMap((statement) =>
    ts.isVariableStatement(statement) &&
    !statement.modifiers?.length &&
    statement.declarationList.flags & ts.NodeFlags.Const
      ? statement.declarationList.declarations.filter(
          (
            decl,
          ): decl is ts.VariableDeclaration & { name: ts.Identifier; initializer: ts.Expression } =>
            ts.isIdentifier(decl.name) && !!decl.initializer,
        )
      : [],
  );
}

/** Every occurrence must be an actual value read inside the selected JSX.
 * Reject shadow bindings, exports, type/property names and reads in siblings or helpers.
 */
function privateToRoot(
  tree: ts.SourceFile,
  declaration: ts.VariableDeclaration & { name: ts.Identifier },
  root: ts.Node,
) {
  // Bind only this in-memory module. No dependency resolution, filesystem reads or execution.
  const options: ts.CompilerOptions = {
    noLib: true,
    noResolve: true,
    types: [],
    jsx: ts.JsxEmit.Preserve,
  };
  const checker = ts
    .createProgram([tree.fileName], options, {
      getSourceFile: (name) => (name === tree.fileName ? tree : undefined),
      fileExists: (name) => name === tree.fileName,
      readFile: (name) => (name === tree.fileName ? tree.text : undefined),
      getDefaultLibFileName: () => '',
      writeFile: () => {},
      getCurrentDirectory: () => '',
      getCanonicalFileName: (name) => name,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
    })
    .getTypeChecker();
  const binding = checker.getSymbolAtLocation(declaration.name);
  if (!binding || binding.declarations?.length !== 1) return false;
  let reads = 0;
  let safe = true;
  function visit(node: ts.Node) {
    if (!safe || node === declaration.initializer || node === declaration.name) return;
    if (ts.isIdentifier(node) && node.text === 'eval') {
      safe = false;
      return;
    }
    if (ts.isIdentifier(node) && node.text === declaration.name.text) {
      const referenced = ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node);
      let ancestor: ts.Node = node;
      while (ancestor !== root && ancestor.parent && !ts.isTypeNode(ancestor))
        ancestor = ancestor.parent;
      if (referenced !== binding || ancestor !== root) safe = false;
      else reads++;
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return safe && reads > 0;
}

/** Copy one initializer, after proving identical bindings, old values, and a confined edit. */
export function flatLiteralUpdate(
  before: ts.SourceFile,
  after: ts.SourceFile,
  page: ts.SourceFile,
  blockRoot: ts.Node,
  pageRoot: ts.Node,
  wrapsChange: (a: ts.Node, b: ts.Node) => boolean,
) {
  const oldConstants = moduleConstants(before);
  const nextConstants = moduleConstants(after);
  const pageConstants = moduleConstants(page);
  for (const old of oldConstants) {
    const named = (decl: typeof old) => decl.name.text === old.name.text;
    const next = nextConstants.filter(named),
      copies = pageConstants.filter(named);
    if (oldConstants.filter(named).length !== 1 || next.length !== 1 || copies.length !== 1)
      continue;
    const replacement = next[0].initializer,
      copy = copies[0];
    if (
      !wrapsChange(old.initializer, replacement) ||
      !privateToRoot(before, old, blockRoot) ||
      !privateToRoot(page, copy, pageRoot)
    )
      continue;
    try {
      const original = literal(old.initializer),
        desired = literal(replacement),
        current = literal(copy.initializer);
      if (current === desired) return page.text;
      if (current !== original) continue;
    } catch {
      continue;
    }
    // Replacing an independently annotated initializer would discard its comments.
    if (copy.initializer.getText() !== old.initializer.getText()) {
      const scanner = ts.createScanner(
        ts.ScriptTarget.Latest,
        false,
        ts.LanguageVariant.Standard,
        copy.initializer.getText(),
      );
      let token;
      while ((token = scanner.scan()) !== ts.SyntaxKind.EndOfFileToken)
        if (
          token === ts.SyntaxKind.SingleLineCommentTrivia ||
          token === ts.SyntaxKind.MultiLineCommentTrivia
        )
          return;
    }
    return (
      page.text.slice(0, copy.initializer.getStart()) +
      replacement.getText() +
      page.text.slice(copy.initializer.end)
    );
  }
}
