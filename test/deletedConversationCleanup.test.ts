import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { Sequelize, Transaction, type ModelStatic, type Model } from 'sequelize';
import { initD2cSession } from '../src/models/D2cSession';
import { initD2cRun } from '../src/models/D2cRun';
import { initD2cTimeline } from '../src/models/D2cTimeline';
import { createRedisEditStore } from '../src/functions/d2c/edit/store';
import {
  cleanupDeletedConversationBatch,
  createDeletedSessionDraftCleaner,
} from '../src/functions/d2c/session/deletedConversationCleanup';

/** 用实际 MySQL 方言生成 SQL，在独立内存库执行；不建立连接。锁语句另行断言。 */
function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.function('JSON_UNQUOTE', (value) => value);
  db.exec(`
    CREATE TABLE d2c_session(id INTEGER PRIMARY KEY, sessionId TEXT, deletedAt TEXT, activeRunId TEXT,
      contextSummary TEXT, summaryThroughSeq INTEGER, validationState TEXT, fileRevision INTEGER, datachange_lasttime TEXT);
    CREATE TABLE d2c_run(id INTEGER PRIMARY KEY, sessionId TEXT, status TEXT, leaseOwner TEXT, leaseExpiresAt TEXT);
    CREATE TABLE d2c_timeline(id INTEGER PRIMARY KEY, sessionId TEXT, kind TEXT, seq INTEGER, runId TEXT,
      messageId TEXT, toolCallId TEXT, sdkItem TEXT, displayPayload TEXT, datachange_lasttime TEXT);
    INSERT INTO d2c_session VALUES(1,'s','2020',NULL,'private',20,'{}',99,NULL);
    INSERT INTO d2c_run VALUES(1,'other','running','other',NULL);
    INSERT INTO d2c_timeline VALUES(1,'other','message',1,NULL,'m',NULL,'{}','foreign',NULL);
  `);
  const mysql = new Sequelize('mysql://unused:unused@127.0.0.1/offline', { logging: false });
  t.after(() => mysql.close());
  initD2cSession(mysql);
  initD2cRun(mysql);
  initD2cTimeline(mysql);
  const logs: string[] = [];
  const tx = new Transaction(mysql, {});
  mysql.transaction = (async (fn: (tx: object) => Promise<unknown>) => {
    db.exec('BEGIN');
    try {
      const result = await fn(tx);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }) as typeof mysql.transaction;
  mysql.query = (async (
    input: string | { query: string; bind: unknown[] },
    options: { transaction: object; bind?: unknown[]; plain?: boolean; model?: ModelStatic<Model> },
  ) => {
    assert.equal(options.transaction, tx);
    const sql = typeof input === 'string' ? input : input.query;
    logs.push(sql);
    if (sql.startsWith('SELECT')) {
      assert.match(sql, /FOR UPDATE;?$/);
      const rows = db.prepare(sql.replace(/ FOR UPDATE;?$/, '')).all();
      const result = rows.map((row) =>
        options.model!.build(row, { isNewRecord: false, raw: true }),
      );
      return options.plain ? (result[0] ?? null) : result;
    }
    // SQLite 版本未启用 DELETE ... LIMIT；仍由 MySQL 生成的限定条件及行预算决定目标。
    const translated = sql
      .replaceAll('CURRENT_TIMESTAMP(3)', 'CURRENT_TIMESTAMP')
      .replace(
        /^DELETE FROM (`\w+`) WHERE (.+) LIMIT (\d+);?$/,
        'DELETE FROM $1 WHERE id IN (SELECT id FROM $1 WHERE $2 LIMIT $3)',
      )
      .replace(/\$\d+/g, '?');
    const args = (typeof input === 'string' ? (options.bind ?? []) : input.bind).map((v) =>
      v === null ? null : v instanceof Date ? v.toISOString() : String(v),
    );
    return Number(db.prepare(translated).run(...args).changes);
  }) as typeof mysql.query;
  return {
    db,
    logs,
    run: (clear?: (id: string) => Promise<void>) =>
      cleanupDeletedConversationBatch(mysql, 's', clear),
  };
}

