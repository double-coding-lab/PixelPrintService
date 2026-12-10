import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { StorageFileClient, StorageFileObject } from '../src/hooks/tools/storage';

/** 临时公开示例配置、真实临时目录和离线 S3 替身；不读取部署凭据、不访问网络。 */
const temporary = await mkdtemp(path.join(tmpdir(), 'pixelprint-delete-'));
const configFile = path.join(temporary, 'project.config.json');
const sample = JSON.parse(await readFile('project.config.example.json', 'utf8'));
sample.auth = {
  sessionSecret: 'offline-delete-'.repeat(4),
  sessionTtlSeconds: 3600,
  users: [{ id: 'offline', name: 'Offline', passwordHash: 'scrypt$offline' }],
};
sample.storage = {
  driver: 'local',
  directory: path.join(temporary, 'objects'),
  publicUrl: 'http://localhost:3000/files/',
  bucket: 'owned-bucket',
  region: 'us-east-1',
  endpoint: '',
  accessKeyId: '',
  secretAccessKey: '',
  forcePathStyle: true,
};
const previous = process.env.PIXELPRINT_CONFIG;
process.env.PIXELPRINT_CONFIG = configFile;
await writeFile(configFile, JSON.stringify(sample));
const { projectConfig } = await import('../src/config/project');
const { createStorageFileClient, StorageError } = await import('../src/hooks/tools/storage');
const { withImageVariantDeletion } = await import('../src/hooks/tools/imageVariants');
const local = { ...projectConfig.storage };
const runtime = () => ({ d2c: { storage: { enabled: true }, limits: { uploadBytes: 10000 } } });
const input = {
  content: Buffer.from('actual bytes'),
  fileName: 'nested/original.png',
  contentType: 'image/png',
};
const reason = (value: string) => (error: unknown) =>
  error instanceof StorageError && error.reason === value;
after(async () => {
  Object.assign(projectConfig.storage, local);
  if (previous === undefined) delete process.env.PIXELPRINT_CONFIG;
  else process.env.PIXELPRINT_CONFIG = previous;
  await rm(temporary, { recursive: true, force: true });
});

test('local: 实际删除临时文件，重复删除及不存在的父目录均幂等，不创建目录', async () => {
  const client = createStorageFileClient(runtime);
  const object = await client.uploadFile(input);
  const filename = path.join(local.directory, object.fileName);
  assert.deepEqual(await readFile(filename), input.content);
  await client.deleteFile!(object);
  await assert.rejects(lstat(filename), { code: 'ENOENT' });
  await client.deleteFile!(object);
  await client.deleteFile!({
    ...object,
    fileName: 'missing/child.png',
    url: local.publicUrl + 'missing/child.png',
  });
  await assert.rejects(lstat(path.join(local.directory, 'missing')), { code: 'ENOENT' });
});

test('local: 拒绝任意URL、目录穿越、其他provider/bucket和非法元数据，不影响原文件', async () => {
  const client = createStorageFileClient(runtime);
  const object = await client.uploadFile({ ...input, fileName: 'safe/keep.png' });
  const invalid: unknown[] = [
    object.url,
    null,
    {},
    { ...object, provider: 's3' },
    { ...object, bucket: 'other-bucket' },
    { ...object, sha256: 'invalid' },
    { ...object, size: -1 },
    { ...object, url: 'https://external.invalid/files/safe/keep.png' },
    { ...object, url: object.url + '?other=1' },
    { ...object, url: local.publicUrl + 'safe/extra/../keep.png' },
    ...[
      '../outside',
      '/absolute',
      'safe/%2e%2e/keep.png',
      'safe\\keep.png',
      'safe//keep.png',
      'https://other/key',
    ].map((fileName) => ({ ...object, fileName })),
  ];
  for (const value of invalid)
    await assert.rejects(client.deleteFile!(value), reason('INVALID_INPUT'));
  assert.deepEqual(await readFile(path.join(local.directory, object.fileName)), input.content);
});

