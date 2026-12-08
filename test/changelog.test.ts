import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const moduleUrl = new URL('scripts/changelog.mjs', root);
const { renderChangelog, changelogPlugin } = await import(moduleUrl.href);
const markdown = readFileSync(new URL('CHANGELOG.md', root), 'utf8');
const landing = readFileSync(new URL('web/public/landing.html', root), 'utf8');

/** 构建产物与仓库日志保持同源；日期排序和文本转义是渲染边界。 */
test('changelog builds all dated events from the repository source and escapes raw HTML', () => {
  const html = renderChangelog(markdown);
  const dates = [...markdown.matchAll(/^## (\d{4}-\d{2}-\d{2})$/gm)].map((match) => match[1]);
  const rendered = [...html.matchAll(/<time datetime="([^"]+)">/g)].map((match) => match[1]);
  assert.deepEqual(rendered, dates);
  assert.ok(dates.length > 5);
  assert.equal((html.match(/<li>/g) ?? []).length, (markdown.match(/^- /gm) ?? []).length);
  const emitted: any[] = [];
  const watched: string[] = [];
  const plugin = changelogPlugin();
  plugin.buildStart.call({ addWatchFile: (path: string) => watched.push(path) });
  plugin.generateBundle.call({ emitFile: (value: unknown) => emitted.push(value) });
  assert.equal(watched[0], fileURLToPath(new URL('CHANGELOG.md', root)));
  assert.deepEqual(emitted, [{ type: 'asset', fileName: 'changelog.html', source: html }]);
  const unsafe = renderChangelog(
    '# PixelPrint 更新日志\n\n## 2026-12-08\n\n- **说明**：<script>alert(1)</script>',
  );
  assert.doesNotMatch(unsafe, /<script>/);
  assert.match(unsafe, /<strong>说明<\/strong>：&lt;script&gt;/);
  assert.throws(() =>
    renderChangelog('# PixelPrint 更新日志\n\n## 2026-12-07\n- 旧\n## 2026-12-08\n- 新'),
  );
  assert.throws(() => renderChangelog('# PixelPrint 更新日志\n\n## 2026-12-08'));
});

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = fileURLToPath(
  new URL('preview-browser/node_modules/playwright-core/index.mjs', root),
);

/** 真实首页链接、独立日志页与窄屏返回导航，不依赖登录和业务接口。 */
test(
  'homepage opens readable changelog on desktop and mobile',
  {
    skip:
      process.env.PIXELPRINT_BROWSER_TESTS !== '1' ||
      !existsSync(chrome) ||
      !existsSync(playwright),
    timeout: 60000,
  },
  async (t) => {
    const server = createServer((req, res) => {
      const path = new URL(req.url!, 'http://local').pathname;
      if (path === '/') return res.end(landing);
      if (path === '/changelog.html') return res.end(renderChangelog(markdown));
      if (
        ['/assets/landing.css', '/assets/changelog.css', '/assets/pixelprint-mark.svg'].includes(
          path,
        )
      ) {
        res.setHeader('Content-Type', path.endsWith('.css') ? 'text/css' : 'image/svg+xml');
        return res.end(readFileSync(new URL(`web/public${path}`, root)));
      }
      res.statusCode = 404;
      res.end();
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
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error: Error) => errors.push(error.message));
    const address = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(address);
      if (width === 1440) {
        await page
          .getByRole('navigation', { name: '主导航' })
          .getByRole('link', { name: '更新日志', exact: true })
          .click();
      } else {
        await page.getByRole('link', { name: '查看更新日志', exact: true }).click();
      }
      await page.getByRole('heading', { name: '更新日志', exact: true }).waitFor();
      assert.equal(new URL(page.url()).pathname, '/changelog.html');
      await page.getByRole('heading', { name: '2026-12-08', exact: true }).waitFor();
      assert.equal(
        await page
          .locator('main')
          .evaluate((element: HTMLElement) => element.scrollWidth <= window.innerWidth),
        true,
      );
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        true,
      );
      await page.screenshot({ path: `/tmp/pixelprint-changelog-${width}.png`, fullPage: false });
      await page.getByRole('link', { name: '返回首页', exact: true }).click();
      await page.getByRole('heading', { level: 1 }).waitFor();
      assert.equal(new URL(page.url()).pathname, '/');
    }
    assert.deepEqual(errors, []);
  },
);
