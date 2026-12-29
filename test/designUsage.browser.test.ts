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
    };
    const row = { ...totals, reference: 'D-123', displayName: '文件 …mock · 节点 1:2' };
    let queries = 0;
    await page.route(
      '**/*',
      async (route: { request(): { url(): string }; fulfill(options: object): Promise<void> }) => {
        const url = new URL(route.request().url());
        if (url.pathname === '/api/d2c/design-usage') {
          if (url.search === '?format=csv')
            return route.fulfill({ contentType: 'text/csv', body: 'D-123,0,未知' });
          return route.fulfill({
            json: {
              success: true,
              data: { totals, rows: queries++ ? [] : [row], truncated: true, runLimit: 2000 },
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
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await entry.click();
    await page.getByText('暂无你发起且已绑定设计节点的轮次').waitFor();
    assert.equal(await page.getByRole('button', { name: '下载 CSV' }).isDisabled(), true);
  },
);
