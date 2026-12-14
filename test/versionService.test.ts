import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { unzipSync } from 'fflate';
import {
  StorageError,
  type StorageFileClient,
  type StorageFileObject,
} from '../src/hooks/tools/storage';
import { ownedSession, SessionError } from '../src/functions/d2c/session/access';
import { createVersionService } from '../src/functions/d2c/version/service';
import { messageFixture } from './helpers/messages';

const userId = 'employee-a';
const secret = 'private signed storage diagnostic';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=',
  'base64',
);

/** Hash exact UTF-8 or binary bytes as stored by the real services. */
function hash(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Synchronize concurrent requests without wall-clock sleeps. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Keep real uploaded bytes, with controllable transport failures and integrity corruption. */
function fakeStorage() {
  const objects = new Map<string, Buffer>();
  const uploads: Array<{ fileName: string; content: Buffer; contentType: string }> = [];
  const downloads: string[] = [];
  const faults = {
    upload: false,
    corruptReceipt: false,
    corruptDownload: '',
    downloads: new Map<string, Error>(),
  };
  const gate = { entered: () => {}, wait: undefined as Promise<void> | undefined };
  const client: StorageFileClient = {
    async uploadFile(input) {
      uploads.push({ ...input, content: Buffer.from(input.content) });
      gate.entered();
      await gate.wait;
      if (faults.upload) throw new Error(secret);
      objects.set(input.fileName, Buffer.from(input.content));
      return {
        provider: 'local',
        fileName: input.fileName,
        url: `https://storage.invalid/${input.fileName}`,
        mimeType: input.contentType,
        size: input.content.length,
        sha256: faults.corruptReceipt ? '0'.repeat(64) : hash(input.content),
      };
    },
    async downloadFile(value) {
      const locator = value as StorageFileObject;
      downloads.push(locator.fileName);
      const fault = faults.downloads.get(locator.fileName);
      if (fault) throw fault;
      const body = objects.get(locator.fileName);
      if (!body) throw new Error(secret);
      const copy = Buffer.from(body);
      if (faults.corruptDownload === locator.fileName) copy[copy.length - 1] ^= 1;
      return copy;
    },
  };
  return { client, objects, uploads, downloads, faults, gate };
}

/** Reuse the real session fixture; seed independent current files and stored binary objects. */
async function fixture() {
  const f = await messageFixture();
  const storage = fakeStorage();
  const session = f.tables.D2cSession.find((row) => row.sessionId === f.id)!;
  session.fileRevision = 7;
  session.validationState = { status: 'passed', fileRevision: 7 };
  /** Insert current file metadata without coupling it to frozen version rows. */
  function addFile(path: string, content: string | Buffer, kind = 'source') {
    const bytes = Buffer.from(content);
    const fileName = `object-${f.tables.D2cFile.length}`;
    if (kind === 'asset' || kind === 'attachment') storage.objects.set(fileName, bytes);
    const row = {
      fileId: `file-${f.tables.D2cFile.length}`,
      sessionId: f.id,
      path,
      pathHash: hash(path),
      kind,
      content: kind === 'asset' || kind === 'attachment' ? null : bytes.toString(),
      objectLocator: kind === 'asset' || kind === 'attachment' ? { fileName } : null,
      mimeType: kind === 'asset' ? 'image/png' : null,
      size: bytes.length,
      sha256: hash(bytes),
      revision: 1,
    };
    f.tables.D2cFile.push(row);
    return row;
  }
  const source = addFile('页面/index.tsx', 'export const 标题 = "冻结页面";');
  const image = addFile('页面/image.png', png, 'asset');
  const attachment = addFile('资料.bin', Buffer.from([0, 255, 128, 42]), 'attachment');
  addFile('.d2c-cache/private.json', secret, 'internal');
  addFile('SKILL.md', secret, 'internal');
  const service = createVersionService(f.mysql, {
    readLimits: () => f.runtime.d2c.limits,
    binary: () => storage.client,
  });
  const input = { clientRequestId: 'version-request-a', name: '页面版本', baseFileRevision: 7 };
  return { ...f, storage, session, source, image, attachment, addFile, service, input };
}

/** Check stable public codes and ensure private transport diagnostics never escape. */
function errorCode(reason: string, statusCode: number) {
  return (error: unknown) => {
    assert.ok(error instanceof SessionError);
    assert.equal(error.reason, reason);
    assert.equal(error.statusCode, statusCode);
    assert.equal(error.message.includes(secret), false);
    return true;
  };
}

test('save freezes source, real PNG, attachment and private config; later current edits cannot alter ZIP', async () => {
  const f = await fixture();
  const ready = await f.service.save(userId, f.id, f.input);
  assert.equal(ready.status, 'ready');
  assert.equal(ready.target, 'h5');
  assert.equal(ready.sourceFileRevision, 7);
  assert.equal(f.storage.uploads[0].contentType, 'application/zip');
  assert.equal(f.tables.D2cVersionFile.length, 3);
  const frozenConfig = JSON.stringify(f.tables.D2cVersion[0].configSnapshot);
  const frozenValidation = structuredClone(f.tables.D2cVersion[0].validationSummary);
  f.source.content = 'current session changed';
  f.image.objectLocator = { fileName: 'new-image-object' };
  f.tables.D2cFile.splice(0);
  f.session.fileRevision = 99;
  f.session.validationState.status = 'failed';
  f.tables.D2cWorkspace[0].configJson.h5.outputDir = 'new-current-output';
  const { content, fileName } = await f.service.archive(userId, f.id, ready.versionId);
  assert.equal(fileName, `pixelprint-${ready.versionId}.zip`);
  assert.deepEqual(content, f.storage.uploads[0].content);
  const restored = unzipSync(content);
  assert.deepEqual(
    Object.keys(restored).sort(),
    ['页面/image.png', '页面/index.tsx', '资料.bin'].sort(),
  );
  assert.equal(
    Buffer.from(restored['页面/index.tsx']).toString(),
    'export const 标题 = "冻结页面";',
  );
  assert.deepEqual(Buffer.from(restored['页面/image.png']), png);
  assert.deepEqual(Buffer.from(restored['资料.bin']), Buffer.from([0, 255, 128, 42]));
  assert.equal(JSON.stringify(f.tables.D2cVersion[0].configSnapshot), frozenConfig);
  assert.deepEqual(f.tables.D2cVersion[0].validationSummary, frozenValidation);
  assert.doesNotMatch(
    JSON.stringify(ready),
    /archiveObject|objectLocator|configSnapshot|manifestHash/,
  );
});

test('concurrent same request returns VERSION_SAVING with one upload, then ready retries stay idempotent', async () => {
  const f = await fixture();
  const entered = deferred();
  const release = deferred();
  f.storage.gate.entered = entered.resolve;
  f.storage.gate.wait = release.promise;
  const saving = f.service.save(userId, f.id, f.input);
  let rejected: unknown;
  try {
    await Promise.race([
      entered.promise,
      saving.then(() => {
        throw new Error('Upload was not held');
      }),
    ]);
    await assert.rejects(f.service.save(userId, f.id, f.input), errorCode('VERSION_SAVING', 409));
    assert.equal(f.storage.uploads.length, 1);
    const listing = await f.service.list(userId, f.id);
    assert.equal(listing.rows[0].status, 'saving');
    assert.doesNotMatch(JSON.stringify(listing), /attemptId|leaseUntil/);
  } catch (error) {
    rejected = error;
  } finally {
    release.resolve();
  }
  const first = await saving;
  if (rejected) throw rejected;
  assert.equal(first.status, 'ready');
  f.tables.D2cSession.find((row) => row.sessionId === f.id)!.fileRevision = 8;
  f.tables.D2cFile.find((row) => row.fileId === f.source.fileId)!.content = 'new live source';
  const repeated = await f.service.save(userId, f.id, { ...f.input, name: ' 页面版本 ' });
  assert.deepEqual(repeated, first);
  assert.equal(f.tables.D2cVersion.length, 1);
  assert.equal(f.tables.D2cVersionFile.length, 3);
  assert.equal(f.storage.uploads.length, 1);
  const listed = await f.service.list(userId, f.id, 1, 1);
  assert.equal(listed.total, 1);
  assert.deepEqual(listed.rows, [first]);
  assert.deepEqual((await f.service.list(userId, f.id, 2, 1)).rows, []);
  await assert.rejects(f.service.list(userId, f.id, 0), errorCode('INVALID_PAGE', 422));
});

test('failed upload and expired saving retry retain the original snapshot despite current edits', async () => {
  const f = await fixture();
  f.storage.faults.upload = true;
  await assert.rejects(
    f.service.save(userId, f.id, f.input),
    errorCode('VERSION_SAVE_FAILED', 503),
  );
  const failed = f.tables.D2cVersion[0];
  const frozen = structuredClone(f.tables.D2cVersionFile);
  const config = structuredClone(failed.configSnapshot);
  assert.equal(failed.status, 'failed');
  assert.equal((await f.service.list(userId, f.id)).rows[0].status, 'failed');
  await assert.rejects(
    f.service.archive(userId, f.id, failed.versionId),
    errorCode('VERSION_NOT_READY', 409),
  );
  f.source.content = 'new current session text';
  f.image.objectLocator = { fileName: 'missing-new-image' };
  f.session.fileRevision = 8;
  f.session.validationState = { status: 'stale' };
  f.tables.D2cWorkspace[0].configRevision = 2;
  f.storage.faults.upload = false;
  failed.status = 'saving';
  failed.error = { attemptId: 'crashed-attempt', leaseUntil: Date.now() - 1 };
  const ready = await f.service.save(userId, f.id, f.input);
  assert.equal(ready.versionId, failed.versionId);
  assert.equal(ready.sourceFileRevision, 7);
  assert.equal(ready.status, 'ready');
  assert.equal(f.tables.D2cVersion.length, 1);
  assert.deepEqual(f.tables.D2cVersionFile, frozen);
  const savedConfig = structuredClone(f.tables.D2cVersion[0].configSnapshot);
  const owned = savedConfig.retention.ownedObjects;
  delete savedConfig.retention.ownedObjects;
  // 重试只能追加对象回执；冻结输入和生命周期均保持原值。
  assert.deepEqual(savedConfig, config);
  assert.deepEqual(owned, [f.tables.D2cVersion[0].archiveObject]);
  assert.deepEqual(f.storage.uploads[0].content, f.storage.uploads[1].content);
  const restored = unzipSync((await f.service.archive(userId, f.id, ready.versionId)).content);
  assert.deepEqual(Buffer.from(restored['页面/image.png']), png);
  assert.equal(
    Buffer.from(restored['页面/index.tsx']).toString(),
    frozen.find((row) => row.kind === 'source')!.content,
  );
});

test('outsiders cannot save, list or download; version IDs cannot cross sessions', async () => {
  const f = await fixture();
  const ready = await f.service.save(userId, f.id, f.input);
  const uploads = f.storage.uploads.length;
  const downloads = f.storage.downloads.length;
  await assert.rejects(
    f.service.save('employee-b', f.id, f.input),
    errorCode('WORKSPACE_NOT_FOUND', 404),
  );
  await assert.rejects(f.service.list('employee-b', f.id), errorCode('WORKSPACE_NOT_FOUND', 404));
  await assert.rejects(
    f.service.archive('employee-b', f.id, ready.versionId),
    errorCode('WORKSPACE_NOT_FOUND', 404),
  );
  const other = await f.sessions.create(userId, 'workspace-a', {
    name: '另一个会话',
    target: 'h5',
  });
  await assert.rejects(
    f.service.archive(userId, other.sessionId!, ready.versionId),
    errorCode('VERSION_NOT_FOUND', 404),
  );
  assert.equal(f.storage.uploads.length, uploads);
  assert.equal(f.storage.downloads.length, downloads);
});

test('request reuse conflicts and stale revisions fail without creating additional snapshots', async () => {
  const f = await fixture();
  await f.service.save(userId, f.id, f.input);
  for (const patch of [{ name: 'different' }, { baseFileRevision: 6 }]) {
    await assert.rejects(
      f.service.save(userId, f.id, { ...f.input, ...patch }),
      errorCode('REQUEST_CONFLICT', 409),
    );
  }
  await assert.rejects(
    f.service.save(userId, f.id, {
      ...f.input,
      clientRequestId: 'new-request',
      baseFileRevision: 6,
    }),
    errorCode('FILE_REVISION_CONFLICT', 409),
  );
  assert.equal(f.tables.D2cVersion.length, 1);
  assert.equal(f.storage.uploads.length, 1);
});

test('任何执行状态均可暂存已保存文件，快照不修改活动轮次或租约', async () => {
  for (const status of ['queued', 'running', 'stopping', 'waiting_input', 'interrupted']) {
    const f = await fixture();
    const run = {
      runId: 'run-a',
      sessionId: f.id,
      status,
      leaseOwner: status === 'running' ? 'worker' : null,
      leaseExpiresAt: status === 'running' ? new Date(Date.now() + 60000) : null,
    };
    f.tables.D2cRun.push(run);
    f.session.activeRunId = run.runId;
    const original = structuredClone(run);
    const ready = await f.service.save(userId, f.id, {
      clientRequestId: 'latest-snapshot',
    });
    assert.equal(ready.status, 'ready');
    assert.equal(ready.sourceFileRevision, 7);
    assert.deepEqual(f.tables.D2cRun[0], original);
    assert.equal(f.session.activeRunId, run.runId);
    assert.equal(
      f.tables.D2cVersionFile.find((file) => file.kind === 'source')!.content,
      f.source.content,
    );
  }
});

test('failed code validation is preserved as evidence and does not block saving real source', async () => {
  const f = await fixture();
  f.session.validationState = { status: 'failed', fileRevision: 7, code: 'RULE_SCAN_FAILED' };
  const originalSource = structuredClone(f.source);
  const ready = await f.service.save(userId, f.id, f.input);
  assert.equal(ready.status, 'ready');
  assert.deepEqual(ready.validationSummary, f.session.validationState);
  assert.deepEqual(
    f.tables.D2cFile.find((row) => row.fileId === f.source.fileId),
    originalSource,
  );
  assert.ok(
    unzipSync((await f.service.archive(userId, f.id, ready.versionId)).content)['页面/index.tsx'],
  );
});

test('internal-only or image-only sessions cannot produce empty or configuration-only versions', async () => {
  for (const internalOnly of [true, false]) {
    const f = await fixture();
    f.tables.D2cFile = f.tables.D2cFile.filter((row) =>
      internalOnly ? row.kind === 'internal' : row.kind !== 'source',
    );
    await assert.rejects(f.service.save(userId, f.id, f.input), errorCode('NO_SOURCE_FILES', 422));
    assert.equal(f.tables.D2cVersion.length, 0);
    assert.equal(f.tables.D2cVersionFile.length, 0);
    assert.equal(f.storage.uploads.length, 0);
  }
});

test('freeze rollback and ready-write failure preserve retryability; renewal cannot consume the injected failure', async () => {
  const f = await fixture();
  const model = f.mysql.models.D2cVersionFile;
  const originalCreate = model.create;
  const create = originalCreate.bind(model);
  let inserted = 0;
  model.create = (async (...args: Parameters<typeof model.create>) => {
    if (++inserted === 2) f.failNext('D2cVersionFile');
    return create(...args);
  }) as typeof model.create;
  await assert.rejects(f.service.save(userId, f.id, f.input));
  assert.equal(inserted, 2);
  assert.equal(f.tables.D2cVersion.length, 0);
  assert.equal(f.tables.D2cVersionFile.length, 0);
  assert.equal(f.storage.uploads.length, 0);
  model.create = originalCreate;
  f.failNext('D2cVersion', (values) => values.status === 'ready');
  await assert.rejects(
    f.service.save(userId, f.id, f.input),
    errorCode('VERSION_SAVE_FAILED', 503),
  );
  assert.equal(
    f.storage.uploads.length,
    1,
    'pre-upload renewal must succeed before ready write fails',
  );
  assert.equal(f.tables.D2cVersion[0].status, 'failed');
  assert.equal(f.tables.D2cVersion[0].archiveObject, null);
  assert.equal(f.tables.D2cVersionFile.length, 3);
  const frozen = structuredClone(f.tables.D2cVersionFile);
  assert.equal((await f.service.save(userId, f.id, f.input)).status, 'ready');
  assert.deepEqual(f.tables.D2cVersionFile, frozen);
  assert.deepEqual(f.storage.uploads[0].content, f.storage.uploads[1].content);
});

test('corrupt source object bytes and invalid upload receipts fail safely, retaining retryable snapshots', async () => {
  const f = await fixture();
  f.storage.faults.corruptDownload = f.image.objectLocator!.fileName;
  await assert.rejects(
    f.service.save(userId, f.id, f.input),
    errorCode('VERSION_SAVE_FAILED', 503),
  );
  assert.equal(f.storage.uploads.length, 0);
  assert.equal(f.tables.D2cVersion[0].status, 'failed');
  f.storage.faults.corruptDownload = '';
  f.storage.faults.corruptReceipt = true;
  await assert.rejects(
    f.service.save(userId, f.id, f.input),
    errorCode('VERSION_SAVE_FAILED', 503),
  );
  assert.equal(f.tables.D2cVersion[0].archiveObject, null);
  f.storage.faults.corruptReceipt = false;
  assert.equal((await f.service.save(userId, f.id, f.input)).status, 'ready');
  assert.equal(f.tables.D2cVersion.length, 1);
});

test('重试原暂存版本时跳过存储确认缺失的产物图片并保留冻结快照', async () => {
  const f = await fixture();
  f.storage.faults.upload = true;
  await assert.rejects(
    f.service.save(userId, f.id, f.input),
    errorCode('VERSION_SAVE_FAILED', 503),
  );
  const failed = (await f.service.list(userId, f.id)).rows[0];
  assert.equal(failed.error?.reason, 'VERSION_ARCHIVE_UPLOAD_FAILED');
  assert.ok(failed.error && 'errorId' in failed.error);
  assert.match(failed.error.errorId ?? '', /^[a-f0-9-]{36}$/);
  assert.equal(failed.captureStatus, undefined);
  assert.doesNotMatch(JSON.stringify(failed), /private signed/);
  const snapshot = structuredClone(f.tables.D2cVersionFile);

  f.storage.faults.upload = false;
  f.storage.faults.downloads.set(
    f.image.objectLocator!.fileName,
    new StorageError('download', 'NOT_FOUND', 404),
  );
  const saved = await f.service.save(userId, f.id, f.input);
  assert.equal(saved.versionId, failed.versionId);
  assert.equal(saved.status, 'ready');
  assert.equal(saved.archiveMissingImages, 1);
  assert.equal((await f.service.list(userId, f.id)).rows[0].archiveMissingImages, 1);
  assert.deepEqual(f.tables.D2cVersionFile, snapshot);
  const download = await f.service.archive(userId, f.id, saved.versionId);
  assert.match(download.fileName, /-missing-images\.zip$/);
  const content = unzipSync(download.content);
  assert.equal(content[f.image.path], undefined);
  assert.equal(Buffer.from(content[f.source.path]).toString(), f.source.content);
  assert.ok(content[f.attachment.path]);
});

test('附件的存储404保留可重试的失败版本，ZIP不忽略附件', async () => {
  const f = await fixture();
  f.storage.faults.downloads.set(
    f.attachment.objectLocator!.fileName,
    new StorageError('download', 'NOT_FOUND', 404),
  );
  await assert.rejects(
    f.service.save(userId, f.id, f.input),
    errorCode('VERSION_SAVE_FAILED', 503),
  );
  const failed = (await f.service.list(userId, f.id)).rows[0];
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error?.reason, 'VERSION_ARCHIVE_READ_FAILED');
  assert.equal(failed.archiveMissingImages, undefined);
  assert.equal(f.storage.uploads.length, 0);
});

