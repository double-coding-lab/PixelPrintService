import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { realpathSync, existsSync, mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { connection, repository, repositorySources } from '../src/functions/d2c/repository/git';

test('only hosted HTTPS repositories and safe refs', () => {
  for (const url of [
    'https://github.com/a/b',
    'https://gitlab.com/a/b/c.git',
    'https://gitee.com/u/project',
  ])
    assert.ok(connection.parse({ url }).url.endsWith('.git'));
  for (const url of [
    'https://github.com.evil/a/b',
    'https://x@github.com/a/b',
    'file:///tmp/a',
    'https://gitee.com/a/b?key=x',
  ])
    assert.equal(connection.safeParse({ url }).success, false);
  for (const branch of ['../master', '--help', 'feature/.a', 'foo:bar'])
    assert.equal(connection.safeParse({ url: 'https://github.com/a/b', branch }).success, false);
});

test('import and review a local bare repository, preserve binary and unrelated files, reject stale delivery', async (t) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'pp-test-'));
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir }).toString().trim();
  const real = execFileSync('which', ['git']).toString().trim();
  git('init', '-q', '-b', 'main');
  mkdirSync(join(dir, 'app'));
  writeFileSync(join(dir, 'app/App.tsx'), 'export default ()=>null');
  writeFileSync(join(dir, 'app/logo.png'), Buffer.from([255, 0, 1]));
  writeFileSync(join(dir, 'app/.env'), 'private');
  writeFileSync(join(dir, 'README.md'), 'keep');
  git('add', '.');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'base');
  git('branch', 'feature/calendar');
  git('clone', '-q', '--bare', '.', join(dir, 'remote'));
  const url = 'https://github.com/example/project.git';
  writeFileSync(
    join(dir, 'git'),
    `#!/bin/bash
export GIT_ALLOW_PROTOCOL=file
exec "${real}" -c "url.file://${dir}/remote.insteadOf=${url}" "$@"
`,
    { mode: 0o700 },
  );
  process.env.PATH = dir + ':' + path;
  const input = connection.parse({ url, root: 'app' });
  const sources = await repositorySources(connection.parse({ url }));
  assert.equal(sources.branch, 'main');
  assert.deepEqual(sources.branches.sort(), ['feature/calendar', 'main']);
  assert.deepEqual(sources.directories, ['', 'app']);
  assert.equal(
    (await repositorySources({ ...input, branch: 'feature/calendar' })).branch,
    'feature/calendar',
  );
  await assert.rejects(repositorySources({ ...input, branch: 'missing' }), /分支不存在/);
  const { binding, files } = await repository(input);
  assert.equal(binding.branch, 'main');
  assert.deepEqual([...files!.keys()], ['App.tsx', 'logo.png']);
  assert.deepEqual([...files!.get('logo.png')!], [255, 0, 1]);
  if (process.env.PIXELPRINT_BROWSER_TESTS === '1') {
    mkdirSync(join(dir, 'input'));
    for (const [name, bytes] of files!) writeFileSync(join(dir, 'input', name), bytes);
    execFileSync(
      process.execPath,
      ['preview-template/container/build.mjs', 'h5', 'App.tsx', 'px', '750'],
      { env: { ...process.env, PIXELPRINT_PREVIEW_ROOT: dir } },
    );
    assert.ok(existsSync(join(dir, 'output/index.html')));
  }
  const delivery = {
    files: files!,
    expected: binding.sha,
    message: 'edit',
    reviewScope: ['alice', 'session', 1] as [string, string, number],
    beforePush: async () => {},
  };
  files!.set('App.tsx', Buffer.from('edited'));
  const review = await repository(input, delivery);
  assert.deepEqual(review.changes, ['app/App.tsx']);
  assert.match(review.diff!, /edited/);
  await assert.rejects(
    repository(input, { ...delivery, reviewScope: ['bob', 'session', 1], plan: review.plan }),
    /重新审阅/,
  );
  files!.set('App.tsx', Buffer.from('stale'));
  await assert.rejects(repository(input, { ...delivery, plan: review.plan }), /审阅/);
  files!.set('App.tsx', Buffer.from('edited'));
  const next = await repository(input, { ...delivery, plan: review.plan });
  assert.equal(git('--git-dir=remote', 'rev-parse', 'main'), next.commit);
  assert.equal(git('--git-dir=remote', 'show', 'main:README.md'), 'keep');
  await assert.rejects(repository(input, delivery), /新提交/);
  const design = { ...input, root: '', newBranch: 'feature/design' };
  const publish = {
    ...delivery,
    expected: undefined,
    files: new Map([['pages/home/index.tsx', Buffer.from('new page')]]),
  };
  const preview = await repository(design, publish);
  await repository(design, { ...publish, plan: preview.plan });
  assert.equal(git('--git-dir=remote', 'show', 'feature/design:pages/home/index.tsx'), 'new page');

  rmSync(join(dir, 'remote'), { recursive: true });
  git('init', '--bare', '-q', '-b', 'main', 'remote');
  const empty = { ...design, newBranch: '' };
  const initial = await repository(empty, publish);
  await repository(empty, { ...publish, plan: initial.plan });
  assert.equal(git('--git-dir=remote', 'show', 'main:pages/home/index.tsx'), 'new page');
});
