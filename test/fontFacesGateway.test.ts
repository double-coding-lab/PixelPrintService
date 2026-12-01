import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { installPreview } from '../src/functions/d2c/preview/runtime';
import type { PreviewService } from '../src/functions/d2c/preview/service';

test('preview gateway restricts configured font origins without relaxing script or connection isolation', async (t) => {
  for (const [faces, wanted] of [
    [[], []],
    [
      [{ family: 'Configured', weight: 400, src: 'https://font.example/regular.woff2' }],
      ['https://font.example'],
    ],
  ] as const) {
    const app = Fastify();
    t.after(() => app.close());
    const settings = { get: () => ({ d2c: { fontFaces: faces } }) };
    Object.defineProperty(app, 'qconfig', { value: settings });
    Object.defineProperty(app, 'runtimeConfig', { value: settings });
    installPreview(app, {
      service: {
        asset: async () => ({ content: Buffer.from('<html></html>'), mimeType: 'text/html' }),
      } as unknown as PreviewService,
      worker: false,
    });
    const response = await app.inject({ url: '/H5_Preview/preview/ticket/index.html' });
    assert.equal(response.statusCode, 200, response.body);
    const directives = new Map(
      String(response.headers['content-security-policy'])
        .split(';')
        .map((part) => {
          const [key, ...values] = part.trim().split(/\s+/);
          return [key, values];
        }),
    );
    assert.deepEqual(directives.get('font-src'), [
      'http://localhost/H5_Preview/preview/ticket/',
      'data:',
      ...wanted,
    ]);
    assert.deepEqual(directives.get('connect-src'), ["'none'"]);
    assert.deepEqual(directives.get('sandbox'), ['allow-scripts']);
    assert.doesNotMatch(directives.get('script-src')!.join(' '), /font.example|unsafe-eval|\*/);
  }
});
