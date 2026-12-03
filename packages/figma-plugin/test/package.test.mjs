import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

test('public package contains only the public Figma host and publicly downloadable dependencies', async () => {
  const forbidden = new RegExp(['pen' + 'cil', 'ctrip' + 'corp', 'fws' + '.qa'].join('|'), 'i');
  async function inspect(directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      assert.equal(forbidden.test(file), false, file);
      if (entry.isDirectory()) await inspect(file);
      else assert.equal(forbidden.test(await fs.readFile(file, 'utf8')), false, file);
    }
  }
  for (const directory of ['src', 'scripts', 'assets']) await inspect(directory);
  const config = JSON.parse(await fs.readFile('plugin.config.json', 'utf8'));
  assert.deepEqual(Object.keys(config).sort(), ['figmaPluginId', 'platformOrigin']);
  assert.equal(new URL(config.platformOrigin).protocol, 'https:');
  const lock = JSON.parse(await fs.readFile('package-lock.json', 'utf8'));
  for (const item of Object.values(lock.packages))
    if (item.resolved) assert.equal(new URL(item.resolved).origin, 'https://registry.npmjs.org');
});
