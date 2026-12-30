import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { zipSync, strToU8 } from 'fflate';
import { parseArchive } from '../src/functions/d2c/files/archive';
import type { AttachmentBinary } from '../src/functions/d2c/session/attachments';
import Fastify from 'fastify';
import fileRoutes from '../src/functions/d2c/files';
import { createFileService } from '../src/functions/d2c/files/service';
import { createSessionService } from '../src/functions/d2c/session/service';
import { sessionStore } from './helpers/sessionStore';

function archive(files: Record<string, Uint8Array>) {
  return { fileName: '样例.zip', base64: Buffer.from(zipSync(files)).toString('base64') };
}
test('ZIP 通过会话权限与文件修订校验，导入 JSON、源码副本及图片只推进一次修订', async (t) => {
  const { mysql: db, tables } = sessionStore();
  const actor = 'employee-a';
  const session = await createSessionService(db).create(actor, 'workspace-a', {
    name: '上传',
    target: 'h5',
  });
  const sessionId = session.sessionId!;
  const files = createFileService(db, () => ({
    textFileBytes: 2 * 1024 * 1024,
    filesPerSession: 10,
  }));
  const app = Fastify();
  t.after(() => app.close());
  app.decorateRequest(
    'getUser',
    async () =>
      ({ userId: actor }) as Awaited<ReturnType<import('fastify').FastifyRequest['getUser']>>,
  );

  Object.assign(tables.D2cSession[0], { id: '1', createdAt: new Date() });
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  let uploads = 0;
  const storage = () =>
    ({
      async uploadFile({ content }: { content: Buffer }) {
        assert.deepEqual(content, png);
        uploads++;
        return {
          url: 'https://example.org/asset.png',
          mimeType: 'image/png',
          size: png.length,
          sha256: createHash('sha256').update(content).digest('hex'),
        };
      },
    }) as unknown as AttachmentBinary;
  const uploadLimit = () => 10 * 1024 * 1024;
  app.register(fileRoutes, {
    prefix: '/api/d2c',
    service: files,
    archive: { storage, uploadLimit },
  });
  const payload = {
    ...archive({
      '组件/config.json': strToU8('{"a":42}'),
      '组件/main.tsx': strToU8('export default 42;'),
      '组件/image.png': png,
      'other.bin': png,
      '.env': strToU8('X=1'),
    }),
    baseFileRevision: (await files.list(actor, sessionId)).fileRevision,
  };
  await assert.rejects(files.importArchive('other', sessionId, payload, storage, uploadLimit()));
  assert.equal(uploads, 0);
  const result = await app.inject({
    method: 'POST',
    url: '/api/d2c/sessions/' + sessionId + '/files/archive',
    payload,
  });
  assert.equal(result.statusCode, 200, result.body);
  const { data } = result.json();
  assert.equal(data.fileRevision, payload.baseFileRevision + 1);
  assert.equal(data.count, 3);
  assert.equal(uploads, 1);
  const list = await files.list(actor, sessionId);
  assert.equal(list.files.length, 3);
  for (const [name, content] of [
    ['config.json', '{"a":42}'],
    ['main.tsx.txt', 'export default 42;'],
  ]) {
    const item = list.files.find((f) => f.path === data.path + '/组件/' + name);
    assert.ok(item?.fileId);
    assert.equal((await files.get(actor, sessionId, item.fileId)).content, content);
  }
  assert.ok(list.files.some((f) => f.kind === 'asset' && f.path?.endsWith('/image.png')));
  await assert.rejects(
    files.importArchive(actor, sessionId, payload, storage, uploadLimit()),
    /已更新/,
  );
  assert.equal(uploads, 1);
  tables.D2cSession[0].activeRunId = 'busy';
  await assert.rejects(
    files.importArchive(
      actor,
      sessionId,
      { ...payload, baseFileRevision: data.fileRevision },
      storage,
      uploadLimit(),
    ),
    /结束当前任务/,
  );
});
test('ZIP 拒绝越界路径、空包、伪造图片、错误 JSON、过大文本及过多文件', () => {
  const parse = (entries: Record<string, Uint8Array>) =>
    parseArchive(archive(entries), 128, 1024 * 1024);
  for (const entries of [
    { 'a.txt': strToU8('x'), 'a.txt/page.ts': strToU8('x') },
    { 'b.json/page.ts': strToU8('x'), 'b.json': strToU8('{}') },
    { '../a.ts': strToU8('x') },
    { 'bad.json': strToU8('{') },
    { 'test.png': strToU8('not a picture') },
    { 'src.js': new Uint8Array(129) },
    { 'random.bin': new Uint8Array(5) },
    Object.fromEntries(Array.from({ length: 129 }, (_, i) => [i + '.js', strToU8('x')])),
  ]) {
    assert.throws(() => parse(entries as Record<string, Uint8Array>));
  }
  assert.throws(() => parseArchive({ fileName: 'x.zip', base64: 'YWJj' }, 128, 1024));
});
