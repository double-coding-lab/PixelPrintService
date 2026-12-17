import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createConnection, type RowDataPacket } from 'mysql2/promise';
import { projectConfig } from '../src/config/project';
import { connectMysql } from '../src/hooks/tools/mysql';
import { upgradeSchema } from '../src/models/upgradeSchema';

/** GET_LOCK 与连接绑定，需要独占连接，不能在池中分别申请和释放。 */
async function initialize() {
  const { name, username, password, host, port } = projectConfig.database;
  const rules = await readFile(new URL('../docs/sql/rule-center.sql', import.meta.url), 'utf8');
  const lock = 'pp-init-' + createHash('sha256').update(name).digest('hex').slice(0, 48);
  const guard = await createConnection({ host, port, user: username, password, database: name });
  try {
    const [[row]] = await guard.execute<RowDataPacket[]>('SELECT GET_LOCK(?, 90) AS acquired', [
      lock,
    ]);
    if (row.acquired !== 1) throw new Error('等待同库迁移锁超时，请检查其他启动实例');
    const database = await connectMysql();
    try {
      await upgradeSchema(database, rules);
    } finally {
      await database.close();
    }
  } finally {
    // 关闭专用连接同时释放命名锁，包括部分 DDL 执行后失败的情况。
    await guard.end();
  }
}

try {
  await initialize();
  console.log('数据库结构检查及增量升级完成');
} catch (error) {
  const cause = error as { original?: { code?: string }; code?: string; message?: string };
  console.error(
    '数据库初始化失败，已停止启动',
    cause.original?.code || cause.code || cause.message,
  );
  process.exitCode = 1;
}
