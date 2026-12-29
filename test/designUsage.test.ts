import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify, { type FastifyRequest } from 'fastify';
import designUsageRoutes, { designUsageCsv } from '../src/functions/d2c/designUsage';
import { readDesignUsage } from '../src/functions/d2c/session/designUsage';
import { PUBLIC_TEAM_ID } from '../src/shared/publicTeam';
import { sessionStore } from './helpers/sessionStore';

/** 只构造工作区、主稿和本人轮次，离线运行。 */
function fixture() {
  const { tables, mysql } = sessionStore();
  tables.D2cWorkspace.splice(
    0,
    tables.D2cWorkspace.length,
    { workspaceId: 'own', createdUserId: 'reader' },
    { workspaceId: 'other', createdUserId: 'someone' },
    { workspaceId: 'shared', teamId: 'team', createdUserId: 'someone' },
    { workspaceId: 'public', teamId: PUBLIC_TEAM_ID, createdUserId: 'someone' },
    { workspaceId: 'deleted', createdUserId: 'reader', deletedAt: new Date() },
  );
  tables.D2cTeam.push({ teamId: 'team' });
  tables.D2cTeamMember.push({ teamId: 'team', userId: 'reader' });
  function session(sessionId: string, workspaceId: string, node = '1-2') {
    const row = {
      sessionId,
      workspaceId,
      name: '=PRIVATE_NAME',
      credentialId: 'PRIVATE_ID',
      figmaUrl:
        'https://www.figma.com/design/PRIVATE_FILE/Draft?node-id=' + node + '&t=PRIVATE_SHARE',
    };
    tables.D2cSession.push(row);
    return row;
  }
  function run(
    sessionId: string,
    runId: string,
    resumeFromRunId: string | null = null,
    requestedUserId: string | null = 'reader',
    usage: Record<string, unknown> | null = null,
  ) {
    tables.D2cRun.push({
      id: tables.D2cRun.length + 1,
      sessionId,
      runId,
      resumeFromRunId,
      requestedUserId,
      usage,
      checkpoint: { value: 'PRIVATE_CHECKPOINT' },
    });
  }
  return { tables, mysql, session, run };
}

/** 两个缓存样本只覆盖部分输入。 */
function usage(inputTokens: number, outputTokens: number, hit: number, miss: number) {
  return {
    trackingVersion: 1,
    reportedRequests: 2,
    usageComplete: true,
    inputTokens,
    outputTokens,
    cacheReportedRequests: 1,
    cacheHitTokens: hit,
    cacheMissTokens: miss,
  };
}

test('按文件与节点跨会话汇总，分支续跑只计一次任务，缓存率按已报输入加权', async () => {
  const f = fixture();
  f.session('a', 'own');
  f.session('b', 'public').figmaUrl = 'https://figma.com/file/PRIVATE_FILE?node-id=1%3A2';
  f.session('c', 'shared', '1-3');
  f.run('a', 'root', null, 'Reader', usage(150, 20, 90, 10));
  f.run('a', 'next', 'root', 'reader', usage(1000, 0, 0, 900));
  f.run('a', 'sibling', 'root');
  f.run('a', 'leaf', 'next');
  f.run('a', 'second');
  f.run('b', 'independent', null, 'reader', { ...usage(50, 1, 0, 0), usageComplete: false });
  f.run('c', 'different', null, 'reader', usage(30, 0, 0, 30));
  const result = await readDesignUsage(f.mysql, 'READER');
  assert.equal(result.rows.length, 2);
  const row = result.rows.find((row) => row.sessionCount === 2)!;
  assert.equal(row.taskCount, 3);
  assert.equal(row.runCount, 6);
  assert.equal(row.inputTokens, 1200);
  assert.equal(row.outputTokens, 21);
  assert.equal(row.cacheInputTokens, 1000);
  assert.equal(row.cacheHitRate, 0.09);
  assert.equal(row.complete, false);
  assert.equal(result.rows.find((row) => row.sessionCount === 1)?.cacheHitRate, 0);
  assert.equal(result.totals.cacheHitRate, 90 / 1030);
  assert.equal(result.totals.taskCount, 4);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|reader|figma\.com/i);
});

