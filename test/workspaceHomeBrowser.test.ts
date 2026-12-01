import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = fileURLToPath(
  new URL('../preview-browser/node_modules/playwright-core/index.mjs', import.meta.url),
);

test(
  '工作区空间分区、团队查询隔离、创建归属及桌面/窄屏布局',
  {
    skip:
      process.env.PIXELPRINT_BROWSER_TESTS !== '1' ||
      !existsSync(chrome) ||
      !existsSync(playwright),
    timeout: 45000,
  },
  async (t) => {
    const bundle = await build({
      stdin: {
        resolveDir: process.cwd(),
        loader: 'tsx',
        contents: `import React from 'react';import{createRoot}from'react-dom/client';import{App,ConfigProvider}from'antd';import zhCN from'antd/locale/zh_CN';import WorkspaceHome from'./web/src/workspace/WorkspaceHome';import{TeamProvider,useTeams}from'./web/src/workspace/TeamSettings';
    function Fixture(){const d=useTeams();const[busy,setBusy]=React.useState(false);return <WorkspaceHome disabled={busy} onBusy={setBusy} onSelect={id=>window.selectedWorkspace=id} onCreate={()=>window.createdScope=d.workspaceScope}/>};createRoot(document.getElementById('root')).render(<ConfigProvider locale={zhCN} button={{autoInsertSpace:false}}><App><TeamProvider><Fixture/></TeamProvider></App></ConfigProvider>);`,
      },
      bundle: true,
      write: false,
      outfile: '/tmp/workspace-home-check/app.js',
      jsx: 'automatic',
      format: 'iife',
      define: { 'process.env.NODE_ENV': '"development"' },
    });
    const baseCss = await readFile('web/src/styles.css', 'utf8');
    const teamCss = await readFile('web/src/workspace/team.css', 'utf8');
    const teams = [
      { teamId: 'pixelprint-public', name: '公共空间', isPublic: true },
      { teamId: 'team-design', name: '设计团队' },
      { teamId: 'team-code', name: '研发团队' },
    ];
    const rows = [
      {
        workspaceId: 'public-page',
        name: '粉丝票',
        teamId: 'pixelprint-public',
        status: 'ready',
        createdUserId: 'owner',
        creatorName: '张三',
        isOwner: true,
        canDelete: true,
      },
      {
        workspaceId: 'team-page',
        name: '多页面 UI 测试',
        teamId: 'team-design',
        status: 'ready',
        createdUserId: 'other',
        creatorName: '李四',
        canDelete: false,
      },
      {
        workspaceId: 'private-page',
        name: '营销活动',
        teamId: null,
        status: 'ready',
        createdUserId: 'owner',
        creatorName: '张三',
        isOwner: true,
        canDelete: true,
      },
    ];
    const requests: string[] = [];
    let holdDesign = false;
    let deleteFailure = true;
    let deleteRequests = 0;
    const server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://localhost');
      if (url.pathname === '/app.js' || url.pathname === '/app.css') {
        const css = url.pathname.endsWith('.css');
        res.setHeader('Content-Type', css ? 'text/css' : 'text/javascript');
        res.end(
          css
            ? baseCss + teamCss + bundle.outputFiles.find((f) => f.path.endsWith('.css'))!.text
            : bundle.outputFiles.find((f) => f.path.endsWith('.js'))!.text,
        );
      } else if (url.pathname.startsWith('/api/d2c')) {
        if (req.method === 'DELETE') {
          deleteRequests++;
          res.setHeader('Content-Type', 'application/json');
          if (deleteFailure) {
            res.statusCode = 409;
            return res.end(JSON.stringify({ success: false, resultMessage: '工作区有未结束任务' }));
          }
          const index = rows.findIndex((row) => url.pathname.endsWith('/' + row.workspaceId));
          rows.splice(index, 1);
          return res.end(JSON.stringify({ success: true, data: { deleted: true } }));
        }
        requests.push(url.pathname + url.search);
        res.setHeader('Content-Type', 'application/json');
        if (url.pathname.endsWith('/teams'))
          return res.end(JSON.stringify({ success: true, rows: teams, total: teams.length }));
        const selected = url.searchParams.has('teamId')
          ? rows.filter((r) => r.teamId === url.searchParams.get('teamId'))
          : url.searchParams.get('scope') === 'personal'
            ? rows.filter((r) => !r.teamId)
            : rows;
        const send = () =>
          res.end(JSON.stringify({ success: true, rows: selected, total: selected.length }));
        if (holdDesign && url.searchParams.get('teamId') === 'team-design') setTimeout(send, 200);
        else send();
      } else {
        res.setHeader('Content-Type', 'text/html');
        res.end(
          '<!doctype html><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script>',
        );
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const { chromium } = await import(pathToFileURL(playwright).href);
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(8000);
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    await page.waitForFunction(() => document.querySelectorAll('.workspace-home-row').length === 3);
    assert.deepEqual(await page.locator('.workspace-group-heading h3').allTextContents(), [
      '个人空间',
      '公共空间',
      '设计团队',
    ]);
    assert.equal(
      await page.locator('.workspace-spaces button[aria-pressed="true"]').innerText(),
      '全部工作区',
    );
    assert.deepEqual(
      await page.locator('.workspace-space-primary .workspace-space-button').allTextContents(),
      ['全部工作区', '个人空间', '公共空间'],
    );
    assert.equal(
      await page
        .locator('.workspace-team-spaces')
        .getByRole('button', { name: '公共空间', exact: true })
        .count(),
      0,
    );

    await mkdir('.runtime', { recursive: true });
    await page.screenshot({ path: '.runtime/workspace-home-desktop.png', fullPage: true });
    const nav = page.getByRole('navigation', { name: '工作区范围' });
    await nav.getByRole('button', { name: '个人空间', exact: true }).click();
    await page.waitForFunction(
      () =>
        document.querySelector('.workspace-home-list')?.textContent?.includes('营销活动') &&
        document.querySelectorAll('.workspace-home-row').length === 1,
    );
    assert.ok(requests.some((url) => url.includes('scope=personal')));
    assert.doesNotMatch(await page.locator('.workspace-home-list').innerText(), /粉丝票|多页面/);
    await page.getByRole('button', { name: '新建工作区', exact: true }).click();
    assert.equal(await page.evaluate(() => (window as any).createdScope), 'personal');
    await page.getByLabel('筛选本页工作区').fill('不存在');
    await page.getByText('没有匹配的工作区', { exact: true }).waitFor();
    await nav.getByRole('button', { name: '设计团队', exact: true }).click();
    await page.waitForFunction(() =>
      document.querySelector('.workspace-home-list')?.textContent?.includes('多页面 UI 测试'),
    );
    assert.equal(await page.getByLabel('筛选本页工作区').inputValue(), '');
    await page.getByRole('button', { name: '新建工作区', exact: true }).click();
    assert.equal(await page.evaluate(() => (window as any).createdScope), 'team:team-design');
    await page.locator('.workspace-home-row').click();
    assert.equal(await page.evaluate(() => (window as any).selectedWorkspace), 'team-page');
    // 迟到的团队响应不能覆盖切换后的个人结果。
    await nav.getByRole('button', { name: '个人空间', exact: true }).click();
    holdDesign = true;
    await nav.getByRole('button', { name: '设计团队', exact: true }).click();
    await page.waitForFunction(
      () => document.querySelector('.workspace-home-list')?.getAttribute('aria-busy') === 'true',
    );
    await nav.getByRole('button', { name: '个人空间', exact: true }).click();
    await page.waitForFunction(() =>
      document.querySelector('.workspace-home-list')?.textContent?.includes('营销活动'),
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.doesNotMatch(await page.locator('.workspace-home-list').innerText(), /多页面/);
    await nav.getByRole('button', { name: '研发团队', exact: true }).click();
    await page.getByText('此空间还没有工作区', { exact: true }).waitFor();
    await nav.getByRole('button', { name: '全部工作区', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.workspace-home-row').length === 3);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    await page.screenshot({ path: '.runtime/workspace-home-mobile.png', fullPage: true });
    await nav.getByRole('button', { name: '公共空间', exact: true }).click();
    await page.waitForFunction(
      () =>
        document.querySelector('.workspace-home-list')?.textContent?.includes('粉丝票') &&
        document.querySelectorAll('.workspace-home-row').length === 1,
    );
    assert.ok(requests.some((url) => url.includes('teamId=pixelprint-public')));

    // 删除入口独立于进入卡片；取消不写入，失败保留工作区，成功刷新列表。
    await page.getByRole('button', { name: '删除工作区：粉丝票', exact: true }).click();
    await page.getByRole('button', { name: '取消', exact: true }).click();
    assert.equal(deleteRequests, 0);
    await page.getByRole('button', { name: '删除工作区：粉丝票', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '删除工作区', exact: true }).click();
    await page.getByText('工作区有未结束任务', { exact: true }).waitFor();
    assert.equal(await page.locator('.workspace-home-row').count(), 1);
    assert.equal(await page.evaluate(() => (window as any).selectedWorkspace), 'team-page');
    deleteFailure = false;
    await page.getByRole('button', { name: '删除工作区：粉丝票', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '删除工作区', exact: true }).click();
    await page.getByText('此空间还没有工作区', { exact: true }).waitFor();
    assert.equal(deleteRequests, 2);
  },
);
