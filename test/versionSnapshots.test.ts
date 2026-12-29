import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { unzipSync } from 'fflate';
import { messageFixture } from './helpers/messages';
import { ownedSession } from '../src/functions/d2c/session/access';
import { createFileService } from '../src/functions/d2c/files/service';
import { createVersionService } from '../src/functions/d2c/version/service';
import { createRunLeases } from '../src/functions/d2c/run/leases';
import { createRunPersistence } from '../src/functions/d2c/run/persistence';

const actor = 'employee-a';
const sha = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex');

/** 只替换对象传输，快照、会话锁、归档和结算全部运行实际服务。 */
async function fixture(
  captureVersion?: (userId: string, session: string, version: string) => Promise<void>,
) {
  const f = await messageFixture();
  const objects = new Map<string, Buffer>();
  const service = createVersionService(f.mysql, {
    readLimits: () => f.runtime.d2c.limits,
    captureVersion,
    binary: () => ({
      async uploadFile(input) {
        objects.set(input.fileName, Buffer.from(input.content));
        return {
          provider: 'local',
          fileName: input.fileName,
          url: 'https://storage.invalid/private',
          mimeType: input.contentType,
          size: input.content.length,
          sha256: sha(input.content),
        };
      },
      async downloadFile(locator) {
        const bytes = objects.get(String((locator as Record<string, unknown>).fileName));
        assert.ok(bytes);
        return Buffer.from(bytes);
      },
    }),
  });
  const files = createFileService(f.mysql, () => f.runtime.d2c.limits);
  const session = () => f.tables.D2cSession.find((row) => row.sessionId === f.id)!;
  const put = (path: string, content: string) =>
    files.create(actor, f.id, {
      path,
      content,
      baseFileRevision: session().fileRevision,
    });
  const anchor = (messageId = randomUUID()) =>
    f.mysql.transaction(async (transaction) => {
      const { session, workspace } = await ownedSession(f.mysql, actor, f.id, transaction);
      return service.freezeBeforeMessage(actor, messageId, session, workspace, transaction);
    });
  return { ...f, service, files, objects, session, put, anchor };
}

test('空聊天复用一个真实空基线，返回当前聊天边界且隐藏基线不触发截图', async () => {
  let captures = 0;
  const f = await fixture(async () => {
    captures++;
  });
  f.session().figmaUrl = 'https://figma.invalid/original';
  const initialSeq = f.session().timelineSeq;
  const first = await f.anchor();
  f.session().timelineSeq += 5;
  const second = await f.anchor();
  assert.equal(second.versionId, first.versionId);
  assert.equal(first.throughSeq, initialSeq);
  assert.equal(second.throughSeq, initialSeq + 5);
  const row = f.tables.D2cVersion[0];
  assert.match(row.clientRequestId, /^auto:baseline:[a-f0-9]{48}$/);
  assert.equal(row.manifestHash, sha('[]'));
  assert.equal(row.status, 'ready');
  assert.deepEqual(row.configSnapshot.chatContext, {
    throughSeq: initialSeq,
    boundary: 'before',
    figmaUrl: 'https://figma.invalid/original',
  });
  assert.equal(row.configSnapshot.runtimeCapture, undefined);
  assert.equal(f.tables.D2cVersionFile.length, 0);
  assert.equal((await f.service.list(actor, f.id)).total, 0);
  await f.service.recover();
  await f.service.drain();
  assert.equal(row.status, 'ready');
  assert.equal((await f.service.gallery.list(actor, 'all')).total, 0);
  assert.equal(captures, 0);
});

