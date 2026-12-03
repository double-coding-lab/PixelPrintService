import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPreviewCache } from '../src/functions/d2c/preview/cache';
import { createPreviewService, type PreviewService } from '../src/functions/d2c/preview/service';
import { createPreviewInspection } from '../src/functions/d2c/preview/inspection';
import { createPreviewRuntimeRevision } from '../src/functions/d2c/preview/fingerprint';
import { PreviewBuildError } from '../src/functions/d2c/preview/runner';
import { messageFixture } from './helpers/messages';

const hash = (content: string) => createHash('sha256').update(content).digest('hex');
const entry = 'src/page/index.tsx';
const signal = () => new AbortController().signal;

/** Count actual worker executions against the existing transaction fixture and verified disk cache. */
async function fixture(t: test.TestContext) {
  const f = await messageFixture();
  const model = f.mysql.models.D2cFile;
  const find = model.findAll.bind(model);
  model.findAll = ((options: Parameters<typeof model.findAll>[0] = {}) =>
    find(
      options.transaction && !options.lock ? { ...options, transaction: undefined } : options,
    )) as typeof model.findAll;
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'preview-content-'));
  const instances: PreviewService[] = [];
  let builds = 0;
  let fail = false;
  function instance() {
    const api = createPreviewService(f.mysql, {
      cache: createPreviewCache(root),
      readLimits: () => f.runtime.d2c.limits,
      binary: () => ({
        uploadFile: async () => assert.fail('no uploads'),
        downloadFile: async () => Buffer.from('image'),
      }),
      run: async () => {
        builds++;
        if (fail) throw new PreviewBuildError('PREVIEW_BUILD_FAILED', { code: 'SYNTAX_ERROR' });
        return [{ path: 'index.html', mimeType: 'text/html', content: Buffer.from('<main/>') }];
      },
    });
    instances.push(api);
    return api;
  }
  function save(content: string, filePath = entry, kind = 'source') {
    const value = {
      sessionId: f.id,
      path: filePath,
      pathHash: hash(filePath),
      kind,
      content,
      size: Buffer.byteLength(content),
      sha256: hash(content),
      objectLocator: null,
    };
    const prior = f.tables.D2cFile.find((row) => row.path === filePath);
    if (prior) Object.assign(prior, value);
    else f.tables.D2cFile.push(value);
    f.tables.D2cSession[0].fileRevision++;
  }
  t.after(async () => {
    for (const api of instances) await api.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    ...f,
    instance,
    save,
    builds: () => builds,
    fail: () => {
      fail = true;
    },
  };
}

test('builds survive service recreation; each inspection instance captures once across unchanged inputs', async (t) => {
  const f = await fixture(t);
  let api = f.instance();
  f.save('export default () => <main/>');
  const queued = await api.createSession('employee-a', f.id, entry);
  await api.work(signal());
  let captures = 0;
  const startInspection = () =>
    createPreviewInspection({
      service: api,
      userId: 'employee-a',
      sessionId: f.id,
      signal: signal(),
      assertLease: async () => {},
      capture: async () => {
        captures++;
        return {
          image: Buffer.from('image'),
          mimeType: 'image/png',
          width: 375,
          height: 900,
          truncated: false,
          errors: [{ code: 'PAGE_ERROR' }],
          missingAssets: ['missing.png'],
        };
      },
    });
  let inspection = startInspection();
  t.after(() => inspection.close());
  let original = await inspection.tools.inspect(entry);
  for (let i = 0; i < 8; i++) {
    f.save(`report ${i}`, 'reports/progress.md', 'internal');
    f.save(`rule ${i}`, 'rules/generation.md');
    f.save(`rule ${i}`, 'internal/rules.json');
    f.save(`progress ${i}`, 'reports/progress.txt');
    f.save('export default () => <main/>');
    if (i === 4) {
      await inspection.close();
      await api.close();
      api = f.instance();
      inspection = startInspection();
      original = await inspection.tools.inspect(entry);
    }
    const state = await api.createSession('employee-a', f.id, entry);
    assert.equal(state.current!.previewId, queued.current!.previewId);
    assert.equal(state.current!.status, 'ready');
    assert.equal(state.current!.validatedFileRevision, f.tables.D2cSession[0].fileRevision);
    assert.equal(await api.work(signal()), false);
    assert.equal(
      await inspection.tools.inspect(entry),
      original,
      'runtime failures are preserved on hits',
    );
  }
  assert.equal(f.builds(), 1);
  assert.equal(captures, 2);
  assert.equal(f.tables.D2cPreview.length, 1);
  await assert.rejects(api.createSession('outsider', f.id, entry));
});

