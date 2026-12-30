import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import Fastify from 'fastify';
import { createFileService } from '../src/functions/d2c/files/service';
import { createSessionService } from '../src/functions/d2c/session/service';
import { SessionError } from '../src/functions/d2c/session/access';
import { imageRuntimePath } from '../src/functions/d2c/lottie/nativeLoader';
import lottieRoutes from '../src/functions/d2c/lottie/routes';
import { lottieSourcePath } from '../src/functions/d2c/lottie/import';
import { remoteUrl } from '../src/functions/d2c/lottie/download';
import { isLottieArchiveKey } from '../src/shared/lottieArchive';
import { sessionStore } from './helpers/sessionStore';

const animation = { v: '5.9.6', w: 72, h: 72, ip: 0, op: 48, fr: 24, layers: [] };
const payload = {
  fileName: 'fire.json',
  fileBase64: Buffer.from(JSON.stringify(animation)).toString('base64'),
  expectedRevision: 0,
};

test('导入后持久 JSON 与模块一致，拒绝过期修订、越权及失败覆盖', async (t) => {
  const store = sessionStore();
  const session = await createSessionService(store.mysql).create('employee-a', 'workspace-a', {
    name: '动画',
    target: 'h5',
  });
  const files = createFileService(store.mysql, () => ({
    textFileBytes: 20000,
    filesPerSession: 20,
  }));
  let actor = 'employee-a';
  const app = Fastify();
  t.after(() => app.close());
  app.decorateRequest(
    'getUser',
    async () =>
      ({ userId: actor }) as Awaited<ReturnType<import('fastify').FastifyRequest['getUser']>>,
  );
  app.setErrorHandler((error, _request, reply) => {
    reply
      .code(error instanceof SessionError ? error.statusCode : 500)
      .send({ error: String(error) });
  });
  let uploads = 0;
  let interrupt: (() => Promise<void>) | undefined;
  let failUpload = false;
  await app.register(lottieRoutes, {
    files,
    uploadLimit: () => 1024 * 1024,
    storage: () => ({
      async uploadFile(input) {
        uploads++;
        assert.equal(input.contentType, 'application/json');
        assert.deepEqual(JSON.parse(Buffer.from(input.content).toString()), animation);
        assert.equal(
          input.fileName,
          'lottie-permanent/' + createHash('sha256').update(input.content).digest('hex') + '.json',
        );
        assert.ok(input.publicFile);
        if (failUpload) throw new Error('unavailable');
        await interrupt?.();
        return {
          url: 'https://cdn.example.com/lottie-permanent/animation.json',
          fileName: input.fileName,
        };
      },
    }),
  });
  const id = session.sessionId!;
  const send = (expectedRevision: number) =>
    app.inject({
      method: 'POST',
      url: '/sessions/' + id + '/lottie-import',
      payload: { ...payload, expectedRevision },
    });
  actor = 'employee-b';
  assert.equal((await send(0)).statusCode, 404);
  assert.equal(uploads, 0);
  actor = 'employee-a';
  const result = await send(0);
  assert.equal(result.statusCode, 200, result.body);
  const saved = result.json().data;
  assert.equal(saved.path, 'lottie/fire.js');
  assert.equal(saved.imageCount, 0);
  assert.equal(saved.fileRevision, 1);
  assert.equal(saved.archiveUrl, 'https://cdn.example.com/lottie-permanent/animation.json');
  const savedFile = (await files.list(actor, id)).files.find((row) => row.path === saved.path)!;
  const storedModule = await files.get(actor, id, savedFile.fileId!);
  assert.equal(
    storedModule.content,
    '// Lottie JSON: ' + saved.archiveUrl + '\nexport default ' + JSON.stringify(animation) + ';\n',
  );
  assert.equal((await send(0)).statusCode, 409);
  assert.equal(uploads, 1);
  failUpload = true;
  assert.equal((await send(1)).statusCode, 503);
  assert.equal((await files.list(actor, id)).fileRevision, 1);
  failUpload = false;
  interrupt = async () => {
    await files.create(actor, id, {
      baseFileRevision: 1,
      path: 'other.js',
      content: 'export default 1;',
    });
  };
  assert.equal((await send(1)).statusCode, 409);
  const fileList = await files.list(actor, id);
  assert.equal(fileList.fileRevision, 2);
  assert.equal(fileList.files.find((row) => row.path === 'lottie/fire.js')?.revision, 1);
  interrupt = undefined;
  assert.equal((await send(2)).json().data.fileRevision, 3);
});

