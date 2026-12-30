import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import { injectPreviewInspector } from '../src/functions/d2c/preview/inspector';
import { runSceneAction } from '../web/src/workspace/previewSceneAction';

/** 只模拟主站的窗口和定时器边界，保留真实的通道生成与取消逻辑。 */
function fixture() {
  const messages: Record<string, string>[] = [];
  const child = { postMessage: (data: Record<string, string>) => messages.push(data) };
  const listeners = new Map<string, (event: unknown) => void>();
  const events = {
    addEventListener: (name: string, fn: (event: unknown) => void) => listeners.set(name, fn),
    removeEventListener: (name: string) => listeners.delete(name),
  };
  const host = {
    ...events,
    crypto: webcrypto,
    document: { hidden: false },
    navigator: { userActivation: { isActive: true } },
    getComputedStyle: () => ({ visibility: 'visible', opacity: '1' }),
    setTimeout: (fn: () => void) => listeners.set('timeout', fn),
    clearTimeout: () => listeners.delete('timeout'),
  };
  const frame = {
    ...events,
    ownerDocument: { defaultView: host },
    contentWindow: child,
    isConnected: true,
    getClientRects: () => [{}],
    getAttribute: () => null,
  } as unknown as HTMLIFrameElement;
  const controller = new AbortController();
  const run = (label = '切换') => runSceneAction(frame, label, controller.signal);
  const receive = (data: object, fields = {}) =>
    listeners.get('message')?.({ isTrusted: true, source: child, origin: 'null', data, ...fields });
  return { messages, listeners, host, controller, run, receive };
}

test('仅向握手成功的当前 opaque iframe 发送一次标签，拒绝伪造、串台和额外字段', async () => {
  const { run, receive, messages, listeners } = fixture();
  const result = run();
  const { channel } = messages[0];
  assert.deepEqual(messages, [{ type: 'pixelprint:scene-prepare', channel }]);
  assert.match(channel, /^[a-f0-9]{48}$/);
  const ready = { type: 'pixelprint:scene-ready', channel };
  const done = { type: 'pixelprint:scene-result', channel, result: 'clicked' };
  receive(done);
  receive(ready, { source: {} });
  receive(ready, { origin: 'https://other.test' });
  receive(ready, { isTrusted: false });
  receive({ ...ready, channel: 'a'.repeat(32) });
  receive({ ...ready, selector: '*' });
  assert.equal(messages.length, 1);
  receive(ready);
  receive(ready);
  assert.deepEqual(messages.slice(1), [{ type: 'pixelprint:scene-click', channel, label: '切换' }]);
  receive({ ...done, result: '<script>' });
  receive({ ...done, extra: true });
  receive(done, { origin: 'https://other.test' });
  assert.ok(listeners.has('message'));
  receive(done);
  await result;
  assert.equal(listeners.size, 0);
});

test('无用户操作、空标签、取消、重载与超时均不补发点击，清理监听并允许新通道', async () => {
  const { run, host, controller, messages, listeners } = fixture();
  host.navigator.userActivation.isActive = false;
  await assert.rejects(run(), /手动点击/);
  host.navigator.userActivation.isActive = true;
  await assert.rejects(run('  '), /标签/);
  await assert.rejects(run('x'.repeat(257)), /标签/);
  const first = run();
  await assert.rejects(run(), /正在执行/);
  listeners.get('timeout')!(null);
  await assert.rejects(first, /超时/);
  const second = run();
  listeners.get('load')!(null);
  await assert.rejects(second, /重新加载/);
  assert.notEqual(messages[0].channel, messages[1].channel);
  const third = run();
  controller.abort();
  await assert.rejects(third, /取消/);
  await assert.rejects(run(), /取消/);
  assert.equal(messages.length, 3);
  assert.equal(listeners.size, 0);
});

