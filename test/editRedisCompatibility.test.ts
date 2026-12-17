import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createClient } from 'redis';
import { createRedisEditStore, type EditRecord } from '../src/functions/d2c/edit/store';
import { cliAuthScripts } from '../src/hooks/http/cliAuth';

/** 在隔离 Unix socket 上验证真实旧版 Redis；不读取部署配置或连接线上服务。 */
test(
  'Redis 6.0 兼容：编辑索引、票据、并发保存与社区客户端授权',
  {
    skip: !process.env.OAUTH_TEST_REDIS_SERVER,
    timeout: 15000,
  },
  async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pp-edit-redis-'));
    const socket = path.join(directory, 'redis.sock');
    const server = spawn(
      process.env.OAUTH_TEST_REDIS_SERVER!,
      ['--port', '0', '--unixsocket', socket, '--save', '', '--appendonly', 'no'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const client = createClient({ socket: { path: socket, reconnectStrategy: false } });
    client.on('error', () => {});
    t.after(async () => {
      if (client.isOpen) await client.quit();
      if (server.exitCode === null) {
        const exited = once(server, 'exit');
        server.kill('SIGKILL');
        await exited;
      }
      await rm(directory, { recursive: true, force: true });
    });
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('local_redis_start_timeout')), 5000);
      const fail = (error: Error) => {
        clearTimeout(timeout);
        reject(error);
      };
      server.once('error', fail);
      server.once('exit', () => fail(new Error('local_redis_start_failed')));
      server.stdout.on('data', (chunk: Buffer) => {
        if (chunk.toString().includes('ready to accept connections')) {
          clearTimeout(timeout);
          resolve();
        }
      });
    });
    await client.connect();
    assert.match(await client.info('server'), /redis_version:6\.0\./);
    await assert.rejects(
      client.sendCommand(['SET', 'probe', 'value', 'PXAT', String(Date.now() + 10000)]),
      /syntax error/i,
    );
    const store = createRedisEditStore(client, 'compat-edit');

    await t.test('索引和票据按绝对时间到期，重复保存不续期，已过期写入清除旧值', async () => {
      const deadline = new Date(Date.now() + 60000).toISOString();
      await store.index('edit-a', 'session-a', deadline);
      assert.equal(await store.locate('edit-a'), 'session-a');
      const indexKey = (await client.keys('compat-edit:index:*'))[0];
      const ttl = await client.pTTL(indexKey);
      await store.index('edit-a', 'session-a', deadline);
      assert.ok((await client.pTTL(indexKey)) <= ttl);
      assert.ok(ttl > 0 && ttl <= 60000);
      const ticket = {
        editId: 'edit-a',
        sessionId: 'session-a',
        target: 'h5' as const,
        key: 'preview',
        expiresAt: deadline,
      };
      await store.ticket('ticket', ticket);
      assert.deepEqual(await store.readTicket('ticket'), ticket);
      const expired = new Date(Date.now() - 1000).toISOString();
      await store.index('edit-a', 'session-a', expired);
      await store.ticket('ticket', { ...ticket, expiresAt: expired });
      assert.equal(await store.locate('edit-a'), null);
      assert.equal(await store.readTicket('ticket'), null);
    });

    await t.test('编辑状态并发保存恰好一次，过期副本不能重建或覆盖', async () => {
      const record: EditRecord = {
        editId: 'edit-a',
        sessionId: 'session-a',
        ownerUserId: 'user-a',
        revision: 1,
        baseFileRevision: 1,
        files: [{ path: 'index.tsx', content: 'page' }],
        entries: ['index.tsx'],
        entryPath: 'index.tsx',
        target: 'h5',
        expiresAt: new Date(Date.now() + 60000).toISOString(),
        snapshot: [],
        configSnapshot: {},
        preview: { status: 'idle' },
      };
      const big = {
        ...record,
        sessionId: 'large',
        files: [{ path: 'App.tsx', content: '中文🍃'.repeat(4000) }],
      };
      const ready = { ...big, preview: { status: 'ready' as const, key: 'a'.repeat(64) } };
      assert.ok(await store.cas('large', null, big));
      assert.ok(await store.cas('large', big, ready));
      assert.deepEqual(await store.load('large'), ready);
      assert.equal(await store.cas('large', big, ready), false);
      assert.ok(await store.cas('large', ready, null));
      assert.equal(await store.cas('session-a', null, record), true);
      const attempts = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          store.cas('session-a', record, { ...record, revision: i + 2 }),
        ),
      );
      assert.equal(attempts.filter(Boolean).length, 1);
      const saved = (await store.load('session-a'))!;
      assert.equal(
        await store.cas('session-a', saved, {
          ...saved,
          expiresAt: new Date(Date.now() - 1000).toISOString(),
        }),
        false,
      );
      assert.equal(await store.cas('session-a', saved, null), true);
      assert.equal(await store.cas('session-a', saved, record), false);
    });

    await t.test('社区授权保留原 TTL，并发确认与领取各成功一次', async () => {
      const request = 'pixelprint:{cli-auth}:request:probe';
      const poll = 'pixelprint:{cli-auth}:poll:probe';
      const nonce = 'pixelprint:{cli-auth}:nonce:probe';
      await client.eval(cliAuthScripts.start, {
        keys: [request, poll],
        arguments: [JSON.stringify({ status: 'pending', challenge: 'challenge' }), 'request-id'],
      });
      await client.set(nonce, 'browser', { EX: 300 });
      const before = await client.pTTL(request);
      const approvals = await Promise.all(
        Array.from({ length: 8 }, () =>
          client.eval(cliAuthScripts.approve, {
            keys: [request, nonce],
            arguments: ['browser', JSON.stringify({ id: 'user-a' })],
          }),
        ),
      );
      assert.equal(approvals.filter((v) => Number(v) === 1).length, 1);
      assert.ok((await client.pTTL(request)) <= before);
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          client.eval(cliAuthScripts.poll, {
            keys: [poll, request],
            arguments: ['request-id', 'challenge'],
          }),
        ),
      );
      const statuses = results.map((value) => JSON.parse(String(value)).status);
      assert.equal(statuses.filter((value) => value === 'ok').length, 1);
      assert.equal(statuses.filter((value) => value === 'invalid').length, 7);
    });
  },
);
