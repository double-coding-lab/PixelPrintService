import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';
import type { TeamDetail } from '../web/src/workspace/types';

const chrome =
  process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = fileURLToPath(
  new URL('../preview-browser/node_modules/playwright-core/index.mjs', import.meta.url),
);

/** 真实组件与 CSS；故意忽略传输取消，验证组件能隔离旧团队响应。 */
test(
  '团队表单：管理与创建互斥、权限、取消与回调、迟到响应及窄屏',
  {
    skip:
      process.env.PIXELPRINT_BROWSER_TESTS !== '1' ||
      !existsSync(chrome) ||
      !existsSync(playwright),
    timeout: 60000,
  },
  async (t) => {
    const bundle = await build({
      stdin: {
        resolveDir: fileURLToPath(new URL('..', import.meta.url)),
        loader: 'tsx',
        contents: `import React from 'react';
          import {createRoot} from 'react-dom/client';
          import {App,ConfigProvider} from 'antd';
          import zhCN from 'antd/locale/zh_CN';
          import TeamSettings,{TeamProvider,openTeamCreation} from './web/src/workspace/TeamSettings';
          import {RequestTeamAccess} from './web/src/workspace/TeamJoinInbox';
          const originalFetch=window.fetch;
          window.fetch=(url,init)=>originalFetch(url,/\\/teams\\/[^/?]+$/.test(String(url))?{...init,signal:undefined}:init);
          window.creationResults=[];
          createRoot(document.getElementById('root')).render(<ConfigProvider locale={zhCN} button={{autoInsertSpace:false}}><App><TeamProvider>
            <input aria-label="工作区草稿" defaultValue="原工作区草稿"/>
            <button onClick={()=>openTeamCreation(team=>window.creationResults.push(team))}>外部创建入口</button>
            <TeamSettings/><RequestTeamAccess workspaceId="w" sessionId="s" status={404}/>
          </TeamProvider></App></ConfigProvider>);`,
      },
      bundle: true,
      write: false,
      format: 'iife',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"development"' },
    });
    const css = ['../web/src/styles.css', '../web/src/workspace/team.css']
      .map((path) => readFileSync(new URL(path, import.meta.url), 'utf8'))
      .join('\n');
    const owner: TeamDetail = {
      teamId: 't1',
      name: 'cc',
      createdUserId: 'owner',
      creatorName: '创建人',
      isOwner: true,
      memberCount: 2,
      members: [
        { userId: 'owner', role: 'owner' },
        { userId: 'member', role: 'member' },
      ],
    };
    const teams: TeamDetail[] = [
      owner,
      { ...owner, teamId: 't2', name: '研发组', isOwner: false },
      {
        ...owner,
        teamId: 'pixelprint-public',
        name: '公共空间',
        isPublic: true,
        createdUserId: null,
        creatorName: null,
        isOwner: false,
        memberCount: 0,
        members: [],
      },
    ];
    const writes: { path: string; method: string; body: Record<string, string> }[] = [];
    let blockDeletion = false;
    let holdTeam = '';
    const held: { detail?: () => void; creation?: () => void } = {};
    /** 等待请求进入服务端后再放行，避免浏览器加载状态与网络到达之间的竞态。 */
    async function releaseHeld(kind: 'detail' | 'creation') {
      for (let attempt = 0; attempt < 100; attempt++) {
        const finish = held[kind];
        if (finish) {
          delete held[kind];
          finish();
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.fail(`未收到待放行的 ${kind} 请求`);
    }
    let joinPending = false;
    let detailFailure = false;
    let failCreation = false;
    let holdCreation = false;
    let failDirectory = false;
    const server = createServer(async (req, res) => {
      const path = new URL(req.url!, 'http://localhost').pathname;
      if (path === '/app.js') {
        res.setHeader('Content-Type', 'text/javascript');
        res.end(bundle.outputFiles[0].text);
        return;
      }
      if (!path.startsWith('/api/')) {
        res.setHeader('Content-Type', 'text/html');
        res.end(
          `<!doctype html><html><head><style>${css}</style></head><body><div id="root"></div><script src="/app.js"></script></body></html>`,
        );
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      const send = (data: unknown) => res.end(JSON.stringify({ success: true, data }));
      const fail = (message: string) => {
        res.statusCode = 503;
        res.end(JSON.stringify({ success: false, resultMessage: message }));
      };
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      if (path === '/api/d2c/workspaces/w/sessions/s/join-requests' && req.method === 'POST') {
        joinPending = true;
        res.statusCode = 202;
        return send({ received: true });
      }
      if (path === '/api/d2c/team-join-inbox')
        return send(
          joinPending
            ? [{ requestId: 'join-r', teamName: '研发组', applicantId: 'new-member' }]
            : [],
        );
      if (path === '/api/d2c/team-join-inbox/join-r/decision' && req.method === 'POST') {
        assert.deepEqual(body, { approve: true });
        joinPending = false;
        return send({ handled: true });
      }
      if (req.method !== 'GET') writes.push({ path, method: req.method!, body });
      if (path === '/api/d2c/users/resolve') {
        send({ users: (body.eids as string[]).map((eid) => ({ eid, name: '目录姓名' })) });
      } else if (path === '/api/d2c/teams' && req.method === 'GET') {
        if (failDirectory) fail('目录暂不可用');
        else res.end(JSON.stringify({ success: true, rows: teams, total: teams.length }));
      } else if (path === '/api/d2c/teams' && req.method === 'POST') {
        const finish = () => {
          if (failCreation) return fail('团队创建失败');
          const created = { ...owner, teamId: `new-${teams.length}`, name: body.name };
          teams.push(created);
          send(created);
        };
        if (holdCreation) held.creation = finish;
        else finish();
      } else if (path.includes('/members')) {
        const current = teams.find((team) => team.teamId === path.split('/')[4])!;
        if (req.method === 'POST')
          current.members = [...current.members, { userId: body.userId, role: 'member' }];
        else
          current.members = current.members.filter(
            (member) => member.userId !== decodeURIComponent(path.split('/').at(-1)!),
          );
        current.memberCount = current.members.length;
        send(current);
      } else if (/^\/api\/d2c\/teams\/[^/]+$/.test(path) && req.method === 'PATCH') {
        const current = teams.find((team) => team.teamId === path.split('/')[4])!;
        current.name = body.name;
        send(current);
      } else if (/^\/api\/d2c\/teams\/[^/]+$/.test(path) && req.method === 'DELETE') {
        if (blockDeletion) {
          res.statusCode = 409;
          res.end(
            JSON.stringify({
              success: false,
              resultMessage: '团队仍有关联工作区，请先将工作区移出团队',
            }),
          );
          return;
        }
        const index = teams.findIndex((team) => team.teamId === path.split('/')[4]);
        teams.splice(index, 1);
        send({ teamId: path.split('/')[4] });
      } else if (/^\/api\/d2c\/teams\/[^/]+$/.test(path)) {
        const snapshot = structuredClone(teams.find((team) => team.teamId === path.split('/')[4]));
        const finish = () => (detailFailure ? fail('旧团队读取失败') : send(snapshot));
        if (holdTeam === path.split('/')[4]) held.detail = finish;
        else finish();
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ success: false, resultMessage: path }));
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const { chromium } = await import(pathToFileURL(playwright).href);
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(6000);
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    await page.getByRole('button', { name: '申请加入团队' }).click();
    await page.getByText(/申请已提交/).waitFor();
    const mail = page.getByRole('button', { name: /^站内信/ });
    const dot = mail.locator('.ant-badge-dot');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await dot.waitFor();
    await mail.click();
    await page
      .getByRole('dialog', { name: /站内信/ })
      .getByText('new-member')
      .waitFor();
    await page.keyboard.press('Escape');
    await dot.waitFor();
    joinPending = false;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await dot.waitFor({ state: 'hidden' });
    joinPending = true;
    await page.goto(new URL('/workbench?teamInbox=1', page.url()).href);
    const inbox = page.getByRole('dialog', { name: /站内信/ });
    await inbox.getByText('new-member').waitFor();
    assert.ok(joinPending);
    await inbox.getByRole('button', { name: '同意申请' }).click();
    await inbox.getByText('暂无待审批申请').waitFor();
    await dot.waitFor({ state: 'hidden' });
    await page.keyboard.press('Escape');
    await inbox.waitFor({ state: 'hidden' });
    const dialog = page.getByRole('dialog');
    const click = (name: string) => dialog.getByRole('button', { name, exact: true }).click();
    const currentTeam = async (name: string) => {
      await page.waitForFunction(
        (expected: string) =>
          document.querySelector('.team-heading strong')?.textContent === expected,
        name,
      );
    };
    const select = async (name: string) => {
      await page.getByLabel('选择团队', { exact: true }).click();
      await page.locator('.ant-select-item-option').filter({ hasText: name }).click();
    };
    try {
      await page.getByRole('button', { name: '团队管理', exact: true }).click();
      await currentTeam('cc');
      assert.match(
        await dialog.locator('.team-info').innerText(),
        /当前管理团队[\s\S]*cc[\s\S]*创建者[\s\S]*(创建人|目录姓名)（owner）[\s\S]*成员人数[\s\S]*2 人/,
      );
      assert.equal(await dialog.locator('#team-name').count(), 0);
      assert.equal(await dialog.getByRole('button', { name: /移除成员.*owner/ }).count(), 0);

      // 改名同步目录；取消删除不发请求，确认后移除空团队。
      await click('修改团队名称');
      await dialog.getByLabel('新团队名称', { exact: true }).fill('更新团队');
      await click('保存名称');
      await currentTeam('更新团队');
      await click('修改团队名称');
      await dialog.getByLabel('新团队名称', { exact: true }).fill('cc');
      await click('保存名称');
      await currentTeam('cc');
      await click('删除团队');
      await page
        .locator('.ant-modal-confirm')
        .getByRole('button', { name: '取消', exact: true })
        .click();
      await page.locator('.ant-modal-confirm').waitFor({ state: 'hidden' });
      assert.equal(writes.filter((write) => write.method === 'DELETE').length, 0);
      blockDeletion = true;
      await click('删除团队');
      await page
        .locator('.ant-modal-confirm')
        .getByRole('button', { name: '删除团队', exact: true })
        .click();
      await dialog.getByText('团队仍有关联工作区，请先将工作区移出团队', { exact: true }).waitFor();
      await page.locator('.ant-modal-confirm').waitFor({ state: 'hidden' });
      await currentTeam('cc');
      assert.ok(teams.some((team) => team.teamId === 't1'));
      blockDeletion = false;

      await click('新建团队');
      await dialog.getByLabel('团队名称', { exact: true }).fill('另一个团队草稿');
      assert.equal(await dialog.getByLabel('选择团队', { exact: true }).count(), 0);
      assert.equal(await dialog.locator('.team-info, .team-member-section').count(), 0);
      assert.match(await dialog.innerText(), /新建团队[\s\S]*团队成员可共同编辑团队工作区/);
      await click('取消');
      await currentTeam('cc');
      assert.equal(await dialog.locator('#team-name').count(), 0);
      assert.doesNotMatch(await dialog.innerText(), /另一个团队草稿/);
      assert.equal(writes.filter((write) => write.path === '/api/d2c/teams').length, 0);

      // 增删仍使用本站身份字段；创建者本人不可移除。
      await dialog.locator('#team-member-userId').fill('new/user');
      await click('添加成员');
      await page.getByRole('button', { name: '移除成员 new/user', exact: true }).waitFor();
      assert.deepEqual(writes.find((write) => write.path.endsWith('/members'))?.body, {
        userId: 'new/user',
      });
      await page.getByRole('button', { name: '移除成员 new/user', exact: true }).click();
      await page
        .locator('.ant-modal-confirm')
        .getByRole('button', { name: '移除', exact: true })
        .click();
      await page.waitForFunction(
        () => !document.querySelector('.team-members')?.textContent?.includes('new/user'),
      );
      assert.ok(
        writes.some(
          (write) => write.method === 'DELETE' && write.path.endsWith('/members/new%2Fuser'),
        ),
      );
      await page.locator('.ant-modal-confirm').waitFor({ state: 'hidden' });
      await currentTeam('cc');

      // 传输忽略 AbortSignal 时，晚到成功和晚到失败均不得覆盖新选择。
      await select('研发组');
      await currentTeam('研发组');
      await dialog.locator('#team-member-userId').fill('new-member');
      await click('添加成员');
      await dialog
        .getByRole('list', { name: '团队成员' })
        .getByText(/new-member/)
        .waitFor();
      assert.deepEqual(writes.find((write) => write.path.endsWith('/t2/members'))?.body, {
        userId: 'new-member',
      });
      assert.equal(await dialog.getByRole('button', { name: /移除成员/ }).count(), 0);
      for (const failure of [false, true]) {
        holdTeam = 't1';
        held.detail = undefined;
        await select('cc');
        await page.waitForFunction(() =>
          document.querySelector('[role="status"]')?.textContent?.includes('正在加载团队'),
        );
        await select('研发组');
        await currentTeam('研发组');
        detailFailure = failure;
        const response = page.waitForResponse(
          (response: any) => new URL(response.url()).pathname === '/api/d2c/teams/t1',
        );
        await releaseHeld('detail');
        await (await response).finished();
        await page.evaluate(
          () =>
            new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
        );
        assert.equal(await dialog.locator('.team-heading strong').innerText(), '研发组');
        assert.doesNotMatch(await dialog.innerText(), /旧团队读取失败/);
        detailFailure = false;
        holdTeam = '';
      }

      // 读取未完成时进入创建模式，迟到详情不能混入创建表单。
      holdTeam = 't1';
      held.detail = undefined;
      await select('cc');
      await click('新建团队');
      await dialog.getByLabel('团队名称', { exact: true }).fill('读取期间的草稿');
      const oldResponse = page.waitForResponse(
        (response: any) => new URL(response.url()).pathname === '/api/d2c/teams/t1',
      );
      await releaseHeld('detail');
      await (await oldResponse).finished();
      assert.equal(await dialog.locator('.team-info, .team-member-section').count(), 0);
      assert.equal(
        await dialog.getByLabel('团队名称', { exact: true }).inputValue(),
        '读取期间的草稿',
      );
      holdTeam = '';
      await click('取消');
      await currentTeam('cc');

      await select('公共空间');
      await currentTeam('公共空间');
      assert.match(await dialog.innerText(), /系统公共空间（无创建者）[\s\S]*所有用户（含访客）/);
      assert.doesNotMatch(await dialog.innerText(), /0 人/);
      assert.equal(await dialog.locator('#team-member-userId').count(), 0);
      assert.equal(await dialog.getByRole('button', { name: /添加成员|移除成员/ }).count(), 0);

      await click('新建团队');
      assert.equal(await dialog.getByLabel('团队名称', { exact: true }).inputValue(), '');
      await dialog.getByLabel('团队名称', { exact: true }).fill('新团队');
      failCreation = true;
      await click('创建团队');
      await dialog.getByText('团队创建失败', { exact: true }).waitFor();
      assert.equal(await dialog.getByLabel('团队名称', { exact: true }).inputValue(), '新团队');
      assert.equal(await dialog.locator('.team-info').count(), 0);
      failCreation = false;
      holdCreation = true;
      await click('创建团队');
      await page.waitForFunction(() => !!document.querySelector('.team-create .ant-btn-loading'));
      assert.equal(
        await dialog.getByRole('button', { name: '取消', exact: true }).isDisabled(),
        true,
      );
      await releaseHeld('creation');
      holdCreation = false;
      await currentTeam('新团队');
      assert.equal(await dialog.locator('#team-name').count(), 0);
      assert.equal(await dialog.locator('#team-member-userId').count(), 1);

      // 刷新失败可重试；保留当前有效团队选择。
      failDirectory = true;
      await click('刷新团队');
      await dialog.getByText('目录暂不可用', { exact: true }).waitFor();
      failDirectory = false;
      await click('刷新团队');
      await currentTeam('新团队');
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });

      // 外部入口的取消和成功各回调一次，调用方草稿保持原值。
      await page.getByRole('button', { name: '外部创建入口', exact: true }).click();
      await dialog.getByLabel('团队名称', { exact: true }).fill('外部草稿');
      await click('取消');
      await dialog.waitFor({ state: 'hidden' });
      assert.deepEqual(await page.evaluate(() => (window as any).creationResults), [null]);
      await page.getByRole('button', { name: '外部创建入口', exact: true }).click();
      assert.equal(await dialog.getByLabel('团队名称', { exact: true }).inputValue(), '');
      await dialog.getByLabel('团队名称', { exact: true }).fill('外部团队');
      await click('创建团队');
      await dialog.waitFor({ state: 'hidden' });
      const results = await page.evaluate(() => (window as any).creationResults);
      assert.equal(results.length, 2);
      assert.equal(results[1].name, '外部团队');
      assert.equal(
        await page.getByLabel('工作区草稿', { exact: true }).inputValue(),
        '原工作区草稿',
      );

      await page.getByRole('button', { name: '团队管理', exact: true }).click();
      await currentTeam('外部团队');
      await page.setViewportSize({ width: 390, height: 844 });
      teams.find((team) => team.name === '外部团队')!.name = '很长的团队名称'.repeat(25);
      await click('刷新团队');
      await currentTeam('很长的团队名称'.repeat(25));
      const noOverflow = () =>
        page.evaluate(() => {
          const modal = document.querySelector<HTMLElement>('.ant-modal-body')!;
          return (
            modal.scrollWidth <= modal.clientWidth &&
            document.documentElement.scrollWidth <= innerWidth
          );
        });
      assert.equal(await noOverflow(), true);
      await click('新建团队');
      await dialog.getByLabel('团队名称', { exact: true }).fill('窄屏草稿');
      assert.equal(await noOverflow(), true);
      await click('取消');
      await currentTeam('很长的团队名称'.repeat(25));
      const deletedId = teams.find((team) => team.name === '很长的团队名称'.repeat(25))!.teamId;
      await click('删除团队');
      await page
        .locator('.ant-modal-confirm')
        .getByRole('button', { name: '删除团队', exact: true })
        .click();
      await page.waitForFunction(() => !document.querySelector('.ant-modal-confirm'));
      await currentTeam('cc');
      assert.ok(
        writes.some((write) => write.method === 'DELETE' && write.path.endsWith('/' + deletedId)),
      );
    } catch (reason) {
      console.error('团队表单失败时页面：', await page.locator('body').innerText());
      await page.screenshot({ path: '/tmp/pixel-print-service-public-team-settings-failure.png' });
      throw reason;
    }
  },
);
