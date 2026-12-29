import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { messageFixture } from './helpers/messages';
import { createMessageService } from '../src/functions/d2c/session/messages';
import { forkSession } from '../src/functions/d2c/sharing/fork';
import { createFileService } from '../src/functions/d2c/files/service';
import { createRunLeases } from '../src/functions/d2c/run/leases';
import { createRunPersistence } from '../src/functions/d2c/run/persistence';
import {
  completedFirstGeneration,
  FIRST_GENERATION_REQUEST_ID,
} from '../src/functions/d2c/version/firstGeneration';
import { createVersionService } from '../src/functions/d2c/version/service';

const actor = 'employee-a';
const source = 'export default () => <main>Generated</main>;';
const passed = { status: 'passed', sourceFiles: 1 };

async function fixture() {
  const f = await messageFixture();
  const uploaded: Buffer[] = [];
  let uploadFails = false;
  const versions = createVersionService(f.mysql, {
    readLimits: () => f.runtime.d2c.limits,
    binary: () => ({
      async uploadFile({ content, fileName, contentType }) {
        if (uploadFails) throw new Error('offline transport failure');
        uploaded.push(Buffer.from(content));
        return {
          provider: 'local',
          fileName,
          url: 'https://example.invalid/archive',
          mimeType: contentType,
          sha256: createHash('sha256').update(content).digest('hex'),
          size: content.length,
        };
      },
      async downloadFile() {
        throw new Error('unexpected download');
      },
    }),
  });
  const leases = createRunLeases(f.mysql, {
    leaseMs: 60000,
    now: async () => 1700000000000,
    freezeFirstGeneration: versions.freezeFirstGeneration,
  });
  const run = async (content: string) => {
    const queued = await f.messages.enqueue(actor, f.id, {
      clientRequestId: randomUUID(),
      content,
    });
    const lease = (await leases.claim(queued.runId, 'worker'))!;
    const persistence = createRunPersistence(f.mysql, leases, lease, {
      limits: f.runtime.d2c.limits,
      redact: (value) => value,
      notify: () => {},
    });
    const snapshot = await persistence.load();
    return { lease, persistence, origin: snapshot.generationOrigin };
  };
  return {
    ...f,
    versions,
    leases,
    run,
    uploaded,
    failUploads(value: boolean) {
      uploadFails = value;
    },
  };
}

test('concurrent successful settlement freezes once for the requester, survives upload failure, retry and deletion', async () => {
  const f = await fixture();
  f.tables.D2cSession[0].createdUserId = 'someone-else';
  const { lease, persistence, origin } = await f.run('生成页面');
  assert.equal(origin, 'empty');
  await persistence.write('index.tsx', source);
  const revision = await persistence.complete({}, passed);
  assert.ok(
    completedFirstGeneration({
      origin,
      wroteSource: true,
      generationRequired: true,
      resumed: false,
      validation: passed,
    }),
  );
  const settle = () => f.leases.settle(lease, 'succeeded', undefined, revision);
  assert.deepEqual((await Promise.all([settle(), settle()])).sort(), [false, true]);
  assert.equal(f.tables.D2cRun[0].status, 'succeeded');
  const row = f.tables.D2cVersion[0];
  assert.equal(row.clientRequestId, `auto:run:${lease.runId}`);
  assert.equal(row.createdUserId, actor);
  assert.equal(row.status, 'saving');
  assert.equal(f.tables.D2cVersionFile[0].content, source);
  f.failUploads(true);
  await f.versions.recover();
  await f.versions.drain();
  assert.equal(row.status, 'failed');
  assert.equal(f.tables.D2cRun[0].status, 'succeeded');
  f.failUploads(false);
  await f.versions.save(actor, f.id, { clientRequestId: row.clientRequestId });
  assert.equal(row.status, 'ready');
  assert.equal(f.uploaded.length, 1);
  // The gallery physically removes both version tables. Its authorization has a separate suite.
  f.tables.D2cVersionFile.splice(0);
  f.tables.D2cVersion.splice(0);
  assert.equal(f.tables.D2cVersion.length, 0);
  const next = await f.run('重新生成页面');
  await next.persistence.write('index.tsx', source.replace('Generated', 'New generation'));
  const nextRevision = await next.persistence.complete({}, passed);
  assert.ok(await f.leases.settle(next.lease, 'succeeded', undefined, nextRevision));
  assert.equal(f.tables.D2cVersion.length, 0, '删除首版后再次生成不会自动补建');
  await assert.rejects(
    f.versions.enqueue(actor, f.id, { clientRequestId: FIRST_GENERATION_REQUEST_ID }),
    { reason: 'VERSION_NOT_FOUND' },
  );
});

