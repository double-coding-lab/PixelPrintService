import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Op, Sequelize, type Transaction } from 'sequelize';
import {
  assertVersionAvailable,
  createVersionRetentionService,
  touchVersion,
  retainSessionArtifacts,
  versionRetention,
  versionAvailableWhere,
  registerVersionObject,
  type VersionRetentionAuditEvent,
} from '../src/functions/d2c/version/retention';
import { FIRST_GENERATION_REQUEST_ID } from '../src/functions/d2c/version/firstGeneration';
import { initD2cVersion, type D2cVersion } from '../src/models/D2cVersion';
import {
  installTextContentRuntime,
  contentStorageSchema,
} from '../src/functions/d2c/content/runtime';
import type { StorageFileObject } from '../src/hooks/tools/storage';
import { sessionStore } from './helpers/sessionStore';

const DAY = 86400000;
type Row = Record<string, any>;
const clone = <T>(value: T): T => structuredClone(value);

/** 事务替身只模拟领取串行和存储；额外核验生产生成的 SQL，不冒充 MySQL 集成。 */
function fixture() {
  let time = Date.now(),
    running = Promise.resolve();
  const versions: Row[] = [];
  const files: Row[] = [];
  const previews: Row[] = [];
  const timeline: Row[] = [];
  const queries: Row[] = [];
  let writes = 0,
    activeTransactions = 0;
  const adapter = new Sequelize('test', 'test', 'test', { dialect: 'mysql', logging: false });
  const queryModel = initD2cVersion(adapter);
  const sql = adapter.getQueryInterface().queryGenerator as any;
  const live = (row: Row) =>
    !['VERSION_EXPIRED', 'VERSION_DELETED'].includes(row.error?.reason) &&
    (!row.clientRequestId?.startsWith('auto:') ||
      row.clientRequestId === FIRST_GENERATION_REQUEST_ID ||
      row.configSnapshot?.retention?.permanent === true ||
      (row.configSnapshot?.retention?.expiresAt ?? +new Date(row.createdAt) + DAY) > time);
  function instance(row: Row) {
    return Object.assign(clone(row), {
      async update(value: Row, options: Row) {
        assert.ok(options.transaction);
        assert.notEqual(value.configSnapshot, row.configSnapshot);
        Object.assign(row, clone(value), { updatedAt: new Date(time) });
        Object.assign(this, clone(row));
        writes++;
        return this;
      },
    });
  }
  const mysql = {
    models: {
      D2cVersion: {
        async findOne(input: Row) {
          if (input.where[Op.and]) {
            const generated = sql.selectQuery('d2c_version', { ...input }, queryModel);
            assert.match(
              generated,
              /JSON_CONTAINS\(JSON_EXTRACT\([^,]+, '\$\.fileReferences\.\*'\), JSON_QUOTE\(/,
            );
            const versionId = input.where[Op.and][0].attribute.args[1].args[0];
            return (
              versions.find(
                (row) =>
                  row.sessionId === input.where.sessionId &&
                  row.target === input.where.target &&
                  Object.values(row.configSnapshot?.fileReferences ?? {}).includes(versionId),
              ) ?? null
            );
          }
          if (input.transaction) assert.equal(input.lock, 'UPDATE');
          const row = versions.find(
            (row) =>
              row.versionId === input.where.versionId &&
              (!input.where.sessionId || row.sessionId === input.where.sessionId),
          );
          return row ? instance(row) : null;
        },
        async findAll(input: Row) {
          if (input.where.sessionId?.[Op.in]) {
            assert.equal(input.lock, 'UPDATE');
            assert.ok(input.transaction);
            const generated = sql.selectQuery('d2c_version', { ...input }, queryModel);
            assert.match(generated, /LOCATE\('auto:run:', `clientRequestId`\) = 1/);
            return versions
              .filter(
                (row) =>
                  row.workspaceId === input.where.workspaceId &&
                  input.where.sessionId[Op.in].includes(row.sessionId) &&
                  row.status === input.where.status &&
                  row.clientRequestId?.startsWith('auto:run:'),
              )
              .map(instance);
          }
          const ownerIds = input.where.versionId?.[Op.in];
          if (ownerIds) {
            assert.equal(input.lock, 'UPDATE');
            return versions
              .filter(
                (row) =>
                  ownerIds.includes(row.versionId) &&
                  row.sessionId === input.where.sessionId &&
                  row.target === input.where.target,
              )
              .map(instance);
          }
          queries.push(input);
          const generated = sql.selectQuery('d2c_version', input, queryModel);
          assert.match(generated, /versionId/);
          let list = versions.filter((row) =>
            row.status === 'failed' &&
            ['VERSION_EXPIRED', 'VERSION_DELETED'].includes(row.error?.reason)
              ? row.configSnapshot?.retention?.cleanupPending === true
              : !live(row),
          );
          if (input.order) list = list.slice(0, input.limit);
          return list.map((row) => (input.raw ? { versionId: row.versionId } : instance(row)));
        },
      },
      D2cTimeline: {
        async findOne({ where }: Row) {
          return (
            timeline.find((entry) => {
              if (where.sessionId)
                return (
                  entry.sessionId === where.sessionId &&
                  ['message', 'stage'].includes(entry.kind) &&
                  entry.sdkItem?.branchBaseline?.versionId ===
                    where['sdkItem.branchBaseline.versionId']
                );
              return (
                entry.seq === 1 &&
                entry.kind === 'message' &&
                entry.runId === null &&
                entry.sdkItem?.forkSource?.sessionId === where['sdkItem.forkSource.sessionId'] &&
                entry.sdkItem?.forkSource?.versionId === where['sdkItem.forkSource.versionId']
              );
            }) ?? null
          );
        },
      },
      D2cVersionFile: {
        scope() {
          return this;
        },
        async findAll(input: Row) {
          return files
            .filter((row) => row.versionId === input.where.versionId)
            .map((row) =>
              Object.fromEntries(input.attributes.map((field: string) => [field, row[field]])),
            );
        },
        async destroy(input: Row) {
          const statement = input.where[Op.and][0].val as string;
          assert.match(statement, /dependent.status IN \('ready', 'saving', 'failed'\)/);
          assert.match(statement, /JSON_EXTRACT\(dependent.configSnapshot/);
          assert.match(statement, /VERSION_EXPIRED.*VERSION_DELETED/);
          const id = input.where.versionId;
          let count = 0;
          for (let i = files.length - 1; i >= 0; i--) {
            const file = files[i];
            if (file.versionId !== id) continue;
            const keep = versions.some(
              (row) =>
                live(row) &&
                ['ready', 'saving', 'failed'].includes(row.status) &&
                row.configSnapshot?.fileReferences?.[file.pathHash] === id,
            );
            if (!keep) {
              files.splice(i, 1);
              count++;
            }
          }
          return count;
        },
        async count(input: Row) {
          return files.filter((row) => row.versionId === input.where.versionId).length;
        },
      },
      D2cPreview: {
        async findAll(input: Row) {
          return previews.filter((row) => row.versionId === input.where.versionId);
        },
        async destroy(input: Row) {
          for (let i = previews.length - 1; i >= 0; i--)
            if (previews[i].versionId === input.where.versionId) previews.splice(i, 1);
          return 1;
        },
      },
      D2cSession: {
        async findOne() {
          return { sessionId: 'session', workspaceId: 'workspace' };
        },
      },
      D2cWorkspace: {
        async findOne() {
          return { workspaceId: 'workspace', createdUserId: 'owner' };
        },
      },
    },
    async transaction(callback: (tx: Transaction) => Promise<any>) {
      const previous = running;
      let release!: () => void;
      running = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      activeTransactions++;
      const afterCommit: Array<() => void | Promise<void>> = [];
      let result: any;
      try {
        result = await callback({
          LOCK: { UPDATE: 'UPDATE' },
          afterCommit: (hook: () => void | Promise<void>) => {
            afterCommit.push(hook);
          },
        } as unknown as Transaction);
      } finally {
        activeTransactions--;
        release();
      }
      for (const hook of afterCommit) await hook();
      return result;
    },
  } as unknown as Sequelize;
  installTextContentRuntime(mysql, {
    readSettings: () => contentStorageSchema.parse({ schemaReady: true, mode: 'inline' }),
    store: () => assert.fail('仅审计引用，不读取或删除共享正文'),
    maxBytes: 1024,
  });
  const add = (id: string, request = 'auto:run:' + id, permanent = false) => {
    const row: Row = {
      versionId: id,
      sessionId: 'session',
      workspaceId: 'workspace',
      target: 'h5',
      clientRequestId: request,
      createdUserId: 'owner',
      status: 'ready',
      createdAt: new Date(time),
      updatedAt: new Date(time),
      configSnapshot: {
        retention: { permanent, expiresAt: permanent ? null : time + DAY, lastUsedAt: null },
      },
      archiveObject: { stored: true },
    };
    versions.push(row);
    return row;
  };
  const service = (batchSize = 20) =>
    createVersionRetentionService(mysql, { now: () => time, batchSize });
  return {
    mysql,
    versions,
    files,
    previews,
    timeline,
    queries,
    add,
    service,
    time: () => time,
    advance: (ms: number) => {
      time += ms;
    },
    writes: () => writes,
    inTransaction: () => activeTransactions > 0,
    close: () => adapter.close(),
  };
}

test('手动和首次完成版本恒永久；旧版未标记的自动快照默认创建后24h', () => {
  const at = Date.now();
  for (const request of ['manual', null, FIRST_GENERATION_REQUEST_ID]) {
    const row = {
      status: 'ready',
      clientRequestId: request,
      createdAt: new Date(0),
      configSnapshot: null,
      error: null,
    } as D2cVersion;
    assert.equal(versionRetention(row).permanent, true);
    assert.doesNotThrow(() => assertVersionAvailable(row, at));
  }
  for (const request of ['auto:run:a', 'auto:baseline:a', 'auto:before:a']) {
    const row = {
      status: 'ready',
      clientRequestId: request,
      createdAt: new Date(at),
      configSnapshot: {},
      error: null,
    } as D2cVersion;
    assert.equal(versionRetention(row).expiresAt, at + DAY);
    assert.throws(() => assertVersionAvailable(row, at + DAY), {
      reason: 'VERSION_EXPIRED',
      statusCode: 410,
    });
    row.configSnapshot = { retention: { permanent: true } };
    assert.doesNotThrow(() => assertVersionAvailable(row, at + DAY * 3));
    row.error = { reason: 'VERSION_DELETED' };
    assert.throws(() => assertVersionAvailable(row, at), { reason: 'VERSION_DELETED' });
  }
});

test('删除来源时保留匹配的有效结果；过期扫描保留代码、ZIP和版本预览，继续清理无效结果', async () => {
  const f = fixture();
  try {
    const result = f.add('result');
    const zip = result.archiveObject;
    const frozenFile = { versionId: 'result', pathHash: 'code', content: 'frozen' };
    const preview = { versionId: 'result', previewId: 'final-preview' };
    f.files.push(frozenFile);
    f.previews.push(preview);
    const expired = f.add('expired');
    expired.configSnapshot.retention.expiresAt = f.time() - 1;
    const baseline = f.add('baseline', 'auto:before:msg');
    const otherSession = f.add('other-session');
    otherSession.sessionId = 'other';
    const otherWorkspace = f.add('other-workspace');
    otherWorkspace.workspaceId = 'other';
    const versionCount = f.versions.length;
    const retain = () =>
      f.mysql.transaction((tx) => retainSessionArtifacts(f.mysql, 'workspace', ['session'], tx));
    await retain();
    const writes = f.writes();
    await retain();
    assert.equal(f.writes(), writes);
    assert.equal(f.versions.length, versionCount);
    f.advance(2 * DAY);
    await f.service().cleanup();
    assert.equal(result.configSnapshot.retention.permanent, true);
    assert.equal(result.clientRequestId, 'auto:run:result');
    assert.equal(result.status, 'ready');
    assert.deepEqual(result.archiveObject, zip);
    assert.deepEqual(f.files, [frozenFile]);
    assert.deepEqual(f.previews, [preview]);
    for (const other of [expired, baseline, otherSession, otherWorkspace])
      assert.equal(other.error.reason, 'VERSION_EXPIRED');
  } finally {
    await f.close();
  }
});

test('实际使用在版本锁内续期、JSON独立替换；到期不允许复活', async () => {
  const f = fixture();
  const row = f.add('auto');
  const original = row.configSnapshot;
  f.advance(1000);
  await touchVersion(f.mysql, 'owner', 'auto', { now: f.time() });
  assert.equal(row.configSnapshot.retention.expiresAt, f.time() + DAY);
  assert.equal(original.retention.lastUsedAt, null);
  const old = f.writes();
  f.add('manual', 'manual');
  await touchVersion(f.mysql, 'owner', 'manual', { now: f.time() });
  assert.equal(f.writes(), old);
  f.advance(DAY);
  await assert.rejects(touchVersion(f.mysql, 'owner', 'auto', { now: f.time() }), {
    reason: 'VERSION_EXPIRED',
  });
  await f.close();
});

test('手删允许存在消息引用，逻辑失效且清ZIP/截图/预览；有效canonical依赖保留', async () => {
  const f = fixture();
  const root = f.add('root', 'manual');
  root.configSnapshot.runtimeCapture = { status: 'ready', objectLocator: { private: true } };
  f.files.push(
    { versionId: 'root', pathHash: 'kept', content: 'canonical' },
    { versionId: 'root', pathHash: 'unused', content: 'drop' },
  );
  f.previews.push({ versionId: 'root' });
  const child = f.add('child');
  child.configSnapshot.fileReferences = { kept: 'root' };
  await f.service().remove('owner', 'root');
  assert.equal(root.status, 'failed');
  assert.equal(root.error.reason, 'VERSION_DELETED');
  assert.equal(root.archiveObject, null);
  assert.equal(root.configSnapshot.runtimeCapture, undefined);
  assert.equal(f.previews.length, 0);
  assert.deepEqual(
    f.files.map((row) => row.pathHash),
    ['kept'],
  );
  assert.equal(root.configSnapshot.retention.cleanupPending, true);
  assert.throws(() => assertVersionAvailable(root as D2cVersion, f.time()), {
    reason: 'VERSION_DELETED',
  });
  f.advance(DAY);
  await f.service().cleanup();
  assert.equal(f.files.length, 0);
  assert.equal(root.configSnapshot.retention.cleanupPending, false);
  const writes = f.writes();
  await f.service().cleanup();
  assert.equal(f.writes(), writes);
  await f.close();
});

test('saving和可重试failed快照引用保留canonical，到期后才清理；批次与SQL投影有界', async () => {
  for (const state of ['saving', 'failed']) {
    const f = fixture();
    f.add('root', 'manual');
    f.files.push({ versionId: 'root', pathHash: 'body', content: 'shared' });
    const child = f.add('child');
    child.status = state;
    child.configSnapshot.fileReferences = { body: 'root' };
    await f.service().remove('owner', 'root');
    assert.equal(f.files.length, 1);
    f.advance(DAY + 1);
    await f.service(1).cleanup();
    assert.equal(f.files.length, 0);
    for (const input of f.queries)
      if (input.order) {
        assert.equal(input.limit, 1);
        assert.deepEqual(input.attributes, ['versionId']);
      }
    await f.close();
  }
});

test('过期清理补记旧消息、聊天分支和源码复用引用，引用消失后仍永久保留', async () => {
  const f = fixture();
  const message = f.add('message', 'auto:baseline:message');
  const fork = f.add('fork');
  const owner = f.add('owner');
  const dependent = f.add('dependent');
  const unused = f.add('unused');
  for (const row of [message, fork, owner, dependent, unused]) row.manifestHash = 'recorded';
  dependent.configSnapshot.fileReferences = { shared: owner.versionId };
  f.timeline.push(
    {
      sessionId: 'session',
      kind: 'stage',
      sdkItem: { branchBaseline: { versionId: message.versionId } },
    },
    {
      sessionId: 'copied-session',
      seq: 1,
      runId: null,
      kind: 'message',
      sdkItem: { forkSource: { sessionId: 'session', versionId: fork.versionId } },
    },
  );
  f.advance(DAY + 1);
  await f.service().cleanup();
  assert.equal(dependent.error.reason, 'VERSION_EXPIRED');
  assert.equal(unused.error.reason, 'VERSION_EXPIRED');
  f.timeline.length = 0;
  f.advance(DAY * 4);
  await f.service().cleanup();
  for (const row of [message, fork, owner]) {
    assert.equal(row.configSnapshot.retention.permanent, true);
    assert.equal(row.configSnapshot.retention.expiresAt, null);
    assert.equal(row.status, 'ready');
    assert.deepEqual(row.archiveObject, { stored: true });
  }
  await f.close();
});

test('touch先获得同SQL锁后，清理复查最新期限而非候选读取时的过期判断', async () => {
  const f = fixture();
  const root = f.add('root');
  f.advance(DAY - 1);
  const touch = touchVersion(f.mysql, 'owner', 'root', { now: f.time() });
  await touch;
  f.advance(2);
  // 模拟候选读取较早、到取得根版本锁时已续期；清理必须以锁内新状态为准。
  f.mysql.models.D2cVersion.findAll = (async () => [
    { versionId: 'root' },
  ]) as typeof f.mysql.models.D2cVersion.findAll;
  await f.service().cleanup();
  assert.equal(root.status, 'ready');
  assert.ok(root.configSnapshot.retention.expiresAt > f.time());
  const sql = String(versionAvailableWhere(f.time()).val);
  assert.match(sql, /retention.permanent/);
  assert.match(sql, /retention.expiresAt/);
  await f.close();
});

/** 仅版本自建ZIP/运行截图进入删除队列；共享asset不作为删除对象。 */
function object(fileName: string): StorageFileObject {
  return {
    provider: 'local',
    fileName,
    url: 'https://example.invalid/' + fileName,
    size: 42,
    sha256: 'a'.repeat(64),
    mimeType: 'application/zip',
  };
}

test('物理删除定位先持久化，事务外失败保留并重试；不删除普通asset或共享外置正文', async () => {
  const f = fixture();
  const root = f.add('root', 'manual');
  root.archiveObject = object('version-root.zip');
  root.configSnapshot.runtimeCapture = {
    status: 'ready',
    objectLocator: object('runtime-root.png'),
  };
  const body = {
    format: 'pixelprint.text.v1',
    objectId: 'b83f4edc-9d99-4a20-a309-c98e628f5825',
    scope: 'session',
    keyId: 'key',
    encoding: 'utf-8',
    size: 1,
    storedSize: 37,
    sha256: 'b'.repeat(64),
    locator: { shared: 'external-body' },
  };
  f.files.push(
    { versionId: 'root', pathHash: 'source', contentRef: body },
    { versionId: 'root', pathHash: 'asset', objectLocator: object('shared-asset.png') },
  );
  await f.service().remove('owner', 'root');
  assert.equal(root.error.reason, 'VERSION_DELETED');
  assert.equal(root.configSnapshot.retention.pendingObjects.length, 1);
  assert.deepEqual(root.configSnapshot.retention.retainedSharedBodies, [body]);
  const deleted: string[] = [];
  let reject = true;
  const service = createVersionRetentionService(f.mysql, {
    now: f.time,
    deleteObject: async (locator) => {
      assert.equal(f.inTransaction(), false);
      assert.equal(root.error.reason, 'VERSION_DELETED');
      assert.equal(root.archiveObject, null);
      await assert.rejects(touchVersion(f.mysql, 'owner', 'root', { now: f.time() }), {
        reason: 'VERSION_DELETED',
      });
      deleted.push(locator.fileName);
      if (reject) throw new Error('https://secret.example/key');
    },
  });
  await service.cleanup();
  assert.equal(root.configSnapshot.retention.pendingObjects.length, 1);
  assert.equal(root.configSnapshot.retention.deleteReason, 'VERSION_OBJECT_DELETE_FAILED');
  assert.doesNotMatch(JSON.stringify(root.configSnapshot), /secret.example/);
  reject = false;
  await service.cleanup();
  assert.equal(root.configSnapshot.retention.pendingObjects.length, 0);
  assert.equal(root.configSnapshot.retention.cleanupPending, false);
  assert.equal(deleted.length, 2);
  assert.equal(deleted.includes('shared-asset.png'), false);
  const writes = f.writes();
  await service.cleanup();
  assert.equal(f.writes(), writes);
  await f.close();
});

test('启动清理幂等，关闭后不再扫描；后台不更新有效版本lastUsedAt', async () => {
  const f = fixture();
  const root = f.add('root');
  const service = f.service();
  service.start();
  service.start();
  await service.cleanup();
  assert.equal(root.configSnapshot.retention.lastUsedAt, null);
  await service.close();
  const count = f.queries.length;
  await service.cleanup();
  assert.equal(f.queries.length, count);
  await f.close();
});

test('版本专属preview命名的编译对象持久回收；旧不明归属图片保留定位不误删', async () => {
  const f = fixture();
  const root = f.add('root', 'manual');
  root.archiveObject = null;
  const js = object('preview-fixed-a1b2.js');
  const png = object('20261210123456_1234/preview-fixed-a1b2.png');
  const shared = object('shared-design.png');
  f.previews.push({
    versionId: 'root',
    previewId: 'fixed',
    sessionId: null,
    buildManifest: {
      files: [js, png, shared].map((value) => ({
        object: value,
        size: value.size,
        sha256: value.sha256,
      })),
    },
  });
  await f.service().remove('owner', 'root');
  assert.equal(f.previews.length, 0);
  assert.deepEqual(
    root.configSnapshot.retention.pendingObjects.map((row: Row) => row.fileName),
    [js.fileName],
  );
  assert.equal(
    root.configSnapshot.retention.retainedPreviewObjects[0].objectLocator.fileName,
    shared.fileName,
  );
  const names: string[] = [];
  await createVersionRetentionService(f.mysql, {
    now: f.time,
    deleteObject: async (value) => {
      names.push(value.fileName);
    },
  }).cleanup();
  assert.deepEqual(names, [js.fileName]);
  assert.equal(root.configSnapshot.retention.cleanupPending, false);
  await f.close();
});

test('上传回执支持saving/可重试failed根，幂等登记且不续期；用户touch保留owned登记', async () => {
  const f = fixture();
  const root = f.add('root');
  root.status = 'saving';
  const initial = clone(root.configSnapshot.retention);
  await registerVersionObject(f.mysql, 'root', object('receipt.zip'));
  await registerVersionObject(f.mysql, 'root', object('receipt.zip'));
  assert.equal(root.configSnapshot.retention.ownedObjects.length, 1);
  assert.equal(f.writes(), 1);
  assert.equal(root.configSnapshot.retention.expiresAt, initial.expiresAt);
  assert.equal(root.configSnapshot.retention.lastUsedAt, null);
  root.status = 'failed';
  await registerVersionObject(f.mysql, 'root', object('retry.zip'));
  assert.equal(root.configSnapshot.retention.ownedObjects.length, 2);
  root.status = 'ready';
  await touchVersion(f.mysql, 'owner', 'root', { now: f.time() + 1 });
  assert.equal(root.configSnapshot.retention.ownedObjects.length, 2);
  await f.service().remove('owner', 'root');
  assert.equal(root.configSnapshot.retention.pendingObjects.length, 2);
  assert.equal(root.configSnapshot.retention.permanent, false);
  await f.close();
});

test('根删除后的迟到回执及删除网络中的新登记均进入持久待办，不复活或丢失定位', async () => {
  const f = fixture();
  const root = f.add('root', 'manual');
  root.archiveObject = null;
  await registerVersionObject(f.mysql, 'root', object('first.zip'));
  await f.service().remove('owner', 'root');
  assert.equal(root.configSnapshot.retention.ownedObjects, undefined);
  await registerVersionObject(f.mysql, 'root', object('late.zip'));
  assert.equal(root.error.reason, 'VERSION_DELETED');
  assert.equal(root.configSnapshot.retention.pendingObjects.length, 2);
  let appended = false;
  const names: string[] = [];
  const gc = createVersionRetentionService(f.mysql, {
    now: f.time,
    deleteObject: async (value) => {
      names.push(value.fileName);
      if (!appended) {
        appended = true;
        await registerVersionObject(f.mysql, 'root', object('during-delete.zip'));
      }
    },
  });
  await gc.cleanup();
  assert.deepEqual(
    root.configSnapshot.retention.pendingObjects.map((value: Row) => value.fileName),
    ['during-delete.zip'],
  );
  assert.equal(root.configSnapshot.retention.cleanupPending, true);
  await gc.cleanup();
  assert.equal(root.configSnapshot.retention.pendingObjects.length, 0);
  assert.equal(root.configSnapshot.retention.cleanupPending, false);
  assert.deepEqual(names, ['first.zip', 'late.zip', 'during-delete.zip']);
  await assert.rejects(registerVersionObject(f.mysql, 'missing', object('missing.zip')), {
    reason: 'VERSION_NOT_FOUND',
  });
  await f.close();
});

test('无来源的旧根允许只锁根登记；夹具仍拒绝借记账修改编译配置', async () => {
  const f = sessionStore();
  f.tables.D2cVersion.push({
    id: '1',
    versionId: 'legacy',
    workspaceId: null,
    sessionId: null,
    clientRequestId: 'manual',
    status: 'saving',
    createdAt: new Date(),
    configSnapshot: { immutable: 'keep' },
    error: null,
  });
  await registerVersionObject(f.mysql, 'legacy', object('legacy.zip'));
  assert.equal(f.tables.D2cVersion[0].configSnapshot.retention.ownedObjects.length, 1);
  await assert.rejects(
    f.mysql.transaction(async (transaction) => {
      const row = await f.mysql.models.D2cVersion.findOne({
        where: { versionId: 'legacy' },
        attributes: [
          'id',
          'versionId',
          'status',
          'clientRequestId',
          'createdAt',
          'configSnapshot',
          'error',
        ],
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      await row!.update({ configSnapshot: { immutable: 'changed' } }, { transaction });
    }),
    /根版本记账只能修改retention/,
  );
  assert.equal(f.tables.D2cVersion[0].configSnapshot.immutable, 'keep');
});

/** 图片服务可能按内容复用定位；上传成功不表示调用方独占此对象。 */
function storedImage(fileName = 'shared-design.png'): StorageFileObject {
  return {
    ...object(fileName),
    url: `https://storage.example.invalid/images/${fileName}`,
    mimeType: fileName.endsWith('.webp') ? 'image/webp' : 'image/png',
  };
}

test('重复上传复用原图定位时，自动版本过期保留共享图片并继续回收ZIP', async () => {
  const f = fixture();
  const root = f.add('root');
  const current = f.add('current', 'manual');
  const image = storedImage();
  root.archiveObject = object('version-root.zip');
  f.files.push({ versionId: current.versionId, pathHash: 'asset', objectLocator: image });
  await registerVersionObject(f.mysql, 'root', image);
  const deleted: string[] = [];
  f.advance(DAY + 1);
  await createVersionRetentionService(f.mysql, {
    now: f.time,
    deleteObject: async (locator) => {
      deleted.push(locator.fileName);
    },
  }).cleanup();
  assert.deepEqual(deleted, ['version-root.zip']);
  assert.equal(root.error.reason, 'VERSION_EXPIRED');
  assert.equal(root.configSnapshot.retention.cleanupPending, false);
  assert.deepEqual(root.configSnapshot.retention.retainedImageObjects, [image]);
  assert.deepEqual(f.files[0].objectLocator, image);
  await f.close();
});

test('历史待删除队列中的PNG和WebP迁入保留记录，不调用远端删除或永久重试', async () => {
  const f = fixture();
  const root = f.add('root');
  root.status = 'failed';
  root.error = { reason: 'VERSION_EXPIRED' };
  root.archiveObject = null;
  const images = [storedImage(), storedImage('shared-design.webp')];
  root.configSnapshot.retention.pendingObjects = [...images, object('version-root.zip')];
  root.configSnapshot.retention.cleanupPending = true;
  const deleted: string[] = [];
  const service = createVersionRetentionService(f.mysql, {
    now: f.time,
    deleteObject: async (locator) => {
      deleted.push(locator.fileName);
    },
  });
  await service.cleanup();
  assert.deepEqual(deleted, ['version-root.zip']);
  assert.deepEqual(root.configSnapshot.retention.retainedImageObjects, images);
  assert.deepEqual(root.configSnapshot.retention.pendingObjects, []);
  assert.equal(root.configSnapshot.retention.cleanupPending, false);
  const writes = f.writes();
  await service.cleanup();
  assert.equal(f.writes(), writes);
  await f.close();
});

test('旧owned回执和运行封面中的图片在版本失效时转入保留记录', async () => {
  const f = fixture();
  const root = f.add('root');
  root.archiveObject = null;
  const images = [storedImage(), storedImage('runtime-cover.png')];
  root.configSnapshot.retention.ownedObjects = [images[0]];
  root.configSnapshot.runtimeCapture = { status: 'ready', objectLocator: images[1] };
  await f.service().remove('owner', 'root');
  assert.deepEqual(root.configSnapshot.retention.pendingObjects, []);
  assert.deepEqual(root.configSnapshot.retention.retainedImageObjects, images);
  assert.equal(root.configSnapshot.retention.ownedObjects, undefined);
  assert.equal(root.configSnapshot.retention.cleanupPending, false);
  await f.close();
});

test('手删版本和删除后迟到图片回执只记录保留定位，不声明独占所有权', async () => {
  const f = fixture();
  const root = f.add('root', 'manual');
  root.archiveObject = null;
  const image = storedImage();
  await registerVersionObject(f.mysql, 'root', image);
  await registerVersionObject(f.mysql, 'root', image);
  assert.equal(f.writes(), 1);
  assert.deepEqual(root.configSnapshot.retention.retainedImageObjects, [image]);
  assert.equal(root.configSnapshot.retention.ownedObjects, undefined);
  await f.service().remove('owner', 'root');
  await registerVersionObject(f.mysql, 'root', storedImage('late-image.png'));
  assert.equal(root.error.reason, 'VERSION_DELETED');
  assert.deepEqual(root.configSnapshot.retention.pendingObjects, []);
  assert.equal(root.configSnapshot.retention.cleanupPending, false);
  assert.equal(root.configSnapshot.retention.retainedImageObjects.length, 2);
  await f.close();
});

test('同物理对象的旧回执缺少图片属性，也必须沿用已有图片保护', async () => {
  const f = fixture();
  const root = f.add('root');
  root.archiveObject = null;
  const image = { ...object('opaque-image'), mimeType: 'image/png' };
  await registerVersionObject(f.mysql, 'root', image);
  await registerVersionObject(f.mysql, 'root', object('opaque-image'));
  root.configSnapshot.retention.ownedObjects = [object('opaque-image')];
  const deleted: string[] = [];
  await f.service().remove('owner', 'root');
  await createVersionRetentionService(f.mysql, {
    now: f.time,
    deleteObject: async (value) => {
      deleted.push(value.fileName);
    },
  }).cleanup();
  assert.deepEqual(deleted, []);
  assert.equal(root.configSnapshot.retention.retainedImageObjects.length, 1);
  assert.equal(root.configSnapshot.retention.cleanupPending, false);
  await f.close();
});

test('旧待办同身份回执先聚合图片证据，未配置删除器也能停止图片清理重试', async () => {
  const f = fixture();
  const root = f.add('root');
  root.status = 'failed';
  root.error = { reason: 'VERSION_EXPIRED' };
  root.configSnapshot.retention.pendingObjects = [
    { ...object('opaque-image'), mimeType: 'image/png' },
    object('opaque-image'),
  ];
  root.configSnapshot.retention.cleanupPending = true;
  await f.service().cleanup();
  assert.deepEqual(root.configSnapshot.retention.pendingObjects, []);
  assert.equal(root.configSnapshot.retention.retainedImageObjects.length, 1);
  assert.equal(root.configSnapshot.retention.cleanupPending, false);
  const writes = f.writes();
  await f.service().cleanup();
  assert.equal(f.writes(), writes);
  await f.close();
});

test('删除第一项期间收到第二项的图片回执，已领取的第二项也不能远端删除', async () => {
  const f = fixture();
  const root = f.add('root');
  root.status = 'failed';
  root.error = { reason: 'VERSION_EXPIRED' };
  root.configSnapshot.retention.pendingObjects = [object('first.zip'), object('opaque-image')];
  root.configSnapshot.retention.cleanupPending = true;
  const deleted: string[] = [];
  await createVersionRetentionService(f.mysql, {
    now: f.time,
    deleteObject: async (value) => {
      deleted.push(value.fileName);
      if (value.fileName === 'first.zip')
        await registerVersionObject(f.mysql, 'root', {
          ...object('opaque-image'),
          mimeType: 'image/png',
        });
    },
  }).cleanup();
  assert.deepEqual(deleted, ['first.zip']);
  assert.deepEqual(root.configSnapshot.retention.pendingObjects, []);
  assert.equal(root.configSnapshot.retention.retainedImageObjects.length, 1);
  assert.equal(root.configSnapshot.retention.cleanupPending, false);
  await f.close();
});

test('清理日志关联版本、对象及重试批次，记录删除前后结果而不泄露定位和异常正文', async () => {
  const f = fixture();
  const root = f.add('root');
  root.archiveObject = {
    ...object('private/safe.zip'),
    url: 'https://storage.invalid/private/safe.zip?token=do-not-log',
  };
  const events: VersionRetentionAuditEvent[] = [];
  let fail = true;
  const gc = createVersionRetentionService(f.mysql, {
    now: f.time,
    onAudit: (event) => {
      assert.equal(f.inTransaction(), false);
      events.push(event);
    },
    deleteObject: async () => {
      assert.equal(events.at(-1)?.event, 'delete_started');
      if (fail) throw Object.assign(new Error('secret-response do-not-log'), { statusCode: 503 });
    },
  });
  f.advance(DAY + 1);
  await gc.cleanup();
  assert.deepEqual(
    events.map((value) => value.event),
    ['version_invalidated', 'delete_started', 'delete_failed'],
  );
  assert.equal(events[0].reason, 'VERSION_EXPIRED');
  assert.equal(events[0].pendingObjectCount, 1);
  assert.equal(events[2].statusCode, 503);
  assert.equal(events[2].failureCode, 'VERSION_OBJECT_DELETE_FAILED');
  assert.equal(events[2].outcome, 'unknown');
  assert.equal(root.configSnapshot.retention.pendingObjects.length, 1);
  fail = false;
  await gc.cleanup();
  assert.deepEqual(
    events.slice(-2).map((value) => value.event),
    ['delete_started', 'delete_succeeded'],
  );
  assert.equal(events[4].versionId, 'root');
  assert.equal(events[4].sessionId, 'session');
  assert.equal(events[4].workspaceId, 'workspace');
  assert.equal(events[4].objectName, 'safe.zip');
  assert.match(events[4].objectId!, /^[a-f0-9]{64}$/);
  assert.equal(events[1].objectId, events[4].objectId);
  assert.equal(events[1].attemptId, events[2].attemptId);
  assert.notEqual(events[1].attemptId, events[4].attemptId);
  assert.equal(root.configSnapshot.retention.pendingObjects.length, 0);
  assert.doesNotMatch(JSON.stringify(events), /private\/|https:|do-not-log|secret-response/);
  await f.close();
});

test('手动删除与历史图片保护各有审计记录，图片不记录删除成功', async () => {
  const f = fixture();
  const root = f.add('root', 'manual');
  root.archiveObject = object('manual.zip');
  root.configSnapshot.retention.ownedObjects = [storedImage()];
  const events: VersionRetentionAuditEvent[] = [];
  const gc = createVersionRetentionService(f.mysql, {
    now: f.time,
    onAudit: (event) => {
      events.push(event);
    },
  });
  await gc.remove('owner', 'root');
  assert.deepEqual(
    events.map((value) => value.event),
    ['version_invalidated', 'object_retained'],
  );
  assert.ok(events.every((value) => value.reason === 'VERSION_DELETED'));
  assert.equal(events[1].objectName, 'shared-design.png');
  assert.equal(events[0].retainedObjectCount, 1);
  const old = f.add('old');
  old.status = 'failed';
  old.error = { reason: 'VERSION_EXPIRED' };
  old.configSnapshot.retention.pendingObjects = [storedImage()];
  old.configSnapshot.retention.cleanupPending = true;
  await gc.cleanup();
  assert.equal(events.at(-1)?.event, 'object_retained');
  assert.equal(events.at(-1)?.versionId, 'old');
  const count = events.length;
  await gc.cleanup();
  assert.equal(events.length, count);
  await f.close();
});

test('同步和异步审计日志失败均不影响版本失效、远端删除及清理结算', async () => {
  for (const asyncFailure of [false, true]) {
    const f = fixture();
    const root = f.add('root');
    root.archiveObject = object('version-root.zip');
    let deleted = 0;
    const gc = createVersionRetentionService(f.mysql, {
      now: f.time,
      onAudit: () => {
        if (asyncFailure) return Promise.reject(new Error('log unavailable'));
        throw new Error('log unavailable');
      },
      deleteObject: async () => {
        deleted++;
      },
    });
    f.advance(DAY + 1);
    await gc.cleanup();
    assert.equal(deleted, 1);
    assert.equal(root.configSnapshot.retention.cleanupPending, false);
    assert.equal(root.error.reason, 'VERSION_EXPIRED');
    await f.close();
  }
});
