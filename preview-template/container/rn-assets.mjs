import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';

const imagePattern = /\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp)$/i;

/** 从冻结输入枚举图片，不跟随链接，不扫描依赖或构建目录。 */
async function listImages(root, relative = '') {
  const files = [];
  for (const item of await readdir(path.join(root, relative), { withFileTypes: true })) {
    if (item.isSymbolicLink() || ['node_modules', '.git', 'dist', '__preview'].includes(item.name))
      continue;
    const name = path.posix.join(relative, item.name);
    if (item.isDirectory()) files.push(...(await listImages(root, name)));
    else if (item.isFile() && imagePattern.test(name)) files.push(name);
  }
  return files;
}

/** 对每级目录执行 lstat，拒绝通过符号链接读取输入以外的文件。 */
async function isInputFile(root, relative) {
  let current = root;
  for (const part of relative.split('/')) {
    current = path.join(current, part);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
      throw error;
    }
    if (info.isSymbolicLink()) throw new Error('RN_ASSET_UNSAFE_PATH');
  }
  return (await lstat(current)).isFile();
}

/** 图片缺失只导出运行时URI；不生成图片字节、不外部化ES模块、不补任意依赖。 */
export function createPreviewRnAssets(target, root, aliasRoot = root, inputRoot = root) {
  let canonicalRoot;
  let canonicalAliasRoot;
  const missing = new Map();
  const virtualPrefix = '\0pixelprint-missing-image:';

  /** 只解析工作区内的相对路径和受控别名，禁止宿主越界与npm包兜底。 */
  async function localImage(specifier, importer) {
    canonicalRoot ??= await realpath(root);
    const filename = importer?.split('?')[0];
    if (!filename || filename.includes('\0')) return;
    const from = path.relative(canonicalRoot, filename).split(path.sep).join('/');
    if (from.startsWith('../') || path.isAbsolute(from) || from.split('/').includes('node_modules'))
      return;
    const value = specifier.replace(/\?url$/, '');
    if (!imagePattern.test(value)) return;
    if (/[\\\x00-\x1f:%?#]/.test(value)) return;
    let relative;
    if (value.startsWith('@Images/')) relative = `assets/${value.slice(8)}`;
    else if (value.startsWith('@/')) {
      canonicalAliasRoot ??= await realpath(aliasRoot);
      relative = path.posix.join(
        path.relative(canonicalRoot, canonicalAliasRoot).split(path.sep).join('/'),
        value.slice(2),
      );
    } else if (path.isAbsolute(value)) {
      const lexical = path.relative(path.resolve(root), value).split(path.sep).join('/');
      relative =
        lexical.startsWith('../') || path.isAbsolute(lexical)
          ? path.relative(canonicalRoot, value).split(path.sep).join('/')
          : lexical;
    } else if (value.startsWith('./') || value.startsWith('../'))
      relative = path.posix.join(path.posix.dirname(from), value);
    else return;
    relative = path.posix.normalize(relative);
    if (
      !relative ||
      relative.startsWith('../') ||
      path.isAbsolute(relative) ||
      relative.split('/').some((part) => ['node_modules', '.git', '__preview'].includes(part))
    )
      throw new Error('PREVIEW_MODULE_BOUNDARY');
    return relative;
  }

  return {
    name: 'pixelprint-preview-rn-assets',
    enforce: 'pre',
    async resolveId(specifier, importer) {
      if (missing.has(specifier)) return specifier;
      const relative = await localImage(specifier, importer);
      if (!relative) return;
      const exists = await isInputFile(inputRoot, relative);
      // Vite保留缺失CSS url为浏览器URI；不能交给虚拟JS模块或当成图片字节加载。
      if (/\.(?:css|scss|sass|less|styl)(?:\?|$)/i.test(importer ?? '')) return;
      if (exists)
        return path.join(canonicalRoot, relative) + (specifier.endsWith('?url') ? '?url' : '');
      const id = virtualPrefix + relative;
      missing.set(id, './' + relative);
      return id;
    },
    load(id) {
      if (!missing.has(id)) return;
      return `export default ${JSON.stringify(missing.get(id))};`;
    },
    async transform(code, id) {
      canonicalRoot ??= await realpath(root);
      const filename = id.split('?')[0];
      const relativeSource = path.relative(canonicalRoot, filename).split(path.sep).join('/');
      if (
        !/\.[cm]?[jt]sx?$/.test(filename) ||
        relativeSource.startsWith('../') ||
        path.isAbsolute(relativeSource) ||
        relativeSource.split('/').includes('node_modules')
      )
        return;
      const ast = ts.createSourceFile(filename, code, ts.ScriptTarget.Latest, true);
      const calls = [];
      const names = new Set();
      const visit = (node) => {
        if (ts.isIdentifier(node)) names.add(node.text);
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'require'
        )
          calls.push(node);
        ts.forEachChild(node, visit);
      };
      visit(ast);
      if (!calls.length) return;
      const fail = (node, message, errorCode = 'UNRESOLVED_IMPORT') => {
        const location = ast.getLineAndCharacterOfPosition(node.getStart(ast));
        this.error({
          code: errorCode,
          message:
            errorCode === 'UNRESOLVED_IMPORT'
              ? `Could not resolve ${JSON.stringify(node.arguments[0].text)}: ${message}`
              : message,
          id: filename,
          loc: { file: filename, line: location.line + 1, column: location.character },
        });
      };
      const edits = [];
      const imports = [];
      let images;
      for (const node of calls) {
        // H5非图片require沿用原编译行为，不能通过图片兼容层放宽模块边界。
        if (
          target === 'h5' &&
          (node.arguments.length !== 1 ||
            !ts.isStringLiteral(node.arguments[0]) ||
            !imagePattern.test(node.arguments[0].text))
        )
          continue;
        if (node.arguments.length !== 1 || !ts.isStringLiteral(node.arguments[0]))
          fail(node, 'RN_ASSET_DYNAMIC_REQUIRE', 'UNSUPPORTED_IMPORT');
        const specifier = node.arguments[0].text;
        if (
          !specifier ||
          /[\\:?#\0]/.test(specifier) ||
          specifier.startsWith('/') ||
          (!specifier.startsWith('./') &&
            !specifier.startsWith('../') &&
            specifier.split('/').includes('..'))
        )
          fail(node, 'RN_ASSET_UNSAFE_PATH', 'UNSUPPORTED_IMPORT');
        if (!imagePattern.test(specifier))
          fail(node, 'RN_ASSET_NON_IMAGE_REQUIRE', 'UNSUPPORTED_IMPORT');
        let relative;
        if (specifier.startsWith('@Images/')) relative = `assets/${specifier.slice(8)}`;
        else if (specifier.startsWith('@/'))
          relative = path.posix.join(
            path.relative(root, aliasRoot).split(path.sep).join('/'),
            specifier.slice(2),
          );
        else if (specifier.startsWith('./') || specifier.startsWith('../'))
          relative = path.posix.join(path.posix.dirname(relativeSource), specifier);
        else fail(node, 'RN_ASSET_UNSUPPORTED_PATH', 'UNSUPPORTED_IMPORT');
        if (relative.startsWith('../') || path.isAbsolute(relative))
          fail(node, 'RN_ASSET_UNSAFE_PATH', 'UNSUPPORTED_IMPORT');
        let exists;
        try {
          exists = await isInputFile(inputRoot, relative);
        } catch {
          fail(node, 'RN_ASSET_UNSAFE_PATH', 'UNSUPPORTED_IMPORT');
        }
        if (!exists && specifier.startsWith('@Images/')) {
          images ??= await listImages(inputRoot);
          const parts = specifier.slice(8).split('/');
          let matches = [];
          for (let index = 0; index < parts.length; index++) {
            const suffix = parts.slice(index).join('/');
            matches = images.filter((file) => file === suffix || file.endsWith(`/${suffix}`));
            if (matches.length) break;
          }
          if (matches.length > 1) fail(node, 'RN_ASSET_AMBIGUOUS');
          if (matches.length === 1) {
            relative = matches[0];
            exists = true;
          }
        }
        if (!exists) {
          const uri = JSON.stringify('./' + relative);
          edits.push({
            start: node.getStart(ast),
            end: node.end,
            text: target === 'h5' ? uri : `({ uri: ${uri} })`,
          });
          continue;
        }
        let name = `__pixelprintRnAsset${imports.length}`;
        while (names.has(name)) name += '_';
        names.add(name);
        imports.push(`import ${name} from ${JSON.stringify(path.join(root, relative) + '?url')};`);
        edits.push({
          start: node.getStart(ast),
          end: node.end,
          text: target === 'h5' ? name : `({ uri: ${name} })`,
        });
      }
      let output = code;
      for (const edit of edits.reverse())
        output = output.slice(0, edit.start) + edit.text + output.slice(edit.end);
      return { code: imports.join('\n') + '\n' + output, map: null };
    },
  };
}
