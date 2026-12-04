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

function moduleChecker(tree: ts.SourceFile) {
  // Bind only this in-memory module. No dependency resolution, filesystem reads or execution.
  const options: ts.CompilerOptions = {
    noLib: true,
    noResolve: true,
    types: [],
    jsx: ts.JsxEmit.Preserve,
  };
  return ts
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
}

/** Every occurrence must be an actual value read inside the selected JSX.
 * Reject shadow bindings, exports, type/property names and reads in siblings or helpers.
 */
function privateToRoot(
  tree: ts.SourceFile,
  declaration: ts.VariableDeclaration & { name: ts.Identifier },
  root: ts.Node,
  checker = moduleChecker(tree),
  helper?: ts.ArrowFunction,
) {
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
      while (
        ancestor !== root &&
        ancestor !== helper &&
        ancestor.parent &&
        !ts.isTypeNode(ancestor)
      )
        ancestor = ancestor.parent;
      if (referenced !== binding || (ancestor !== root && ancestor !== helper)) safe = false;
      else reads++;
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return safe && reads > 0;
}

/** Only explanatory comments can be left behind when replaying a value change. */
export function plainFlatComment(raw: string) {
  return !/^(?:\/\/\/|\/\*[*!]|\/\/!)|[@#]|\b(?:source(?:Mapping)?URL|eslint|tslint|stylelint|csslint|autoprefixer|purgecss|rtlcss|postcss|sass-lint|scss-lint|prettier|pragma|istanbul|c8|v8|webpack\w*|rollup\w*|vite\w*|ts-ignore|biome|deno-lint|oxlint|jshint|jslint|globals?|exported|falls?\s*through|__PURE__|__NO_SIDE_EFFECTS__)\b/iu.test(
    raw,
  );
}

type Span = { start: number; end: number };

/** Mask ordinary module documentation and comment-only JSX children, never directives,
 * block markers, executable expressions, or text rendered by JSX. */
function noteSpans(tree: ts.SourceFile, root?: ts.Node) {
  const source = tree.text;
  const gaps: Span[] = [];
  const first = tree.statements[0];
  if (first) {
    const ranges = ts.getLeadingCommentRanges(source, 0) ?? [];
    let header = source.slice(0, first.getStart());
    for (const range of [...ranges].reverse())
      header = header.slice(0, range.pos) + header.slice(range.end);
    if (!header.trim() && ranges.every((r) => plainFlatComment(source.slice(r.pos, r.end))))
      gaps.push({ start: 0, end: first.getStart() });
  }
  function visit(node: ts.Node) {
    if (
      ts.isJsxExpression(node) &&
      !node.expression &&
      !node.dotDotDotToken &&
      (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))
    ) {
      const inner = node.getText().slice(1, -1);
      const note = inner.trim();
      if (
        note.startsWith('/*') &&
        note.indexOf('*/', 2) === note.length - 2 &&
        note.slice(2, -2).trim() &&
        plainFlatComment(note) &&
        !/^\/\*\s*---\s*block:/iu.test(note)
      ) {
        const start = node.getStart() + 1 + inner.indexOf(note);
        gaps.push({ start, end: start + note.length });
      }
    }
    ts.forEachChild(node, visit);
  }
  if (root) visit(root);
  return gaps;
}

/** Keep separate comment slots; merge overlaps when an array's leading note is also
 * the module header. Every unmasked byte must retain its original position in the sequence. */
function contextOutside(source: string, gaps: Span[]) {
  const merged: Span[] = [];
  for (const gap of gaps.sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    if (last && gap.start <= last.end) last.end = Math.max(last.end, gap.end);
    else merged.push({ ...gap });
  }
  const kept: string[] = [];
  let offset = 0;
  for (const gap of merged) {
    kept.push(source.slice(offset, gap.start));
    offset = gap.end;
  }
  kept.push(source.slice(offset));
  return kept;
}

/** Compare every span outside one array, its leading prose and ordinary render notes. */
function arrayContext(decl: ts.VariableDeclaration, root?: ts.Node) {
  const init = decl.initializer!,
    list = decl.parent;
  if (
    !ts.isArrayLiteralExpression(init) ||
    !ts.isVariableDeclarationList(list) ||
    list.declarations.length !== 1 ||
    !ts.isVariableStatement(list.parent)
  )
    return;
  const statement = list.parent,
    source = statement.getSourceFile().text;
  let start = statement.getStart();
  for (const range of (ts.getLeadingCommentRanges(source, statement.pos) ?? []).reverse()) {
    if (!/^[ \t]*\r?\n[ \t]*$/.test(source.slice(range.end, start))) break;
    if (!plainFlatComment(source.slice(range.pos, range.end))) return;
    start = range.pos;
  }
  return contextOutside(source, [
    ...noteSpans(statement.getSourceFile(), root),
    { start, end: statement.getStart() },
    { start: init.getStart(), end: init.end },
  ]);
}
/** Strings in static data may contain directive-like text; examine only scanner comment tokens. */
function hasComment(initializer: ts.Node, directiveOnly = false) {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    ts.isSourceFile(initializer) ? initializer.text : initializer.getText(),
  );
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan())
    if (
      (token === ts.SyntaxKind.SingleLineCommentTrivia ||
        token === ts.SyntaxKind.MultiLineCommentTrivia) &&
      (!directiveOnly || !plainFlatComment(scanner.getTokenText()))
    )
      return true;
  return false;
}

