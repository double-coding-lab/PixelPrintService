import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';
import Fastify, { type FastifyRequest } from 'fastify';
import { messageFixture } from './helpers/messages';
import { createVersionCaptureService } from '../src/functions/d2c/version/capture';
import { createGalleryService } from '../src/functions/d2c/version/gallery';
import { FIRST_GENERATION_REQUEST_ID } from '../src/functions/d2c/version/firstGeneration';
import type { PreviewService } from '../src/functions/d2c/preview/service';
import type { PreviewCaptureResult } from '../src/functions/d2c/preview/capture';
import type { StorageFileClient } from '../src/hooks/tools/storage';
import versionRoutes from '../src/functions/d2c/version';
import type { VersionService } from '../src/functions/d2c/version/service';

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

/** 有 CRC、完整像素及压缩块的 PNG；不是只伪造图片头。 */
function png() {
  function chunk(type: string, data: Buffer) {
    const block = Buffer.alloc(data.length + 12);
    block.writeUInt32BE(data.length);
    block.write(type, 4);
    data.copy(block, 8);
    let crc = 0xffffffff;
    for (const byte of block.subarray(4, -4)) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    block.writeUInt32BE((crc ^ 0xffffffff) >>> 0, block.length - 4);
    return block;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(375);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc(375 * 4 + 1))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 两个服务实例共享串行事务模型；事务替身核验锁序，不冒充真实 MySQL 集群。 */
async function fixture() {
  const f = await messageFixture();
  const source = 'export default () => <main>frozen</main>';
  const path = 'pages/fixed/index.tsx';
  const file = {
    versionId: 'version-a',
    path,
    pathHash: sha(path),
    kind: 'source',
    content: source,
    objectLocator: null,
    size: Buffer.byteLength(source),
    sha256: sha(source),
  };
  f.tables.D2cVersionFile.push(file);
  const version = {
    id: '1',
    name: '暂存版本',
    createdAt: new Date('2026-12-14T03:30:00Z'),
    versionId: 'version-a',
    sessionId: f.id,
    workspaceId: 'workspace-a',
    status: 'ready',
    archiveObject: { fixed: true },
    sourceFileRevision: 7,
    target: 'h5',
    configSnapshot: { config: { output: 'frozen' }, runtimeCapture: { status: 'pending' } },
    manifestHash: sha(JSON.stringify([[path, file.kind, file.size, file.sha256]])),
  };
  f.tables.D2cVersion.push(version);
  const preview = {
    previewId: 'fixed-preview',
    versionId: version.versionId,
    sessionId: null,
    status: 'ready',
    fileRevision: 7,
    target: 'h5',
    entryPath: path,
    manifestHash: version.manifestHash,
    configSnapshot: structuredClone(version.configSnapshot),
  };
  f.tables.D2cPreview.push(preview);
  const dist = [
    {
      path: 'index.html',
      mimeType: 'text/html',
      content: Buffer.from(
        '<body style="margin:0;background:rgb(20,40,60)"><div style="height:900px">frozen</div></body>',
      ),
    },
  ];
  const objects = new Map<string, Buffer>();
  let uploads = 0,
    renders = 0,
    creates = 0,
    reads = 0,
    time = 1_700_000_000_000;
  let image: PreviewCaptureResult = {
    image: png(),
    mimeType: 'image/png',
    width: 375,
    height: 1,
    errors: [],
    missingAssets: [],
    truncated: false,
  };
  let onRender = async () => {};
  let onUpload = async () => {};
  const binary: Pick<StorageFileClient, 'uploadFile' | 'downloadFile'> = {
    async uploadFile(input) {
      assert.equal(input.webpRequired, true);
      assert.equal(input.contentType, 'image/png');
      uploads++;
      await onUpload();
      const fileName = randomUUID();
      const content = Buffer.from(input.content);
      objects.set(fileName, content);
      return {
        provider: 'local',
        fileName,
        url: 'https://example.invalid/' + fileName,
        size: content.length,
        sha256: sha(content),
        mimeType: 'image/png',
      };
    },
    async downloadFile(locator) {
      reads++;
      return Buffer.from(objects.get((locator as { fileName: string }).fileName)!);
    },
  };
  const service = {
    async create(userId: string, versionId: string, entry: string) {
      assert.deepEqual([userId, versionId, entry], ['employee-a', 'version-a', path]);
      creates++;
      return preview;
    },
    async get() {
      return preview;
    },
    async captureInputs() {
      return { files: dist, records: [], target: 'h5', entryPath: path, fileRevision: 7 };
    },
  } as unknown as PreviewService;
  const options = {
    previews: async () => service,
    binary: () => binary,
    clock: () => time,
    notify: f.notifications.publish,
    capture: async (
      input: Parameters<
        NonNullable<Parameters<typeof createVersionCaptureService>[1]['capture']>
      >[0],
    ) => {
      renders++;
      assert.equal(input.width, 375);
      assert.equal(input.files, dist);
      await onRender();
      return image;
    },
  };
  const capture = () => createVersionCaptureService(f.mysql, options);
  return {
    ...f,
    version,
    preview,
    file,
    options,
    binary,
    dist,
    objects,
    capture,
    run: (signal?: AbortSignal) => capture().capture('employee-a', f.id, 'version-a', signal),
    state: () => f.tables.D2cVersion[0]?.configSnapshot.runtimeCapture,
    counts: () => ({ uploads, renders, creates, reads }),
    render: (fn: () => Promise<void>) => {
      onRender = fn;
    },
    upload: (fn: () => Promise<void>) => {
      onUpload = fn;
    },
    image: (value: PreviewCaptureResult) => {
      image = value;
    },
    advance: (ms: number) => {
      time += ms;
    },
  };
}

test('固定版本截图不读取最新会话源码；深拷贝持久 JSON，公开投影不泄露定位', async () => {
  const f = await fixture();
  const original = f.version.configSnapshot;
  f.tables.D2cFile.push({ sessionId: f.id, content: 'latest must not be read' });
  f.tables.D2cSession[0].fileRevision = 999;
  await f.run();
  assert.equal(f.state().status, 'ready');
  assert.equal(f.state().entryPath, f.file.path);
  assert.equal(f.state().sourceFileRevision, 7);
  assert.equal(original.runtimeCapture.status, 'pending');
  assert.deepEqual(f.tables.D2cVersion[0].configSnapshot.config, { output: 'frozen' });
  assert.ok(f.tables.D2cTimeline.some((row) => row.kind === 'version_changed'));
  const gallery = createGalleryService(f.mysql, () => f.binary);
  const detail = await gallery.get('employee-a', 'version-a');
  assert.equal(detail.coverUrl, '/api/d2c/versions/version-a/capture');
  assert.equal(detail.coverKind, 'runtime');
  assert.equal(detail.captureStatus, 'ready');
  assert.doesNotMatch(JSON.stringify(detail), /objectLocator|example.invalid|leaseUntil|attemptId/);
  assert.deepEqual((await gallery.capture('employee-a', 'version-a')).content, png());
  await f.run();
  assert.equal(f.counts().uploads, 1);
});

test('两个实例 SQL 领取只上传一张；失效旧持有者不能覆盖新领取', async () => {
  const f = await fixture();
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.render(async () => {
    entered();
    await blocked;
  });
  const first = f.run();
  await started;
  await f.capture().capture('employee-a', f.id, 'version-a');
  assert.equal(f.counts().renders, 1);
  release();
  await first;
  assert.equal(f.counts().uploads, 1);
  const g = await fixture();
  let unlock!: () => void, enter!: () => void;
  const begun = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    unlock = resolve;
  });
  g.render(async () => {
    enter();
    await wait;
  });
  const old = g.run();
  await begun;
  g.advance(211_000);
  g.render(async () => {});
  await g.run();
  const published = structuredClone(g.state());
  unlock();
  await old;
  assert.deepEqual(g.state(), published);
  assert.equal(g.counts().uploads, 1);
});

