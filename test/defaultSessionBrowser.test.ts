import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const chrome =
  process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = fileURLToPath(
  new URL('../preview-browser/node_modules/playwright-core/index.mjs', import.meta.url),
);
type Route = {
  request(): { url(): string; method(): string; postDataJSON(): Record<string, unknown> };
  fulfill(input: {
    status?: number;
    json?: unknown;
    contentType?: string;
    body?: string;
  }): Promise<void>;
};

/** 默认会话入口复用真实工作台与路由，仅隔离产物面板和业务接口。 */
test(
  '进入工作区默认会话、深链保留、返回历史、空态与过期响应隔离',
  {
    skip:
      process.env.PIXELPRINT_BROWSER_TESTS !== '1' ||
      !existsSync(chrome) ||
      !existsSync(playwright),
    timeout: 90000,
  },
  async (t) => {
    const bundle = await build({
      entryPoints: [root + '/web/src/main.tsx'],
      bundle: true,
      write: false,
      outdir: '/tmp/pixelprint-header-bundle',
      platform: 'browser',
      format: 'iife',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"development"' },
      plugins: [
        {
          name: 'isolated-editor',
          setup(builder) {
            builder.onResolve(
              {
                filter: /^\.\/(CodeEditor|FilesPanel|SessionCaptainPanel|ExecutionProgress)$/,
              },
              (args) => ({ path: args.path, namespace: 'stub' }),
            );
            builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
              contents: 'export default function Stub(){return null}',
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
      const asset = req.url === '/app.js' ? js : req.url === '/app.css' ? css : null;
      res.setHeader(
        'Content-Type',
        req.url === '/app.js'
          ? 'text/javascript'
          : req.url === '/app.css'
            ? 'text/css'
            : 'text/html; charset=utf-8',
      );
      res.end(
        asset ??
          (req.url === '/'
            ? '<h1>宣传首页</h1>'
            : '<!doctype html><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script>'),
      );
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const { chromium } = await import(pathToFileURL(playwright).href);
    const browser = await chromium.launch({
      headless: true,
      executablePath: chrome,
      chromiumSandbox: false,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(8000);
    await page.addInitScript(() => {
      (window as any).EventSource = class {
        addEventListener() {}
        close() {}
      };
    });
    const workspace = (workspaceId: string) => ({
      workspaceId,
      name: workspaceId,
      status: 'ready',
      configRevision: 1,
      teamId: null,
      isOwner: true,
      createdUserId: 'owner',
    });
    const branches = new Map<string, { sessionId: string; name: string; target: string }>();
    const sessions = (workspaceId: string) =>
      workspaceId === 'empty'
        ? []
        : [
            { sessionId: workspaceId + '-new', name: '最新会话', target: 'h5' },
            { sessionId: workspaceId + '-old', name: '旧会话', target: 'rn' },
          ];
    let retryFailure = true;
    let writes = 0;
    const forkRequests: Record<string, unknown>[] = [];
    const unexpectedWrites: string[] = [];
    let currentWorkspaceReady = true;
    let modelConfigured = false;

    await page.route('**/auth/me', (route: Route) =>
      route.fulfill({
        json: {
          userId: 'owner',
          eid: 'owner',
          name: 'Owner',
          provider: 'local',
        },
      }),
    );
    await page.route('**/api/d2c/**', async (route: Route) => {
      const req = route.request();
      const path = new URL(req.url()).pathname.slice('/api/d2c'.length);
      if (req.method() !== 'GET' && /^\/workspaces\/[^/]+\/sessions$/.test(path)) writes++;
      const send = (data: unknown) => route.fulfill({ json: { success: true, data } });
      if (req.method() === 'POST' && /^\/recent-sessions\/[^/]+$/.test(path)) return send({});

      if (req.method() === 'POST' && path === '/workspaces/one/repository-sources') {
        const { url, branch } = req.postDataJSON();
        assert.equal(url, 'https://github.com/example/demo');
        return send({
          defaultBranch: 'main',
          branches: ['main', 'dev'],
          branch: branch || 'main',
          directories: branch === 'dev' ? ['', 'apps', 'apps/site'] : [],
        });
      }
      if (req.method() === 'POST' && path === '/workspaces/one/repository-sessions') {
        const input = req.postDataJSON();
        assert.equal((input.remote as { branch: string }).branch, 'dev');
        assert.equal((input.remote as { root: string }).root, 'apps/site');
        assert.equal(input.figmaUrl, undefined);
        assert.equal(input.name, '自定义名称');
        return send({ sessionId: 'one-repo' });
      }
      if (path === '/sessions/one-old/repository-delivery') {
        const { plan } = req.postDataJSON();
        return send(
          plan === 'verified'
            ? { commit: 'delivered', binding: { branch: 'main' } }
            : { changes: ['src/App.tsx'], plan: 'verified', target: 'main', diff: '+edited' },
        );
      }
      if (req.method() === 'POST' && path === '/sessions/one-old/fork') {
        forkRequests.push(req.postDataJSON());
        if (forkRequests.length === 1) {
          return route.fulfill({
            status: 409,
            json: { success: false, resultMessage: '会话进度已更新，请重试' },
          });
        }
        const body = req.postDataJSON();
        const workspaceId = String(body.workspaceId);
        const sessionId = workspaceId + '-branch';
        branches.set(workspaceId, { sessionId, name: String(body.name), target: 'h5' });
        return send({ workspaceId, sessionId });
      }
      if (req.method() !== 'GET' && path !== '/users/resolve') unexpectedWrites.push(path);
      if (/^\/sessions\/[^/]+$/.test(path) && path !== '/sessions/active') {
        const sessionId = path.split('/')[2];
        return send({
          sessionId,
          workspaceId: sessionId.split('-')[0],
          name: sessionId,
          target: 'h5',
          timelineSeq: 8,
          fileRevision: 4,
          figmaUrl: 'https://www.figma.com/design/fixture',
        });
      }
      if (path.endsWith('/sharing'))
        return send({ public: false, shareId: null, canManage: false });
      if (path.endsWith('/timeline')) return send({ entries: [], nextSeq: 8, hasMore: false });
      if (path.endsWith('/message-queue')) return send({ items: [] });
      if (path === '/credentials/model/options')
        return send({
          userId: 'owner',
          options: modelConfigured
            ? [{ id: 'b'.repeat(64), source: 'platform', modelName: 'demo' }]
            : [],
        });
      if (path === '/credentials/figma/status')
        return send({ configured: true, credentialId: 'own-design' });
      if (path === '/workspaces')
        return route.fulfill({
          json: {
            success: true,
            rows: [
              { ...workspace('shared'), teamId: 'team', isOwner: false },
              { ...workspace('public'), teamId: 'pixelprint-public', isOwner: false },
              workspace('two'),
              { ...workspace('one'), status: currentWorkspaceReady ? 'ready' : 'preparing' },
              workspace('empty'),
            ],
            total: 5,
          },
        });
      if (path === '/teams' || path === '/sessions/active')
        return route.fulfill({ json: { success: true, rows: [], total: 0 } });
      const match = path.match(/^\/workspaces\/([^/]+)(\/sessions)?$/);
      if (match) {
        if (match[2]) {
          if (match[1] === 'retry' && retryFailure)
            return route.fulfill({
              status: 503,
              json: { success: false, resultMessage: '暂时不可用' },
            });
          if (match[1] === 'slow') await new Promise((resolve) => setTimeout(resolve, 250));
          const rows = sessions(match[1]);
          const branch = branches.get(match[1]);
          if (branch) rows.unshift(branch);
          return route.fulfill({ json: { success: true, rows, total: rows.length } });
        }
        return route.fulfill({ json: { success: true, data: workspace(match[1]) } });
      }
      return route.fulfill({ json: { success: true, data: { configured: false } } });
    });
    const base = 'http://127.0.0.1:' + String((server.address() as { port: number }).port);
    await page.goto(base + '/workbench');
    await page.getByRole('button', { name: '我的工作区', exact: true }).click();
    await page.locator('.workspace-home-row').filter({ hasText: 'one' }).click();
    await page.waitForURL('**/workbench/one/sessions/one-new');
    assert.equal(writes, 0);
    await page.goBack();
    await page.waitForURL(base + '/workbench');
    await page.getByRole('button', { name: '我的工作区', exact: true }).click();
    await page.locator('.workspace-home-row').first().waitFor();
    // Explicit session links preserve the requested session instead of selecting the first row.
    await page.goto(base + '/workbench/one/sessions/one-old');
    const draft = page.getByRole('textbox', { name: '给 Agent 的消息', exact: true });
    await draft.waitFor();
    assert.equal(new URL(page.url()).pathname, '/workbench/one/sessions/one-old');
    await page.goto(base + '/workbench/empty');
    await page.getByRole('dialog', { name: '新建会话' }).waitFor();
    assert.equal(writes, 0);
    await page.getByRole('dialog', { name: '新建会话' }).locator('.ant-modal-close').click();
    await page.getByText('创建第一个会话，开始设计与生成。', { exact: true }).waitFor();
    // Cancel stays cancelled until the user explicitly starts creating again.
    await page.getByRole('button', { name: '新建会话', exact: true }).first().click();
    await page.getByRole('dialog', { name: '新建会话' }).waitFor();
    await page.goto(base + '/workbench/retry');
    await page.getByRole('button', { name: '重新加载会话', exact: true }).waitFor();
    retryFailure = false;
    await page.getByRole('button', { name: '重新加载会话', exact: true }).click();
    await page.waitForURL('**/workbench/retry/sessions/retry-new');
    await page.goto(base + '/workbench/slow');
    await page.goto(base + '/workbench/two');
    await page.waitForURL('**/workbench/two/sessions/two-new');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(new URL(page.url()).pathname, '/workbench/two/sessions/two-new');
    assert.equal(writes, 0);
    await page.goto(base + '/workbench/one/sessions/one-old');
    await t.test('未发布会话从最新进度创建分支，失败可重试，成功进入目标工作区', async () => {
      await page.getByRole('button', { name: '会话操作', exact: true }).click();
      const fork = page.getByRole('button', { name: '创建分支并继续', exact: true });
      await draft.fill('未发送的消息');
      assert.equal(await fork.isDisabled(), true);
      await draft.fill('');
      await fork.click();
      const dialog = page.getByRole('dialog', { name: '创建分支并继续' });
      await dialog.getByText(/当前会话最新保存的对话和代码/).waitFor();
      const create = dialog.getByRole('button', { name: /创建分支$/ });
      await dialog.getByText('暂无可用模型', { exact: true }).waitFor();
      assert.equal(await create.isDisabled(), true);
      modelConfigured = true;
      await dialog.getByRole('button', { name: '重新检查工作区和凭据' }).click();
      const destination = dialog.getByLabel('目标工作区');
      await destination.locator('option[value="one"]').waitFor({ state: 'attached' });
      assert.equal(await destination.inputValue(), 'one');
      await destination.selectOption('shared');
      await dialog.getByText('目标团队成员可以查看新分支的对话、附件和代码。').waitFor();
      await destination.selectOption('public');
      await dialog.getByText('公共空间的所有用户都能查看新分支的对话、附件和代码。').waitFor();
      await destination.selectOption('two');
      await dialog.getByRole('button', { name: '重新检查工作区和凭据' }).click();
      await page.waitForFunction(
        () => !document.querySelector<HTMLSelectElement>('#fork-workspace')?.disabled,
      );
      assert.equal(await destination.inputValue(), 'two');
      assert.equal(await dialog.getByLabel('分支名称').inputValue(), 'one-old 分支');
      await create.click();
      await dialog.getByText('会话进度已更新，请重试').waitFor();
      assert.equal(new URL(page.url()).pathname, '/workbench/one/sessions/one-old');
      await create.click();
      await page.waitForURL(base + '/workbench/two/sessions/two-branch');
      await draft.waitFor();
      assert.equal(forkRequests.length, 2);
      assert.deepEqual(forkRequests[1], forkRequests[0]);
      assert.match(String(forkRequests[0].clientRequestId), /^[0-9a-f-]{36}$/i);
      assert.deepEqual(forkRequests[0], {
        clientRequestId: forkRequests[0].clientRequestId,
        credentialId: 'own-design',
        modelId: 'b'.repeat(64),
        name: 'one-old 分支',
        workspaceId: 'two',
      });
      assert.deepEqual(unexpectedWrites, []);
      await page.goBack();
      await page.waitForURL(base + '/workbench/one/sessions/one-old');
    });
    await t.test('在原工作区创建分支后，会话列表刷新并选中新分支', async () => {
      await page.getByRole('button', { name: '会话操作', exact: true }).click();
      await page.getByRole('button', { name: '创建分支并继续', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '创建分支并继续' });
      const destination = dialog.getByLabel('目标工作区');
      await destination.locator('option[value="one"]').waitFor({ state: 'attached' });
      assert.equal(await destination.inputValue(), 'one');
      await dialog.getByLabel('分支名称').fill('同区分支');
      await dialog.getByRole('button', { name: /创建分支$/ }).click();
      await page.waitForURL(base + '/workbench/one/sessions/one-branch');
      await page.getByRole('button', { name: /同区分支/, current: 'page' }).waitFor();
      assert.notEqual(forkRequests[2].clientRequestId, forkRequests[0].clientRequestId);
      assert.deepEqual(unexpectedWrites, []);
    });
    await t.test('当前工作区未就绪时预选首个可用个人工作区', async () => {
      currentWorkspaceReady = false;
      await page.getByRole('button', { name: '会话操作', exact: true }).click();
      await page.getByRole('button', { name: '创建分支并继续', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '创建分支并继续' });
      const destination = dialog.getByLabel('目标工作区');
      await destination.locator('option[value="two"]').waitFor({ state: 'attached' });
      assert.equal(await destination.locator('option[value="one"]').count(), 0);
      assert.equal(await destination.inputValue(), 'two');
      await dialog.getByRole('button', { name: /取\s*消/ }).click();
      assert.equal(forkRequests.length, 3);
    });
    await t.test('设计稿会话先审阅再确认推送', async () => {
      await page.goto(base + '/workbench/one/sessions/one-old');
      await page.getByText('推送代码', { exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '推送到代码仓库' });
      await dialog.locator('input[name=url]').fill('https://github.com/example/demo');
      await dialog.locator('input[name=token]').fill('test');
      await dialog.getByText('审阅变更').click();
      await dialog.getByText('+edited').waitFor();
      await dialog.getByText('确认推送').click();
      await dialog.getByText('delivered').waitFor();
    });
    await t.test('仓库开发无需设计稿即可进入会话', async () => {
      currentWorkspaceReady = true;
      await page.goto(base + '/workbench/one/sessions/one-old');
      await page.locator('.session-create').click();
      const form = page.locator('.new-session-form');
      await form.getByText('仓库开发').click();
      await form.locator('input[type=url]').fill('https://github.com/example/demo');
      assert.equal(await form.locator('#session-name').inputValue(), 'demo');
      await form.getByText('加载仓库').click();
      await form.getByText(/未找到 JSX/).waitFor();
      assert.ok(await form.getByText('创建并运行').isDisabled());

      await form.locator('#session-name').fill('自定义名称');
      await form.locator('#git-branch').click();
      await page.locator('.ant-select-item-option-content').filter({ hasText: 'dev' }).click();
      await form.locator('#git-root').click();
      await page
        .locator('.ant-select-item-option-content')
        .filter({ hasText: '/apps/site' })
        .click();
      await form.getByText(/会话根目录对应仓库的 \/apps\/site/).waitFor();
      assert.equal(await form.locator('#session-name').inputValue(), '自定义名称');
      await form.getByText('创建并运行').click();
      await page.waitForURL(base + '/workbench/one/sessions/one-repo');
      await page.getByText('推送代码', { exact: true }).waitFor();
    });
  },
);
