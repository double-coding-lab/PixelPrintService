import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runLocalPreviewBuild } from '../src/functions/d2c/preview/runner';
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = fileURLToPath(
  new URL('../preview-browser/node_modules/playwright-core/index.mjs', import.meta.url),
);

test(
  'RN渐变在真实RNWeb预览保留两端颜色与设计节点',
  {
    skip:
      process.env.PIXELPRINT_BROWSER_TESTS !== '1' ||
      !existsSync(chrome) ||
      !existsSync(playwright),
    timeout: 60000,
  },
  async (t) => {
    const files = await runLocalPreviewBuild({
      target: 'rn',
      entryPath: 'pages/home/index.tsx',
      unit: { outputUnit: 'px', outputBase: 375 },
      signal: new AbortController().signal,
      files: [
        {
          path: 'pages/home/index.tsx',
          content: Buffer.from(
            `import React from 'react';import {View as XView} from 'react-native';import Gradient from 'react-native-linear-gradient';export default function Page(){return <XView data-node-id="fixture:root"><Gradient nativeID="seat" data-node-id="fixture:gradient" colors={['#A855A1','#6D2F69']} locations={[0,1]} useAngle angle={180} style={{width:200,height:80,borderRadius:12}} /></XView>}`,
          ),
        },
      ],
    });
    const byPath = new Map(files.map((file) => ['/' + file.path, file]));
    const server = createServer((req, res) => {
      const file = byPath.get(req.url === '/' ? '/index.html' : req.url!.replace(/^\/dist\//, '/'));
      if (!file) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.setHeader('Content-Type', file.mimeType);
      res.end(file.content);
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
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/`);
    const gradient = page.locator('#seat');
    await gradient.waitFor({ state: 'attached', timeout: 5000 });
    const style = await gradient.evaluate(
      (node: Element) => getComputedStyle(node).backgroundImage,
    );
    assert.equal(
      await gradient.evaluate((node: Element) => getComputedStyle(node).borderBottomLeftRadius),
      '12px',
    );
    assert.match(style, /linear-gradient/);
    assert.match(style, /168, 85, 161/);
    assert.match(style, /109, 47, 105/);
  },
);