test('warm manifest probes read only the manifest and detect same-size artifact corruption', async (t) => {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'preview-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cache = createPreviewCache(root);
  const key = hash('probe');
  const content = Buffer.from('original');
  await cache.write(key, [{ path: 'index.html', mimeType: 'text/html', content }]);
  const full = await cache.readBundle(key, true);
  assert.deepEqual(full.files[0].content, content);
  const filePath = path.join(root, key, hash('index.html'));
  const handle = await open(filePath);
  const reads = t.mock.method(Object.getPrototypeOf(handle), 'readFile');
  await handle.close();
  const probe = await cache.readBundle(key, false);
  assert.deepEqual(probe, { records: full.records, files: [] });
  assert.equal(reads.mock.callCount(), 1);
  assert.deepEqual(JSON.parse((await reads.mock.calls[0].result).toString()), full.records);
  await writeFile(filePath, 'tampered');
  await assert.rejects(cache.readBundle(key, false), /CACHE_CORRUPT/);
  await rm(filePath);
  await assert.rejects(cache.readBundle(key, false), { code: 'ENOENT' });
});

test('source, binary bytes, config, target, entry, enforced limits and runtime isolate builds', async (t) => {
  for (const axis of ['source', 'asset', 'config', 'target', 'entry', 'limits', 'runtime']) {
    await t.test(axis, async (t) => {
      const f = await fixture(t);
      const api = f.instance();
      f.save('export default () => <main/>');
      f.save('export default () => <article/>', 'src/other.tsx');
      const first = await api.createSession('employee-a', f.id, entry);
      await api.work(signal());
      let selected = entry;
      if (axis === 'source') f.save('export default () => <aside/>');
      if (axis === 'asset') {
        f.save('image', 'public/image.png', 'asset');
        Object.assign(f.tables.D2cFile.find((file) => file.path === 'public/image.png')!, {
          objectLocator: { fileName: 'image' },
        });
      }
      if (axis === 'config') {
        f.tables.D2cWorkspace[0].configJson.h5.unit.outputBase = 600;
        f.tables.D2cWorkspace[0].configRevision++;
      }
      if (axis === 'target') f.tables.D2cSession[0].target = 'rn';
      if (axis === 'entry') selected = 'src/other.tsx';
      if (axis === 'limits') f.runtime.d2c.limits.uploadBytes--;
      if (axis === 'runtime')
        f.tables.D2cPreview[0].runtimeRevision = hash(
          `${f.tables.D2cPreview[0].runtimeRevision}:previous-release`,
        );
      const next = await api.createSession('employee-a', f.id, selected);
      assert.notEqual(next.current!.previewId, first.current!.previewId);
      await api.work(signal());
      assert.equal(f.builds(), 2);
    });
  }
});

test('real build errors survive unrelated revisions; explicit retry executes the compiler again', async (t) => {
  const f = await fixture(t);
  const api = f.instance();
  f.save('invalid source');
  f.fail();
  const first = await api.createSession('employee-a', f.id, entry);
  await api.work(signal());
  f.save('progress', 'report.md', 'internal');
  const reused = await api.createSession('employee-a', f.id, entry);
  assert.equal(reused.current!.previewId, first.current!.previewId);
  assert.equal(reused.current!.status, 'failed');
  assert.equal(reused.current!.error!.code, 'SYNTAX_ERROR');
  assert.equal(await api.work(signal()), false);
  await api.createSession('employee-a', f.id, entry, true);
  await api.work(signal());
  assert.equal(f.builds(), 2);
});

