import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { StorageError } from '../src/hooks/tools/storage';
import { createPreviewCache } from '../src/functions/d2c/preview/cache';
import { createPreviewService } from '../src/functions/d2c/preview/service';
import { runLocalPreviewBuild } from '../src/functions/d2c/preview/runner';
import { RunExecutionError } from '../src/functions/d2c/run/errors';
import { createPreviewRuntimeRevision } from '../src/functions/d2c/preview/fingerprint';
import { messageFixture } from './helpers/messages';

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const source =
  "import React from 'react'; export default () => <main>missing-image-fixture</main>;";
const secret = 'private storage diagnostic https://private.invalid/image?token=private';
const missing = () => new StorageError('download', 'NOT_FOUND', 404);

/** Exercise real preview snapshots and state transitions with an isolated cache and storage double. */
async function fixture(
  t: test.TestContext,
  options: {
    frozen?: boolean;
    target?: 'h5' | 'rn';
    source?: string;
    assetPath?: string;
    kind?: string;
    mimeType?: string;
    run?: typeof runLocalPreviewBuild;
    extraSources?: Array<{ path: string; content: string }>;
  } = {},
) {
  const f = await messageFixture();
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'preview-missing-images-'));
  const calls: Parameters<typeof runLocalPreviewBuild>[0][] = [];
  const built: Awaited<ReturnType<typeof runLocalPreviewBuild>> = [];
  const reports: Array<{ phase: string; reason: string; details?: Record<string, unknown> }> = [];
  const storedSource = options.source ?? source;
  const bytes = Buffer.from('original image bytes');
  const assetPath = options.assetPath ?? 'assets/old.png';
  const locator = {
    provider: 'local',
    fileName: path.posix.basename(assetPath),
    url: 'https://storage.example.invalid/' + path.posix.basename(assetPath),
    mimeType: options.mimeType ?? 'image/png',
    size: bytes.length,
    sha256: hash(bytes),
  };
  const records = [
    {
      path: 'index.tsx',
      pathHash: hash('index.tsx'),
      kind: 'source',
      content: storedSource,
      objectLocator: null,
      size: Buffer.byteLength(storedSource),
      sha256: hash(storedSource),
      mimeType: 'text/plain',
    },
    {
      path: assetPath,
      pathHash: hash(assetPath),
      kind: options.kind ?? 'asset',
      content: null,
      objectLocator: locator,
      size: bytes.length,
      sha256: hash(bytes),
      mimeType: locator.mimeType,
    },
  ];
  for (const file of options.extraSources ?? [])
    records.push({
      path: file.path,
      pathHash: hash(file.path),
      kind: 'source',
      content: file.content,
      objectLocator: null,
      size: Buffer.byteLength(file.content),
      sha256: hash(file.content),
      mimeType: 'text/plain',
    });
  f.tables.D2cSession[0].target = options.target ?? 'h5';
  if (options.frozen) {
    f.tables.D2cVersion.push({
      versionId: 'version-images',
      sessionId: f.id,
      workspaceId: 'workspace-a',
      clientRequestId: 'manual-images',
      status: 'ready',
      target: options.target ?? 'h5',
      sourceFileRevision: 7,
      resourceRevisionId: 'resource-a',
      configSnapshot: { config: { unit: { outputUnit: 'px', outputBase: 750 } } },
      archiveObject: { fileName: 'archive.zip' },
      manifestHash: 'manifest',
    });
    f.tables.D2cVersionFile.push(
      ...records.map((row) => ({ ...row, versionId: 'version-images' })),
    );
  } else {
    const files = f.mysql.models.D2cFile;
    const find = files.findAll.bind(files);
    files.findAll = ((query: Parameters<typeof files.findAll>[0] = {}) =>
      find(
        query.transaction && !query.lock ? { ...query, transaction: undefined } : query,
      )) as typeof files.findAll;
    f.tables.D2cFile.push(...records.map((row) => ({ ...row, sessionId: f.id })));
  }
  const transport: {
    error: unknown;
    bytes: Buffer;
    beforeDownload?: (signal?: AbortSignal) => void;
  } = { error: missing(), bytes };
  const api = createPreviewService(f.mysql, {
    cache: createPreviewCache(root),
    readLimits: () => f.runtime.d2c.limits,
    binary: () => ({
      async uploadFile(input) {
        return {
          provider: 'local',
          fileName: input.fileName,
          url: 'https://storage.invalid/' + input.fileName,
          mimeType: input.contentType,
          size: input.content.length,
          sha256: hash(input.content),
        };
      },
      async downloadFile(_locator, input) {
        assert.ok(input?.signal instanceof AbortSignal, 'download must receive the build signal');
        transport.beforeDownload?.(input.signal);
        if (transport.error) throw transport.error;
        return transport.bytes;
      },
    }),
    run: async (input) => {
      calls.push(input);
      const output = options.run
        ? await options.run(input)
        : [{ path: 'index.html', mimeType: 'text/html', content: Buffer.from('<main/>') }];
      built.push(...output);
      return output;
    },
    report: (phase, reason, details) => reports.push({ phase, reason, details }),
  });
  t.after(async () => {
    await api.close();
    await rm(root, { recursive: true, force: true });
  });
  const queued = options.frozen
    ? await api.create('employee-a', 'version-images', 'index.tsx')
    : (await api.createSession('employee-a', f.id, 'index.tsx')).current!;
  return {
    ...f,
    api,
    calls,
    built,
    reports,
    transport,
    queued,
    records,
    storedSource,
    async work(signal = new AbortController().signal) {
      await api.work(signal);
      return api.get('employee-a', queued.previewId);
    },
  };
}