test('旧快照、空上报、异常计数和零分母保持未知，显式零值保留', async () => {
  const f = fixture();
  f.session('a', 'own');
  f.run('a', 'r1', 'r2', 'reader', { inputTokens: 200, outputTokens: 900 });
  f.run('a', 'r2', 'r1', 'reader', { ...usage(20, 30, 1, 19), reportedRequests: 0 });
  f.run('a', 'r3', 'missing', 'reader', usage(-1, Number.MAX_SAFE_INTEGER + 1, 2, 1));
  f.run('a', 'r4', 'missing');
  const { totals } = await readDesignUsage(f.mysql, 'reader');
  assert.equal(totals.taskCount, 2);
  assert.equal(totals.inputTokens, null);
  assert.equal(totals.outputTokens, null);
  assert.equal(totals.cacheHitRate, null);
  f.run('a', 'zero', null, 'reader', usage(0, 0, 0, 0));
  const zero = await readDesignUsage(f.mysql, 'reader');
  assert.equal(zero.totals.inputTokens, 0);
  assert.equal(zero.totals.outputTokens, 0);
  assert.equal(zero.totals.cacheHitRate, null);
});

test('只读本人有权限的活跃会话，拒绝身份注入、跨人和删除数据，CSV 下载重验团队成员', async (t) => {
  const f = fixture();
  for (const id of ['own', 'shared', 'public', 'other', 'deleted']) {
    f.session(id, id);
    f.run(id, 'run-' + id, null, 'reader', usage(1, 1, 0, 1));
  }
  f.run('own', 'unattributed', null, null, usage(999, 1, 0, 1));
  f.run('shared', 'foreign', null, 'someone', usage(999, 1, 0, 1));
  Object.assign(f.session('old', 'own'), { deletedAt: new Date() });
  f.run('old', 'deleted-session');
  f.session('bad', 'own').figmaUrl = 'invalid';
  f.run('bad', 'bad-url');
  let userId = 'reader';
  const app = Fastify();
  t.after(() => app.close());
  app.decorateRequest(
    'getUser',
    async () => ({ userId }) as Awaited<ReturnType<FastifyRequest['getUser']>>,
  );
  app.decorate('mysql', f.mysql);
  app.register(designUsageRoutes, { prefix: '/api/d2c' });
  const path = '/api/d2c/design-usage';
  const response = await app.inject(path);
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().data.totals.runCount, 3);
  assert.equal(response.json().data.totals.inputTokens, 3);
  assert.match(String(response.headers['cache-control']), /no-store/);
  for (const query of ['?userId=someone', '?limit=999999', '?format=xlsx']) {
    assert.equal((await app.inject(path + query)).statusCode, 422);
  }
  f.tables.D2cTeamMember.length = 0;
  const csv = await app.inject(path + '?format=csv');
  assert.equal(csv.statusCode, 200);
  assert.match(String(csv.headers['content-type']), /text\/csv/);
  assert.match(String(csv.headers['content-disposition']), /attachment/);
  assert.match(csv.body, /"合计","2","2","2","2","2"/);
  assert.doesNotMatch(csv.body, /PRIVATE|reader|someone|999|figma|节点/i);
  userId = '';
  assert.equal((await app.inject(path + '?format=csv')).statusCode, 401);
});

test('CSV 白名单、转义及公式防护，未知不导出成零', async () => {
  const f = fixture();
  f.session('a', 'own');
  f.run('a', 'r');
  const report = await readDesignUsage(f.mysql, 'reader');
  for (const prefix of ['=', '+', '-', '@', '＝']) {
    report.rows[0].reference = '\t ' + prefix + 'demo,"x"\n';
    const csv = designUsageCsv(report);
    assert.ok(csv.startsWith('\uFEFF'));
    assert.ok(csv.includes(`"'  ${prefix}demo,""x"" "`));
    assert.match(csv, /未知/);
    assert.equal(csv.trim().split('\r\n').length, 3);
  }
});

test('有界窗口保留最近轮次并在导出中声明截断', async () => {
  const f = fixture();
  f.session('a', 'own');
  f.run('a', 'first', null, 'reader', usage(1, 1, 0, 1));
  for (let i = 0; i < 2000; i++) f.run('a', 'r' + i, 'first');
  const report = await readDesignUsage(f.mysql, 'reader');
  assert.equal(report.truncated, true);
  assert.equal(report.totals.runCount, 2000);
  assert.equal(report.totals.inputTokens, null);
  assert.equal(report.totals.taskCount, 1);
  assert.match(designUsageCsv(report), /最近 2000 轮/);
});
