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

test(
  '重新生成按钮：防止重复提交、失败可重试、更新后显示图片且冻结版本只读',
  {
    skip: !existsSync(chrome) || !existsSync(playwright),
  },
  async (t) => {
    const bundle = await build({
      stdin: {
        resolveDir: root,
        loader: 'tsx',
        contents: `
    import React,{useState} from 'react';import{createRoot}from'react-dom/client';import{flushSync}from'react-dom';
    import Panel from './web/src/workspace/DesignReferencePanel';
    import './web/src/workspace/designReference.css';
    window.calls=0;window.release=()=>{};
    function App(){const[files,setFiles]=useState([]);const[readonly,setReadonly]=useState(false);
      window.freeze=()=>setReadonly(true);
      return <Panel files={files} onRegenerate={readonly?undefined:async()=>{
        window.calls++;await new Promise(resolve=>window.release=resolve);
        if(window.calls===1)throw new Error('截图提交失败，请重试');
        setFiles([{fileId:'root',path:'design-reference/root-1_2.png',kind:'asset',revision:2,size:100,url:'/image.svg'}]);
      }}/>}
    flushSync(()=>createRoot(document.getElementById('root')).render(<App/>));
  `,
      },
      bundle: true,
      write: false,
      outfile: '/tmp/reference-regenerate/app.js',
      platform: 'browser',
      format: 'iife',
      define: { 'process.env.NODE_ENV': '"development"' },
    });
    const server = createServer((req, res) => {
      const ext = req.url === '/app.js' ? '.js' : req.url === '/app.css' ? '.css' : null;
      res.setHeader(
        'Content-Type',
        ext === '.js'
          ? 'text/javascript'
          : ext === '.css'
            ? 'text/css'
            : req.url === '/image.svg'
              ? 'image/svg+xml'
              : 'text/html',
      );
      res.end(
        ext
          ? bundle.outputFiles.find((f) => f.path.endsWith(ext))!.text
          : req.url === '/image.svg'
            ? '<svg xmlns="http://www.w3.org/2000/svg" width="375" height="1000"><rect width="375" height="1000" fill="#c3d4f7"/></svg>'
            : '<link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script>',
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
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    const button = page.locator('.design-reference-actions button');
    await button.click();
    await page.waitForFunction('window.calls === 1');
    assert.equal(await button.isEnabled(), false);
    await page.evaluate('window.release()');
    await page.getByText('截图提交失败，请重试', { exact: true }).waitFor();
    await button.click();
    await page.waitForFunction('window.calls === 2');
    await page.evaluate('window.release()');
    await page.getByAltText('原设计稿截图，节点 1:2', { exact: true }).waitFor();
    await page.getByText('已开始生成，进度可在对话中查看。', { exact: true }).waitFor();
    const meta = page.locator('.design-reference-meta');
    await meta.getByText('375 × 1000 px').waitFor();
    for (const width of [545, 320]) {
      await page.setViewportSize({ width, height: 720 });
      assert.ok(
        await meta.evaluate(
          (el: HTMLElement) => el.offsetHeight <= 34 && el.scrollWidth <= el.clientWidth,
        ),
      );
    }
    await meta.getByRole('button', { name: /截图详情/ }).click();
    await page.getByRole('tooltip').getByText('节点 1:2 · 图片修订 r2').waitFor();
    await page.evaluate('window.freeze()');
    await page.waitForFunction(() => !document.querySelector('.design-reference-actions'));
    assert.equal(await button.count(), 0);
  },
);
