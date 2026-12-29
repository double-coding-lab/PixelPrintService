import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = fileURLToPath(
  new URL('../preview-browser/node_modules/playwright-core/index.mjs', import.meta.url),
);

/** 真实资源组件配隔离数据；菜单里的模态操作仍在收起菜单后保持，图片只读浏览。 */
test(
  'compact actions preserve dialogs and publishing; session resources show searchable thumbnails',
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
        contents: `
    import React,{useState} from 'react';import {createRoot} from 'react-dom/client';import {Button,Modal} from 'antd';
    import ActionMenu from './web/src/components/ActionMenu';import FilesPanel from './web/src/workspace/FilesPanel';
    import SessionSharing from './web/src/workspace/SessionSharing';import './web/src/styles.css';import './web/src/components/actionMenu.css';import './web/src/workspace/sessionResources.css';import './web/src/workspace/editWorkspace.css';import './web/src/workspace/sessionFeedback.css';import './web/src/workspace/versions.css';
    import './web/src/workspace/repository.css';
    function Fixture(){
      const [repo,setRepo]=useState(false);
      const [referenced,setReferenced]=useState('');
      const[open,setOpen]=useState(false);return <>
      <ActionMenu label="会话操作"><Button onClick={()=>setOpen(true)}>打开操作对话框</Button><SessionSharing sessionId="demo"/><Modal title="操作对话框" open={open} onCancel={()=>setOpen(false)} onOk={()=>setOpen(false)}><input aria-label="对话框输入"/></Modal></ActionMenu>
      <div style={{height:600,display:'flex'}}><FilesPanel key={String(repo)} sessionId="demo" refresh={0} busy={repo}
        repository={repo ? {url:'https://github.com/example/demo.git',root:'apps/site',branch:'main',sha:'1234567890'} : undefined}
        onReference={setReferenced}/></div>
      <button onClick={()=>setRepo(true)}>查看仓库会话</button><output>{referenced}</output></>};
    createRoot(document.getElementById('root')).render(<Fixture/>);`,
        resolveDir: root,
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      outfile: '/tmp/compact-ui/app.js',
      platform: 'browser',
      format: 'iife',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"development"' },
      plugins: [
        {
          name: 'isolate-heavy-previews',
          setup(builder) {
            builder.onResolve(
              { filter: /^\.\/(?:SessionPreviewPanel|CodeEditor|VersionsPanel|FilePreview)$/ },
              (args) => ({ path: args.path, namespace: 'fixture' }),
            );
            builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
              contents: 'export default function Stub({tabs}){return tabs??null}',
              loader: 'js',
            }));
          },
        },
      ],
    });
    let published = false;
    let writes = 0;
    const server = createServer((req, res) => {
      const path = new URL(req.url!, 'http://local').pathname;
      if (path === '/app.js' || path === '/app.css') {
        res.setHeader('Content-Type', path.endsWith('.js') ? 'text/javascript' : 'text/css');
        return res.end(bundle.outputFiles.find((file) => file.path.endsWith(path.slice(4)))!.text);
      }
      const send = (data: unknown) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, data }));
      };
      if (path.endsWith('/sharing')) {
        if (req.method === 'PUT') {
          published = !published;
          writes++;
        }
        return send({
          canManage: true,
          public: published,
          shareId: published ? 'public-demo' : null,
        });
      }
      if (path === '/api/d2c/sessions/demo/files')
        return send({
          fileRevision: 1,
          files: [
            { fileId: 'code', path: 'src/App.tsx', kind: 'source', size: 10, revision: 1 },
            { fileId: 'json', path: 'lottie/ch.json', kind: 'source', size: 11, revision: 1 },
            ...['red', 'blue'].map((name) => ({
              fileId: name,
              path: 'assets/' + name + '.png',
              kind: 'asset',
              size: 100,
              revision: 1,
              mimeType: 'image/png',
              url: 'http://' + req.headers.host + '/' + name + '.png',
            })),
          ],
        });
      if (path.endsWith('.png')) {
        res.setHeader('Content-Type', 'image/svg+xml');
        return res.end(
          '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="' +
            (path.includes('red') ? '#ef4444' : '#3b82f6') +
            '"/></svg>',
        );
      }
      res.setHeader('Content-Type', 'text/html');
      res.end(
        '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"><style>.files-panel{flex:1}</style><div id="root"></div><script src="/app.js"></script>',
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
    const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
    page.setDefaultTimeout(7000);
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    const trigger = page.getByRole('button', { name: '会话操作', exact: true });
    await trigger.click();
    await page.getByRole('button', { name: '发布到广场', exact: true }).click();
    await page.getByText('从广场下架', { exact: true }).waitFor();
    assert.equal(writes, 1);
    await page.getByRole('button', { name: '打开操作对话框', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '操作对话框', exact: true });
    await dialog.getByLabel('对话框输入').fill('保持对话框状态');
    await dialog.getByRole('button', { name: /Cancel|取\s*消/ }).click();
    await dialog.waitFor({ state: 'hidden' });
    if ((await trigger.getAttribute('aria-expanded')) === 'true') await trigger.click();
    await page.locator('.action-menu-actions').waitFor({ state: 'hidden' });
    await page.getByText('源码与资源', { exact: true }).click();
    const filesTree = page.getByRole('navigation', { name: '会话文件' });
    await filesTree.getByText('App.tsx', { exact: true }).waitFor();
    const animation = filesTree.getByText('ch.json', { exact: true });
    assert.equal(await animation.count(), 0);
    await filesTree.getByRole('button', { name: '显示全部' }).click();
    await animation.waitFor();
    await filesTree.getByRole('button', { name: '仅看代码' }).click();
    await animation.waitFor({ state: 'hidden' });
    await page.getByText('图片 2', { exact: true }).click();
    const images = page.getByRole('region', { name: '会话图片资源', exact: true });
    await images.getByAltText('assets/red.png', { exact: true }).waitFor();
    assert.equal(await images.locator('img').count(), 2);
    assert.equal(await images.locator('img').first().getAttribute('loading'), 'lazy');
    await images.getByLabel('搜索图片资源').fill('blue');
    assert.equal(await images.locator('img').count(), 1);
    await images.getByLabel('搜索图片资源').fill('');
    await images.getByAltText('assets/red.png', { exact: true }).click();
    await page.locator('.ant-image-preview').waitFor();
    await page.locator('.ant-image-preview-close').click();
    await page.locator('.ant-image-preview-mask').waitFor({ state: 'hidden' });
    for (const width of [1000, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.screenshot({ path: `/tmp/session-resource-gallery-${width}.png` });
      assert.equal(
        await images.evaluate(
          (node: HTMLElement) => node.getBoundingClientRect().right <= window.innerWidth,
        ),
        true,
      );
    }
    await page.getByText('查看仓库会话').click();
    await page.locator('.repo-meta').getByText('/apps/site', { exact: true }).waitFor();
    await page.locator('.file-tree-name').filter({ hasText: 'App.tsx' }).click();
    await page.locator('.repo-meta').getByText('apps/site/src/App.tsx', { exact: true }).waitFor();
    const editing = page.getByRole('button', { name: '在线编辑', exact: true });
    assert.equal(await editing.isEnabled(), true);
    assert.equal(await editing.getAttribute('title'), '编辑 src/App.tsx');
    await page.getByRole('button', { name: '引用到对话' }).click();
    assert.equal(await page.locator('output').textContent(), 'src/App.tsx');
    assert.equal(writes, 1);
    assert.deepEqual(errors, []);
  },
);
