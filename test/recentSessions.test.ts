import assert from 'node:assert/strict';
import test from 'node:test';
import {
  readRecentSessions,
  rememberSession,
  renameRecentSession,
  removeRecentSession,
} from '../web/src/workspace/recentSessionHistory';

/** 隔离本机浏览器数据，只验证记录持久化、身份和损坏缓存的边界。 */
test('recent history deduplicates, orders, limits, isolates accounts and projects metadata', (t) => {
  const values = new Map<string, string>();
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  let unavailable = false;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (unavailable) throw new Error('quota');
        values.set(key, value);
      },
    },
  });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  t.after(() => {
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
    if (priorWindow) Object.defineProperty(globalThis, 'window', priorWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  for (let i = 1; i <= 25; i++)
    rememberSession(
      'alice',
      {
        sessionId: `session-${i}`,
        workspaceId: 'work-a',
        name: `会话${i}`,
        target: 'h5',
        secret: 'DO_NOT_PERSIST',
      } as any,
      i,
    );
  const initial = readRecentSessions('alice');
  assert.equal(initial.length, 20);
  assert.equal(initial[0].sessionId, 'session-25');
  assert.equal(initial.at(-1)?.sessionId, 'session-6');
  rememberSession('alice', { ...initial.at(-1)!, name: '重新打开', workspaceId: 'moved-work' }, 30);
  assert.equal(readRecentSessions('alice')[0].workspaceId, 'moved-work');
  assert.equal(readRecentSessions('alice').length, 20);
  assert.doesNotMatch([...values.values()].join(''), /DO_NOT_PERSIST|secret/);
  assert.deepEqual(readRecentSessions('bob'), []);
  rememberSession('bob', initial[0], 31);
  const before = readRecentSessions('alice');
  renameRecentSession('alice', initial[0].sessionId, initial[0].workspaceId, '新标题');
  assert.deepEqual(
    readRecentSessions('alice'),
    before.map((row) =>
      row.sessionId === initial[0].sessionId ? { ...row, name: '新标题' } : row,
    ),
  );
  assert.equal(readRecentSessions('bob')[0].name, initial[0].name);
  removeRecentSession('alice');
  renameRecentSession('alice', initial[0].sessionId, initial[0].workspaceId, '清空后的标题');
  assert.deepEqual(readRecentSessions('alice'), []);
  assert.equal(readRecentSessions('bob').length, 1);
  removeRecentSession('bob', initial[0].sessionId);
  assert.deepEqual(readRecentSessions('bob'), []);
  values.set('pixelprint.recent-sessions.v1:broken', '{bad');
  assert.deepEqual(readRecentSessions('broken'), []);
  values.set(
    'pixelprint.recent-sessions.v1:unsafe',
    JSON.stringify([
      { ...initial[0], openedAt: Number.MAX_SAFE_INTEGER },
      { ...initial[0], sessionId: '../bad' },
    ]),
  );
  assert.deepEqual(readRecentSessions('unsafe'), []);
  unavailable = true;
  rememberSession('bob', initial[0], 32);
  assert.equal(readRecentSessions('bob').length, 1);
  removeRecentSession('bob');
  assert.deepEqual(readRecentSessions('bob'), []);
});
