import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createEditService, type EditDraft } from '../src/functions/d2c/edit/service';
import type { EditRecord, EditStore, EditTicket } from '../src/functions/d2c/edit/store';
import { createFileService } from '../src/functions/d2c/files/service';
import { createPreviewCache } from '../src/functions/d2c/preview/cache';
import type { runPreviewBuild } from '../src/functions/d2c/preview/runner';
import { createEditAssetCache } from '../src/functions/d2c/edit/assetCache';
import { StorageError } from '../src/hooks/tools/storage';
import { messageFixture } from './helpers/messages';

const eid = 'employee-a';
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
/** 仅用于离线业务事务测试的 Redis 替身；生产 factory/Lua 另由真实 Redis contract 验证。 */
function redisFixture() {
  const records = new Map<string, EditRecord>();
  const indices = new Map<string, string>();
  const tickets = new Map<string, EditTicket>();
  const store: EditStore = {
    async load(id) {
      const record = records.get(id);
      if (record && Date.parse(record.expiresAt) > Date.now()) return structuredClone(record);
      records.delete(id);
      return null;
    },
    async locate(id) {
      return indices.get(id) ?? null;
    },
    async index(id, sessionId) {
      indices.set(id, sessionId);
    },
    async cas(id, previous, next) {
      const current = records.get(id) ?? null;
      if (JSON.stringify(current) !== JSON.stringify(previous)) return false;
      if (!next) records.delete(id);
      else if (Date.parse(next.expiresAt) <= Date.now()) return false;
      else records.set(id, structuredClone(next));
      return true;
    },
    async ticket(id, value) {
      tickets.set(id, structuredClone(value));
    },
    async readTicket(id) {
      return structuredClone(tickets.get(id) ?? null);
    },
  };
  return { store, records, tickets };
}
/** 默认构建替身保留输入文本于输出，用以核对冻结输入及旧票据的不可变性。 */
const build: typeof runPreviewBuild = async (input) => [
  {
    path: 'index.html',
    mimeType: 'text/html; charset=utf-8',
    content: Buffer.from(input.files.map((file) => file.content.toString()).join('\n')),
  },
  { path: 'assets/app.js', mimeType: 'text/javascript', content: Buffer.from('ok') },
];

async function fixture(
  t: test.TestContext,
  run: typeof runPreviewBuild = build,
  overrides: Partial<Parameters<typeof createEditService>[1]> = {},
) {
  const f = await messageFixture();
  const redis = redisFixture();
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'edit-tests-')));
  const cache = createPreviewCache(root, { ttlMs: 7200000 });
  const notices: Array<[string, number | undefined]> = [];
  const downloads: unknown[] = [];
  const stable = createFileService(f.mysql, () => f.runtime.d2c.limits);
  await stable.create(eid, f.id, { path: 'src/App.tsx', content: 'original', baseFileRevision: 0 });
  await stable.create(eid, f.id, {
    path: 'src/style.scss',
    content: 'old-style',
    baseFileRevision: 1,
  });
  const service = createEditService(f.mysql, {
    store: redis.store,
    binary: () => ({
      async downloadFile(value) {
        downloads.push(structuredClone(value));
        return Buffer.from('asset');
      },
    }),
    readLimits: () => f.runtime.d2c.limits,
    run,
    cache,
    notify: (sessionId, seq) => {
      notices.push([sessionId, seq]);
    },
    ...overrides,
  });
  t.after(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true });
  });
  return { ...f, ...redis, cache, service, stable, notices, downloads, root };
}
/** 等待后台状态变化，不把固定延时当作构建完成证据。 */
async function ready(
  f: Awaited<ReturnType<typeof fixture>>,
  editId: string,
  owner = eid,
): Promise<EditDraft> {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const draft = await f.service.get(owner, f.id, editId);
    if (draft.preview.status !== 'building') return draft;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('build did not settle');
}
function token(draft: EditDraft) {
  return draft.preview.url!.split('/')[3];
}
function expectReason(reason: string) {
  return (error: unknown) => error instanceof SessionError && error.reason === reason;
}

