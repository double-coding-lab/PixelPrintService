import { readObservation } from '../src/shared/browserObservation';
import { browserObservationTools } from '../src/functions/d2c/run/agent/browserObservation';
import { describeToolActivity } from '../src/functions/d2c/run/toolActivity';
import { suggestedCheck } from '../web/src/workspace/BrowserAdvice';
import { strict as assert } from 'node:assert';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import { injectPreviewInspector } from '../src/functions/d2c/preview/inspector';
import { diagnosticReport, readDiagnostics } from '../web/src/workspace/previewDiagnosticsBridge';

const channel = 'ab'.repeat(16);
const source = {} as Window;
const response = {
  type: 'pixelprint:diagnostics-result',
  channel,
  result: 'snapshot',
  blocked: 1,
  errors: 0,
  truncated: false,
  network: [{ scope: 'same-origin', kind: 'img', status: 0, ms: 17 }],
  targets: [{ x: 1, y: 20 }],
};

test('只接收当前隔离预览、本次随机通道和有界白名单字段', () => {
  const event = { origin: 'null', source, data: response };
  const data = readDiagnostics(event, source, channel)!;
  assert.match(diagnosticReport(data), /img 状态未知 17ms/);
  assert.equal(readDiagnostics(event, {} as Window, channel), null);
  assert.equal(
    readDiagnostics({ ...event, origin: 'https://example.test' }, source, channel),
    null,
  );
  assert.equal(readDiagnostics(event, source, 'ff'.repeat(16)), null);
  for (const patch of [
    { channel: '' },
    { type: 'other' },
    { result: 'click' },
    { body: 'secret' },
    { errors: 1000 },
    { blocked: -1 },
    { network: [{ ...response.network[0], url: '?token=secret' }] },
    { network: [{ ...response.network[0], kind: 'secret' }] },
    { network: [{ ...response.network[0], scope: 'https://secret.test' }] },
    { network: [{ ...response.network[0], ms: NaN }] },
    { network: [{ ...response.network[0], status: 600 }] },
    { network: Array(17).fill(response.network[0]) },
    { targets: Array(13).fill(response.targets[0]) },
    { targets: [{ x: 0, y: 1, text: 'secret' }] },
    { targets: [{ x: 0, y: Infinity }] },
    { targets: Array(2) },
  ])
    assert.equal(
      readDiagnostics({ ...event, data: { ...response, ...patch } }, source, channel),
      null,
    );
});

test('预览 HTML 复用原 nonce，早于页面脚本启动，保留审查器', () => {
  const content = Buffer.from(
    '<html><head><script src="app.js"></script></head><body></body></html>',
  );
  const html = injectPreviewInspector(content, 'https://example.test', 'test_nonce').toString();
  assert.match(html, /<script nonce="test_nonce" data-pixelprint-diagnostics>/);
  assert.ok(html.indexOf('data-pixelprint-diagnostics') < html.indexOf('app.js'));
  assert.match(html, /data-pixelprint-inspector/);
  assert.throws(() => injectPreviewInspector(content, 'https://example.test', '"'));
});

