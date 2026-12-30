import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import Fastify, { type FastifyRequest } from 'fastify';
import { build } from 'esbuild';
import type { LogData } from '../src/hooks/tools/logging';
import frontendErrorRoutes from '../src/functions/d2c/frontendErrors';

const endpoint = '/api/d2c/frontend-errors';
const headers = { 'x-requested-with': 'PixelPrint', cookie: 'user=fixture' };
function fixture(t: TestContext) {
  const app = Fastify();
  t.after(() => app.close());
  const logs: LogData[] = [];
  const log = (data: LogData, request?: FastifyRequest) => {
    assert.ok(request?.id);
    logs.push(data);
  };
  app.decorate('logging', Object.assign(log, { info: log, warn: log, error: log }));
  app.decorateRequest('getUser', async function (this: FastifyRequest) {
    return (this.headers.cookie === headers.cookie ? { userId: 'test-userId' } : {}) as Awaited<
      ReturnType<FastifyRequest['getUser']>
    >;
  });
  app.register(frontendErrorRoutes, { prefix: '/api/d2c' });
  return { app, logs };
}

test('前端异常上报只接受同源登录请求和限定诊断字段，按用户限流', async (t) => {
  const { app, logs } = fixture(t);
  const base = {
    eventId: 'test-error',
    pageId: 'test-page',
    kind: 'render',
    scope: 'root',
    cause: 'TypeError',
    frames: [],
    components: [],
    route: 'workbench',
    elapsedMs: 50,
    online: true,
    visible: true,
  };
  const send = async (payload: object, extra: Record<string, string> = {}) =>
    (
      await app.inject({
        url: endpoint,
        method: 'POST',
        headers: { ...headers, ...extra },
        payload,
      })
    ).statusCode;
  assert.equal(await send(base, { cookie: '' }), 401);
  assert.equal(await send(base, { 'sec-fetch-site': 'cross-site' }), 403);
  assert.equal(await send(base, { 'x-requested-with': '' }), 403);
  assert.equal(await send({ ...base, userId: 'fake' }), 400);
  assert.equal(await send({ ...base, cause: 'ticket=secret' }), 400);
  assert.equal(await send({ ...base, frames: ['https://example.org/view?token=private'] }), 400);
  assert.equal(await send({ ...base, asset: 'a'.repeat(9000) }), 413);
  assert.equal(logs.length, 0);
  t.mock.timers.enable({ apis: ['Date'], now: 60000 });
  for (let i = 0; i < 20; i++) assert.equal(await send(base), 204);
  assert.equal(await send(base), 429);
  assert.equal(logs.length, 20);
  assert.equal(logs[0].title, 'PixelPrint.FrontendError');
  assert.equal(logs[0].addInfo?.userId, 'test-userId');
  t.mock.timers.tick(60000);
  assert.equal(await send(base), 204);
});

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = fileURLToPath(
  new URL('../preview-browser/node_modules/playwright-core/index.mjs', import.meta.url),
);
test(
  '浏览器启动失败只刷新一次，React 局部重试，持续空白恢复及 结构化日志 关联',
  {
    skip:
      process.env.PIXELPRINT_BROWSER_TESTS !== '1' ||
      !existsSync(chrome) ||
      !existsSync(playwright),
    timeout: 60000,
  },
  async (t) => {
    const { app, logs } = fixture(t);
    const { chromium } = await import(pathToFileURL(playwright).href);
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(9000);
    const guard = await build({
      entryPoints: ['web/src/pageGuard.ts'],
      bundle: true,
      write: false,
      minify: true,
    });
    const bundle = await build({
      stdin: {
        contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import PageBoundary from './web/src/components/PageBoundary';
    window.crash=true;
    function Example(){if(window.crash)throw new TypeError("Cannot read properties of undefined (reading 'map')");return <p>已恢复</p>;}
    createRoot(document.getElementById('root')).render(<PageBoundary scope="root"><header>导航</header><PageBoundary scope="workspace"><Example/></PageBoundary></PageBoundary>);
    `,
        resolveDir: process.cwd(),
        loader: 'tsx',
      },
      jsx: 'automatic',
      bundle: true,
      write: false,
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    let mode = 'missing';
    let loads = 0;
    const session = '642c56e4-a259-4d6e-a9f2-31529f68de28';
    const url =
      'http://localhost/workbench/dc4c0705-232b-4735-8e50-b1a0c532a6ad/sessions/' +
      session +
      '?ticket=secret';
    const statuses: number[] = [];
    await page.route('**/*', async (route: any) => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      if (path === endpoint) {
        const result = await app.inject({
          url: endpoint,
          method: 'POST',
          headers: { ...req.headers(), cookie: headers.cookie },
          payload: req.postData(),
        });
        statuses.push(result.statusCode);
        return route.fulfill({ status: result.statusCode });
      }
      if (path === '/assets/index-test.js') {
        loads++;
        if (mode === 'missing') return route.fulfill({ status: 404 });
        return route.fulfill({
          contentType: 'application/javascript',
          body: mode === 'empty' ? '' : bundle.outputFiles[0].text,
        });
      }
      if (path.startsWith('/workbench/'))
        return route.fulfill({
          contentType: 'text/html',
          body:
            '<!doctype html><head><script>' +
            guard.outputFiles[0].text +
            '</script><script type="module" src="/assets/index-test.js?token=secret"></script></head><body><div id="root">加载中</div></body>',
        });
      return route.fulfill({ status: 404 });
    });
    await page.goto(url, { waitUntil: 'commit' });
    await page.waitForSelector('#pp-page-recovery');
    await page.waitForTimeout(500);
    assert.equal(loads, 2);
    assert.ok(
      logs.some((log) => log.addInfo?.kind === 'entry' && log.addInfo.asset === 'index-test.js'),
    );
    mode = 'ready';
    await page.getByRole('button', { name: '重新加载' }).click();
    await page.getByText('导航').waitFor();
    await page.getByText(/故障编号/).waitFor();
    const id = (await page.getByText(/故障编号/).innerText()).split(' ').pop();
    await page.evaluate('window.crash=false');
    await page.getByText('重试', { exact: true }).click();
    await page.getByText('已恢复').waitFor();
    await page.evaluate("for(let i=0;i<3;i++)void Promise.reject(new Error('ticket=secret'))");
    await page.waitForTimeout(350);
    const caught = logs.find((log) => log.addInfo?.eventId === id)?.addInfo;
    assert.equal(caught?.scope, 'workspace');
    assert.equal(caught?.sessionId, session);
    assert.match(String(caught?.frames), /index-test.js:\d+:\d+/);
    assert.match(String(caught?.components), /Example/);
    assert.match(String(caught?.cause), /reading 'map'/);
    assert.equal(logs.filter((log) => log.addInfo?.kind === 'rejection').length, 1);
    assert.equal(loads, 3);
    assert.ok(caught?.pageId);
    assert.equal(
      logs.find((log) => log.addInfo?.kind === 'rejection')?.addInfo?.pageId,
      caught.pageId,
    );
    await page.evaluate(
      "window.dispatchEvent(new Event('vite:preloadError'));setTimeout(()=>{throw new RangeError('private-text')},0)",
    );
    await page.waitForTimeout(250);
    assert.ok(logs.some((log) => log.addInfo?.kind === 'chunk'));
    assert.ok(
      logs.some((log) => log.addInfo?.kind === 'runtime' && log.addInfo.cause === 'RangeError'),
    );
    assert.equal(await page.getByText('已恢复').isVisible(), true);
    await page.evaluate("document.querySelector('#root').replaceChildren()");
    await page.waitForSelector('#pp-page-recovery');
    await page.evaluate("document.querySelector('#root').textContent='ok'");
    await page.waitForSelector('#pp-page-recovery', { state: 'detached' });
    assert.ok(logs.some((log) => log.addInfo?.kind === 'empty_root'));
    mode = 'empty';
    await page.clock.install();
    await page.reload();
    await page.clock.runFor(22000);
    await page.waitForSelector('#pp-page-recovery');
    await page.waitForTimeout(200);
    assert.ok(logs.some((log) => log.addInfo?.kind === 'startup_timeout'));
    assert.doesNotMatch(JSON.stringify(logs), /secret|ticket|token|private-text/i);
    assert.deepEqual([...new Set(statuses)], [204]);
  },
);
