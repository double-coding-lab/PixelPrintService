import assert from 'node:assert/strict';
import test from 'node:test';
import type { Sequelize } from 'sequelize';
import { Op } from 'sequelize';
import { recentHistory } from '../src/functions/d2c/session/recent';

test('服务端最近记录按身份和环境隔离，过滤已删除、已失权会话，按打开时间返回最新标题与归属', async () => {
  const entries = ['deleted', '40', 'private', '30', 'moved', '20', 'old', '10'];
  const calls: string[][] = [];
  const command = async (key: string, args: string[]) => {
    calls.push([key, ...args]);
    return args[0] === 'ZREVRANGE' && calls.length > 1
      ? [
          ['deleted', 40],
          ['private', 30],
          ['moved', 20],
          ['old', 10],
        ]
      : entries;
  };
  const mysql = {
    transaction: async (...args: any[]) => args.at(-1)({}),
    models: {
      D2cSession: {
        findOne: async () => null,
        findAll: async ({ where }: any) => {
          assert.equal(where.deletedAt, null);
          assert.deepEqual(where.sessionId[Op.in], ['deleted', 'private', 'moved', 'old']);
          return [
            { sessionId: 'old', workspaceId: 'w' },
            { sessionId: 'private', workspaceId: 'lost' },
            { sessionId: 'moved', workspaceId: 'new', name: '已改名', target: 'h5' },
          ];
        },
      },
      D2cWorkspace: {
        findAll: async ({ where }: any) => {
          assert.equal(where[Op.and][1].deletedAt, null);
          assert.ok(where[Op.and][0][Op.or]);
          return [{ workspaceId: 'w' }, { workspaceId: 'new' }];
        },
      },
    },
  };
  const history = recentHistory(mysql as unknown as Sequelize, command, 'test', 'Alice');
  const rows = await history.list();
  assert.deepEqual(
    rows.map((s) => s.sessionId),
    ['moved', 'old'],
  );
  assert.deepEqual(rows[0], {
    sessionId: 'moved',
    workspaceId: 'new',
    name: '已改名',
    target: 'h5',
    openedAt: 20,
  });
  await assert.rejects(history.remember('deleted'), /会话不存在/);
  assert.equal(calls.length, 1);
  await history.remove('old');
  await history.remove();
  assert.deepEqual(calls[1].slice(1), ['ZREM', calls[0][0], 'old']);
  assert.deepEqual(calls[2].slice(1), ['DEL', calls[0][0]]);
  await recentHistory(mysql as unknown as Sequelize, command, 'production', 'Alice').remove();
  await recentHistory(mysql as unknown as Sequelize, command, 'test', 'Bob').remove();
  assert.equal(new Set(calls.map((c) => c[0])).size, 3);
  assert.deepEqual(await history.list(), rows);
});
