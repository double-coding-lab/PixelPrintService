import { parse } from 'postcss-scss';
import ts from 'typescript';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isLottieModulePath } from '../../../shared/lottieModule';
import type { DeliverySnapshot } from './agent/delivery';

const code = /\.(?:[cm]?[jt]sx?)$/i;
const extensions = [
  '',
  '.tsx',
  '.ts',
  '.jsx',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.css',
  '.scss',
  '.sass',
];

/** 仅解析静态本地依赖，不执行源码；包导入和类型声明不构成交付文件缺口。 */
function dependencies(filename: string, content: string, includeTypes = false) {
  const tree = ts.createSourceFile(filename, content, ts.ScriptTarget.Latest, true);
  const imports = new Set<string>();
  function visit(node: ts.Node) {
    if (
      ((ts.isImportDeclaration(node) && (includeTypes || !node.importClause?.isTypeOnly)) ||
        (ts.isExportDeclaration(node) && (includeTypes || !node.isTypeOnly))) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      imports.add(node.moduleSpecifier.text);
    if (
      ts.isCallExpression(node) &&
      node.arguments.length === 1 &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
      ts.isStringLiteralLike(node.arguments[0])
    )
      imports.add(node.arguments[0].text);
    ts.forEachChild(node, visit);
  }
  visit(tree);
  if (includeTypes) return [...imports];
  return [...imports].filter((value) => value.startsWith('./') || value.startsWith('../'));
}

const style = /\.(?:s?css|less|sass)$/i;

/** H5 整页合并和交付复用同一检查，区块自身仍可独立引用资源。 */
export function flatProblem(filename: string, content: string) {
  if (filename.split('/').includes('blocks') || !content.includes('blocks')) return;
  const referencesBlock = /(?:^|[\s"'(/])blocks\//;
  if (code.test(filename)) {
    if (
      dependencies(filename, content, true).some(
        (value) => referencesBlock.test(value) && !value.includes('://'),
      )
    )
      return filename + ' 仍引用 blocks，请将区块 JSX、常量和逻辑合入页面，保留区块文件。';
  } else if (style.test(filename)) {
    let found = false;
    try {
      const tree = parse(content);
      tree.walkAtRules(/^(import|use|forward)$/i, (node) => {
        if (referencesBlock.test(node.params)) found = true;
      });
      tree.walkDecls((node) => {
        if (
          (node.prop === 'composes' || /url\(/i.test(node.value)) &&
          referencesBlock.test(node.value)
        )
          found = true;
      });
    } catch {
      return filename + ' 样式无法解析，请检查语法及区块导入。';
    }
    if (found) return filename + ' 仍引用 blocks，请按顺序合入实际样式并保留区块文件。';
  }
}

/** 仅原位展开已保存、无相对依赖的顶层 SCSS 导入，复杂模块交由 Agent 显式合并。 */
export async function inlineBlockStyles(
  filename: string,
  content: string,
  limit: number,
  read: (file: string) => Promise<string | undefined>,
) {
  if (
    !/(^|\/)index\.scss$/.test(filename) ||
    filename.split('/').includes('blocks') ||
    !content.includes('blocks/')
  )
    return content;
  let tree;
  try {
    tree = parse(content);
  } catch {
    return content;
  }
  let cursor = 0;
  let output = '';
  let bytes = Buffer.byteLength(content);
  for (const node of tree.nodes) {
    if (node.type !== 'atrule' || node.name !== 'import' || node.nodes) continue;
    const match = /^(['"])(?:\.\/)?(blocks\/[\w-]+\/index\.scss)\1$/.exec(node.params);
    const start = node.source?.start?.offset;
    const end = node.source?.end?.offset;
    if (!match || start === undefined || end === undefined) continue;
    const child = await read(path.posix.join(path.posix.dirname(filename), match[2]));
    if (
      !child?.trim() ||
      /@(use|forward|import|charset)\b|url\(\s*['"]?(?!https?:|data:)/i.test(
        child.replace(/url\(\s*['"]/gi, 'url('),
      )
    )
      continue;
    const replacement = '\n' + child + '\n';
    bytes += Buffer.byteLength(replacement) - Buffer.byteLength(content.slice(start, end));
    if (bytes > limit) return content;
    output += content.slice(cursor, start) + replacement;
    cursor = end;
  }
  return output + content.slice(cursor);
}

/** 校对已保存源码与本地依赖；规则违规和预览环境故障仍由各自流程报告。 */
export function inspectGenerationDelivery(
  files: ReadonlyArray<{ path: string; content?: string; sha256: string }>,
  required: boolean,
  changed: ReadonlySet<string>,
  flat = false,
): DeliverySnapshot {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const sources = files.filter(
    (file) =>
      code.test(file.path) && !isLottieModulePath(file.path) && !/\.d\.[cm]?ts$/.test(file.path),
  );
  const problems: string[] = [];
  if (required && !sources.length)
    problems.push('尚未保存页面源码；请用 write_file 保存实际页面代码。');
  const pending = required ? sources.map((file) => file.path) : [...changed];
  if (flat) {
    const pages = new Set(
      [...changed].map((name) => path.posix.dirname(name.replace(/(^|\/)blocks\/.+$/, '$1index'))),
    );
    for (const file of files) {
      if (file.content === undefined || (!required && !pages.has(path.posix.dirname(file.path))))
        continue;
      const problem = flatProblem(file.path, file.content);
      if (problem) problems.push(problem);
    }
    if (
      required &&
      sources.length &&
      sources.every((file) => file.path.split('/').includes('blocks'))
    )
      problems.push('只保存了区块，请将 JSX 和样式合入 H5 页面入口。');
  }
  const visited = new Set<string>();
  while (pending.length) {
    const filename = pending.pop()!;
    if (visited.has(filename)) continue;
    visited.add(filename);
    const file = byPath.get(filename);
    if (!file || !code.test(filename) || file.content === undefined) continue;
    if (!file.content.trim()) problems.push(`源码为空：${filename}`);
    for (const specifier of dependencies(filename, file.content)) {
      const relative = path.posix.normalize(
        path.posix.join(path.posix.dirname(filename), specifier.split(/[?#]/)[0]),
      );
      const resolved = [
        ...extensions.map((ext) => relative + ext),
        ...extensions.slice(1).map((ext) => `${relative}/index${ext}`),
      ].find((candidate) => byPath.has(candidate));
      if (!resolved)
        problems.push(`${filename} 引用 ${specifier}，但尚未保存对应文件；请补齐文件或修正引用。`);
      else pending.push(resolved);
    }
  }
  return {
    signature: createHash('sha256')
      .update(JSON.stringify(files.map((file) => [file.path, file.sha256]).sort()))
      .digest('hex'),
    problems: [...new Set(problems)].slice(0, 20),
  };
}
