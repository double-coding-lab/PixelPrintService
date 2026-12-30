import { imageRuntime } from '../src/functions/d2c/lottie/nativeLoader';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const chrome =
  process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = fileURLToPath(
  new URL('../preview-browser/node_modules/playwright-core/index.mjs', import.meta.url),
);

test(
  'Lottie 导入：文件和 URL、资源错误、同名替换与修订冲突、按需填写草稿',
  {
    skip: !existsSync(chrome) || !existsSync(playwright),
  },
  async (t) => {
    const bundle = await build({
      stdin: {
        resolveDir: fileURLToPath(new URL('..', import.meta.url)),
        loader: 'tsx',
        contents: `
        import React, { useState } from 'react';
        import { createRoot } from 'react-dom/client';
        import { ConfigProvider } from 'antd';
        import LottieImport from './web/src/workspace/LottieImport';
        import FilePreview from './web/src/workspace/FilePreview';
        function App() {
          const [revision, setRevision] = useState(3);
          const [draft, setDraft] = useState('我的草稿');
          if (location.search === '?saved') return <FilePreview sessionId="demo" fileId="saved"
            current={{fileId:'saved', path:'lottie/ch.js', kind:'source', revision:1, size:100}} />;
          return <ConfigProvider button={{autoInsertSpace: false}}>
            <LottieImport sessionId="demo" revision={revision} busy={false} paths={['lottie/ch.js']}
              onReload={() => setRevision(4)} onImported={r => setRevision(r.fileRevision)}
              onDraft={instruction => setDraft(draft + '\\n' + instruction)} />
            <textarea aria-label="对话草稿" value={draft} readOnly/>
          </ConfigProvider>;
        }
        createRoot(document.getElementById('root')).render(<App/>);
      `,
      },
      bundle: true,
      write: false,
      platform: 'browser',
      format: 'iife',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    const server = createServer((req, res) => {
      if (req.url === '/app.js') {
        res.setHeader('content-type', 'text/javascript');
        res.end(bundle.outputFiles[0].contents);
        return;
      }
      res.setHeader('content-type', 'text/html');
      res.end('<div id="root"></div><script src="/app.js"></script>');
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
    const page = await browser.newPage();
    const bodies: {
      expectedRevision: number;
      name: string;
      fileName?: string;
      fileBase64?: string;
      url?: string;
    }[] = [];
    const archiveUrl = 'https://assets.example.com/files/lottie-permanent/ch.json';
    await page.route(
      '**/api/d2c/sessions/demo/lottie-import',
      async (route: {
        request(): { postDataJSON(): (typeof bodies)[number] };
        fulfill(input: object): Promise<void>;
      }) => {
        const body = route.request().postDataJSON();
        bodies.push(body);
        if (bodies.length === 1)
          return route.fulfill({
            status: 409,
            json: { success: false, resultMessage: '文件修订冲突' },
          });
        if (bodies.length === 3)
          return route.fulfill({
            status: 400,
            json: { success: false, resultMessage: '缺少图片 images/title.png，请一起打包 ZIP。' },
          });
        await route.fulfill({
          json: {
            success: true,
            data: {
              path: `lottie/${body.name}.js`,
              imageCount: 1,
              fileRevision: body.expectedRevision + 1,
              archiveUrl,
            },
          },
        });
      },
    );
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    await page.goto(origin);
    const trigger = page.getByRole('button', { name: '导入 Lottie' });
    const dialog = page.getByRole('dialog');
    await trigger.click();
    await dialog
      .getByRole('textbox', { name: '动画地址', exact: true })
      .fill('https://assets.example.com/ch.json');
    const replace = dialog.getByRole('button', { name: '替换已有模块' });
    await replace.click();
    await dialog.getByText('文件修订冲突', { exact: true }).waitFor();
    assert.equal(await replace.isDisabled(), true);
    await dialog.getByRole('button', { name: '使用最新修订' }).click();
    await replace.click();
    await dialog.getByRole('link', { name: '打开动画 JSON' }).waitFor();
    assert.equal(
      await dialog.getByRole('link', { name: '打开动画 JSON' }).getAttribute('href'),
      archiveUrl,
    );
    assert.deepEqual(
      bodies.slice(0, 2),
      [3, 4].map((expectedRevision) => ({
        url: 'https://assets.example.com/ch.json',
        name: 'ch',
        expectedRevision,
      })),
    );
    assert.equal(await page.getByLabel('对话草稿').inputValue(), '我的草稿');
    await dialog.getByLabel('使用位置（可选）').fill('首页右上角');
    await dialog.getByRole('button', { name: '填入对话草稿' }).click();
    assert.match(
      await page.getByLabel('对话草稿').inputValue(),
      /^我的草稿\n.*首页右上角.*lottie\/ch\.js/,
    );
    await trigger.click();
    await dialog.getByText('本地文件', { exact: true }).click();
    const file = {
      name: 'local.json',
      mimeType: 'application/json',
      buffer: Buffer.from('{"v":"5.9.6"}'),
    };
    await dialog.getByLabel('动画文件').setInputFiles(file);
    await dialog.getByRole('button', { name: '导入', exact: true }).click();
    await dialog
      .getByRole('alert')
      .getByText(/缺少图片 images\/title\.png/)
      .waitFor();
    await dialog.getByLabel('动画文件').setInputFiles({
      ...file,
      name: 'local.zip',
      mimeType: 'application/zip',
      buffer: Buffer.from('sample ZIP'),
    });
    await dialog.getByRole('button', { name: '导入', exact: true }).click();
    await dialog.getByRole('link', { name: '打开动画 JSON' }).waitFor();
    await dialog.getByText('lottie/local.js', { exact: true }).waitFor();
    assert.deepEqual(
      bodies.slice(2),
      ['local.json', 'local.zip'].map((fileName, i) => ({
        name: 'local',
        expectedRevision: 5,
        fileName,
        fileBase64:
          i === 0 ? file.buffer.toString('base64') : Buffer.from('sample ZIP').toString('base64'),
      })),
    );
    await page.route(
      '**/api/d2c/sessions/demo/files/saved',
      async (route: { fulfill(input: object): Promise<void> }) => {
        await route.fulfill({
          json: {
            success: true,
            data: {
              fileId: 'saved',
              path: 'lottie/ch.js',
              kind: 'source',
              size: 100,
              revision: 1,
              content: '// Lottie JSON: ' + archiveUrl + '\nexport default {};',
            },
          },
        });
      },
    );
    await page.goto(origin + '/?saved');
    const savedLink = page.getByRole('link', { name: '打开动画 JSON' });
    await savedLink.waitFor();
    assert.equal(await savedLink.getAttribute('href'), archiveUrl);
  },
);

test(
  '真实浏览器对多份动画只探测一次 WebP，原生失败复用原图，纯矢量无公共文件',
  { skip: !existsSync(chrome) || !existsSync(playwright) },
  async (t) => {
    assert.equal(imageRuntime('rn', 0, false), undefined);
    assert.equal(imageRuntime('h5', 1, false), undefined);
    const { chromium } = await import(pathToFileURL(playwright).href);
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const helper = imageRuntime('h5', 1, true)!;
    await page.addScriptTag({
      type: 'module',
      content: helper.content + '\nwindow.choose=selectLottieImages;',
    });
    await page.waitForFunction('!!window.choose', undefined, { timeout: 5000 });
    const selected = await page.evaluate(`(async()=>{
    const original = window.Image;
    let calls=0;
    window.Image = class extends original {constructor(){super();calls++}};
    const a={assets:[{p:'a.png',ppWebp:'a.webp'},{p:'b.jpg'}]};
    const b={assets:[{p:'b.png',ppWebp:'b.webp'}]};
    const [one,two]=await Promise.all([window.choose(a),window.choose(b)]);
    await window.choose(a);
    return [calls,one.assets[0].p,one.assets[1].p,two.assets[0].p,a.assets[0].p];
  })()`);
    assert.deepEqual(selected, [1, 'a.webp', 'b.jpg', 'b.webp', 'a.png']);
    const native = imageRuntime('rn', 1, true)!;
    const { selectLottieImages } = await import(
      'data:text/javascript;base64,' + Buffer.from(native.content).toString('base64')
    );
    let n = 0;
    const decoder = {
      getSize(_url: string, _ok: unknown, fail: () => void) {
        n++;
        fail();
      },
    };
    const data = { assets: [{ p: 'original.png', ppWebp: 'a.webp' }] };
    for (let i = 0; i < 2; i++) assert.equal(await selectLottieImages(data, decoder), data);
    assert.equal(n, 1);
    // 原生接口异步成功时，同批调用只探测一次，并且不改原始动画。
    const another = await import(
      'data:text/javascript;base64,' + Buffer.from(native.content + '\n').toString('base64')
    );
    let probes = 0;
    const supported = {
      getSize(_url: string, ok: (w: number, h: number) => void) {
        probes++;
        queueMicrotask(() => ok(1, 1));
      },
    };
    const results = await Promise.all([
      another.selectLottieImages(data, supported),
      another.selectLottieImages(data, supported),
    ]);
    assert.equal(probes, 1);
    assert.equal(results[0].assets[0].p, 'a.webp');
    assert.equal(data.assets[0].p, 'original.png');
  },
);