test('archive validates stored ZIP hash and size and hides missing-object diagnostics', async () => {
  const f = await fixture();
  const ready = await f.service.save(userId, f.id, f.input);
  const locator = f.tables.D2cVersion[0].archiveObject;
  const bytes = f.storage.objects.get(locator.fileName)!;
  f.storage.faults.corruptDownload = locator.fileName;
  await assert.rejects(
    f.service.archive(userId, f.id, ready.versionId),
    errorCode('VERSION_DOWNLOAD_FAILED', 503),
  );
  f.storage.faults.corruptDownload = '';
  f.storage.objects.set(locator.fileName, bytes.subarray(1));
  await assert.rejects(
    f.service.archive(userId, f.id, ready.versionId),
    errorCode('VERSION_DOWNLOAD_FAILED', 503),
  );
  f.storage.objects.delete(locator.fileName);
  await assert.rejects(
    f.service.archive(userId, f.id, ready.versionId),
    errorCode('VERSION_DOWNLOAD_FAILED', 503),
  );
  assert.equal(f.tables.D2cVersion[0].status, 'ready');
});

test('store enforces version/request and version/path uniqueness plus workspace-session-version lock ordering', async () => {
  const f = await fixture();
  const ready = await f.service.save(userId, f.id, f.input);
  const model = f.mysql.models.D2cVersion;
  const files = f.mysql.models.D2cVersionFile;
  const version = f.tables.D2cVersion[0];
  const frozen = f.tables.D2cVersionFile[0];
  await assert.rejects(
    f.mysql.transaction(async (transaction) => {
      await model.findOne({
        where: { versionId: ready.versionId },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
    }),
  );
  await assert.rejects(
    f.mysql.transaction(async (transaction) => {
      await ownedSession(f.mysql, userId, f.id, transaction);
      await model.findOne({ where: { versionId: ready.versionId }, transaction });
    }),
  );
  const unlocked = await model.findOne({ where: { versionId: ready.versionId } });
  await assert.rejects(
    f.mysql.transaction(async (transaction) => {
      await ownedSession(f.mysql, userId, f.id, transaction);
      await unlocked!.update({ status: 'failed' }, { transaction });
    }),
  );
  for (const values of [
    { ...version, clientRequestId: 'other-request' },
    { ...version, versionId: 'other-version' },
  ]) {
    await assert.rejects(
      f.mysql.transaction(async (transaction) => {
        await ownedSession(f.mysql, userId, f.id, transaction);
        await model.create(values, { transaction });
      }),
    );
  }
  await assert.rejects(
    f.mysql.transaction(async (transaction) => {
      await ownedSession(f.mysql, userId, f.id, transaction);
      await files.create(frozen, { transaction });
    }),
  );
  await assert.rejects(
    f.mysql.transaction(async (transaction) => {
      await ownedSession(f.mysql, userId, f.id, transaction);
      await model.findOne({
        where: { versionId: ready.versionId },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      await files.create(frozen, { transaction });
    }),
  );
  assert.equal(f.tables.D2cVersion.length, 1);
  assert.equal(f.tables.D2cVersionFile.length, 3);
  assert.equal(f.tables.D2cVersion[0].status, 'ready');
});

test('后台暂存先返回冻结快照，上传未结束时仍可读取或重发同一请求，完成后发布状态事件', async () => {
  const f = await fixture();
  f.session.activeRunId = 'running-snapshot';
  f.tables.D2cRun.push({
    runId: 'running-snapshot',
    sessionId: f.id,
    status: 'running',
    leaseOwner: 'worker',
    leaseExpiresAt: new Date(Date.now() + 60000),
  });
  const input = { clientRequestId: 'snapshot-during-run' };
  const entered = deferred();
  const release = deferred();
  f.storage.gate.entered = entered.resolve;
  f.storage.gate.wait = release.promise;
  try {
    const accepted = await f.service.enqueue(userId, f.id, input);
    assert.equal(accepted.status, 'saving');
    assert.equal(f.tables.D2cVersionFile.length, 3);
    await entered.promise;
    const repeated = await f.service.enqueue(userId, f.id, input);
    assert.equal(repeated.versionId, accepted.versionId);
    assert.equal(repeated.status, 'saving');
    assert.equal(f.storage.uploads.length, 1);
    assert.equal((await f.service.list(userId, f.id)).rows[0].status, 'saving');
    f.source.content = '后台打包期间修改当前源码';
    f.session.fileRevision = 8;
    const retriedAfterWrite = await f.service.enqueue(userId, f.id, input);
    assert.equal(retriedAfterWrite.versionId, accepted.versionId);
    assert.equal(retriedAfterWrite.sourceFileRevision, accepted.sourceFileRevision);
    assert.equal(f.session.activeRunId, 'running-snapshot');
    release.resolve();
    await f.service.drain();
    const listed = (await f.service.list(userId, f.id)).rows[0];
    assert.equal(listed.status, 'ready');
    const content = unzipSync((await f.service.archive(userId, f.id, listed.versionId)).content);
    assert.equal(
      Buffer.from(content['页面/index.tsx']).toString(),
      'export const 标题 = "冻结页面";',
    );
    const event = f.tables.D2cTimeline.find((row) => row.kind === 'version_changed');
    assert.ok(event);
    assert.equal(event.displayPayload.versionId, accepted.versionId);
    assert.equal(event.displayPayload.status, 'ready');
    assert.doesNotMatch(
      JSON.stringify(event.displayPayload),
      /objectLocator|archiveObject|private signed/,
    );
  } finally {
    release.resolve();
    await f.service.close();
  }
});

test('后台上传失败保留冻结版本与失败事件，原请求可重试且不改变快照', async () => {
  const f = await fixture();
  f.storage.faults.upload = true;
  const accepted = await f.service.enqueue(userId, f.id, f.input);
  assert.equal(accepted.status, 'saving');
  await f.service.drain();
  assert.equal((await f.service.list(userId, f.id)).rows[0].status, 'failed');
  assert.ok(
    f.tables.D2cTimeline.some(
      (row) => row.kind === 'version_changed' && row.displayPayload.status === 'failed',
    ),
  );
  const frozen = structuredClone(f.tables.D2cVersionFile);
  f.storage.faults.upload = false;
  f.source.content = '不要进入旧版本';
  const retry = await f.service.enqueue(userId, f.id, f.input);
  assert.equal(retry.versionId, accepted.versionId);
  await f.service.drain();
  assert.equal((await f.service.list(userId, f.id)).rows[0].status, 'ready');
  assert.deepEqual(f.tables.D2cVersionFile, frozen);
  await f.service.close();
});

test('后台恢复扫描接回过期租约，只使用冻结快照；关闭后不再接受暂存', async () => {
  const f = await fixture();
  f.storage.faults.upload = true;
  await f.service.enqueue(userId, f.id, f.input);
  await f.service.drain();
  const row = f.tables.D2cVersion[0];
  row.status = 'saving';
  row.error = { attemptId: 'exited-process', leaseUntil: Date.now() - 1 };
  f.storage.faults.upload = false;
  const restored = createVersionService(f.mysql, {
    readLimits: () => f.runtime.d2c.limits,
    binary: () => f.storage.client,
  });
  await restored.recover();
  await restored.drain();
  assert.equal(f.tables.D2cVersion[0].status, 'ready');
  assert.equal(f.tables.D2cVersion.length, 1);
  await restored.close();
  assert.throws(
    () => restored.enqueue(userId, f.id, { ...f.input, clientRequestId: 'after-close' }),
    errorCode('VERSION_SERVICE_CLOSED', 503),
  );
});

for (const blocker of ['active', 'unavailable']) {
  test(`恢复扫描跨过100条${blocker}记录，后续过期claim仍可继续打包`, async () => {
    const f = await fixture();
    f.storage.faults.upload = true;
    await assert.rejects(
      f.service.save(userId, f.id, f.input),
      errorCode('VERSION_SAVE_FAILED', 503),
    );
    const row = f.tables.D2cVersion[0];
    row.versionId = 'recover-target';
    row.status = 'saving';
    row.error = { attemptId: 'exited', leaseUntil: Date.now() - 1 };
    for (const file of f.tables.D2cVersionFile) file.versionId = row.versionId;
    for (let index = 0; index < 100; index++) {
      f.tables.D2cVersion.push({
        ...structuredClone(row),
        versionId: `blocker-${String(index).padStart(3, '0')}`,
        clientRequestId: `blocker-${index}`,
        createdAt: new Date(0),
        createdUserId: blocker === 'active' ? userId : 'removed-owner',
        error: {
          attemptId: 'other-worker',
          leaseUntil: blocker === 'active' ? Date.now() + 60000 : 0,
        },
      });
    }
    f.storage.faults.upload = false;
    try {
      await f.service.recover();
      await f.service.drain();
      assert.equal(f.tables.D2cVersion[0].status, 'saving');
      await f.service.recover();
      await f.service.drain();
      assert.equal(f.tables.D2cVersion[0].status, 'ready');
      assert.equal(f.tables.D2cVersionFile.length, 3);
      assert.equal(f.storage.uploads.length, 2);
    } finally {
      await f.service.close();
    }
  });
}

test('失败状态事件写入异常时保留原claim可恢复，通知异常不回滚终态', async () => {
  const f = await fixture();
  let notifications = 0;
  const service = createVersionService(f.mysql, {
    readLimits: () => f.runtime.d2c.limits,
    binary: () => f.storage.client,
    notify() {
      notifications++;
      throw new Error(secret);
    },
  });
  f.storage.faults.upload = true;
  f.failNext('D2cTimeline');
  const accepted = await service.enqueue(userId, f.id, f.input);
  await service.drain();
  const row = f.tables.D2cVersion[0];
  assert.equal(row.status, 'saving');
  assert.ok(row.error.attemptId);
  assert.equal(notifications, 0);
  row.error.leaseUntil = Date.now() - 1;
  await service.recover();
  await service.drain();
  assert.equal(f.tables.D2cVersion[0].status, 'failed');
  assert.equal(notifications, 1);
  assert.equal((await service.list(userId, f.id)).rows[0].status, 'failed');
  f.storage.faults.upload = false;
  const retried = await service.enqueue(userId, f.id, f.input);
  await service.drain();
  assert.equal(retried.versionId, accepted.versionId);
  assert.equal(f.tables.D2cVersion[0].status, 'ready');
  assert.equal(notifications, 2);
  await service.close();
});

for (const name of [undefined, '', ' \t\n ']) {
  test(`可选名称 ${JSON.stringify(name)} 自动命名；失败及成功重试复用原名称和快照`, async () => {
    const f = await fixture();
    f.session.name = '结算页面';
    const input = { clientRequestId: 'unnamed', baseFileRevision: 7, name };
    f.storage.faults.upload = true;
    await assert.rejects(
      f.service.save(userId, f.id, input),
      errorCode('VERSION_SAVE_FAILED', 503),
    );
    const row = f.tables.D2cVersion[0];
    const frozen = structuredClone(f.tables.D2cVersionFile);
    assert.equal(row.name, '结算页面 · r7 · v1');
    f.session.name = '后来改名';
    f.session.fileRevision = 8;
    f.source.content = '后来修改';
    f.storage.faults.upload = false;
    const ready = await f.service.save(userId, f.id, { ...input, name: '' });
    assert.equal(ready.versionId, row.versionId);
    assert.equal(ready.name, '结算页面 · r7 · v1');
    assert.equal((await f.service.save(userId, f.id, input)).versionId, ready.versionId);
    assert.equal(f.tables.D2cVersion.length, 1);
    assert.equal(f.storage.uploads.length, 2);
    assert.deepEqual(f.tables.D2cVersionFile, frozen);
    await assert.rejects(
      f.service.save(userId, f.id, { ...input, name: '尝试改名' }),
      errorCode('REQUEST_CONFLICT', 409),
    );
    await assert.rejects(
      f.service.save(userId, f.id, { ...input, baseFileRevision: 8 }),
      errorCode('REQUEST_CONFLICT', 409),
    );
    const retry = await f.service.save(userId, f.id, { ...input, name: ready.name });
    assert.equal(retry.versionId, ready.versionId);
  });
}

test('无名称后台请求在打包中重复提交不创建第二个版本或上传', async () => {
  const f = await fixture();
  const entered = deferred();
  const release = deferred();
  f.storage.gate.entered = entered.resolve;
  f.storage.gate.wait = release.promise;
  const input = { clientRequestId: 'unnamed-pending', baseFileRevision: 7 };
  try {
    const first = await f.service.enqueue(userId, f.id, input);
    await entered.promise;
    f.session.name = '改过的会话名';
    const repeated = await f.service.enqueue(userId, f.id, { ...input, name: '   ' });
    assert.equal(repeated.versionId, first.versionId);
    assert.equal(repeated.name, first.name);
    assert.equal(f.tables.D2cVersion.length, 1);
    assert.equal(f.storage.uploads.length, 1);
  } finally {
    release.resolve();
    await f.service.close();
  }
});

test('默认名保留修订后缀且不超长；空会话名有清晰兜底', async () => {
  for (const sessionName of ['页'.repeat(200), '']) {
    const f = await fixture();
    f.session.name = sessionName;
    const ready = await f.service.save(userId, f.id, {
      clientRequestId: 'bounded',
      baseFileRevision: 7,
    });
    assert.ok(ready.name.length <= 200);
    assert.match(ready.name, / · r7 · v1$/);
    if (!sessionName) assert.equal(ready.name, '未命名会话 · r7 · v1');
  }
});

test('相同会话相同修订多次暂存自动分配不同序号，重试不消耗新序号', async () => {
  const f = await fixture();
  f.session.name = '首页';
  const [first, second] = await Promise.all([
    f.service.enqueue(userId, f.id, { clientRequestId: 'first', baseFileRevision: 7 }),
    f.service.enqueue(userId, f.id, { clientRequestId: 'second', baseFileRevision: 7 }),
  ]);
  assert.equal(first.name, '首页 · r7 · v1');
  assert.equal(second.name, '首页 · r7 · v2');
  const retry = await f.service.enqueue(userId, f.id, {
    clientRequestId: 'first',
    baseFileRevision: 7,
  });
  assert.equal(retry.name, first.name);
  assert.equal(retry.versionId, first.versionId);
  assert.equal(f.tables.D2cVersion.length, 2);
  await f.service.close();
});

test('默认名避开手工占用名称，显式同名新请求拒绝而原请求仍幂等', async () => {
  const f = await fixture();
  f.session.name = '首页';
  const named = { clientRequestId: 'named', baseFileRevision: 7, name: '首页 · r7 · v2' };
  const first = await f.service.save(userId, f.id, named);
  const second = await f.service.save(userId, f.id, {
    clientRequestId: 'auto',
    baseFileRevision: 7,
  });
  assert.equal(second.name, '首页 · r7 · v3');
  await assert.rejects(
    f.service.enqueue(userId, f.id, { ...named, clientRequestId: 'duplicate' }),
    errorCode('VERSION_NAME_EXISTS', 409),
  );
  assert.equal((await f.service.save(userId, f.id, named)).versionId, first.versionId);
  assert.equal(f.tables.D2cVersion.length, 2);
});
