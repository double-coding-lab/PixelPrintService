import './helpers/projectFixture';
import { StorageError } from '../src/hooks/tools/storage';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import type { Sequelize } from 'sequelize';
import { createBinaryTextBackend } from '../src/functions/d2c/content/backend';
import { createCheckpointContentStore } from '../src/functions/d2c/content/checkpointStore';
import { TextContentError } from '../src/functions/d2c/content/store';
import { automaticRecoveryPlan } from '../src/functions/d2c/run/automaticRecovery';
import {
  diagnoseRunFailure,
  RunExecutionError,
  type RunFailureReport,
} from '../src/functions/d2c/run/errors';
import { createGenerationWorker } from '../src/functions/d2c/run/worker';
import { messageFixture } from './helpers/messages';

/** The fake file client stores only the bytes supplied by the real checkpoint writer. */
function fixture(onRead: (attempt: number, bytes: Uint8Array) => void) {
  const files = new Map<string, Uint8Array>();
  const reads: string[] = [];
  const keys = { activeKeyId: 'local', keys: { local: randomBytes(32).toString('base64') } };
  const client = {
    async uploadFile({ fileName, content }: { fileName: string; content: Uint8Array }) {
      files.set(fileName, content);
      return { fileName, size: content.length };
    },
    async downloadFile(locator: unknown) {
      const { fileName } = locator as { fileName: string };
      reads.push(fileName);
      const bytes = Buffer.from(files.get(fileName)!);
      onRead(reads.length, bytes);
      return bytes;
    },
  };
  const store = createCheckpointContentStore(createBinaryTextBackend(client, 8192), {
    maxObjectBytes: () => 8192,
    maxBytes: 32768,
    readKeys: () => keys,
  });
  return { files, reads, store };
}

/** Attach a sensitive message to make accidental diagnostic exposure observable. */
function http(statusCode: number) {
  return Object.assign(new Error('private body https://private.invalid'), { statusCode });
}

test('fresh checkpoint retries 404 and 503 against the same object then restores original bytes', async () => {
  const f = fixture((attempt) => {
    if (attempt <= 2) throw http(attempt === 1 ? 404 : 503);
  });
  const value = randomBytes(2048);
  const ref = await f.store.put('checkpoint', value);
  assert.equal(f.files.size, 1);
  assert.equal(f.reads.length, 3);
  assert.equal(new Set(f.reads).size, 1);
  assert.deepEqual(Buffer.from(await f.store.read('checkpoint', ref)), value);
});

test('a transient chunk and manifest read each have their own retry budget', async () => {
  const f = fixture((n) => {
    if (n === 1 || n === 4) throw Object.assign(new Error('private'), { networkCode: 'ETIMEDOUT' });
  });
  const value = randomBytes(10000);
  const ref = await f.store.put('checkpoint', value);
  const [first, second, manifest] = f.files.keys();
  assert.equal(f.files.size, 3);
  assert.deepEqual(f.reads, [first, first, second, manifest, manifest]);
  assert.deepEqual(Buffer.from(await f.store.read('checkpoint', ref)), value);
});

test('permissions, unclassified errors, TLS, cancellation and corruption cannot auto-resume', async () => {
  for (const error of [
    http(401),
    http(403),
    http(400),
    new Error('private'),
    Object.assign(new Error(), { code: 'CERT_HAS_EXPIRED' }),
    Object.assign(http(503), { stage: 'config' }),
  ]) {
    const f = fixture(() => {
      throw error;
    });
    await assert.rejects(f.store.put('checkpoint', randomBytes(32)), (e: unknown) => {
      const report = diagnoseRunFailure(e);
      assert.equal(report.failure.code, 'STORAGE_FAILED');
      assert.equal(report.diagnostics.checkpointVerification?.attempts, 1);
      assert.equal(report.diagnostics.checkpointVerification?.retryable, false);
      assert.doesNotMatch(JSON.stringify(report), /private/);
      return true;
    });
    assert.equal(f.reads.length, 1);
  }
  const corrupt = fixture((_, bytes) => {
    bytes[0] ^= 1;
  });
  await assert.rejects(corrupt.store.put('checkpoint', randomBytes(32)), {
    code: 'INTEGRITY_FAILED',
  });
  assert.equal(corrupt.reads.length, 1);
  const controller = new AbortController();
  const cancelled = fixture(() => {
    setImmediate(() => controller.abort());
    throw http(404);
  });
  await assert.rejects(
    cancelled.store.put('checkpoint', randomBytes(32), { signal: controller.signal }),
    { name: 'AbortError' },
  );
  assert.equal(cancelled.reads.length, 1);
  assert.equal(
    diagnoseRunFailure(new TextContentError('VERIFY_FAILED')).failure.code,
    'STORAGE_FAILED',
  );
});

