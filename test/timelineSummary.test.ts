import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import Fastify, { type FastifyRequest } from 'fastify';
import type { D2cTimeline } from '../src/models/D2cTimeline';
import { Sequelize } from 'sequelize';
import { sessionStore } from './helpers/sessionStore';
import { createSessionService } from '../src/functions/d2c/session/service';
import { createFileService } from '../src/functions/d2c/files/service';
import sessionRoutes from '../src/functions/d2c/session';
import sharingRoutes from '../src/functions/d2c/sharing/routes';
import { createSharingService } from '../src/functions/d2c/sharing/service';
import { createTimelineNotifications } from '../src/functions/d2c/session/notifications';
import { timelineSummaryPayload } from '../src/functions/d2c/sharing/overview';

const streamId = randomUUID();
const agentId = randomUUID();
const thought = '公开思考正文'.repeat(9000);
const summaryArgs = [undefined, undefined, 'summary'] as const;
const timing = { fallbackMs: 5, heartbeatMs: 10, lifetimeMs: 100 };
type Row = Record<string, any>;

/** 使用真实 SQL 表达式执行数据库投影；不把应用层裁剪冒充 SQL 裁剪。 */
function sqlPayload(expression: string, row: Row) {
  const db = new DatabaseSync(':memory:');
  try {
    db.function('JSON_UNQUOTE', (value) => value);
    db.exec('CREATE TABLE d2c_timeline (seq INTEGER, kind TEXT, displayPayload TEXT)');
    db.prepare('INSERT INTO d2c_timeline VALUES (?, ?, ?)').run(
      row.seq,
      row.kind,
      JSON.stringify(row.displayPayload),
    );
    return JSON.parse(
      String(db.prepare(`SELECT ${expression} AS value FROM d2c_timeline`).get()!.value),
    );
  } finally {
    db.close();
  }
}

/** 离线存储沿用现有权限和分页替身，仅为本专项接入真实 SQL 投影。 */
async function fixture() {
  const f = sessionStore();
  const sessions = createSessionService(f.mysql);
  const { sessionId: id } = await sessions.create('employee-a', 'workspace-a', { target: 'h5' });
  const model = f.mysql.models.D2cTimeline;
  const findAll = model.findAll.bind(model);
  const reads: Row[] = [];
  model.findAll = (async (options: Row) => {
    reads.push(options);
    const attrs = options.attributes;
    const result = await findAll({
      ...options,
      attributes: attrs?.map((field: any) => (typeof field === 'string' ? field : field[1])),
    });
    for (const row of result as D2cTimeline[])
      for (const field of attrs ?? []) {
        if (typeof field !== 'string' && field[1] === 'displayPayload')
          row.displayPayload = sqlPayload(field[0].val, row);
      }
    return result;
  }) as typeof model.findAll;
  const share = { shareId: randomUUID(), sessionId: id, enabled: true };
  f.mysql.models.D2cSessionShare = {
    async findOne(options: Row) {
      return share.enabled && options.where.shareId === share.shareId ? { ...share } : null;
    },
  } as any;
  const sharing = createSharingService(f.mysql, {
    binary: () => ({
      downloadFile: async () => {
        throw new Error('unexpected download');
      },
    }),
  });
  function append(
    seq: number,
    kind = 'reasoning_delta',
    payload: Row = {
      streamId,
      text: thought,
      status: 'completed',
      detailSeq: 99999,
    },
  ) {
    f.tables.D2cTimeline.push({
      entryId: `event-${seq}`,
      sessionId: id,
      runId: 'run-a',
      seq,
      kind,
      messageId: streamId,
      completed: true,
      createdAt: new Date(0),
      displayPayload: payload,
      sdkItem: { arguments: 'PRIVATE_ARGUMENTS', output: 'PRIVATE_RESULT' },
    });
  }
  return { ...f, id: id!, sessions, sharing, share, reads, append };
}