test('消息锚点复用同修订手动版本，设计绑定、资源或配置变化必须分离', async () => {
  const f = await fixture();
  await f.put('index.tsx', 'export default () => <main>Original</main>');
  const manual = await f.service.save(actor, f.id, { clientRequestId: randomUUID() });
  assert.equal((await f.anchor()).versionId, manual.versionId);
  const config = f.tables.D2cWorkspace[0];
  for (const update of [
    () => {
      f.session().figmaUrl = 'https://figma.invalid/next';
    },
    () => {
      config.configRevision++;
    },
    () => {
      config.activeResourceRevisionId = 'resource-new';
    },
  ]) {
    const count = f.tables.D2cVersion.length;
    update();
    const next = await f.anchor();
    assert.equal(f.tables.D2cVersion.length, count + 1);
    assert.equal((await f.anchor()).versionId, next.versionId);
    assert.notEqual(next.versionId, manual.versionId);
  }
  const summary = (await f.service.list(actor, f.id)).rows[0];
  assert.ok(summary.chatContext);
  assert.ok(!JSON.stringify(summary).includes('figma.invalid'));
  assert.ok(!('configSnapshot' in summary));
});

test('只修改一个文件时完整清单仍在，未变文本直接引用最初正文且ZIP完整还原', async () => {
  const f = await fixture();
  await f.put('a.tsx', 'export default "A1"');
  await f.put('b.ts', 'export const b = "B"');
  const first = await f.service.save(actor, f.id, { clientRequestId: randomUUID() });
  const entry = f.tables.D2cFile.find((row) => row.path === 'a.tsx')!;
  // 模拟后续已持久化修订；不改变旧版本文件或正文。
  entry.content = 'export default "A2"';
  entry.size = Buffer.byteLength(entry.content);
  entry.sha256 = sha(entry.content);
  f.session().fileRevision++;
  const second = await f.service.save(actor, f.id, { clientRequestId: randomUUID() });
  const rows = f.tables.D2cVersionFile.filter((row) => row.versionId === second.versionId);
  assert.equal(rows.length, 2);
  assert.equal(rows.find((row) => row.path === 'a.tsx')!.content, entry.content);
  assert.equal(rows.find((row) => row.path === 'b.ts')!.content, null);
  assert.equal(rows.find((row) => row.path === 'b.ts')!.contentRef, null);
  const metadata = f.tables.D2cVersion.find((row) => row.versionId === second.versionId)!;
  assert.deepEqual(metadata.configSnapshot.fileReferences, { [sha('b.ts')]: first.versionId });
  const third = await f.service.save(actor, f.id, { clientRequestId: randomUUID() });
  const thirdRow = f.tables.D2cVersion.find((row) => row.versionId === third.versionId)!;
  assert.equal(thirdRow.configSnapshot.fileReferences[sha('b.ts')], first.versionId);
  assert.equal(thirdRow.configSnapshot.fileReferences[sha('a.tsx')], second.versionId);
  const zip = unzipSync((await f.service.archive(actor, f.id, third.versionId)).content);
  assert.equal(Buffer.from(zip['a.tsx']).toString(), 'export default "A2"');
  assert.equal(Buffer.from(zip['b.ts']).toString(), 'export const b = "B"');
  assert.equal(
    f.tables.D2cVersionFile.filter((row) => row.versionId === third.versionId).length,
    2,
  );
});

test('基线文件冻结、引用版本不存在和数据库故障均不会从最新产物伪造恢复', async () => {
  const f = await fixture();
  await f.put('index.tsx', 'export default "frozen"');
  const baseline = await f.anchor();
  const current = f.tables.D2cFile[0];
  current.content = 'export default "latest"';
  current.sha256 = sha(current.content);
  current.size = Buffer.byteLength(current.content);
  f.session().fileRevision++;
  await f.service.recover();
  await f.service.drain();
  const frozen = f.tables.D2cVersionFile.find(
    (row) => row.versionId === baseline.versionId && row.path === 'index.tsx',
  )!;
  assert.equal(frozen.content, 'export default "frozen"');
  const beforeCount = f.tables.D2cVersion.length;
  f.failNext('D2cVersionFile');
  await assert.rejects(f.anchor(), /injected confidential DB detail/);
  assert.equal(f.tables.D2cVersion.length, beforeCount);
  const manual = await f.service.save(actor, f.id, { clientRequestId: randomUUID() });
  f.tables.D2cVersion.find((row) => row.versionId === manual.versionId)!.createdAt = new Date(
    Date.now() + 1000,
  );
  const duplicate = await f.service.save(actor, f.id, { clientRequestId: randomUUID() });
  f.tables.D2cVersion = f.tables.D2cVersion.filter((row) => row.versionId !== manual.versionId);
  const saved = f.tables.D2cVersion.find((row) => row.versionId === duplicate.versionId)!;
  saved.status = 'failed';
  await assert.rejects(
    f.service.save(actor, f.id, { clientRequestId: duplicate.clientRequestId! }),
    { reason: 'VERSION_SAVE_FAILED' },
  );
});

