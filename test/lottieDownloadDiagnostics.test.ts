import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import dns from 'node:dns';
import { createServer } from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';
import test from 'node:test';
import Fastify from 'fastify';
import { sessionStore } from './helpers/sessionStore';
import { createSessionService } from '../src/functions/d2c/session/service';
import { createFileService } from '../src/functions/d2c/files/service';
import lottieRoutes from '../src/functions/d2c/lottie/routes';
import {
  downloadLottieResource,
  type LottieDownloadFailure,
  type LottieDownloadReporter,
} from '../src/functions/d2c/lottie/download';
import { prepareLottieModule } from '../src/functions/d2c/lottie/import';
import { SessionError } from '../src/functions/d2c/session/access';

test('远程动画和图片的下载失败按实际请求主机诊断，不泄露签名和上游正文', async (t) => {
  const calls: LottieDownloadFailure[] = [];
  const source = 'https://origin.example.org/private/animation.json?signature=private-value';
  const storage = { uploadFile: async () => assert.fail('下载失败时不应上传') };
  const options = { onDownloadFailure: (event: LottieDownloadFailure) => calls.push(event) };
  let simulateDnsFailure = false;
  const mock = t.mock.method(https, 'request', (url: URL, _options: unknown, reply: Function) => {
    const request = new EventEmitter();
    return Object.assign(request, {
      end() {
        if (simulateDnsFailure) {
          request.emit('error', Object.assign(new Error(source), { code: 'ENOTFOUND' }));
          return;
        }
        const redirect = url.hostname === 'origin.example.org';
        reply(
          Object.assign(Readable.from(['private upstream response']), {
            statusCode: redirect ? 302 : 403,
            headers: redirect ? { location: 'https://edge.example.org/private?key=secret' } : {},
          }),
        );
      },
    });
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  const rejected = (e: unknown) =>
    e instanceof SessionError &&
    e.reason === 'LOTTIE_DOWNLOAD_FAILED' &&
    !e.message.includes('private');
  await assert.rejects(prepareLottieModule({ url: source }, storage, options), rejected);
  simulateDnsFailure = true;
  const animation = {
    fr: 25,
    w: 100,
    h: 100,
    ip: 0,
    op: 50,
    layers: [],
    assets: [{ id: 'pic', p: 'https://img.example.org/private.png?key=secret' }],
  };
  await assert.rejects(
    prepareLottieModule(
      {
        fileName: 'local.json',
        fileBase64: Buffer.from(JSON.stringify(animation)).toString('base64'),
      },
      storage,
      options,
    ),
    rejected,
  );
  assert.deepEqual(
    calls.map(({ elapsedMs, ...fields }) => {
      assert.ok(Number.isInteger(elapsedMs) && elapsedMs >= 0);
      return fields;
    }),
    [
      { stage: 'animation', host: 'edge.example.org', httpStatus: 403, errorCode: 'HTTP_STATUS' },
      { stage: 'image', host: 'img.example.org', errorCode: 'ENOTFOUND' },
    ],
  );
});

test('会话导入接口记录会话标识，即使日志投递异常也保留原始下载错误', async (t) => {
  const store = sessionStore();
  const session = await createSessionService(store.mysql).create('employee-a', 'workspace-a', {
    name: '诊断',
    target: 'h5',
  });
  const app = Fastify();
  t.after(() => app.close());
  app.decorateRequest(
    'getUser',
    async () =>
      ({ userId: 'employee-a' }) as Awaited<
        ReturnType<import('fastify').FastifyRequest['getUser']>
      >,
  );
  const failures: Parameters<LottieDownloadReporter>[0][] = [];
  await app.register(lottieRoutes, {
    files: createFileService(store.mysql, () => ({ textFileBytes: 20000, filesPerSession: 20 })),
    uploadLimit: () => 1024 * 1024,
    storage: () => ({ uploadFile: async () => assert.fail('下载失败时不应上传') }),
    reportLottieDownload(event) {
      failures.push(event);
      throw new Error('logger offline');
    },
  });
  const transport = t.mock.method(https, 'request', () => {
    throw Object.assign(new Error('private transport detail'), { code: 'ETIMEDOUT' });
  });
  syncBuiltinESMExports();
  t.after(() => {
    transport.mock.restore();
    syncBuiltinESMExports();
  });
  const result = await app.inject({
    method: 'POST',
    url: '/sessions/' + session.sessionId + '/lottie-import',
    payload: { expectedRevision: 0, url: 'https://example.org/file.json?signature=value' },
  });
  assert.equal(result.statusCode, 422);
  assert.match(result.body, /下载动画或图片失败/);
  assert.doesNotMatch(result.body, /private|signature|ETIMEDOUT|logger offline/);
  assert.equal(failures.length, 1);
  assert.deepEqual(failures[0], {
    stage: 'animation',
    host: 'example.org',
    elapsedMs: failures[0].elapsedMs,
    errorCode: 'ETIMEDOUT',
    sessionId: session.sessionId,
  });
});

test('仅已通过公网 DNS 校验的指定 CDN 连接超时可重试代理', async (t) => {
  const attempts: string[] = [];
  const proxy = createServer();
  proxy.on('connect', (req, socket) => {
    attempts.push(req.url ?? '');
    socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const address = proxy.address();
  assert.ok(address && typeof address !== 'string');
  const proxyUrl = 'http://127.0.0.1:' + address.port;
  let ip = '127.0.0.1';
  let code = 'ETIMEDOUT';
  const lookup = t.mock.method(dns, 'lookup', (_: string, _options: unknown, done: Function) =>
    done(null, [{ address: ip, family: 4 }]),
  );
  const request = t.mock.method(https, 'request', (url: URL, options: { lookup: Function }) => {
    const req = new EventEmitter();
    return Object.assign(req, {
      end() {
        options.lookup(url.hostname, {}, (error: Error | null) =>
          req.emit('error', error ?? Object.assign(new Error(), { code })),
        );
      },
    });
  });
  syncBuiltinESMExports();
  t.after(() => {
    lookup.mock.restore();
    request.mock.restore();
    syncBuiltinESMExports();
    proxy.close();
  });
  const download = (host: string) =>
    downloadLottieResource('https://' + host + '/a.json', 1024, undefined, undefined, proxyUrl);
  const cdn = 'images3.c-ctrip.com';
  await assert.rejects(download(cdn), { reason: 'LOTTIE_REMOTE_URL' });
  ip = '8.8.8.8';
  await assert.rejects(download('unrelated.example.org'), { reason: 'LOTTIE_DOWNLOAD_FAILED' });
  code = 'CERT_HAS_EXPIRED';
  await assert.rejects(download(cdn), { reason: 'LOTTIE_DOWNLOAD_FAILED' });
  assert.deepEqual(attempts, []);
  code = 'ETIMEDOUT';
  await assert.rejects(download(cdn), { reason: 'LOTTIE_DOWNLOAD_FAILED' });
  assert.deepEqual(attempts, [cdn + ':443']);
});
