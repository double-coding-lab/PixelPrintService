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

/** 真组件/真实浏览器，接口替身只验证 UI 契约，不代表真实模型生成或运行截图验收。 */
test(
  '消息与版本分支、actor草稿、安全链接和连续发送',
  {
    skip:
      process.env.PIXELPRINT_BROWSER_TESTS !== '1' ||
      !existsSync(chrome) ||
      !existsSync(playwright),
    timeout: 90000,
  },
  async (t) => {
    const bundle = await build({
      stdin: {
        contents: `import React from 'react';import{createRoot}from'react-dom/client';import{App}from'antd';
        import SessionPanel from './web/src/workspace/SessionPanel';
        import './web/src/styles.css';import './web/src/workspace/sessionFeedback.css';import './web/src/workspace/conversationRound.css';
        import './web/src/workspace/versions.css';import './web/src/workspace/messageQueue.css';
        function Fixture(){const [session,setSession]=React.useState(()=>new URL(location.href).searchParams.get('session')??'source');const [busy,setBusy]=React.useState(false);
          window.resetSession=()=>{history.replaceState(null,'','/');setSession('source')};
          return <App><SessionPanel key={session} sessionId={session} workspaceId="w" onDirty={()=>{}}
            onBusy={setBusy} blocked={busy} onOpenSession={(w,s)=>{window.opened={w,s};history.replaceState(null,'','/?session='+s);setSession(s)}}/></App>}
        createRoot(document.getElementById('root')).render(<Fixture/>);`,
        resolveDir: root,
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      outfile: '/tmp/session-branch-ui/app.js',
      platform: 'browser',
      format: 'iife',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"development"' },
      plugins: [
        {
          name: 'isolate-unrelated-panels',
          setup(builder) {
            builder.onResolve(
              {
                filter: /^\.\/(FilesPanel|SessionSharing|DiagnosticsPanel|ExecutionProgress)$/,
              },
              (args) => ({ path: args.path, namespace: 'fixture' }),
            );
            builder.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => ({
              contents:
                args.path === './FilesPanel'
                  ? `import React from 'react';import VersionsPanel from '${root}/web/src/workspace/VersionsPanel';export default VersionsPanel;`
                  : 'export default function Stub(){return null}',
              loader: 'tsx',
              resolveDir: root,
            }));
          },
        },
      ],
    });
    const js = bundle.outputFiles.find((f) => f.path.endsWith('.js'))!.text;
    const css = bundle.outputFiles.find((f) => f.path.endsWith('.css'))!.text;
    const server = createServer((req, res) => {
      res.setHeader(
        'Content-Type',
        req.url === '/app.js'
          ? 'text/javascript; charset=utf-8'
          : req.url === '/app.css'
            ? 'text/css'
            : 'text/html',
      );
      if (req.url?.startsWith('/works/versions/')) {
        res.end('<p>冻结版本详情</p>');
        return;
      }
      res.end(
        req.url === '/app.js'
          ? js
          : req.url === '/app.css'
            ? css
            : '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script src="/app.js"></script></body></html>',
      );
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    );
    const { chromium } = await import(pathToFileURL(playwright).href);
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
    const errors: string[] = [];
    page.on('pageerror', (error: Error) => errors.push(error.message));
    await page.addInitScript(() => {
      (window as any).EventSource = class {
        static CLOSED = 2;
        addEventListener(kind: string, receive: (event: MessageEvent) => void) {
          if (kind === 'session_changed') (window as any).notifySession = receive;
        }
        close() {}
      };
    });
    let actor = 'alice';
    const platform = 'b'.repeat(64);
    const personal = 'c'.repeat(64);
    let available = true;
    let modelConfigured = false;
    let pureImageMode = false;
    let deletedRounds = 0;
    let uploadCalls = 0;
    let status: string | null = null;
    let baselineMissing = false;
    let queueFailure = false;
    let releaseQueue: (() => void) | undefined;
    let holdQueue = false;
    let repository = false;
    let queueItems: any[] = [];
    const forks: any[] = [];
    const usedVersions: string[] = [];
    const sends: { path: string; body: any }[] = [];
    const original = '把这里改为蓝色\nhttps://example.com/a?b=1&c=2';
    const version = (versionId: string, captureStatus: string, coverUrl?: string) => ({
      versionId,
      name: versionId,
      status: 'ready',
      target: 'h5',
      sourceFileRevision: 3,
      validationSummary: null,
      createdAt: '2026-12-10T00:00:00Z',
      captureStatus,
      coverUrl,
      retention: { permanent: true, expiresAt: null, lastUsedAt: null },
    });
    await page.route('**/auth/me', (route: any) => route.fulfill({ json: { userId: actor } }));
    await page.route('**/api/d2c/**', async (route: any) => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname.replace('/api/d2c', '');
      let result: any = {};
      const ok = (data: any) => route.fulfill({ json: { success: true, data } });
      const fail = (message: string, reason?: string) =>
        route.fulfill({
          status: 409,
          json: { success: false, resultMessage: message, data: { reason } },
        });
      if (path.endsWith('/attachments') && request.method() === 'POST') {
        uploadCalls++;
        return ok({
          attachmentId: 'dropped-image',
          mimeType: 'image/png',
          width: 1,
          height: 1,
          size: 68,
          url: '/runtime.png',
        });
      }
      if (path.endsWith('/files')) return ok({ fileRevision: 1, files: [] });
      if (path.endsWith('/files/archive'))
        return ok({ path: 'uploads/zip-1234', count: 3, ignored: 1, fileRevision: 2 });
      if (path.includes('/attachments/') && request.method() === 'GET')
        return route.fulfill({
          contentType: 'image/png',
          body: Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=',
            'base64',
          ),
        });
      if (path === '/users/resolve') return ok({ users: [] });
      if (path === '/credentials/model/options')
        return ok({
          userId: actor,
          options: available
            ? [
                ...(modelConfigured
                  ? [{ id: personal, source: 'personal', modelName: 'demo' }]
                  : []),
                { id: 'a'.repeat(64), source: 'platform', modelName: 'default' },
                { id: platform, source: 'platform', modelName: 'demo' },
              ]
            : [],
        });
      if (path === '/credentials/figma/status')
        return ok({ configured: true, credentialId: 'credential-own' });
      if (path === '/workspaces')
        return route.fulfill({
          json: {
            success: true,
            rows: [{ workspaceId: 'w', name: '个人空间', status: 'ready', isOwner: true }],
            total: 1,
          },
        });
      if (path === '/sessions/source/rounds/1' && request.method() === 'DELETE') {
        deletedRounds++;
        return ok({ removedRound: { runIds: ['source-run'] } });
      }
      if (path.endsWith('/timeline')) {
        result = {
          entries: path.includes('/source/')
            ? [
                {
                  entryId: 'entry',
                  sessionId: 'source',
                  seq: 1,
                  kind: 'message',
                  messageId: 'message-before',
                  runId: 'source-run',
                  at: '2026-12-10T00:00:00Z',
                  data: {
                    role: 'user',
                    canDeleteRound: true,
                    text: pureImageMode
                      ? ''
                      : original + '\n[javascript](javascript:alert(1))\n<script>alert(1)</script>',
                    ...(pureImageMode
                      ? {
                          attachments: [
                            {
                              attachmentId: 'source-image',
                              url: '/api/d2c/sessions/source/attachments/source-image',
                              mimeType: 'image/png',
                              width: 1,
                              height: 1,
                              size: 10,
                            },
                          ],
                        }
                      : {}),
                  },
                },
              ]
            : [],
          hasMore: false,
          nextSeq: 1,
        };
      } else if (path.endsWith('/fork')) {
        const body = request.postDataJSON();
        forks.push(body);
        if (baselineMissing)
          return fail('这条历史记录没有可恢复的产物和对话快照', 'BASELINE_UNAVAILABLE');
        return ok({
          workspaceId: 'w',
          sessionId: body.beforeMessageId ? 'fork-message' : 'fork-version',
          ...(body.beforeMessageId
            ? {
                draftMessage: pureImageMode ? '' : original,
                ...(pureImageMode
                  ? {
                      draftAttachments: [
                        {
                          attachmentId: 'copied-image',
                          url: '/api/d2c/sessions/fork-message/attachments/copied-image',
                          mimeType: 'image/png',
                          width: 1,
                          height: 1,
                          size: 10,
                        },
                      ],
                    }
                  : {}),
              }
            : {}),
        });
      } else if (path.endsWith('/use')) {
        usedVersions.push(path);
        return ok({});
      } else if (path.endsWith('/versions')) {
        result = {
          rows: [
            version('frozen-version', 'ready', '/runtime.png'),
            version('failed-version', 'failed', '/design-must-not-show.png'),
            version('pending-version', 'pending'),
            {
              ...version('expired-version', 'ready', '/must-not-fetch.png'),
              retention: { permanent: false, expiresAt: 0, lastUsedAt: null },
            },
          ],
          page: 1,
          pageSize: 10,
          total: 4,
        };
      } else if (
        path.endsWith('/messages') ||
        (path.endsWith('/message-queue') && request.method() === 'POST')
      ) {
        const body = request.postDataJSON();
        sends.push({ path, body });
        if (holdQueue) await new Promise<void>((resolve) => (releaseQueue = resolve));
        if (queueFailure)
          return pureImageMode
            ? route.fulfill({
                status: 410,
                json: { success: false, resultMessage: '附件已过期，请重新选择截图' },
              })
            : fail('发送失败，请重试');
        if (path.endsWith('/message-queue'))
          queueItems = [{ ...body, queueId: 'queue', status: 'queued', createdAt: '' }];
        return ok({ runId: 'next', status: 'queued' });
      } else if (path.endsWith('/message-queue')) result = { items: queueItems };
      else if (/^\/sessions\/[^/]+$/.test(path))
        result = {
          sessionId: path.split('/')[2],
          workspaceId: 'w',
          name: '测试会话',
          repository: repository
            ? { url: 'https://github.com/example/demo', root: '', branch: 'dev', sha: '12345678' }
            : undefined,
          target: 'h5',
          status: 'active',
          figmaUrl: 'https://www.figma.com/design/example',
          latestTimelineSeq: 1,
          activeRunId: status ? 'run' : null,
          activeRunStatus: status,
        };
      return ok(result);
    });
    await page.route('**/runtime.png', (route: any) =>
      route.fulfill({
        contentType: 'image/png',
        body: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=',
          'base64',
        ),
      }),
    );
    const address = server.address() as { port: number };
    await page.goto(`http://127.0.0.1:${address.port}`);
    const input = page.getByPlaceholder('描述页面或调整需求…');
    await input.waitFor();
    const bubble = page.locator('.from-user');
    const branch = bubble.getByRole('button', { name: '从此处创建分支', exact: true });
    // 桌面隐藏但保留Tab可达；focus-within与hover都可发现。
    assert.equal(
      await page
        .locator('.user-message-actions')
        .evaluate((el: any) => getComputedStyle(el).opacity),
      '0',
    );
    await branch.focus();
    await page.waitForFunction(
      () => getComputedStyle(document.querySelector('.user-message-actions')!).opacity === '1',
    );
    await input.focus();
    await bubble.hover();
    await page.waitForFunction(
      () => getComputedStyle(document.querySelector('.user-message-actions')!).opacity === '1',
    );
    const link = bubble.getByRole('link', { name: 'https://example.com/a?b=1&c=2', exact: true });
    assert.equal(await link.getAttribute('target'), '_blank');
    assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
    await page.evaluate(`Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text) => {
        if (window.denyCopy) throw new Error('Clipboard permission denied');
        window.copiedUserMessage = text;
      } }
    })`);
    const copy = bubble.getByRole('button', { name: '复制消息', exact: true });
    await copy.click();
    assert.equal(
      await page.evaluate(() => (window as any).copiedUserMessage),
      original + '\n[javascript](javascript:alert(1))\n<script>alert(1)</script>',
    );
    await page.getByText('消息已复制', { exact: true }).waitFor();
    await page.evaluate(() => ((window as any).denyCopy = true));
    await copy.click();
    await page.getByText('复制失败，请选择文字后手动复制', { exact: true }).waitFor();
    assert.equal(forks.length, 0, '复制消息不会创建分支或发送请求');
    assert.equal(await bubble.locator('a[href^="javascript:"]').count(), 0);
    assert.equal(await bubble.locator('script').count(), 0);
    // 409不降级到当前代码；重试沿用请求编号，仍固定beforeMessageId。
    // 无选项时禁止创建。重新检查后只有平台模型，选择非默认项。
    available = false;
    baselineMissing = true;
    await branch.click();
    const dialog = page.getByRole('dialog');
    const branchModel = dialog.getByLabel('分支模型');
    const nextModel = page.getByLabel('下一轮模型');
    await dialog.getByText('暂无可用模型', { exact: true }).waitFor();
    assert.equal(
      await dialog.getByRole('button', { name: '创建分支', exact: true }).isDisabled(),
      true,
    );
    assert.equal(forks.length, 0);
    available = true;
    await dialog.getByRole('button', { name: '重新检查工作区和凭据', exact: true }).click();
    await branchModel.selectOption(platform);

    await dialog.getByRole('button', { name: '创建分支', exact: true }).click();
    await dialog.getByText('这条历史记录没有可恢复的产物和对话快照', { exact: true }).waitFor();
    assert.equal(forks[0].beforeMessageId, 'message-before');
    assert.equal(forks[0].versionId, undefined);
    assert.equal(forks[0].modelId, platform);
    baselineMissing = false;
    await dialog.getByRole('button', { name: '创建分支', exact: true }).click();
    await page.waitForFunction(() => (window as any).opened?.s === 'fork-message');
    await page.waitForFunction(() =>
      (
        document.querySelector('textarea[placeholder="描述页面或调整需求…"]') as HTMLTextAreaElement
      )?.value.startsWith('把这里改为蓝色'),
    );
    assert.equal(await input.inputValue(), original);
    assert.equal(forks[0].clientRequestId, forks[1].clientRequestId);
    assert.equal(forks[1].modelId, platform);
    assert.equal(sends.length, 0, 'fork不自动发消息');
    assert.equal(
      await page.evaluate(() =>
        Object.keys(localStorage)
          .filter((k) => k.includes('chat-draft'))
          .every((k) => k.includes('alice')),
      ),
      true,
    );
    // 身份隔离：bob看不到alice分支草稿；切回alice仍恢复原文。
    actor = 'bob';
    await page.reload();
    await input.waitFor();
    await page.waitForFunction(
      () =>
        document.querySelector('textarea') &&
        !(document.querySelector('textarea') as HTMLTextAreaElement).value,
    );
    assert.equal(await input.inputValue(), '');
    actor = 'alice';
    await page.reload();
    await page.waitForFunction(() =>
      (document.querySelector('textarea') as HTMLTextAreaElement)?.value.startsWith(
        '把这里改为蓝色',
      ),
    );
    assert.equal(await input.inputValue(), original);
    await nextModel.locator(`option:checked[value="${platform}"]`).waitFor({ state: 'attached' });
    // 刷新后发送恢复的原消息，验证真正入队的选项而非仅检查下拉框。
    const sent = page.waitForResponse('**/sessions/fork-message/messages');
    await page.getByRole('button', { name: '发送给 Agent', exact: true }).click();
    await sent;
    assert.equal(sends.length, 1);
    assert.equal(sends[0].body.modelId, platform);
    assert.equal(sends[0].body.content, original);
    await page.waitForFunction(() => document.querySelector('textarea')?.value === '');
    modelConfigured = true;
    await page.evaluate(() => (window as any).resetSession());
    await page.getByRole('button', { name: '从此处创建分支', exact: true }).waitFor();
    await page.getByRole('button', { name: '查看会话版本' }).click();
    const panel = page.getByRole('region', { name: '暂存版本' });
    const ready = panel
      .locator('.version-entry')
      .filter({ has: page.getByText('frozen-version', { exact: true }) });
    await ready.getByAltText('frozen-version · 运行截图').waitFor();
    assert.equal(await panel.locator('img[src*="design-must-not-show"]').count(), 0);
    // 点击整张图的交互容器，避免悬停时浮层截获 img 的点击。
    await ready.locator('.version-runtime-cover .ant-image').click();
    // 预览根节点负责遮罩和进退场动画，进入期间关闭可能打断过渡。
    const preview = page.getByRole('dialog', { name: 'frozen-version · 运行截图' });
    await preview.waitFor();
    await page.waitForFunction(() => {
      const root = document.querySelector('.ant-image-preview');
      return (
        root &&
        getComputedStyle(root).opacity === '1' &&
        !root.getAnimations().some((animation) => animation.playState === 'running')
      );
    });
    await preview.locator('.ant-image-preview-close').click();
    await preview.waitFor({ state: 'hidden' });
    await page.locator('.ant-image-preview-mask').waitFor({ state: 'hidden' });
    assert.equal(usedVersions.length, 0, '读取列表和截图不续期');
    const expired = panel
      .locator('.version-entry')
      .filter({ has: page.getByText('expired-version', { exact: true }) });
    await expired.getByText('历史已清理').first().waitFor();
    assert.equal(
      await expired.getByRole('button', { name: '创建聊天分支', exact: true }).isDisabled(),
      true,
    );
    assert.equal(
      await expired.getByRole('button', { name: '下载 ZIP', exact: true }).isDisabled(),
      true,
    );
    assert.equal(await expired.locator('img').count(), 0);
    const popupPromise = page.waitForEvent('popup');
    await ready.getByRole('button', { name: '查看版本', exact: true }).click();
    const versionPage = await popupPromise;
    await versionPage.waitForURL('**/works/versions/frozen-version');
    assert.deepEqual(usedVersions, ['/sessions/source/versions/frozen-version/use']);
    await versionPage.close();

    await ready.getByRole('button', { name: '创建聊天分支', exact: true }).click();
    await branchModel.selectOption({ label: '个人 · demo' });
    await dialog.getByRole('button', { name: '创建分支', exact: true }).click();
    await page.waitForFunction(() => (window as any).opened?.s === 'fork-version');
    assert.equal(forks.at(-1).versionId, 'frozen-version');
    assert.equal(forks.at(-1).modelId, personal);
    await nextModel.locator(`option:checked[value="${personal}"]`).waitFor({ state: 'attached' });
    assert.equal(forks.at(-1).beforeMessageId, undefined);
    assert.equal(usedVersions.length, 1, '创建分支不额外调用use');
    assert.equal(sends.length, 1, '版本分支不自动发送');
    // 任务执行中显式选择稍后发送；失败保留草稿，重试同requestId；双击不重复写。
    await page.evaluate(() => (window as any).resetSession());
    status = 'running';
    queueFailure = true;
    await page.reload();
    await input.waitFor();
    await input.fill('排队的新需求');
    await page.getByRole('button', { name: '稍后发送', exact: true }).click();
    await page.getByText('发送失败，请重试', { exact: true }).first().waitFor();
    assert.equal(await input.inputValue(), '排队的新需求');
    queueFailure = false;
    holdQueue = true;
    await page.getByRole('button', { name: '稍后发送', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('textarea')?.disabled);
    assert.equal(sends.length, 3);
    assert.equal(sends[1].body.clientRequestId, sends[2].body.clientRequestId);
    assert.equal(sends[2].body.mode, 'queue');
    releaseQueue!();
    holdQueue = false;
    await page.waitForFunction(
      () =>
        (
          document.querySelector(
            'textarea[placeholder="描述页面或调整需求…"]',
          ) as HTMLTextAreaElement
        )?.value === '',
    );
    // 暂停后新需求直接发送，保留继续原任务，不出现结束本轮。
    status = 'interrupted';
    repository = true;
    queueItems = [];
    await page.reload();
    await input.waitFor();
    await page.getByRole('button', { name: '继续任务', exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: /结束本轮|结束当前会话/ }).count(), 0);
    holdQueue = true;
    await input.fill('暂停后新需求');
    await page.getByRole('button', { name: '继续原任务', exact: true }).waitFor();
    await page.getByRole('button', { name: '发送给 Agent', exact: true }).click();
    await page.waitForFunction(
      () =>
        (
          document.querySelector(
            'textarea[placeholder="描述页面或调整需求…"]',
          ) as HTMLTextAreaElement
        )?.value === '',
    );
    await page.locator('.repository-sending').getByText('暂停后新需求').waitFor();
    await input.fill('下一条草稿');
    await input.press('Enter');
    assert.equal(sends.length, 4);
    holdQueue = false;
    releaseQueue!();
    await page.locator('.repository-sending').waitFor({ state: 'detached' });
    assert.equal(await input.inputValue(), '下一条草稿');
    await input.fill('');
    repository = false;
    assert.match(sends.at(-1)!.path, /\/messages$/);
    assert.equal(sends.at(-1)!.body.content, '暂停后新需求');
    // 触屏/窄屏不依赖hover，按钮位于气泡下方。
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: '从此处创建分支', exact: true }).waitFor();
    await page.waitForFunction(
      () => getComputedStyle(document.querySelector('.user-message-actions')!).opacity === '1',
    );
    assert.equal(
      await page
        .locator('.user-message-actions')
        .evaluate((el: any) => getComputedStyle(el).opacity),
      '1',
    );

    // 纯图消息分支：附件为新会话未发送副本，不重新上传、不自动发送。
    status = null;
    queueItems = [];
    pureImageMode = true;
    await page.evaluate(() => (window as any).resetSession());
    await page.reload();
    await input.waitFor();
    const imageOnly = page.locator('.from-user');
    assert.equal(await imageOnly.getByRole('button', { name: '复制消息' }).count(), 0);
    await imageOnly.getByAltText('聊天图片').waitFor();
    await imageOnly.getByRole('button', { name: '从此处创建分支', exact: true }).click();
    const priorSends = sends.length;
    await branchModel.selectOption({ label: '平台 · demo' });
    await dialog.getByRole('button', { name: '创建分支', exact: true }).click();
    await page.waitForFunction(() => (window as any).opened?.s === 'fork-message');
    await page.locator('.draft-images img').waitFor();
    assert.equal(await input.inputValue(), '');
    assert.equal(sends.length, priorSends);
    assert.equal(forks.at(-1).modelId, platform);
    await nextModel.locator(`option:checked[value="${platform}"]`).waitFor({ state: 'attached' });
    assert.equal(uploadCalls, 0);
    assert.match(
      await page.locator('.draft-images img').getAttribute('src'),
      /\/fork-message\/attachments\/copied-image$/,
    );
    assert.ok(
      !(await page.evaluate(() => Object.values(localStorage).join(''))).includes('/attachments/'),
    );
    assert.equal(await page.locator('.from-user').count(), 0, '选中消息不自动加入新会话历史');
    queueFailure = false;
    await page.getByRole('button', { name: '发送给 Agent', exact: true }).click();
    await page.locator('.draft-images').waitFor({ state: 'hidden' });
    assert.deepEqual(sends.at(-1)!.body.attachmentIds, ['copied-image']);
    assert.equal(sends.at(-1)!.body.content, '');
    assert.equal(sends.at(-1)!.body.modelId, platform);
    assert.equal(sends.at(-1)!.path, '/sessions/fork-message/messages');
    assert.deepEqual(Object.keys(sends.at(-1)!.body).sort(), [
      'attachmentIds',
      'clientRequestId',
      'content',
      'modelId',
    ]);
    assert.equal(uploadCalls, 0);
    // 另建一笔纯图分支，服务拒绝过期附件后保留草稿，重试不换幂等ID。
    await page.evaluate(() => (window as any).resetSession());
    await page
      .locator('.from-user')
      .getByRole('button', { name: '从此处创建分支', exact: true })
      .click();
    await dialog.getByRole('button', { name: '创建分支', exact: true }).click();
    await page.locator('.draft-images img').waitFor();
    queueFailure = true;
    await page.getByRole('button', { name: '发送给 Agent', exact: true }).click();
    await page.getByText('附件已过期，请重新选择截图', { exact: true }).waitFor();
    assert.equal(await page.locator('.draft-images img').count(), 1, '服务拒绝后保留图片草稿');
    const failedRequest = sends.at(-1)!.body.clientRequestId;
    const failedCount = sends.length;
    await page.getByRole('button', { name: '发送给 Agent', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('textarea')?.disabled);
    assert.equal(sends.length, failedCount + 1);
    assert.equal(sends.at(-1)!.body.clientRequestId, failedRequest);
    assert.deepEqual(sends.at(-1)!.body.attachmentIds, ['copied-image']);
    assert.equal(await page.locator('.draft-images img').count(), 1);
    assert.equal(uploadCalls, 0);
    await page.evaluate(() => (window as any).resetSession());
    await input.fill('保留草稿');
    const erase = bubble.getByRole('button', { name: '删除本轮对话' });
    await erase.waitFor();
    await page.evaluate(() =>
      (window as any).notifySession({
        data: JSON.stringify({
          sessionId: 'source',
          seq: 2,
          kind: 'session_changed',
          data: { removedRound: { runIds: ['source-run'] } },
        }),
      }),
    );
    await bubble.waitFor({ state: 'hidden', timeout: 4000 });
    assert.equal(await input.inputValue(), '保留草稿');
    await page.reload();
    await input.fill('保留草稿');
    await erase.click();
    const cancel = page.getByRole('button', { name: /^取\s*消$/ }).last();
    await cancel.click({ timeout: 4500 });
    await page.getByText('删除这轮对话？').last().waitFor({ state: 'hidden', timeout: 4000 });
    assert.equal(deletedRounds, 0);
    await erase.click();
    await page.getByRole('button', { name: '删除本轮', exact: true }).click({ timeout: 4500 });
    await bubble.waitFor({ state: 'hidden', timeout: 4000 });
    assert.equal(deletedRounds, 1);
    assert.equal(await input.inputValue(), '保留草稿');
    queueFailure = false;
    await input.fill('保留草稿\n');
    await input.evaluate((el: HTMLTextAreaElement) => {
      const dataTransfer = new DataTransfer();
      const canvas = document.createElement('canvas');
      canvas.width = 96;
      canvas.height = 96;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#edf4ff';
      ctx.fillRect(0, 0, 96, 96);
      ctx.fillStyle = '#4168e8';
      ctx.fillRect(6, 6, 84, 40);
      ctx.fillStyle = '#91b4ee';
      ctx.fillRect(6, 54, 64, 7);
      ctx.fillRect(6, 68, 81, 7);
      const bytes = Uint8Array.from(atob(canvas.toDataURL().split(',')[1]), (c) => c.charCodeAt(0));
      dataTransfer.items.add(new File([bytes], '页面.png', { type: 'image/png' }));
      dataTransfer.items.add(new File(['{"value":42}'], '数据.json', { type: 'application/json' }));
      dataTransfer.items.add(new File(['archive'], '参考.zip', { type: 'application/zip' }));
      for (const type of ['dragenter', 'dragover', 'drop'])
        el.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }));
    });
    const cards = page.locator('.composer .attachment-card');
    await cards.nth(2).waitFor({ timeout: 5000 });
    assert.equal(await input.inputValue(), '保留草稿\n');
    assert.match(await cards.nth(2).innerText(), /已解压 3 项/);
    const thumb = await cards.first().locator('img').boundingBox();
    const close = await cards.first().locator('button.attachment-remove').boundingBox();
    assert.ok(thumb.width === 44 && close.width <= 24 && close.x >= thumb.x + thumb.width);
    assert.ok(
      await page
        .locator('.composer .upload-cards')
        .evaluate(
          (el: HTMLElement) =>
            el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth,
        ),
      '三种附件同时可见',
    );
    if (process.env.PP_UPLOAD_PREVIEW)
      await page.locator('.composer').screenshot({ path: process.env.PP_UPLOAD_PREVIEW });
    await page.getByRole('button', { name: '移除 数据.json' }).click();
    assert.equal(await cards.count(), 2);
    await input.fill('保留草稿，参考附件');
    await page.locator('input[accept*=".json"][accept*=".zip"]').setInputFiles({
      name: '新版.json',
      mimeType: 'application/json',
      buffer: Buffer.from('{"sample":"never-in-chat"}'),
    });
    await page.getByRole('button', { name: '移除 新版.json' }).waitFor({ timeout: 5000 });
    const posted = page.waitForRequest(
      (request: any) =>
        request.method() === 'POST' && /\/(?:messages|message-queue)$/.test(request.url()),
    );
    await page.getByRole('button', { name: '发送给 Agent', exact: true }).click();
    const payload = (await posted).postDataJSON();
    assert.deepEqual(payload.attachmentIds, ['dropped-image']);
    assert.match(payload.content, /保留草稿[\s\S]*uploads\/zip-1234\//);
    assert.match(payload.content, /uploads\/新版\.json/);
    assert.doesNotMatch(payload.content, /数据\.json|base64|never-in-chat/);
    assert.deepEqual(errors, []);
  },
);
