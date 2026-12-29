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

/** 使用真实主应用、会话头、导航保护和迁移弹窗，仅隔离编辑器与业务服务。 */
test(
  '会话迁移：权限、分页归属、运行禁用、草稿保护、冲突重试与旧深链',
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
      outdir: '/tmp/pixelprint-session-migration',
      platform: 'browser',
      format: 'iife',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"development"' },
      plugins: [
        {
          name: 'isolated-editor',
          setup(builder) {
            builder.onResolve(
              { filter: /^\.\/(CodeEditor|FilesPanel|SessionCaptainPanel|ExecutionProgress)$/ },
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
    const server = createServer((req, res) => {
      const ext = req.url === '/app.js' ? '.js' : req.url === '/app.css' ? '.css' : '';
      res.setHeader(
        'Content-Type',
        ext === '.js'
          ? 'text/javascript'
          : ext === '.css'
            ? 'text/css'
            : 'text/html; charset=utf-8',
      );
      res.end(
        ext
          ? bundle.outputFiles.find((file) => file.path.endsWith(ext))!.text
          : '<!doctype html><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script>',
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
      executablePath: chrome,
      headless: true,
      chromiumSandbox: false,
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(8000);
    await page.addInitScript(() => {
      const sources: any[] = [];
      (window as any).__migrationSources = sources;
      (window as any).EventSource = class {
        listeners = new Map();
        closed = false;
        constructor() {
          sources.push(this);
        }
        addEventListener(kind: string, listener: unknown) {
          this.listeners.set(kind, listener);
        }
        close() {
          this.closed = true;
        }
      };
    });
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    let owner = true;
    let status: string | null = null;
    let activeRunId: string | null = null;
    let currentWorkspace = 'source';
    let fail = false;
    let denySource = false;
    let slowCanonical = false;
    let listFailure = false;
    let denySession = false;
    const writes: Record<string, unknown>[] = [];
    const workspace = (
      workspaceId: string,
      teamId: string | null = null,
      isOwner = true,
      ready = true,
    ) => ({
      workspaceId,
      name: workspaceId,
      teamId,
      isOwner,
      status: ready ? 'ready' : 'preparing',
      configRevision: 1,
      canRename: isOwner,
      canDelete: isOwner,
      createdUserId: 'owner',
      resource: null,
    });
    const session = () => ({
      sessionId: 'keep-id',
      workspaceId: currentWorkspace,
      name: '待迁移会话',
      target: 'h5',
      canRename: owner,
      repository: {
        url: 'https://example.org/team/demo.git',
        branch: 'main',
        root: '',
        sha: 'a'.repeat(40),
      },
      canDelete: true,
      createdUserId: 'owner',
      fileRevision: 1,
      timelineSeq: 0,
      activeRunId,
      activeRunStatus: status,
      validationState: null,
    });
    await page.route('**/auth/me', (route: Route) =>
      route.fulfill({ json: { userId: 'owner', name: 'Owner' } }),
    );
    await page.route('**/api/d2c/**', async (route: Route) => {
      const req = route.request();
      const url = new URL(req.url());
      const path = url.pathname.slice('/api/d2c'.length);
      const send = (data: unknown) => route.fulfill({ json: { success: true, data } });
      const rows = (items: unknown[], total = items.length) =>
        route.fulfill({ json: { success: true, rows: items, total } });
      if (path === '/sessions/keep-id/migrate') {
        assert.equal(req.method(), 'POST');
        writes.push(req.postDataJSON());
        if (fail)
          return route.fulfill({
            status: 409,
            json: { success: false, resultMessage: '会话正在运行，请稍后重试' },
          });
        currentWorkspace = String(req.postDataJSON().workspaceId);
        // 模拟服务端先广播归属事件，再返回本页迁移写请求。
        await page.evaluate(() => {
          const source = (window as any).__migrationSources.findLast((item: any) => !item.closed);
          source.listeners.get('session_changed')(
            new MessageEvent('session_changed', {
              data: JSON.stringify({
                sessionId: 'keep-id',
                seq: 1,
                kind: 'session_changed',
                data: { workspaceId: 'team-target', previousWorkspaceId: 'source' },
              }),
            }),
          );
        });
        return send(session());
      }
      if (path === '/sessions/keep-id') {
        if (denySession)
          return route.fulfill({
            status: 403,
            json: { success: false, resultMessage: '已失去会话访问权限' },
          });
        if (slowCanonical) await new Promise((resolve) => setTimeout(resolve, 300));
        return send(session());
      }
      if (path.endsWith('/timeline')) return send({ entries: [], nextSeq: 0, hasMore: false });
      if (path.endsWith('/message-queue')) return send({ items: [] });
      if (path.endsWith('/sharing')) return send({ public: false, canManage: false });
      const teams = [
        { teamId: 'first', name: '默认团队', isOwner: false, memberCount: 0 },
        { teamId: 'team', name: '设计团队', isOwner: false, memberCount: 0 },
      ];
      if (path === '/teams') return rows(teams);
      if (path.startsWith('/teams/'))
        return send({ ...teams.find((team) => path === '/teams/' + team.teamId), members: [] });
      if (path === '/sessions/active') return rows([]);
      if (path === '/workspaces') {
        if (url.searchParams.get('pageSize') === '100') {
          if (listFailure)
            return route.fulfill({
              status: 503,
              json: { success: false, resultMessage: '目录读取失败' },
            });
          return url.searchParams.get('page') === '2'
            ? rows([workspace('team-target', 'team', false)], 5)
            : rows(
                [
                  workspace('source'),
                  workspace('personal-target'),
                  workspace('forbidden', null, false),
                  workspace('unready', null, true, false),
                ],
                5,
              );
        }
        return rows([
          workspace('source'),
          workspace('personal-target'),
          workspace('team-target', 'team', false),
        ]);
      }
      if (path === '/users/resolve') return send({ users: [] });
      if (path.startsWith('/workspaces/')) {
        if (path === '/workspaces/source' && denySource)
          return route.fulfill({
            status: 403,
            json: { success: false, resultMessage: '原工作区已失权' },
          });
        if (path.endsWith('/sessions')) return rows([session()]);
        const workspaceId = path.split('/')[2];
        return send(workspace(workspaceId, workspaceId === 'team-target' ? 'team' : null));
      }
      return send({ configured: false });
    });
    const actions = page.getByRole('button', { name: '会话操作', exact: true });
    async function showActions() {
      if ((await actions.getAttribute('aria-expanded')) !== 'true') await actions.click();
    }
    const open = async () => {
      await page.goto(`${base}/workbench/source/sessions/keep-id`);
      await showActions();
      await page.getByRole('button', { name: '迁移到工作区', exact: true }).waitFor();
    };
    const dialog = page.getByRole('dialog', { name: '迁移会话到工作区' });
    const migrate = page.getByRole('button', { name: '迁移到工作区', exact: true });
    await open();
    const menu = page.locator('.action-menu-actions');
    for (const name of ['重命名会话', '删除会话', '重新连接']) {
      assert.equal(await menu.getByRole('button', { name, exact: true }).count(), 0);
    }
    await actions.click();
    await page.getByRole('button', { name: '修改会话名称', exact: true }).click();
    await page.getByRole('textbox', { name: '会话名称', exact: true }).waitFor();
    assert.equal(await actions.getAttribute('aria-expanded'), 'false');
    for (const active of ['queued', 'running', 'stopping', 'waiting_input', 'interrupted']) {
      status = active;
      await open();
      assert.equal(await migrate.isDisabled(), true, active);
      if (active === 'interrupted')
        assert.match((await migrate.getAttribute('title')) || '', /结束当前轮次/);
    }
    status = null;
    activeRunId = 'still-active';
    await open();
    assert.equal(await migrate.isDisabled(), true);
    activeRunId = null;
    owner = false;
    await page.goto(`${base}/workbench/source/sessions/keep-id`);
    await page.locator('.session-heading').waitFor();
    await showActions();
    assert.equal(await migrate.count(), 0);
    owner = true;
    await open();
    await showActions();
    await migrate.click();
    await dialog.getByLabel('目标工作区').selectOption('team-target');
    assert.deepEqual(await dialog.locator('option').allTextContents(), [
      '请选择工作区',
      'personal-target（个人）',
      'team-target（设计团队）',
    ]);
    assert.match(await dialog.innerText(), /目标工作区成员可访问/);
    assert.match(await dialog.innerText(), /原工作区成员可能失去访问权限/);
    assert.match(await dialog.innerText(), /已导入的仓库代码/);
    assert.match(await dialog.innerText(), /已公开发布的作品及已下载内容不会因迁移撤回/);
    await page.screenshot({
      path: '/tmp/pixelprint-session-migration-public.png',
      animations: 'disabled',
    });
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    assert.equal(writes.length, 0);
    listFailure = true;
    await showActions();
    await migrate.click();
    await dialog.getByText('目录读取失败').waitFor();
    assert.equal(await dialog.getByRole('button', { name: '确认迁移' }).isDisabled(), true);
    listFailure = false;
    await dialog.getByRole('button', { name: '重新读取工作区' }).click();
    await dialog.getByLabel('目标工作区').selectOption('team-target');
    await dialog.getByRole('button', { name: '取消', exact: true }).click();

    const draft = page.getByRole('textbox', { name: '给 Agent 的消息', exact: true });
    await draft.fill('保留我的未提交内容');
    await showActions();
    await migrate.click();
    await dialog.getByLabel('目标工作区').selectOption('team-target');
    await dialog.getByRole('button', { name: '确认迁移' }).click();
    const leave = page.getByRole('dialog', { name: '放弃未保存的修改？' });
    await leave.getByRole('button', { name: '取消', exact: true }).click();
    assert.equal(writes.length, 0);
    assert.equal(await draft.inputValue(), '保留我的未提交内容');
    fail = true;
    await dialog.getByRole('button', { name: '确认迁移' }).click();
    await leave.getByRole('button', { name: '放弃并进入' }).click();
    await dialog.getByText('会话正在运行，请稍后重试').waitFor();
    assert.equal(await draft.inputValue(), '保留我的未提交内容');
    assert.equal(new URL(page.url()).pathname, '/workbench/source/sessions/keep-id');
    fail = false;
    await dialog.getByRole('button', { name: '确认迁移' }).click();
    await leave.getByRole('button', { name: '放弃并进入' }).click();
    await page.waitForURL('**/workbench/team-target/sessions/keep-id');
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.deepEqual(writes, [
      { workspaceId: 'team-target', expectedWorkspaceId: 'source' },
      { workspaceId: 'team-target', expectedWorkspaceId: 'source' },
    ]);
    const manage = page.getByRole('button', { name: '团队管理', exact: true });
    const teamDialog = page.getByRole('dialog', { name: '团队管理' });
    await manage.click();
    await teamDialog.locator('.team-heading').getByText('设计团队', { exact: true }).waitFor();
    await teamDialog.getByLabel('选择团队').click();
    await page.locator('.ant-select-item-option').filter({ hasText: '默认团队' }).click();
    await teamDialog.locator('.team-heading').getByText('默认团队', { exact: true }).waitFor();
    await teamDialog.locator('.ant-modal-close').click();
    await teamDialog.waitFor({ state: 'hidden' });
    await manage.click();
    await teamDialog.locator('.team-heading').getByText('设计团队', { exact: true }).waitFor();
    await teamDialog.locator('.ant-modal-close').click();
    await teamDialog.waitFor({ state: 'hidden' });
    // 旧深链场景从无未提交草稿的页面开始；上文已独立验证迁移时的草稿保护。
    await page.evaluate(() => localStorage.clear());
    denySource = true;
    await page.goto(`${base}/workbench/source/sessions/keep-id`);
    await page.waitForURL('**/workbench/team-target/sessions/keep-id');
    await page.locator('.session-heading').waitFor();
    // 离开旧深链后，迟到的归属读取不得拉回原会话。
    slowCanonical = true;
    // 上一场景已验证草稿保留；此场景清除其缓存，单独验证迟到定位不覆盖后续导航。
    await page.evaluate(() => localStorage.clear());
    await page.goto(`${base}/workbench/source/sessions/keep-id`);
    await page.getByRole('button', { name: '打开工作台菜单' }).click();
    await page.getByRole('button', { name: '作品库', exact: true }).click();
    await page.waitForURL('**/works');
    await page.waitForTimeout(500);
    assert.equal(new URL(page.url()).pathname, '/works');
    slowCanonical = false;
    denySource = false;
    currentWorkspace = 'source';
    await open();
    const emitMigration = () =>
      page.evaluate(() => {
        const source = (window as any).__migrationSources.findLast((item: any) => !item.closed);
        source.listeners.get('session_changed')(
          new MessageEvent('session_changed', {
            data: JSON.stringify({
              sessionId: 'keep-id',
              seq: 1,
              kind: 'session_changed',
              data: { workspaceId: 'untrusted-event-target', previousWorkspaceId: 'source' },
            }),
          }),
        );
      });
    currentWorkspace = 'personal-target';
    await emitMigration();
    await page.waitForURL('**/workbench/personal-target/sessions/keep-id');
    await page.locator('.session-heading').waitFor();
    // 断线后的摘要刷新也按当前归属重鉴权并跳转。
    currentWorkspace = 'source';
    await open();
    currentWorkspace = 'personal-target';
    await page.evaluate(() => {
      const source = (window as any).__migrationSources.findLast((item: any) => !item.closed);
      source.onerror();
    });
    await page.waitForURL('**/workbench/personal-target/sessions/keep-id');
    // 事件只触发读取，导航使用重新鉴权后的 workspaceId；失权后隐藏原会话。
    currentWorkspace = 'source';
    await open();
    denySession = true;
    await emitMigration();
    await page.getByRole('heading', { name: '没有访问权限', exact: true }).waitFor();
    assert.equal(await page.locator('.session-heading').count(), 0);
  },
);
