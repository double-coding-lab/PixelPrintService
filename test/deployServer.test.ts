import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, copyFile, rm, chmod } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

const release = 'a'.repeat(40);
const script = path.resolve('scripts/deploy-server.sh');
const runtimeFiles = [
  'Dockerfile',
  'package.json',
  'preview-template/package.json',
  'preview-browser/package.json',
  'package-lock.json',
  'preview-template/package-lock.json',
  'preview-browser/package-lock.json',
  'image-compression/requirements.txt',
  'scripts/prepare-image-compression.mjs',
  'scripts/pip-environment.mjs',
  'scripts/prepare-preview.mjs',
  'preview-browser/build.sh',
  'preview-browser/verify-fonts.mjs',
];

/** Exercise the actual deploy script with isolated command boundaries; no SSH or live Docker. */
async function fixture(
  t: any,
  options: {
    stale?: boolean;
    healthFailure?: boolean;
    badArchive?: boolean;
    fetchFailures?: number;
    fetchError?: string;
    proxy?: boolean;
    buildNoProxy?: string;
    rebuild?: boolean;
    fontChange?: boolean;
    extraInput?: boolean;
  } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), 'pixelprint-deploy smoke-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = path.join(root, 'app');
  const bin = path.join(root, 'bin');
  const source = path.join(root, 'source');
  const build = path.join(root, 'build');
  for (const dir of [app, bin, source, path.join(app, '.runtime'), path.join(build, 'dist/public')])
    await mkdir(dir, { recursive: true });
  for (const file of runtimeFiles) {
    await mkdir(path.dirname(path.join(app, file)), { recursive: true });
    await writeFile(path.join(app, file), '{}');
    await mkdir(path.dirname(path.join(source, file)), { recursive: true });
    await writeFile(path.join(source, file), '{}');
  }
  await copyFile('scripts/runtime-signature.sh', path.join(app, 'scripts/runtime-signature.sh'));
  await copyFile('scripts/runtime-signature.sh', path.join(source, 'scripts/runtime-signature.sh'));
  await writeFile(path.join(source, 'fixture.txt'), 'source');
  await writeFile(path.join(build, 'dist/index.js'), 'console.log("fixture")');
  await writeFile(path.join(build, 'dist/public/index.html'), '<html></html>');
  await writeFile(
    path.join(build, 'dist/release.json'),
    JSON.stringify({ commit: options.badArchive ? 'b'.repeat(40) : release }),
  );
  const archive = path.join(root, 'build.tgz');
  execFileSync('tar', ['-czf', archive, '-C', build, 'dist'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  if (options.extraInput) {
    await writeFile(path.join(app, 'build-ca.crt'), 'public build certificate');
    await chmod(path.join(app, 'build-ca.crt'), 0o644);
  }
  const log = path.join(root, 'events');
  await writeFile(log, '');
  async function executable(name: string, body: string) {
    await writeFile(path.join(bin, name), '#!/bin/sh\nset -eu\n' + body + '\n', { mode: 0o755 });
  }
  await executable(
    'git',
    `while [ "$1" = '-c' ]; do shift 2; done
  case "$1" in
    fetch)
      count=0
      [ ! -f "$TEST_FETCH_COUNT" ] || count=$(cat "$TEST_FETCH_COUNT")
      count=$((count + 1)); printf '%s' "$count" > "$TEST_FETCH_COUNT"
      if [ "$count" -le "$TEST_FETCH_FAILURES" ]; then printf '%s\\n' "$TEST_FETCH_ERROR" >&2; exit 128; fi
      exit 0 ;;
    merge) exit 0 ;;
    rev-parse) printf '%s\\n' "$TEST_MAIN_SHA" ;;
    archive) exec tar -cf - -C "$TEST_SOURCE" . ;;
    *) exit 91 ;;
  esac`,
  );
  await executable(
    'docker',
    `printf '%s\\n' "$*" >> "$TEST_LOG"
  case "$1" in
    build)
      if [ "$TEST_EXTRA_INPUT" = 1 ]; then
        for context do :; done
        python3 -c 'import pathlib,stat,sys; p=pathlib.Path(sys.argv[1])/"build-ca.crt"; assert stat.S_IMODE(p.stat().st_mode)==0o644; assert p.read_text()=="public build certificate"' "$context"
      fi ;;
    inspect) echo sha256:111111 ;;
    image) case "$2" in inspect) echo sha256:222222 ;; esac ;;
    compose) case "$*" in *'ps -q app'*) echo fixture-container ;; esac ;;
  esac`,
  );
  await executable('curl', '[ "${TEST_HEALTH_FAIL:-0}" = 0 ]');
  await executable('sleep', 'exit 0');
  // macOS has no flock; this substitute only models the lock boundary, not lock correctness.
  await executable('flock', 'exit 0');
  const env = {
    ...process.env,
    PATH: bin + path.delimiter + process.env.PATH,
    PIXELPRINT_DEPLOY_DIR: app,
    TEST_SOURCE: source,
    TEST_LOG: log,
    TEST_MAIN_SHA: options.stale ? 'b'.repeat(40) : release,
    TEST_HEALTH_FAIL: options.healthFailure ? '1' : '0',
    TEST_FETCH_COUNT: path.join(root, 'fetch-count'),
    TEST_FETCH_FAILURES: String(options.fetchFailures ?? 0),
    TEST_FETCH_ERROR: options.fetchError ?? 'SSL_ERROR_SYSCALL',
    ...(options.proxy
      ? {
          DEPLOY_GIT_PROXY: 'http://127.0.0.1:7890',
          DEPLOY_BUILD_PROXY: 'http://host.docker.internal:7890',
        }
      : {}),
    DEPLOY_BUILD_NO_PROXY: options.buildNoProxy ?? '',
    DEPLOY_BUILD_FILES: options.extraInput ? 'build-ca.crt' : '',
    TEST_EXTRA_INPUT: options.extraInput ? '1' : '0',
  };
  const signature = execFileSync('bash', ['scripts/runtime-signature.sh'], {
    cwd: app,
    encoding: 'utf8',
    env,
  });
  await writeFile(
    path.join(app, '.runtime/runtime-signature'),
    options.rebuild ? 'different' : signature,
  );
  await writeFile(path.join(app, '.runtime/runtime-image'), 'sha256:111111');
  if (options.fontChange)
    await writeFile(path.join(source, 'preview-browser/verify-fonts.mjs'), 'changed font check');
  const run = () =>
    spawnSync('bash', [script, release], {
      input: execFileSync('cat', [archive]),
      encoding: 'utf8',
      env,
      timeout: 15000,
    });
  return { app, log, run, fetchCount: env.TEST_FETCH_COUNT };
}

test('deployment refuses invalid commit input before reading an archive', () => {
  const result = spawnSync('bash', [script, 'main;echo unexpected'], { encoding: 'utf8' });
  assert.equal(result.status, 2);
});
test('stale queued release does not build or restart the app', async (t) => {
  const f = await fixture(t, { stale: true });
  assert.equal(f.run().status, 0);
  assert.equal(await readFile(f.log, 'utf8'), '');
});
test('archive with another commit never reaches image build', async (t) => {
  const f = await fixture(t, { badArchive: true });
  assert.notEqual(f.run().status, 0);
  assert.equal(await readFile(f.log, 'utf8'), '');
});
test('healthy release records the exact commit after template checks and activation', async (t) => {
  const f = await fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const events = await readFile(f.log, 'utf8');
  assert.match(events, /run --rm --entrypoint npm .* run check:templates/);
  assert.match(events, /up -d --no-build app/);
  assert.equal(
    (await readFile(path.join(f.app, '.runtime/deployed-commit'), 'utf8')).trim(),
    release,
  );
});
test('failed health check restores the previous image without recording success', async (t) => {
  const f = await fixture(t, { healthFailure: true });
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(
    await readFile(path.join(f.app, '.runtime/compose.release.yaml'), 'utf8'),
    /image: pixelprint-app:rollback-/,
  );
  assert.match(result.stderr, /restoring previous app image/);
});

for (const proxy of [false, true])
  test(`temporary Git transport failures retry fetch before activation; proxy=${proxy}`, async (t) => {
    const f = await fixture(t, { fetchFailures: 2, proxy });
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(f.fetchCount, 'utf8'), '3');
    assert.match(result.stderr, /retrying fetch/);
    assert.equal(
      (await readFile(path.join(f.app, '.runtime/deployed-commit'), 'utf8')).trim(),
      release,
    );
  });
