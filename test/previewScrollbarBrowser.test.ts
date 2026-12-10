import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { injectPreviewInspector } from '../src/functions/d2c/preview/inspector';

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = new URL(
  '../preview-browser/node_modules/playwright-core/index.mjs',
  import.meta.url,
);

/** Real opaque iframe: hiding scrollbar paint must preserve root/nested wheel scrolling and content width. */
test(
  'iframe scrollbars do not cover content, while root and nested scrolling remain available',
  {
    skip:
      process.env.PIXELPRINT_BROWSER_TESTS !== '1' ||
      !existsSync(chrome) ||
      !existsSync(playwright),
    timeout: 30000,
  },
  async (t) => {
    const original = Buffer.from(
      '<!doctype html><html><head><style>body{height:2400px}#nested{width:200px;height:100px;overflow:scroll;scrollbar-width:thin}#nested div{width:600px;height:600px}</style></head><body><div id="nested"><div>Scroll content</div></div></body></html>',
    );
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'text/html');
      if (req.url === '/frame')
        return res.end(
          injectPreviewInspector(original, `http://${req.headers.host}`, 'test-nonce'),
        );
      res.end(
        '<iframe title="preview" src="/frame" sandbox="allow-scripts" style="border:0;width:390px;height:600px"></iframe>',
      );
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { chromium } = await import(playwright.href);
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    t.after(async () => {
      server.closeAllConnections();
      server.close();
      await browser.close();
    });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${(server.address() as any).port}`);
    const frame = page.frameLocator('iframe');
    const nested = frame.locator('#nested');
    await nested.waitFor();
    assert.deepEqual(
      await nested.evaluate((element: HTMLElement) => ({
        scrollbar: getComputedStyle(element).scrollbarWidth,
        width: element.clientWidth,
        thumb: getComputedStyle(element, '::-webkit-scrollbar').display,
      })),
      { scrollbar: 'none', width: 200, thumb: 'none' },
    );
    await nested.hover();
    await page.mouse.wheel(150, 200);
    assert.ok(
      await nested.evaluate(async (element: HTMLElement) => {
        for (let i = 0; i < 120 && element.scrollTop === 0; i++)
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        return element.scrollTop > 0;
      }),
    );
    assert.ok(await nested.evaluate((element: HTMLElement) => element.scrollLeft > 0));
    const box = await page.locator('iframe').boundingBox();
    assert.ok(box);
    await page.mouse.move(box.x + 300, box.y + 300);
    await page.mouse.wheel(0, 300);
    assert.ok(
      await frame.locator('body').evaluate(async () => {
        for (let i = 0; i < 120 && window.scrollY === 0; i++)
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        return window.scrollY > 0;
      }),
    );
    assert.equal(
      await frame.locator('html').evaluate((element: HTMLElement) => element.clientWidth),
      390,
    );
    assert.equal(
      original.includes(Buffer.from('scrollbar-width:none')),
      false,
      'stored source is unchanged',
    );
  },
);