function missingImageInputCache() {
  const saved = new Map<string, { path: string; content: Buffer; mimeType: string }>();
  const cache = createEditAssetCache({
    read: async (key) => {
      const value = saved.get(key);
      if (!value) throw new Error('cache miss');
      return { content: Buffer.from(value.content), mimeType: value.mimeType };
    },
    write: async (key, values) => {
      saved.set(key, values[0]);
    },
    cleanup: async () => undefined,
  });
  return { cache, saved };
}

/** Stable binary metadata matches the bytes that would have been uploaded. */
function addEditBinary(
  f: Awaited<ReturnType<typeof fixture>>,
  relative: string,
  kind: 'asset' | 'attachment' = 'asset',
  content = 'asset',
) {
  f.tables.D2cFile.push({
    fileId: relative,
    sessionId: f.id,
    path: relative,
    pathHash: hash(relative),
    kind,
    content: null,
    objectLocator: { fileName: relative },
    size: Buffer.byteLength(content),
    sha256: hash(content),
    revision: 1,
  });
}

test('在线编辑跳过可信图片404，缓存路径同样生效；日志失败不阻断且不改源码或生成占位图', async (t) => {
  for (const cached of [false, true])
    for (const logging of ['ok', 'throw', 'reject']) {
      await t.test(`${cached ? 'cache' : 'direct'}/${logging}`, async (t) => {
        const inputCache = missingImageInputCache();
        const reports: Record<string, unknown>[] = [];
        const downloads: string[] = [];
        const inputs: Parameters<typeof runPreviewBuild>[0][] = [];
        const f = await fixture(
          t,
          async (input) => {
            inputs.push(input);
            return build(input);
          },
          {
            ...(cached ? { assetCache: inputCache.cache } : {}),
            binary: () => ({
              downloadFile: async (value, options) => {
                assert.ok(options?.signal instanceof AbortSignal);
                const fileName = (value as { fileName: string }).fileName;
                downloads.push(fileName);
                if (fileName === 'static/gone.png')
                  throw new StorageError('download', 'NOT_FOUND', 404);
                return Buffer.from('asset');
              },
            }),
            report: (details) => {
              reports.push(details);
              if (logging === 'throw') throw new Error('private logging failure');
              if (logging === 'reject') return Promise.reject(new Error('private logging failure'));
            },
          },
        );
        const source =
          "import image from '../static/gone.png'; export default () => <img src={image} />;";
        const row = f.tables.D2cFile.find((file) => file.path === 'src/App.tsx')!;
        Object.assign(row, {
          content: source,
          size: Buffer.byteLength(source),
          sha256: hash(source),
        });
        addEditBinary(f, 'static/gone.png', 'asset', 'lost-image');
        addEditBinary(f, 'static/ready.png');
        const before = structuredClone(f.tables);
        const draft = await f.service.create(eid, f.id);
        assert.equal((await ready(f, draft.editId)).preview.status, 'ready');
        assert.equal(inputs.length, 1);
        assert.deepEqual(inputs[0].files.map((file) => file.path).sort(), [
          'src/App.tsx',
          'src/style.scss',
          'static/ready.png',
        ]);
        assert.equal(
          inputs[0].files.find((file) => file.path === 'src/App.tsx')!.content.toString(),
          source,
        );
        assert.deepEqual(f.tables, before);
        assert.equal(reports.length, 1);
        assert.equal(reports[0].phase, 'input');
        assert.equal(reports[0].reason, 'PREVIEW_IMAGE_MISSING');
        assert.equal(reports[0].artifactPath, 'static/gone.png');
        assert.doesNotMatch(JSON.stringify(reports), /private|objectLocator/);
        await f.service.save(eid, f.id, draft.editId, {
          baseRevision: 1,
          files: [{ path: 'src/style.scss', content: 'new-style' }],
        });
        assert.equal((await ready(f, draft.editId)).preview.status, 'ready');
        assert.equal(downloads.filter((file) => file === 'static/gone.png').length, 2);
        assert.equal(
          downloads.filter((file) => file === 'static/ready.png').length,
          cached ? 1 : 2,
        );
        assert.equal(inputCache.saved.size, cached ? 1 : 0);
      });
    }
});

