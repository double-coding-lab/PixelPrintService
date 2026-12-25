import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { Sequelize } from 'sequelize';
import { createBinaryTextBackend } from '../src/functions/d2c/content/backend';
import { deleteCheckpointObjects } from '../src/functions/d2c/content/checkpointCleanup';
import {
  checkpointPayloadScope,
  installCheckpointContentRuntime,
} from '../src/functions/d2c/content/checkpointRuntime';
import { createCheckpointContentStore } from '../src/functions/d2c/content/checkpointStore';
import type { StorageFileClient } from '../src/hooks/tools/storage';

/** 使用临时配置、临时目录和 S3 命令替身，传输之上的协议、密钥与压缩均走实际实现。 */
const temp = await mkdtemp(path.join(tmpdir(), 'checkpoint-delete-'));
const configPath = path.join(temp, 'project.config.json');
const sample = JSON.parse(await readFile('project.config.example.json', 'utf8'));
sample.auth = {
  sessionSecret: 'offline-storage-'.repeat(4),
  sessionTtlSeconds: 3600,
  users: [{ id: 'offline', name: 'Offline', passwordHash: 'scrypt$offline' }],
};
sample.storage = {
  ...sample.storage,
  driver: 'local',
  directory: path.join(temp, 'objects'),
  publicUrl: 'https://files.example.test/objects/',
  bucket: 'test-bucket',
  region: 'us-east-1',
};
await writeFile(configPath, JSON.stringify(sample));
const previous = process.env.PIXELPRINT_CONFIG;
process.env.PIXELPRINT_CONFIG = configPath;
const { projectConfig } = await import('../src/config/project');
const { createStorageFileClient } = await import('../src/hooks/tools/storage');
after(async () => {
  if (previous === undefined) delete process.env.PIXELPRINT_CONFIG;
  else process.env.PIXELPRINT_CONFIG = previous;
  await rm(temp, { recursive: true, force: true });
});
const identity = {
  sessionId: '12345678-1234-1234-1234-123456789abc',
  namespaceHash: 'a'.repeat(64),
  checkpointId: 'test-checkpoint',
  kind: 'checkpoint' as const,
  type: 'json',
};
const scope = checkpointPayloadScope(identity);
const foreign = checkpointPayloadScope({ ...identity, kind: 'metadata' });

/** mysql 只作为已装配存储的键，测试不建立数据库连接。 */
function fixture(client: StorageFileClient) {
  const mysql = {} as Sequelize;
  const encryption = {
    activeKeyId: 'current',
    keys: { current: randomBytes(32).toString('base64') },
  };
  const backend = createBinaryTextBackend(client, 65536);
  const store = createCheckpointContentStore(backend, {
    maxBytes: 65536,
    maxObjectBytes: () => 12000,
    readKeys: () => encryption,
  });
  installCheckpointContentRuntime(mysql, {
    store,
    readSettings: () => ({
      schemaReady: true,
      encryption,
      mode: 'external',
      thresholdBytes: 1,
      concurrency: 2,
    }),
    maxBytes: 65536,
  });
  return {
    store,
    remove: (reference: unknown, expected = scope, guard?: () => Promise<void>) =>
      deleteCheckpointObjects(mysql, reference, expected, guard),
  };
}
const runtime = () => ({ d2c: { storage: { enabled: true }, limits: { uploadBytes: 65536 } } });