test('运行失败保存固定原因不伪造封面；构建、截图与上传错误不改变 ready 版本', async () => {
  for (const failure of ['render', 'upload', 'build', 'manifest']) {
    const f = await fixture();
    if (failure === 'render')
      f.render(async () => {
        throw new Error('https://secret.example/token');
      });
    if (failure === 'upload')
      f.upload(async () => {
        throw new Error('private-key');
      });
    if (failure === 'build') f.preview.status = 'failed';
    if (failure === 'manifest') f.file.sha256 = 'a'.repeat(64);
    await f.run();
    assert.equal(f.state().status, 'failed');
    assert.match(f.state().reason, /^CAPTURE_[A-Z_]+$/);
    assert.doesNotMatch(JSON.stringify(f.state()), /secret|private|https/);
    assert.equal(f.tables.D2cVersion[0].status, 'ready');
    const gallery = createGalleryService(f.mysql, () => f.binary);
    await assert.rejects(gallery.capture('employee-a', 'version-a'), {
      reason: 'VERSION_CAPTURE_NOT_FOUND',
    });
  }
});

test('删除、迁移和撤权后不发布截图；失效快照不接受新内容', async () => {
  for (const kind of ['delete', 'revoke', 'migrate', 'snapshot', 'files']) {
    const f = await fixture();
    f.upload(async () => {
      if (kind === 'delete') f.tables.D2cVersion.length = 0;
      if (kind === 'revoke') f.tables.D2cWorkspace[0].createdUserId = 'other';
      if (kind === 'migrate') f.tables.D2cSession[0].workspaceId = 'workspace-b';
      if (kind === 'snapshot') f.tables.D2cVersion[0].configSnapshot.config.output = 'changed';
      if (kind === 'files') f.tables.D2cVersionFile[0].sha256 = 'b'.repeat(64);
    });
    await f.run();
    assert.notEqual(f.state()?.status, 'ready', kind);
  }
});

