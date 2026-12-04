import path from 'node:path';
import ts from 'typescript';

/** RNWeb only exposes dataSet fields as DOM data-* attributes. Preserve source node
 * identity in the preview without changing delivered source or component behavior. */
export function createPreviewSourceNodes(target, root) {
  return {
    name: 'pixelprint-preview-source-nodes',
    enforce: 'pre',
    transform(code, id) {
      const filename = id.split('?')[0];
      if (
        target !== 'rn' ||
        !filename.startsWith(root + path.sep) ||
        filename.includes('/node_modules/') ||
        !/\.[jt]sx?$/.test(filename)
      )
        return;
      const tree = ts.createSourceFile(
        filename,
        code,
        ts.ScriptTarget.Latest,
        true,
        /\.[jt]sx$/.test(filename) ? ts.ScriptKind.TSX : undefined,
      );
      const components = new Set();
      for (const node of tree.statements) {
        if (
          !ts.isImportDeclaration(node) ||
          !ts.isStringLiteral(node.moduleSpecifier) ||
          node.moduleSpecifier.text !== 'react-native'
        )
          continue;
        const bindings = node.importClause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings))
          for (const item of bindings.elements) components.add(item.name.text);
      }
      const edits = [];
      function visit(node) {
        if (
          (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
          components.has(node.tagName.getText(tree))
        ) {
          const attrs = node.attributes.properties;
          const source = attrs.find(
            (attr) => ts.isJsxAttribute(attr) && attr.name.getText(tree) === 'data-node-id',
          );
          const dataset = attrs.find(
            (attr) => ts.isJsxAttribute(attr) && attr.name.getText(tree) === 'dataSet',
          );
          const value = source?.initializer;
          const literal =
            value &&
            (ts.isStringLiteral(value)
              ? value
              : ts.isJsxExpression(value) &&
                  value.expression &&
                  ts.isStringLiteral(value.expression)
                ? value.expression
                : undefined);
          if (
            literal &&
            !attrs.some(ts.isJsxSpreadAttribute) &&
            (!dataset ||
              (dataset.initializer &&
                ts.isJsxExpression(dataset.initializer) &&
                dataset.initializer.expression))
          ) {
            const prior = dataset?.initializer?.expression?.getText(tree);
            const next = `dataSet={{${prior ? `...(${prior}),` : ''}nodeId:${JSON.stringify(literal.text)}}}`;
            edits.push({
              start: source.getStart(tree),
              end: source.end,
              text: dataset ? '' : next,
            });
            if (dataset)
              edits.push({ start: dataset.getStart(tree), end: dataset.end, text: next });
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(tree);
      for (const edit of edits.sort((a, b) => b.start - a.start))
        code = code.slice(0, edit.start) + edit.text + code.slice(edit.end);
      if (edits.length) return { code, map: null };
    },
  };
}