for (const frozen of [false, true]) {
  test(
    `可信旧图片404不阻断${frozen ? '冻结版本' : '会话'}真实编译，源码与快照保持原样`,
    { timeout: 120000 },
    async (t) => {
      const f = await fixture(t, { frozen, run: runLocalPreviewBuild });
      const snapshot = structuredClone(
        frozen ? f.tables.D2cVersionFile : f.tables.D2cPreview[0].buildManifest.snapshot,
      );
      const result = await f.work();
      assert.equal(result.status, 'ready');
      assert.deepEqual(
        f.calls[0].files.map((file) => file.path),
        ['index.tsx'],
      );
      assert.equal(f.calls[0].files[0].content.toString(), source);
      assert.deepEqual(
        frozen ? f.tables.D2cVersionFile : f.tables.D2cPreview[0].buildManifest.snapshot,
        snapshot,
      );
      assert.ok(
        f.reports.some(
          (event) =>
            event.reason === 'PREVIEW_IMAGE_MISSING' &&
            event.details?.artifactPath === 'assets/old.png',
        ),
      );
      assert.doesNotMatch(JSON.stringify(f.reports), /private|dimg04|objectLocator|https:/);
      assert.equal(f.tables.D2cSession[0].validationState?.status, 'not_checked');
    },
  );
}

