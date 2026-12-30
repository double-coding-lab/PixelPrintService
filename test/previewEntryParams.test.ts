import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { injectPreviewInspector } from '../src/functions/d2c/preview/inspector';
import { injectEditRefresh } from '../src/functions/d2c/preview/editRefresh';

const pages = {
  h5: `import {useState} from 'react';
  export default function Page(props) {
    const [id]=useState(()=>new URLSearchParams(window.location.search).get('id'));
    return <div>{Object.keys(props).length + ':' + id}</div>;
  }`,
  rn: `import {Text} from 'react-native';
    export default function Page({route, navigation, params}) {
      if (!route) return <Text>default</Text>;
      return <Text>{[route.params.id, params.empty, navigation.state.params.key,
        navigation.getParam('missing', 'fallback'), navigation.getParam('empty', 'oops'),
        params.__proto__, params.ref].join('|')}</Text>;
    }`,
};

test(
  '相同票据产物在普通入口和编辑入口按当前 iframe 查询串读取业务参数',
  { skip: process.env.PIXELPRINT_BROWSER_TESTS !== '1', timeout: 90000 },
  async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'pp-entry-params-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(path.join(root, 'input'));
    process.env.PIXELPRINT_PREVIEW_ROOT = root;
    process.env.PLAYWRIGHT_BROWSERS_PATH = path.resolve('preview-browser/.browsers');
    const { buildPreview } = await import(
      pathToFileURL(path.resolve('preview-template/container/build.mjs')).href
    );
    const { chromium } = await import(
      pathToFileURL(path.resolve('preview-browser/node_modules/playwright-core/index.mjs')).href
    );
    const browser = await chromium.launch({ headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on('pageerror', (error: Error) => errors.push(error.message));
    const query = '?id=%E4%B8%AD+%2B%26%3D&id=second&empty=&key=K&ref=R&__proto__=data#id=hash';
    for (const [target, code] of Object.entries(pages)) {
      await writeFile(path.join(root, 'input/page.tsx'), code);
      for (const hot of [false, true]) {
        await t.test(target + (hot ? ' edit' : ' cold'), async () => {
          await buildPreview({
            target,
            entry: 'page.tsx',
            unit: 'px',
            rawBase: 750,
            incremental: hot,
            hot,
          });
          const base =
            '/' +
            (target === 'h5' ? 'H5' : 'RN') +
            '_Preview/edit-00000000-0000-0000-0000-000000000001/' +
            'a'.repeat(64) +
            '/';
          const html = await readFile(path.join(root, 'output/index.html'), 'utf8');
          if (hot) assert.match(html, /name="pp-refresh"/);
          const origin = 'http://preview.test';
          await page.unrouteAll();
          await page.route('**/*', async (route: any) => {
            const url = new URL(route.request().url());
            if (url.origin !== origin) return route.abort();
            if (url.pathname === '/')
              return route.fulfill({
                contentType: 'text/html',
                body:
                  '<iframe sandbox="allow-scripts" src="' +
                  base +
                  'index.html' +
                  (url.search ? query : '') +
                  '"></iframe>',
              });
            if (url.pathname === base + 'index.html')
              return route.fulfill({
                contentType: 'text/html',
                body: injectPreviewInspector(
                  Buffer.from(injectEditRefresh(html, 'fixture', url.href)),
                  origin,
                  'fixture',
                ),
              });
            if (!url.pathname.startsWith(base)) return route.abort();
            return route.fulfill({
              path: path.join(root, 'output', url.pathname.slice(base.length)),
            });
          });
          const frame = page.frameLocator('iframe').locator('#root');
          for (const withQuery of [false, true]) {
            await page.goto(origin + (withQuery ? '/?id=parent' : '/'));
            await frame.locator(':scope > *').first().waitFor();
            assert.deepEqual(errors, []);
            const expected = target === 'h5' ? '0:中 +&=' : '中 +&=||K|fallback||data|R';
            assert.equal(
              await frame.textContent(),
              withQuery ? expected : target === 'h5' ? '0:null' : 'default',
            );
            if (!hot && !withQuery) {
              const child = page.frames()[1];
              const initial = await child.evaluate(() => performance.timeOrigin);
              for (const value of ['id=live&empty=&key=K&ref=R', '']) {
                const result = await page.evaluate(
                  (q: string) =>
                    new Promise<string>((resolve) => {
                      const target = document.querySelector('iframe')!.contentWindow!;
                      const channel = crypto.randomUUID?.() ?? 'abcdefgh123456789';
                      const controller = new AbortController();
                      addEventListener(
                        'message',
                        (e: MessageEvent) => {
                          if (e.source !== target || e.data?.channel !== channel) return;
                          if (e.data.type === 'pixelprint:scene-ready')
                            target.postMessage(
                              { type: 'pixelprint:scene-apply', query: q, channel },
                              '*',
                            );
                          else if (e.data.type === 'pixelprint:scene-result') {
                            controller.abort();
                            resolve(e.data.result);
                          }
                        },
                        { signal: controller.signal },
                      );
                      target.postMessage({ type: 'pixelprint:scene-prepare', channel }, '*');
                      setTimeout(() => resolve('timeout'), 3000);
                    }),
                  value,
                );
                assert.equal(result, 'applied');
                const text = value
                  ? target === 'h5'
                    ? '0:live'
                    : target === 'rn'
                      ? 'live||K|fallback|||R'
                      : 'live|K|R'
                  : target === 'h5'
                    ? '0:null'
                    : 'default';
                await child.waitForFunction(
                  (text: string) => document.querySelector('#root')?.textContent === text,
                  text,
                );
                assert.equal(await child.evaluate(() => performance.timeOrigin), initial);
                assert.equal(await readFile(path.join(root, 'input/page.tsx'), 'utf8'), code);
              }
            }
          }
        });
      }
    }
  },
);
