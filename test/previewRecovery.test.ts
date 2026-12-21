import assert from 'node:assert/strict';
import test from 'node:test';
import type { data } from '../web/src/workspace/api';
import { EditWorkspaceController, type EditCopy } from '../web/src/workspace/editWorkspaceState';
import { watchSessionPreview } from '../web/src/workspace/sessionPreview';
import { PREVIEW_BUILD_MS, PREVIEW_LOAD_MS } from '../web/src/workspace/previewRecovery';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function draft(token?: string): EditCopy {
  return {
    editId: 'a',
    revision: 3,
    baseFileRevision: 1,
    target: 'h5',
    files: [{ path: 'App.tsx', content: 'saved' }],
    entries: ['App.tsx', 'Other.tsx'],
    entryPath: 'App.tsx',
    expiresAt: new Date(Date.now() + 7200000).toISOString(),
    preview: token
      ? {
          status: 'ready',
          url: '/H5_Preview/edit-a/' + token + '/index.html',
          expiresAt: new Date(Date.now() + 300000).toISOString(),
        }
      : { status: 'building' },
  };
}

test('编辑票据到期前续签，缓存丢失和 503 后自动恢复，保留正文、基线与未保存入口', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const calls: string[] = [];
  const editor = new EditWorkspaceController('s', (async (_path, init) => {
    calls.push(init?.method ?? 'GET');
    if (calls.length === 1) return draft('old');
    if (calls.length === 2) return draft();
    if (calls.length === 3) throw Object.assign(new Error('busy'), { status: 503 });
    return draft('new');
  }) as typeof data);
  await editor.open();
  editor.changeFile('App.tsx', 'unsaved');
  editor.changeEntry('Other.tsx');
  t.mock.timers.tick(239999);
  assert.equal(calls.length, 1);
  for (const ms of [1, 500, 1000]) {
    t.mock.timers.tick(ms);
    await flush();
  }
  const state = editor.getSnapshot();
  assert.deepEqual(calls, ['POST', 'GET', 'GET', 'GET']);
  assert.equal(state.files[0].content, 'unsaved');
  assert.equal(state.originalFiles?.[0].content, 'saved');
  assert.equal(state.entryPath, 'Other.tsx');
  assert.equal(state.copy?.entryPath, 'App.tsx');
  assert.equal(state.copy?.preview.url, draft('new').preview.url);
  assert.ok(!state.previewError);
  editor.dispose();
  t.mock.timers.tick(300000);
  assert.equal(calls.length, 5);
});

test('查询挂起和页面加载超时均有限重试，手动恢复只读当前编辑副本', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  let reads = 0;
  const editor = new EditWorkspaceController('s', (async (_path, init) => {
    if (init?.method === 'POST') return draft();
    if (++reads <= 3)
      return new Promise((_resolve, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new Error('abort'))),
      );
    return draft(String(reads));
  }) as typeof data);
  await editor.open();
  editor.changeFile('App.tsx', 'keep');
  for (const delay of [500, 1000, 2000]) {
    t.mock.timers.tick(delay);
    t.mock.timers.tick(PREVIEW_LOAD_MS);
    await flush();
  }
  assert.match(editor.getSnapshot().previewError!, /超时/);
  editor.retryPreview();
  t.mock.timers.tick(0);
  await flush();
  for (let n = 0; n < 3; n++) {
    editor.retryPreview(editor.getSnapshot().copy!.preview.url);
    t.mock.timers.tick(0);
    await flush();
  }
  assert.equal(reads, 6);
  assert.match(editor.getSnapshot().previewError!, /页面加载超时/);
  assert.equal(editor.getSnapshot().files[0].content, 'keep');
  editor.dispose();
});

test('会话构建中切换实例后补发一次重建，网络抖动与密集通知不重复创建', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const calls: string[] = [];
  const errors: string[] = [];
  const states: string[] = [];
  const watcher = watchSessionPreview({
    sessionId: 's',
    entryPath: 'App.tsx',
    onState: (state) => states.push(state.current!.status),
    onError: (error) => {
      if (error) errors.push(error);
    },
    request: (async (_path, init) => {
      calls.push(init?.method ?? 'GET');
      if (calls.length === 2) throw new TypeError('offline');
      const status = calls.length === 1 ? 'building' : calls.length < 6 ? 'queued' : 'ready';
      return {
        current: {
          previewId: 'p',
          fileRevision: 1,
          entryPath: 'App.tsx',
          target: 'h5',
          status,
          localRebuildRequired: status === 'queued',
        },
        lastReady: null,
        entries: ['App.tsx'],
        fileRevision: 1,
      };
    }) as typeof data,
  });
  watcher.refresh();
  await flush();
  for (const ms of [5000, 1000, 5000, 5000, 5000]) {
    t.mock.timers.tick(ms);
    await flush();
  }
  assert.deepEqual(calls, ['GET', 'GET', 'GET', 'POST', 'GET', 'GET']);
  assert.equal(states.at(-1), 'ready');
  assert.deepEqual(errors, []);
  watcher.dispose();
});

test('持续 building 有等待上限，保留代码并允许再次读取', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const editor = new EditWorkspaceController('s', (async () => draft()) as typeof data);
  await editor.open();
  editor.changeFile('App.tsx', 'keep');
  t.mock.timers.tick(PREVIEW_BUILD_MS);
  await flush();
  assert.match(editor.getSnapshot().previewError!, /构建等待超时/);
  assert.equal(editor.getSnapshot().files[0].content, 'keep');
  editor.retryPreview();
  assert.equal(editor.getSnapshot().recovering, true);
  editor.dispose();
});

test('副本已过期或被其他窗口更新时停止自动请求，不覆盖本地修改', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  for (const expired of [true, false]) {
    let reads = 0;
    const editor = new EditWorkspaceController('s', (async (_path, init) => {
      if (init?.method === 'POST') return draft();
      reads++;
      if (expired) throw Object.assign(new Error('编辑副本已过期'), { status: 404 });
      return { ...draft('stale'), revision: 4 };
    }) as typeof data);
    await editor.open();
    editor.changeFile('App.tsx', 'keep');
    t.mock.timers.tick(500);
    await flush();
    t.mock.timers.tick(300000);
    await flush();
    assert.equal(reads, 1);
    assert.equal(editor.getSnapshot().files[0].content, 'keep');
    assert.equal(editor.getSnapshot().copy?.revision, 3);
    assert.match(editor.getSnapshot().previewError!, expired ? /已过期/ : /已变更/);
    editor.dispose();
  }
});