/** Copy one initializer, after proving identical bindings, old values, and a confined edit. */
export function flatLiteralUpdate(
  before: ts.SourceFile,
  after: ts.SourceFile,
  page: ts.SourceFile,
  blockRoot: ts.Node,
  pageRoot: ts.Node,
  wrapsChange: (a: ts.Node, b: ts.Node) => boolean,
  nextBlockRoot?: ts.Node,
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
    const confined = wrapsChange(old.initializer, replacement);
    if (!confined) {
      const a = arrayContext(old, nextBlockRoot ? blockRoot : undefined),
        b = arrayContext(next[0], nextBlockRoot);
      if (!a || !b || a.length !== b.length || a.some((text, i) => text !== b[i])) continue;
    }
    if (
      (old.initializer.getText() !== replacement.getText() &&
        (hasComment(old.initializer, true) || hasComment(replacement, true))) ||
      !privateToRoot(before, old, blockRoot) ||
      !privateToRoot(page, copy, pageRoot)
    )
      continue;
    try {
      const original = literal(old.initializer),
        desired = literal(replacement),
        current = literal(copy.initializer);
      if (!confined && original === desired) continue;
      if (current === desired) return page.text;
      if (current !== original) continue;
    } catch {
      continue;
    }
    // Replacing an independently annotated initializer would discard its comments.
    if (copy.initializer.getText() !== old.initializer.getText() && hasComment(copy.initializer))
      return;
    return (
      page.text.slice(0, copy.initializer.getStart()) +
      replacement.getText() +
      page.text.slice(copy.initializer.end)
    );
  }
}

type ModuleConst = ReturnType<typeof moduleConstants>[number];

/** Restrict catch-up to a standalone render module: a contiguous private const group,
 * then a component returning just the selected JSX. Preserve everything outside those spans. */
function renderModule(tree: ts.SourceFile, root: ts.Node) {
  const declarations = moduleConstants(tree);
  if (!declarations.length) return;
  const first = declarations[0].parent.parent;
  const index = tree.statements.indexOf(first as ts.Statement);
  const group = tree.statements.slice(index, -1);
  const fn = tree.statements.at(-1);
  if (
    group.length !== declarations.length ||
    group.some((stmt, i) => stmt !== declarations[i].parent.parent) ||
    !fn ||
    !ts.isFunctionDeclaration(fn) ||
    fn.parameters.length ||
    fn.body?.statements.length !== 1
  )
    return;
  const ret = fn.body.statements[0];
  if (!ts.isReturnStatement(ret)) return;
  let expr = ret.expression;
  while (expr && ts.isParenthesizedExpression(expr)) expr = expr.expression;
  if (expr !== root || hasComment(tree, true)) return;
  return {
    declarations,
    frame: [
      tree.text.slice(0, first.getStart()),
      tree.text.slice(group.at(-1)!.end, root.getStart()),
      tree.text.slice(root.end),
    ],
  };
}

const renderSyntax = new Set([
  ts.SyntaxKind.SyntaxList,
  ts.SyntaxKind.JsxElement,
  ts.SyntaxKind.JsxOpeningElement,
  ts.SyntaxKind.JsxClosingElement,
  ts.SyntaxKind.JsxSelfClosingElement,
  ts.SyntaxKind.JsxAttributes,
  ts.SyntaxKind.JsxAttribute,
  ts.SyntaxKind.JsxExpression,
  ts.SyntaxKind.ArrowFunction,
  ts.SyntaxKind.Parameter,
  ts.SyntaxKind.CallExpression,
  ts.SyntaxKind.ElementAccessExpression,
  ts.SyntaxKind.PropertyAccessExpression,
  ts.SyntaxKind.ParenthesizedExpression,
  ts.SyntaxKind.BinaryExpression,
  ts.SyntaxKind.ConditionalExpression,
]);

/** Compare parsed structure and token spelling. Ignore only plain JSX notes and JSX
 * line indentation; keep inline spaces, strings, branch order and expression boundaries. */