test('首次生成完成自动保存一次，后续修改仅保留消息分支基线，手动暂存仍可用', async () => {
  const f = await fixture();
  const leases = createRunLeases(f.mysql, {
    leaseMs: 60000,
    now: async () => 1700000000000,
    freezeFirstGeneration: f.service.freezeFirstGeneration,
  });
  const run = async (write: boolean, state: string) => {
    const queued = await f.messages.enqueue(actor, f.id, {
      clientRequestId: randomUUID(),
      content: '请求',
    });
    const lease = (await leases.claim(queued.runId, 'worker'))!;
    const persistence = createRunPersistence(f.mysql, leases, lease, {
      limits: f.runtime.d2c.limits,
      redact: (value) => value,
      notify() {},
    });
    await persistence.load();
    if (write) await persistence.write('index.tsx', `export default "${state}"`);
    await persistence.complete({}, { status: state, sourceFiles: write ? 1 : 0 });
    const seq = f.session().timelineSeq;
    assert.ok(await leases.settle(lease, 'succeeded'));
    return { lease, seq };
  };
  await run(false, 'not_checked');
  assert.equal(f.tables.D2cVersion.length, 0);
  const { lease, seq } = await run(true, 'failed');
  const row = f.tables.D2cVersion[0];
  assert.equal(row.clientRequestId, `auto:run:${lease.runId}`);
  assert.equal(row.configSnapshot.chatContext.throughSeq, seq);
  assert.equal(row.configSnapshot.chatContext.runId, lease.runId);
  assert.equal(row.configSnapshot.runtimeCapture.status, 'pending');
  assert.equal(row.configSnapshot.retention.permanent, true);
  assert.equal(row.configSnapshot.retention.expiresAt, null);
  await run(false, 'not_checked');
  await run(true, 'passed');
  assert.equal(f.tables.D2cVersion.length, 1);
  const baseline = await f.anchor();
  const copy = f.tables.D2cVersionFile.find(
    (file) => file.versionId === baseline.versionId && file.path === 'index.tsx',
  );
  await run(true, 'stale');
  assert.equal(copy?.content, 'export default "passed"');
  assert.equal(f.tables.D2cVersion.length, 2);
  assert.equal(f.tables.D2cTimeline.filter((e) => e.kind === 'version_changed').length, 1);
  assert.equal((await f.service.list(actor, f.id)).total, 1);
  await f.service.save(actor, f.id, { clientRequestId: randomUUID() });
  assert.equal((await f.service.list(actor, f.id)).total, 2);
  assert.equal(
    f.tables.D2cVersionFile.find((file) => file.versionId === baseline.versionId)?.content,
    'export default "passed"',
  );
});

