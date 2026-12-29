import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { build } from 'esbuild';

test(
  'history stays lightweight; only clicked thought details fetch and render, close releases content',
  { skip: process.env.PIXELPRINT_BROWSER_TESTS !== '1', timeout: 60000 },
  async (t) => {
    const executablePath = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/usr/bin/chromium',
    ].find(existsSync);
    if (!executablePath) {
      t.skip('Chromium unavailable');
      return;
    }
    const require = createRequire(new URL('../preview-browser/package.json', import.meta.url));
    const { chromium } = require('playwright-core');
    const js = await build({
      stdin: {
        resolveDir: process.cwd(),
        loader: 'tsx',
        contents: `
import React from 'react';import {createRoot} from 'react-dom/client';
import TimelineActivity from './web/src/workspace/TimelineActivity';
import ConversationRound from './web/src/workspace/ConversationRound';
import {SubagentTranscript} from './web/src/workspace/SubagentPanel';
import MarkdownMessage from './web/src/components/MarkdownMessage';
import {findPagedEntry,revealPagedOverview} from './web/src/workspace/pagedContent';
const entry=(seq,kind,data)=>({entryId:'e'+seq,sessionId:'s',runId:'r',seq,kind,at:'2026-12-03T00:00:00Z',data});
const thought=seq=>entry(seq,'reasoning_delta',{streamId:'a1b2c3d4-1234-4567-890a-123456789abc',status:'completed',detailSeq:seq});
const process=[...Array.from({length:500},(_,i)=>entry(i+1,'tool_call',{name:'read_file',callId:'call'+i,detail:'file-'+i})),thought(501)];
const main=createRoot(document.getElementById('activity')); window.renderProcess=(seq=501)=>main.render(<TimelineActivity entries={[...process.slice(0,-1),thought(seq)]} active={false} onLayoutChange={()=>{}}/>);window.renderProcess();
window.locateHistory=()=>revealPagedOverview(document.getElementById('history'),findPagedEntry(document.getElementById('history'),501));
const child=createRoot(document.getElementById('child'));child.render(<SubagentTranscript entries={[entry(1,'stage',{stage:'subagent',agentId:'a',status:'message',message:{role:'assistant',text:'Child reply'}}),entry(2,'stage',{stage:'subagent',agentId:'a',status:'reasoning',reasoning:{streamId:'child',status:'completed',text:'CHILD_THOUGHT'}}),entry(3,'stage',{stage:'subagent',agentId:'a',status:'tool_feedback',tool:'read_file',callId:'c',detail:'CHILD_TOOL',feedback:{action:'adjust',code:'INVALID_ARGUMENT',message:'Feedback detail'}})]}/>);
const round=createRoot(document.getElementById('round'));
window.showCapture=(done)=>round.render(<ConversationRound
 entries={[entry(1,'message',{role:'user',text:'Request'}),
 entry(2,'message',{role:'assistant',text:'运行截图 · 文件修订 r8', attachments:[{attachmentId:'example'}]}),
 ...Array.from({length:4},(_,i)=>entry(i+3,'message',{role:'assistant',text:'Progress '+i})),
 ...(done?[entry(7,'message',{role:'assistant',text:'Final outcome'}),entry(8,'run_status',{status:'succeeded'})]:[])]}
 active={!done} onLayoutChange={()=>{}} renderMessage={entry=><span>{entry.data.text}</span>}/>);
round.render(<ConversationRound entries={[entry(1,'message',{role:'user',text:'Request'}),...Array.from({length:5},(_,i)=>entry(i+2,'message',{role:'assistant',text:'Reply '+i}))]} active={false} onLayoutChange={()=>{}} renderMessage={entry=><MarkdownMessage text={entry.data.text||''}/>}/>);
`,
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      loader: { '.css': 'empty' },
      define: { 'process.env.NODE_ENV': '"development"' },
    });
    let reads = 0,
      delayed = false;
    const server = createServer((req, res) => {
      if (req.url === '/app.js') {
        res.setHeader('Content-Type', 'text/javascript');
        res.end(js.outputFiles[0].text);
        return;
      }
      if (req.url?.includes('/timeline/')) {
        reads++;
        const seq = Number(req.url.split('/timeline/')[1].split('/')[0]);
        const respond = () => {
          if (res.destroyed) return;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              success: true,
              data: {
                entry: {
                  entryId: 'e' + seq,
                  sessionId: 's',
                  runId: 'r',
                  seq,
                  kind: 'reasoning_delta',
                  at: '2026-12-03T00:00:00Z',
                  data: {
                    streamId: 'a1b2c3d4-1234-4567-890a-123456789abc',
                    status: 'completed',
                    text: '**Useful thought ' + seq + '**',
                  },
                },
              },
            }),
          );
        };
        if (delayed) setTimeout(respond, 250);
        else respond();
        return;
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(
        '<style>#history{height:240px;overflow:auto}summary{cursor:pointer}.activity-entries{height:180px;overflow:auto}</style><ol id="history"><li style="height:300px">Earlier messages</li><li data-page-first="1" data-page-last="999"><div id="activity"></div></li></ol><div id="round"></div><div id="child"></div><script src="/app.js"></script>',
      );
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const browser = await chromium.launch({ executablePath, headless: true });
    t.after(async () => {
      await browser.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    await page.locator('#activity .timeline-activity > summary').waitFor();
    assert.equal(reads, 0);
    assert.equal(await page.locator('.activity-entries li').count(), 0);
    await page.evaluate(() => (window as any).locateHistory());
    assert.equal(await page.locator('#activity .timeline-activity').getAttribute('open'), null);
    assert.equal(reads, 0);
    await page.locator('#activity .timeline-activity > summary').click();
    await page.locator('.model-reasoning > summary').waitFor();
    assert.equal(reads, 0);
    assert.equal(await page.locator('#activity .markdown-message').count(), 0);
    await page.locator('.model-reasoning > summary').click();
    await page
      .locator('#activity .markdown-message')
      .filter({ hasText: 'Useful thought 501' })
      .waitFor();
    assert.equal(reads, 1);
    await page.locator('.model-reasoning > summary').click();
    await page.waitForFunction(
      () => document.querySelectorAll('#activity .markdown-message').length === 0,
    );
    delayed = true;
    await page.locator('.model-reasoning > summary').click();
    await page.locator('.model-reasoning [role=status]').waitFor();
    await page.locator('#activity .timeline-activity > summary').click();
    await page.waitForFunction(() => document.querySelectorAll('.activity-entries').length === 0);
    await page.waitForTimeout(300);
    assert.equal(await page.locator('#activity .markdown-message').count(), 0);
    assert.equal(await page.locator('#child .subagent-tool').count(), 0);
    await page.locator('#child .subagent-processing > summary').click();
    await page.locator('#child .subagent-tool > summary').waitFor();
    assert.equal(await page.locator('#child .subagent-tool-meta').count(), 0);
    assert.equal(await page.locator('#child .model-reasoning .markdown-message').count(), 0);
    await page.locator('#child .subagent-tool > summary').click();
    await page
      .locator('#child .subagent-tool-meta')
      .filter({ hasText: 'Feedback detail' })
      .waitFor();
    await page.locator('#child .subagent-tool > summary').click();
    await page.waitForFunction(
      () => document.querySelectorAll('#child .subagent-tool-meta').length === 0,
    );
    await page.locator('#child .model-reasoning > summary').click();
    await page
      .locator('#child .model-reasoning .markdown-message')
      .filter({ hasText: 'CHILD_THOUGHT' })
      .waitFor();
    await page.locator('#child .subagent-processing > summary').click();
    await page.waitForFunction(
      () => document.querySelectorAll('#child .subagent-processing-list').length === 0,
    );
    assert.equal(await page.locator('#round .event-reply-history .markdown-message').count(), 0);
    await page.locator('.event-reply-history > details > summary').click();
    await page.locator('.event-reply-history .markdown-message').first().waitFor();
    assert.equal(await page.locator('.event-reply-history .markdown-message').count(), 3);
    await page.locator('.event-reply-history > details > summary').click();
    await page.waitForFunction(
      () => document.querySelectorAll('.event-reply-history .markdown-message').length === 0,
    );

    await page.evaluate(() => (window as any).showCapture(false));
    const round = page.locator('#round');
    await round.getByText('运行截图 · 文件修订 r8').waitFor();
    await round.locator('.event-reply-history summary').click();
    await round.getByText('Progress 0').waitFor();
    await page.evaluate(() => (window as any).showCapture(true));
    await round.getByText('Final outcome').waitFor();
    assert.equal(await round.locator('.from-agent').count(), 1);
    assert.equal(await round.locator('details[open]').count(), 0);
    assert.equal(await round.getByText('Request').count(), 1);
    await round.getByText(/含 1 张截图/).click();
    await round.getByText('运行截图 · 文件修订 r8').waitFor();
    await round.getByText('Progress 3').waitFor();
  },
);
