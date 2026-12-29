import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import {
  compilerScope,
  createSharedCompiler,
  type SessionCompiler,
} from '../src/functions/d2c/preview/sharedCompiler';
import { createWarmPreviewRunner } from '../src/functions/d2c/preview/warmRunner';

function input(
  source = 'first',
  signal = new AbortController().signal,
): Parameters<SessionCompiler>[1] {
  return {
    target: 'h5',
    entryPath: 'App.tsx',
    unit: { outputBase: 750, outputUnit: 'vw' },
    signal,
    files: [
      { path: 'App.tsx', content: Buffer.from(source) },
      { path: 'other.tsx', content: Buffer.from('other') },
      { path: 'a.png', content: Buffer.from('asset') },
    ],
  };
}
function output() {
  return [{ path: 'index.html', mimeType: 'text/html', content: Buffer.from('original') }];
}

test('相同输入按路径合并，返回独立产物，权限、会话、配置、入口和实际字节决定命中', async () => {
  const lanes: string[] = [];
  const run = createSharedCompiler(async (key) => {
    lanes.push(key);
    return output();
  });
  const config = { hash: 'config', resourceRevisionId: 'resources' };
  const limits = { uploadBytes: 10000, filesPerSession: 10, textFileBytes: 2000 };
  const scope = compilerScope('a', 's', config, limits);
  const joined = {},
    cached = {};
  const same = input();
  same.files.reverse();
  const [a, b] = await Promise.all([run(scope, input()), run(scope, same, joined)]);
  a[0].content.fill(0);
  assert.deepEqual(b, output());
  assert.deepEqual(await run(scope, input(), cached), output());
  assert.deepEqual(joined, { joinedBuild: 1 });
  assert.deepEqual(cached, { sharedCacheHit: 1 });
  await run(scope, input('changed'));
  const image = input();
  image.files[2].content = Buffer.from('other');
  await run(scope, image);
  assert.equal(lanes.length, 3);
  assert.equal(new Set(lanes).size, 1);
  await run(scope, { ...input(), entryPath: 'other.tsx' });
  await run(scope, { ...input(), target: 'rn' });
  await run(scope, { ...input(), unit: { outputBase: 375, outputUnit: 'vw' } });
  await run(compilerScope('b', 's', config, limits), input());
  await run(compilerScope('a', 't', config, limits), input());
  await run(compilerScope('a', 's', { ...config, hash: 'new' }, limits), input());
  await run(compilerScope('a', 's', config, { ...limits, filesPerSession: 9 }), input());
  assert.equal(new Set(lanes).size, 8);
  const invalid = input();
  invalid.files.push({ path: 'package.json', content: Buffer.from('{}') });
  await assert.rejects(run(scope, invalid), { reason: 'PREVIEW_INVALID_INPUT' });
});

test('单个窗口取消不影响另一个，最后一人离开才取消，旧任务晚到不能污染新任务', async () => {
  const pending: { signal: AbortSignal; finish: (files: ReturnType<typeof output>) => void }[] = [];
  const run = createSharedCompiler(
    (_key, request) =>
      new Promise((resolve) => {
        pending.push({ signal: request.signal, finish: resolve });
      }),
  );
  const a = new AbortController(),
    b = new AbortController();
  const first = run('s', input('first', a.signal));
  const second = run('s', input('first', b.signal));
  a.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(pending[0].signal.aborted, false);
  pending[0].finish(output());
  assert.deepEqual(await second, output());
  const old = run('s', input('next', b.signal));
  b.abort();
  await assert.rejects(old, { name: 'AbortError' });
  assert.equal(pending[1].signal.aborted, true);
  const next = run('s', input('next'));
  pending[1].finish(output());
  const updated = output();
  updated[0].content = Buffer.from('updated');
  pending[2].finish(updated);
  assert.deepEqual(await next, updated);
  assert.deepEqual(await run('s', input('next')), updated);
  assert.equal(pending.length, 3);
});

test('失败和未完成产物不缓存', async () => {
  let calls = 0;
  const run = createSharedCompiler(async () => {
    if (++calls === 1) throw new Error('failed');
    return calls === 2 ? [] : output();
  });
  await assert.rejects(run('s', input()), /failed/);
  assert.deepEqual(await run('s', input()), []);
  assert.deepEqual(await run('s', input()), output());
  assert.equal(calls, 3);
});

test(
  '本地 Vite 对 H5 和 RN 的首轮并发请求只编译一次，源码变化继续使用同一实例',
  { timeout: 90000 },
  async (t) => {
    if (!existsSync('preview-template/node_modules/vite'))
      return t.skip('run npm run prepare:preview first');
    const warm = createWarmPreviewRunner();
    t.after(() => warm.close());
    const calls: string[] = [];
    const run = createSharedCompiler((key, request) => {
      calls.push(key);
      return warm.run(key, request);
    });
    for (const target of ['h5', 'rn'] as const) {
      const make = (value: string) => ({
        ...input(),
        target,
        files: [
          {
            path: 'App.tsx',
            content: Buffer.from(
              target === 'h5'
                ? `export default () => <div>${value}</div>`
                : `import {Text} from 'react-native'; export default () => <Text>${value}</Text>`,
            ),
          },
        ],
      });
      const [a, b] = await Promise.all([
        run('scope', make('before_change')),
        run('scope', make('before_change')),
      ]);
      assert.ok(a.some((file) => file.path === 'index.html'));
      assert.deepEqual(a, b);
      const next = await run('scope', make('after_change'));
      assert.ok(next.some((file) => file.content.includes('after_change')));
      assert.ok(!next.some((file) => file.content.includes('before_change')));
      assert.equal(calls.at(-1), calls.at(-2));
      assert.equal(warm.lastIncremental, true);
    }
    assert.equal(calls.length, 4);
    assert.notEqual(calls[0], calls[2]);
  },
);
