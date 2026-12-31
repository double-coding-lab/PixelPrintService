import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { discoverPreviewScenes } from '../src/functions/d2c/preview/scenes';
import { injectPreviewInspector } from '../src/functions/d2c/preview/inspector';
import { sceneQuery } from '../src/shared/previewScenes';

const entryPath = 'pages/home/index.tsx';
const files = {
  [entryPath]: `import Coupon from './Coupon';
 // @param user 用户身份 new=新用户 old=老用户
 // @param fake 无效 fake=无效
 const query=new URLSearchParams(window.location.search);
 const who=query.get('user')||'new';
 const ignored=query.get('token')||'secret';
 const name = 'not a parameter';
 export default ()=><button onClick={open}>活动规则</button>`,
  'pages/home/Coupon.tsx': `import './index';
 // @param status 优惠券状态 available=待领取 claimed=已领取 reviewing=审核中
 const status=props.route?.params?.status;
 if(status==='soldOut')show();
 export default ()=><Pressable accessibilityLabel="领取优惠券" onPress={claim}/>`,
  'pages/other/index.tsx': `const other=params.other||'bad'`,
};
function discover() {
  return discoverPreviewScenes(
    entryPath,
    Object.entries(files).map(([path, content]) => ({
      path,
      kind: 'source',
      content,
      objectLocator: null,
      sha256: '',
      size: Buffer.byteLength(content),
    })),
    async (file) => {
      assert.doesNotMatch(file.path, /other/);
      return file.content;
    },
  );
}
test('仅解析入口和依赖中的真实参数与静态点击项，忽略循环、敏感字段和空声明', async () => {
  const info = await discover();
  assert.deepEqual(
    info.groups.map((g) => g.label),
    ['用户身份', '优惠券状态'],
  );
  assert.deepEqual(
    info.groups[1].options.map((o) => o.value),
    ['available', 'claimed', 'reviewing', 'soldOut'],
  );
  assert.deepEqual(info.actions, ['活动规则', '领取优惠券']);
});
test('只追加合法参数，保留中文、同名键、编码和空值，禁止跨入口及凭据', () => {
  const query = sceneQuery('?city=上海&tag=a%26b&tag=');
  assert.equal(query, 'city=%E4%B8%8A%E6%B5%B7&tag=a%26b&tag=');
  for (const invalid of [
    '%74oken=x',
    'secret=abc',
    '?=a',
    'a=%xx',
    'https://example.com',
    '#a',
    'a=' + '中'.repeat(300),
  ])
    assert.throws(() => sceneQuery(invalid));
});
test('从惰性初始化参数中识别测试选项，保留默认行为，无需测试按钮或源码标注', async () => {
  const code = `export default function Page(){
    const [mode]=React.useState(()=>{try{return new URLSearchParams(window.location.search).get('mode')}catch{return null}});
    const locked=mode!=='open';return <div>{locked}</div>;}`;
  const info = await discoverPreviewScenes(
    entryPath,
    [
      {
        path: entryPath,
        kind: 'source',
        content: code,
        objectLocator: null,
        sha256: '',
        size: code.length,
      },
    ],
    async () => code,
  );
  assert.deepEqual(info.groups, [
    { key: 'mode', label: 'mode', options: [{ value: 'open', label: 'open' }] },
  ]);
});
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = resolve('preview-browser/node_modules/playwright-core/index.mjs');
test(
  '工作台场景按钮即时生效，手填参数和链接独立应用，切换和恢复不导航',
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
        resolveDir: process.cwd(),
        loader: 'tsx',
        contents: `
 import React from 'react';
 import {createRoot} from 'react-dom/client';
 import Panel from './web/src/workspace/FilesPanel';import './web/src/theme.css';import './web/src/workspace/versions.css';
 import './web/src/workspace/phonePreview.css';import './web/src/workspace/sessionFeedback.css';import './web/src/workspace/previewScenes.css';
 createRoot(document.querySelector('#root')).render(<div className="wb-detail"><Panel sessionId="s" refresh={0} onLottieDraft={s=>document.title=s}/></div>);`,
      },
      plugins: [
        {
          name: 'isolate-editor',
          setup(builder) {
            builder.onResolve({ filter: /^\.\/(?:EditWorkspace|FilePreview)$/ }, (args) => ({
              path: args.path,
              namespace: 'fixture',
            }));
            builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
              contents: 'export default function Stub(){ return null; }',
            }));
          },
        },
      ],
      bundle: true,
      write: false,
      outfile: 'app.js',
      platform: 'browser',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    const { chromium } = await import(pathToFileURL(playwright).href);
    const browser = await chromium.launch({ executablePath: chrome });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 920, height: 850 } });
    page.setDefaultTimeout(6000);
    const origin = 'http://127.0.0.1:8080';
    let documents = 0,
      tickets = 0,
      loads = 0;
    const info = await discover();
    const current = { previewId: 'p', entryPath, fileRevision: 1, status: 'ready', target: 'h5' };
    await page.route('**/*', async (route: any) => {
      const url = new URL(route.request().url());
      if (url.pathname.startsWith('/api/')) {
        let data: unknown = { current, lastReady: null, entries: [entryPath], fileRevision: 1 };
        if (url.pathname.endsWith('/files'))
          data = {
            files: [{ path: entryPath, fileId: 'f', kind: 'source', revision: 1 }],
            fileRevision: 1,
          };
        if (url.pathname.endsWith('/versions')) data = { rows: [], page: 1, total: 0 };
        if (url.pathname.endsWith('/ticket')) {
          tickets++;
          data = {
            url: '/H5_Preview/p/token/index.html',
            expiresAt: new Date(Date.now() + 120000).toISOString(),
          };
        }
        if (url.pathname.endsWith('/scenes')) {
          loads++;
          data = { ...info, scope: 'test' };
        }
        return route.fulfill({ json: { success: true, data } });
      }
      if (url.pathname.startsWith('/H5_Preview/')) {
        documents++;
        return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: injectPreviewInspector(
            Buffer.from(
              `<html><head></head><body><button onclick="this.textContent='已打开'">活动规则</button><output></output><script>window.__ppApplyScene=q=>{document.querySelector('output').textContent=q?'?'+q:'默认'};window.__ppApplyScene('')</script></body></html>`,
            ),
            origin,
            'fixture',
          ),
        });
      }
      if (url.pathname === '/app.js' || url.pathname === '/app.css')
        return route.fulfill({
          contentType: url.pathname.endsWith('js') ? 'text/javascript' : 'text/css',
          body: bundle.outputFiles.find((f) => f.path.endsWith(url.pathname))!.text,
        });
      return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: '<link rel="stylesheet" href="/app.css"><style>body{font:14px system-ui}.icon{width:16px;height:16px}.session-preview{height:770px}</style><div id="root"></div><script src="/app.js"></script>',
      });
    });
    await page.goto(origin);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const frame = page.frameLocator('iframe[title="当前会话浏览器预览"]');
    await frame.getByText('默认').waitFor();
    const previewUrl = () => frame.locator('output').evaluate(() => location.href);
    const documentUrl = await previewUrl();
    await button('新用户').waitFor();
    assert.equal(loads, 1);
    assert.equal(await button('场景测试').getAttribute('aria-expanded'), 'true');
    const input = page.getByLabel('自定义 URL 参数');
    await page.locator('.pp-scenes summary').click();
    assert.equal(await button('应用').count(), 0);
    await button('新用户').click();
    await frame.getByText('?user=new', { exact: true }).waitFor();
    assert.equal(await input.inputValue(), '');
    assert.equal(await button('应用').count(), 0);
    await button('老用户').click();
    await frame.getByText('?user=old', { exact: true }).waitFor();
    await button('老用户').click();
    await frame.getByText('默认').waitFor();
    await button('新用户').click();
    await input.fill('count=3');
    await button('已领取').click();
    assert.equal(await input.inputValue(), 'count=3');
    await frame.getByText('?user=new&status=claimed').waitFor();
    // 两组场景同时存在时，第三种状态也直接生效。手填草稿和实际预览地址都不能被覆盖。
    await button('审核中').click();
    await frame.getByText('?user=new&status=reviewing', { exact: true }).waitFor();
    assert.equal(await input.inputValue(), 'count=3');
    assert.equal(await previewUrl(), documentUrl);
    assert.equal(loads, 1);
    await button('已领取').click();
    await frame.getByText('?user=new&status=claimed', { exact: true }).waitFor();
    await button('活动规则').click();
    await frame.getByText('已打开').waitFor();
    await button('将已应用参数加入对话').click();
    assert.match(await page.title(), /user=new&status=claimed/);
    await button('保存场景').click();
    await page.getByLabel('场景名称').fill('新客已领取');
    await button('保存').click();
    await button('恢复默认').click();
    await frame.getByText('默认').waitFor();
    await button('关闭场景测试').click();
    assert.equal(await button('场景测试').getAttribute('aria-expanded'), 'false');
    await button('场景测试').click();
    await button('新客已领取').click();
    await frame.getByText('?user=new&status=claimed').waitFor();
    await page.locator('.pp-scenes summary').click();
    assert.equal(await input.inputValue(), '');
    await input.fill('count=3');
    assert.equal(await frame.locator('output').textContent(), '?user=new&status=claimed');
    await button('应用').click();
    await frame.getByText('?count=3', { exact: true }).waitFor();
    await input.fill('https://example.test/path?token=bad');
    assert.ok(await button('应用').isDisabled());
    await button('待领取').click();
    await frame.getByText('?count=3&status=available', { exact: true }).waitFor();
    assert.equal(await input.inputValue(), 'https://example.test/path?token=bad');
    await input.fill('https://example.test/path?city=上海&tag=1&tag=2#section');
    await button('应用').click();
    await frame.getByText('?city=%E4%B8%8A%E6%B5%B7&tag=1&tag=2', { exact: true }).waitFor();
    // iframe 先渲染，工作台收到场景回执后才会更新选中项。
    await page.getByRole('button', { name: '待领取', exact: true, pressed: false }).waitFor();
    assert.equal(page.url(), origin + '/');
    for (const width of [920, 650, 460, 360]) {
      await page.setViewportSize({ width, height: 850 });
      const versions = page
        .locator('.session-files-tabs')
        .getByRole('button', { name: '查看会话版本' });
      const trigger = await versions.boundingBox();
      const saveScene = await button('保存场景').boundingBox();
      assert.ok(trigger && saveScene && trigger.y + trigger.height <= saveScene.y);
      await versions.click();
      await button('暂存版本').waitFor();
      await versions.click();
      const stage = await page.locator('.phone-preview-stage').boundingBox();
      const panel = await page.locator('.pp-scenes').boundingBox();
      assert.ok(stage.width > 0 && stage.x + stage.width <= panel.x + 1);
      assert.ok(Math.abs(stage.height - panel.height) < 2 && Math.abs(stage.y - panel.y) < 2);
      assert.equal(
        await page
          .locator('.pp-scenes')
          .evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth + 1),
        true,
      );
    }
    await button('全屏预览').click();
    await button('退出全屏').waitFor();
    await button('恢复默认').click();
    await button('退出全屏').click();
    await button('删除场景 新客已领取').click();
    assert.equal(await button('新客已领取').count(), 0);
    assert.equal(tickets, 1);
    assert.equal(documents, 1, '切换、重置、重放均不得导航');
  },
);
