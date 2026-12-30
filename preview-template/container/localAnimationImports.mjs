import { readFile } from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';

export const lightPlayer = 'lottie-web/build/player/lottie_light';
let playerSource;

/** Use the pinned player's browser distribution, isolated from the host's module globals. */
export async function withLightPlayer(vendor) {
  playerSource ??= readFile(
    new URL('../node_modules/' + lightPlayer + '.min.js', import.meta.url),
    'utf8',
  ).catch((error) => {
    playerSource = undefined;
    throw error;
  });
  return (
    vendor +
    '\n__ppVendor.lottie = (() => { const module = {exports:{}}; const exports = module.exports;\n' +
    (await playerSource) +
    '\n;return module.exports; })();'
  );
}

/** An eager dependency edge is safe only for literal data with no executable initializer. */
function isDataFile(files, name) {
  const bytes = files.get(name);
  if (!bytes) return false;
  let json = bytes.toString();
  if (name.endsWith('.js')) {
    const tree = ts.createSourceFile(name, json, ts.ScriptTarget.Latest);
    if (tree.parseDiagnostics.length) return false;
    const data = tree.statements.filter(ts.isExportAssignment);
    // Older generated animations also export a native image loader. Declaring it runs no code.
    if (
      data.length !== 1 ||
      data[0].isExportEquals ||
      !tree.statements.every((node) => node === data[0] || ts.isFunctionDeclaration(node))
    )
      return false;
    json = data[0].expression.getText(tree);
  } else if (!name.endsWith('.json')) return false;
  try {
    JSON.parse(json);
    return true;
  } catch {
    return false;
  }
}

/** Collect literal relative import() calls that resolve to data in the validated snapshot. */
export function localDataImports(name, code, files) {
  const specifiers = new Set();
  const tree = ts.createSourceFile(name, code, ts.ScriptTarget.Latest);
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [argument] = node.arguments;
      if (node.arguments.length !== 1 || !ts.isStringLiteral(argument)) return true;
      const specifier = argument.text;
      if (!/^\.\.?\//.test(specifier) || /[?#\\]/.test(specifier)) return true;
      const target = path.posix.join(path.posix.dirname(name), specifier);
      if (!isDataFile(files, target)) return true;
      specifiers.add(specifier);
    }
    return ts.forEachChild(node, visit);
  }
  if (!visit(tree)) return specifiers;
}

/** Link data statically so the one-page refresh manifest remains valid across edit tickets. */
export function includeLocalData(imports, root, id, code) {
  const specifiers = imports.get(path.relative(root, id));
  if (!specifiers?.size) return;
  const tree = ts.createSourceFile(id, code, ts.ScriptTarget.Latest);
  const names = new Set();
  const calls = [];
  function visit(node) {
    if (ts.isIdentifier(node)) names.add(node.text);
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [argument] = node.arguments;
      if (argument && ts.isStringLiteral(argument) && specifiers.has(argument.text))
        calls.push({ start: node.getStart(tree), end: node.end, source: argument.text });
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  const bindings = new Map();
  let serial = 0;
  for (const call of calls.reverse()) {
    if (!bindings.has(call.source)) {
      let binding;
      do {
        binding = '__ppLocalData' + serial++;
      } while (names.has(binding));
      bindings.set(call.source, binding);
    }
    code =
      code.slice(0, call.start) +
      '(async () => ' +
      bindings.get(call.source) +
      ')()' +
      code.slice(call.end);
  }
  for (const [source, binding] of bindings)
    code += '\nimport * as ' + binding + ' from ' + JSON.stringify(source) + ';';
  return code;
}