for (const error of ['SSL_ERROR_SYSCALL', 'Authentication failed'])
  test(`fetch failure retains old deployment and stops with original status: ${error}`, async (t) => {
    const f = await fixture(t, { fetchFailures: 9, fetchError: error });
    const result = f.run();
    assert.equal(result.status, 128);
    assert.equal(await readFile(f.fetchCount, 'utf8'), error === 'SSL_ERROR_SYSCALL' ? '3' : '1');
    assert.equal(await readFile(f.log, 'utf8'), '');
  });

for (const buildNoProxy of ['', 'localhost,127.0.0.1,mirror.example.org'])
  test(`build bypass applies only to runtime image build; noProxy=${buildNoProxy || 'unset'}`, async (t) => {
    const f = await fixture(t, { proxy: true, rebuild: true, buildNoProxy });
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    const events = (await readFile(f.log, 'utf8')).split('\n');
    const runtimeBuild = events.find(
      (line) => line.startsWith('build ') && line.includes('Dockerfile.runtime'),
    )!;
    assert.ok(runtimeBuild);
    assert.match(runtimeBuild, /--build-arg HTTPS_PROXY=http:\/\/host.docker.internal:7890/);
    if (buildNoProxy) {
      assert.ok(runtimeBuild.includes(`--build-arg NO_PROXY=${buildNoProxy}`));
      assert.ok(runtimeBuild.includes(`--build-arg no_proxy=${buildNoProxy}`));
    } else {
      assert.doesNotMatch(runtimeBuild, /--build-arg (NO_PROXY|no_proxy)=/);
    }
    for (const line of events.filter((line) => !line.includes('Dockerfile.runtime')))
      assert.doesNotMatch(line, /--build-arg|NO_PROXY=/);
  });

test('declared public build inputs retain readable modes despite private deployment umask', async (t) => {
  const f = await fixture(t, { extraInput: true, rebuild: true });
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    (await readFile(path.join(f.app, '.runtime/deployed-commit'), 'utf8')).trim(),
    release,
  );
});

test('changed browser font verification invalidates the runtime image fingerprint', async (t) => {
  const f = await fixture(t, { fontChange: true });
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(await readFile(f.log, 'utf8'), /build .*Dockerfile.runtime/);
});
