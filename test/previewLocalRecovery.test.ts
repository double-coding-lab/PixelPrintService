import './helpers/projectFixture';
import { PUBLIC_TEAM_ID } from '../src/shared/publicTeam';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import previewRoutes from '../src/functions/d2c/preview';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPreviewCache } from '../src/functions/d2c/preview/cache';
import { createPreviewService, type PreviewService } from '../src/functions/d2c/preview/service';
import { createPreviewInspection } from '../src/functions/d2c/preview/inspection';
import { PreviewBuildError } from '../src/functions/d2c/preview/runner';
import { messageFixture } from './helpers/messages';

const entry = 'src/page/index.tsx';
const signal = () => new AbortController().signal;
const hash = (s: string) => createHash('sha256').update(s).digest('hex');

/** Real service/cache transitions over transactional offline storage; no compiler or DB connection. */
async function fixture(t: test.TestContext) {
  const f = await messageFixture();
  const model = f.mysql.models.D2cFile;
  const find = model.findAll.bind(model);
  model.findAll = ((options: Parameters<typeof model.findAll>[0] = {}) =>
    find(
      options.transaction && !options.lock ? { ...options, transaction: undefined } : options,
    )) as typeof model.findAll;
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'preview-local-recovery-'));
  const instances: PreviewService[] = [];
  const calls: { name: string; files: { path: string; content: Buffer }[] }[] = [];
  const failures = new Set<string>();
  const interruptions = new Set<string>();
  const timings: Record<string, unknown>[] = [];
  const timeouts = new Map<string, number>();
  const signals: AbortSignal[] = [];
  const reports: { phase: string; reason: string; details?: Record<string, unknown> }[] = [];
  const gates = new Map<string, Promise<void>>();
  function instance(name: string) {
    const api = createPreviewService(f.mysql, {
      cache: createPreviewCache(path.join(root, name)),
      readLimits: () => f.runtime.d2c.limits,
      binary: () => ({
        uploadFile: async () => assert.fail('no uploads'),
        downloadFile: async () => assert.fail('no remote inputs'),
      }),
      timing: (details) => timings.push(details),
      report: (phase, reason, details) => reports.push({ phase, reason, details }),
      run: async (input) => {
        signals.push(input.signal);
        calls.push({ name, files: input.files });
        await gates.get(name);
        const remaining = timeouts.get(name) ?? 0;
        if (remaining > 0) {
          timeouts.set(name, remaining - 1);
          throw new PreviewBuildError('PREVIEW_BUILD_TIMEOUT');
        }
        if (interruptions.has(name)) throw new PreviewBuildError('PREVIEW_BUILD_CANCELLED');
        if (failures.has(name))
          throw new PreviewBuildError('PREVIEW_BUILD_FAILED', { code: 'BUILD_FAILED' });
        return [{ path: 'index.html', mimeType: 'text/html', content: Buffer.from('<main/>') }];
      },
    });
    instances.push(api);
    return api;
  }
  function save(content: string) {
    const values = {
      sessionId: f.id,
      path: entry,
      pathHash: hash(entry),
      kind: 'source',
      content,
      size: Buffer.byteLength(content),
      sha256: hash(content),
      objectLocator: null,
    };
    const prior = f.tables.D2cFile.find((r) => r.path === entry);
    if (prior) Object.assign(prior, values);
    else f.tables.D2cFile.push(values);
    f.tables.D2cSession[0].fileRevision++;
  }
  t.after(async () => {
    for (const api of instances) await api.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    ...f,
    instance,
    save,
    calls,
    failures,
    gates,
    timeouts,
    signals,
    reports,
    interruptions,
    timings,
  };
}

