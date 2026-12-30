import { nativeImageLoader } from './nativeLoader';
import ts from 'typescript';
import { unpackZip } from '../utils/unpackZip';

export class LottieInputError extends Error {}

export const maxImportBytes = 16 * 1024 * 1024;

/** 只解释可序列化的字面量。模板仅接受参考模块的 WebP 分支，导入时读取原图。 */
function literal(node: ts.Expression, file: ts.SourceFile, depth = 0): unknown {
  if (depth > 120) throw new LottieInputError('动画数据嵌套过深');
  const child = (value: ts.Expression) => literal(value, file, depth + 1);
  if (ts.isParenthesizedExpression(node)) return child(node.expression);
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (
    ts.isPrefixUnaryExpression(node) &&
    node.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(node.operand)
  )
    return -Number(node.operand.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(child);
  if (ts.isObjectLiteralExpression(node)) {
    const result: Record<string, unknown> = Object.create(null);
    for (const item of node.properties) {
      if (
        !ts.isPropertyAssignment(item) ||
        !(
          ts.isIdentifier(item.name) ||
          ts.isStringLiteralLike(item.name) ||
          ts.isNumericLiteral(item.name)
        )
      )
        break;
      if (Object.hasOwn(result, item.name.text))
        throw new LottieInputError('动画模块有重复的属性名');
      result[item.name.text] = child(item.initializer);
    }
    if (Object.keys(result).length === node.properties.length) return result;
  }
  if (ts.isTemplateExpression(node) && node.templateSpans.length === 1) {
    const { expression, literal: tail } = node.templateSpans[0];
    if (
      !tail.text &&
      /^typeof\s+window\s*===\s*(["'])object\1\s*&&\s*window\s*(?:\?\.|\.)\s*__WEBP_SUPPORT__\s*\?\s*(["'])_\.webp\2\s*:\s*(["'])\3$/.test(
        expression.getText(file),
      )
    )
      return node.head.text;
  }
  throw new LottieInputError(
    'JS 动画只支持静态 export default 数据和标准 WebP 图片后缀，请导出 Lottie JSON',
  );
}

/** 单文件和 ZIP 共用同一解析器。只允许一个动画入口，避免误选其他动画。 */
export function readLottieDocument(bytes: Buffer, name: string) {
  if (!bytes.length || bytes.length > maxImportBytes)
    throw new LottieInputError('动画文件须为非空文件且不超过 16 MiB');
  let files: Record<string, Uint8Array> | undefined;
  let entry = name;
  if (/\.zip$/i.test(name) || bytes.subarray(0, 4).equals(Buffer.from([80, 75, 3, 4]))) {
    try {
      files = unpackZip(bytes);
    } catch (error) {
      throw new LottieInputError(error instanceof Error ? error.message : '无法读取动画 ZIP');
    }
    const candidates = Object.keys(files).filter((path) => /\.(json|js)$/i.test(path));
    if (candidates.length !== 1)
      throw new LottieInputError('ZIP 中请只保留一个动画 JSON 或 JS 入口及其图片目录');
    entry = candidates[0];
    bytes = Buffer.from(files[entry]);
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
    let value: unknown;
    if (/^\s*\{/.test(text)) {
      value = JSON.parse(text);
    } else {
      // 仅移除平台生成的固定附录；其他脚本仍按单个静态导出解析。
      const source = text.endsWith(nativeImageLoader.trimEnd())
        ? text.slice(0, -nativeImageLoader.trimEnd().length)
        : text;
      const file = ts.createSourceFile(
        'animation.js',
        source,
        ts.ScriptTarget.ESNext,
        false,
        ts.ScriptKind.JS,
      );
      const statement = file.statements[0];
      if (
        (file as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics
          ?.length ||
        file.statements.length !== 1 ||
        !statement ||
        !ts.isExportAssignment(statement) ||
        statement.isExportEquals
      )
        throw new LottieInputError('请提供 Lottie JSON 或只包含 export default 动画数据的 JS 文件');
      value = literal(statement.expression, file);
    }
    return { value, files, entry };
  } catch (error) {
    if (error instanceof LottieInputError) throw error;
    throw new LottieInputError('动画内容无效，请检查文件编码和导出的 JSON 或 JS 数据');
  }
}
