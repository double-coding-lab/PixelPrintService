import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { build } from 'esbuild';

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = new URL(
  '../preview-browser/node_modules/playwright-core/index.mjs',
  import.meta.url,
);

test(
  '窄屏工作区用量入口、未知值、下载与重新打开时的空态',
  {
    skip:
      process.env.PIXELPRINT_BROWSER_TESTS !== '1' ||
      !existsSync(chrome) ||
      !existsSync(playwright),
    timeout: 30000,
  },
  async (t) => {
    const bundle = await build({
      stdin: {
        resolveDir: process.cwd(),
        loader: 'tsx',
        contents: `
    import {createRoot} from 'react-dom/client';
    import DesignUsage from './web/src/workspace/DesignUsage';
    createRoot(document.getElementById('root')).render(<DesignUsage disabled={false}/>);
    `,
      },
      bundle: true,
      write: false,
      outfile: 'design-usage-check.js',
      jsx: 'automatic',
      format: 'iife',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    const { chromium } = await import(playwright.href);
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(5000);
    const totals = {
      sessionCount: 1,
      taskCount: 1,
      runCount: 2,
      inputTokens: 0,
      outputTokens: null,
      cacheHitRate: null,
      cacheInputTokens: null,
      complete: false,
      completedRequests: 2,
      failedRequests: 2,
      successRate: 0.5,
      firstChunkSamples: 2,
      averageFirstChunkMs: 0,
    };
    const row = { ...totals, reference: 'D-123', displayName: '文件 …mock · 节点 1:2' };
    const workspace = { ...row, reference: 'W-123', displayName: 'Studio' };
    const channel = {
      ...totals,
      reference: 'C-123456789abc',
      source: 'user',
      model: 'sample',
      displayName: '个人 · sample',
    };
    const task = {
      ...row,
      reference: 'T-123',
      displayName: 'T-123',
      design: row.reference,
      workspace: workspace.reference,
      channels: [channel.reference],
      target: 'H5',
      firstDay: '2026-04-10',
      lastDay: '2026-04-11',
      lastStatus: '成功',
    };
    const daily = [{ ...row, reference: '2026-04-10', displayName: '2026-04-10' }];
    let empty = false;
    let exportQuery = '';
    const errors: string[] = [];
    page.on('pageerror', (error: Error) => errors.push(error.message));
    await page.route(
      '**/*',
      async (route: { request(): { url(): string }; fulfill(options: object): Promise<void> }) => {
        const url = new URL(route.request().url());
        if (url.pathname === '/api/d2c/design-usage') {
          if (url.searchParams.get('format') === 'csv') {
            exportQuery = url.search;
            return route.fulfill({ contentType: 'text/csv', body: 'D-123,0,未知' });
          }
          return route.fulfill({
            json: {
              success: true,
              data: {
                totals,
                rows: empty ? [] : [row],
                daily,
                workspaces: [workspace],
                channels: [channel],
                tasks: [task],
                targets: [{ ...row, reference: 'h5', displayName: 'H5' }],
                truncated: true,
                runLimit: 2000,
              },
            },
          });
        }
        return route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><div id="root"></div>',
        });
      },
    );
    await page.goto('http://localhost/');
    for (const file of bundle.outputFiles) {
      if (file.path.endsWith('.css')) await page.addStyleTag({ content: file.text });
      else await page.addScriptTag({ content: file.text });
    }
    const entry = page.getByRole('button', { name: '设计稿用量' });
    await entry.click();
    await page.getByText('D-123').waitFor();
    assert.match(await page.locator('.design-usage-summary').innerText(), /未知/);
    assert.match(await page.locator('.design-usage').innerText(), /2000/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: '下载 CSV' }).click();
    const file = await download;
    assert.equal(file.suggestedFilename(), 'design-usage.csv');
    assert.equal(await readFile(await file.path(), 'utf8'), 'D-123,0,未知');
    assert.equal(exportQuery, '?format=csv');
    const start = page.getByLabel('开始日期');
    const end = page.getByLabel('结束日期');
    await start.fill('2026-04-10');
    await end.fill('2026-04-09');
    await page.getByText('开始日期不能晚于结束日期').waitFor();
    assert.ok(await page.getByRole('button', { name: '下载 CSV' }).isDisabled());
    await end.fill('2026-04-11');
    const views = page.getByRole('group', { name: '统计维度' });
    await views.getByText('每日趋势').click();
    await page.locator('.design-usage-bar').waitFor();
    await views.getByText('工作区').click();
    await page.getByRole('button', { name: '查看任务明细 · Studio' }).waitFor();
    await views.getByText('开发目标').click();
    await page.getByText('H5', { exact: true }).waitFor();
    await views.getByText('模型渠道').click();
    assert.match(await page.locator('.design-usage table').last().innerText(), /50.00%/);
    assert.match(await page.locator('.design-usage table').last().innerText(), /0 ms/);
    assert.match(await page.locator('.design-usage table').last().innerText(), /2 个样本/);
    await page.getByRole('button', { name: '查看任务明细 · 个人 · sample' }).click();
    await page.locator('.design-usage-name').filter({ hasText: 'T-123' }).waitFor();
    await page.getByText(/展示使用该渠道的整轮用量/).waitFor();
    const tasksFile = page.waitForEvent('download');
    await page.getByRole('button', { name: '下载 CSV' }).click();
    await tasksFile;
    assert.equal(
      exportQuery,
      '?format=csv&view=tasks&from=2026-04-10&to=2026-04-11&group=C-123456789abc',
    );
    await page.getByRole('button', { name: '返回模型渠道' }).click();
    await views.getByText('任务明细').click();
    await page.locator('.design-usage-name').filter({ hasText: 'T-123' }).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    empty = true;
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await entry.click();
    await page.getByText('暂无你发起且已绑定设计节点的轮次').waitFor();
    assert.deepEqual(errors, []);
    assert.equal(await start.inputValue(), '');
    assert.equal(await page.getByRole('button', { name: '下载 CSV' }).isDisabled(), true);
  },
);