test('本地 v1 认证范围、字节和精确键；图片、版本归档和其他 scope 均保留', async () => {
  const raw = createStorageFileClient(runtime);
  const f = fixture(raw);
  const ref = await f.store.put(scope, randomBytes(128));
  const other = await f.store.put(foreign, randomBytes(128));
  assert.ok(ref.format === 'pixelprint.blob.v1' && other.format === 'pixelprint.blob.v1');
  const archive = await raw.uploadFile({
    fileName: 'version.zip',
    content: randomBytes(128),
    contentType: 'application/zip',
  });
  const image = await raw.uploadFile({
    fileName: 'image.webp',
    content: randomBytes(128),
    contentType: 'image/webp',
  });
  for (const locator of [archive, image, other.locator, { ...ref.locator, bucket: 'elsewhere' }])
    await assert.rejects(f.remove({ ...ref, locator }), { code: 'INVALID_REFERENCE' });
  await assert.rejects(f.remove(ref, foreign), { code: 'INVALID_REFERENCE' });
  await assert.rejects(f.remove({ ...ref, scope: foreign }, foreign), { code: 'INTEGRITY_FAILED' });
  const packet = await raw.downloadFile(ref.locator);
  const fake = Buffer.from(packet);
  fake[fake.length - 1] ^= 1;
  const filename = path.join(sample.storage.directory, String(ref.locator.fileName));
  await writeFile(filename, fake);
  const { createHash } = await import('node:crypto');
  await assert.rejects(
    f.remove({
      ...ref,
      locator: { ...ref.locator, sha256: createHash('sha256').update(fake).digest('hex') },
    }),
    { code: 'INTEGRITY_FAILED' },
  );
  assert.deepEqual(await readFile(filename), fake);
  await writeFile(filename, packet);
  assert.equal(await f.remove(ref), 'deleted');
  assert.equal(await f.remove(ref), 'already-absent');
  for (const locator of [other.locator, archive, image]) await raw.downloadFile(locator);
});

test('S3 v2 中断续删、回执失败保留清单、缺失清单不猜键；桶和权限错误传播', async (t) => {
  const original = projectConfig.storage.driver;
  projectConfig.storage.driver = 's3';
  t.after(() => {
    projectConfig.storage.driver = original;
  });
  const objects = new Map<string, Buffer>();
  const deleted: string[] = [];
  let stopAt = 2;
  let readError: string | undefined;
  t.mock.method(
    S3Client.prototype,
    'send',
    async (command: GetObjectCommand | PutObjectCommand | DeleteObjectCommand) => {
      const key = command.input.Key!;
      assert.equal(command.input.Bucket, sample.storage.bucket);
      if (command instanceof GetObjectCommand) {
        if (readError === 'NoSuchBucket')
          throw { name: readError, $metadata: { httpStatusCode: 404 } };
        if (readError) throw { name: readError, $metadata: { httpStatusCode: 403 } };
        const bytes = objects.get(key);
        if (!bytes) throw { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } };
        return { ContentLength: bytes.length, Body: Readable.from([bytes]) };
      }
      if (command instanceof PutObjectCommand) {
        assert.ok(!objects.has(key));
        objects.set(key, Buffer.from(command.input.Body as Uint8Array));
        return { $metadata: { httpStatusCode: 200 } };
      }
      assert.ok(command instanceof DeleteObjectCommand);
      if (deleted.length + 1 === stopAt) throw { $metadata: { httpStatusCode: 503 } };
      objects.delete(key);
      deleted.push(key);
      return { $metadata: { httpStatusCode: 204 } };
    },
  );
  const f = fixture(createStorageFileClient(runtime));
  const ref = await f.store.put(scope, randomBytes(30000));
  assert.ok(ref.format === 'pixelprint.checkpoint.v2');
  const root = String(ref.manifest.locator.fileName);
  for (readError of ['AccessDenied', 'NoSuchBucket'])
    await assert.rejects(f.remove(ref), { code: 'DOWNLOAD_FAILED' });
  readError = undefined;
  const saved = objects.get(root)!;
  objects.delete(root);
  assert.equal(await f.remove(ref, scope, async () => assert.fail()), 'manifest-missing');
  assert.equal(objects.size, 3);
  assert.deepEqual(deleted, []);
  objects.set(root, saved);
  await assert.rejects(
    f.remove(ref, scope, async () => assert.fail()),
    { code: 'DELETE_FAILED' },
  );
  assert.equal(objects.size, 3);
  stopAt = 0;
  await assert.rejects(
    f.remove(ref, scope, async () => {
      throw new Error('receipt unavailable');
    }),
    /receipt unavailable/,
  );
  assert.deepEqual([...objects.keys()], [root]);
  let guarded = 0;
  assert.equal(
    await f.remove(ref, scope, async () => {
      assert.ok(objects.has(root));
      guarded++;
    }),
    'deleted',
  );
  assert.equal(guarded, 1);
  assert.equal(deleted.at(-1), root);
  assert.equal(objects.size, 0);
  assert.equal(await f.remove(ref), 'manifest-missing');
});
