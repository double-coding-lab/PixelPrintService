import { createHash } from 'node:crypto';
import path from 'node:path';
import ts from 'typescript';

const hash = (data) => createHash('sha256').update(data).digest('hex');

/** Keep hook order and component identity in the compatibility check, independent of style edits. */
function inspect(source, name) {
  const tree = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
  const components = [];
  const hooks = [];
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(tree);
      if (/(^|\.)use[A-Z0-9]/.test(callee)) {
        const binding = ts.isVariableDeclaration(node.parent) ? node.parent.name.getText(tree) : '';
        hooks.push([callee, binding]);
      }
    }
    ts.forEachChild(node, visit);
  }
  for (const statement of tree.statements) {
    const start = hooks.length;
    visit(statement);
    if (hooks.length > start) hooks.push(statement.name?.getText(tree) ?? 'default');
    if (ts.isFunctionDeclaration(statement) && statement.body && statement.name)
      components.push(statement.name.text);
    if (ts.isVariableStatement(statement)) {
      for (const { name, initializer } of statement.declarationList.declarations) {
        if (
          ts.isIdentifier(name) &&
          initializer &&
          (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))
        )
          components.push(name.text);
      }
    }
  }
  return { hooks, components: components.filter((id) => /^[A-Z][\w$]*$/.test(id)) };
}

/** Ordinary previews still mount normally. Only the edit gateway installs the refresh bridge. */
export function editRefresh(root, files, options) {
  const scripts = new Map();
  const signature = createHash('sha256').update(JSON.stringify(options));
  for (const [name, content] of files) {
    if (/\.[jt]sx?$/.test(name)) {
      const info = inspect(content.toString(), name);
      scripts.set(path.join(root, name), info.components);
      signature.update(JSON.stringify([name, info]));
    } else if (!/\.(?:css|scss|sass)$/.test(name)) {
      signature.update(JSON.stringify([name, hash(content)]));
    }
  }
  const identity = signature.digest('hex');
  return {
    name: 'pixelprint-edit-refresh',
    enforce: 'pre',
    transform(source, id) {
      if (id === path.join(root, '__preview/main.tsx'))
        return {
          code: `
          import {createRoot} from 'react-dom/client';
          import Page from '@preview-entry';
          import {pageProps} from 'pixelprint:entry-params';
          if (!window.__ppEdit) {
            createRoot(document.getElementById('root')).render(<Page {...pageProps} />);
          } else if (pageProps.route) {
            // Keep the original component family stable even for anonymous default exports.
            if (typeof Page === 'function' && !Page.prototype?.isReactComponent)
              window.__ppEdit.register(Page, 'preview:entry', import.meta.url);
            window.__ppEdit.mount(() => <Page {...pageProps} />, import.meta.url);
          } else {
            window.__ppEdit.mount(Page, import.meta.url);
          }
        `,
          map: null,
        };
      const names = scripts.get(id);
      if (!names?.length) return;
      const registrations = names.map(
        (name) =>
          'window.__ppEdit?.register(' +
          name +
          ',' +
          JSON.stringify(path.relative(root, id) + ':' + name) +
          ',import.meta.url);',
      );
      return { code: source + '\n;' + registrations.join('\n'), map: null };
    },
    transformIndexHtml: {
      order: 'post',
      handler(html, { bundle }) {
        const outputs = Object.values(bundle);
        const runtime = outputs.find((file) => /^pp-runtime-[a-f0-9]{64}\.js$/.test(file.fileName));
        const pages = outputs.filter((file) => file.type === 'chunk');
        const styles = outputs.filter((file) => file.fileName.endsWith('.css'));
        const [page] = pages;
        if (
          !runtime ||
          pages.length !== 1 ||
          !page.isEntry ||
          page.imports.length ||
          !/^pp-page-[\w-]+\.js$/.test(page.fileName) ||
          styles.length > 1 ||
          (styles.length && !/^pp-[\w-]+\.css$/.test(styles[0].fileName))
        )
          return;
        const assets = outputs
          .filter((file) => file.type === 'asset' && !file.fileName.endsWith('.css'))
          .map((file) => file.fileName)
          .sort();
        const content = [
          hash(JSON.stringify([identity, assets])),
          runtime.fileName,
          page.fileName,
          styles[0]?.fileName ?? '-',
          hash(page.code),
        ].join(',');
        return [{ tag: 'meta', attrs: { name: 'pp-refresh', content }, injectTo: 'head' }];
      },
    },
  };
}