/** Mutable response simulates same-preview local rebuilds; the capture runner stays an explicit fake. */
function captureFixture() {
  let bytes = 'page';
  let mimeType = 'text/html';
  let target = 'h5';
  let denied: Error | undefined;
  let leaseError: Error | undefined;
  let captures = 0;
  let fullReads = 0;
  let probes = 0;
  const fonts: NonNullable<Parameters<typeof createPreviewInspection>[0]['fontFaces']>[number][] =
    [];
  const api = {
    createSession: async () => ({
      current: { previewId: 'immutable', fileRevision: 1, entryPath: entry, status: 'ready' },
    }),
    captureInputs: async (_user: string, _id: string, mode: string) => {
      if (denied) throw denied;
      const record = {
        path: 'index.html',
        mimeType,
        size: Buffer.byteLength(bytes),
        sha256: hash(bytes),
      };
      if (mode === 'manifest') {
        probes++;
        return { records: [record], files: [], target };
      }
      fullReads++;
      return {
        records: [record],
        files: [{ path: record.path, content: Buffer.from(bytes), mimeType }],
        target,
      };
    },
  } as unknown as PreviewService;
  const controller = new AbortController();
  const inspection = createPreviewInspection({
    service: api,
    userId: 'employee-a',
    sessionId: 'session',
    signal: controller.signal,
    fontFaces: fonts,
    assertLease: async () => {
      if (leaseError) throw leaseError;
    },
    capture: async () => {
      captures++;
      return {
        image: Buffer.from(`image-${captures}`),
        mimeType: 'image/png',
        width: 375,
        height: 900,
        truncated: false,
        errors: [{ code: 'PAGE_ERROR' }],
        missingAssets: ['missing.png'],
      };
    },
  });
  return {
    inspection,
    fonts,
    api,
    controller,
    captures: () => captures,
    fullReads: () => fullReads,
    probes: () => probes,
    bytes: (v: string) => {
      bytes = v;
    },
    mime: (v: string) => {
      mimeType = v;
    },
    target: (v: string) => {
      target = v;
    },
    deny: (v?: Error) => {
      denied = v;
    },
    lease: (v?: Error) => {
      leaseError = v;
    },
  };
}

test('capture identity includes bytes, MIME, target, fonts, layout, focus and ordered actions', async (t) => {
  const f = captureFixture();
  t.after(() => f.inspection.close());
  const first = await f.inspection.tools.inspect();
  assert.equal(
    await f.inspection.tools.inspect(undefined, { actions: [], layoutChecks: [] }),
    first,
  );
  assert.equal(f.captures(), 1);
  assert.equal(f.fullReads(), 1);
  assert.equal(f.probes(), 1);
  f.bytes('rebuilt');
  assert.notEqual(await f.inspection.tools.inspect(), first);
  f.mime('text/html; charset=utf-8');
  await f.inspection.tools.inspect();
  f.target('rn');
  await f.inspection.tools.inspect();
  f.fonts.push({
    family: 'Example',
    weight: 400,
    style: 'normal',
    display: 'swap',
    format: 'woff2',
    src: 'https://example.com/font.woff2',
  });
  await f.inspection.tools.inspect();
  const layout = { layoutChecks: [{ selector: '#box', width: 100 }] };
  const measured = await f.inspection.tools.inspect(undefined, layout);
  assert.equal(await f.inspection.tools.inspect(undefined, layout), measured);
  await f.inspection.tools.inspect(undefined, { layoutChecks: [{ selector: '#box', width: 101 }] });
  await f.inspection.tools.inspect(undefined, { focusSelector: '#bottom' });
  const actions = [
    { type: 'click' as const, selector: '#a' },
    { type: 'click' as const, selector: '#b' },
  ];
  await f.inspection.tools.inspect(undefined, { actions });
  await f.inspection.tools.inspect(undefined, { actions: [...actions].reverse() });
  assert.equal(f.captures(), 10);
  assert.equal(f.fullReads(), f.captures());
});