test('软删和轮次保护先于所有删除与 Redis 操作', async (t) => {
  for (const setup of [
    'DELETE FROM d2c_session',
    'UPDATE d2c_session SET deletedAt = NULL',
    "UPDATE d2c_session SET activeRunId = 'busy'",
    "INSERT INTO d2c_run VALUES(2,'s','waiting_input',NULL,NULL)",
    "INSERT INTO d2c_run VALUES(2,'s','failed','worker',NULL)",
  ]) {
    const { db, logs, run } = fixture(t);
    db.exec(setup);
    await assert.rejects(
      run(async () => assert.fail('unexpected Redis call')),
      /DELETED_CONVERSATION_SESSION_/,
    );
    assert.ok(logs.every((q) => q.startsWith('SELECT')));
  }
});

test('两表共用行预算，保留跨会话数据和版本锚点，清空摘要且重复调用安全', async (t) => {
  const { db, logs, run } = fixture(t);
  const add = db.prepare(
    "INSERT INTO d2c_timeline(sessionId,seq,kind,messageId,sdkItem,displayPayload) VALUES ('s',?,'message','m',?,'private text')",
  );
  add.run(
    1,
    JSON.stringify({
      content: 'private',
      forkSource: { sessionId: 'origin', versionId: 'v1', text: 'private' },
      branchBaseline: { versionId: 'v2' },
    }),
  );
  for (let i = 2; i <= 63; i++) add.run(i, '{"content":"private"}');
  db.exec("INSERT INTO d2c_run VALUES(2,'s','cancelled',NULL,NULL),(3,'s','succeeded',NULL,NULL)");
  let cleaned = 0;
  const clear = async (id: string) => {
    assert.equal(id, 's');
    cleaned++;
  };
  assert.equal(await run(clear), false);
  assert.equal(cleaned, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM d2c_run WHERE sessionId='s'").get()?.n, 1);
  assert.equal(await run(clear), true);
  assert.equal(await run(clear), true);
  const anchor = db.prepare("SELECT * FROM d2c_timeline WHERE sessionId='s'").all();
  assert.equal(anchor.length, 1);
  assert.equal(anchor[0].displayPayload, null);
  assert.deepEqual(JSON.parse(String(anchor[0].sdkItem)), {
    deletedConversationVersionAnchor: 'retained',
    branchBaseline: { versionId: 'v2' },
    forkSource: { sessionId: 'origin', versionId: 'v1' },
  });
  const parent = db.prepare('SELECT * FROM d2c_session').get()!;
  assert.equal(parent.contextSummary, null);
  assert.equal(parent.summaryThroughSeq, 0);
  assert.equal(parent.validationState, null);
  assert.equal(parent.fileRevision, 99);
  assert.equal(
    db.prepare("SELECT displayPayload FROM d2c_timeline WHERE sessionId='other'").get()
      ?.displayPayload,
    'foreign',
  );
  assert.ok(db.prepare("SELECT id FROM d2c_run WHERE sessionId='other'").get());
  assert.ok(
    logs.every(
      (q) =>
        !/d2c_(?:file|preview|version|project_session|message_attachment|agent_checkpoint|agent_write)/.test(
          q,
        ),
    ),
  );
});

test('Redis 失败向队列传播，最后一批可以重试', async (t) => {
  const { db, run } = fixture(t);
  await assert.rejects(
    run(async () => {
      throw Error('offline');
    }),
    /offline/,
  );
  assert.equal(
    db.prepare('SELECT contextSummary FROM d2c_session').get()?.contextSummary,
    'private',
  );
  assert.equal(await run(async () => {}), true);
});

test('Redis 只删除在线编辑使用的会话正文键，独立作品、广场、索引与预览票据键保持隔离', async () => {
  const commands: string[][] = [];
  const redis = {
    async sendCommand(args: string[]) {
      commands.push(args);
      return null;
    },
  } as unknown as Parameters<typeof createRedisEditStore>[0];
  for (const prefix of [undefined, 'pixelprint:plaza-edit:v1', 'pixelprint:work-edit:v1'])
    await createRedisEditStore(redis, prefix).load('s');
  const store = createRedisEditStore(redis);
  await store.load('other');
  await store.locate('s');
  await store.readTicket('s');
  await createDeletedSessionDraftCleaner(redis)('s');
  assert.deepEqual(commands.at(-1), ['DEL', commands[0][1]]);
  assert.equal(new Set(commands.slice(0, -1).map((command) => command[1])).size, 6);
});
