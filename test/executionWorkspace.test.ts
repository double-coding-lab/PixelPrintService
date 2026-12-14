import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  restoreExecutionWorkspace,
  type ExecutionFile,
  type ExecutionWorkspaceInput,
} from '../src/functions/d2c/run/workspace';
import { createConfigSnapshot } from '../src/functions/d2c/utils/config';
import { readTemplateResources } from '../src/functions/d2c/workspace/resources';
import { StorageError } from '../src/hooks/tools/storage';
import { RunExecutionError } from '../src/functions/d2c/run/errors';

const bundlePromise = readTemplateResources(path.resolve('pixelprint'));

/** 只构造本地临时副本与离线对象存储，不连接模型、数据库或 Nephele。 */
async function fixture(t: TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'execution-restore-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bundle = await bundlePromise;
  const input: ExecutionWorkspaceInput = {
    workRoot: path.join(root, 'work'),
    resourceRevisionId: 'resource-fixed',
    bundleHash: bundle.hash,
    bundleObject: { fixed: 'immutable-object' },
    configSnapshot: createConfigSnapshot(bundle.defaultConfigs, 'h5', 3, 'resource-fixed'),
    files: [],
    limits: { filesPerSession: 500, textFileBytes: 2097152, uploadBytes: 30000000 },
    store: {
      async load(locator) {
        assert.deepEqual(locator, { fixed: 'immutable-object' });
        return structuredClone(bundle);
      },
    },
    assertLease: async () => {},
  };
  return { root, bundle, input };
}

/** 从确定字节生成稳定文件清单，摘要与大小均与正式存储约定一致。 */
function file(relative = 'src/Page.tsx', content = 'export default () => <div>页面</div>;') {
  return {
    path: relative,
    kind: 'source' as const,
    content,
    objectLocator: null,
    size: Buffer.byteLength(content),
    sha256: createHash('sha256').update(content).digest('hex'),
  };
}

test('恢复固定完整资源、配置快照和源码；每次目录独立且清理不影响其他轮次', async (t) => {
  const { input, bundle } = await fixture(t);
  const config = structuredClone(bundle.defaultConfigs);
  config.h5.project.name = '工作区自定义';
  input.configSnapshot = createConfigSnapshot(config, 'h5', 3, 'resource-fixed');
  input.files = [file()];
  const first = await restoreExecutionWorkspace(input);
  const second = await restoreExecutionWorkspace(input);
  assert.notEqual(first.directory, second.directory);
  assert.equal((await fs.stat(first.directory)).mode & 0o777, 0o700);
  assert.equal(
    await fs.readFile(path.join(first.workspace, 'src/Page.tsx'), 'utf8'),
    file().content,
  );
  assert.equal(
    JSON.parse(await fs.readFile(path.join(first.workspace, 'pp-d2c.config.json'), 'utf8')).project
      .name,
    '工作区自定义',
  );
  assert.equal(await fs.readFile(first.skillFile, 'utf8'), first.skill);
  for (const resource of bundle.files)
    assert.deepEqual(
      await fs.readFile(path.join(first.resources, resource.path)),
      Buffer.from(resource.content, 'base64'),
    );
  assert.deepEqual((await fs.readdir(first.workspace)).sort(), ['pp-d2c.config.json', 'src']);
  assert.equal((await fs.stat(first.skillFile)).mode & 0o777, 0o400);
  await first.dispose();
  await first.dispose();
  await assert.rejects(fs.stat(first.directory), { code: 'ENOENT' });
  assert.ok((await fs.stat(second.workspace)).isDirectory());
  await second.dispose();
});