test('local: 拒绝父目录和叶子符号链接及目录对象，外部目标始终保留', async () => {
  const client = createStorageFileClient(runtime);
  const object = await client.uploadFile({ ...input, fileName: 'link-template.png' });
  const outside = path.join(temporary, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'keep.png'), 'outside');
  await symlink(outside, path.join(local.directory, 'escape'));
  await symlink(path.join(outside, 'keep.png'), path.join(local.directory, 'leaf.png'));
  await mkdir(path.join(local.directory, 'directory'));
  for (const key of ['escape/keep.png', 'leaf.png', 'directory'])
    await assert.rejects(
      client.deleteFile!({ ...object, fileName: key, url: local.publicUrl + key }),
      reason('INVALID_INPUT'),
    );
  assert.equal((await readFile(path.join(outside, 'keep.png'))).toString(), 'outside');
  const originalRoot = projectConfig.storage.directory;
  const alias = path.join(temporary, 'root-alias');
  await symlink(local.directory, alias);
  projectConfig.storage.directory = alias;
  try {
    await assert.rejects(client.deleteFile!(object), reason('INVALID_INPUT'));
  } finally {
    projectConfig.storage.directory = originalRoot;
  }
  assert.ok((await lstat(path.join(local.directory, object.fileName))).isFile());
});

test('local: 真实无写权限返回ACCESS_DENIED，不谎报成功，取消也保留原文件', async (t) => {
  const client = createStorageFileClient(runtime);
  const object = await client.uploadFile({ ...input, fileName: 'protected/keep.png' });
  await assert.rejects(
    client.deleteFile!(object, { signal: AbortSignal.abort(new Error('private reason')) }),
    reason('ABORTED'),
  );
  if (process.getuid?.() === 0) {
    t.skip('root 能绕过普通目录写权限；其余真实目录用例仍运行');
    return;
  }
  const parent = path.join(local.directory, 'protected');
  await chmod(parent, 0o555);
  try {
    await assert.rejects(client.deleteFile!(object), reason('ACCESS_DENIED'));
  } finally {
    await chmod(parent, 0o755);
  }
  assert.deepEqual(await readFile(path.join(parent, 'keep.png')), input.content);
});

test('S3: 使用现成DeleteObjectCommand固定配置bucket，404幂等但NoSuchBucket不伪造成功', async (t) => {
  Object.assign(projectConfig.storage, {
    driver: 's3',
    publicUrl: 'https://cdn.example.test/owned/',
  });
  t.after(() => Object.assign(projectConfig.storage, local));
  const object: StorageFileObject = {
    provider: 's3',
    fileName: 'nested/object.bin',
    url: projectConfig.storage.publicUrl + 'nested/object.bin',
    sha256: 'a'.repeat(64),
    size: 20,
    mimeType: 'application/octet-stream',
  };
  let next: unknown;
  let calls = 0;
  t.mock.method(
    S3Client.prototype,
    'send',
    async (command: unknown, options: { abortSignal: AbortSignal }) => {
      calls++;
      assert.ok(command instanceof DeleteObjectCommand);
      assert.deepEqual(command.input, { Bucket: 'owned-bucket', Key: 'nested/object.bin' });
      assert.ok(options.abortSignal instanceof AbortSignal);
      if (next) {
        const error = next;
        next = undefined;
        throw error;
      }
      return { $metadata: { httpStatusCode: 204 } };
    },
  );
  const client = createStorageFileClient(runtime);
  await client.deleteFile!(object);
  next = { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } };
  await client.deleteFile!(object);
  next = { name: 'NoSuchBucket', $metadata: { httpStatusCode: 404 } };
  await assert.rejects(client.deleteFile!(object), reason('INVALID_CONFIG'));
  next = { $metadata: { httpStatusCode: 403 }, message: 'private provider detail' };
  await assert.rejects(client.deleteFile!(object), (error: unknown) => {
    assert.ok(reason('ACCESS_DENIED')(error));
    assert.ok(!JSON.stringify(error).includes('private provider detail'));
    return true;
  });
  const before = calls;
  for (const invalid of [
    { ...object, bucket: 'someone-elses-bucket' },
    { ...object, url: 'https://cdn.example.test/other/nested/object.bin' },
    { ...object, fileName: '../other/object.bin' },
    { ...object, provider: 'local' },
  ])
    await assert.rejects(client.deleteFile!(invalid), reason('INVALID_INPUT'));
  assert.equal(calls, before);
});

