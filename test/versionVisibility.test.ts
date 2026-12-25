import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Op, Sequelize, type WhereOptions } from 'sequelize';
import { initD2cVersion } from '../src/models/D2cVersion';
import { galleryVisibility, visibleVersion } from '../src/functions/d2c/version/galleryAccess';

/** Execute the generated MySQL predicate with equivalent LOCATE/NULL semantics, without a server. */
function fixture() {
  const adapter = new Sequelize('test', 'test', 'test', { dialect: 'mysql', logging: false });
  const model = initD2cVersion(adapter);
  const sql = adapter.getQueryInterface().queryGenerator as unknown as {
    selectQuery: (table: string, options: object, model: object) => string;
  };
  const db = new DatabaseSync(':memory:');
  db.function('LOCATE', (needle, text) =>
    needle == null || text == null ? null : String(text).indexOf(String(needle)) + 1,
  );
  db.exec(`
    CREATE TABLE d2c_version (
      versionId TEXT, clientRequestId TEXT, status TEXT, sessionId TEXT,
      workspaceId TEXT, configSnapshot TEXT
    );
    CREATE TABLE d2c_session (sessionId TEXT, workspaceId TEXT, deletedAt TEXT);
    CREATE TABLE d2c_workspace (
      workspaceId TEXT, createdUserId TEXT, teamId TEXT, deletedAt TEXT
    );
    CREATE TABLE d2c_team (teamId TEXT);
    CREATE TABLE d2c_team_member (teamId TEXT, userId TEXT);
    INSERT INTO d2c_session VALUES ('session', 'workspace', NULL);
    INSERT INTO d2c_workspace VALUES ('workspace', 'employee-a', NULL, NULL);
  `);
  const insert = db.prepare('INSERT INTO d2c_version VALUES (?, ?, ?, ?, ?, ?)');
  for (const [id, request, status] of [
    ['manual-saving', 'manual-saving', 'saving'],
    ['manual-ready', 'manual-ready', 'ready'],
    ['manual-failed', 'manual-failed', 'failed'],
    ['legacy', null, 'ready'],
    ['result', 'auto:run:run-a', 'ready'],
    ['first', 'auto:first-generation:v1', 'ready'],
    ['before', 'auto:before:message', 'ready'],
    ['baseline', 'auto:baseline:revision', 'ready'],
  ]) {
    insert.run(
      id,
      request,
      status,
      'session',
      'workspace',
      JSON.stringify({
        chatContext: { boundary: 'after', throughSeq: 10 },
        retention: { permanent: true },
      }),
    );
  }
  /** Check the emitted NOT shape and execute it; no in-memory ORM interpretation. */
  function read(where: WhereOptions, viewer?: string) {
    const query = sql.selectQuery(
      'd2c_version',
      { where, attributes: ['versionId'], order: [['versionId', 'ASC']] },
      model,
    );
    assert.match(query, /NOT \(+LOCATE\('auto:before:', `clientRequestId`\) = 1\)/);
    assert.match(query, /NOT \(+LOCATE\('auto:baseline:', `clientRequestId`\) = 1\)/);
    if (viewer) assert.match(query, /NOT \(+LOCATE\('auto:run:', `clientRequestId`\) = 1\)/);
    const statement = db.prepare(query);
    const rows = viewer
      ? statement.all({ galleryViewer: viewer, publicTeam: 'public' })
      : statement.all();
    return rows.map((row) => row.versionId);
  }
  return {
    db,
    read,
    async close() {
      db.close();
      await adapter.close();
    },
  };
}

test('生成SQL保留手动saving/failed/ready与自动结果，只隐藏消息前基线', async () => {
  const f = fixture();
  try {
    assert.deepEqual(f.read(visibleVersion()), [
      'first',
      'legacy',
      'manual-failed',
      'manual-ready',
      'manual-saving',
      'result',
    ]);
    // Manual configSnapshot uses the current freeze protocol; visibility depends on the request ID.
    f.db.exec("UPDATE d2c_version SET configSnapshot = NULL WHERE versionId = 'manual-ready'");
    assert.deepEqual(f.read({ status: 'ready', [Op.and]: [visibleVersion()] }), [
      'first',
      'legacy',
      'manual-ready',
      'result',
    ]);
  } finally {
    await f.close();
  }
});

test('生成作品库SQL允许独立手动版本，自动结果必须满足当前来源权限', async () => {
  const f = fixture();
  try {
    const where = { status: 'ready', [Op.and]: [galleryVisibility()] };
    assert.deepEqual(f.read(where, 'employee-a'), ['first', 'legacy', 'manual-ready', 'result']);
    assert.deepEqual(f.read(where, 'outsider'), ['legacy', 'manual-ready']);
    f.db.exec("UPDATE d2c_session SET deletedAt = 'deleted'");
    const results = ['first', 'legacy', 'manual-ready', 'result'];
    assert.deepEqual(f.read(where, 'employee-a'), results);
    f.db.exec("UPDATE d2c_workspace SET deletedAt = 'deleted', teamId = 'team'");
    f.db.exec(
      "INSERT INTO d2c_team VALUES ('team'); INSERT INTO d2c_team_member VALUES ('team','member')",
    );
    assert.deepEqual(f.read(where, 'member'), results);
    f.db.exec('DELETE FROM d2c_team_member');
    assert.deepEqual(f.read(where, 'member'), ['legacy', 'manual-ready']);
    f.db.exec("UPDATE d2c_session SET workspaceId = 'migrated'");
    assert.deepEqual(f.read(where, 'employee-a'), ['legacy', 'manual-ready']);
  } finally {
    await f.close();
  }
});
