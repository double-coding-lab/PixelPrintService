import assert from 'node:assert/strict';
import test from 'node:test';
import type { data } from '../web/src/workspace/api';
import { EditWorkspaceController, type EditCopy } from '../web/src/workspace/editWorkspaceState';

/** 最小真实契约响应，每个测试独立创建可变副本。 */
function copy(overrides: Partial<EditCopy> = {}): EditCopy {
  return {
    editId: 'edit-1',
    revision: 1,
    baseFileRevision: 10,
    files: [
      { path: 'src/App.tsx', content: 'original' },
      { path: 'src/app.scss', content: '.app {}' },
    ],
    entries: ['src/App.tsx'],
    entryPath: 'src/App.tsx',
    target: 'h5',
    expiresAt: '2099-01-01',
    preview: { status: 'idle' },
    ...overrides,
  };
}

/** 队列模拟请求，保留正文和 AbortSignal 以验证边界而非复制实现。 */
function server() {
  const calls: { path: string; init: RequestInit }[] = [];
  const replies: (() => Promise<unknown>)[] = [];
  const request = (async (path: string, init: RequestInit = {}) => {
    if (!path.includes('/edit') && !init.method) return { activeRunId: null };
    calls.push({ path, init });
    if (init.method === 'DELETE') return {};
    const reply = replies.shift();
    assert.ok(reply, `unexpected ${init.method ?? 'GET'} ${path}`);
    return reply();
  }) as typeof data;
  return { calls, replies, request };
}

/** 让串联的 async 请求和状态发布完成，不等待真实秒钟。 */
async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

test('H5 脚本保存后 120ms 查询，未完成时恢复 500ms 轮询', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const api = server();
  const building = () => copy({ revision: 2, preview: { status: 'building' } });
  api.replies.push(
    async () => copy(),
    async () => building(),
    async () => building(),
    async () => copy({ revision: 2, preview: { status: 'ready' } }),
  );
  const editor = new EditWorkspaceController('s', api.request);
  await editor.open();
  editor.changeFile('src/App.tsx', 'new script');
  await editor.save();
  for (const delay of [120, 500]) {
    const count = api.calls.length;
    t.mock.timers.tick(delay - 1);
    assert.equal(api.calls.length, count);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(api.calls.length, count + 1);
  }
  assert.equal(editor.getSnapshot().copy?.preview.status, 'ready');
  editor.dispose();
});
