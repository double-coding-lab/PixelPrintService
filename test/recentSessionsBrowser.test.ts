import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = fileURLToPath(
  new URL('../preview-browser/node_modules/playwright-core/index.mjs', import.meta.url),
);

/** 真实组件验证浏览器持久化、身份、鉴权、迁移与导航保护。 */
test(
  'recent sessions load from server, recheck permission, respect navigation guards and isolate accounts',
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
        contents: `
    import React from 'react'; import {createRoot} from 'react-dom/client';
    import RecentSessions from './web/src/workspace/RecentSessions';
    import {HeaderPanelsProvider} from './web/src/components/HeaderPanels';
    import './web/src/styles.css';
    const root=createRoot(document.getElementById('root'));
    window.allow=false; window.selected=[];
    window.mount=(blocked=false)=>root.render(<HeaderPanelsProvider><RecentSessions blocked={blocked} currentSessionId="one" onSelect={async (workspaceId,sessionId)=>{if(!window.allow)return false;window.selected.push([workspaceId,sessionId]);return true;}}/></HeaderPanelsProvider>);
    window.mount();`,
        resolveDir: root,
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      outfile: '/tmp/recent-browser/app.js',
      platform: 'browser',
      format: 'iife',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"development"' },
    });
    let actor = 'alice';
    let history = [
      ['remove', '手动移除'],
      ['network', '临时错误'],
      ['deleted', '失效会话'],
      ['one', '首次会话'],
    ];
    const server = createServer((req, res) => {
      const path = new URL(req.url!, 'http://local').pathname;
      if (path === '/app.js' || path === '/app.css') {
        res.setHeader('Content-Type', path.endsWith('.js') ? 'text/javascript' : 'text/css');
        return res.end(bundle.outputFiles.find((file) => file.path.endsWith(path.slice(4)))!.text);
      }
      const send = (value: unknown) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(value));
      };
      if (path.startsWith('/api/d2c/recent-sessions')) {
        if (req.method === 'DELETE')
          history = path.endsWith('/recent-sessions')
            ? []
            : history.filter(([sid]) => sid !== path.split('/').pop());
        return send({
          success: true,
          data:
            actor === 'alice'
              ? history.map(([sessionId, name]) => ({
                  sessionId,
                  name,
                  target: 'h5',
                  openedAt: Date.now(),
                  workspaceId: 'old-work',
                }))
              : [],
        });
      }
      if (path === '/auth/me') return send({ userId: actor });
      if (path === '/cover.svg') {
        res.setHeader('Content-Type', 'image/svg+xml');
        return res.end(
          '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="210"><rect width="100" height="210" fill="#2586ea"/><circle cx="75" cy="30" r="15" fill="gold"/><rect x="6" y="58" width="88" height="130" rx="7" fill="white"/></svg>',
        );
      }
      if (path.endsWith('/files'))
        return send({
          success: true,
          data: {
            files: path.includes('/one/')
              ? [{ kind: 'asset', path: 'design-reference/root-1_2.png', url: '/cover.svg' }]
              : [],
          },
        });
      if (path.startsWith('/api/d2c/sessions/')) {
        const sessionId = path.split('/').at(-1);
        if (sessionId === 'deleted') {
          history = history.filter(([sid]) => sid !== 'deleted');
          res.statusCode = 404;
          return send({ success: false, resultMessage: '已删除' });
        }
        if (sessionId === 'network') {
          res.statusCode = 503;
          return send({ success: false, resultMessage: '服务暂不可用' });
        }
        return send({
          success: true,
          data: { sessionId, workspaceId: 'new-work', name: '会话', target: 'h5' },
        });
      }
      res.setHeader('Content-Type', 'text/html');
      res.end(
        '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script>',
      );
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const { chromium } = await import(pathToFileURL(playwright).href);
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    await page.getByRole('button', { name: '最近打开', exact: true }).waitFor();

    await page.reload();
    const trigger = page.getByRole('button', { name: '最近打开', exact: true });
    await trigger.click();
    const panel = page.getByRole('region', { name: '最近打开的会话', exact: true });
    await panel.getByRole('button', { name: /^首次会话/ }).waitFor();
    await page.waitForFunction(
      () => document.querySelector<HTMLImageElement>('.recent-thumb img')?.naturalWidth,
    );
    assert.equal(await panel.locator('.recent-thumb img').count(), 1);
    assert.equal(await panel.locator('.recent-thumb svg').count(), 3);
    const help = panel.getByRole('button', { name: '最近打开说明' });
    const hint = page.getByRole('tooltip').getByText('显示当前账号最近打开的 20 个可访问会话');
    assert.equal(await panel.getByText('显示当前账号最近打开的 20 个可访问会话').count(), 0);
    await help.hover();
    await hint.waitFor({ state: 'visible' });
    const remove = panel.getByRole('button', { name: '移除记录：手动移除' });
    await remove.hover();
    await hint.waitFor({ state: 'hidden' });
    await help.focus();
    await hint.waitFor({ state: 'visible' });
    await remove.click();
    await panel.getByRole('button', { name: /^手动移除/ }).waitFor({ state: 'detached' });
    assert.deepEqual(await page.evaluate('window.selected'), []);
    await panel.getByRole('button', { name: /^首次会话/ }).click();
    assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
    assert.deepEqual(await page.evaluate('window.selected'), []);
    await panel.getByRole('button', { name: /^临时错误/ }).click();
    await panel.getByText('服务暂不可用').waitFor();
    await panel.getByRole('button', { name: /^临时错误/ }).waitFor();
    await panel.getByRole('button', { name: /^失效会话/ }).click();
    await panel.getByText('该会话已删除或暂时无法访问，已刷新最近记录。').waitFor();
    assert.equal(await panel.getByRole('button', { name: /^失效会话/ }).count(), 0);
    assert.equal(
      await panel.evaluate(
        (node: HTMLElement) => node.getBoundingClientRect().right <= window.innerWidth,
      ),
      true,
    );
    await page.screenshot({ path: '/tmp/recent-sessions-mobile.png' });
    await page.evaluate('window.allow=true');
    await panel.getByRole('button', { name: /^首次会话/ }).click();
    await page.waitForFunction('window.selected.length === 1');
    assert.deepEqual(await page.evaluate('window.selected'), [['new-work', 'one']]);
    await trigger.click();
    await panel.getByRole('button', { name: '清空记录', exact: true }).click();
    await panel.getByText('还没有最近打开的会话，进入一个会话后会自动记录。').waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
    history = [['one', '仅Alice可见']];
    actor = 'bob';
    await trigger.click();
    await panel.getByText('还没有最近打开的会话，进入一个会话后会自动记录。').waitFor();
    assert.equal(await panel.getByText('仅Alice可见').count(), 0);
    assert.deepEqual(errors, []);
  },
);
