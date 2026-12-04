import './helpers/projectFixture';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createGenerationTools } from '../src/functions/d2c/run/tools';
import { RunExecutionError } from '../src/functions/d2c/run/errors';
import { ToolIssue } from '../src/functions/d2c/run/toolFeedback';

/** 使用真实工具边界，持久删除仅记录调用，避免缓存保护测试产生外部副作用。 */
async function fixture(t: TestContext) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'delete-file-recovery-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const workspace = path.join(directory, 'workspace');
  const resources = path.join(directory, 'resources');
  await fs.mkdir(workspace);
  await fs.mkdir(path.join(resources, 'templates/skills/pp-d2c/bin'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'pp-d2c.config.json'), '{}');
  for (const script of ['figma.mjs', 'check-rules.mjs'])
    await fs.writeFile(
      path.join(resources, 'templates/skills/pp-d2c/bin', script),
      'throw new Error("unexpected script");',
    );
  const cache = '.d2c-cache/fixedKey/nodes/Cvy9i.json';
  await fs.mkdir(path.dirname(path.join(workspace, cache)), { recursive: true });
  await fs.writeFile(path.join(workspace, cache), '{"node":{"id":"Cvy9i"}}');
  const removed: string[] = [];
  const input = {
    restored: {
      directory,
      workspace,
      resources,
      skill: '',
      skillFile: '',
      configHash: '',
      bundleHash: '',
      dispose: async () => {},
    },
    figmaUrl: 'https://www.figma.com/design/fixedKey/Test?node-id=1-2',
    target: 'h5' as const,
    proxyUrl: 'http://unused.internal:8080',
    allowedHosts: ['api.figma.com'],
    textFileBytes: 65536,
    uploadBytes: 65536,
    signal: new AbortController().signal,
    token: async () => 'unused',
    redact: (value: string) => value,
    save: async () => {},
    saveBinary: async () => {},
    remove: async (relative: string) => {
      removed.push(relative);
    },
    assertLease: async () => {},
  };
  return { directory, workspace, cache, removed, input };
}

test('删除节点缓存和受保护文件返回可纠正反馈，文件保留且后续源码可删除', async (t) => {
  const f = await fixture(t);
  const runtime = await createGenerationTools(f.input);
  const configBefore = await fs.readFile(path.join(f.workspace, 'pp-d2c.config.json'), 'utf8');
  for (const relative of [f.cache, 'pp-d2c.config.json', 'SKILL.md', 'node_modules/a.js']) {
    await assert.rejects(runtime.tools.remove(relative), (error: unknown) => {
      assert.ok(error instanceof ToolIssue);
      assert.equal(error.feedback.code, 'FILE_DELETE_NOT_ALLOWED');
      assert.equal(error.feedback.action, 'adjust');
      assert.equal(error.feedback.path, relative);
      assert.match(error.feedback.message, /fetch-node/);
      return true;
    });
  }
  assert.deepEqual(f.removed, []);
  assert.equal(
    await fs.readFile(path.join(f.workspace, f.cache), 'utf8'),
    '{"node":{"id":"Cvy9i"}}',
  );
  assert.equal(
    await fs.readFile(path.join(f.workspace, 'pp-d2c.config.json'), 'utf8'),
    configBefore,
  );
  await fs.writeFile(path.join(f.workspace, 'old.tsx'), 'export default () => null;');
  assert.equal(await runtime.tools.remove('old.tsx'), '已删除：old.tsx');
  assert.deepEqual(f.removed, ['old.tsx']);
  await assert.rejects(fs.stat(path.join(f.workspace, 'old.tsx')), { code: 'ENOENT' });
});

test('无效路径无删除副作用，真实符号链接与存储故障不降为可纠错参数', async (t) => {
  const f = await fixture(t);
  const runtime = await createGenerationTools(f.input);
  for (const relative of [
    '../outside.tsx',
    '/tmp/outside.tsx',
    'src/',
    './old.tsx',
    '',
    'src\\old.tsx',
  ]) {
    await assert.rejects(runtime.tools.remove(relative), (error: unknown) => {
      assert.ok(error instanceof ToolIssue);
      assert.equal(error.feedback.code, 'INVALID_ARGUMENT');
      return true;
    });
  }
  await fs.writeFile(path.join(f.directory, 'outside.tsx'), 'untouched');
  await fs.symlink(path.join(f.directory, 'outside.tsx'), path.join(f.workspace, 'alias.tsx'));
  await assert.rejects(runtime.tools.remove('alias.tsx'), (error: unknown) => {
    assert.ok(error instanceof RunExecutionError);
    assert.ok(!(error instanceof ToolIssue));
    return true;
  });
  assert.deepEqual(f.removed, []);
  assert.equal(await fs.readFile(path.join(f.directory, 'outside.tsx'), 'utf8'), 'untouched');
  const storageFailure = new RunExecutionError('STORAGE_FAILED', { stage: 'storage' });
  const storage = await fixture(t);
  await fs.writeFile(path.join(storage.workspace, 'source.tsx'), 'unchanged');
  const failed = await createGenerationTools({
    ...storage.input,
    remove: async () => {
      throw storageFailure;
    },
  });
  await assert.rejects(
    failed.tools.remove('source.tsx'),
    (error) => error instanceof RunExecutionError && error.code === 'STORAGE_FAILED',
  );
  assert.equal(await fs.readFile(path.join(storage.workspace, 'source.tsx'), 'utf8'), 'unchanged');
});
