import assert from 'node:assert/strict';
import test from 'node:test';
import { watchSessionPreview, type SessionPreviewState } from '../web/src/workspace/sessionPreview';
import type { data } from '../web/src/workspace/api';

/** 固定同入口修订，独立控制请求返回顺序。 */
function state(status: string, revision = 1): SessionPreviewState {
  return {
    current: {
      previewId: `p${revision}`,
      status,
      target: 'h5',
      entryPath: 'App.tsx',
      fileRevision: revision,
    },
    lastReady: null,
    entries: ['App.tsx'],
    fileRevision: revision,
  };
}

/** 清空异步 continuation，不依赖真实轮询间隔。 */
async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

/** 调度器只执行显式推进的下一项，网络响应保持独立。 */
function fixture() {
  const jobs = new Map<number, () => void>();
  const pending: { signal: AbortSignal; resolve: (value: SessionPreviewState) => void }[] = [];
  const seen: SessionPreviewState[] = [];
  let sequence = 0;
  const watch = watchSessionPreview({
    sessionId: 'source',
    entryPath: 'App.tsx',
    schedule: ((run: () => void) => {
      jobs.set(++sequence, run);
      return sequence;
    }) as unknown as typeof setTimeout,
    unschedule: ((key: number) => jobs.delete(key)) as unknown as typeof clearTimeout,
    request: ((_path, init) =>
      new Promise<SessionPreviewState>((resolve) =>
        pending.push({ signal: init!.signal!, resolve }),
      )) as typeof data,
    onState: (value) => seen.push(value),
    onError: (error) => assert.equal(error, ''),
  });
  return {
    watch,
    pending,
    seen,
    jobs,
    next: () => {
      const [key, run] = [...jobs][0];
      jobs.delete(key);
      run();
    },
  };
}

test('连续构建通知合并为后续GET，不取消正在返回的ready响应', async () => {
  const f = fixture();
  try {
    f.watch.refresh();
    f.watch.refresh();
    f.watch.refresh();
    assert.equal(f.pending.length, 1, '连续通知不能反复取消慢请求');
    assert.equal(f.pending[0].signal.aborted, false);
    f.pending[0].resolve(state('building'));
    await flush();
    assert.equal(f.pending.length, 2, '构建期间通知在当前请求结束后补查');
    f.pending[1].resolve(state('ready'));
    await flush();
    assert.equal(f.seen.at(-1)?.current?.status, 'ready');
    assert.equal(f.jobs.size, 0);
  } finally {
    f.watch.dispose();
  }
});

test('ensure期间到达的完成通知在POST结束后补查，不丢失、不等待手动刷新', async () => {
  const f = fixture();
  try {
    f.watch.ensure();
    f.next();
    f.pending[0].resolve(state('queued'));
    await flush();
    f.watch.refresh();
    f.pending[1].resolve(state('building'));
    await flush();
    assert.equal(f.pending.length, 3, 'ensure不能吞掉完成通知');
    f.pending[2].resolve(state('ready'));
    await flush();
    assert.equal(f.seen.at(-1)?.current?.status, 'ready');
    assert.equal(f.jobs.size, 0);
  } finally {
    f.watch.dispose();
  }
});

test('新文件ensure仍取消旧GET，旧回包和排队通知不能覆盖最新修订', async () => {
  const f = fixture();
  try {
    f.watch.refresh();
    f.watch.refresh();
    f.watch.ensure();
    assert.equal(f.pending[0].signal.aborted, true);
    f.next();
    f.pending.at(-1)!.resolve(state('ready', 3));
    await flush();
    f.pending[0].resolve(state('ready', 1));
    await flush();
    assert.deepEqual(
      f.seen.map((value) => value.fileRevision),
      [3],
    );
    assert.equal(f.jobs.size, 0);
  } finally {
    f.watch.dispose();
  }
});
