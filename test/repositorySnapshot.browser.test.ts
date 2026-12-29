import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = fileURLToPath(
  new URL('../preview-browser/node_modules/playwright-core/index.mjs', import.meta.url),
);

test(
  'files panel keeps drafts isolated, ignores late snapshots and stays on failure',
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
        contents: `
      import React,{useMemo,useState} from 'react';
      import {createRoot} from 'react-dom/client';
      import {App,ConfigProvider} from 'antd';
      import FilesPanel from './web/src/workspace/FilesPanel';
      import {SessionBranchContext} from './web/src/workspace/SessionBranchContext';
      import {createSessionDraft} from './web/src/workspace/sessionDraft';
      const original={url:'https://github.com/example/demo.git',root:'app',branch:'main',sha:'a'.repeat(40)};
      const branches={original,feature:{...original,branch:'feature/ui',sha:'b'.repeat(40)},latest:{...original,sha:'c'.repeat(40)}};
      window.result='unchanged';
      window.calls=[];
      window.fetch=async (path,options)=>{
        const response=(data)=>Response.json({success:true,data});
        if(path.endsWith('/files'))return response({fileRevision:3,files:[]});
        const input=JSON.parse(options.body);
        window.calls.push(input);
        if(!input.target)return response({heads:[original,branches.feature].map(({branch,sha})=>({branch,sha}))});
        if(window.result==='failed')return Response.json({success:false,resultMessage:'拉取失败'},{status:409});
        const sessionId=input.target.branch==='feature/ui'?'feature':window.result==='unchanged'?'original':'latest';
        // Ignore cancellation at the transport layer to exercise late-result suppression.
        if(window.result==='wait')await new Promise(resolve=>window.finish=resolve);
        return response({workspaceId:'workspace',sessionId,repository:branches[sessionId],reused:sessionId!=='latest'});
      };
      function Workbench(){
        const [session,setSession]=useState('original');
        const [busy,setBusy]=useState(false);
        window.setBusy=setBusy;
        const draft=useMemo(()=>{
          const d=createSessionDraft('workspace',session);d.bindActor('alice');return d;
        },[session]);
        const [,refresh]=useState(0);
        return <App>
          <output>{session}</output>
          <textarea key={session} aria-label="草稿" defaultValue={draft.text} onChange={e=>{draft.setText(e.target.value);refresh(v=>v+1)}}/>
          <SessionBranchContext.Provider value={{preferredWorkspaceId:'workspace',disabled:busy||!!draft.text,onOpenSession:(w,id)=>setSession(id)}}>
            <FilesPanel key={session} sessionId={session} repository={branches[session]} busy={busy} refresh={0}/>
          </SessionBranchContext.Provider>
        </App>
      }
      createRoot(document.getElementById('root')).render(<ConfigProvider theme={{token:{motion:false}}}><Workbench/></ConfigProvider>);
    `,
      },
      jsx: 'automatic',
      bundle: true,
      write: false,
      platform: 'browser',
      format: 'iife',
      loader: { '.css': 'empty' },
      define: { 'process.env.NODE_ENV': '"production"' },
      plugins: [
        {
          name: 'unrelated-panels',
          setup(builder) {
            builder.onResolve(
              {
                filter:
                  /^\.\/(EditWorkspace|SessionPreviewPanel|VersionsPanel|EditImageResources|PreviewDiagnostics|DesignReferencePanel|FilePreview|ValidationNotice)$/,
              },
              (args) => ({ path: args.path, namespace: 'stub' }),
            );
            builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
              contents: 'export default function Stub(){return null}',
            }));
          },
        },
      ],
    });
    const { chromium } = await import(pathToFileURL(playwright).href);
    const browser = await chromium.launch({ executablePath: chrome, headless: true });

    const page = await browser.newPage({ viewport: { width: 980, height: 760 } });
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    t.after(() => browser.close());
    page.on('pageerror', (error: Error) => errors.push(error.message));
    await page.route('**/*', (route: any) =>
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' }),
    );
    await page.goto('http://127.0.0.1/');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const button = (name: string) => page.getByRole('button', { name });
    const draft = page.getByLabel('草稿');
    const current = (id: string) =>
      page.waitForFunction(
        (expected: string) => document.querySelector('output')?.textContent === expected,
        id,
      );
    const mode = (value: string) =>
      page.evaluate((value: string) => {
        (window as any).result = value;
      }, value);
    async function switchTo(branch: string) {
      await button('切换分支').click();
      await button('加载分支').click();
      await page.getByRole('combobox', { name: '远端分支' }).click();
      await page.keyboard.type(branch);
      await page.keyboard.press('Enter');
      await button('打开所选分支').click();
    }
    await draft.fill('main draft');
    await page.evaluate(() => (window as any).setBusy(true));
    await page.waitForFunction(() =>
      document.querySelector('.repo-snapshot-actions button:disabled'),
    );
    assert.ok(await button('刷新远端').isDisabled());
    await page.evaluate(() => (window as any).setBusy(false));
    await mode('failed');
    await button('刷新远端').click();
    await page.getByText('请先核对未保存的内容').waitFor();
    await button('检查并打开最新版本').click();
    await page.getByText('拉取失败').waitFor();
    assert.equal(await draft.inputValue(), 'main draft');
    await mode('unchanged');
    await button('检查并打开最新版本').click();
    await page.getByText(/远端没有新提交/).waitFor();
    await page.locator('.dialog-actions button').first().click();
    await mode('wait');
    await button('刷新远端').click();
    await button('检查并打开最新版本').click();
    await page.waitForFunction(() => !!(window as any).finish);
    await page.locator('.dialog-actions button').first().click();
    await mode('unchanged');
    await switchTo('feature/ui');
    await current('feature');
    assert.equal(await draft.inputValue(), '');
    await draft.fill('feature draft');
    await page.evaluate(() => (window as any).finish());
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    assert.equal(await page.locator('output').innerText(), 'feature');
    await switchTo('main');
    await current('original');
    assert.equal(await draft.inputValue(), 'main draft');
    await switchTo('feature/ui');
    await current('feature');
    assert.equal(await draft.inputValue(), 'feature draft');
    await switchTo('main');
    await current('original');
    await mode('updated');
    await button('刷新远端').click();
    await button('检查并打开最新版本').click();
    await current('latest');
    assert.equal(await draft.inputValue(), '');
    assert.ok(
      await page.evaluate(() =>
        (window as any).calls.every(
          (call: any) => call.source.root === 'app' && call.fileRevision === 3,
        ),
      ),
    );
    assert.deepEqual(errors, []);
  },
);