test('oversized or unarchivable first generation records the version failure and preserves successful delivery', async () => {
  for (const reason of ['VERSION_TOO_LARGE', 'FILE_CORRUPT']) {
    const f = await fixture();
    const { lease, persistence } = await f.run('生成页面');
    await persistence.write('index.tsx', source);
    const revision = await persistence.complete({}, passed);
    const file = f.tables.D2cFile[0];
    if (reason === 'VERSION_TOO_LARGE') file.size = 64 * 1024 * 1024 + 1;
    else file.pathHash = 'invalid';
    assert.ok(await f.leases.settle(lease, 'succeeded', undefined, revision));
    assert.equal(f.tables.D2cRun[0].status, 'succeeded');
    assert.equal(file.content, source);
    const version = (await f.versions.list(actor, f.id)).rows[0];
    assert.equal(version.status, 'failed');
    assert.ok(version.error && 'reason' in version.error);
    assert.equal(version.error.reason, reason);
    assert.equal(version.error.retryable, false);
    await assert.rejects(
      f.versions.save(actor, f.id, { clientRequestId: `auto:run:${lease.runId}` }),
      { reason: 'VERSION_NOT_ARCHIVABLE' },
    );
    assert.equal(f.tables.D2cVersionFile.length, 0);
    assert.equal(f.uploaded.length, 0);
    // Correct the synthetic metadata and save the subsequent revision using a manual request.
    const current = f.tables.D2cFile[0];
    current.size = Buffer.byteLength(source);
    current.pathHash = createHash('sha256').update(current.path).digest('hex');
    const files = createFileService(f.mysql, () => f.runtime.d2c.limits);
    await files.create(actor, f.id, {
      path: 'notes.ts',
      content: 'export const revision = 2;',
      baseFileRevision: revision,
    });
    const manual = await f.versions.save(actor, f.id, { clientRequestId: randomUUID() });
    assert.equal(manual.status, 'ready');
    assert.equal(manual.sourceFileRevision, revision + 1);
  }
});

for (const originCase of ['legacy session', 'fork with copied source']) {
  test(originCase + ' keeps edits and discussion out of automatic first delivery', async () => {
    const f = await fixture();
    const files = createFileService(f.mysql, () => f.runtime.d2c.limits);
    await files.create(actor, f.id, { path: 'index.tsx', content: source, baseFileRevision: 0 });
    if (originCase === 'fork with copied source') {
      // Forks copy source bytes and conversation, without copying the original file-change history.
      f.tables.D2cTimeline = f.tables.D2cTimeline.filter((entry) => entry.kind !== 'file_changed');
    }
    const { lease, persistence, origin } = await f.run('把标题改成新版');
    assert.equal(origin, 'existing');
    await persistence.write('index.tsx', source.replace('Generated', 'Edited'));
    await persistence.complete({}, passed);
    for (const generationRequired of [true, false])
      assert.equal(
        completedFirstGeneration({
          origin,
          wroteSource: true,
          generationRequired,
          resumed: false,
          validation: passed,
        }),
        false,
      );
    await f.leases.settle(lease, 'succeeded');
    const qa = await f.run('解释这段代码');
    assert.equal(qa.origin, 'existing');
    await qa.persistence.complete({});
    await f.leases.settle(qa.lease, 'succeeded');
    assert.equal(f.tables.D2cVersion.length, 0);
    const manual = await f.versions.save(actor, f.id, { clientRequestId: randomUUID() });
    assert.equal(manual.status, 'ready');
  });
}