/** 只装配被测后端路由，禁止 Worker、外部模型和真实数据库。 */
async function http(f: Awaited<ReturnType<typeof fixture>>) {
  const app = Fastify();
  let identity = 'employee-a';
  app.decorate('mysql', f.mysql);
  app.decorateRequest(
    'getUser',
    async () =>
      (identity ? { userId: identity } : undefined) as Awaited<
        ReturnType<FastifyRequest['getUser']>
      >,
  );
  app.decorateRequest('getUid', async () => null);
  app.decorate(
    'logging',
    Object.assign(() => {}, { info() {}, warn() {}, error() {} }),
  );
  const files = createFileService(f.mysql, () => ({ textFileBytes: 1024, filesPerSession: 10 }));
  app.register(sessionRoutes, {
    prefix: '/api/d2c',
    worker: false,
    sessionService: f.sessions,
    fileService: files,
    notifications: createTimelineNotifications(),
    streamTiming: timing,
  });
  app.register(sharingRoutes, {
    prefix: '/api/d2c',
    sharing: async () => f.sharing,
  });
  await app.ready();
  return {
    app,
    identify(value: string) {
      identity = value;
    },
  };
}

test('summary SQL 仅返回思考定位及子任务入口，保留主消息和真实 seq', async () => {
  const mysql = new Sequelize('test', 'test', 'test', { dialect: 'mysql', logging: false });
  try {
    const generator = mysql.getQueryInterface().queryGenerator as any;
    const sql = generator.selectQuery('d2c_timeline', {
      attributes: ['seq', [timelineSummaryPayload(), 'displayPayload']],
      limit: 500,
    });
    assert.match(sql, /JSON_OBJECT/);
    assert.doesNotMatch(sql, /\$\$/);
    const expression = (timelineSummaryPayload() as any).val;
    assert.deepEqual(
      sqlPayload(expression, {
        seq: 37,
        kind: 'reasoning_delta',
        displayPayload: { streamId, status: 'completed', text: thought, detailSeq: 1 },
      }),
      { streamId, status: 'completed', detailSeq: 37 },
    );
    assert.deepEqual(
      sqlPayload(expression, {
        seq: 38,
        kind: 'stage',
        displayPayload: {
          stage: 'subagent',
          agentId,
          role: 'ui',
          status: 'started',
          task: 'task',
          writePaths: ['index.jsx'],
          message: { role: 'assistant', text: thought },
          reasoning: { streamId, text: thought },
          delivery: { files: ['index.jsx'] },
          ruleCheck: { violations: [] },
        },
      }),
      { stage: 'subagent', agentId, role: 'ui', status: 'started' },
    );
    const message = { role: 'assistant', text: 'visible answer' };
    assert.deepEqual(
      sqlPayload(expression, { seq: 39, kind: 'message', displayPayload: message }),
      message,
    );
  } finally {
    await mysql.close();
  }
});

test('普通 full 保持原正文，summary 双向分页裁剪大字段且子会话仍可完整读取', async () => {
  const f = await fixture();
  f.append(1);
  f.append(2, 'stage', {
    stage: 'subagent',
    agentId,
    role: 'ui',
    status: 'message',
    message: { role: 'assistant', text: thought },
  });
  f.append(3);
  const full = await f.sessions.timeline('employee-a', f.id);
  assert.equal(full.entries[0].data.text, thought);
  assert.equal((full.entries[1].data.message as Row).text, thought);
  const summary = await f.sessions.timeline('employee-a', f.id, 0, 1, ...summaryArgs);
  assert.deepEqual(summary.entries[0].data, { streamId, status: 'completed', detailSeq: 1 });
  assert.equal(summary.hasMore, true);
  const latest = await f.sessions.timeline('employee-a', f.id, 0, 2, 0, undefined, 'summary');
  assert.deepEqual(
    latest.entries.map((entry) => entry.seq),
    [2, 3],
  );
  assert.deepEqual(latest.entries[0].data, {
    stage: 'subagent',
    agentId,
    role: 'ui',
    status: 'message',
  });
  assert.equal(latest.previousSeq, 2);
  const child = await f.sessions.timeline('employee-a', f.id, 0, 100, undefined, agentId);
  assert.equal((child.entries[0].data.message as Row).text, thought);
  assert.doesNotMatch(JSON.stringify(summary), /PRIVATE_|sdkItem/);
  const query = f.reads.find((read) => read.attributes?.some((field: any) => Array.isArray(field)));
  assert.ok(query);
  assert.ok(!query!.attributes.includes('sdkItem'));
  assert.match(query!.attributes.find((field: any) => Array.isArray(field))[0].val, /JSON_OBJECT/);
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) < 700);
});

