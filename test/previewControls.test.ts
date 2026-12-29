import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { injectPreviewInspector } from '../src/functions/d2c/preview/inspector';
import SessionPreviewPanel from '../web/src/workspace/SessionPreviewPanel';

test('预览尚未就绪时不给诊断插槽传递窗口，隐藏页签卸载插槽', () => {
  const props = {
    sessionId: 'one',
    previewRevision: 0,
    renderDiagnostics(frame: HTMLIFrameElement | null) {
      assert.equal(frame, null);
      return createElement('button', { disabled: true }, '诊断插槽');
    },
  };
  for (const active of [true, false]) {
    const html = renderToStaticMarkup(createElement(SessionPreviewPanel, { ...props, active }));
    assert.equal(html.includes('诊断插槽'), active);
  }
});

const chrome = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/chromium',
].find((value): value is string => !!value && existsSync(value));
const playwright = fileURLToPath(
  new URL('../preview-browser/node_modules/playwright-core/index.mjs', import.meta.url),
);

test(
  '同票据重置只替换当前沙箱，审查重连，旋转及全屏分栏保持页面',
  {
    skip: !chrome || !existsSync(playwright) || process.env.PIXELPRINT_BROWSER_TESTS !== '1',
    timeout: 45000,
  },
  async (t) => {
    const { chromium } = await import(pathToFileURL(playwright).href);
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1120, height: 830 } });
    page.setDefaultTimeout(6000);
    const bundle = await build({
      stdin: {
        resolveDir: process.cwd(),
        loader: 'tsx',
        contents: `
      import React from 'react';
      import {createRoot} from 'react-dom/client';
      import Session from './web/src/workspace/SessionPreviewPanel';
      import Version from './web/src/workspace/PreviewPanel';
      import './web/src/workspace/previewPanel.css';
      import './web/src/workspace/phonePreview.css';
      import './web/src/workspace/previewInspector.css';
      import './web/src/theme.css';
      const files=[{kind:'source',path:'App.tsx',fileId:'app',revision:1}];
      const diagnostics=frame=><button className="ant-btn" disabled={!frame}>诊断</button>;
      createRoot(document.querySelector('main')).render(<>
        <section id="session" className="wb-detail"><Session active sessionId="one" previewRevision={0}
          repositoryChat={{mount:()=>{}}} renderDiagnostics={diagnostics} files={files}/></section>
        <section id="version"><Version versionId="two" target="h5"
          renderDiagnostics={diagnostics} files={files}/></section>
      </>);`,
      },
      write: false,
      bundle: true,
      outfile: 'app.js',
      platform: 'browser',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    const requests: string[] = [];
    await page.route('**/*', async (route: any) => {
      const request = route.request();
      const { origin, pathname } = new URL(request.url());
      if (pathname === '/')
        return route.fulfill({
          contentType: 'text/html',
          body: '<link rel="stylesheet" href="/app.css"><style>.session-preview{height:580px}.icon{width:16px;height:16px}</style><main></main><script src="/app.js"></script>',
        });
      if (pathname.startsWith('/app.'))
        return route.fulfill({
          contentType: pathname.endsWith('js') ? 'text/javascript' : 'text/css',
          body: bundle.outputFiles.find((file) => file.path.endsWith(pathname))!.text,
        });
      if (pathname.startsWith('/H5_Preview/'))
        return route.fulfill({
          contentType: 'text/html',
          body: injectPreviewInspector(Buffer.from('<h1>Inspect</h1>'), origin, 'fixture'),
        });
      if (!pathname.startsWith('/api/')) return route.abort();
      requests.push(request.method() + ' ' + pathname);
      const session = pathname.includes('/sessions/');
      const current = {
        previewId: session ? 's' : 'v',
        versionId: session ? null : 'two',
        entryPath: 'App.tsx',
        status: 'ready',
        target: 'h5',
        fileRevision: 1,
      };
      const data = pathname.endsWith('/ticket')
        ? {
            url: '/H5_Preview/' + pathname.split('/').at(-2) + '/fixed/index.html',
            expiresAt: new Date(Date.now() + 300000).toISOString(),
          }
        : session
          ? { current, entries: ['App.tsx'], fileRevision: 1 }
          : current;
      return route.fulfill({ json: { success: true, data } });
    });
    await page.goto('http://127.0.0.1/');
    const session = page.locator('#session');
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await page.waitForFunction(
      () =>
        document.querySelectorAll('.preview-diagnostics-slot button:not(:disabled)').length === 2,
    );
    assert.ok(
      await session
        .getByRole('button', { name: '诊断' })
        .evaluate((el: HTMLElement) => parseFloat(getComputedStyle(el).fontSize) > 0),
    );
    await page.evaluate(async () => {
      localStorage.setItem('workspace', 'keep');
      sessionStorage.setItem('draft', 'keep');
      document.cookie = 'fixture=keep';
      await caches.open('unrelated');
      document.querySelectorAll('iframe').forEach((frame) => (frame.dataset.original = 'yes'));
    });
    requests.length = 0;
    await session.getByRole('button', { name: '审查元素' }).click();
    assert.equal(await session.getByRole('button', { name: '诊断' }).isDisabled(), true);
    await session.getByRole('button', { name: '预览设置' }).click();
    await button('切换横屏').click();
    await page.waitForFunction(
      () => document.querySelector('#session iframe')?.clientWidth === 844,
    );
    assert.equal(await session.locator('iframe').getAttribute('data-original'), 'yes');
    await button('重置当前预览').click();
    const frame = session.locator('iframe[title="当前会话浏览器预览"]');
    await frame.waitFor();
    assert.equal(await frame.getAttribute('data-original'), null);
    assert.equal(await frame.getAttribute('sandbox'), 'allow-scripts');
    assert.equal(await page.locator('#version iframe').getAttribute('data-original'), 'yes');
    assert.deepEqual(requests, ['POST /api/d2c/previews/s/ticket']);
    await session.frameLocator('iframe').locator('h1').click();
    await page.locator('.preview-inspector.is-pinned').waitFor();
    await session.getByRole('button', { name: '退出审查' }).click();
    assert.equal(await session.getByRole('button', { name: '诊断' }).isDisabled(), false);
    await frame.evaluate((el: HTMLElement) => (el.dataset.kept = 'yes'));
    await session.getByRole('button', { name: '全屏预览' }).click();
    await button('对话').click();
    const divider = page.getByRole('separator');
    const box = await divider.boundingBox();
    assert.ok(box);
    await page.mouse.move(box.x + 5, box.y + 60);
    await page.mouse.down();
    await page.mouse.move(450, box.y + 60, { steps: 6 });
    await page.mouse.up();
    assert.equal(await divider.getAttribute('aria-valuenow'), '40');
    await divider.press('ArrowRight');
    assert.equal(await divider.getAttribute('aria-valuenow'), '42');
    await page.setViewportSize({ width: 375, height: 720 });
    await divider.waitFor({ state: 'hidden' });
    await button('退出全屏').click();
    assert.equal(await frame.getAttribute('data-kept'), 'yes');
    assert.equal(
      await session.evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth),
      true,
    );
    await page.locator('#version').getByRole('button', { name: '预览设置' }).click();
    await button('重置当前预览').click();
    await page.locator('#version iframe:not([data-original])').waitFor();
    assert.equal(await frame.getAttribute('data-kept'), 'yes');
    assert.deepEqual(requests, [
      'POST /api/d2c/previews/s/ticket',
      'POST /api/d2c/previews/v/ticket',
    ]);
    assert.deepEqual(
      await page.evaluate(async () => [
        localStorage.getItem('workspace'),
        sessionStorage.getItem('draft'),
        document.cookie,
        await caches.has('unrelated'),
      ]),
      ['keep', 'keep', 'fixture=keep', true],
    );
  },
);
