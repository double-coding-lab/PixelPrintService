import {
  includeLocalData,
  lightPlayer,
  localDataImports,
  withLightPlayer,
} from './localAnimationImports.mjs';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import ts from 'typescript';
import path from 'node:path';

const modules = new Map([
  ['react', 'React'],
  ['react/jsx-runtime', 'jsx'],
  ['react-dom/client', 'client'],
]);
const prefix = '\0pp-react:';

const compiled = new Map();
const vendor = (target) =>
  new URL(target === 'h5' ? '../.pp-react.js' : '../.pp-' + target + '.js', import.meta.url);
const native = [
  'View',
  'Image',
  'Pressable',
  'ScrollView',
  'Text',
  'StyleSheet',
  'Dimensions',
  'TouchableOpacity',
  'TextInput',
  'ImageBackground',
  'SafeAreaView',
  'Platform',
];
const platforms = {
  h5: {},
  rn: { 'react-native': native },
};

/** Only the trusted image builder writes these bundles. */
export async function prepareReactRuntime() {
  const root = fileURLToPath(new URL('../', import.meta.url));
  for (const target of Object.keys(platforms))
    await writeFile(vendor(target), await compile(root, target));
}

/** Select a runtime only for known package imports and self-contained local data. */
function supported(files, target) {
  const dataImports = new Map();
  let lottie = false;
  const packages = platforms[target];
  for (const [name, bytes] of files) {
    if (!/\.[jt]sx?$/.test(name)) continue;
    const code = bytes.toString();
    if (/import\.meta|@jsx/.test(code)) return false;
    if (/\bimport\s*(?:\(|\/)/.test(code)) {
      const imports = localDataImports(name, code, files);
      if (!imports) return false;
      if (imports.size) dataImports.set(name, imports);
    }
    if (
      /\brequire\b/.test(
        code.replace(
          /\brequire\(\s*['"]\.\.?\/[^'"]+\.(?:png|jpg|jpeg|webp|gif|svg)['"]\s*\)/gi,
          '',
        ),
      )
    )
      return false;
    for (const { fileName } of ts.preProcessFile(code, true, true).importedFiles) {
      if (target === 'h5' && fileName === lightPlayer) {
        lottie = true;
        continue;
      }
      if (
        fileName.startsWith('./') ||
        fileName.startsWith('../') ||
        fileName.startsWith('@/') ||
        modules.has(fileName)
      )
        continue;
      if (!Object.hasOwn(packages, fileName)) return false;
    }
    if (target === 'h5') continue;
    for (const statement of ts.createSourceFile(name, code, ts.ScriptTarget.Latest).statements) {
      const id = statement.moduleSpecifier?.text;
      if (!Object.hasOwn(packages, id)) continue;
      const clause = statement.importClause;
      const bindings = clause?.namedBindings;
      if (
        clause?.name ||
        !bindings ||
        !ts.isNamedImports(bindings) ||
        bindings.elements.some((e) => !packages[id].includes((e.propertyName ?? e.name).text))
      )
        return false;
    }
  }
  return { dataImports, lottie };
}

/** Build from fixed template dependencies only, never from the editable directory. */
async function compile(root, target) {
  const platform = { alias: [], plugins: [], define: {} };
  const entry = path.join(root, '__pp_react_entry.js');
  let exports = [...modules]
    .map(([id, key]) => 'export {default as ' + key + '} from ' + JSON.stringify(id))
    .join(';');

  for (const [id, names] of Object.entries(platforms[target])) {
    exports +=
      ';import {' +
      names.join(',') +
      '} from ' +
      JSON.stringify(id) +
      ';export const ' +
      (id === 'react-native' ? 'native' : 'components') +
      '={' +
      names.join(',') +
      '};';
  }
  const result = await build({
    resolve: {
      alias: [...platform.alias, { find: /^react-native$/, replacement: 'react-native-web' }],
      dedupe: ['react', 'react-dom'],
      extensions: [
        '.web.tsx',
        '.web.ts',
        '.web.jsx',
        '.web.js',
        '.crn.tsx',
        '.crn.ts',
        '.crn.jsx',
        '.crn.js',
        '.tsx',
        '.ts',
        '.jsx',
        '.js',
        '.json',
      ],
    },

    root,
    configFile: false,
    envFile: false,
    publicDir: false,
    logLevel: 'silent',
    plugins: [
      ...platform.plugins,
      {
        name: 'pp-react-entry',
        resolveId(id) {
          if (id === entry) return id;
        },
        load(id) {
          if (id === entry) return exports;
        },
      },
    ],
    define: { ...platform.define, __DEV__: 'false', 'process.env.NODE_ENV': '"production"' },
    build: {
      write: false,
      reportCompressedSize: false,
      minify: 'esbuild',
      lib: { entry, formats: ['iife'], name: '__ppVendor' },
    },
  });
  const [chunk] = result[0].output;
  if (chunk.type !== 'chunk' || !chunk.code.includes('__ppVendor'))
    throw new Error('PREVIEW_RUNTIME_INVALID');
  return chunk.code;
}

/** Keep Rollup's page linking and asset emission, skipping repeated React graph bundling. */
export async function reactRuntime(root, files, target = 'h5') {
  const profile = supported(files, target);
  if (!profile) return;
  let codePrefix;
  try {
    if (!compiled.has(target))
      compiled.set(
        target,
        readFile(vendor(target), 'utf8').catch(() => compile(root, target)),
      );
    codePrefix = await compiled.get(target);
    if (profile.lottie) codePrefix = await withLightPlayer(codePrefix);
  } catch {
    compiled.delete(target);
    return;
  }
  const digest = createHash('sha256').update(codePrefix).digest('hex');
  const runtime = 'pp-runtime-' + digest + '.js';
  let workspaceRoot;
  return {
    name: profile.lottie ? 'pixelprint-react-runtime-lottie' : 'pixelprint-react-runtime',
    configResolved(config) {
      workspaceRoot = config.root;
    },
    transform(code, id) {
      return includeLocalData(profile.dataImports, workspaceRoot, id, code);
    },
    enforce: 'pre',
    resolveId(id) {
      if (profile.lottie && id === lightPlayer) return prefix + 'lottie';
      if (Object.hasOwn(platforms[target], id))
        return prefix + (id === 'react-native' ? 'native' : 'components');
      if (modules.has(id)) return prefix + modules.get(id);
    },
    load(id) {
      if (!id.startsWith(prefix)) return;
      return {
        code:
          id === prefix + 'jsx'
            ? 'export default globalThis.__ppEdit?.jsx ?? globalThis.__ppVendor.jsx;'
            : 'export default globalThis.__ppVendor.' + id.slice(prefix.length) + ';',
        syntheticNamedExports: true,
      };
    },
    // One trusted runtime per document. Later ticketed modules need no cross-ticket imports.
    buildStart() {
      this.emitFile({ type: 'asset', fileName: runtime, source: codePrefix });
    },
    transformIndexHtml() {
      return [{ tag: 'script', attrs: { src: './' + runtime }, injectTo: 'head-prepend' }];
    },
  };
}