test('远程输入仅接受公开 HTTP(S)，持久归档以完整目录段隔离回收', () => {
  for (const value of [
    'file:///tmp/animation',
    'http://127.0.0.1/a',
    'https://[::1]/a',
    'https://[::ffff:127.0.0.1]/',
    'https://test:password@example.com/a',
  ]) {
    assert.throws(() => remoteUrl(value), /公网/);
  }
  assert.equal(remoteUrl('https://cdn.example.com/path/a.json').pathname, '/path/a.json');
  assert.ok(isLottieArchiveKey('7/channel/lottie-permanent/sample.json'));
  assert.equal(isLottieArchiveKey('7/channel/lottie-permanent-old/sample.json'), false);
});

test('导入前拒绝无法预览与跨平台保留的模块名，支持覆盖默认名称', () => {
  for (const name of ['_ppImages', 'preview', 'vite.js', 'webpack-demo', 'CON']) {
    assert.throws(() => lottieSourcePath({ ...payload, name }), /更换模块名称/);
  }
  assert.equal(
    lottieSourcePath({ ...payload, fileName: 'CON.js', name: '抽奖' }),
    'lottie/抽奖.js',
  );
});

const webp = 'UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAEAdQy5LVrXCBiOh/AAA=';

for (const target of ['h5', 'rn'] as const) {
  test(target + ' 手动导入复用公共模块，WebP 原图另存 PNG，冲突不覆盖', async (t) => {
    const store = sessionStore();
    const session = await createSessionService(store.mysql).create('employee-a', 'workspace-a', {
      name: '共享',
      target,
    });
    const id = session.sessionId!;
    const files = createFileService(store.mysql, () => ({
      textFileBytes: 20000,
      filesPerSession: 10,
    }));
    const app = Fastify();
    t.after(() => app.close());
    app.decorateRequest(
      'getUser',
      async () =>
        ({ userId: 'employee-a' }) as Awaited<
          ReturnType<import('fastify').FastifyRequest['getUser']>
        >,
    );
    app.setErrorHandler((error, _request, reply) =>
      reply
        .code(error instanceof SessionError ? error.statusCode : 500)
        .send({ error: String(error) }),
    );
    const formats: string[] = [];
    await lottieRoutes(app, {
      files,
      uploadLimit: () => 20000,
      storage: () => ({
        uploadFile: async ({ fileName, contentType, content }) => {
          formats.push(contentType);
          if (contentType === 'image/png')
            assert.equal(Buffer.from(content).toString('hex', 0, 8), '89504e470d0a1a0a');
          return { fileName, url: 'https://cdn.example.org/' + fileName };
        },
      }),
    });
    const send = (name: string, expectedRevision: number) =>
      app.inject({
        method: 'POST',
        url: '/sessions/' + id + '/lottie-import',
        payload: {
          name,
          expectedRevision,
          fileName: 'a.json',
          fileBase64: Buffer.from(
            JSON.stringify({
              ...animation,
              assets: ['one', 'two'].map((id) => ({ id, p: 'data:image/webp;base64,' + webp })),
            }),
          ).toString('base64'),
        },
      });
    const first = await send('demo', 0);
    assert.equal(first.statusCode, 200, first.body);
    assert.deepEqual(formats, ['image/png', 'image/webp', 'application/json']);
    assert.equal(first.json().data.fileRevision, 2);
    const second = await send('more', 2);
    assert.equal(second.statusCode, 200, second.body);
    const list = await files.list('employee-a', id);
    assert.equal(list.fileRevision, 3);
    assert.equal(list.files.length, 3);
    const helper = list.files.find((f) => f.path === imageRuntimePath)!;
    const runtime = await files.get('employee-a', id, helper.fileId!);
    assert.equal(runtime.content.includes('loadLottieForNative'), target !== 'h5');
    const source = await files.get(
      'employee-a',
      id,
      list.files.find((f) => f.path === 'lottie/demo.js')!.fileId!,
    );
    assert.doesNotMatch(source.content, /function |data:image/);
    assert.match(source.content, /\.png"/);
    assert.match(source.content, /\.webp"/);
    await files.update('employee-a', id, helper.fileId!, 1, 'export default 0;');
    assert.equal((await send('third', 4)).statusCode, 409);
    assert.equal((await files.list('employee-a', id)).fileRevision, 4);
  });
}
