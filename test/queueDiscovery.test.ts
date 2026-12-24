import test from 'node:test';
import assert from 'node:assert/strict';
import { Sequelize } from 'sequelize';
import { initD2cTimeline, type D2cTimeline } from '../src/models/D2cTimeline';
import { createQueueDiscovery } from '../src/functions/d2c/session/queueDiscovery';
import { sessionStore } from './helpers/sessionStore';

/** 真实 MySQL 方言生成语句，仅替换网络执行，不要求测试机连接业务库。 */
test('空队列仅追主键，新事件只在当前页的 stage 主键上筛选 JSON，不加载大字段', async (t) => {
  const mysql = new Sequelize('mysql://unused:unused@127.0.0.1/offline', { logging: false });
  t.after(() => mysql.close());
  const timeline = initD2cTimeline(mysql);
  const discover = createQueueDiscovery(timeline).candidates;
  const sql: string[] = [];
  mysql.query = (async (query: string) => {
    sql.push(query);
    if (sql.length === 1)
      return [
        { id: '9007199254740995', kind: 'stage' },
        { id: '9007199254740994', kind: 'message' },
      ];
    return [];
  }) as unknown as typeof mysql.query;
  await discover(20);
  await discover(20);
  assert.equal(sql.length, 3);
  assert.match(sql[0], /ORDER BY .*\x60id\x60 DESC LIMIT 256/i);
  assert.doesNotMatch(sql[0], /displayPayload|entryId|sdkItem/i);
  assert.match(sql[1], /\x60id\x60 IN \('?9007199254740995'?\)/i);
  assert.match(sql[1], /message_queue/);
  assert.doesNotMatch(sql[1], /9007199254740994|sdkItem|ORDER BY/i);
  assert.match(sql[2], /\x60id\x60 > '?9007199254740995'?.*ORDER BY .*\x60id\x60 ASC LIMIT 256/i);
  assert.doesNotMatch(sql[2], /displayPayload|entryId|sdkItem/i);
});

/** 独立维护主键和会话内序号，模拟多会话交错提交。 */
function fixture() {
  const { mysql, tables } = sessionStore();
  const timeline = mysql.models.D2cTimeline as typeof D2cTimeline;
  const discover = createQueueDiscovery(timeline).candidates;
  const add = (id: number, sessionId: string, status = 'queued', seq = 1) =>
    tables.D2cTimeline.push({
      id,
      sessionId,
      seq,
      kind: 'stage',
      displayPayload: { action: 'message_queue', status, queueId: 'q-' + sessionId },
    });
  return { timeline, discover, add, tables };
}

test('重启先发现最新消息，追新与历史分页并行，空页和稀疏主键不会漏掉旧消息', async () => {
  const { discover, add, tables } = fixture();
  add(1, 'old');
  for (let id = 2; id <= 600; id++) tables.D2cTimeline.push({ id, kind: 'text_delta' });
  add(50000, 'new', 'guidance_pending');
  assert.deepEqual([...(await discover(20))], ['new']);
  add(50001, 'new', 'delivered', 2);
  add(50002, 'fresh');
  assert.deepEqual([...(await discover(20))], ['fresh']);
  add(50003, 'fresh', 'deleted', 2);
  assert.deepEqual([...(await discover(20))], ['old']);
  assert.deepEqual([...(await discover(20))], ['old']);
});

test('小批量会轮转待重试消息，较小主键延迟提交可由周期回查发现', async (t) => {
  const { discover, add } = fixture();
  const clock = t.mock.method(Date, 'now', () => 100000);
  add(2, 'busy');
  assert.deepEqual([...(await discover(1))], ['busy']);
  add(1, 'late');
  add(3, 'new');
  const rounds = [...(await discover(1)), ...(await discover(1))];
  assert.deepEqual(rounds.sort(), ['busy', 'new']);
  clock.mock.mockImplementation(() => 161000);
  const recovered = await discover(20);
  assert.ok(new Set(recovered).has('late'));
});

test('读取候选时的数据库异常不会跳过已经翻过主键页的队列事件', async (t) => {
  const { discover, add, timeline } = fixture();
  add(1, 'first');
  const failure = t.mock.method(timeline, 'findOne', async () => {
    throw Error('retry');
  });
  await assert.rejects(discover(20), /retry/);
  failure.mock.restore();
  assert.deepEqual([...(await discover(20))], ['first']);
});
