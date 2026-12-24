import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = fileURLToPath(
  new URL('../preview-browser/node_modules/playwright-core/index.mjs', import.meta.url),
);

test(
  '工作台最近会话、搜索、空间切换和指定工作区直接创建',
  {
    skip:
      process.env.PIXELPRINT_BROWSER_TESTS !== '1' ||
      !existsSync(chrome) ||
      !existsSync(playwright),
    timeout: 90000,
  },
  async (t) => {
    const { chromium } = await import(pathToFileURL(playwright).href);
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    t.after(() => browser.close());
    const bundle = await build({
      entryPoints: ['web/src/main.tsx'],
      bundle: true,
      write: false,
      outfile: '/tmp/wb-check/app.js',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
      external: ['./CodeEditor'],
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
    page.setDefaultTimeout(8000);
    const sessions = [
      '亚欧机场快线',
      '酒店首页改版',
      '省钱券 3.0',
      '韩铁火车票',
      '跨境出行',
      '会员中心',
      ...Array.from({ length: 6 }, (_, i) => '项目' + i),
    ].map((name, i) => ({
      name,
      createdUserId: 'tester',
      creatorName: '小明',
      figmaUrl: 'https://www.figma.com/design/example?node-id=1-2',
      collaboratorUserIds: ['tester', 'alice', 'bob'],
      sessionId: 's' + i,
      timelineSeq: 2,
      canRename: true,
      workspaceId: 'w',
      workspaceName: '出行产品',
      target: ['h5', 'rn'][i % 2],
      updatedAt: new Date().toISOString(),
      openedAt: Date.now() - 3600000 * i,
      status: i === 2 ? 'running' : 'succeeded',
    }));
    const workspace = { workspaceId: 'w', name: '出行产品', status: 'ready', teamId: null };
    const errors: string[] = [];
    page.on('pageerror', (error: Error) => errors.push(error.stack || error.message));
    let recentName = sessions[0].name;
    let simulateRename = false;
    let failure: { path: string; status: number } | undefined;
    await page.route(
      '**/*',
      async (route: {
        request: () => {
          url: () => string;
          method: () => string;
          postDataJSON: () => { name: string };
        };
        fulfill: (options: Record<string, unknown>) => Promise<void>;
      }) => {
        const url = new URL(route.request().url());
        if (url.pathname === '/auth/me')
          return route.fulfill({ json: { userId: 'tester', name: '小明', provider: 'local' } });
        const path = url.pathname.replace(/^\/api\/d2c/, '');
        if (/^\/assets\/panda-(missing|locked|offline|error)\.svg$/.test(path))
          return route.fulfill({ path: 'web/public' + path, contentType: 'image/svg+xml' });
        if (failure && path === failure.path)
          return route.fulfill({
            status: failure.status,
            json: { success: false, resultMessage: '请求未完成' },
          });
        if (path === '/recent-sessions')
          return route.fulfill({
            json: {
              success: true,
              data: [{ ...sessions[0], name: recentName }, ...sessions.slice(1)],
            },
          });
        if (path.startsWith('/recent-sessions/'))
          return route.fulfill({ json: { success: true, data: true } });
        if (simulateRename && path === '/sessions/s0') {
          const patch = route.request().method() === 'PATCH';
          if (patch) recentName = route.request().postDataJSON().name;
          const name = patch ? route.request().postDataJSON().name : '快照新标题';
          return route.fulfill({
            json: { success: true, data: { ...sessions[0], name, timelineSeq: patch ? 5 : 3 } },
          });
        }
        if (path === '/versions' || path === '/plaza/sessions') {
          const data = { rows: [], items: [], total: 0, page: 1, pageSize: 12 };
          return route.fulfill({ json: { success: true, data, rows: [], total: 0 } });
        }
        if (path === '/workbench' || path === '/workbench/w/sessions/s0')
          return route.fulfill({
            contentType: 'text/html',
            body: '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script>',
          });
        if (path === '/app.js' || path === '/app.css')
          return route.fulfill({
            contentType: path.endsWith('css') ? 'text/css' : 'application/javascript',
            body: bundle.outputFiles.find((f) => f.path.endsWith(path))!.text,
          });
        if (path === '/assets/pixelprint-logo.png' || path === '/assets/pixelprint-avatar.png')
          return route.fulfill({ path: 'web/public' + path });
        if (path === '/full.png')
          return route.fulfill({
            contentType: 'image/svg+xml',
            body: '<svg xmlns="http://www.w3.org/2000/svg" width="500" height="1000"><rect width="500" height="1000" fill="teal"/></svg>',
          });
        if (path === '/cover.png')
          return route.fulfill({
            contentType: 'image/svg+xml',
            body: '<svg xmlns="http://www.w3.org/2000/svg" width="500" height="1000"><rect width="500" height="1000" fill="white"/><rect x="40" width="420" height="1000" fill="#3480ff"/></svg>',
          });
        const rows =
          path === '/teams'
            ? [
                { name: '公共空间', teamId: 'pixelprint-public', isPublic: true },
                { name: '火车票设计组', teamId: 'team' },
              ]
            : path === '/workspaces'
              ? [workspace]
              : sessions.filter((s) => s.name.includes(url.searchParams.get('q') || ''));
        const data = path.endsWith('/previews')
          ? { entries: [], current: null, lastReady: null }
          : path.endsWith('/message-queue')
            ? { items: [] }
            : path.endsWith('/timeline')
              ? {
                  entries: ['user', 'assistant'].map((role, i) => ({
                    sessionId: 's0',
                    entryId: 'msg' + i,
                    seq: i + 1,
                    kind: 'message',
                    at: new Date().toISOString(),
                    data: {
                      role,
                      authorUserId: role === 'user' ? 'tester' : undefined,
                      text: i
                        ? [
                            '## 已修改',
                            '',
                            '**已更新** 查询区和 `Button` 样式。',
                            '',
                            '```js',
                            'const styles = ' +
                              JSON.stringify({
                                padding: '8px',
                                color: '#555',
                                description: 'button'.repeat(30),
                              }) +
                              ';',
                            '```',
                          ].join('\n')
                        : '请调整查询区的间距。',
                    },
                  })),
                  hasMore: false,
                }
              : path === '/workspaces/w'
                ? workspace
                : path.endsWith('/files')
                  ? {
                      files:
                        path.includes('/s0/') || path.includes('/s1/')
                          ? [
                              {
                                path: 'design-reference/root-1_2.png',
                                kind: 'asset',
                                url: path.includes('/s0/') ? '/cover.png' : '/full.png',
                              },
                            ]
                          : [],
                    }
                  : (sessions.find((s) => path.endsWith('/' + s.sessionId)) ?? {});
        return route.fulfill({ json: { success: true, data, rows, total: rows.length } });
      },
    );
    await page.goto('http://localhost/workbench');
    await page.waitForFunction(
      () =>
        parseFloat(document.querySelector<HTMLElement>('.wb-screen img')?.style.width || '0') > 115,
    );
    await page.waitForFunction(
      () =>
        document.querySelector<HTMLImageElement>('.wb-screen img[src="/full.png"]')
          ?.naturalWidth === 500,
    );
    assert.equal(
      await page
        .locator('.wb-screen img[src="/full.png"]')
        .evaluate((img: HTMLElement) => img.style.width),
      '100%',
    );
    await page.locator('button.wb-row').first().waitFor();
    assert.equal(await page.locator('.wb-recent button').count(), 10);
    assert.equal(await page.locator('button.wb-row').count(), 12);
    await page.setViewportSize({ width: 1280, height: 720 });
    const visibleRows = await page
      .locator('button.wb-row')
      .evaluateAll(
        (rows: Element[]) =>
          rows.filter((row) => row.getBoundingClientRect().bottom <= innerHeight).length,
      );
    assert.ok(visibleRows >= 5, '首屏完整显示至少五条会话，实际 ' + visibleRows);
    await page.setViewportSize({ width: 1440, height: 950 });
    await page.getByRole('img', { name: '协作者 alice' }).first().waitFor();
    assert.equal(await page.locator('button.wb-row').first().locator('.wb-portrait').count(), 3);
    await page.getByRole('button', { name: '下一组会话' }).click();
    await page.waitForFunction(() => document.querySelector('.wb-recent')!.scrollLeft > 500);
    await page.getByRole('button', { name: '上一组会话' }).click();
    await page.waitForFunction(() => document.querySelector('.wb-recent')!.scrollLeft === 0);
    await mkdir('.runtime', { recursive: true });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 930 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.evaluate(() => document.fonts.ready.then(() => true));
      await page.screenshot({
        path: '.runtime/workbench-' + width + '.png',
        animations: 'disabled',
      });
    }
    await page.keyboard.press('Control+k');
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      '搜索会话',
    );
    const search = page.getByRole('searchbox');
    await search.fill('酒店');
    await page.locator('button.wb-row').filter({ hasText: '酒店' }).waitFor();
    assert.equal(await page.locator('button.wb-row').count(), 1);
    await search.fill('');
    const side = page.locator('.wb-side');
    for (const label of ['作品库', '广场']) {
      await side.getByRole('button', { name: label, exact: true }).click();
      await page.locator(label === '作品库' ? '.library-layout' : '.plaza-layout').waitFor();
      assert.equal(await side.locator('nav [aria-current="page"]').innerText(), label);
      assert.equal(await page.locator('.primary-navigation').count(), 0);
    }
    await page.getByRole('button', { name: '个人空间', exact: true }).click();
    const workspaceRow = page.locator('.workspace-home-row').first();
    await workspaceRow.click();
    await page.waitForURL('**/workbench/w/sessions/s0');
    await page.getByRole('button', { name: '返回工作区列表', exact: true }).click();
    await workspaceRow.waitFor();
    const actions = page.locator('.wb-create-actions');
    const createWorkspace = actions.getByRole('button', { name: '新建工作区' });
    const createSession = actions.getByRole('button', { name: '新建会话' });
    for (const width of [375, 1440]) {
      await page.setViewportSize({ width, height: 950 });
      const left = await createWorkspace.boundingBox();
      const right = await createSession.boundingBox();
      assert.ok(left && right);
      assert.equal(left.y, right.y);
      assert.equal(left.height, right.height);
      assert.ok(left.x >= 0 && left.x + left.width < right.x && right.x + right.width <= width);
    }
    await createWorkspace.click();
    const createDialog = page.getByRole('dialog', { name: '新建工作区' });
    await createDialog.waitFor();
    await page.keyboard.press('Escape');
    await createDialog.waitFor({ state: 'hidden' });
    assert.equal(await side.locator('.wb-spaces [aria-current="page"]').innerText(), '个人空间');
    assert.equal(await page.locator('.wb-recent').count(), 0);
    await page.getByRole('button', { name: '工作台', exact: true }).click();
    await page.getByRole('button', { name: '新建会话', exact: true }).click();
    await page.locator('.workspace-switcher-panel .list-item').first().click();
    await page.getByRole('dialog', { name: '新建会话' }).waitFor();
    assert.equal(new URL(page.url()).pathname, '/workbench/w');
    const modal = page.getByRole('dialog', { name: '新建会话' });
    await page.waitForFunction(() => document.activeElement?.id === 'session-figma');
    assert.deepEqual(
      await modal
        .locator('#session-figma, #session-target-label, #session-name')
        .evaluateAll((nodes: Element[]) => nodes.map((node) => node.id)),
      ['session-figma', 'session-target-label', 'session-name'],
    );
    assert.equal(await modal.getByRole('checkbox').count(), 0);
    await modal.getByRole('radio', { name: 'React Native' }).check();
    assert.equal(await modal.getByRole('radio', { name: 'React Native' }).isChecked(), true);
    assert.ok(await modal.evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth));
    await page.screenshot({ path: '.runtime/workbench-modal-mobile.png', animations: 'disabled' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({ path: '.runtime/workbench-modal.png', animations: 'disabled' });
    await modal.getByRole('button', { name: '取消' }).click();
    await modal.waitFor({ state: 'hidden' });
    await page.setViewportSize({ width: 1440, height: 900 });
    simulateRename = true;
    await page.addInitScript(`
      window.EventSource = class extends EventTarget {
        constructor() { super(); window.sessionStream = this; }
        close() { if (window.sessionStream === this) delete window.sessionStream; }
      };
    `);
    await page.goto('http://localhost/workbench/w/sessions/s0');
    await page
      .locator('.session-heading .wb-portrait')
      .first()
      .waitFor()
      .catch(() => {
        throw Error(errors.join(' ') || '详情未展示作者');
      });
    assert.equal(await page.locator('.session-heading .wb-portrait').count(), 3);
    await page.locator('.from-user .wb-portrait').first().waitFor();
    await page.waitForFunction(
      () => document.querySelector<HTMLImageElement>('.timeline .agent-face')?.naturalWidth,
    );
    const reply = page.locator('.timeline .from-agent .markdown-message').first();
    await reply.getByRole('heading', { name: '已修改', level: 2 }).waitFor();
    assert.equal(await reply.locator('strong').textContent(), '已更新');
    assert.equal(await reply.locator('p code').textContent(), 'Button');
    assert.match(await reply.locator('pre code.language-js').innerText(), /const styles/);
    await page.evaluate(`Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async text => { document.body.dataset.copied = text; } }
    }); void 0`);
    const copyCode = reply.getByRole('button', { name: '复制代码' });
    await copyCode.click();
    await copyCode.getByText('已复制').waitFor();
    assert.equal(
      await page.locator('body').getAttribute('data-copied'),
      (await reply.locator('pre code').textContent())!.replace(/\n$/, ''),
    );
    assert.ok(
      await reply
        .locator('pre')
        .evaluate(
          (el: HTMLElement) =>
            el.scrollWidth > el.clientWidth && getComputedStyle(el).overflowX === 'auto',
        ),
    );
    assert.ok(await reply.evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth));
    assert.ok(
      await page.evaluate(
        () =>
          Math.abs(
            document.querySelector('.from-user .markdown-message')!.getBoundingClientRect().left -
              document.querySelector('.from-agent .markdown-message')!.getBoundingClientRect().left,
          ) < 2,
      ),
    );
    await page.locator('.session-heading .session-design-link').waitFor();
    const activeTitle = page.locator('.item-list [aria-current="page"] .session-title-text');
    await activeTitle.filter({ hasText: '快照新标题' }).waitFor();
    await page.waitForFunction('!!window.sessionStream');
    const emitTitle = (seq: number, name: string) =>
      page.evaluate(
        (data: string) => {
          (window as unknown as { sessionStream: EventTarget }).sessionStream.dispatchEvent(
            new MessageEvent('session_changed', { data }),
          );
        },
        JSON.stringify({ sessionId: 's0', seq, kind: 'session_changed', data: { name } }),
      );
    await emitTitle(4, '自动命名');
    await activeTitle.filter({ hasText: '自动命名' }).waitFor();
    await page.locator('.session-name-button').click();
    const input = page.locator('.session-name-edit input');
    await input.fill('手动改名');
    await input.press('Enter');
    await activeTitle.filter({ hasText: '手动改名' }).waitFor();
    await emitTitle(4, '迟到的旧标题');
    await page.getByRole('button', { name: '刷新会话列表' }).first().click();
    await activeTitle.filter({ hasText: '手动改名' }).waitFor();
    assert.equal(await page.locator('.session-name-button').innerText(), '手动改名');
    await page.getByRole('button', { name: '打开工作台菜单' }).click();
    await side.waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await side.waitFor({ state: 'hidden' });
    await page.screenshot({ path: '.runtime/workbench-detail.png', animations: 'disabled' });
    for (const name of ['刷新', '审查元素', '调试面板', '预览设置', '全屏预览']) {
      await page
        .locator('.session-preview-toolbar')
        .getByRole('button', { name, exact: true })
        .waitFor();
    }
    await page.getByRole('button', { name: '会话操作', exact: true }).click();
    await page.getByRole('button', { name: '执行诊断' }).waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '执行诊断' }).waitFor({ state: 'hidden' });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('.header-actions .account-trigger .wb-portrait').waitFor();
    assert.ok(
      await page
        .locator('.header-actions')
        .evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth),
    );
    await page.screenshot({ path: '.runtime/workbench-detail-mobile.png', fullPage: true });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.keyboard.press('Control+k');
    const keyword = page.getByRole('searchbox', { name: '会话名称关键词' });
    await keyword.fill('酒店');
    await page.locator('.session-search-panel .active-session-row').first().waitFor();
    await keyword.press('ArrowDown');
    assert.ok(await page.locator('.session-search-panel .active-session-row:focus').count());
    await page.keyboard.press('Escape');
    await keyword.waitFor({ state: 'hidden' });
    const back = page.getByRole('button', { name: '返回会话列表', exact: true });
    assert.ok(await back.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth > 0));
    await back.click();
    await page.locator('button.wb-row').first().waitFor();
    assert.equal(new URL(page.url()).pathname, '/workbench');
    await page.locator('.wb-recent strong').filter({ hasText: '手动改名' }).waitFor();
    assert.ok(await side.isVisible());
    const state = page.locator('.panda-error-state');
    for (const [path, status, kind, heading] of [
      ['/sessions/s0', 404, 'missing', '会话不存在'],
      ['/workspaces/w', 403, 'locked', '没有访问权限'],
      ['/workspaces/w', 503, 'offline', '工作区加载失败'],
      ['/sessions/s0', 409, 'error', '聊天记录加载失败'],
    ] as const) {
      failure = { path, status };
      await page.goto('http://localhost/workbench/w/sessions/s0');
      await state.getByRole('heading', { name: heading }).waitFor();
      const illustration = state.locator('img');
      assert.equal(await illustration.getAttribute('src'), '/assets/panda-' + kind + '.svg');
      await illustration.evaluate((img: HTMLImageElement) => img.decode());
      failure = undefined;
      if (status === 403 || status === 404) {
        await state.getByRole('button', { name: '返回工作台' }).click();
        await page.waitForURL('http://localhost/workbench');
      } else {
        await state.getByRole('button', { name: '重新加载' }).click();
        await page.locator('.session-heading').waitFor();
      }
    }
    assert.deepEqual(errors, []);
  },
);