test('缺失图片通过可信404显式列入待补取，源码和正常图片仍恢复且不创建占位图', async (t) => {
  const { input } = await fixture(t);
  const bytes = Buffer.from('existing-image');
  const image = (relative: string): ExecutionFile => ({
    ...file(relative),
    kind: 'asset',
    content: null,
    objectLocator: { fileName: relative, mimeType: 'image/png' },
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  });
  input.files = [file(), image('static/missing.png'), image('static/ready.png')];
  input.readBinary = async (value) => {
    if (value.path === 'static/missing.png')
      throw new RunExecutionError(
        'STORAGE_FAILED',
        { stage: 'storage' },
        new StorageError('download', 'NOT_FOUND', 404),
      );
    return bytes;
  };
  const restored = await restoreExecutionWorkspace(input);
  assert.deepEqual(restored.missingImages, ['static/missing.png']);
  assert.equal(
    await fs.readFile(path.join(restored.workspace, 'src/Page.tsx'), 'utf8'),
    file().content,
  );
  assert.deepEqual(await fs.readFile(path.join(restored.workspace, 'static/ready.png')), bytes);
  await assert.rejects(fs.stat(path.join(restored.workspace, 'static/missing.png')), {
    code: 'ENOENT',
  });
  assert.equal(input.files.length, 3);
  await restored.dispose();
});

test('图片的权限、网络、损坏与非图片404仍阻断恢复；取消不能降级为缺图', async (t) => {
  const { input } = await fixture(t);
  for (const [relative, kind, error] of [
    ['static/a.png', 'asset', new StorageError('download', 'ACCESS_DENIED', 403)],
    ['static/a.png', 'asset', new StorageError('download', 'UNAVAILABLE', 503)],
    ['static/a.woff2', 'asset', new StorageError('download', 'NOT_FOUND', 404)],
    ['screenshots/a.png', 'attachment', new StorageError('download', 'NOT_FOUND', 404)],
    ['static/a.png', 'asset', Object.assign(new Error('untrusted'), { statusCode: 404 })],
  ] as const) {
    input.files = [
      { ...file(relative), kind, content: null, objectLocator: { fileName: relative } },
    ];
    input.readBinary = async () => {
      throw error;
    };
    await assert.rejects(restoreExecutionWorkspace(input), (value) => value === error);
  }
  const controller = new AbortController();
  input.signal = controller.signal;
  input.files = [
    { ...file('static/a.png'), kind: 'asset', content: null, objectLocator: { fileName: 'a.png' } },
  ];
  input.readBinary = async () => {
    controller.abort();
    throw new StorageError('download', 'NOT_FOUND', 404);
  };
  await assert.rejects(restoreExecutionWorkspace(input), { name: 'AbortError' });
});

test('RN 使用固定 RN Skill 和自定义 RN 配置；受控二进制与缓存可恢复', async (t) => {
  const { input, bundle } = await fixture(t);
  input.configSnapshot = createConfigSnapshot(bundle.defaultConfigs, 'rn', 2, 'resource-fixed');
  const binary = Buffer.from([0, 255, 128, 10]);
  input.files = [
    {
      ...file('assets/a.png'),
      kind: 'asset',
      content: null,
      objectLocator: { fileName: 'immutable-image' },
      size: binary.length,
      sha256: createHash('sha256').update(binary).digest('hex'),
    },
    { ...file('.d2c-cache/key/node.json', '{}'), kind: 'internal' },
  ];
  input.readBinary = async (value) => {
    assert.deepEqual(value.objectLocator, { fileName: 'immutable-image' });
    return binary;
  };
  const result = await restoreExecutionWorkspace(input);
  assert.match(result.skillFile, /pp-d2c-rn/);
  assert.deepEqual(await fs.readFile(path.join(result.workspace, 'assets/a.png')), binary);
  assert.equal(
    await fs.readFile(path.join(result.workspace, '.d2c-cache/key/node.json'), 'utf8'),
    '{}',
  );
  await result.dispose();
});

test('资源或配置摘要、修订损坏时拒绝，尚不创建执行目录', async (t) => {
  const { input } = await fixture(t);
  await assert.rejects(
    restoreExecutionWorkspace({ ...input, bundleHash: '0'.repeat(64) }),
    /资源摘要/,
  );
  await assert.rejects(
    restoreExecutionWorkspace({ ...input, resourceRevisionId: 'another' }),
    /配置资源修订/,
  );
  await assert.rejects(
    restoreExecutionWorkspace({
      ...input,
      configSnapshot: { ...input.configSnapshot, hash: '0'.repeat(64) },
    }),
    /配置摘要/,
  );
  await assert.rejects(fs.stat(input.workRoot), { code: 'ENOENT' });
});