for (const target of ['h5', 'rn'] as const)
  test(
    `${target} 缺图import和require在真实编译中成为URI，不生成占位或external ES模块`,
    { timeout: 120000 },
    async (t) => {
      const content = `import React from 'react'; import image from './assets/old.png';
const required = require('./assets/old.png');
export default () => <main>continue-with-missing-images<img src={image}/><img src={${target === 'h5' ? 'required' : 'required.uri'}}/></main>;`;
      const f = await fixture(t, { target, source: content, run: runLocalPreviewBuild });
      const result = await f.work();
      assert.equal(result.status, 'ready');
      assert.deepEqual(
        f.calls[0].files.map((file) => file.path),
        ['index.tsx'],
      );
      assert.equal(f.calls[0].files[0].content.toString(), content);
      const js = f.built
        .filter((file) => file.path.endsWith('.js'))
        .map((file) => file.content.toString())
        .join('\n');
      assert.ok(js.includes('./assets/old.png'));
      assert.doesNotMatch(js, /(?:import|export)\s[^;]*from\s*["'][^"']*old\.png/);
      assert.doesNotMatch(
        js,
        /preview-missing-images-|pixelprint-preview-|pixelprint-missing-image/,
      );
      assert.equal(f.built.filter((file) => /\.(?:png|jpe?g|webp)$/.test(file.path)).length, 0);
    },
  );

test(
  '真实H5图片import与CSS url缺失时页面主体仍执行、可交互，浏览器只收到图片404',
  {
    timeout: 120000,
    skip: !existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
  },
  async (t) => {
    const f = await fixture(t, {
      source: `import React, { useState } from 'react';
import image from './assets/old.png'; import './index.scss';
const required = require('./assets/old.png');
export default function Page() { const [count,setCount] = useState(0);
return <main id="continuable" className="card">page-remains-usable<button onClick={()=>setCount(count+1)}>count {count}</button><img src={image}/><img src={required}/></main>; }`,
      extraSources: [
        {
          path: 'index.scss',
          content:
            '.card { width: 750px; min-height: 200px; background-image: url("./assets/old.png"); border-image-source: url("/static/missing.png"); }',
        },
      ],
      run: runLocalPreviewBuild,
    });
    assert.equal((await f.work()).status, 'ready');
    const css = f.built
      .filter((file) => file.path.endsWith('.css'))
      .map((file) => file.content.toString())
      .join('\n');
    assert.match(css, /url\([^)]*assets\/old\.png/);
    assert.ok(css.includes('/static/missing.png'));
    assert.doesNotMatch(css, /pixelprint-preview-|pixelprint-missing-image|data:image/);
    const files = new Map(f.built.map((file) => [file.path, file]));
    const server = createServer((request, response) => {
      const name = new URL(request.url!, 'http://localhost').pathname.slice(1) || 'index.html';
      const file = files.get(name);
      response.writeHead(file ? 200 : 404, { 'Content-Type': file?.mimeType ?? 'text/plain' });
      response.end(file?.content ?? 'missing');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeAllConnections();
        }),
    );
    const { chromium } = await import(
      pathToFileURL(path.resolve('preview-browser/node_modules/playwright-core/index.mjs')).href
    );
    const browser = await chromium.launch({
      headless: true,
      executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const errors: string[] = [];
    const missingImages: string[] = [];
    page.on('pageerror', (error: Error) => errors.push(error.message));
    page.on('response', (response: { status(): number; url(): string }) => {
      if (response.status() === 404 && response.url().endsWith('/assets/old.png'))
        missingImages.push(response.url());
    });
    const address = server.address() as { port: number };
    await page.goto(`http://127.0.0.1:${address.port}/`);
    await page.locator('#continuable').waitFor();
    await page.getByRole('button', { name: 'count 0' }).click();
    await page.getByRole('button', { name: 'count 1' }).waitFor();
    assert.deepEqual(errors, []);
    assert.ok(missingImages.length > 0);
    assert.ok(await page.locator('#continuable').boundingBox());
  },
);

for (const specifier of [
  './missing.tsx',
  './missing.js',
  './missing.scss',
  './assets/font.woff2',
  'missing-package/photo.png',
])
  test(`缺图兼容不吞非图片依赖 ${specifier}`, { timeout: 120000 }, async (t) => {
    const f = await fixture(t, {
      source: `import React from 'react'; import value from ${JSON.stringify(specifier)}; export default () => <main>{String(value)}</main>;`,
      run: runLocalPreviewBuild,
    });
    const result = await f.work();
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'MODULE_NOT_FOUND');
  });

for (const specifier of ['../../outside.png', '@Images/../../outside.png', '/etc/outside.png'])
  test(`缺图兼容不允许越界 ${specifier}`, { timeout: 120000 }, async (t) => {
    const f = await fixture(t, {
      source: `import React from 'react'; import image from ${JSON.stringify(specifier)}; export default () => <img src={image}/>;`,
      run: runLocalPreviewBuild,
    });
    assert.equal((await f.work()).status, 'failed');
    assert.equal(f.built.length, 0);
  });

test('公共图片插件内容进入运行指纹；旧运行修订的失败记录不被复用', async (t) => {
  const directory = await mkdtemp(path.join(await realpath(tmpdir()), 'preview-image-revision-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(path.join(directory, 'container'));
  const file = path.join(directory, 'container/rn-assets.mjs');
  const script = await readFile('preview-template/container/rn-assets.mjs');
  await writeFile(file, script);
  const before = await createPreviewRuntimeRevision(directory, 'images', 'local', '24')();
  await writeFile(file, Buffer.concat([script, Buffer.from('\n// changed image loader\n')]));
  assert.notEqual(await createPreviewRuntimeRevision(directory, 'images', 'local', '24')(), before);
  const f = await fixture(t);
  const old = f.tables.D2cPreview[0];
  old.status = 'failed';
  old.error = {
    reason: 'PREVIEW_BUILD_FAILED',
    diagnostic: { code: 'MODULE_NOT_FOUND', file: 'index.tsx', module: './assets/old.png' },
  };
  old.runtimeRevision = 'old-image-loader';
  const next = (await f.api.createSession('employee-a', f.id, 'index.tsx')).current!;
  assert.notEqual(next.previewId, old.previewId);
  assert.equal(next.status, 'queued');
});

test('跳过无关缺图后真实源码语法错误仍保留SYNTAX_ERROR', { timeout: 120000 }, async (t) => {
  const f = await fixture(t, {
    source: 'export default () => <main>{;</main>;',
    run: runLocalPreviewBuild,
  });
  const result = await f.work();
  assert.equal(result.status, 'failed');
  assert.equal(result.error?.code, 'SYNTAX_ERROR');
});

test('外链图片源码保持原URL，编译ready不产生视觉验收通过状态', { timeout: 120000 }, async (t) => {
  const content =
    "import React from 'react'; export default () => <img src='https://storage.example.invalid/gone.png'/>;";
  const f = await fixture(t, { source: content, run: runLocalPreviewBuild });
  const before = structuredClone(f.tables.D2cSession[0].validationState);
  assert.equal((await f.work()).status, 'ready');
  assert.equal(f.calls[0].files[0].content.toString(), content);
  assert.deepEqual(f.tables.D2cSession[0].validationState, before);
});

test('共享helper可识别RunExecutionError包装的图片下载404', async (t) => {
  const f = await fixture(t);
  f.transport.error = new RunExecutionError('STORAGE_FAILED', { stage: 'storage' }, missing());
  assert.equal((await f.work()).status, 'ready');
  assert.equal(f.calls[0].files.length, 1);
});

for (const [label, error] of [
  ['权限403', new StorageError('download', 'ACCESS_DENIED', 403)],
  ['网络500', new StorageError('download', 'UNAVAILABLE', 500)],
  ['上传404', new StorageError('upload', 'NOT_FOUND', 404)],
  ['普通伪造404', Object.assign(new Error(secret), { stage: 'download', statusCode: 404 })],
  ['网络重置', Object.assign(new Error(secret), { code: 'ECONNRESET' })],
  ['超时', new DOMException(secret, 'TimeoutError')],
]) {
  test(`图片${label}不能被缺图降级吞掉`, async (t) => {
    const f = await fixture(t);
    f.transport.error = error;
    assert.equal((await f.work()).status, 'failed');
    assert.equal(f.calls.length, 0);
    assert.ok(!f.reports.some((event) => event.reason === 'PREVIEW_IMAGE_MISSING'));
  });
}

for (const [assetPath, mimeType, kind] of [
  ['assets/font.woff2', 'font/woff2', 'asset'],
  ['assets/archive.zip', 'application/zip', 'asset'],
  ['assets/attached.png', 'image/png', 'attachment'],
]) {
  test(`${kind} ${mimeType}的404必须继续失败`, async (t) => {
    const f = await fixture(t, { frozen: true, assetPath, mimeType, kind });
    assert.equal((await f.work()).status, 'failed');
    assert.equal(f.calls.length, 0);
  });
}

test('图片下载成功但字节损坏仍被完整性校验拒绝', async (t) => {
  const f = await fixture(t);
  f.transport.error = null;
  f.transport.bytes = Buffer.from('corrupt');
  assert.equal((await f.work()).status, 'failed');
  assert.equal(f.calls.length, 0);
  assert.equal(f.tables.D2cPreview[0].error.reason, 'INPUT_CORRUPT');
});

test('图片404同时取消时仍中断，不进入编译或缺图降级', async (t) => {
  const f = await fixture(t);
  const controller = new AbortController();
  f.transport.beforeDownload = () => controller.abort();
  const result = await f.work(controller.signal);
  assert.equal(result.status, 'failed');
  assert.equal(result.error?.code, 'BUILD_INTERRUPTED');
  assert.equal(f.calls.length, 0);
  assert.ok(!f.reports.some((event) => event.reason === 'PREVIEW_IMAGE_MISSING'));
});