test('capture hits cannot bypass authorization, corrupt/missing output, cancellation or a lost lease', async (t) => {
  const f = captureFixture();
  t.after(() => f.inspection.close());
  const first = await f.inspection.tools.inspect();
  for (const reason of ['permission revoked', 'FILE_CORRUPT', 'PREVIEW_CACHE_MISS']) {
    const error = new Error(reason);
    f.deny(error);
    await assert.rejects(f.inspection.tools.inspect(), (value) => value === error);
  }
  f.deny();
  f.lease(new Error('lease lost'));
  await assert.rejects(f.inspection.tools.inspect(), /lease lost/);
  f.lease();
  assert.equal(await f.inspection.tools.inspect(), first);
  f.controller.abort();
  await assert.rejects(f.inspection.tools.inspect());
  assert.equal(f.captures(), 1);
});

test('evicted ephemeral image references are captured again rather than returned unreadable', async (t) => {
  const f = captureFixture();
  t.after(() => f.inspection.close());
  const first = JSON.parse(await f.inspection.tools.inspect());
  for (let i = 0; i < 4; i++)
    await f.inspection.tools.inspect(undefined, { focusSelector: `#focus-${i}` });
  assert.equal(await f.inspection.resolveImage(first.imageRef), null);
  const next = JSON.parse(await f.inspection.tools.inspect());
  assert.ok(await f.inspection.resolveImage(next.imageRef));
  assert.equal(f.captures(), 6);
});

test('runtime fingerprint follows trusted contents, config, lock, engine and Node; excludes location and build outputs', async (t) => {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'preview-runtime-key-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'container'));
  await writeFile(path.join(root, 'container/build.mjs'), 'build-v1');
  await writeFile(path.join(root, 'package-lock.json'), 'lock-v1');
  const reader = createPreviewRuntimeRevision(root, 'build', 'local', '24');
  const first = await reader();
  await mkdir(path.join(root, 'dist'));
  await writeFile(path.join(root, 'dist/index.html'), 'output');
  await writeFile(path.join(root, 'README.md'), 'docs');
  assert.equal(await createPreviewRuntimeRevision(root, 'build', 'local', '24')(), first);
  for (const name of ['container/build.mjs', 'package-lock.json', 'preview.config.ts']) {
    await writeFile(path.join(root, name), 'changed');
    assert.notEqual(await createPreviewRuntimeRevision(root, 'build', 'local', '24')(), first);
    assert.equal(await reader(), first, 'runtime is fixed until restart');
  }
  const current = await createPreviewRuntimeRevision(root, 'build', 'local', '24')();
  assert.notEqual(await createPreviewRuntimeRevision(root, 'build', 'docker', '24')(), current);
  assert.notEqual(await createPreviewRuntimeRevision(root, 'build', 'local', '25')(), current);
  await assert.rejects(createPreviewRuntimeRevision(path.join(root, 'absent'), 'build')());
});

test('force reinspection publishes a new image identity, and current revisions cannot borrow historical captures', async (t) => {
  const f = captureFixture();
  t.after(() => f.inspection.close());
  const first = JSON.parse(await f.inspection.tools.inspect());
  const forced = JSON.parse(await f.inspection.tools.inspect(undefined, {}, { force: true }));
  assert.notEqual(forced.imageRef, first.imageRef);
  assert.equal((await f.inspection.resolveImage(first.imageRef))!.data.toString(), 'image-1');
  assert.equal((await f.inspection.resolveImage(forced.imageRef))!.data.toString(), 'image-2');
  assert.equal(await f.inspection.tools.inspect(), JSON.stringify(forced));
  f.api.createSession = async () =>
    ({
      current: {
        previewId: 'new-revision',
        fileRevision: 2,
        entryPath: entry,
        status: 'ready',
      },
    }) as never;
  const current = JSON.parse(await f.inspection.tools.inspect());
  assert.equal(current.fileRevision, 2);
  assert.equal(current.previewId, 'new-revision');
  assert.notEqual(current.imageRef, forced.imageRef);
  assert.equal(f.captures(), 3);
});

