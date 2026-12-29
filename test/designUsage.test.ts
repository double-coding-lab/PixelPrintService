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
      createdAt: new Date('2026-04-10T00:00:00Z'),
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
  for (const query of [
    '?userId=someone',
    '?limit=999999',
    '?format=xlsx',
    '?from=2026-02-29',
    '?to=2026-04-10T00:00Z',
    '?from=2026-05-01&to=2026-04-01',
    '?from=2026-04-01&from=2026-04-02',
    '?group=shared',
    '?format=csv&view=other',
    '?view=tasks',
  ]) {
    assert.equal((await app.inject(path + query)).statusCode, 422);
  }
  const filtered = await app.inject(path + '?from=2026-04-10&to=2026-04-10');
  assert.equal(filtered.json().data.tasks.length, 3);
  assert.equal((await app.inject(path + '?to=2026-04-09')).json().data.tasks.length, 0);
  const taskExport =
    '?format=csv&view=tasks&from=2026-04-10&group=' + filtered.json().data.workspaces[0].reference;
  const scoped = await app.inject(path + taskExport);
  assert.match(scoped.body, /任务代号/);
  assert.match(scoped.body, /自 2026-04-10 UTC/);
  assert.equal(scoped.body.trim().split('\r\n').length, 3);
  assert.doesNotMatch(scoped.body, /PRIVATE|reader|someone|figma|节点/i);
  const sharedOnly = filtered
    .json()
    .data.workspaces.map((row: { reference: string }) => row.reference);
  f.tables.D2cTeamMember.length = 0;
  const after = (await app.inject(path)).json().data;
  const revoked = sharedOnly.find(
    (id: string) => !after.workspaces.some((row: { reference: string }) => row.reference === id),
  );
  assert.ok(revoked);
  const rechecked = await app.inject(path + '?format=csv&view=tasks&group=' + revoked);
  assert.equal(rechecked.body.trim().split('\r\n').length, 2);
  assert.doesNotMatch(rechecked.body, /T-[a-f0-9]{12}/);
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

/** 构造单模型的逐轮计数。取消和未结束的请求均不进入模型分组。 */
function sample(
  completedRequests: number,
  failedRequests: number,
  firstChunkSamples: number,
  firstChunkTotalMs: number,
  hits: number,
  misses: number,
) {
  const counters = {
    completedRequests,
    failedRequests,
    firstChunkSamples,
    firstChunkTotalMs,
    firstChunkTimeouts: 0,
    requestTimeouts: 0,
    cacheReportedRequests: 1,
    cacheHitTokens: hits,
    cacheMissTokens: misses,
  };
  return {
    ...usage(hits + misses, 3, hits, misses),
    ...counters,
    requests: completedRequests + failedRequests + 7,
    interruptedRequests: 2,
    pendingRequests: 5,
    reportedRequests: completedRequests,
    modelStats: [{ ...counters, source: 'user', model: 'test-model' }],
  };
}

