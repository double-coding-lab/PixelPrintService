import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cleanCiNpmTemporary } from '../scripts/clean-ci-cache.mjs';

/** Model the Git workspace pollution seen in CI without fetching remote packages. */
async function fixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'ci-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const file of [
    '.npm/_cacache/tmp/git-clone/node_modules/package/.npm/nested',
    '.npm/_cacache/content-v2/tarball',
    '.npm/_cacache/index-v5/entry',
    'node_modules/package/index.js',
  ]) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), 'keep');
  }
  return root;
}

test('CI drops completed Git clones before caching, retaining npm content and installed packages', async (t) => {
  const root = await fixture(t);
  await cleanCiNpmTemporary(root, {});
  assert.ok(await lstat(path.join(root, '.npm/_cacache/tmp')));
  await cleanCiNpmTemporary(root, { CI: 'true' });
  await cleanCiNpmTemporary(root, { GITLAB_CI: 'true' });
  await assert.rejects(lstat(path.join(root, '.npm/_cacache/tmp')), { code: 'ENOENT' });
  for (const file of [
    '.npm/_cacache/content-v2/tarball',
    '.npm/_cacache/index-v5/entry',
    'node_modules/package/index.js',
  ])
    assert.equal(await readFile(path.join(root, file), 'utf8'), 'keep');
});

test('cache ancestor symlinks never permit deleting another project', async (t) => {
  const root = await fixture(t);
  const outside = await fixture(t);
  await rm(path.join(root, '.npm'), { recursive: true });
  await symlink(path.join(outside, '.npm'), path.join(root, '.npm'));
  await cleanCiNpmTemporary(root, { CI: '1' });
  assert.ok(await lstat(path.join(outside, '.npm/_cacache/tmp')));
  await rm(path.join(root, '.npm'));
  await mkdir(path.join(root, '.npm'));
  await symlink(path.join(outside, '.npm/_cacache'), path.join(root, '.npm/_cacache'));
  await cleanCiNpmTemporary(root, { CI: '1' });
  assert.ok(await lstat(path.join(outside, '.npm/_cacache/tmp')));
});
