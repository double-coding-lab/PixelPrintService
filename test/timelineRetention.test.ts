import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';
import { cleanupExpiredTimelineBatch } from '../src/functions/d2c/session/timelineRetention';
import { replayHistory } from '../src/functions/d2c/run/history';
import { storedHistoryToMessages } from '../src/functions/d2c/run/agent/history';

type Json = Record<string, unknown>;

/** 实际执行选择/删除 SQL；SQLite 用绑定参数展开列表，完全在内存内运行。 */
function fixture(t: { after(fn: () => void): void }) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.function('JSON_UNQUOTE', (value) => value);
  // SQLite 的 json_extract 返回原生标量；模拟本查询使用的 MySQL JSON_TYPE 字符串判断。
  db.function('JSON_TYPE', (value) => (typeof value === 'string' ? 'STRING' : null));
  db.exec(`CREATE TABLE d2c_timeline (id INTEGER PRIMARY KEY, sessionId TEXT, runId TEXT,
    seq INTEGER, kind TEXT, toolCallId TEXT, messageId TEXT, displayPayload TEXT, sdkItem TEXT)`);
  const transaction = {} as Transaction;
  const mysql = {
    query(
      sql: string,
      options: {
        bind: Record<string, string>;
        type: QueryTypes;
        transaction: Transaction;
      },
    ) {
      assert.equal(options.transaction, transaction);
      assert.ok(db.isTransaction);
      assert.ok(!sql.includes('INJECT_SENTINEL'));
      const stmt = db.prepare(sql);
      return options.type === QueryTypes.SELECT ? stmt.all(options.bind) : stmt.run(options.bind);
    },
  } as unknown as Sequelize;
  let seq = 0;
  function add(
    kind: string,
    display: Json = {},
    item: Json | null = null,
    session = 'session',
    run = 'run',
    tool: string | null = null,
  ) {
    seq++;
    db.prepare('INSERT INTO d2c_timeline VALUES (?,?,?,?,?,?,?,?,?)').run(
      9007199254740993n + BigInt(seq),
      session,
      run,
      seq,
      kind,
      tool,
      typeof display.streamId === 'string' ? display.streamId : null,
      JSON.stringify(display),
      item && JSON.stringify(item),
    );
    return seq;
  }
  function rows(session = 'session', run = 'run') {
    return db
      .prepare(
        'SELECT seq,kind,toolCallId,sdkItem,displayPayload FROM d2c_timeline WHERE sessionId=? AND runId=? ORDER BY seq',
      )
      .all(session, run)
      .map((row) => ({
        runId: run,
        completed: true,
        seq: Number(row.seq),
        kind: String(row.kind),
        toolCallId: row.toolCallId as string | null,
        sdkItem: row.sdkItem ? (JSON.parse(String(row.sdkItem)) as Json) : null,
        displayPayload: JSON.parse(String(row.displayPayload)) as Json,
      }));
  }
  async function clean(rollback = false) {
    db.exec('BEGIN');
    try {
      const done = await cleanupExpiredTimelineBatch(mysql, 'session', 'run', transaction);
      db.exec(rollback ? 'ROLLBACK' : 'COMMIT');
      return done;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return { add, rows, clean };
}

test('跨批调用和迟到结果在同事务删除，回滚、每批后回放、隔离与重试均成立', async (t) => {
  const f = fixture(t);
  const anchor = { versionId: 'version', throughSeq: 0 };
  const user = { role: 'user', content: '原始请求', branchBaseline: anchor };
  const answer = { role: 'assistant', content: '正式答复' };
  f.add('message', { role: 'user' }, user);
  const calls = Array.from({ length: 72 }, (_, i) => 'call-' + i);
  calls[0] = String.raw`x'") OR 1=1 -- \ INJECT_SENTINEL $id0 :runId`;
  for (const id of calls)
    f.add(
      'tool_call',
      { callId: id },
      { type: 'function_call', name: 'read_file', callId: id, arguments: '{}' },
    );
  f.add('stage', { action: 'message_queue' }, { branchBaseline: anchor });
  for (const id of calls)
    f.add(
      'tool_result',
      { callId: id },
      {
        type: 'function_call_result',
        name: 'read_file',
        callId: id,
        status: 'completed',
        output: 'tool data',
      },
      'session',
      'run',
      id,
    );
  f.add('message', { role: 'assistant' }, answer);
  f.add('log', {}, null, 'other');
  f.add('tool_call', { callId: calls[0] }, null, 'session', 'other', calls[0]);
  const before = f.rows();
  assert.equal(await f.clean(true), false);
  assert.deepEqual(f.rows(), before);
  assert.equal(await f.clean(), false);
  const remaining = f.rows();
  assert.equal(remaining.filter((r) => r.kind === 'tool_call').length, 8);
  assert.doesNotThrow(() => storedHistoryToMessages(replayHistory(remaining)));
  assert.equal(await f.clean(), true);
  assert.deepEqual(replayHistory(f.rows()), [user, answer]);
  assert.equal(await f.clean(), true);
  assert.equal(f.rows('other').length, 1);
  assert.equal(f.rows('session', 'other').length, 1);
});

test('保留截图、附件、队列、分支、消息、文件预览与可见中断回复，仅回收过程', async (t) => {
  const f = fixture(t);
  const keep: number[] = [];
  for (const kind of [
    'file_changed',
    'preview_changed',
    'version_changed',
    'run_status',
    'session_changed',
    'user_question',
    'future_kind',
  ])
    keep.push(f.add(kind));
  keep.push(
    f.add('message', {
      role: 'assistant',
      text: '运行截图',
      attachments: [{ attachmentId: 'capture' }],
    }),
  );
  keep.push(f.add('message', { role: 'user', attachments: [{ attachmentId: 'upload' }] }));
  keep.push(f.add('stage', { action: 'message_queue', status: 'delivered' }));
  keep.push(f.add('stage', { stage: 'queued', status: 'queued' }));
  for (const status of ['queued', 'started', 'message', 'completed', 'failed']) {
    f.add('stage', { stage: 'subagent', status, message: { role: 'user', text: '内部委派消息' } });
    f.add('stage', {
      stage: 'subagent',
      status,
      message: { role: 'assistant', text: '内部子任务回复' },
    });
  }
  for (const kind of ['reasoning_delta', 'tool_log', 'log', 'model_status']) f.add(kind);
  f.add('stage', { stage: 'slices' });
  for (const status of ['reasoning', 'tool_started', 'tool_completed'])
    f.add('stage', { stage: 'subagent', status, agentId: 'child', callId: 'tool' });
  for (const streamId of ['completed', 'interrupted', 'discarded', 'crashed'])
    f.add('text_delta', { streamId, status: 'streaming', text: '早期快照' });
  keep.push(f.add('message', { streamId: 'completed', role: 'assistant', text: '完成' }));
  keep.push(
    f.add('text_delta', {
      streamId: 'interrupted',
      status: 'interrupted',
      text: '中断前显示的回答',
    }),
  );
  keep.push(
    f.add('text_delta', { streamId: 'crashed', status: 'streaming', text: '失联前显示的回答' }),
  );
  f.add('text_delta', { streamId: 'discarded', status: 'discarded', text: '' });
  const before = f.rows().filter((row) => keep.includes(row.seq));
  assert.equal(await f.clean(), true);
  assert.deepEqual(f.rows(), before);
  assert.equal(await f.clean(), true);
  assert.deepEqual(replayHistory(f.rows()), []);
});

test('第 65 项若随同一个子 Agent 工具配对删除，当批即报告完成', async (t) => {
  const f = fixture(t);
  f.add('stage', { stage: 'subagent', agentId: 'agent', callId: 'shared', status: 'tool_started' });
  for (let i = 0; i < 63; i++) f.add('log');
  f.add('stage', {
    stage: 'subagent',
    agentId: 'agent',
    callId: 'shared',
    status: 'tool_feedback',
  });
  assert.equal(await f.clean(), true);
  assert.equal(f.rows().length, 0);
});

test('列为空、SDK callId 为 JSON null 时按展示 callId 找到跨页结果，参数不改变删除范围', async (t) => {
  const f = fixture(t);
  const id = String.raw`x'\\" OR 1=1 -- INJECT_SENTINEL :id $pair0`;
  f.add('tool_call', { callId: id }, { callId: null }, 'session', 'run', '');
  for (let i = 0; i < 63; i++) f.add('log');
  f.add('tool_result', {}, { callId: id });
  f.add(
    'stage',
    { stage: 'subagent', status: 'completed', action: 'message_queue' },
    { branchBaseline: { versionId: 'v', throughSeq: 0 } },
  );
  f.add('message', { role: 'assistant', text: id });
  f.add('tool_result', { callId: id }, null, 'other');
  assert.equal(await f.clean(), true);
  assert.deepEqual(
    f.rows().map((row) => row.kind),
    ['stage', 'message'],
  );
  assert.equal(f.rows('other').length, 1);
});