test('普通详情仅查指定主思考，拒绝工具、子任务、越权和读取中权限变化', async () => {
  const f = await fixture();
  f.append(1);
  f.append(2, 'tool_call', { callId: 'call-a', name: 'read_file', status: 'started' });
  f.append(3, 'stage', {
    stage: 'subagent',
    agentId,
    role: 'ui',
    status: 'reasoning',
    reasoning: { streamId, status: 'completed', text: thought },
  });
  const detail = await f.sessions.timelineDetail('employee-a', f.id, 1);
  assert.equal(detail.entry.data.text, thought);
  assert.doesNotMatch(JSON.stringify(detail), /PRIVATE_|sdkItem|detailSeq/);
  for (const seq of [2, 3, 4])
    await assert.rejects(f.sessions.timelineDetail('employee-a', f.id, seq), { statusCode: 404 });
  for (const seq of [0, -1, 1.5, 4294967295])
    await assert.rejects(f.sessions.timelineDetail('employee-a', f.id, seq), { statusCode: 422 });
  await assert.rejects(f.sessions.timelineDetail('employee-b', f.id, 1), { statusCode: 404 });
  const model = f.mysql.models.D2cTimeline;
  const findOne = model.findOne.bind(model);
  model.findOne = (async (options: any) => {
    assert.ok(!options.attributes.includes('sdkItem'));
    const row = await findOne(options);
    f.tables.D2cWorkspace[0].createdUserId = 'employee-b';
    return row;
  }) as typeof model.findOne;
  await assert.rejects(f.sessions.timelineDetail('employee-a', f.id, 1), { statusCode: 404 });
});

test('广场 summary 与默认原投影兼容，详情拒绝撤回、删除和读取中撤回', async () => {
  const f = await fixture();
  f.append(1);
  f.append(2, 'stage', {
    stage: 'subagent',
    agentId,
    role: 'ui',
    status: 'message',
    message: { role: 'assistant', text: thought },
    task: 'task',
  });
  const full = await f.sharing.timeline('viewer', f.share.shareId);
  assert.equal(full.entries[0].data.text, thought);
  assert.equal(full.entries[1].data.message, undefined);
  const summary = await f.sharing.timeline(
    'viewer',
    f.share.shareId,
    0,
    100,
    undefined,
    undefined,
    'summary',
  );
  assert.deepEqual(summary.entries[0].data, { streamId, status: 'completed', detailSeq: 1 });
  assert.deepEqual(summary.entries[1].data, {
    stage: 'subagent',
    agentId,
    role: 'ui',
    status: 'message',
  });
  assert.equal(
    (await f.sharing.timelineDetail('viewer', f.share.shareId, 1)).entry!.data.text,
    thought,
  );
  assert.deepEqual(
    (await f.sharing.timeline('viewer', f.share.shareId, 0, 100, undefined, agentId)).entries[0]
      .data.message,
    { role: 'assistant', text: thought },
  );
  await assert.rejects(f.sharing.timelineDetail('', f.share.shareId, 1), { statusCode: 401 });
  await assert.rejects(f.sharing.timelineDetail('viewer', f.share.shareId, 2), { statusCode: 404 });
  for (const row of [f.tables.D2cSession[0], f.tables.D2cWorkspace[0]]) {
    row.deletedAt = new Date();
    await assert.rejects(f.sharing.timelineDetail('viewer', f.share.shareId, 1), {
      statusCode: 404,
    });
    delete row.deletedAt;
  }
  f.share.enabled = false;
  await assert.rejects(f.sharing.timelineDetail('viewer', f.share.shareId, 1), { statusCode: 404 });
  f.share.enabled = true;
  const model = f.mysql.models.D2cTimeline;
  const findOne = model.findOne.bind(model);
  model.findOne = (async (options: any) => {
    const row = await findOne(options);
    f.share.enabled = false;
    return row;
  }) as typeof model.findOne;
  await assert.rejects(f.sharing.timelineDetail('viewer', f.share.shareId, 1), { statusCode: 404 });
});

