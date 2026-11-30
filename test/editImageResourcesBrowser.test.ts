import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
const root = fileURLToPath(new URL('..', import.meta.url));
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = fileURLToPath(
  new URL('../preview-browser/node_modules/playwright-core/index.mjs', import.meta.url),
);

test(
  '广场/作品库/个人作品在线编辑展示只读图片，图片导航保留源码草稿且不触发写入和编译',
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
        contents: `import React from'react';import{createRoot}from'react-dom/client';import{App,ConfigProvider}from'antd';import{EditWorkspaceSurface}from'./web/src/workspace/EditWorkspace';import './web/src/styles.css';import './web/src/workspace/editWorkspace.css';
    const root=createRoot(document.getElementById('root'));window.mount=rootPath=>root.render(<ConfigProvider><App><div data-edit-root={rootPath}><EditWorkspaceSurface key={rootPath} embedded sessionId="source" options={{root:rootPath,detached:true}} onClose={()=>{}} onApplied={()=>{}}/></div></App></ConfigProvider>);window.mount('/plaza/sessions/source/edit');`,
      },
      bundle: true,
      write: false,
      outfile: '/tmp/edit-image-resources/app.js',
      format: 'iife',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"development"' },
      plugins: [
        {
          name: 'editor-fixture',
          setup(b) {
            b.onResolve({ filter: /^\.\/CodeEditor$/ }, () => ({
              path: 'editor',
              namespace: 'fixture',
            }));
            b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
              contents: `import React from'react';export default function Editor({files,path,onChange}){return <textarea aria-label="源码草稿" value={files.find(f=>f.path===path)?.content??''} onChange={e=>onChange(path,e.target.value)}/>}`,
              loader: 'tsx',
              resolveDir: root,
            }));
          },
        },
      ],
    });
    const writes: string[] = [];
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
      'base64',
    );
    const server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://localhost');
      if (url.pathname === '/app.js' || url.pathname === '/app.css') {
        const css = url.pathname.endsWith('.css');
        res.setHeader('Content-Type', css ? 'text/css' : 'text/javascript');
        return res.end(bundle.outputFiles.find((f) => f.path.endsWith(css ? '.css' : '.js'))!.text);
      }
      if (url.pathname === '/image.png') {
        res.setHeader('Content-Type', 'image/png');
        return res.end(png);
      }
      if (url.pathname.startsWith('/api/d2c/')) {
        writes.push(`${req.method} ${url.pathname}`);
        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'DELETE') return res.end(JSON.stringify({ success: true, data: {} }));
        const copy = {
          editId: 'draft',
          revision: 1,
          baseFileRevision: 1,
          target: 'h5',
          expiresAt: '2099-01-01',
          entryPath: 'src/App.tsx',
          entries: ['src/App.tsx'],
          files: [{ path: 'src/App.tsx', content: 'original' }],
          images: [
            {
              path: 'static/a.png',
              size: png.length,
              mimeType: 'image/png',
              url: `http://${req.headers.host}/image.png`,
            },
            { path: 'static/b.webp', size: 10, mimeType: 'image/webp', url: null },
            {
              path: 'static/unsafe.svg',
              size: 10,
              mimeType: 'image/svg+xml',
              url: 'javascript:alert(1)',
            },
          ],
          preview: { status: 'idle' },
        };
        return res.end(JSON.stringify({ success: true, data: copy }));
      }
      res.setHeader('Content-Type', 'text/html');
      res.end(
        '<!doctype html><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script>',
      );
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      return new Promise<void>((r) => server.close(() => r()));
    });
    const { chromium } = await import(pathToFileURL(playwright).href);
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(8000);
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    for (const rootPath of [
      '/plaza/sessions/source/edit',
      '/versions/version/edit',
      '/my-works/work/edit',
    ]) {
      if (rootPath !== '/plaza/sessions/source/edit')
        await page.evaluate((rootPath) => (window as any).mount(rootPath), rootPath);
      await page.locator(`[data-edit-root="${rootPath}"] textarea`).waitFor();
      await page.getByLabel('源码草稿').fill('unsaved draft');
      const before = writes.length;
      await page.getByText('图片 3', { exact: true }).click();
      const resources = page.getByRole('region', { name: '副本图片资源' });
      await resources.getByText('只读', { exact: true }).waitFor();
      await resources.getByAltText('static/a.png', { exact: true }).waitFor();
      await page.waitForFunction(() => {
        const img = document.querySelector('.edit-image-thumb img');
        return img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0;
      });
      assert.equal(await resources.locator('a').count(), 1);
      assert.equal(await resources.locator('img[src^="javascript:"]').count(), 0);
      await resources.getByAltText('static/a.png', { exact: true }).click();
      await page.locator('.ant-image-preview').waitFor();
      await page.locator('.ant-image-preview-close').click();
      await resources.getByLabel('搜索图片资源').fill('b.webp');
      assert.equal(await resources.locator('.edit-image-item').count(), 1);
      await resources.getByLabel('搜索图片资源').fill('not-found');
      await resources.getByText('没有匹配的图片', { exact: true }).waitFor();
      await page.getByText('源码', { exact: true }).click();
      assert.equal(await page.getByLabel('源码草稿').inputValue(), 'unsaved draft');
      assert.equal(writes.length, before);
      await page.getByText('图片 3', { exact: true }).click();
      await page.keyboard.press('Control+Shift+F');
      await page.getByRole('region', { name: '副本全文搜索' }).waitFor();
      assert.equal((await page.getByText('全文搜索', { exact: true }).count()) > 0, true);
    }
  },
);