test('capture在ready提交后调用，drain等待截图，异常不将已归档版本标记failed', async () => {
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const f = await fixture(async (_eid, _session, versionId) => {
    assert.equal(f.tables.D2cVersion.find((row) => row.versionId === versionId)!.status, 'ready');
    assert.ok(
      f.tables.D2cTimeline.some(
        (row) => row.kind === 'version_changed' && row.displayPayload.status === 'ready',
      ),
    );
    enter();
    await gate;
    throw new Error('private capture failure');
  });
  await f.put('index.tsx', 'export default null');
  const result = await f.service.enqueue(actor, f.id, { clientRequestId: randomUUID() });
  await entered;
  let drained = false;
  const drain = f.service.drain().then(() => {
    drained = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(drained, false);
  finish();
  await drain;
  const row = f.tables.D2cVersion[0];
  assert.equal(row.status, 'ready');
  assert.ok(row.archiveObject);
  row.configSnapshot.runtimeCapture = {
    status: 'ready',
    objectLocator: { private: 'locator' },
    sha256: 'a'.repeat(64),
    size: 1,
    width: 375,
    height: 800,
  };
  const summary = (await f.service.list(actor, f.id)).rows[0];
  assert.equal(summary.coverUrl, `/api/d2c/versions/${result.versionId}/capture`);
  assert.equal(summary.captureStatus, 'ready');
  assert.ok(!JSON.stringify(summary).includes('locator'));
});

test('恢复执行保留中断前源码变化，已有相同结果则不重复留版', async () => {
  const f = await fixture();
  const leases = createRunLeases(f.mysql, {
    leaseMs: 60000,
    now: async () => 1700000000000,
    freezeFirstGeneration: f.service.freezeFirstGeneration,
  });
  const start = async () => {
    const queued = await f.messages.enqueue(actor, f.id, {
      clientRequestId: randomUUID(),
      content: '继续执行',
    });
    const lease = (await leases.claim(queued.runId, 'worker'))!;
    const persistence = createRunPersistence(f.mysql, leases, lease, {
      limits: f.runtime.d2c.limits,
      redact: (value) => value,
      notify() {},
    });
    await persistence.load();
    return { lease, persistence };
  };
  const first = await start();
  await first.persistence.write('index.tsx', 'export default "partially saved"');
  await first.persistence.complete({});
  await leases.settle(first.lease, 'failed');
  const resumed = await start();
  f.tables.D2cRun.find((row) => row.runId === resumed.lease.runId)!.resumeFromRunId =
    first.lease.runId;
  assert.ok(await leases.settle(resumed.lease, 'succeeded'));
  assert.equal(f.tables.D2cVersion.length, 1);
  const next = await start();
  f.tables.D2cRun.find((row) => row.runId === next.lease.runId)!.resumeFromRunId =
    first.lease.runId;
  assert.ok(await leases.settle(next.lease, 'succeeded'));
  assert.equal(f.tables.D2cVersion.length, 1);
});

test('恢复截图每次最多两项，跳过hidden基线、有效领取及failed，不无限重试失败项', async () => {
  let recovery = false;
  let active = 0;
  let maximum = 0;
  let attempts = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = await fixture(async (_eid, _sessionId, versionId) => {
    if (!recovery) return;
    attempts++;
    active++;
    maximum = Math.max(maximum, active);
    await gate;
    f.tables.D2cVersion.find((row) => row.versionId === versionId)!.configSnapshot.runtimeCapture =
      { status: 'failed' };
    active--;
  });
  await f.anchor();
  await f.service.recover();
  await f.service.drain();
  await f.put('index.tsx', 'export default null');
  for (let i = 0; i < 3; i++) await f.service.save(actor, f.id, { clientRequestId: randomUUID() });
  const leased = f.tables.D2cVersion.at(-1)!;
  leased.configSnapshot.runtimeCapture = { status: 'pending', leaseUntil: Date.now() + 60000 };
  recovery = true;
  await f.service.recover();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(attempts, 2);
  assert.equal(maximum, 2);
  await f.service.recover();
  assert.equal(attempts, 2);
  release();
  await f.service.drain();
  await f.service.recover();
  await f.service.drain();
  assert.equal(attempts, 2);
  leased.configSnapshot.runtimeCapture.leaseUntil = Date.now() - 1;
  await f.service.recover();
  await f.service.drain();
  assert.equal(attempts, 3);
  await f.service.recover();
  await f.service.drain();
  assert.equal(attempts, 3);
});

test('消息锚点永久保留并升级复用的旧基线；过期墓碑需要新建基线', async () => {
  const f = await fixture();
  await f.put('index.tsx', 'export default "baseline"');
  const first = await f.anchor();
  const row = f.tables.D2cVersion[0];
  assert.equal(row.status, 'ready');
  assert.equal(row.archiveObject, null);
  assert.equal(row.configSnapshot.retention.permanent, true);
  row.configSnapshot.retention = { permanent: false, lastUsedAt: 1, expiresAt: Date.now() + 1000 };
  const repeated = await f.anchor();
  assert.equal(repeated.versionId, first.versionId);
  assert.equal(row.configSnapshot.retention.permanent, true);
  assert.equal(row.configSnapshot.retention.expiresAt, null);
  row.status = 'failed';
  row.error = { reason: 'VERSION_EXPIRED' };
  const next = await f.anchor();
  assert.notEqual(next.versionId, first.versionId);
  assert.equal(f.tables.D2cVersion.length, 2);
  assert.equal(row.error.reason, 'VERSION_EXPIRED');
  await assert.rejects(f.service.save(actor, f.id, { clientRequestId: row.clientRequestId }), {
    reason: 'VERSION_EXPIRED',
  });
  const current = f.tables.D2cVersion.find((item) => item.versionId === next.versionId)!;
  current.status = 'failed';
  current.error = { reason: 'VERSION_DELETED' };
  const replacement = await f.anchor();
  assert.notEqual(replacement.versionId, current.versionId);
  await assert.rejects(f.service.archive(actor, f.id, current.versionId), {
    reason: 'VERSION_DELETED',
  });
});

test('删除首次结果后不自动补建，手动版本始终永久', async () => {
  const f = await fixture();
  const leases = createRunLeases(f.mysql, {
    leaseMs: 60000,
    now: async () => 1700000000000,
    freezeFirstGeneration: f.service.freezeFirstGeneration,
  });
  const generate = async (text: string) => {
    const queued = await f.messages.enqueue(actor, f.id, {
      clientRequestId: randomUUID(),
      content: text,
    });
    const lease = (await leases.claim(queued.runId, 'worker'))!;
    const persistence = createRunPersistence(f.mysql, leases, lease, {
      limits: f.runtime.d2c.limits,
      redact: (value) => value,
      notify() {},
    });
    await persistence.load();
    await persistence.write('index.tsx', `export default "${text}"`);
    await persistence.complete({});
    await leases.settle(lease, 'succeeded');
    return f.tables.D2cVersion.at(-1)!;
  };
  const first = await generate('first');
  assert.equal(first.configSnapshot.retention.permanent, true);
  f.tables.D2cVersion.splice(0);
  f.tables.D2cVersionFile.splice(0);
  const second = await generate('second');
  assert.equal(second, undefined);
  const manual = await f.service.save(actor, f.id, { clientRequestId: randomUUID() });
  assert.equal(manual.retention?.permanent, true);
  assert.equal(manual.retention.expiresAt, null);
});

test('消息基线不返回仍在打包的版本，立即可分支的ready基线复用其已冻结正文', async () => {
  const f = await fixture();
  await f.put('index.tsx', 'export default "already frozen"');
  const pending = await f.service.save(actor, f.id, { clientRequestId: randomUUID() });
  const row = f.tables.D2cVersion.find((value) => value.versionId === pending.versionId)!;
  row.status = 'saving';
  row.archiveObject = null;
  row.clientRequestId = 'auto:run:pending';
  row.configSnapshot.retention = { permanent: false, expiresAt: Date.now() + 86400000 };
  const anchor = await f.anchor();
  assert.notEqual(anchor.versionId, pending.versionId);
  const baseline = f.tables.D2cVersion.find((value) => value.versionId === anchor.versionId)!;
  assert.equal(baseline.status, 'ready');
  assert.equal(baseline.manifestHash, row.manifestHash);
  assert.equal(baseline.configSnapshot.fileReferences[sha('index.tsx')], pending.versionId);
  assert.equal(row.configSnapshot.retention.permanent, true);
  assert.equal(row.configSnapshot.retention.expiresAt, null);
  assert.equal((await f.anchor()).versionId, baseline.versionId);
});