test('拒绝越界、内部资料冒充产物、重复和目录冲突', async (t) => {
  const { input } = await fixture(t);
  const cases: ExecutionFile[][] = [
    [file('../outside')],
    [file('src/')],
    [file('SKILL.md')],
    [file('pp-d2c.config.json')],
    [file('.d2c-cache/key')],
    [{ ...file('secret.env'), kind: 'internal' }],
    [file(), file()],
    [file('src'), file('src/Page.tsx')],
    [file('pp-d2c.config.json/escape')],
  ];
  for (const files of cases) await assert.rejects(restoreExecutionWorkspace({ ...input, files }));
  await assert.rejects(fs.stat(input.workRoot), { code: 'ENOENT' });
});

test('文件摘要、字节数、非法文本、下载错误均失败并清理随机目录', async (t) => {
  const { input } = await fixture(t);
  for (const bad of [
    { ...file(), sha256: '0'.repeat(64) },
    { ...file(), size: 1 },
    file('src/a.ts', '\ud800'),
    file('src/a.ts', '\0'),
  ]) {
    await assert.rejects(restoreExecutionWorkspace({ ...input, files: [bad] }), /字节或摘要/);
    assert.deepEqual(await fs.readdir(input.workRoot), []);
  }
  const binary: ExecutionFile = {
    ...file('assets/a.png'),
    content: null,
    objectLocator: { fileName: 'failed-download' },
    kind: 'asset',
  };
  await assert.rejects(
    restoreExecutionWorkspace({
      ...input,
      files: [binary],
      readBinary: async () => {
        throw new Error('离线下载失败');
      },
    }),
    /离线下载失败/,
  );
  assert.deepEqual(await fs.readdir(input.workRoot), []);
});

test('失去租约或取消后不返回目录，下载返回后仍会检查租约', async (t) => {
  const { input } = await fixture(t);
  let valid = true;
  const content = Buffer.from('binary');
  await assert.rejects(
    restoreExecutionWorkspace({
      ...input,
      files: [
        { ...file('assets/a.png', 'binary'), kind: 'asset', content: null, objectLocator: {} },
      ],
      assertLease: async () => {
        if (!valid) throw new Error('LEASE_LOST');
      },
      readBinary: async () => {
        valid = false;
        return content;
      },
    }),
    /LEASE_LOST/,
  );
  assert.deepEqual(await fs.readdir(input.workRoot), []);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(restoreExecutionWorkspace({ ...input, signal: controller.signal }), {
    name: 'AbortError',
  });
});

test('拒绝缺失下载能力、配额超限和符号链接执行根，清理拒绝替换后的目录', async (t) => {
  const { input, root } = await fixture(t);
  await assert.rejects(
    restoreExecutionWorkspace({
      ...input,
      files: [file()],
      limits: { ...input.limits, textFileBytes: 1 },
    }),
  );
  await assert.rejects(
    restoreExecutionWorkspace({
      ...input,
      files: [file(), file('src/B.ts')],
      limits: { ...input.limits, filesPerSession: 1 },
    }),
  );
  await assert.rejects(
    restoreExecutionWorkspace({
      ...input,
      files: [{ ...file(), content: null, objectLocator: {} }],
    }),
  );
  await fs.symlink(root, input.workRoot);
  await assert.rejects(restoreExecutionWorkspace(input), /普通目录/);
  await fs.unlink(input.workRoot);
  const result = await restoreExecutionWorkspace(input);
  await fs.rename(result.directory, result.directory + '-saved');
  await fs.symlink(root, result.directory);
  await assert.rejects(result.dispose(), /已被替换/);
  assert.ok((await fs.stat(root)).isDirectory());
});

test('稳定执行清单可在后续轮次恢复，普通隐藏文件仍拒绝', async (t) => {
  const { input } = await fixture(t);
  input.files = [{ ...file('pages/page/.d2c-tasks.md', '# 执行清单'), kind: 'internal' }];
  const restored = await restoreExecutionWorkspace(input);
  assert.equal(
    await fs.readFile(path.join(restored.workspace, 'pages/page/.d2c-tasks.md'), 'utf8'),
    '# 执行清单',
  );
  await restored.dispose();
  input.files = [{ ...file('pages/page/.env', 'secret'), kind: 'internal' }];
  await assert.rejects(restoreExecutionWorkspace(input));
});
