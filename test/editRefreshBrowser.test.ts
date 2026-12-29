import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { previewDebuggerAsset } from '../src/functions/d2c/preview/debugger';
import { injectPreviewInspector } from '../src/functions/d2c/preview/inspector';
import { createWarmPreviewRunner } from '../src/functions/d2c/preview/warmRunner';

const chrome = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/chromium',
].find((path) => path && existsSync(path));
const playwright = fileURLToPath(
  new URL('../preview-browser/node_modules/playwright-core/index.mjs', import.meta.url),
);
const draft = 'edit-00000000-0000-0000-0000-000000000001';
const ticket = (n: number) => n.toString(16).padStart(64, '0');
const base = (n: number) =>
  (n >= 10 ? '/RN_Preview/' : '/H5_Preview/') + draft + '/' + ticket(n) + '/';

test('refresh bridge requires a valid manifest and an edit route', () => {
  const digest = 'a'.repeat(64);
  const manifest = `<meta name="pp-refresh" content="${digest},pp-runtime-${digest}.js,pp-page-ab.js,-,${digest}">`;
  function injected(path: string, tag = manifest) {
    const origin = 'http://localhost';
    return injectPreviewInspector(
      Buffer.from('<head>' + tag + '</head>'),
      origin,
      'fixture',
      origin + path + previewDebuggerAsset,
    ).toString();
  }
  assert.match(injected(base(1)), /pixelprint:edit-refresh/);
  assert.doesNotMatch(injected(base(1).replace(draft, 'session')), /pixelprint:edit-refresh/);
  assert.doesNotMatch(
    injected(base(1), manifest.replace('pp-page-ab', '../other')),
    /pixelprint:edit-refresh/,
  );
});

