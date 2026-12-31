import ts from 'typescript';

/** 仅接受直接、无副作用的接收者。重复求值的调用、下标和嵌套属性不保证指向同一对象。 */
function member(node: ts.Node) {
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) return node;
}

/** 提取 typeof obj.method === 'function' 中的成员，兼容反向比较。 */
function functionProbe(test: ts.Expression) {
  // 只看最后一个合取项，避免类型判断后又执行可能改变接收者的表达式。
  while (
    ts.isParenthesizedExpression(test) ||
    (ts.isBinaryExpression(test) &&
      test.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
  ) {
    test = ts.isParenthesizedExpression(test) ? test.expression : test.right;
  }
  if (
    !ts.isBinaryExpression(test) ||
    (test.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken &&
      test.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsToken)
  )
    return;
  const [probe, value] = ts.isTypeOfExpression(test.left)
    ? [test.left, test.right]
    : [test.right, test.left];
  if (ts.isTypeOfExpression(probe) && ts.isStringLiteral(value) && value.text === 'function')
    return member(probe.expression);
}

/** 只认紧跟检测的直接调用，不跨赋值、回调、作用域或其他语句推断保护仍成立。 */
function directInvocation(node: ts.Node) {
  if (ts.isBlock(node)) {
    if (node.statements.length !== 1) return;
    node = node.statements[0];
  }
  if (ts.isExpressionStatement(node)) node = node.expression;
  if (ts.isReturnStatement(node) && node.expression) node = node.expression;
  if (ts.isCallExpression(node)) return member(node.expression);
}

/** 按属性名的精确起点记录检查和调用，其他位置即便同名也不能沿用保护。 */
export function guardedMemberPositions(tree: ts.SourceFile) {
  const positions = new Set<number>();
  function visit(node: ts.Node) {
    let test: ts.Expression | undefined;
    let branch: ts.Node | undefined;
    if (ts.isIfStatement(node)) {
      test = node.expression;
      branch = node.thenStatement;
    } else if (ts.isConditionalExpression(node)) {
      test = node.condition;
      branch = node.whenTrue;
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
    ) {
      test = node.left;
      branch = node.right;
    }
    if (test && branch) {
      const probe = functionProbe(test);
      const call = directInvocation(branch);
      if (
        probe &&
        call &&
        probe.expression.getText(tree) === call.expression.getText(tree) &&
        probe.name.text === call.name.text
      ) {
        positions.add(probe.name.getStart(tree));
        positions.add(call.name.getStart(tree));
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return positions;
}
