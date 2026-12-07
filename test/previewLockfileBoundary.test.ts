import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  validatePreviewBuildInput,
  runLocalPreviewBuild,
} from '../src/functions/d2c/preview/runner';
import { participates } from '../src/functions/d2c/preview/sourcePaths';

const entry = { path: 'pages/home/index.tsx', content: Buffer.from('export default () => null;') };
const options = {
  target: 'h5' as const,
  entryPath: entry.path,
  unit: { outputUnit: 'vw' as const, outputBase: 750 },
  signal: new AbortController().signal,
};
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lfoAAAAASUVORK5CYII=',
  'base64',
);

/** 主服务、参与构建判定和模板入口使用相同的锁文件边界。 */
test('bundle-block图片在三层边界均允许，真实锁文件及受保护路径继续拒绝', async () => {
  const { validPreviewPath } = await import(
    pathToFileURL(path.resolve('preview-template/container/build.mjs')).href
  );
  for (const file of [
    'static/bundle-block.png',
    'static/bundle-block-2x.png',
    'static/BUNDLE-BLOCK.PNG',
    'static/bun-clock.png',
    'static/npm-lock-logo.png',
    'static/pnpm-lock-icon.png',
    'pages/bundle-block/index.tsx',
  ]) {
    assert.equal(
      participates({ path: file, kind: file.endsWith('.tsx') ? 'source' : 'asset' }),
      true,
      file,
    );
    assert.equal(validPreviewPath(file), true, file);
    assert.doesNotThrow(
      () =>
        validatePreviewBuildInput({
          ...options,
          files: [entry, { path: file, content: png }],
        }),
      file,
    );
  }
  for (const file of [
    'package.json',
    'package-lock.json',
    'npm-shrinkwrap.json',
    'pnpm-lock.yaml',
    'pnpm-lock.yml',
    'yarn.lock',
    'bun.lock',
    'bun.lockb',
    'nested/PACKAGE-LOCK.JSON',
    'nested/BUN.LOCKB',
    'vite.config.ts',
    'nested/tsconfig.json',
    'node_modules/a.js',
    'config/a.ts',
    'internal/a.ts',
  ]) {
    assert.equal(participates({ path: file, kind: 'source' }), false, file);
    assert.equal(validPreviewPath(file), false, file);
    assert.throws(
      () =>
        validatePreviewBuildInput({
          ...options,
          files: [entry, { path: file, content: Buffer.from('{}') }],
        }),
      /PREVIEW_INVALID_INPUT/,
      file,
    );
  }
  for (const file of ['../page.tsx', '/page.tsx', 'x//page.tsx', 'x/.env', 'x%2fpage.tsx']) {
    assert.equal(validPreviewPath(file), false, file);
    assert.throws(
      () =>
        validatePreviewBuildInput({
          ...options,
          files: [entry, { path: file, content: Buffer.from('') }],
        }),
      /PREVIEW_INVALID_INPUT/,
      file,
    );
  }
});

/** 真实本地冷构建同时经过宿主守卫和固定模板，避免只测正则而漏掉第二层拒绝。 */
test(
  '真实H5构建可导入bundle-block及二倍图片，锁文件在编译前拒绝',
  { timeout: 120000 },
  async () => {
    const files = [
      {
        path: entry.path,
        content: Buffer.from(`import React from 'react';
import a from '../../static/bundle-block.png';
import b from '../../static/bundle-block-2x.png';
export default () => <main>lock-boundary-fixture<img src={a}/><img src={b}/></main>;`),
      },
      { path: 'static/bundle-block.png', content: png },
      { path: 'static/bundle-block-2x.png', content: png },
    ];
    const built = await runLocalPreviewBuild({ ...options, files });
    assert.ok(built.some((file) => file.path === 'index.html'));
    assert.ok(
      built.some(
        (file) => file.path.endsWith('.js') && file.content.includes('lock-boundary-fixture'),
      ),
    );
    await assert.rejects(
      runLocalPreviewBuild({
        ...options,
        files: [...files, { path: 'bun.lock', content: Buffer.from('{}') }],
      }),
      /PREVIEW_INVALID_INPUT/,
    );
  },
);