test('historical objects are read once without upload verification retries', async () => {
  const f = fixture((n) => {
    if (n > 1) throw http(404);
  });
  const ref = await f.store.put('checkpoint', randomBytes(20));
  await assert.rejects(f.store.read('checkpoint', ref), { code: 'DOWNLOAD_FAILED' });
  assert.equal(f.reads.length, 2);
});

test('worker persists a recoverable interruption only after bounded readback failures and resumes once', async (t) => {
  const f = await messageFixture();
  f.runtime.d2c.execution.pollIntervalMs = 100;
  f.mysql.query = (async () => [{ nowMs: Date.now() }]) as unknown as Sequelize['query'];
  const storage = fixture(() => {
    throw http(503);
  });
  const reports: RunFailureReport[] = [];
  const worker = createGenerationWorker({
    mysql: f.mysql,
    readConfig: () => f.runtime,
    store: { load: async () => assert.fail('unexpected resource load') },
    binary: {
      uploadFile: async () => assert.fail('unexpected upload'),
      downloadFile: async () => assert.fail('unexpected download'),
    },
    proxyUrl: 'http://unused.invalid',
    notify: () => {},
    report: (_, report) => {
      if (report) reports.push(report);
    },
    execute: async () => {
      try {
        await storage.store.put('checkpoint', randomBytes(32));
      } catch (error) {
        throw new RunExecutionError('STORAGE_FAILED', { stage: 'storage' }, error);
      }
    },
  });
  t.after(() => worker.close());
  const queued = await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: 'verify',
    content: '生成页面',
  });
  worker.start();
  const run = f.tables.D2cRun[0];
  for (let i = 0; i < 500 && run.status !== 'interrupted'; i++) await pause(10);
  await worker.close();
  assert.equal(run.status, 'interrupted', JSON.stringify(reports));
  assert.equal(run.error.failure.code, 'CHECKPOINT_VERIFY_UNAVAILABLE');
  assert.equal(storage.files.size, 1);
  assert.equal(storage.reads.length, 3);
  const report = reports.find((r) => r.failure.code === 'CHECKPOINT_VERIFY_UNAVAILABLE')!;
  assert.equal(report.diagnostics.contentCode, 'VERIFY_FAILED');
  const diag = report.diagnostics.checkpointVerification!;
  assert.equal(diag.statusCode, 503);
  assert.equal(diag.phase, 'checkpoint_upload_readback');
  assert.equal(diag.attempts, 3);
  assert.ok(diag.elapsedMs >= 700);
  assert.doesNotMatch(JSON.stringify(report), /private|d2c-checkpoint-bodies/);
  assert.doesNotMatch(JSON.stringify(run.error.failure), /checkpointVerification|statusCode/);
  const recoveryState = run as Parameters<typeof automaticRecoveryPlan>[0];
  assert.equal(automaticRecoveryPlan(recoveryState), null);
  run.updatedAt = new Date(Date.now() - 10000);
  run.checkpoint = { executionStartedAt: new Date(Date.now() - 30000).toISOString() };
  run.usage = { requests: 7 };
  assert.equal(automaticRecoveryPlan({ ...recoveryState, stopRequested: true }), null);
  assert.equal(
    automaticRecoveryPlan({ ...recoveryState, checkpoint: { automaticRecoveryAttempts: 3 } }),
    null,
  );
  const resumed = await f.messages.automaticallyResume('employee-a', f.id, queued.runId);
  assert.equal(f.tables.D2cRun.length, 2);
  const next = f.tables.D2cRun[1];
  assert.equal(next.runId, resumed.runId);
  assert.equal(next.resumeFromRunId, queued.runId);
  assert.equal(next.modelSnapshot.maxTurns, run.modelSnapshot.maxTurns - 7);
  assert.equal(next.checkpoint.automaticRecoveryAttempts, 1);
});

test('only real upstream 503s are retried, not synthetic storage errors', async () => {
  const f = fixture((n) => {
    if (n === 1) throw new StorageError('download', 'UNAVAILABLE', 503, 503);
  });
  await f.store.put('checkpoint', randomBytes(16));
  assert.equal(f.reads.length, 2);
  for (const error of [
    new StorageError('download', 'UNAVAILABLE', 503),
    new StorageError('config', 'INVALID_CONFIG', 503),
    new StorageError('download', 'UNAVAILABLE', 503, 400),
    new StorageError('download', 'INTEGRITY', 422),
  ]) {
    const invalid = fixture(() => {
      throw error;
    });
    await assert.rejects(invalid.store.put('checkpoint', randomBytes(16)), {
      code: 'VERIFY_FAILED',
    });
    assert.equal(invalid.reads.length, 1);
  }
});