test('UTC 日期含首尾，跨日续跑保持任务代号；各维度明细与导出范围一致', async () => {
  const f = fixture();
  Object.assign(f.session('a', 'own'), { target: 'h5' });
  Object.assign(f.session('b', 'shared'), { target: 'rn' });
  Object.assign(f.tables.D2cWorkspace[0], { name: 'Test workspace' });
  const dated = (day: string) =>
    Object.assign(f.tables.D2cRun.at(-1)!, { createdAt: new Date(day) });
  f.run('a', 'root', null, 'reader', sample(1, 0, 1, 50, 100, 0));
  dated('2026-04-09T23:59:59.999Z');
  f.run('a', 'left', 'root', 'reader', sample(1, 1, 1, 0, 10, 0));
  dated('2026-04-10T00:00:00Z');
  f.run('a', 'right', 'root', 'reader', sample(4, 0, 3, 400, 0, 90));
  dated('2026-04-11T23:59:59.999Z').status = 'succeeded';
  const other = sample(2, 1, 0, 0, 0, 5);
  other.modelStats[0].source = 'platform';
  f.run('b', 'other', null, 'reader', other);
  dated('2026-04-11T13:00:00Z');
  f.run('b', 'late', null, 'reader', sample(1, 0, 1, 0, 20, 10));
  dated('2026-04-12T00:00:00Z');
  const filter = { from: '2026-04-10', to: '2026-04-11' };
  const report = await readDesignUsage(f.mysql, 'reader', filter);
  assert.deepEqual(
    report.daily.map((r) => [r.reference, r.inputTokens]),
    [
      ['2026-04-11', 95],
      ['2026-04-10', 10],
    ],
  );
  assert.equal(report.totals.runCount, 3);
  assert.equal(report.totals.taskCount, 2);
  assert.equal(report.totals.successRate, 7 / 9);
  assert.equal(report.totals.averageFirstChunkMs, 100);
  assert.equal(report.totals.firstChunkSamples, 4);
  assert.equal(report.totals.cacheHitRate, 10 / 105);
  assert.equal(report.channels.length, 2);
  const personal = report.channels.find((row) => row.source === 'user')!;
  assert.equal(personal.successRate, 5 / 6);
  assert.equal(personal.firstChunkSamples, 4);
  assert.equal(personal.averageFirstChunkMs, 100);
  assert.equal(personal.cacheHitRate, 0.1);
  assert.equal(report.channels.find((row) => row.source === 'platform')!.averageFirstChunkMs, null);
  const task = report.tasks.find((row) => row.target === 'H5')!;
  assert.equal(task.runCount, 2);
  assert.equal(task.firstDay, filter.from);
  assert.equal(task.lastDay, filter.to);
  assert.equal(task.lastStatus, '成功');
  assert.deepEqual(task.channels, [personal.reference]);
  assert.equal(task.design, report.rows[0].reference);
  assert.equal(
    task.workspace,
    report.workspaces.find((row) => row.displayName === 'Test workspace')!.reference,
  );
  assert.ok(
    (await readDesignUsage(f.mysql, 'reader')).tasks.some(
      (row) => row.reference === task.reference && row.runCount === 3,
    ),
  );
  for (const group of [task.workspace, 'h5', personal.reference]) {
    const drill = await readDesignUsage(f.mysql, 'reader', { ...filter, group });
    assert.deepEqual(drill.tasks, [task]);
    assert.equal(drill.totals.inputTokens, 100);
    assert.ok(designUsageCsv(drill, 'tasks').includes(task.reference));
  }
  for (const group of ['2026-04-10', task.design]) {
    const drill = await readDesignUsage(f.mysql, 'reader', { ...filter, group });
    assert.equal(drill.totals.inputTokens, group === task.design ? 105 : 10);
  }
  for (const view of ['tasks', 'daily', 'workspaces', 'targets', 'channels'] as const) {
    const csv = designUsageCsv(report, view);
    assert.equal(
      csv.trim().split('\r\n').length,
      report[view].length + (view === 'channels' ? 1 : 2),
    );
    assert.match(csv, /2026-04-10 UTC · 至 2026-04-11 UTC/);
    assert.doesNotMatch(csv, /test-model|Test workspace|PRIVATE|reader|figma/i);
  }
});

test('缺失、旧版、异常与无完成请求保持未知，失败请求即使不报 Token 也进入成功率', async () => {
  const f = fixture();
  f.session('a', 'own');
  f.run('a', 'old', null, 'reader', { ...sample(1, 0, 1, 12, 3, 0), trackingVersion: 0 });
  f.run('a', 'cancelled', null, 'reader', {
    trackingVersion: 1,
    completedRequests: 0,
    failedRequests: 0,
    interruptedRequests: 5,
    pendingRequests: 2,
    firstChunkSamples: 1,
    firstChunkTotalMs: 5,
    modelStats: [{ ...sample(1, 0, 1, 1, 1, 0).modelStats[0], model: 'invalid model' }, null],
  });
  const report = await readDesignUsage(f.mysql, 'reader');
  assert.equal(report.channels.length, 0);
  assert.equal(report.totals.successRate, null);
  assert.equal(report.totals.firstChunkSamples, 0);
  assert.equal(report.totals.averageFirstChunkMs, null);
  assert.equal(report.totals.cacheHitRate, null);
  assert.equal(report.totals.inputTokens, null);
  assert.equal(report.targets[0].displayName, '未知');
  f.run('a', 'failed', null, 'reader', {
    trackingVersion: 1,
    completedRequests: 0,
    failedRequests: 2,
    reportedRequests: 0,
  });
  const failed = await readDesignUsage(f.mysql, 'reader');
  assert.equal(failed.totals.successRate, 0);
  assert.equal(failed.totals.inputTokens, null);
  assert.equal(failed.tasks[0].successRate, 0);
});