/** Wait only for disk publication, never for the inspection's 125-second timeout. */
async function published(api: PreviewService, eid: string, id: string) {
  for (let i = 0; i < 100; i++) {
    const row = await api.get(eid, id);
    if (row.status !== 'queued') return row;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('local publication did not complete');
}

test('共享仓库只编译一次，按成员签发预览链接并在访问撤销后拒绝旧票据', async (t) => {
  const f = await fixture(t);
  f.tables.D2cWorkspace[0].teamId = PUBLIC_TEAM_ID;
  f.tables.D2cSession[0].repository = {
    url: 'https://github.com/example/demo.git',
    branch: 'main',
    root: '',
    sha: 'a'.repeat(40),
    collaborationId: 'group',
  };
  const api = f.instance('shared');
  f.save('shared');
  const { previewId } = (await api.createSession('employee-a', f.id, entry)).current!;
  await api.work(signal());
  const joined = await api.createSession('employee-b', f.id, entry);
  assert.equal(joined.current?.previewId, previewId);
  assert.equal(joined.current?.status, 'ready');
  const first = (await api.ticket('employee-a', previewId)).url.split('/')[3];
  const second = (await api.ticket('employee-b', previewId)).url.split('/')[3];
  assert.notEqual(first, second);
  const read = (token: string) => api.asset('h5', previewId, token, 'index.html');
  await read(second);
  f.tables.D2cWorkspace[0].teamId = null;
  await assert.rejects(read(second), { reason: 'WORKSPACE_NOT_FOUND' });
  await assert.rejects(api.ticket('employee-b', previewId), { reason: 'WORKSPACE_NOT_FOUND' });
  await read(first);
  assert.equal(f.calls.length, 1);
});

test('仓库会话按最近使用的成功批次恢复预览，复用缓存并保留失败修订', async (t) => {
  const f = await fixture(t);
  const origin = f.instance('origin');
  const local = f.instance('local');
  const member = f.tables.D2cSession[0].createdUserId;
  f.save('first');
  const first = (await origin.createSession(member, f.id, entry)).current!;
  await origin.work(signal());
  f.save('second');
  await origin.createSession(member, f.id, entry);
  await origin.work(signal());
  f.save('first');
  assert.equal(
    (await origin.createSession(member, f.id, entry)).current?.previewId,
    first.previewId,
  );
  assert.equal(f.calls.length, 2);
  f.save('broken');
  const broken = (await origin.createSession(member, f.id, entry)).current!;
  f.failures.add('origin');
  await origin.work(signal());
  const cold = await local.existingSession(member, f.id, entry);
  assert.equal(cold.restorePreviewId, first.previewId);
  assert.equal(cold.lastReady, null);
  assert.equal(cold.current?.status, 'failed');
  const db = JSON.stringify(f.tables.D2cPreview);
  const app = Fastify();
  let actor = member;
  app.decorateRequest('getUser', async () => ({
    userId: actor,
    id: actor,
    name: actor,
    cname: actor,
  }));
  await app.register(previewRoutes, { service: async () => local });
  t.after(() => app.close());
  const restore = (previewId: string) =>
    app.inject({ method: 'POST', url: `/previews/${previewId}/restore`, payload: {} });
  actor = 'outsider';
  assert.equal((await restore(first.previewId)).statusCode, 404);
  actor = member;
  assert.equal((await restore(broken.previewId)).statusCode, 409);
  assert.equal(f.calls.length, 3);
  assert.equal((await restore(first.previewId)).statusCode, 202);
  assert.equal((await published(local, member, first.previewId)).status, 'ready');
  const warm = await restore(first.previewId);
  assert.equal(warm.statusCode, 200);
  assert.equal(warm.json().data.previewId, first.previewId);
  assert.deepEqual(
    f.calls.filter((call) => call.name === 'local').map((call) => call.files[0].content.toString()),
    ['first'],
  );
  const restored = await local.existingSession(member, f.id, entry);
  assert.equal(restored.lastReady?.previewId, first.previewId);
  assert.deepEqual(restored.current, cold.current);
  assert.equal(JSON.stringify(f.tables.D2cPreview), db);
});

test('queued -> DB ready/local miss is read-only and explicit same-preview recovery coalesces', async (t) => {
  const f = await fixture(t);
  const origin = f.instance('origin');
  const local = f.instance('local');
  f.save('original source');
  const first = (await origin.createSession('employee-a', f.id, entry)).current!;
  assert.equal((await local.get('employee-a', first.previewId)).status, 'queued');
  assert.equal((await local.recoverLocal('employee-a', first.previewId)).localRebuild, false);
  assert.equal(f.calls.length, 0);
  await origin.work(signal());
  const database = JSON.stringify(f.tables.D2cPreview);
  for (let i = 0; i < 3; i++) {
    const miss = await local.get('employee-a', first.previewId);
    assert.equal(miss.status, 'queued');
    assert.ok('localRebuildRequired' in miss && miss.localRebuildRequired);
  }
  assert.equal(f.calls.length, 1, 'GET never builds');
  assert.equal(JSON.stringify(f.tables.D2cPreview), database, 'GET never updates the row');
  f.save('new current source');
  const fileReads = t.mock.method(f.mysql.models.D2cFile, 'findAll', async () => {
    assert.fail('recovery must not reread current session files');
  });
  let release!: () => void;
  f.gates.set(
    'local',
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  t.after(() => release());
  const recoveries = await Promise.all(
    Array.from({ length: 4 }, () => local.recoverLocal('employee-a', first.previewId)),
  );
  assert.ok(recoveries.every((r) => r.localRebuild));
  release();
  const ready = await published(local, 'employee-a', first.previewId);
  assert.equal(ready.status, 'ready');
  assert.equal(ready.previewId, first.previewId);
  assert.equal(ready.validatedFileRevision, first.validatedFileRevision);
  assert.equal(f.calls.length, 2, 'concurrent local requests share one execution');
  assert.equal(f.calls[1].files[0].content.toString(), 'original source');
  assert.equal(
    JSON.stringify(f.tables.D2cPreview),
    database,
    'local recovery keeps DB snapshot/state',
  );
  assert.equal(fileReads.mock.callCount(), 0);
});

test('one inspection handles queued -> remote ready/local miss without a second build call', async (t) => {
  const f = await fixture(t);
  const origin = f.instance('origin');
  const local = f.instance('local');
  f.save('original source');
  let creates = 0;
  let recoveries = 0;
  let polls = 0;
  const create = local.createSession.bind(local);
  const recover = local.recoverLocal.bind(local);
  const get = local.get.bind(local);
  local.createSession = async (...args) => {
    creates++;
    return create(...args);
  };
  local.recoverLocal = async (...args) => {
    recoveries++;
    return recover(...args);
  };
  local.get = async (...args) => {
    if (++polls === 1) await origin.work(signal());
    return get(...args);
  };
  const inspection = createPreviewInspection({
    service: local,
    userId: 'employee-a',
    sessionId: f.id,
    signal: signal(),
    assertLease: async () => {},
  });
  t.after(() => inspection.close());
  const result = JSON.parse(await inspection.tools.build(entry));
  assert.equal(result.ok, true);
  assert.equal(result.buildSource, 'local_rebuild');
  assert.equal(creates, 1);
  assert.equal(recoveries, 1);
  assert.ok(polls <= 3, 'does not poll for 125 seconds');
  assert.deepEqual(
    f.calls.map((r) => r.name),
    ['origin', 'local'],
  );
});

test('本机重建超时自动重新执行一次，合并并发请求且仍使用冻结源码', async (t) => {
  const f = await fixture(t);
  const origin = f.instance('origin');
  const local = f.instance('local');
  f.save('original');
  const id = (await origin.createSession('employee-a', f.id, entry)).current!.previewId;
  await origin.work(signal());
  const db = JSON.stringify(f.tables.D2cPreview);
  const timeout = new AbortController();
  const actual = AbortSignal.timeout;
  const deadlines: number[] = [];
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    deadlines.push(ms);
    return deadlines.length === 1 ? timeout.signal : actual(ms);
  });
  let release!: () => void;
  f.gates.set(
    'local',
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  t.after(() => release());
  await local.createSession('employee-a', f.id, entry);
  for (let i = 0; i < 100 && f.calls.length < 2; i++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(f.calls.length, 2);
  f.save('changed');
  await Promise.all([local.recoverLocal('employee-a', id), local.recoverLocal('employee-a', id)]);
  timeout.abort();
  release();
  assert.equal((await published(local, 'employee-a', id)).status, 'ready');
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[2].files[0].content.toString(), 'original');
  assert.equal(f.signals[2].aborted, false);
  assert.equal(deadlines[0], 120000);
  assert.ok(deadlines[1] > 0 && deadlines[1] <= 30000);
  assert.equal(JSON.stringify(f.tables.D2cPreview), db);
  assert.equal(f.reports[0].reason, 'PREVIEW_REBUILD_RETRY');
});

test('构建器连续超时保留超时诊断，冷却期不重复恢复，仍允许手动刷新', async (t) => {
  const f = await fixture(t);
  const origin = f.instance('origin');
  const local = f.instance('local');
  f.save('source');
  const id = (await origin.createSession('employee-a', f.id, entry)).current!.previewId;
  await origin.work(signal());
  f.timeouts.set('local', 2);
  await local.createSession('employee-a', f.id, entry);
  const failed = await published(local, 'employee-a', id);
  assert.equal(failed.error?.code, 'BUILD_TIMEOUT');
  assert.equal(failed.recoveryAvailable, false);
  assert.equal(failed.error?.message.match(/刷新/g)?.length, 1);
  assert.equal((await local.recoverLocal('employee-a', id)).localRebuild, false);
  assert.equal((await local.createSession('employee-a', f.id, entry)).current?.status, 'failed');
  assert.equal(f.calls.length, 3);
  assert.equal((await origin.get('employee-a', id)).status, 'ready');
  await local.createSession('employee-a', f.id, entry, true);
  assert.equal((await published(local, 'employee-a', id)).status, 'ready');
});

test('local failure retains cooldown and the one-recovery policy without changing remote ready', async (t) => {
  const f = await fixture(t);
  const origin = f.instance('origin');
  const local = f.instance('local');
  f.save('source');
  const id = (await origin.createSession('employee-a', f.id, entry)).current!.previewId;
  await origin.work(signal());
  f.failures.add('local');
  await local.recoverLocal('employee-a', id);
  const failed = await published(local, 'employee-a', id);
  assert.equal(failed.status, 'failed');
  assert.ok('retryAt' in failed && failed.retryAt > Date.now());
  assert.equal(failed.recoveryAvailable, true);
  for (let i = 0; i < 3; i++) await local.get('employee-a', id);
  assert.equal(f.calls.length, 2);
  await local.recoverLocal('employee-a', id);
  const exhausted = await published(local, 'employee-a', id);
  assert.equal(exhausted.recoveryAvailable, false);
  assert.equal((await local.recoverLocal('employee-a', id)).localRebuild, false);
  assert.equal(f.calls.length, 3);
  await assert.rejects(local.ticket('employee-a', id), /30 秒/);
  assert.equal((await origin.get('employee-a', id)).status, 'ready');
});

const pendingRow = {
  previewId: 'preview-one',
  versionId: null,
  target: 'h5' as const,
  entryPath: entry,
  fileRevision: 3,
  validatedFileRevision: 3,
  status: 'queued',
  error: null,
};
const state = (row = pendingRow) => ({
  current: row,
  lastReady: null,
  entries: [entry],
  fileRevision: 3,
});

test(
  'repeated miss flags recover once, keep the pinned preview and report local_rebuild',
  { timeout: 15000 },
  async (t) => {
    let creates = 0,
      recoveries = 0,
      polls = 0;
    const api = {
      createSession: async () => {
        creates++;
        return state();
      },
      get: async () =>
        ++polls < 4
          ? { ...pendingRow, localRebuildRequired: true }
          : { ...pendingRow, status: 'ready' },
      recoverLocal: async (_eid: string, id: string) => {
        recoveries++;
        assert.equal(id, pendingRow.previewId);
        return { current: { ...pendingRow, localRebuildRequired: true }, localRebuild: true };
      },
    } as unknown as PreviewService;
    const inspection = createPreviewInspection({
      service: api,
      userId: 'employee',
      sessionId: 'session',
      signal: signal(),
      assertLease: async () => {},
    });
    t.after(() => inspection.close());
    const built = inspection.tools.build(entry);
    const result = JSON.parse(await built);
    assert.equal(result.ok, true);
    assert.equal(result.buildSource, 'local_rebuild');
    assert.equal(creates, 1);
    assert.equal(recoveries, 1);
    assert.equal(result.preview.validatedFileRevision, 3);
  },
);

test(
  'a failed explicit recovery returns its real diagnostic instead of polling or retrying',
  { timeout: 15000 },
  async (t) => {
    let recoveries = 0;
    const api = {
      createSession: async () => state(),
      get: async () => ({ ...pendingRow, localRebuildRequired: true }),
      recoverLocal: async () => {
        recoveries++;
        return {
          current: {
            ...pendingRow,
            status: 'failed',
            error: { code: 'BUILD_FAILED' },
            retryAt: 30000,
            recoveryAvailable: false,
          },
          localRebuild: false,
        };
      },
    } as unknown as PreviewService;
    const inspection = createPreviewInspection({
      service: api,
      userId: 'employee',
      sessionId: 'session',
      signal: signal(),
      assertLease: async () => {},
    });
    t.after(() => inspection.close());
    const built = inspection.tools.build(entry);
    const result = JSON.parse(await built);
    assert.equal(result.status, 'failed');
    assert.equal(result.diagnostic.code, 'BUILD_FAILED');
    assert.equal(result.retryAt, 30000);
    assert.equal(recoveries, 1);
  },
);

test(
  'cancelled or lost-lease polling cannot start a local recovery',
  { timeout: 15000 },
  async () => {
    for (const mode of ['cancel', 'lease']) {
      const controller = new AbortController();
      const leaseError = new Error('lease lost');
      let lost = false;
      let recoveries = 0;
      const api = {
        createSession: async () => state(),
        get: async () => {
          if (mode === 'cancel') controller.abort();
          else lost = true;
          return { ...pendingRow, localRebuildRequired: true };
        },
        recoverLocal: async () => {
          recoveries++;
          assert.fail('recovery after cancellation/lease loss');
        },
      } as unknown as PreviewService;
      const inspection = createPreviewInspection({
        service: api,
        userId: 'employee',
        sessionId: 'session',
        signal: controller.signal,
        assertLease: async () => {
          if (lost) throw leaseError;
        },
      });
      try {
        await assert.rejects(inspection.tools.build(entry), (error: unknown) =>
          mode === 'lease' ? error === leaseError : (error as Error).name === 'AbortError',
        );
        assert.equal(recoveries, 0);
      } finally {
        await inspection.close();
      }
    }
  },
);

test('capture reports CSS viewport while leaving image dimensions and assertions unchanged', async (t) => {
  let captures = 0;
  const api = {
    createSession: async () => state({ ...pendingRow, status: 'ready' }),
    captureInputs: async () => ({
      files: [],
      records: [],
      target: 'h5',
      entryPath: entry,
      fileRevision: 3,
    }),
  } as unknown as PreviewService;
  const inspection = createPreviewInspection({
    service: api,
    userId: 'employee',
    sessionId: 'session',
    signal: signal(),
    assertLease: async () => {},
    capture: async (args) => {
      captures++;
      assert.equal(args.width, 375);
      assert.equal(args.inspection?.layoutChecks?.[0].width, 750);
      return {
        image: Buffer.from('image'),
        mimeType: 'image/png',
        width: 750,
        height: 1800,
        errors: [],
        missingAssets: [],
        truncated: false,
      };
    },
  });
  t.after(() => inspection.close());
  const result = JSON.parse(
    await inspection.tools.inspect(entry, { layoutChecks: [{ selector: '#box', width: 750 }] }),
  );
  assert.deepEqual(result.viewport, { width: 375, unit: 'css_px' });
  assert.equal(result.width, 750);
  assert.equal(result.height, 1800);
  assert.equal(captures, 1);
});

test('按预览编号恢复中断，多个窗口只入队一次，第二次中断保留手动重试', async (t) => {
  const f = await fixture(t);
  const api = f.instance('worker');
  f.save('first');
  const id = (await api.createSession('employee-a', f.id, entry)).current!.previewId;
  const retry = (interrupted = id) => api.createSession('employee-a', f.id, entry, { interrupted });
  await api.work(AbortSignal.abort());
  const failed = (await api.existingSession('employee-a', f.id, entry)).current!;
  assert.equal(failed.error?.code, 'BUILD_INTERRUPTED');
  assert.equal(failed.recoveryAvailable, true);
  assert.equal(f.timings.at(-1)?.outcome, 'BUILD_INTERRUPTED');
  assert.equal((await retry('stale')).current?.status, 'failed');
  const attempts = await Promise.all([retry(), retry()]);
  assert.ok(
    attempts.every(
      (result) => result.current?.previewId === id && result.current.status === 'queued',
    ),
  );
  assert.equal(f.tables.D2cPreview.length, 1);
  f.interruptions.add('worker');
  await api.work(signal());
  assert.equal((await retry()).current?.recoveryAvailable, false);
  assert.equal((await api.existingSession('employee-a', f.id, entry)).current?.status, 'failed');
  f.interruptions.clear();
  await api.createSession('employee-a', f.id, entry, true);
  await api.work(signal());
  assert.equal((await api.get('employee-a', id)).status, 'ready');
  assert.equal(f.timings.at(-1)?.outcome, 'ready');
});

test('迟到的恢复请求不能重试其他错误、创建新修订或替换新队列', async (t) => {
  const f = await fixture(t);
  const api = f.instance('worker');
  f.save('broken');
  f.failures.add('worker');
  const id = (await api.createSession('employee-a', f.id, entry)).current!.previewId;
  await api.work(signal());
  const retry = () => api.createSession('employee-a', f.id, entry, { interrupted: id });
  assert.equal((await retry()).current?.status, 'failed');
  f.save('next');
  assert.equal((await retry()).current, null);
  assert.equal(f.tables.D2cPreview.length, 1);
  const next = await api.createSession('employee-a', f.id, entry);
  assert.notEqual(next.current?.previewId, id);
  assert.equal((await retry()).current?.previewId, next.current?.previewId);
  assert.equal(f.tables.D2cPreview.length, 2);
});

test('本机缓存重建中断可以恢复一次，数据库成功批次保持不变', async (t) => {
  const f = await fixture(t);
  const origin = f.instance('origin'),
    local = f.instance('local');
  f.save('first');
  const id = (await origin.createSession('employee-a', f.id, entry)).current!.previewId;
  await origin.work(signal());
  const before = JSON.stringify(f.tables.D2cPreview);
  f.interruptions.add('local');
  const retry = (interrupted: string) =>
    local.createSession('employee-a', f.id, entry, { interrupted });
  await retry(id);
  assert.equal(f.calls.length, 1);
  await local.createSession('employee-a', f.id, entry);
  assert.equal((await published(local, 'employee-a', id)).error?.code, 'BUILD_INTERRUPTED');
  await retry('stale');
  assert.equal(f.calls.length, 2);
  await retry(id);
  assert.equal((await published(local, 'employee-a', id)).recoveryAvailable, false);
  await retry(id);
  assert.equal(f.calls.length, 3);
  assert.equal(JSON.stringify(f.tables.D2cPreview), before);
});

test('临时续租故障可继续，连续两次失败中断，明确失权不得覆盖新执行者', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await fixture(t);
  const api = f.instance('worker');
  for (const mode of ['once', 'twice', 'lost']) {
    f.save(mode);
    const id = (await api.createSession('employee-a', f.id, entry)).current!.previewId;
    let release!: () => void;
    f.gates.set(
      'worker',
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const previous = f.calls.length;
    const work = api.work(signal());
    for (let i = 0; i < 100 && f.calls.length === previous; i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    if (f.calls.length === previous) {
      release();
      await work;
      assert.fail('未进入编译阶段');
    }
    const row = f.tables.D2cPreview.find((item) => item.previewId === id)!;
    for (let i = 0; i < (mode === 'twice' ? 2 : 1); i++) {
      if (mode === 'lost') row.leaseOwner = 'next-worker';
      else f.failNext('D2cPreview', (values) => !!values.leaseExpiresAt);
      t.mock.timers.tick(30000);
      await new Promise((resolve) => setImmediate(resolve));
    }
    release();
    await work;
    const current = await api.get('employee-a', id);
    if (mode === 'once') {
      assert.equal(current.status, 'ready');
      assert.equal(f.timings.at(-1)?.heartbeatMisses, 1);
    } else if (mode === 'twice') {
      assert.equal(current.error?.code, 'BUILD_INTERRUPTED');
      assert.equal(f.reports.at(-1)?.details?.interruption, 'heartbeat_failed');
    } else {
      assert.equal(current.status, 'building');
      assert.equal(f.reports.at(-1)?.details?.interruption, 'lease_lost');
    }
  }
});

test('启动时结算已过期租约，仅当前中断批次可恢复', async (t) => {
  const f = await fixture(t);
  const api = f.instance('restarted');
  f.save('initial');
  const id = (await api.createSession('employee-a', f.id, entry)).current!.previewId;
  Object.assign(f.tables.D2cPreview[0], {
    status: 'building',
    leaseOwner: 'stopped',
    leaseExpiresAt: new Date(0),
  });
  assert.equal(await api.work(signal()), false);
  const failed = await api.get('employee-a', id);
  assert.equal(failed.error?.code, 'BUILD_INTERRUPTED');
  assert.equal(failed.recoveryAvailable, true);
  assert.equal(f.calls.length, 0);
  await api.createSession('employee-a', f.id, entry, { interrupted: id });
  await api.work(signal());
  assert.equal((await api.get('employee-a', id)).status, 'ready');
  assert.equal(f.calls.length, 1);
});