test('受控封面读取复查自动版本权限、图片 SHA 和类型，路由返回安全 PNG header', async () => {
  const f = await fixture();
  await f.run();
  f.tables.D2cVersion[0].clientRequestId = FIRST_GENERATION_REQUEST_ID;
  const gallery = createGalleryService(f.mysql, () => f.binary);
  await assert.rejects(gallery.capture('employee-b', 'version-a'), { statusCode: 404 });
  const app = Fastify();
  app.decorateRequest(
    'getUser',
    async () => ({ userId: 'employee-a' }) as Awaited<ReturnType<FastifyRequest['getUser']>>,
  );
  await app.register(versionRoutes, {
    prefix: '/api/d2c',
    service: async () => ({ gallery }) as VersionService,
  });
  const result = await app.inject('/api/d2c/versions/version-a/capture');
  assert.equal(result.statusCode, 200, result.body);
  assert.match(result.headers['content-type']!, /image\/png/);
  assert.equal(result.headers['cache-control'], 'private, no-store');
  assert.equal(result.headers['x-content-type-options'], 'nosniff');
  assert.match(String(result.headers['content-security-policy']), /sandbox/);
  await app.close();
  f.objects.set(f.state().objectLocator.fileName, Buffer.from('not png'));
  await assert.rejects(gallery.capture('employee-a', 'version-a'), {
    reason: 'VERSION_CAPTURE_INVALID',
  });
});

test('真实本地 Chromium 对冻结 dist 截图并持久保存实际渲染 PNG', async () => {
  const f = await fixture();
  delete (f.options as Partial<typeof f.options>).capture;
  await f.run();
  assert.equal(f.state().status, 'ready', JSON.stringify(f.state()));
  assert.equal(f.state().width, 375);
  assert.ok(f.state().height >= 900);
  const result = await createGalleryService(f.mysql, () => f.binary).capture(
    'employee-a',
    'version-a',
  );
  const blocks: Buffer[] = [];
  for (let offset = 8; offset < result.content.length; ) {
    const size = result.content.readUInt32BE(offset);
    if (result.content.toString('ascii', offset + 4, offset + 8) === 'IDAT')
      blocks.push(result.content.subarray(offset + 8, offset + 8 + size));
    offset += size + 12;
  }
  assert.deepEqual([...inflateSync(Buffer.concat(blocks)).subarray(1, 4)], [20, 40, 60]);
});

test('取消、有歧义入口、非版本 preview 和损坏图片明确失败；失败不变成版本失败', async () => {
  for (const kind of ['cancel', 'entry', 'preview', 'image']) {
    const f = await fixture();
    const controller = new AbortController();
    if (kind === 'cancel') controller.abort();
    if (kind === 'entry') {
      const extra = {
        ...f.file,
        path: 'pages/other/index.tsx',
        pathHash: sha('pages/other/index.tsx'),
      };
      f.tables.D2cVersionFile.push(extra);
      const list = [f.file, extra].sort((a, b) => (a.path < b.path ? -1 : 1));
      f.tables.D2cVersion[0].manifestHash = sha(
        JSON.stringify(list.map((file) => [file.path, file.kind, file.size, file.sha256])),
      );
    }
    if (kind === 'preview') f.preview.sessionId = f.id as unknown as null;
    if (kind === 'image')
      f.image({
        image: Buffer.from('not PNG'),
        width: 375,
        height: 1,
        mimeType: 'image/png',
        errors: [],
        missingAssets: [],
        truncated: false,
      });
    await f.run(controller.signal);
    assert.equal(f.state().status, 'failed', kind);
    assert.equal(f.tables.D2cVersion[0].status, 'ready');
    assert.equal(f.counts().uploads, 0);
  }
});

test('图库源码通过 canonical 引用水合，不复制或改写冻结文件正文', async () => {
  const f = await fixture();
  const source = f.file.content;
  const canonical = { ...f.file, versionId: 'canonical' };
  f.tables.D2cVersion.push({ versionId: 'canonical', sessionId: f.id, target: 'h5' });
  f.tables.D2cVersionFile.push(canonical);
  f.tables.D2cVersionFile[0].content = null;
  f.tables.D2cVersionFile[0].contentRef = null;
  f.tables.D2cVersion[0].configSnapshot.fileReferences = { [f.file.pathHash]: 'canonical' };
  const gallery = createGalleryService(f.mysql, () => f.binary);
  const result = await gallery.file('employee-a', 'version-a', f.file.pathHash);
  assert.equal(result.content, source);
  assert.equal(f.tables.D2cVersionFile[0].content, null);
  assert.equal(f.tables.D2cVersionFile[0].contentRef, null);
  assert.equal(f.tables.D2cVersionFile.length, 2);
});

test('用户续期不污染截图输入指纹，后台截图不主动touch期限', async () => {
  const f = await fixture();
  f.tables.D2cVersion[0].configSnapshot.retention = { permanent: true, lastUsedAt: 123 };
  f.render(async () => {
    f.tables.D2cVersion[0].configSnapshot.retention = { permanent: true, lastUsedAt: 456 };
  });
  await f.run();
  assert.equal(f.state().status, 'ready');
  assert.equal(f.tables.D2cVersion[0].configSnapshot.retention.lastUsedAt, 456);
});