const chrome =
  process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = new URL(
  '../preview-browser/node_modules/playwright-core/index.mjs',
  import.meta.url,
);
test(
  '真实隔离 iframe：脱敏、确认、一次点击、过期节点、断言及手动附入',
  {
    skip: !existsSync(chrome) || !existsSync(fileURLToPath(playwright)),
    timeout: 45000,
  },
  async (t) => {
    const { chromium } = await import(playwright.href);
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const bundle = await build({
      stdin: {
        resolveDir: process.cwd(),
        loader: 'tsx',
        contents: `
    import React from 'react';
    import {createRoot} from 'react-dom/client';
    import PreviewDiagnostics from './web/src/workspace/PreviewDiagnostics';
    import {BrowserAdvice} from './web/src/workspace/BrowserAdvice';
    window.messages=[];
    window.addEventListener('message',event=>{if(event.data?.type==='pixelprint:diagnostics-result')window.messages.push(event.data)});
    const frame=document.querySelector('iframe');
    const root=createRoot(document.querySelector('main'));
    window.advise=detail=>root.render(<BrowserAdvice.Provider value={detail}><PreviewDiagnostics frame={frame} onAttach={value=>window.report=value}/></BrowserAdvice.Provider>);
    window.advise();
    `,
      },
      write: false,
      platform: 'browser',
      bundle: true,
      format: 'iife',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    const origin = 'https://example.test';
    await page.route('**/*', async (route: any) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/')
        return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: '<main style="margin-left:600px"></main><iframe width="450" height="450" sandbox="allow-scripts" src="/H5_Preview/secret-ticket/?token=secret"></iframe><script src="/app.js"></script>',
        });
      if (url.pathname === '/app.js')
        return route.fulfill({
          contentType: 'application/javascript',
          body: bundle.outputFiles[0].text,
        });
      if (url.pathname === '/mock')
        return route.fulfill({
          contentType: 'application/json',
          headers: { 'access-control-allow-origin': '*' },
          body: JSON.stringify({ code: 302, message: 'secret' }),
        });
      if (url.pathname.includes('_Preview/'))
        return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          headers: {
            'Content-Security-Policy':
              "sandbox allow-scripts; script-src 'nonce-test'; img-src https://example.test https://assets.example.test; connect-src 'none'".replace(
                "connect-src 'none'",
                url.pathname.startsWith('/RN_')
                  ? 'connect-src https://example.test'
                  : "connect-src 'none'",
              ),
          },
          body: injectPreviewInspector(
            Buffer.from(`<html><head></head><body>
        <button id="ok">secret-body</button><div role="button" id="rn">RN</div>
        <button>支 付</button><button aria-label="删除">图标</button>
        <button data-action="placeOrder">下一步</button><button> </button>
        <button><img alt="充值"></button><span id="danger">退出</span>
        <button aria-labelledby="danger">菜单</button>
        <button disabled>disabled</button><form><button>submit</button></form>
        <a href="/"><span role="button">link</span></a><button hidden>hidden</button>
        <img src="/secret.png?token=secret"><img src="https://assets.example.test/secret.png?token=secret">
        <script nonce="test">
          window.count=0;document.getElementById('ok').onclick=e=>{e.target.textContent='secret-'+(++count)};
          document.getElementById('rn').onclick=e=>{e.target.setAttribute('aria-pressed','true')};
          fetch('/secret?token=secret').catch(()=>{});
        </script></body></html>`),
            origin,
            'test',
          ),
        });
      return route.fulfill({ status: 404, body: 'secret' });
    });
    await page.goto(origin);
    const frame = page.frames()[1];
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const target = page.locator('select').first();
    // 高亮跨 iframe 异步送达。等目标完成第一次校验，再模拟确认前的语义或节点变化。
    const selectFirst = async () => {
      await target.selectOption('0');
      await frame.locator('html > div[aria-hidden="true"][style*="outline"]').waitFor();
    };
    const run = button('点击一次并验证');
    const confirm = async (accept: boolean) => {
      page.once('dialog', (dialog: any) => (accept ? dialog.accept() : dialog.dismiss()));
      await run.click();
    };
    await button('预览诊断').click();
    await selectFirst();
    assert.equal(await target.locator('option').count(), 3);
    const snapshot = await page.evaluate(() => (window as any).messages[0]);
    assert.equal(snapshot.blocked, 1);
    assert.equal(snapshot.requests[0].status, 0);
    assert.equal(snapshot.requests[0].method, 'GET');
    assert.equal(snapshot.errors, 2);
    assert.deepEqual(snapshot.network.map((entry: any) => entry.scope).sort(), [
      'external',
      'same-origin',
    ]);
    assert.equal(snapshot.network[0].kind, 'img');
    assert.doesNotMatch(JSON.stringify(snapshot), /secret|token|https:|\?/);
    // 复用同一节点且中心坐标不变时，文案或操作标识变化仍必须失效。
    for (const mutation of ['label', 'text', 'action']) {
      await frame.evaluate((kind: string) => {
        const node = document.getElementById('ok')!;
        node.style.width = getComputedStyle(node).width;
        if (kind === 'text') node.textContent = 'other-label';
        else node.setAttribute(kind === 'label' ? 'aria-label' : 'data-action', 'more');
      }, mutation);
      await confirm(true);
      await page.getByRole('status').filter({ hasText: '未点击' }).waitFor();
      assert.equal(await frame.evaluate(() => (window as any).count), 0);
      await button('刷新诊断').click();
      await selectFirst();
    }
    const latest = await page.evaluate(() => (window as any).messages.at(-1));
    await confirm(false);
    assert.equal(await frame.evaluate(() => (window as any).count), 0);
    await confirm(true);
    await page.getByRole('status').filter({ hasText: '通过' }).waitFor();
    assert.equal(await frame.evaluate(() => (window as any).count), 1);
    // 重放刚才的命令不会再次点击，独立审查协议仍可握手。
    const state = await page.evaluate(async (previous: string) => {
      const child = document.querySelector('iframe')!.contentWindow!;
      const reply = new Promise<boolean>((resolve) => {
        window.addEventListener('message', (e) => {
          if (e.source === child && e.data.type === 'pixelprint:inspect-state')
            resolve(e.data.enabled);
        });
      });
      child.postMessage(
        {
          type: 'pixelprint:diagnostics',
          channel: previous,
          action: 'click',
          index: 0,
          check: 'text',
        },
        '*',
      );
      child.postMessage(
        { type: 'pixelprint:inspect-command', channel: previous, enabled: false },
        '*',
      );
      return reply;
    }, latest.channel);
    assert.equal(state, false);
    assert.equal(await frame.evaluate(() => (window as any).count), 1);
    assert.equal(await page.evaluate(() => (window as any).report), undefined);
    await button('附入对话').click();
    const report = await page.evaluate(() => (window as any).report);
    assert.match(report, /external img/);
    assert.match(report, /same-origin img/);
    assert.match(report, /目标文字变化.*通过/);
    assert.doesNotMatch(report, /secret|token|https:|\?/);
    await button('预览诊断').click();
    await target.selectOption('1');
    await confirm(true);
    await page.getByRole('status').filter({ hasText: '失败' }).waitFor();
    await button('刷新诊断').click();
    await selectFirst();
    await frame.evaluate(() => {
      const node = document.querySelector('button')!;
      node.replaceWith(node.cloneNode(true));
    });
    await confirm(true);
    await page.getByRole('status').filter({ hasText: '未点击' }).waitFor();
    assert.equal(await frame.evaluate(() => (window as any).count), 1);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          const child = document.querySelector('iframe')!;
          child.addEventListener('load', () => resolve(), { once: true });
          child.src = '/RN_Preview/secret-ticket/';
        }),
    );
    await page.getByRole('status').filter({ hasText: '预览已变化' }).waitFor();
    await button('刷新诊断').click();
    await target.selectOption('1');
    await page.locator('select').last().selectOption('pressed');
    await confirm(true);
    await page.getByRole('status').filter({ hasText: '按下状态变化」通过' }).waitFor();
    await frame.evaluate(async () => {
      const result = await fetch('/mock?ticket=secret', { method: 'POST', body: 'secret' });
      await result.json();
      const req = new XMLHttpRequest();
      req.open('GET', '/mock?session=secret');
      req.responseType = 'json';
      await new Promise<void>((resolve) => {
        req.onloadend = () => resolve();
        req.send();
      });
      document.getElementById('ok')!.onclick = () => {
        queueMicrotask(() => void fetch('/mock?token=secret'));
      };
    });
    await button('刷新诊断').click();
    await selectFirst();
    await button('附入对话').click();
    await run.waitFor({ state: 'hidden' });
    const shared = await page.evaluate(() => (window as any).report);
    assert.doesNotMatch(shared, /secret|token=|mock|https:/);
    const observed = readObservation(shared)!;
    assert.ok(observed.requests.some((row) => row.method === 'POST' && row.code === 302));
    assert.ok(observed.requests.some((row) => row.kind === 'xhr' && row.code === 302));
    assert.match(observed.target!, /^[a-f0-9]{16}$/);
    const detail = describeToolActivity({
      type: 'function_call',
      name: 'request_click_test',
      arguments: JSON.stringify({ target: observed.target, check: 'response' }),
    });
    await page.evaluate((value: string) => (window as any).advise(value), detail);
    await button('预览诊断 · 有建议').click();
    await page.getByRole('button', { name: /采用建议/ }).click();
    assert.equal(await page.locator('select').last().inputValue(), 'response');
    await confirm(true);
    await page
      .getByRole('status')
      .filter({ hasText: '未观察到新请求返回 HTTP 2xx' })
      .waitFor({ timeout: 9000 });
    const indirect = await page.evaluate(() => (window as any).messages.at(-1));
    assert.equal(indirect.result, 'failed');
    assert.equal(indirect.requests.at(-1).direct, false);
    assert.equal(indirect.requests.at(-1).status, 200);
    assert.equal(
      indirect.requests.at(-1).operation,
      observed.requests.find((r) => r.kind === 'xhr')?.operation,
    );
    await frame.evaluate(() => {
      document.getElementById('ok')!.onclick = () => {
        void fetch('/mock?token=secret');
      };
    });
    await button('刷新诊断').click();
    await selectFirst();
    await page.locator('select').last().selectOption('response');
    await confirm(true);
    await page
      .getByRole('status')
      .filter({ hasText: '，4 秒内观察到新请求返回 HTTP 2xx' })
      .waitFor();
    assert.doesNotMatch(
      JSON.stringify(await page.evaluate(() => (window as any).messages)),
      /secret|token=|mock|https:/,
    );
  },
);