test('S3: 失败响应和传输取消保持真实错误分类', async (t) => {
  Object.assign(projectConfig.storage, {
    driver: 's3',
    publicUrl: 'https://cdn.example.test/owned/',
  });
  t.after(() => Object.assign(projectConfig.storage, local));
  const object: StorageFileObject = {
    provider: 's3',
    fileName: 'object.bin',
    url: projectConfig.storage.publicUrl + 'object.bin',
    sha256: 'a'.repeat(64),
    size: 20,
    mimeType: 'application/octet-stream',
  };
  t.mock.method(S3Client.prototype, 'send', async () => ({ $metadata: { httpStatusCode: 500 } }));
  const client = createStorageFileClient(runtime);
  await assert.rejects(client.deleteFile!(object), reason('UNAVAILABLE'));
  t.mock.restoreAll();
  const controller = new AbortController();
  t.mock.method(
    S3Client.prototype,
    'send',
    async (_command: unknown, options: { abortSignal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        options.abortSignal.addEventListener(
          'abort',
          () => reject(new DOMException('', 'AbortError')),
          { once: true },
        );
      }),
  );
  const pending = client.deleteFile!(object, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, reason('ABORTED'));
});

test('包装: 只清理已知WebP映射，原图及派生部分失败后可以重试', async (t) => {
  if (process.getuid?.() === 0) {
    t.skip('需要普通用户验证真实目录删除拒绝');
    return;
  }
  const raw = createStorageFileClient(runtime);
  const source = await raw.uploadFile({ ...input, fileName: 'wrapper/source.png' });
  const derivative = await raw.uploadFile({
    ...input,
    fileName: 'wrapper-locked/mapped.webp',
    contentType: 'image/webp',
  });
  const unrelated = await raw.uploadFile({
    ...input,
    fileName: 'wrapper/source.png_.webp',
    contentType: 'image/webp',
  });
  const wrapped = withImageVariantDeletion(raw, () => ({
    enqueue() {
      assert.fail('删除不应补生成');
    },
    async existing(sources) {
      assert.deepEqual(sources, [{ url: source.url, sha256: source.sha256 }]);
      return [derivative];
    },
  }));
  const protectedDirectory = path.dirname(path.join(local.directory, derivative.fileName));
  await chmod(protectedDirectory, 0o555);
  try {
    await assert.rejects(wrapped.deleteFile!(source), reason('ACCESS_DENIED'));
  } finally {
    await chmod(protectedDirectory, 0o755);
  }
  await assert.rejects(lstat(path.join(local.directory, source.fileName)), { code: 'ENOENT' });
  assert.ok((await lstat(path.join(local.directory, derivative.fileName))).isFile());
  await wrapped.deleteFile!(source);
  await wrapped.deleteFile!(source);
  await assert.rejects(lstat(path.join(local.directory, derivative.fileName)), { code: 'ENOENT' });
  assert.ok((await lstat(path.join(local.directory, unrelated.fileName))).isFile());
});

test('包装: 无能力mock兼容，无映射不猜名，越provider或越公开前缀不删除目标', async () => {
  const raw = createStorageFileClient(runtime);
  const mock: StorageFileClient = { uploadFile: raw.uploadFile, downloadFile: raw.downloadFile };
  assert.equal(withImageVariantDeletion(mock, () => undefined).deleteFile, undefined);
  const source = await raw.uploadFile({ ...input, fileName: 'bounds/source.png' });
  const keep = await raw.uploadFile({
    ...input,
    fileName: 'bounds/keep.webp',
    contentType: 'image/webp',
  });
  for (const derivative of [
    { ...keep, provider: 's3' as const },
    { ...keep, url: 'https://external.invalid/file.webp' },
  ]) {
    const wrapped = withImageVariantDeletion(raw, () => ({
      enqueue() {},
      async existing() {
        return [derivative];
      },
    }));
    await assert.rejects(wrapped.deleteFile!(source), reason('INVALID_INPUT'));
    assert.ok((await lstat(path.join(local.directory, keep.fileName))).isFile());
  }
  const wrapped = withImageVariantDeletion(raw, () => ({
    enqueue() {},
    async existing() {
      return [null];
    },
  }));
  await wrapped.deleteFile!(source);
  assert.ok((await lstat(path.join(local.directory, keep.fileName))).isFile());
});
