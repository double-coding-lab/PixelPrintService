import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { createServer } from 'vite';

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = fileURLToPath(
  new URL('../preview-browser/node_modules/playwright-core/index.mjs', import.meta.url),
);

test(
  '在线编辑真实语言 Worker 加载 React JSX 与 RN 类型，保留有效诊断',
  {
    skip:
      process.env.PIXELPRINT_BROWSER_TESTS !== '1' ||
      !existsSync(chrome) ||
      !existsSync(playwright),
    timeout: 60000,
  },
  async (t) => {
    // 使用真实 Vite glob 转换和 Monaco Worker，防止模拟声明掩盖打包丢失。
    const server = await createServer({ server: { host: '127.0.0.1', port: 0, watch: null } });
    server.middlewares.use('/__editor-language-test', (_req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end('<!doctype html><html><body>Editor language regression</body></html>');
    });
    t.after(() => server.close());
    await server.listen();
    const address = server.httpServer!.address() as { port: number };
    const { chromium } = await import(pathToFileURL(playwright).href);
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${address.port}/__editor-language-test`);
    const diagnostics = await page.evaluate(async () => {
      // 动态地址保留为运行时导入，直接执行应用实际的类型注册入口。
      const runtimePath = '/src/workspace/monacoRuntime.ts';
      const { monaco, configureEditorProject } = await import(/* @vite-ignore */ runtimePath);
      const root = 'file:///project/editor-language-regression/';
      configureEditorProject(root, false);
      const sources = [
        [
          'pages/home/index.jsx',
          'javascript',
          `import React, {useState} from 'react';
        export default function Home(){ const [count,setCount]=useState(0); return <div><button onClick={()=>setCount(count+1)}>Add</button><img src="x.png" alt="icon" /></div>; }`,
        ],
        [
          'pages/native/index.tsx',
          'typescript',
          `import React from 'react'; import {View, Text} from 'react-native'; export default function Native(){return <View><Text>Hello</Text></View>;}`,
        ],
        [
          'pages/typed/index.tsx',
          'typescript',
          `import React from 'react'; const count: number = 'wrong'; export default function Typed(){ return <div>{count}</div>; }`,
        ],
        [
          'pages/broken/index.jsx',
          'javascript',
          'export default function Broken(){ return <div>; }',
        ],
      ];
      const models = sources.map(([path, language, content]) =>
        monaco.editor.createModel(content, language, monaco.Uri.parse(root + path)),
      );
      const host = document.createElement('div');
      document.body.append(host);
      const editor = monaco.editor.create(host, { model: models[0] });
      try {
        const output = [];
        for (let i = 0; i < models.length; i++) {
          editor.setModel(models[i]);
          const getWorker =
            sources[i][1] === 'javascript'
              ? monaco.typescript.getJavaScriptWorker
              : monaco.typescript.getTypeScriptWorker;
          let factory;
          for (let attempt = 0; attempt < 100; attempt++) {
            try {
              factory = await getWorker();
              break;
            } catch (error) {
              if (!String(error).includes('not registered') || attempt === 99) throw error;
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          }
          const worker = await factory(models[i].uri);
          const path = models[i].uri.toString();
          output.push({
            path: sources[i][0],
            semantic: await worker.getSemanticDiagnostics(path),
            syntax: await worker.getSyntacticDiagnostics(path),
          });
        }
        return output;
      } finally {
        editor.dispose();
        models.forEach((model) => model.dispose());
      }
    });
    for (const result of diagnostics.slice(0, 2)) {
      assert.deepEqual(result.syntax, [], result.path);
      assert.deepEqual(result.semantic, [], JSON.stringify(result));
    }
    assert.ok(
      diagnostics[2].semantic.some((diagnostic: { code: number }) => diagnostic.code === 2322),
      '真实类型错误仍应提示',
    );
    assert.ok(diagnostics[3].syntax.length > 0, '真实语法错误仍应提示');
  },
);