test('诊断工具只解析本轮固定字段，目标绑定单个建议，拒收原始载荷和历史引用', async () => {
  const request = {
    seq: 1,
    operation: 1,
    direct: false,
    scope: 'same-origin',
    kind: 'fetch',
    method: 'POST',
    ms: 13,
    status: 204,
    code: 0,
  };
  const receive = (row: unknown) =>
    readDiagnostics(
      { origin: 'null', source, data: { ...response, requests: [row] } },
      source,
      channel,
    );
  for (const item of [
    { body: 'secret' },
    { method: 'SECRET' },
    { code: 12345678 },
    { seq: NaN },
    { operation: 99 },
    { direct: 'yes' },
    { raw: 'url' },
    { status: -1 },
  ])
    assert.equal(receive({ ...request, ...item }), null);
  const report = diagnosticReport(receive(request)!);
  const ref = 'a'.repeat(16);
  const input = report + '\n建议目标 ' + ref + '\nother message';
  assert.deepEqual(readObservation(input)?.requests, [request]);
  assert.equal(browserObservationTools('ordinary input').length, 0);
  assert.equal(browserObservationTools(report).length, 1);
  assert.equal(browserObservationTools(input + '\n' + report).length, 1);
  const [read, suggest] = browserObservationTools(input);
  assert.equal(JSON.parse((await read.invoke({} as never)) as string).target, ref);
  assert.equal(suggest.schema.safeParse({ target: ref, check: 'text' }).success, true);
  assert.equal(suggest.schema.safeParse({ target: 'b'.repeat(16), check: 'text' }).success, false);
  assert.equal(
    suggest.schema.safeParse({ target: ref, check: 'text', selector: 'x' }).success,
    false,
  );
  const advice = describeToolActivity({
    type: 'function_call',
    name: suggest.name,
    arguments: JSON.stringify({ target: ref, check: 'response' }),
  });
  assert.equal(suggestedCheck(advice, ref), 'response');
  assert.equal(suggestedCheck(advice, 'b'.repeat(16)), undefined);
  assert.equal(suggestedCheck(advice, undefined), undefined);
});
