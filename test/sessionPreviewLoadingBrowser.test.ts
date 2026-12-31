import { injectPreviewInspector } from '../src/functions/d2c/preview/inspector';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = fileURLToPath(
  new URL('../preview-browser/node_modules/playwright-core/index.mjs', import.meta.url),
);

/** 真实 React、票据和 sandbox iframe；只替换后端，精确控制旧响应到达时间。 */
test(
  '会话预览自动完成：通知密集、无SSE轮询、旧首帧与旧票据隔离',
  {
    skip:
      process.env.PIXELPRINT_BROWSER_TESTS !== '1' ||
      !existsSync(chrome) ||
      !existsSync(playwright),
    timeout: 60000,
  },
  async (t) => {
    const bundle = await build({
      stdin: {
        resolveDir: root,
        loader: 'tsx',
        contents: `
      import React from 'react';import{createRoot}from'react-dom/client';import{flushSync}from'react-dom';
      import SessionPreviewPanel from './web/src/workspace/SessionPreviewPanel';
      import {PreviewSpaceContext,usePreviewSplit} from './web/src/workspace/previewSplit';
      import ConversationView from './web/src/workspace/ConversationView';
      import './web/src/workspace/previewInspector.css';
      import './web/src/workspace/phonePreview.css';import './web/src/workspace/sessionFeedback.css';
      const root=createRoot(document.getElementById('root'));let revision=1,notice=0;
      window.update=(next)=>{revision=next;render()};window.notify=()=>{notice++;render()};
      function Fixture(){
        const[host,mount]=React.useState(null);
        const[text,setText]=React.useState('草稿');
        const split=usePreviewSplit('source',18);
        return <PreviewSpaceContext.Provider value={split.report}><div ref={split.ref} style={{display:'grid',gridTemplateColumns:'minmax(0,1fr) '+(split.pixels??540)+'px'}}><ConversationView previewHost={host} focused={false} onFocusChange={()=>{}} onLayoutChange={()=>{}}>
          <textarea aria-label="对话草稿" value={text} onChange={e=>setText(e.target.value)}/>
        </ConversationView><div style={{minWidth:0}} id="preview-column"><SessionPreviewPanel repositoryChat={{mount,reference:selector=>{setText(selector);return true}}} sessionId="source" active busy={revision===7}
        files={[{fileId:'app',path:'App.tsx',kind:'source',revision,size:1}]} previewRevision={notice}/></div></div></PreviewSpaceContext.Provider>}
      function render(){flushSync(()=>root.render(<Fixture/>))}
      render();`,
      },
      bundle: true,
      write: false,
      outfile: '/tmp/session-preview-loading/app.js',
      platform: 'browser',
      format: 'iife',
      define: { 'process.env.NODE_ENV': '"development"' },
    });
    const server = createServer((req, res) => {
      const extension = req.url === '/app.js' ? '.js' : req.url === '/app.css' ? '.css' : '';
      res.setHeader(
        'Content-Type',
        extension === '.js' ? 'text/javascript' : extension === '.css' ? 'text/css' : 'text/html',
      );
      res.end(
        extension
          ? bundle.outputFiles.find((file) => file.path.endsWith(extension))!.text
          : '<link rel="stylesheet" href="/app.css"><style>.session-preview{height:800px}</style><div id="root"></div><script src="/app.js"></script>',
      );
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const { chromium } = await import(pathToFileURL(playwright).href);
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    let revision = 1;
    let status = 'building';
    let posts = 0;
    let restores = 0;
    let restored = false;
    const previous = {
      previewId: 'p2',
      target: 'h5',
      entryPath: 'App.tsx',
      fileRevision: 2,
      status: 'ready',
    };
    const npmRequests: string[] = [];
    let ticketAttempts = 0;
    let reissues = 0;
    let slow = false;
    let releaseTicket: (() => void) | undefined;
    let releaseFrame: (() => void) | undefined;
    t.after(() => {
      releaseTicket?.();
      releaseFrame?.();
    });
    const summary = () => ({
      previewId: `p${revision}`,
      target: 'h5',
      entryPath: 'App.tsx',
      fileRevision: revision,
      status,
      ...(status === 'failed'
        ? { error: { code: 'MODULE_NOT_FOUND', message: '缺少模块', file: 'pages/home/index.tsx' } }
        : {}),
    });
    await page.route('**/api/d2c/**', async (route: any) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname.startsWith('/api/d2c/credentials/npm')) {
        npmRequests.push(url.pathname);
        return route.abort();
      }
      let value: unknown;
      if (url.pathname.endsWith('/p2/restore') && request.method() === 'POST') {
        restores++;
        value = { ...previous, status: 'queued', localRebuildRequired: true };
      } else if (url.pathname.endsWith('/previews/p2')) {
        restored = true;
        value = previous;
      } else if (url.pathname.endsWith('/scenes')) {
        value = { scope: 'source', groups: [], actions: [] };
      } else if (url.pathname.endsWith('/ticket')) {
        const previewId = url.pathname.split('/').at(-2);
        if (previewId === 'p6' && ++ticketAttempts === 1) {
          await route.fulfill({
            status: 409,
            json: { success: false, resultMessage: '缓存重建中' },
          });
          return;
        }
        if (previewId === 'p5')
          await new Promise<void>((resolve) => {
            releaseTicket = resolve;
          });
        value = {
          url: `/H5_Preview/${previewId}/${previewId === 'p10' || previewId === 'p11' ? 'token' + ++reissues : 'token'}/index.html`,
          expiresAt: new Date(Date.now() + 300000).toISOString(),
        };
      } else {
        if (request.method() === 'POST') posts++;
        value = {
          current: revision === 9 ? { ...previous, validatedFileRevision: 9 } : summary(),
          lastReady: revision === 7 && restored ? previous : null,
          ...(revision === 7 ? { restorePreviewId: 'p2' } : {}),
          entries: ['App.tsx'],
          fileRevision: revision,
        };
        if (slow && request.method() !== 'POST')
          await new Promise((resolve) => setTimeout(resolve, 350));
      }
      await route.fulfill({ json: { success: true, data: value } }).catch(() => {});
    });
    await page.route('**/H5_Preview/**', async (route: any) => {
      if (/\/p10\/token1\/|\/p11\//.test(route.request().url())) {
        await route.fulfill({
          status: 404,
          contentType: 'text/html',
          body: "<script>parent.postMessage({type:'pixelprint:preview-link-invalid'},'*')</script>",
        });
        return;
      }
      if (route.request().url().includes('/p3/'))
        await new Promise<void>((resolve) => {
          releaseFrame = resolve;
        });
      await route
        .fulfill({
          contentType: 'text/html',
          body: injectPreviewInspector(
            Buffer.from('<h1>Preview loaded</h1>'),
            new URL(route.request().url()).origin,
            'fixture',
          ),
        })
        .catch(() => {});
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const firstPost = page.waitForResponse(
      (response: any) => response.request().method() === 'POST',
    );
    await page.goto(`http://127.0.0.1:${address.port}`);
    await page.waitForFunction(() => document.body.textContent?.includes('正在构建预览'));
    await firstPost;
    assert.equal(posts, 1);
    status = 'ready';
    slow = true;
    await page.evaluate(() => {
      (window as any).notifications = setInterval(() => (window as any).notify(), 50);
    });
    /** 通知仍在持续时就必须完成首帧，不能靠停通知或刷新解锁。 */
    await page
      .locator('iframe[title="当前会话浏览器预览"]')
      .waitFor({ state: 'visible', timeout: 5000 });
    assert.match((await page.locator('iframe').getAttribute('src')) ?? '', /\/p1\//);
    assert.equal(await page.locator('.session-preview-body').getAttribute('aria-busy'), 'false');
    await page.evaluate(() => clearInterval((window as any).notifications));
    slow = false;
    assert.equal(posts, 1, '通知只读，不重复构建');

    const originalFrame = await page.locator('iframe').elementHandle();
    const width = () =>
      page.locator('#preview-column').evaluate((el: HTMLElement) => el.clientWidth);
    const normal = await width();
    assert.ok(normal >= 404 && normal < 500);
    await page.getByRole('button', { name: '场景测试', exact: true }).click();
    assert.ok((await width()) >= normal + 240);
    await page.getByRole('button', { name: '关闭场景测试', exact: true }).click();
    assert.equal(await width(), normal);
    await page.getByRole('button', { name: '审查元素' }).click();
    assert.ok((await width()) >= normal + 240);
    await page.frameLocator('iframe').locator('h1').click();
    await page.getByRole('button', { name: '关闭审查浮窗' }).click({ timeout: 5000 });
    assert.equal(await width(), normal);
    await page.getByRole('button', { name: '退出审查' }).click();
    await page.getByRole('button', { name: '全屏预览' }).click();
    const full = page.getByRole('dialog', { name: '全屏手机预览' });
    await full.getByRole('button', { name: '对话', exact: true }).click();
    const draft = full.getByLabel('对话草稿');
    assert.equal(await draft.inputValue(), '草稿');
    await draft.fill('保留下一条');
    await full.getByRole('button', { name: '收起对话' }).click();
    await full.getByRole('button', { name: '审查元素' }).click();
    await page.frameLocator('iframe').locator('h1').click();
    await full.getByRole('button', { name: '添加到对话' }).click({ timeout: 5000 });
    assert.match(await draft.inputValue(), /h1/);
    await draft.fill('继续修改');
    await full.getByRole('button', { name: '退出全屏' }).click();
    assert.equal(await page.getByLabel('对话草稿').inputValue(), '继续修改');
    assert.ok(
      await originalFrame.evaluate(
        (frame: HTMLIFrameElement) => frame === document.querySelector('iframe'),
      ),
    );
    assert.equal(posts, 1);
    revision = 2;
    status = 'building';
    const secondPost = page.waitForResponse(
      (response: any) => response.request().method() === 'POST',
    );
    await page.evaluate(() => (window as any).update(2));
    await secondPost;
    status = 'ready';
    /** 完全不发SSE，仅靠已有五秒轮询自动展示。 */
    await page.waitForFunction(
      () =>
        document
          .querySelector('iframe[title="当前会话浏览器预览"]')
          ?.getAttribute('src')
          ?.includes('/p2/'),
      { timeout: 9000 },
    );
    await page.locator('.phone-preview-loading').waitFor({ state: 'detached' });

    revision = 3;
    await page.evaluate(() => (window as any).update(3));
    await page.locator('iframe[src*="/p3/"]').waitFor({ state: 'attached' });
    /** 保存旧 DOM 的真实 React 回调，模拟已排队但晚执行的 load。 */
    await page.evaluate(() => {
      const frame = document.querySelector('iframe[src*="/p3/"]') as any;
      const key = Object.keys(frame).find((key) => key.startsWith('__reactProps$'))!;
      (window as any).oldLoad = frame[key].onLoad;
    });
    revision = 4;
    await page.evaluate(() => (window as any).update(4));
    await page.waitForFunction(() =>
      document
        .querySelector('iframe[title="当前会话浏览器预览"]')
        ?.getAttribute('src')
        ?.includes('/p4/'),
    );
    await page.evaluate(() => (window as any).oldLoad());
    releaseFrame?.();
    await page.waitForTimeout(100);
    assert.match(
      (await page.locator('iframe[title="当前会话浏览器预览"]').getAttribute('src')) ?? '',
      /\/p4\//,
    );
    assert.equal(await page.locator('iframe').count(), 1);

    revision = 5;
    const oldTicket = page.waitForRequest('**/previews/p5/ticket');
    await page.evaluate(() => (window as any).update(5));
    await oldTicket;
    revision = 6;
    await page.evaluate(() => (window as any).update(6));
    await page.waitForFunction(() =>
      document
        .querySelector('iframe[title="当前会话浏览器预览"]')
        ?.getAttribute('src')
        ?.includes('/p6/'),
    );
    releaseTicket?.();
    await page.waitForTimeout(100);
    assert.match((await page.locator('iframe').getAttribute('src')) ?? '', /\/p6\//);
    assert.equal(await page.locator('.session-preview-body').getAttribute('aria-busy'), 'false');
    assert.equal(ticketAttempts, 2);
    assert.equal(posts, 2, '已就绪修订直接复用，不额外POST');

    status = 'failed';
    revision = 7;
    await page.evaluate(() => (window as any).update(7));
    const note = page.locator('.session-preview-dependency');
    await note.waitFor({ timeout: 5000 });
    assert.match(await note.innerText(), /文件更新后自动重试/);
    assert.equal(await note.locator('code').isVisible(), false);
    assert.equal(await page.locator('.session-preview-body .ant-alert-error').count(), 0);
    await note.locator('summary').click();
    assert.match(await note.innerText(), /MODULE_NOT_FOUND/);
    assert.equal(await note.locator('code').innerText(), 'pages/home/index.tsx');
    await page.getByRole('button', { name: '恢复上次成功预览' }).click();
    await page.getByText('正在显示上次成功预览').waitFor({ timeout: 5000 });
    assert.match(
      await page.locator('iframe[title="当前会话浏览器预览"]').getAttribute('src'),
      /p2/,
    );
    assert.equal(restores, 1);
    assert.ok(await note.isVisible(), '保留当前源码错误');
    revision = 8;
    await page.evaluate(() => (window as any).update(8));
    await page.getByText('预览缺少依赖，查看详情').waitFor({ timeout: 5000 });
    // 显示比 p2 更新的成功批次后，再切回此前缓存的 p2。
    status = 'ready';
    await page.evaluate(() => (window as any).notify());
    await page.locator('iframe[title="当前会话浏览器预览"][src*="/p8/"]').waitFor();
    const buildsBeforeRevert = posts;
    revision = 9;
    status = 'ready';
    await page.evaluate(() => (window as any).update(9));
    await note.waitFor({ state: 'detached', timeout: 5000 });
    await page
      .locator('iframe[title="当前会话浏览器预览"][src*="/p2/"]')
      .waitFor({ timeout: 5000 });
    assert.equal(posts, buildsBeforeRevert);
    revision = 10;
    await page.evaluate(() => (window as any).update(10));
    await page
      .locator('iframe[title="当前会话浏览器预览"][src*="/p10/token2/"]')
      .waitFor({ timeout: 5000 });
    assert.equal(reissues, 2);
    revision = 11;
    await page.evaluate(() => (window as any).update(11));
    await page.getByText('预览链接已失效，请刷新预览或检查会话权限').waitFor({ timeout: 5000 });
    assert.equal(reissues, 4);
    assert.deepEqual(npmRequests, [], '本地预览、缺依赖和重新换票均无需个人 npm 授权');
    assert.equal(await page.getByRole('button', { name: /npm.*授权|授权.*npm/i }).count(), 0);
    assert.match(await page.locator('iframe').getAttribute('src'), /p10/);
  },
);