test('HTTP 两种根路径支持 summary 与主思考详情，并拒绝非法 view、序号及身份', async () => {
  const f = await fixture();
  f.append(1);
  const h = await http(f);
  try {
    for (const root of [
      `/api/d2c/sessions/${f.id}`,
      `/api/d2c/plaza/sessions/${f.share.shareId}`,
    ]) {
      const full = await h.app.inject(`${root}/timeline`);
      assert.equal(full.statusCode, 200, full.body);
      assert.equal(full.json().data.entries[0].data.text, thought);
      const list = await h.app.inject(`${root}/timeline?view=summary`);
      assert.equal(list.statusCode, 200, list.body);
      assert.deepEqual(list.json().data.entries[0].data, {
        streamId,
        status: 'completed',
        detailSeq: 1,
      });
      const detail = await h.app.inject(`${root}/timeline/1/detail`);
      assert.equal(detail.statusCode, 200, detail.body);
      assert.match(detail.headers['cache-control']!, /no-store/);
      assert.equal(detail.json().data.entry.data.text, thought);
      assert.doesNotMatch(detail.body, /PRIVATE_|sdkItem/);
      for (const seq of ['0', '-1', '1.5', '4294967295'])
        assert.equal((await h.app.inject(`${root}/timeline/${seq}/detail`)).statusCode, 422);
      assert.equal((await h.app.inject(`${root}/timeline/2/detail`)).statusCode, 404);
      for (const endpoint of root.includes('/plaza/') ? ['timeline'] : ['timeline', 'events'])
        assert.equal((await h.app.inject(`${root}/${endpoint}?view=invalid`)).statusCode, 422);
    }
    h.identify('employee-b');
    assert.equal(
      (await h.app.inject(`/api/d2c/sessions/${f.id}/timeline/1/detail`)).statusCode,
      404,
    );
    h.identify('');
    assert.equal(
      (await h.app.inject(`/api/d2c/plaza/sessions/${f.share.shareId}/timeline/1/detail`))
        .statusCode,
      401,
    );
  } finally {
    await h.app.close();
  }
});

test('普通会话 SSE 首批和补页均保留 summary，默认 full 不变并遵守 Last-Event-ID', async () => {
  const f = await fixture();
  for (let seq = 1; seq <= 103; seq++) f.append(seq);
  const h = await http(f);
  try {
    for (const root of [
      `/api/d2c/sessions/${f.id}`,
    ]) {
      const response = await h.app.inject(`${root}/events?view=summary`);
      assert.equal(response.statusCode, 200, response.body);
      const entries = response.body
        .split('\n')
        .filter((line) => line.startsWith('data: {"entryId"'))
        .map((line) => JSON.parse(line.slice(6)));
      assert.equal(entries.length, 103);
      assert.deepEqual(
        entries.map((entry) => entry.seq),
        Array.from({ length: 103 }, (_, i) => i + 1),
      );
      for (const entry of entries)
        assert.deepEqual(entry.data, { streamId, status: 'completed', detailSeq: entry.seq });
      assert.doesNotMatch(response.body, /公开思考正文|PRIVATE_|sdkItem|stream_error/);
      const full = await h.app.inject({
        url: `${root}/events?afterSeq=0`,
        headers: { 'last-event-id': '102' },
      });
      assert.equal(full.statusCode, 200);
      assert.match(full.body, /id: 103\n/);
      assert.doesNotMatch(full.body, /id: 102\n/);
      assert.ok(full.body.includes(thought));
    }
  } finally {
    await h.app.close();
  }
});