test('在线编辑不吞权限、网络、字体、附件404或真实字节损坏，含assetCache路径', async (t) => {
  const cases = [
    {
      name: 'permission',
      path: 'static/a.png',
      error: new StorageError('download', 'ACCESS_DENIED', 403),
    },
    {
      name: 'upstream',
      path: 'static/a.png',
      error: new StorageError('download', 'UNAVAILABLE', 503),
    },
    { name: 'network', path: 'static/a.png', error: new Error('private network error') },
    { name: 'font', path: 'static/a.woff2', error: new StorageError('download', 'NOT_FOUND', 404) },
    {
      name: 'attachment',
      path: 'static/a.png',
      kind: 'attachment' as const,
      error: new StorageError('download', 'NOT_FOUND', 404),
    },
    {
      name: 'untrusted404',
      path: 'static/a.png',
      error: Object.assign(new Error('missing'), { statusCode: 404 }),
    },
    {
      name: 'upload404',
      path: 'static/a.png',
      error: new StorageError('upload', 'NOT_FOUND', 404),
    },
    { name: 'corrupt-bytes', path: 'static/a.png', bytes: Buffer.from('wrong') },
  ];
  for (const cached of [false, true])
    for (const scenario of cases) {
      await t.test(`${cached ? 'cache' : 'direct'}/${scenario.name}`, async (t) => {
        let builds = 0;
        const reports: Record<string, unknown>[] = [];
        const f = await fixture(
          t,
          async (input) => {
            builds++;
            return build(input);
          },
          {
            ...(cached ? { assetCache: missingImageInputCache().cache } : {}),
            binary: () => ({
              downloadFile: async () => {
                if (scenario.error) throw scenario.error;
                return scenario.bytes!;
              },
            }),
            report: (details) => {
              reports.push(details);
            },
          },
        );
        addEditBinary(f, scenario.path, scenario.kind ?? 'asset');
        const draft = await f.service.create(eid, f.id);
        const failed = await ready(f, draft.editId);
        assert.equal(failed.preview.status, 'failed');
        assert.equal(builds, 0);
        assert.equal(reports.length, 1);
        assert.equal(reports[0].phase, 'input');
        assert.notEqual(reports[0].reason, 'PREVIEW_IMAGE_MISSING');
        assert.equal(reports[0].artifactPath, scenario.path);
      });
    }
});

test('在线编辑取消发生在图片404返回前时仍中止，不能降级为缺图继续构建', async (t) => {
  for (const cached of [false, true])
    await t.test(cached ? 'cache' : 'direct', async (t) => {
      let started!: () => void, finish!: () => void;
      const downloading = new Promise<void>((resolve) => {
        started = resolve;
      });
      const release = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let builds = 0;
      const reports: Record<string, unknown>[] = [];
      const f = await fixture(
        t,
        async (input) => {
          builds++;
          return build(input);
        },
        {
          ...(cached ? { assetCache: missingImageInputCache().cache } : {}),
          binary: () => ({
            downloadFile: async (_value, options) => {
              started();
              await release;
              assert.equal(options?.signal?.aborted, true);
              throw new StorageError('download', 'NOT_FOUND', 404);
            },
          }),
          report: (details) => {
            reports.push(details);
          },
        },
      );
      addEditBinary(f, 'static/gone.png');
      await f.service.create(eid, f.id);
      await downloading;
      const closing = f.service.close();
      finish();
      await closing;
      assert.equal(builds, 0);
      assert.deepEqual(reports, []);
      assert.equal(f.records.get(f.id)?.preview.status, 'failed');
    });
});

test('保存可在同一次响应取得已发布修订的预览票据', async (t) => {
  const f = await fixture(t);
  const draft = await f.service.create(eid, f.id);
  await ready(f, draft.editId);
  const result = await f.service.save(
    eid,
    f.id,
    draft.editId,
    { baseRevision: 1, files: [{ path: 'src/App.tsx', content: 'updated' }] },
    true,
  );
  assert.equal(result.revision, 2);
  assert.equal(result.preview.status, 'ready');
  assert.ok(result.preview.url);
  assert.equal((await f.service.get(eid, f.id, draft.editId)).preview.status, 'ready');
});