test('bundled runtime resolves package resources from a foreign cwd and a symlinked entry', async (t) => {
  const { build } = await import('esbuild');
  const { spawnSync } = await import('node:child_process');
  const { symlink } = await import('node:fs/promises');
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'preview-foreign-cwd-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pkg = path.join(root, 'package');
  const foreign = path.join(root, 'foreign');
  for (const folder of ['preview-template', 'preview-browser', 'dist'])
    await mkdir(path.join(pkg, folder), { recursive: true });
  await mkdir(foreign);
  await writeFile(path.join(pkg, 'preview-template/build.mjs'), 'trusted template');
  await writeFile(path.join(pkg, 'preview-browser/capture.mjs'), 'trusted browser');
  await writeFile(path.join(pkg, 'preview.config.json'), '{"engine":"local"}');
  const outfile = path.join(pkg, 'dist/probe.mjs');
  await build({
    stdin: {
      contents: `import { previewBuildRevision, previewCaptureRevision } from ${JSON.stringify(path.resolve('src/functions/d2c/preview/fingerprint.ts'))}; console.log(JSON.stringify(await Promise.all([previewBuildRevision(), previewCaptureRevision()])));`,
      resolveDir: process.cwd(),
      sourcefile: 'probe.ts',
      loader: 'ts',
    },
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    logLevel: 'silent',
  });
  const direct = spawnSync(process.execPath, [outfile], { cwd: foreign, encoding: 'utf8' });
  assert.equal(direct.status, 0, direct.stderr);
  const keys = JSON.parse(direct.stdout) as string[];
  assert.equal(keys.length, 2);
  assert.ok(keys.every((key) => /^[a-f0-9]{64}$/.test(key)));
  const linked = path.join(root, 'probe-link.mjs');
  await symlink(outfile, linked);
  const throughLink = spawnSync(process.execPath, [linked], { cwd: foreign, encoding: 'utf8' });
  assert.equal(throughLink.status, 0, throughLink.stderr);
  assert.equal(throughLink.stdout, direct.stdout);
  await writeFile(path.join(pkg, 'preview-template/build.mjs'), 'changed trusted template');
  const changed = spawnSync(process.execPath, [linked], { cwd: foreign, encoding: 'utf8' });
  assert.equal(changed.status, 0, changed.stderr);
  assert.notEqual(JSON.parse(changed.stdout)[0], keys[0]);
});

test('dynamic font provider is read per inspection; equivalent values reuse and changed values recapture', async (t) => {
  const f = captureFixture();
  t.after(() => f.inspection.close());
  let catalog: NonNullable<Parameters<typeof createPreviewInspection>[0]['fontFaces']> = [];
  let captures = 0;
  const inspection = createPreviewInspection({
    service: f.api,
    userId: 'employee-a',
    sessionId: 'session',
    signal: signal(),
    assertLease: async () => {},
    readFontFaces: () => catalog,
    capture: async () => {
      captures++;
      return {
        image: Buffer.from('font-image'),
        mimeType: 'image/png',
        width: 375,
        height: 900,
        truncated: false,
        errors: [],
        missingAssets: [],
      };
    },
  });
  t.after(() => inspection.close());
  const empty = await inspection.tools.inspect();
  catalog = [];
  assert.equal(await inspection.tools.inspect(), empty);
  catalog = [
    {
      family: 'Changed',
      weight: 400,
      style: 'normal',
      display: 'swap',
      format: 'woff2',
      src: 'https://example.com/changed.woff2',
    },
  ];
  assert.notEqual(await inspection.tools.inspect(), empty);
  assert.equal(captures, 2);
});