test(
  'ticketed updates preserve live hooks, inputs and scroll, then hand off on incompatibility or timeout',
  {
    skip:
      process.env.PIXELPRINT_BROWSER_TESTS !== '1' ||
      !chrome ||
      !existsSync(playwright) ||
      !existsSync('preview-template/node_modules/vite'),
    timeout: 90000,
  },
  async (t) => {
    const runner = createWarmPreviewRunner();
    t.after(() => runner.close());
    const compile = (n: number, label: string, color: string, extraHook = false) =>
      runner.run(n === 1 ? 'initial' : 'edit', {
        files: [
          {
            path: 'App.tsx',
            content: Buffer.from(`import {useState} from 'react';
        import './style.css';
        import icon from './icon.svg';
        function Counter(){
          const [count,setCount]=useState(0);
          return <button onClick={()=>setCount(c=>c+1)}>${label}{count}</button>
        }
        export default function Page(){
          ${extraHook ? 'useState(1);' : ''}
          const [value,setValue]=useState('');
          return <main><img src={icon}/><Counter/><input value={value} onChange={e=>setValue(e.target.value)}/><input/></main>
        }`),
          },
          {
            path: 'icon.svg',
            content: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>'),
          },
          {
            path: 'style.css',
            content: Buffer.from('main{height:500vh}button{color:' + color + '}'),
          },
        ],
        target: 'h5',
        entryPath: 'App.tsx',
        unit: { outputUnit: 'vw', outputBase: 750 },
        signal: new AbortController().signal,
      });
    const a = await compile(1, 'before', 'red');
    const b = await compile(2, 'before', 'blue');
    const c = await compile(3, 'after', 'green');
    const d = await compile(4, 'changed', 'black', true);
    const native = (label: string, color: string) =>
      runner.run('native', {
        files: [
          {
            path: 'App.tsx',
            content: Buffer.from(`import {useState} from 'react';
      import {View, Text, StyleSheet} from 'react-native';
      const styles=StyleSheet.create({label:{color:'${color}'}});
      export default function Page(){
        const [n,setN]=useState(0);
        return <View><Text style={styles.label} onPress={()=>setN(n+1)}>${label}{n}</Text></View>
      }`),
          },
        ],
        target: 'rn',
        entryPath: 'App.tsx',
        unit: { outputUnit: 'px', outputBase: 750 },
        signal: new AbortController().signal,
      });
    const builds = [
      a,
      b,
      c,
      d,
      d,
      d,
      d,
      d,
      d,
      await native('start', 'red'),
      await native('end', 'blue'),
    ];
    const urls = builds.map((_, i) => base(i + 1) + 'index.html');
    const app = await build({
      stdin: {
        loader: 'tsx',
        resolveDir: process.cwd(),
        contents: `
        import React from 'react';
        import {createRoot} from 'react-dom/client';
        import {EditWorkspacePreviewFrames} from './web/src/workspace/EditWorkspace';
        const root=createRoot(document.getElementById('root'));
        const urls=${JSON.stringify(urls)};
        const shown=url=>window.shown=urls.indexOf(url)+1;
        window.show=(n)=>root.render(<EditWorkspacePreviewFrames url={urls[n-1]} revision={n}
          expiresAt={n===7?'2000-01-01':'2099-01-01'} entryPath={n>=6?'Other.tsx':'App.tsx'}
          width={400} inspectorRef={null} onShown={shown}/>);
        show(1);
      `,
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      outfile: 'app.js',
      define: { 'process.env.NODE_ENV': '"production"' },
      plugins: [
        {
          name: 'skip-editor',
          setup(builder) {
            builder.onResolve({ filter: /^\.\/CodeEditor$/ }, () => ({
              path: 'stub',
              namespace: 'stub',
            }));
            builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
              contents: 'export default ()=>null',
            }));
          },
        },
      ],
    });
    const navigations: number[] = [];
    const scripts: number[] = [];
    const server = createServer((req, res) => {
      const path = req.url!;
      if (path === '/')
        return res.end(
          '<!doctype html><link rel="icon" href="data:,"><div id="root"></div><script src="/app.js"></script>',
        );
      if (path === '/app.js') {
        res.setHeader('Content-Type', 'text/javascript');
        return res.end(app.outputFiles.find((file) => file.path.endsWith('.js'))!.contents);
      }
      const n = urls.findIndex((_, i) => path.startsWith(base(i + 1))) + 1;
      const file = builds[n - 1]?.find((file) => path === base(n) + file.path);
      if (!file) return res.writeHead(404).end();
      const origin = 'http://' + req.headers.host;
      const prefix = origin + base(n);
      res.setHeader('Content-Type', file.mimeType);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'no-store');
      if (file.path.startsWith('pp-page-')) scripts.push(n);
      if (file.path !== 'index.html') return res.end(file.content);
      if (req.headers['sec-fetch-dest'] === 'iframe') navigations.push(n);
      else {
        if (n === 5) return res.end('<html>invalid</html>');
        if (n === 9) return;
      }
      res.setHeader(
        'Content-Security-Policy',
        `sandbox allow-scripts; default-src 'none'; script-src ${prefix} 'nonce-fixture'; style-src 'unsafe-inline' ${prefix}; img-src ${prefix}; connect-src 'none'; base-uri 'none'; frame-ancestors 'self'`,
      );
      res.end(
        injectPreviewInspector(file.content, origin, 'fixture', prefix + previewDebuggerAsset),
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
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error: Error) => errors.push(error.message));
    page.on('console', (msg: { type(): string; text(): string }) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });
    page.setDefaultTimeout(7000);
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    await page.goto('http://127.0.0.1:' + address.port);
    async function show(n: number) {
      await page.evaluate((id: number) => (window as any).show(id), n);
      await page.waitForFunction((id: number) => (window as any).shown === id, n);
      assert.deepEqual(errors, []);
    }
    await page.waitForFunction(() => (window as any).shown === 1);
    const frame = page.frameLocator('iframe');
    assert.equal(
      await page
        .locator('iframe')
        .evaluate((node: HTMLIFrameElement) => node.contentDocument === null),
      true,
    );
    await frame.locator('button').click();
    await frame.locator('input').first().fill('controlled');
    await frame.locator('input').last().fill('native');
    await frame.locator('main').evaluate(() => window.scrollTo(0, 140));
    for (const n of [2, 3]) {
      await show(n);
      assert.deepEqual(navigations, [1]);
      assert.equal(await frame.locator('button').textContent(), n === 2 ? 'before1' : 'after1');
      assert.equal(
        await frame.locator('button').evaluate((node: Element) => getComputedStyle(node).color),
        n === 2 ? 'rgb(0, 0, 255)' : 'rgb(0, 128, 0)',
      );
      assert.equal(await frame.locator('input').first().inputValue(), 'controlled');
      assert.equal(await frame.locator('input').last().inputValue(), 'native');
      assert.equal(await frame.locator('main').evaluate(() => scrollY), 140);
      assert.equal(
        await frame.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth),
        8,
      );
    }
    assert.deepEqual(scripts, [1, 3]);
    for (const n of [4, 5, 6, 7, 8, 9]) {
      await show(n);
      assert.equal(navigations.at(-1), n);
    }
    assert.equal(await frame.locator('button').textContent(), 'changed0');
    assert.equal(await frame.locator('input').first().inputValue(), '');
    await show(10);
    await frame.getByText('start0').click();
    await frame.getByText('start1').waitFor();
    await show(11);
    assert.equal(navigations.at(-1), 10);
    assert.equal(
      await frame.getByText('end1').evaluate((node: Element) => getComputedStyle(node).color),
      'rgb(0, 0, 255)',
    );
  },
);