test('注入脚本拒收非父窗口、伪造事件、额外字段和已消费的点击频道', () => {
  const html = injectPreviewInspector(Buffer.from('<body></body>'), 'https://preview.test', 'test');
  const script = html.toString().match(/data-pixelprint-inspector>([\s\S]*?)<\/script>/)![1];
  const origin = 'https://preview.test';
  const replies: Record<string, string>[] = [];
  const parent = { postMessage: (data: Record<string, string>) => replies.push(data) };
  let receive!: (event: object) => void;
  runInNewContext(script, {
    window: {
      parent,
      location: { origin },
      addEventListener(name: string, fn: typeof receive) {
        if (name === 'message') receive = fn;
      },
    },
    document: {
      createElement: () => ({ style: {}, setAttribute() {} }),
      documentElement: { append() {} },
      addEventListener() {},
      querySelectorAll: () => [],
    },
  });
  const channel = 'a'.repeat(48);
  const prepare = { type: 'pixelprint:scene-prepare', channel };
  const click = { type: 'pixelprint:scene-click', channel, label: '展开' };
  const send = (data: object, fields = {}) =>
    receive({ source: parent, origin, isTrusted: true, data, ...fields });
  send(click);
  send(prepare, { source: {} });
  send(prepare, { origin: 'null' });
  send(prepare, { isTrusted: false });
  send({ ...prepare, channel: 'bad' });
  send(prepare);
  send({ ...click, selector: '*' });
  send({ ...click, channel: 'b'.repeat(48) });
  assert.deepEqual(
    replies.map(({ type }) => type),
    ['pixelprint:inspect-ready', 'pixelprint:scene-ready'],
  );
  send(click);
  send(click);
  assert.equal(replies.length, 3);
  assert.equal(replies[2].result, 'unavailable');
});

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = new URL(
  '../preview-browser/node_modules/playwright-core/index.mjs',
  import.meta.url,
);

test(
  '真实沙箱只按可见精确文本或 aria-label 点击，拒绝歧义、遮挡、禁用、外链与表单',
  {
    skip:
      process.env.PIXELPRINT_BROWSER_TESTS !== '1' ||
      !existsSync(chrome) ||
      !existsSync(playwright),
    timeout: 30000,
  },
  async (t) => {
    const { chromium } = await import(playwright.href);
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const origin = 'https://preview.test';
    const html = injectPreviewInspector(
      Buffer.from(`<!doctype html><html><head></head><body>
    <button><span>切换内容</span></button><button hidden>切换内容</button>
    <button aria-label="打开详情">+</button><div role="tab">推荐</div><a href="#here">锚点</a>
    <div id="react">展开</div><span>纯文本</span>
    <button>同名</button><button aria-label="同名">别名</button>
    <button disabled>重复</button><button>重复</button>
    <button disabled>禁用</button><div aria-disabled="true"><button>停用</button></div>
    <div style="opacity:0"><button>透明</button></div>
    <div style="position:relative"><button>遮挡</button><div style="position:absolute;inset:0"></div></div>
    <button style="position:absolute;top:2000px">屏外</button>
    <a href="https://other.test">外链</a><a href="javascript:void(0)">脚本</a>
    <a href="/next"><span role="button" aria-label="嵌套">跳转</span></a>
    <form id="f"><button>提交</button></form><button form="f">关联</button>
    <output>0</output>
    <script nonce="test">document.querySelector('#react').onclick = () => {};
      document.addEventListener('click', () => document.querySelector('output').value++);</script>
  </body></html>`),
      origin,
      'test',
    );
    const bundle = await build({
      entryPoints: ['web/src/workspace/previewSceneAction.ts'],
      bundle: true,
      write: false,
      format: 'iife',
      globalName: 'scene',
      platform: 'browser',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    await page.route('**/*', (route: any) => {
      const url = route.request().url();
      if (url === origin + '/frame')
        return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          headers: {
            'Content-Security-Policy':
              "sandbox allow-scripts; default-src 'none'; script-src 'nonce-test'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
          },
          body: html,
        });
      if (url !== origin + '/') return route.abort();
      return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `
      <iframe width="700" height="500" sandbox="allow-scripts" src="/frame"></iframe>
      <input><button>点击场景</button><output></output>
      <script>document.querySelector('button').onclick = async () => {
        const output = document.querySelector('output');
        try {
          await scene.runSceneAction(document.querySelector('iframe'), document.querySelector('input').value, new AbortController().signal);
          output.value = '完成';
        } catch (error) { output.value = error.message; }
      }</script>`,
      });
    });
    await page.goto(origin);
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const check = async (label: string, expected: RegExp) => {
      await page.locator('output').evaluate((node: HTMLOutputElement) => {
        node.value = '';
      });
      await page.fill('input', label);
      await page.click('button');
      await page.waitForFunction(() => !!document.querySelector('output')?.value, null, {
        timeout: 5000,
      });
      assert.match(await page.textContent('output'), expected, label);
    };
    for (const label of ['切换内容', '打开详情', '推荐', '展开', '锚点'])
      await check(label, /完成/);
    for (const label of ['切换', '纯文本', '透明', '遮挡', '屏外', 'button', '"] *'])
      await check(label, /可见/);
    await check('同名', /多个/);
    await check('重复', /多个/);
    for (const label of ['禁用', '停用']) await check(label, /禁用/);
    for (const label of ['外链', '脚本', '嵌套', '提交', '关联']) await check(label, /禁止/);
    assert.equal(await page.frameLocator('iframe').locator('output').textContent(), '5');
  },
);
