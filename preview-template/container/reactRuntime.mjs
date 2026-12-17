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
let compiled;
const vendor = new URL('../.pp-react.js', import.meta.url);

/** Only the image builder writes this trusted, template-local bundle. */
export async function prepareReactRuntime() {
  const root = fileURLToPath(new URL('../', import.meta.url));
  await writeFile(vendor, await compile(root));
}

/** Fall back to the regular graph for dynamic imports, custom JSX factories or other packages. */
function simpleReactPage(files) {
  for (const [name, bytes] of files) {
    if (!/\.[jt]sx?$/.test(name)) continue;
    const code = bytes.toString();
    if (/\brequire\b|\bimport\s*\(|import\.meta|@jsx/.test(code)) return false;
    for (const { fileName } of ts.preProcessFile(code, true, true).importedFiles) {
      if (!fileName.startsWith('./') && !fileName.startsWith('../') && !modules.has(fileName))
        return false;
    }
  }
  return true;
}

/** Build from fixed template dependencies only, never from the editable directory. */
async function compile(root) {
  const entry = path.join(root, '__pp_react_entry.js');
  const exports = [...modules]
    .map(([id, key]) => 'export {default as ' + key + '} from ' + JSON.stringify(id))
    .join(';');

  const result = await build({
    root,
    configFile: false,
    envFile: false,
    publicDir: false,
    logLevel: 'silent',
    plugins: [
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
    define: { 'process.env.NODE_ENV': '"production"' },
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
export async function reactRuntime(root, files) {
  if (!simpleReactPage(files)) return;
  let codePrefix;
  try {
    compiled ??= readFile(vendor, 'utf8').catch(() => compile(root));
    codePrefix = await compiled;
  } catch {
    compiled = undefined;
    return;
  }
  return {
    name: 'pixelprint-react-runtime',
    enforce: 'pre',
    resolveId(id) {
      if (modules.has(id)) return prefix + modules.get(id);
    },
    load(id) {
      if (!id.startsWith(prefix)) return;
      return {
        code: 'export default __ppVendor.' + id.slice(prefix.length) + ';',
        syntheticNamedExports: true,
      };
    },
    renderChunk(code, chunk) {
      if (!chunk.moduleIds.some((id) => id.startsWith(prefix))) return;
      return { code: codePrefix + '\n' + code, map: null };
    },
  };
}
