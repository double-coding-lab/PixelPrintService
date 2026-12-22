import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = fileURLToPath(
  new URL('../preview-browser/node_modules/playwright-core/index.mjs', import.meta.url),
);

test(
  '真实浏览器：成员管理自己的会话，上层只能删除，工作区与会话创建人常驻展示',
  {
    skip:
      process.env.PIXELPRINT_BROWSER_TESTS !== '1' ||
      !existsSync(chrome) ||
      !existsSync(playwright),
    timeout: 45000,
  },
  async (t) => {
    const bundle = await build({
      stdin: {
        resolveDir: process.cwd(),
        loader: 'tsx',
        contents: `import React from'react';import{createRoot}from'react-dom/client';import{App,ConfigProvider}from'antd';import Home from'./web/src/workspace/WorkspaceHome';import Panel from'./web/src/workspace/WorkspacePanel';import{TeamProvider}from'./web/src/workspace/TeamSettings';function Fixture(){const[w,setW]=React.useState('');return w?<Panel workspaceId={w} sessionId="" onSelect={()=>{}} onBack={()=>setW('')} onDirty={()=>{}} onBusy={()=>{}} blocked={false} onDeleted={()=>{}}/>:<Home onSelect={setW} onCreate={()=>{}} disabled={false} onBusy={()=>{}}/>;}createRoot(document.getElementById('root')).render(<ConfigProvider><App><TeamProvider><Fixture/></TeamProvider></App></ConfigProvider>);`,
      },
      bundle: true,
      write: false,
      format: 'iife',
      jsx: 'automatic',
      outfile: '/tmp/management-browser/app.js',
      define: { 'process.env.NODE_ENV': '"development"' },
      plugins: [
        {
          name: 'isolated-editor',
          setup(builder) {
            builder.onResolve({ filter: /^\.\/SessionPanel$/ }, () => ({
              path: 'isolated-session',
              namespace: 'fixture',
            }));
            builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
              contents: 'export default function Session(){return null}',
              loader: 'jsx',
            }));
          },
        },
      ],
    });
    let role = 'member';
    const cliId = `cli-${'a'.repeat(40)}-0`;
    let cliTeam: string | null = null;
    const writes: string[] = [];
    const styles =
      (
        await Promise.all(
          [
            'web/src/styles.css',
            'web/src/workspace/team.css',
            'web/src/workspace/navigation.css',
          ].map((file) => readFile(file, 'utf8')),
        )
      ).join('\n') + (bundle.outputFiles.find((f) => f.path.endsWith('.css'))?.text || '');
    const labels: Record<string, string> = {
      alice: '张三',
      bob: '李四',
      carol: '王五',
      manager: '赵六',
    };
    const server = createServer(async (req, res) => {
      const url = new URL(req.url!, 'http://localhost');
      if (url.pathname === '/app.js') {
        res.setHeader('Content-Type', 'text/javascript');
        return res.end(bundle.outputFiles.find((f) => f.path.endsWith('.js'))!.text);
      }
      if (url.pathname === '/app.css') {
        res.setHeader('Content-Type', 'text/css');
        return res.end(styles);
      }
      if (url.pathname === '/') {
        role = url.searchParams.get('role') || 'member';
        res.setHeader('Content-Type', 'text/html');
        return res.end(
          '<!doctype html><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script>',
        );
      }
      if (!url.pathname.startsWith('/api/')) {
        res.statusCode = 404;
        return res.end();
      }
      let body = '';
      for await (const chunk of req) body += chunk;
      const send = (data: unknown) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true, data }));
      };
      const cli = role === 'cli';
      const owner = role === 'owner' || cli;
      const viewer = owner ? 'alice' : role === 'upper' ? 'manager' : 'carol';
      const w = {
        workspaceId: cli ? cliId : 'w1',
        name: cli ? 'RN CLI 工作区' : '共享页面',
        status: 'ready',
        teamId: cli ? cliTeam : role === 'upper' ? 't1' : 'pixelprint-public',
        configRevision: 1,
        resource: null,
        createdUserId: 'alice',
        creatorName: '张三',
        isOwner: owner,
        canRename: owner,
        canChangeTeam: owner,
        canDelete: !cli && role !== 'member',
      };
      const path = url.pathname.slice('/api/d2c'.length);
      if (req.method === 'DELETE' || req.method === 'PATCH' || req.method === 'PUT') {
        writes.push(path);
        if (req.method === 'PUT' && path === '/workspaces/' + cliId + '/team') {
          cliTeam = JSON.parse(body).teamId;
          return send({ ...w, teamId: cliTeam });
        }
        return send({ deleted: true });
      }
      if (path === '/users/me') return send({ userId: viewer, name: labels[viewer] });
      if (path === '/users/resolve')
        return send({
          users: JSON.parse(body).userIds.map((userId: string) => ({
            userId,
            name: labels[userId],
          })),
        });
      if (path === '/teams') {
        res.setHeader('Content-Type', 'application/json');
        return res.end(
          JSON.stringify({
            success: true,
            rows: [
              { teamId: 'pixelprint-public', name: '公共空间', isPublic: true, isOwner: false },
              { teamId: 't1', name: '设计团队', isOwner: role === 'upper' },
            ],
            total: 2,
          }),
        );
      }
      if (path === '/workspaces') {
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ success: true, rows: [w], total: 1 }));
      }
      if (path === '/workspaces/' + w.workspaceId) return send(w);
      if (path === '/workspaces/' + w.workspaceId + '/sessions') {
        const rows = [
          {
            sessionId: 's1',
            workspaceId: w.workspaceId,
            name: '王五的会话',
            createdUserId: 'carol',
            creatorName: '王五',
            target: 'h5',
            fileRevision: 1,
            timelineSeq: 0,
            activeRunId: null,
            validationState: null,
            canRename: viewer === 'carol',
            canDelete: true,
          },
          {
            sessionId: 's2',
            workspaceId: w.workspaceId,
            name: '李四的会话',
            createdUserId: 'bob',
            creatorName: '李四',
            target: 'h5',
            fileRevision: 1,
            timelineSeq: 0,
            activeRunId: null,
            validationState: null,
            canRename: false,
            canDelete: role !== 'member',
          },
        ];
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ success: true, rows, total: 2 }));
      }
      return send({ configured: true });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      return new Promise<void>((r) => server.close(() => r()));
    });
    const { chromium } = await import(pathToFileURL(playwright).href);
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(8000);
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    for (const actor of ['member', 'owner', 'upper']) {
      await page.goto(`${origin}/?role=${actor}`);
      await page.locator('.workspace-home-row').waitFor();
      assert.match(await page.locator('.workspace-home-row').innerText(), /创建人：张三/);
      assert.equal(
        await page.getByRole('button', { name: '删除工作区：共享页面', exact: true }).count(),
        actor === 'member' ? 0 : 1,
      );
      await page.locator('.workspace-home-row').click();
      await page.getByRole('navigation', { name: '会话列表', exact: true }).waitFor();
      await page.getByText('创建人：王五', { exact: false }).first().waitFor();
      await page.getByRole('button', { name: '工作区设置', exact: true }).click();
      await page.locator('.workspace-creator').waitFor();
      const settings = page.getByRole('dialog', { name: '工作区设置' });
      assert.equal(
        await settings.getByRole('textbox', { name: '工作区名称' }).isEnabled(),
        actor === 'owner',
      );
      assert.equal(
        await settings.getByRole('combobox', { name: '工作区归属' }).count(),
        actor === 'owner' ? 1 : 0,
      );
      await page.keyboard.press('Escape');
      await settings.waitFor({ state: 'hidden' });
      assert.equal(
        await page.getByRole('button', { name: '删除会话：李四的会话', exact: true }).count(),
        actor === 'member' ? 0 : 1,
      );
      assert.equal(
        await page.getByRole('button', { name: '删除会话：王五的会话', exact: true }).count(),
        1,
      );
      assert.match(
        await page.getByRole('navigation', { name: '会话列表', exact: true }).innerText(),
        /创建人：李四/,
      );
    }
    assert.deepEqual(writes, []);
    await mkdir('.runtime/management', { recursive: true });
    await page.screenshot({ path: '.runtime/management/upper.png', fullPage: true });
    await page.goto(`${origin}/?role=cli`);
    await page.locator('.workspace-home-row').filter({ hasText: 'RN CLI 工作区' }).click();
    await page.getByRole('button', { name: '工作区设置', exact: true }).click();
    const settings = page.getByRole('dialog', { name: '工作区设置' });
    await settings.getByRole('combobox', { name: '工作区归属' }).click();
    await page.locator('.ant-select-item-option').filter({ hasText: '设计团队' }).click();
    await settings.getByText(/后续 CLI 和插件/).waitFor();
    await settings.getByRole('button', { name: /保\s*存/ }).click();
    await settings.waitFor({ state: 'hidden' });
    assert.equal(cliTeam, 't1');
    assert.deepEqual(writes, ['/workspaces/' + cliId + '/team']);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${origin}/?role=member`);
    await page.locator('.workspace-home-row').waitFor();
    await page.screenshot({ path: '.runtime/management/member-mobile.png', fullPage: true });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      true,
    );
  },
);
