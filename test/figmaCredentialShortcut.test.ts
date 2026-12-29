import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import FailureNotice, { CredentialSettingsShortcut } from '../web/src/workspace/FailureNotice';
import { getEventFailure } from '../web/src/workspace/timeline';
import type { TimelineEntry } from '../web/src/workspace/types';

test('历史失败按错误码显示凭据入口，其他错误不会误开 Figma 设置', () => {
  for (const code of ['CREDENTIAL_UNAVAILABLE', 'MODEL_AUTH_FAILED']) {
    const failure = getEventFailure({
      kind: 'run_status',
      data: { status: 'failed', failure: { code, stage: 'tool', statusCode: 403 } },
    } as TimelineEntry)!;
    assert.equal(failure.code, code);
    const html = renderToStaticMarkup(
      React.createElement(FailureNotice, { failure, title: failure.message }),
    );
    assert.equal(html.includes('打开 Figma 凭据设置'), code === 'CREDENTIAL_UNAVAILABLE');
  }
  const shortcut = (message: string, reason?: string) =>
    renderToStaticMarkup(React.createElement(CredentialSettingsShortcut, { message, reason }));
  assert.match(shortcut('请先配置本人的有效 Figma 凭据'), /打开 Figma 凭据设置/);
  assert.match(
    shortcut('请通过 Figma 凭据入口保存 Token，不要发送到聊天', 'INVALID_MESSAGE'),
    /打开 Figma 凭据设置/,
  );
  assert.match(
    shortcut('Figma 地址无效，请通过凭据入口保存 Token', 'INVALID_FIGMA_URL'),
    /打开 Figma 凭据设置/,
  );
  assert.equal(shortcut('请先配置自己的模型 Token'), '');
  assert.equal(shortcut('Figma 凭据不可用', 'MODEL_CREDENTIAL_UNAVAILABLE'), '');
});

const chrome =
  process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = fileURLToPath(
  new URL('../preview-browser/node_modules/playwright-core/index.mjs', import.meta.url),
);

/** 浏览器运行真实工作台，只替换网络响应及与创建和对话无关的产物面板。 */
test(
  '凭据设置保留当前会话与草稿，创建失败仅在创建弹窗中出现',
  {
    skip:
      process.env.PIXELPRINT_BROWSER_TESTS !== '1' ||
      !existsSync(chrome) ||
      !existsSync(playwright),
    timeout: 60000,
  },
  async (t) => {
    const bundle = await build({
      entryPoints: ['web/src/main.tsx'],
      bundle: true,
      write: false,
      outdir: 'test-bundle',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"development"' },
      plugins: [
        {
          name: 'isolate-artifacts',
          setup(builder) {
            builder.onResolve(
              { filter: /^\.\/(CodeEditor|FilesPanel|ExecutionProgress)$/ },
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
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 980 } });
    page.setDefaultTimeout(15000);
    await page.addInitScript(() => {
      Object.assign(window, {
        EventSource: class {
          addEventListener() {}
          close() {}
        },
      });
    });
    const workspace = {
      workspaceId: 'sample',
      name: '工作区',
      status: 'ready',
      isOwner: true,
      teamId: null,
    };
    const session = {
      sessionId: 'original',
      workspaceId: 'sample',
      name: '原会话',
      target: 'h5',
      timelineSeq: 0,
      activeRunId: null,
      status: 'idle',
    };
    const url = 'http://localhost/workbench/sample/sessions/original';
    const posts: string[] = [];
    await page.route(
      '**/*',
      async (route: import('../preview-browser/node_modules/playwright-core').Route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname.replace(/^\/api\/d2c/, '');
        if (request.url() === url)
          return route.fulfill({
            contentType: 'text/html; charset=utf-8',
            body: '<!doctype html><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script>',
          });
        if (path === '/app.js' || path === '/app.css') {
          const js = path === '/app.js';
          return route.fulfill({
            contentType: js ? 'text/javascript' : 'text/css',
            body: bundle.outputFiles.find((file) => file.path.endsWith(js ? '.js' : '.css'))!.text,
          });
        }
        if (path === '/auth/me')
          return route.fulfill({ json: { userId: 'viewer', name: 'Viewer', provider: 'local' } });
        const send = (data: unknown) => route.fulfill({ json: { success: true, data } });
        const list = (rows: unknown[]) =>
          route.fulfill({ json: { success: true, rows, total: rows.length } });
        if (request.method() === 'POST') {
          posts.push(path);
          if (path === '/sessions/original/messages' || path === '/workspaces/sample/sessions')
            return route.fulfill({
              status: 422,
              json: {
                success: false,
                resultMessage: path.endsWith('messages') ? '发送缺少凭据' : '创建缺少凭据',
                data: { reason: 'CREDENTIAL_UNAVAILABLE' },
              },
            });
          if (path === '/credentials/figma') return send({ configured: true, revision: 1 });
        }
        if (path === '/credentials/model/options')
          return send({
            userId: 'viewer',
            options: [{ id: 'sample', modelName: 'Sample', source: 'personal' }],
          });
        if (path === '/workspaces') return list([workspace]);
        if (path === '/workspaces/sample') return send(workspace);
        if (path === '/workspaces/sample/sessions') return list([session]);
        if (path === '/sessions/original') return send(session);
        if (path.endsWith('/timeline')) return send({ entries: [], nextSeq: 0, hasMore: false });
        if (path.endsWith('/message-queue')) return send({ items: [] });
        if (path === '/teams' || path === '/sessions/active') return list([]);
        return send({ configured: false });
      },
    );
    await page.goto(url);
    const prompt = page.getByRole('textbox', { name: '给 Agent 的消息' });
    await page
      .locator('.composer .model-choice option[value="sample"]')
      .waitFor({ state: 'attached' });
    await prompt.fill('保留草稿');
    await page.getByRole('button', { name: '发送给 Agent' }).click();
    const shortcut = page.getByRole('button', { name: '打开 Figma 凭据设置' });
    await shortcut.click();
    const token = page.locator('#figma-token');
    await token.fill('test-value');
    await page.getByRole('button', { name: '保存凭据' }).click();
    await page.getByText('Figma 凭据已加密保存').waitFor();
    await page.keyboard.press('Escape');
    await token.waitFor({ state: 'hidden' });
    assert.equal(page.url(), url);
    assert.equal(await prompt.inputValue(), '保留草稿');
    assert.equal(posts.filter((p) => p.endsWith('/messages')).length, 1);
    await prompt.fill('');
    const create = page.getByRole('button', { name: '新建会话', exact: true }).first();
    await create.click();
    const dialog = page.getByRole('dialog', { name: '新建会话' });
    const address = 'https://www.figma.com/design/example';
    await dialog.locator('#session-figma').fill(address);
    await dialog.locator('.model-choice option[value="sample"]').waitFor({ state: 'attached' });
    await dialog.locator('button[type=submit]').click();
    await dialog.getByText('创建缺少凭据').waitFor();
    assert.equal(await page.getByText('创建缺少凭据').count(), 1);
    await dialog.getByRole('button', { name: '打开 Figma 凭据设置' }).click();
    await token.fill('replacement');
    await dialog.locator('#session-name').click();
    assert.equal(await dialog.locator('#session-figma').inputValue(), address);
    await dialog.getByRole('button', { name: '取消' }).click();
    await dialog.waitFor({ state: 'hidden' });
    await create.click();
    await dialog.waitFor();
    assert.equal(await page.getByText('创建缺少凭据').count(), 0);
    assert.equal(page.url(), url);
  },
);
