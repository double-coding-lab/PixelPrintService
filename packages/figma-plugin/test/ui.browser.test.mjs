import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

test(
  'opaque Figma iframe can authorize, generate and reconnect without layout overflow',
  { skip: !process.env.PIXELPRINT_PLUGIN_BROWSER },
  async () => {
    const { chromium } = await import(
      process.env.PIXELPRINT_PLAYWRIGHT_MODULE ||
        new URL('../../../preview-browser/node_modules/playwright-core/index.mjs', import.meta.url)
          .href
    );
    execFileSync(process.execPath, ['scripts/build.mjs']);
    const html = await fs.readFile('dist/ui.html', 'utf8');
    const source = `<iframe title="plugin" sandbox="allow-scripts"></iframe><script>
  const frame=document.querySelector('iframe');
  window.saved=null; window.opened=[];
  window.addEventListener('message',event=>{
    const m=event.data.pluginMessage;
    if(event.source!==frame.contentWindow || !m || m.type==='reply')return;
    let value;
    if(m.type==='selection')value=window.currentSelection||{ids:['1:2'],name:'Home',fileKey:'ABC'};
    if(m.type==='load')value={platformOrigin:'https://other.example.test',lastSession:{workspaceId:'old',sessionId:'old'}};
    if(m.type==='save'){window.saved=m.value;value=m.value;}
    if(m.type==='open'){window.opened.push(m.value);}
    frame.contentWindow.postMessage({pluginMessage:{id:m.id,type:'reply',value}},'*');
  });
  frame.style='width:420px;height:1500px;border:0';
  frame.src='/plugin';
  </script>`;
    const server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end(req.url === '/plugin' ? html : source);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const browser = await chromium.launch({
      executablePath: process.env.PIXELPRINT_PLUGIN_BROWSER,
      headless: true,
    });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 1700 } });
      page.setDefaultTimeout(10000);
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      const teamRequests = [];
      let challenge,
        writes = 0;
      await page.route('https://pp.lantao.work/**', async (route) => {
        const request = route.request(),
          url = new URL(request.url()),
          body = request.postDataJSON();
        const headers = {
          'access-control-allow-origin': 'null',
          'access-control-allow-headers': 'Authorization, Content-Type, X-Requested-With',
          'access-control-allow-methods': 'GET, POST, OPTIONS',
        };
        if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
        assert.equal(request.headers().origin, 'null');
        let data;
        if (url.pathname.endsWith('/auth/start')) {
          challenge = body.codeChallenge;
          data = {
            authUrl: 'https://pp.lantao.work/auth/cli?request=fixture',
            pollKey: 'p'.repeat(43),
          };
        } else if (url.pathname.endsWith('/auth/poll')) {
          assert.equal(createHash('sha256').update(body.codeVerifier).digest('hex'), challenge);
          data = { status: 'ok', token: 'fixture-memory-token', expiresAt: Date.now() + 60000 };
        } else {
          assert.equal(request.headers().authorization, 'Bearer fixture-memory-token');
          if (url.pathname.endsWith('/teams') || url.pathname.endsWith('/workspaces')) {
            const teams = url.pathname.endsWith('/teams');
            if (request.method() === 'GET') {
              const rows = teams
                ? [{ teamId: 'existing', name: 'Existing team' }]
                : url.searchParams.has('teamId')
                  ? []
                  : [
                      {
                        workspaceId: 'preparing',
                        name: 'Preparing',
                        teamId: null,
                        status: 'preparing',
                      },
                    ];
              return route.fulfill({
                headers,
                contentType: 'application/json',
                body: JSON.stringify({ success: true, rows, total: rows.length, data: null }),
              });
            }
            if (teams) {
              assert.deepEqual(body, { name: 'Design' });
              data = { teamId: 'group', name: body.name };
            } else {
              assert.deepEqual(body, { name: 'Project', teamId: 'group' });
              data = {
                workspaceId: 'project',
                ...body,
                status: 'ready',
                activeResourceRevisionId: 'r',
              };
            }
          } else if (url.pathname.endsWith('/workspaces/project')) {
            data = {
              workspaceId: 'project',
              teamId: 'group',
              status: 'ready',
              activeResourceRevisionId: 'r',
            };
          } else if (url.pathname.endsWith('/project/sessions')) {
            assert.equal(body.teamId, 'group');
            assert.equal(body.modelId, 'mine');
            teamRequests.push(body.clientRequestId);
            if (teamRequests.length === 1) return route.abort('failed');
            data = { workspaceId: 'project', sessionId: 'recovered' };
          } else if (url.pathname.endsWith('/model/options'))
            data = {
              userId: 'member',
              options: [
                { id: 'mine', source: 'personal', modelName: 'demo' },
                { id: 'shared', source: 'platform', modelName: 'demo' },
              ],
            };
          else if (url.pathname.endsWith('/figma/status'))
            data = { configured: true, credentialId: 'my-figma' };
          else if (url.pathname.endsWith('/workspaces/cli'))
            data = { workspaceId: 'w', cliTarget: body.target };
          else if (url.pathname.endsWith('/workspaces/w')) data = { status: 'ready' };
          else if (url.pathname.endsWith('/w/sessions')) {
            writes++;
            assert.equal(body.modelId, 'shared');
            assert.equal(new URL(body.figmaUrl).searchParams.get('node-id'), '1-2');
            assert.equal(body.initialMessage, 'Button interaction');
            assert.equal(body.credentialId, 'my-figma');
            data = { sessionId: 's' };
          } else if (url.pathname.endsWith('/timeline'))
            data = {
              entries: [{ seq: 1, kind: 'run_status', data: { status: 'succeeded' } }],
              hasMore: false,
            };
          else data = { activeRunStatus: 'succeeded' };
        }
        await route.fulfill({
          headers,
          contentType: 'application/json',
          body: JSON.stringify({ success: true, data }),
        });
      });
      await page.goto(`http://127.0.0.1:${server.address().port}`);
      const frame = page.frameLocator('iframe');
      await frame.locator('#selection').filter({ hasText: 'Home' }).waitFor();
      assert.equal(
        await frame.locator('#link').inputValue(),
        'https://www.figma.com/design/ABC?node-id=1-2',
      );
      assert.equal(await frame.locator('#link').isEditable(), false);
      await page.evaluate(() => {
        window.currentSelection = { ids: [], fileKey: 'ABC' };
      });
      await frame.locator('#refresh').click();
      await frame.locator('#selection').filter({ hasText: '请选择' }).waitFor();
      assert.equal(await frame.locator('#link').inputValue(), '');
      await page.evaluate(() => {
        window.currentSelection = { ids: ['3:4'], name: 'Other', fileKey: null };
      });
      await frame.locator('#refresh').click();
      await frame.locator('#selection').filter({ hasText: 'Other' }).waitFor();
      assert.equal(await frame.locator('#link').isEditable(), true);
      await page.evaluate(() => {
        window.currentSelection = null;
      });
      await frame.locator('#refresh').click();
      await frame.locator('#selection').filter({ hasText: 'Home' }).waitFor();
      assert.equal(await frame.locator('#task').isHidden(), true);
      await frame.locator('#login').click();
      await frame.locator('#account').filter({ hasText: '已登录' }).waitFor();
      await frame.locator('#model').selectOption('shared');
      assert.deepEqual(await frame.locator('#model option').allTextContents(), [
        '个人 · demo',
        '平台 · demo',
      ]);
      await frame.locator('#requirement').fill('Button interaction');
      await page.evaluate(() => {
        window.currentSelection = { ids: ['5:6'], name: 'New', fileKey: 'ABC' };
      });
      await frame.locator('#generate').click();
      await frame.locator('#notice').filter({ hasText: '选区已变化' }).waitFor();
      assert.equal(
        await frame.locator('#link').inputValue(),
        'https://www.figma.com/design/ABC?node-id=5-6',
      );
      await page.evaluate(() => {
        window.currentSelection = null;
      });
      await frame.locator('#refresh').click();
      await frame.locator('#selection').filter({ hasText: 'Home' }).waitFor();
      await frame.locator('#generate').click();
      await frame
        .locator('#status')
        .filter({ hasText: '已完成' })
        .waitFor()
        .catch(async (error) => {
          throw Error(
            error.message +
              '\nUI: ' +
              (await frame.locator('body').innerText()) +
              '\nErrors: ' +
              JSON.stringify(errors),
          );
        });
      assert.equal(writes, 1);
      assert.equal(
        await frame.locator('#session-link').getAttribute('href'),
        'https://pp.lantao.work/workbench/w/sessions/s',
      );
      const saved = await page.evaluate(() => window.saved);
      assert.equal(saved.platformOrigin, 'https://pp.lantao.work');
      assert.equal(saved.lastSession.sessionId, 's');
      assert.ok(!JSON.stringify(saved).includes('fixture-memory-token'));
      for (const width of [320, 420, 800]) {
        await page
          .locator('iframe')
          .evaluate((element, width) => (element.style.width = width + 'px'), width);
        const size = await frame.locator('body').evaluate(() => ({
          scroll: document.documentElement.scrollWidth,
          width: window.innerWidth,
        }));
        assert.ok(size.scroll <= size.width, `overflow at ${width}`);
      }
      await frame.locator('#reconnect').click();
      assert.equal(writes, 1);
      assert.equal(
        await frame
          .locator('#workspace option[value="preparing"]')
          .evaluate((option) => option.disabled),
        true,
      );
      await frame.locator('#new-team summary').click();
      await frame.locator('#team-name').fill('Design');
      await frame.locator('#create-team').click();
      await frame.locator('#team option[value="group"]').waitFor({ state: 'attached' });
      await frame.locator('#model option[value="shared"]').waitFor({ state: 'detached' });
      assert.equal(await frame.locator('#team').inputValue(), 'group');
      assert.equal(await frame.locator('#generate').isDisabled(), true);
      await frame.locator('#new-workspace summary').click();
      await frame.locator('#workspace-name').fill('Project');
      await frame.locator('#create-workspace').click();
      await frame.locator('#workspace option[value="project"]').waitFor({ state: 'attached' });
      assert.equal(await frame.locator('#workspace').inputValue(), 'project');
      await frame.locator('#generate').click();
      await frame.locator('#retry').waitFor();
      assert.equal(teamRequests.length, 1);
      assert.equal(
        (await page.evaluate(() => window.saved)).pending[0].clientRequestId,
        teamRequests[0],
      );
      await frame.locator('#generate').click();
      await frame.locator('#session-id').filter({ hasText: 'recovered' }).waitFor();
      assert.equal(teamRequests.length, 2);
      assert.equal(teamRequests[1], teamRequests[0]);
      assert.equal(await frame.locator('#retry').isHidden(), true);
      await frame.locator('#logout').click();
      assert.equal(await frame.locator('#team').inputValue(), '');
      assert.equal(await frame.locator('#workspace option').count(), 1);
      assert.equal(await frame.locator('#model option').count(), 0);
      assert.deepEqual(errors, []);
      assert.equal(await frame.locator('#generate').isDisabled(), true);
    } finally {
      await browser.close();
      await new Promise((resolve) => server.close(resolve));
    }
  },
);
