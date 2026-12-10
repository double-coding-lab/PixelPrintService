import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { build } from 'esbuild';

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = new URL(
  '../preview-browser/node_modules/playwright-core/index.mjs',
  import.meta.url,
);

/** Real search component, controlled APIs: pagination, races and protected cross-workspace navigation. */
test(
  'global session search debounces, pages, cancels stale queries and revalidates navigation',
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
        resolveDir: process.cwd(),
        loader: 'tsx',
        contents: `
    import React from 'react';import{createRoot}from'react-dom/client';
    import SessionSearch from './web/src/workspace/SessionSearch';
    import{HeaderPanelsProvider}from'./web/src/components/HeaderPanels';
    import './web/src/styles.css';
    window.allowed=false;window.selected=[];
    createRoot(document.getElementById('root')).render(<HeaderPanelsProvider><SessionSearch blocked={false} currentSessionId="current" onSelect={async(workspace,session)=>{window.selected.push([workspace,session]);return window.allowed;}}/></HeaderPanelsProvider>);`,
      },
      bundle: true,
      write: false,
      outfile: '/tmp/session-search/app.js',
      platform: 'browser',
      format: 'iife',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"development"' },
    });
    const queries: Array<{ q: string; page: number }> = [];
    const methods: string[] = [];
    let releaseSlow!: () => void;
    const slow = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let slowEntered = false;
    let fail = true;
    const row = (sessionId: string, name: string) => ({
      sessionId,
      name,
      workspaceId: 'old-workspace',
      workspaceName: '团队工作区',
      target: 'h5',
    });
    const server = createServer(async (req, res) => {
      const url = new URL(req.url!, 'http://fixture');
      methods.push(req.method!);
      if (url.pathname === '/app.js' || url.pathname === '/app.css') {
        const extension = url.pathname.endsWith('.js') ? '.js' : '.css';
        res.setHeader('content-type', extension === '.js' ? 'text/javascript' : 'text/css');
        return res.end(bundle.outputFiles.find((file) => file.path.endsWith(extension))!.text);
      }
      const send = (value: unknown) => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(value));
      };
      if (url.pathname === '/api/d2c/sessions') {
        const q = url.searchParams.get('q')!,
          page = Number(url.searchParams.get('page'));
        queries.push({ q, page });
        if (q === 'slow') {
          slowEntered = true;
          await slow;
        }
        if (q === 'error' && fail) {
          res.statusCode = 503;
          return send({ success: false, resultMessage: '搜索服务暂不可用' });
        }
        const rows =
          q === '酒店'
            ? Array.from({ length: page === 1 ? 20 : 5 }, (_, i) =>
                row('hotel-' + (i + (page - 1) * 20), '酒店首页 ' + (i + (page - 1) * 20)),
              )
            : q === 'empty'
              ? []
              : [row(q, q === 'slow' ? '旧查询' : q === 'denied' ? '不可访问会话' : '结果 ' + q)];
        return send({ success: true, rows, total: q === '酒店' ? 25 : rows.length });
      }
      if (url.pathname.startsWith('/api/d2c/sessions/')) {
        const sessionId = decodeURIComponent(url.pathname.split('/').at(-1)!);
        if (sessionId === 'denied') {
          res.statusCode = 403;
          return send({ success: false, resultMessage: '无权访问此会话' });
        }
        return send({ success: true, data: { sessionId, workspaceId: 'moved-workspace' } });
      }
      res.setHeader('content-type', 'text/html');
      res.end(
        '<link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script>',
      );
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { chromium } = await import(playwright.href);
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    t.after(async () => {
      releaseSlow();
      server.closeAllConnections();
      server.close();
      await browser.close();
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`http://127.0.0.1:${(server.address() as any).port}`);
    const trigger = page.getByRole('button', { name: '搜索会话', exact: true });
    await trigger.click();
    const panel = page.getByRole('region', { name: '搜索会话', exact: true });
    const search = page.getByRole('searchbox', { name: '会话名称关键词', exact: true });
    await search.waitFor();
    assert.equal(queries.length, 0);
    await search.fill('酒');
    await search.fill('酒店');
    await panel.getByText('酒店首页 0', { exact: true }).waitFor();
    assert.deepEqual(queries, [{ q: '酒店', page: 1 }]);
    await panel.getByRole('button', { name: '下一页', exact: true }).click();
    await panel.getByText('酒店首页 20', { exact: true }).waitFor();
    assert.deepEqual(queries.at(-1), { q: '酒店', page: 2 });
    await search.fill('slow');
    for (let i = 0; i < 100 && !slowEntered; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(slowEntered);
    await search.fill('新查询');
    await panel.getByText('结果 新查询', { exact: true }).waitFor();
    releaseSlow();
    assert.equal(await panel.getByText('旧查询', { exact: true }).count(), 0);
    assert.equal(queries.at(-1)!.page, 1);
    await search.fill('%_');
    await panel.getByText('结果 %_', { exact: true }).waitFor();
    assert.equal(queries.at(-1)!.q, '%_');
    await search.fill('error');
    await panel.getByText('搜索服务暂不可用', { exact: true }).waitFor();
    fail = false;
    await panel.getByRole('button', { name: '重试', exact: true }).click();
    await panel.getByText('结果 error', { exact: true }).waitFor();
    await search.fill('denied');
    await panel.getByRole('button', { name: /不可访问会话/ }).click();
    await panel.getByText('无权访问此会话', { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => (window as any).selected), []);
    await search.fill('酒店');
    await panel.getByRole('button', { name: /酒店首页 0 团队工作区/ }).click();
    await page.waitForFunction(() => (window as any).selected.length === 1);
    assert.equal(
      await trigger.getAttribute('aria-expanded'),
      'true',
      'cancelled draft guard retains the panel',
    );
    assert.deepEqual(await page.evaluate(() => (window as any).selected), [
      ['moved-workspace', 'hotel-0'],
    ]);
    await page.evaluate(() => {
      (window as any).allowed = true;
    });
    await panel.getByRole('button', { name: /酒店首页 0 团队工作区/ }).click();
    await panel.waitFor({ state: 'hidden' });
    await trigger.click();
    await search.fill('empty');
    await panel.getByText('没有找到匹配的会话', { exact: true }).waitFor();
    await search.fill('');
    await panel.getByText('输入名称，查找所有会话', { exact: true }).waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    const box = await panel.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 390);
    await search.press('Escape');
    await panel.waitFor({ state: 'hidden' });
    assert.equal(
      await trigger.evaluate((element: HTMLElement) => document.activeElement === element),
      true,
    );
    assert.ok(methods.every((method) => method === 'GET'));
  },
);
