import ts from 'typescript';

const id = '\0pixelprint:entry-params';

/** Only refresh simple module-level parameter reads. Never replay module side effects. */
function moduleReads(code, filename) {
  if (!/location\s*\.\s*search/.test(code)) return;
  const file = ts.createSourceFile(filename, code, ts.ScriptTarget.Latest, true);
  const queries = new Set();
  const edits = [];
  const name = '__ppRefreshParams';
  if (code.includes(name)) return;
  for (const node of file.statements) {
    if (
      !ts.isVariableStatement(node) ||
      node.declarationList.declarations.length !== 1 ||
      !(node.declarationList.flags & ts.NodeFlags.Const)
    )
      continue;
    const decl = node.declarationList.declarations[0];
    if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
    const expr = decl.initializer.getText(file);
    const query = /^new\s+URLSearchParams\(\s*(?:window\.)?location\.search\s*\)$/;
    const get = /^(.+)\.get\(\s*['"][\w.-]+['"]\s*\)$/.exec(expr);
    if (query.test(expr)) queries.add(decl.name.text);
    else if (!(get && (queries.has(get[1]) || query.test(get[1])))) continue;
    const start = node.declarationList.getStart(file);
    edits.push(
      [start, start + 5, 'let'],
      [node.end, node.end, ';' + name + '(()=>{' + decl.name.text + '=' + expr + ';});'],
    );
  }
  if (!edits.length) return;
  for (const [start, end, text] of edits.reverse())
    code = code.slice(0, start) + text + code.slice(end);
  return code + '\nimport {onParams as ' + name + "} from 'pixelprint:entry-params';";
}

/** Keep parameters local to the preview document. Duplicate keys use the first value. */
const query = `
  const callbacks = [];
  export function onParams(callback) { callbacks.push(callback); }
  function read() {
    const params = Object.create(null);
    new URLSearchParams(window.location.search).forEach((value, key) => {
      params[key] ??= value;
    });
    return params;
  }
  export let pageProps = props(read());

  export function bindPage(render) {
    let revision = 0;
    window.__ppApplyScene = (query) => {
      const url = new URL(window.location.href);
      const {scrollX, scrollY} = window;
      url.search = query;
      history.replaceState(history.state, '', url);
      const params = read();
      pageProps = props(params);
      for (const refresh of callbacks) refresh();
      render(++revision);
      window.scrollTo({left:scrollX,top:scrollY,behavior:'instant'});
    };
    render(revision);
  }
`;

/** 仅在预览构建中提供入口属性，避免将 key、ref 等业务字段展开为 React 属性。 */
export function previewEntryParams(target) {
  let root;
  return {
    name: 'pixelprint-entry-params',
    enforce: 'pre',
    configResolved(config) {
      root = config.root;
    },
    transform(code, filename) {
      if (
        filename.startsWith(root + '/') &&
        !filename.includes('/node_modules/') &&
        /\.[jt]sx?$/.test(filename)
      )
        return moduleReads(code, filename);
    },
    resolveId(source) {
      if (source === 'pixelprint:entry-params') return id;
    },
    load(source) {
      if (source !== id) return;
      if (target !== 'rn') return query + 'function props() { return {}; }';
      return (
        query +
        `
        function props(params) {
          return Object.keys(params).length ? {
            route: { params },
            params,
            navigation: {
              state: { params },
              getParam: (key, fallback) => params[key] ?? fallback,
            },
          } : {};
        }
      `
      );
    },
  };
}
