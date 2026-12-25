import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Sequelize } from 'sequelize';
import { initModels } from '../src/models';
import { promisify } from 'node:util';
import { createConnection, type RowDataPacket } from 'mysql2/promise';
import { setTimeout as wait } from 'node:timers/promises';

const run = promisify(execFile);
test('容器启动与发布均包含初始化及规则表 SQL', async () => {
  for (const file of ['compose.yaml', 'compose.external.yaml', 'Dockerfile']) {
    assert.match(await readFile(file, 'utf8'), /npm run db:init && (?:exec )?npm start/);
  }
  for (const file of ['scripts/deploy-server.sh', '.dockerignore']) {
    assert.match(await readFile(file, 'utf8'), /!docs\/sql\/rule-center\.sql/);
  }
});

test('清理队列的增量脚本、全量建表和注册模型保持一致', async (t) => {
  const db = new Sequelize({ dialect: 'mysql', logging: false });
  t.after(() => db.close());
  const models = initModels(db);
  const ddl = await readFile('docs/sql/checkpoint-cleanup.sql', 'utf8');
  const schema = await readFile('docs/sql/schema.sql', 'utf8');
  assert.ok(schema.includes(ddl.trim()));
  for (const model of [models.D2cCheckpointCleanup, models.D2cProcessCleanup]) {
    const name = String(model.getTableName());
    const body = ddl.split('CREATE TABLE IF NOT EXISTS ' + name + ' (')[1]?.split(') ENGINE=')[0];
    assert.ok(body, name);
    assert.ok(body.includes('PRIMARY KEY (' + model.primaryKeyAttribute + ')'));
    const columns = body
      .trim()
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => !/^(PRIMARY KEY|KEY) /.test(line));
    assert.deepEqual(
      columns.map((line) => line.split(' ')[0]),
      Object.keys(model.getAttributes()),
    );
    for (const column of columns) {
      assert.match(column, / DEFAULT .+ COMMENT '[^']+'/);
      assert.doesNotMatch(column, /^cursor /i);
    }
  }
  assert.match(ddl, /availableAt DATETIME\(3\) NOT NULL DEFAULT CURRENT_TIMESTAMP\(3\)/);
  assert.match(ddl, /lastRowId BIGINT UNSIGNED NOT NULL DEFAULT 0/);
});

/** 仅连接本测试刚创建的容器，配置和数据均在退出时回收。 */
test(
  '空库、旧库、并发初始化、失败阻断与修复后重试',
  { skip: !process.env.PP_TEST_MYSQL_IMAGE, timeout: 180000 },
  async (t) => {
    const temp = await mkdtemp(join(tmpdir(), 'pp-migrate-'));
    const config = JSON.parse(await readFile('project.config.example.json', 'utf8'));
    const password = randomUUID();
    const user = 'fixture';
    const database = 'ppfixture';
    t.after(() => rm(temp, { force: true, recursive: true }));
    const container = (
      await run('docker', [
        'run',
        '--rm',
        '-d',
        '-p',
        '127.0.0.1::3306',
        '-e',
        'MYSQL_RANDOM_ROOT_PASSWORD=yes',
        '-e',
        'MYSQL_DATABASE=' + database,
        '-e',
        'MYSQL_USER=' + user,
        '-e',
        'MYSQL_PASSWORD=' + password,
        process.env.PP_TEST_MYSQL_IMAGE!,
      ])
    ).stdout.trim();
    t.after(async () => {
      await run('docker', ['rm', '-f', container]);
    });
    const port = Number(
      (await run('docker', ['port', container, '3306/tcp'])).stdout.trim().split(':').pop(),
    );
    assert.ok(port > 0);
    config.database = { host: '127.0.0.1', port, name: database, username: user, password };
    config.auth.users = [{ id: 'fixture', name: 'fixture', passwordHash: 'scrypt$fixture' }];
    config.auth.sessionSecret = randomUUID();
    const file = join(temp, 'project.json');
    await writeFile(file, JSON.stringify(config), { mode: 0o600 });
    const init = () =>
      run('npm', ['run', 'db:init'], { env: { ...process.env, PIXELPRINT_CONFIG: file } });
    async function ready() {
      for (let i = 0; ; i++) {
        try {
          return await createConnection({
            host: '127.0.0.1',
            port,
            user,
            password,
            database,
            connectTimeout: 2000,
          });
        } catch (e) {
          if (i >= 60) throw e;
          await wait(1000);
        }
      }
    }
    const conn = await ready();
    t.after(() => conn.end());
    const rows = async (sql: string) => (await conn.query<RowDataPacket[]>(sql))[0];
    await init();
    const tables = await rows('SHOW TABLES');
    assert.ok(tables.length >= 23);
    for (const table of ['d2c_process_cleanup', 'd2c_checkpoint_cleanup'])
      assert.ok(
        tables.some((row) => Object.values(row).includes(table)),
        table,
      );
    await conn.query("INSERT INTO d2c_session(sessionId,name) VALUES ('legacy','keep')");
    await conn.query(
      'ALTER TABLE d2c_session DROP COLUMN repository,DROP COLUMN modelCredentialId,DROP INDEX idx_d2c_session_activeRunId,ADD customField INT DEFAULT 7',
    );
    await conn.query(
      "ALTER TABLE d2c_credential MODIFY kind ENUM('figma') NOT NULL DEFAULT 'figma'",
    );
    await conn.query('ALTER TABLE d2c_agent_checkpoint DROP COLUMN metadataRef');
    await conn.query('ALTER TABLE d2c_file DROP COLUMN contentRef');
    await conn.query('DROP INDEX idx_scope_time ON d2c_rule_event');
    const runs = await Promise.all([init(), init()]);
    assert.equal(
      runs.filter((x) => x.stdout.includes('新增字段 d2c_session.repository')).length,
      1,
    );
    assert.deepEqual(
      await rows(
        "SELECT name,repository,modelCredentialId,customField FROM d2c_session WHERE sessionId='legacy'",
      ),
      [{ name: 'keep', repository: null, modelCredentialId: null, customField: 7 }],
    );
    assert.equal(
      (await rows("SHOW COLUMNS FROM d2c_credential LIKE 'kind'"))[0].Type,
      "enum('figma','model')",
    );
    assert.equal(
      (await rows("SHOW COLUMNS FROM d2c_agent_checkpoint LIKE 'metadataRef'")).length,
      1,
    );
    assert.equal((await rows("SHOW COLUMNS FROM d2c_file LIKE 'contentRef'")).length, 1);
    assert.equal(
      (await rows("SHOW INDEX FROM d2c_session WHERE Key_name='idx_d2c_session_activeRunId'"))
        .length,
      1,
    );
    assert.equal(
      (await rows("SHOW INDEX FROM d2c_rule_event WHERE Key_name='idx_scope_time'")).length,
      3,
    );
    assert.doesNotMatch((await init()).stdout, /新增字段|新增索引|扩展 d2c/);
    await conn.query(
      "ALTER TABLE d2c_credential MODIFY kind ENUM('custom') NOT NULL DEFAULT 'custom'",
    );
    await assert.rejects(init(), /拒绝覆盖自定义枚举/);
    assert.equal(
      (await rows("SHOW COLUMNS FROM d2c_credential LIKE 'kind'"))[0].Type,
      "enum('custom')",
    );
    await conn.query(
      "ALTER TABLE d2c_credential MODIFY kind ENUM('figma') NOT NULL DEFAULT 'figma'",
    );
    await init();
  },
);
