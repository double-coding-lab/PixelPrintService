import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import Fastify from 'fastify';
import fileRoutes from '../src/functions/d2c/files';
import { createFileService } from '../src/functions/d2c/files/service';
import { createSessionService } from '../src/functions/d2c/session/service';
import { sessionStore } from './helpers/sessionStore';

const chrome =
  process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const driver = fileURLToPath(
  new URL('../preview-browser/node_modules/playwright-core/index.mjs', import.meta.url),
);

test(
  '输入区上传本地 JSON，保留原文、草稿及同名文件；无效 JSON 不写入',
  {
    skip: !existsSync(chrome) || !existsSync(driver),
  },
  async (t) => {
    const db = sessionStore().mysql;
    const actor = 'employee-a';
    const session = await createSessionService(db).create(actor, 'workspace-a', {
      name: '上传',
      target: 'h5',
    });
    const sessionId = session.sessionId!;
    const files = createFileService(db, () => ({
      textFileBytes: 2 * 1024 * 1024,
      filesPerSession: 10,
    }));
    const app = Fastify();
    t.after(() => app.close());
    app.decorateRequest(
      'getUser',
      async () =>
        ({ userId: actor }) as Awaited<ReturnType<import('fastify').FastifyRequest['getUser']>>,
    );
    app.register(fileRoutes, { prefix: '/api/d2c', service: files });
    const bundle = await build({
      stdin: {
        resolveDir: fileURLToPath(new URL('..', import.meta.url)),
        loader: 'tsx',
        contents: `
    import React,{useState} from 'react';
    import {createRoot} from 'react-dom/client';
    import Upload from './web/src/workspace/ComposerJsonUpload';
    import {appendJsonReference} from './web/src/workspace/uploadSessionJson';
    function App(){
      const [busy,setBusy]=useState(false),[error,setError]=useState(''),[draft,setDraft]=useState('保留原图');
      return <><Upload sessionId={location.hash.slice(1)} disabled={false} uploading={busy} onUploading={setBusy}
        onSaved={file=>setDraft(d=>appendJsonReference(d,file))} onError={setError}/>
        <textarea aria-label="草稿" value={draft} onChange={e=>setDraft(e.target.value)}/><span role="alert">{error}</span></>;
    }
    createRoot(document.querySelector('main')).render(<App/>);`,
      },
      bundle: true,
      write: false,
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    app.get('/', (_req, reply) =>
      reply
        .type('text/html')
        .send('<meta charset="utf-8"><main></main><script src="/app.js"></script>'),
    );
    app.get('/app.js', (_req, reply) =>
      reply.type('text/javascript').send(bundle.outputFiles[0].text),
    );
    const origin = await app.listen({ port: 0, host: '127.0.0.1' });
    const { chromium } = await import(pathToFileURL(driver).href);
    const browser = await chromium.launch({ executablePath: chrome });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto(origin + '/#' + sessionId);
    const name = '活动.json';
    async function select(content: string) {
      const chooser = page.waitForEvent('filechooser');
      await page.getByRole('button', { name: 'JSON / ZIP', exact: true }).click();
      await (
        await chooser
      ).setFiles({ name, mimeType: 'application/json', buffer: Buffer.from(content) });
    }
    await select('oops');
    await page.getByText('JSON 格式无效，请检查文件后重新选择').waitFor();
    assert.equal((await files.list(actor, sessionId)).files.length, 0);
    const animation = JSON.stringify({
      fr: 25,
      op: 125,
      layers: [],
      assets: [{ p: 'A'.repeat(1100000) }],
    });
    await select(animation);
    await page.waitForFunction(() =>
      document.querySelector('textarea')?.value.endsWith('lottie/活动.json'),
    );
    const first = (await files.list(actor, sessionId)).files[0];
    assert.equal((await files.get(actor, sessionId, first.fileId!)).content, animation);
    await select(animation);
    await page.waitForFunction(() =>
      document.querySelector('textarea')?.value.endsWith('lottie/活动-2.json'),
    );
    await select('{"label":"普通数据"}');
    await page.waitForFunction(() =>
      document.querySelector('textarea')?.value.endsWith('uploads/活动.json'),
    );
    assert.equal(
      await page.getByLabel('草稿').inputValue(),
      '保留原图\n\nlottie/活动.json\n\nlottie/活动-2.json\n\n已上传会话文件：uploads/活动.json',
    );
    assert.equal((await files.list(actor, sessionId)).files.length, 3);
  },
);