test('incomplete run keeps its origin for recovery; failed and lost leases never publish and database failures roll back', async () => {
  const f = await fixture();
  const first = await f.run('生成页面');
  await first.persistence.write('index.tsx', source);
  await first.persistence.complete({}, { status: 'failed', sourceFiles: 1 });
  await f.leases.settle(first.lease, 'failed', undefined, 1);
  assert.equal(f.tables.D2cVersion.length, 0);
  const retry = await f.run('重新生成页面');
  assert.equal(retry.origin, 'started');
  const proof = {
    origin: retry.origin,
    wroteSource: false,
    generationRequired: true,
    resumed: true,
    validation: passed,
  };
  assert.equal(completedFirstGeneration({ ...proof, generationRequired: false }), false);
  for (const status of ['not_checked', 'stale', 'failed'])
    assert.equal(completedFirstGeneration({ ...proof, validation: { ...passed, status } }), false);
  assert.ok(completedFirstGeneration(proof));
  await retry.persistence.write('index.tsx', source.replace('Generated', 'Recovered'));
  const revision = await retry.persistence.complete({}, passed);
  assert.equal(await f.leases.settle(first.lease, 'succeeded', undefined, revision), false);
  f.failNext(
    'D2cTimeline',
    (values) => values.kind === 'run_status' && values.displayPayload?.status === 'succeeded',
  );
  await assert.rejects(f.leases.settle(retry.lease, 'succeeded', undefined, revision));
  assert.equal(f.tables.D2cVersion.length, 0);
  assert.equal(f.tables.D2cVersionFile.length, 0);
  assert.ok(await f.leases.settle(retry.lease, 'succeeded', undefined, revision));
  assert.equal(f.tables.D2cVersion.length, 1);
});

test('后续修改未手动暂存时，从下一条消息分支仍能恢复修改后的源码和草稿', async () => {
  const f = await fixture();
  for (const title of ['first', 'second']) {
    const { lease, persistence } = await f.run(title);
    await persistence.write('index.tsx', source.replace('Generated', title));
    await persistence.complete({}, passed);
    assert.ok(await f.leases.settle(lease, 'succeeded'));
  }
  assert.equal(f.tables.D2cVersion.length, 1);
  const messages = createMessageService(f.mysql, {
    readConfig: () => f.runtime,
    freezeBeforeMessage: f.versions.freezeBeforeMessage,
  });
  const queued = await messages.enqueue(actor, f.id, {
    clientRequestId: randomUUID(),
    content: 'third',
  });
  const original = f.tables.D2cTimeline.find(
    (row) => row.runId === queued.runId && row.displayPayload?.role === 'user',
  )!;
  assert.ok(original.sdkItem.branchBaseline);
  const lease = (await f.leases.claim(queued.runId, 'worker'))!;
  const persistence = createRunPersistence(f.mysql, f.leases, lease, {
    limits: f.runtime.d2c.limits,
    redact: (value) => value,
    notify() {},
  });
  await persistence.load();
  await persistence.write('index.tsx', source.replace('Generated', 'third'));
  await persistence.complete({}, passed);
  assert.ok(await f.leases.settle(lease, 'succeeded'));
  assert.equal((await f.versions.list(actor, f.id)).total, 1);
  const credentialId = randomUUID();
  f.tables.D2cCredential.push({
    credentialId,
    ownerUserId: actor,
    kind: 'figma',
    status: 'active',
  });
  const modelId = randomUUID();
  f.tables.D2cCredential.push({
    credentialId: modelId,
    ownerUserId: actor,
    kind: 'model',
    status: 'active',
  });
  const fork = await forkSession(
    f.mysql,
    actor,
    { sessionId: f.id },
    {
      workspaceId: 'workspace-a',
      clientRequestId: randomUUID(),
      credentialId,
      beforeMessageId: original.messageId,
    },
    { personalModelCredential: async () => modelId },
  );
  assert.equal(fork.draftMessage, 'third');
  const page = (id: string) =>
    f.tables.D2cFile.find((row) => row.sessionId === id && row.path === 'index.tsx')?.content;
  assert.equal(page(fork.sessionId), source.replace('Generated', 'second'));
  assert.equal(page(f.id), source.replace('Generated', 'third'));
});
