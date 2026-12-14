import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const template = path.resolve('preview-template');
const { build } = await import(
  pathToFileURL(path.join(template, 'node_modules/vite/dist/node/index.js')).href
);
const { createPreviewRnAssets } = await import(
  pathToFileURL(path.join(template, 'container/rn-assets.mjs')).href
);

/** 在隔离输入运行真实 Vite 构建，返回浏览器将加载的模块及资产。 */
async function probe(
  source: string,
  images = ['assets/theme-page/body.png'],
  target = 'rn',
  linkedImage = false,
) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'preview-rn-assets-'));
  try {
    for (const filename of images) {
      await mkdir(path.dirname(path.join(root, filename)), { recursive: true });
      await writeFile(path.join(root, filename), Buffer.from('image-probe'));
    }
    if (linkedImage) {
      await mkdir(path.join(root, 'assets/page'), { recursive: true });
      await symlink(
        path.join(root, 'assets/theme-page/body.png'),
        path.join(root, 'assets/page/body.png'),
      );
    }
    const entry = path.join(root, 'src/index.tsx');
    await mkdir(path.dirname(entry), { recursive: true });
    await writeFile(entry, source);
    const result = await build({
      configFile: false,
      envFile: false,
      root,
      logLevel: 'silent',
      plugins: [createPreviewRnAssets(target, root, path.join(root, 'src'))],
      esbuild: { jsx: 'transform', jsxFactory: 'h' },
      build: {
        write: false,
        minify: false,
        assetsInlineLimit: 0,
        rollupOptions: { input: entry, preserveEntrySignatures: 'strict' },
      },
    });
    const output = Array.isArray(result) ? result[0] : result;
    const chunk = output.output.find((item: { type: string }) => item.type === 'chunk');
    assert.ok(chunk);
    return { code: chunk.code as string, output: output.output };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const imageSource = "export const source = require('@Images/page/body.png');";

test('RN static image require becomes a URI object and emitted ESM asset without require', async () => {
  const result = await probe(imageSource, ['assets/page/body.png']);
  assert.doesNotMatch(result.code, /\brequire\s*\(/);
  const module = await import(
    `data:text/javascript;base64,${Buffer.from(result.code).toString('base64')}`
  );
  assert.match(module.source.uri, /assets\/body-[\w-]+\.png$/);
  assert.equal(result.output.filter((item: { type: string }) => item.type === 'asset').length, 1);
});

test('RN unique basename and unique longer suffix recover differing generated image directories', async () => {
  for (const images of [
    ['assets/theme-page/body.png'],
    ['assets/theme/page/body.png', 'assets/other/body.png'],
  ]) {
    const result = await probe(imageSource, images);
    assert.doesNotMatch(result.code, /\brequire\s*\(/);
    assert.match(result.code, /uri:/);
  }
});

test('RN exact image path wins even when another basename exists', async () => {
  await probe(imageSource, ['assets/page/body.png', 'assets/other/body.png']);
});

test('RN permits parent-relative images normalized inside the input root', async () => {
  const result = await probe("export const source = require('../assets/theme-page/body.png');");
  assert.doesNotMatch(result.code, /\brequire\s*\(/);
  const module = await import(
    `data:text/javascript;base64,${Buffer.from(result.code).toString('base64')}`
  );
  assert.match(module.source.uri, /assets\/body-[\w-]+\.png$/);
});

test('RN converts JSX Image source and avoids collisions with source identifiers', async () => {
  const result = await probe(`
    const __pixelprintRnAsset0 = 42;
    const Image = props => props;
    const h = (component, props) => component(props);
    export const node = <Image source={require('@Images/page/body.png')} />;
    export const original = __pixelprintRnAsset0;
  `);
  assert.doesNotMatch(result.code, /\brequire\s*\(/);
  const module = await import(
    `data:text/javascript;base64,${Buffer.from(result.code).toString('base64')}`
  );
  assert.match(module.node.source.uri, /assets\/body-[\w-]+\.png$/);
  assert.equal(module.original, 42);
});

test('RN missing images remain URI references without blocking compilation', async () => {
  const result = await probe(imageSource, []);
  assert.doesNotMatch(result.code, /\brequire\s*\(/);
  assert.match(result.code, /uri:\s*["']\.\/assets\/page\/body\.png["']/);
});

test('RN ambiguous basenames fail with a fixed diagnostic and source location', async () => {
  await assert.rejects(
    probe(imageSource, ['assets/one/body.png', 'assets/two/body.png']),
    (error: any) => {
      assert.equal(error.pluginCode ?? error.code, 'UNRESOLVED_IMPORT');
      assert.match(error.message, /Could not resolve "@Images\/page\/body.png"/);
      assert.match(error.message, /RN_ASSET_AMBIGUOUS/);
      assert.match(error.id, /src\/index.tsx$/);
      assert.equal(error.loc.line, 1);
      return true;
    },
  );
});

test('RN dynamic and non-image require fail during build', async () => {
  for (const source of [
    'export const source = require(globalThis.imageName);',
    'export const source = require(`@Images/page/body.png`);',
    "export const source = require('some-module');",
  ])
    await assert.rejects(probe(source), (error: any) => {
      assert.equal(error.pluginCode ?? error.code, 'UNSUPPORTED_IMPORT');
      assert.match(error.message, /RN_ASSET_(DYNAMIC_REQUIRE|NON_IMAGE_REQUIRE)/);
      assert.equal(error.loc.line, 1);
      return true;
    });
});

test('RN rejects traversal, absolute paths, URLs and symlinks', async () => {
  for (const specifier of [
    '../../body.png',
    '/body.png',
    'https://host/body.png',
    '@Images/../body.png',
  ])
    await assert.rejects(
      probe(`export const source = require(${JSON.stringify(specifier)});`),
      /RN_ASSET_UNSAFE_PATH/,
    );
  await assert.rejects(probe(imageSource, undefined, 'rn', true), /RN_ASSET_UNSAFE_PATH/);
});

test('H5 missing image require becomes a URI while non-image require keeps its behavior', async () => {
  const result = await probe(imageSource, [], 'h5');
  assert.doesNotMatch(result.code, /\brequire\s*\(/);
  assert.match(result.code, /["']\.\/assets\/page\/body\.png["']/);
  const other = await probe("export const source = require('some-module');", [], 'h5');
  assert.match(other.code, /require\(["']some-module["']\)/);
});