function renderShape(root: ts.Node, group: ModuleConst[], checker: ts.TypeChecker) {
  const tokens: (number | string)[] = [];
  function visit(n: ts.Node): void {
    if (ts.isJsxExpression(n) && !n.expression) {
      if (
        /^\{\/\*[^]*?\*\/\}$/.test(n.getText()) &&
        plainFlatComment(n.getText().slice(1, -1)) &&
        !/---\s*block:/i.test(n.getText())
      )
        return;
      throw new Error('unverified JSX note');
    }
    if (ts.isJsxText(n)) {
      const text = n.getFullText().replace(/^[ \t]*\r?\n[ \t]*|[ \t]*\r?\n[ \t]*$/g, '');
      if (text) tokens.push(n.kind, text);
      return;
    }
    if (ts.isIdentifier(n)) {
      const parent = n.parent;
      const intrinsic =
        (ts.isJsxOpeningElement(parent) ||
          ts.isJsxClosingElement(parent) ||
          ts.isJsxSelfClosingElement(parent)) &&
        parent.tagName === n &&
        /^[a-z][\w-]*$/.test(n.text);
      if (
        !intrinsic &&
        !(ts.isPropertyAccessExpression(parent) && parent.name === n) &&
        !(ts.isJsxAttribute(parent) && parent.name === n)
      ) {
        const symbol = checker.getSymbolAtLocation(n);
        const decl = symbol?.declarations?.length === 1 && symbol.declarations[0];
        if (
          !(symbol && checker.isUndefinedSymbol(symbol)) &&
          !(
            decl &&
            (group.some((d) => d === decl) ||
              (ts.isParameter(decl) && decl.pos >= root.pos && decl.end <= root.end))
          )
        )
          throw new Error('external binding');
      }
    }
    if (
      (n.kind > ts.SyntaxKind.LastToken && !renderSyntax.has(n.kind)) ||
      [ts.SyntaxKind.ThisKeyword, ts.SyntaxKind.SuperKeyword, ts.SyntaxKind.ImportKeyword].includes(
        n.kind,
      )
    )
      throw new Error('unsupported render expression');
    const kids = n.getChildren();
    tokens.push(n.kind);
    if (kids.length) {
      for (const child of kids) visit(child);
      tokens.push(-1);
    } else {
      if (!/^\s*$/.test(n.getFullText().slice(0, n.getStart() - n.pos)))
        throw new Error('unverified token trivia');
      tokens.push(n.getText());
    }
  }
  visit(root);
  return JSON.stringify(tokens);
}

function renderProof(tree: ts.SourceFile, group: ModuleConst[], root: ts.Node) {
  const helpers = group.map((d) => d.initializer).filter(ts.isArrowFunction);
  if (helpers.length > 1) throw new Error('unverified helper dependencies');
  const checker = moduleChecker(tree);
  const values = group.map((d) => {
    const init = d.initializer;
    if (!privateToRoot(tree, d, root, checker, helpers[0] === init ? undefined : helpers[0]))
      throw new Error('shared module binding');
    return [
      d.name.text,
      d.type?.getText(),
      ts.isArrowFunction(init)
        ? ['helper', renderShape(init, group, checker)]
        : ['data', literal(init)],
    ];
  });
  return JSON.stringify([values, renderShape(root, group, checker)]);
}

/** Prove an already-applied mixed edit; this branch can only return the original page.
 * One optional expression-bodied helper may read the group's literal data. All value
 * reads must resolve to the same group's declarations or to parameters inside the render. */
export function flatModuleAlreadyApplied(
  before: ts.SourceFile,
  after: ts.SourceFile,
  page: ts.SourceFile,
  oldRoot: ts.Node,
  newRoot: ts.Node,
  target: ts.Node,
) {
  const original = oldRoot.getText();
  if (original === newRoot.getText() || /<__SUBSLOT__\b|---\s*block:/i.test(original)) return false;
  const old = renderModule(before, oldRoot),
    next = renderModule(after, newRoot);
  if (!old || !next || JSON.stringify(old.frame) !== JSON.stringify(next.frame)) return false;
  const names = next.declarations.map((d) => d.name.text);
  if (
    new Set(names).size !== names.length ||
    old.declarations.some((d) => !names.includes(d.name.text))
  )
    return false;
  const copies = moduleConstants(page).filter((d) => names.includes(d.name.text));
  if (
    copies.length !== names.length ||
    copies.some((d, i) => d.name.text !== names[i]) ||
    hasComment(page, true)
  )
    return false;
  try {
    // The old component may not discard executable initializers, exports or unrelated data.
    const prior = moduleChecker(before);
    let dataChanged = false;
    for (const d of old.declarations) {
      const oldValue = literal(d.initializer);
      const newValue = literal(next.declarations[names.indexOf(d.name.text)].initializer);
      if (oldValue !== newValue) dataChanged = true;
      if (!privateToRoot(before, d, oldRoot, prior)) return false;
    }
    if (!dataChanged) return false;
    return renderProof(after, next.declarations, newRoot) === renderProof(page, copies, target);
  } catch {
    return false;
  }
}
