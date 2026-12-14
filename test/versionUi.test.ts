import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as VersionUi from '../web/src/workspace/VersionsPanel';
import type { VersionMetadata, VersionSaveRequest } from '../web/src/workspace/types';
import { FIRST_GENERATION_REQUEST_ID } from '../src/functions/d2c/version/firstGeneration';

/** 内存编译真实组件，CSS 不参与 Node 测试；共享已安装 React/Antd，不启动服务。 */
const compiled = await build({
  entryPoints: [fileURLToPath(new URL('../web/src/workspace/VersionsPanel.tsx', import.meta.url))],
  bundle: true,
  write: false,
  outfile: join(tmpdir(), `pixelprint-version-ui-${process.pid}-${randomUUID()}.mjs`),
  platform: 'node',
  format: 'esm',
  jsx: 'automatic',
  loader: { '.css': 'empty' },
  plugins: [
    {
      name: 'shared-packages',
      setup(builder) {
        builder.onResolve({ filter: /^(react(?:\/.*)?|react-dom(?:\/.*)?|antd)$/ }, ({ path }) => ({
          path: import.meta.resolve(path),
          external: true,
        }));
      },
    },
  ],
});
const ui = (await import(
  `data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`
)) as typeof VersionUi;

/** 创建状态测试所用元数据，与生产 API 共用类型。 */
function version(status: VersionMetadata['status']): VersionMetadata {
  return {
    versionId: 'version/1',
    clientRequestId: 'original-request',
    name: '未通过检查的草稿',
    status,
    target: 'h5',
    sourceFileRevision: 7,
    validationSummary: { status: 'failed' },
    createdAt: '2026-11-02T01:00:00.000Z',
    error: status === 'failed' ? { message: '对象上传失败' } : null,
  };
}

test('Node 原生导入组件不触发 CSS 模块加载', async () => {
  const componentPath = '../web/src/workspace/VersionsPanel.tsx';
  const { default: VersionsPanel } = await import(componentPath);
  assert.equal(typeof VersionsPanel, 'function');
});

test('实际版本行只为 ready 生成 ZIP 链接，保存状态独立于检查结果', () => {
  for (const status of ['saving', 'failed', 'ready'] as const) {
    const html = renderToStaticMarkup(
      createElement(ui.VersionEntry, {
        sessionId: 'session/1',
        version: version(status),
        disabled: false,
        retry: () => assert.fail('SSR 不应发起请求'),
      }),
    );
    assert.match(html, /规则检查：未通过/);
    assert.doesNotMatch(html, /规则检查：通过/);
    assert.equal(html.includes('下载 ZIP'), status === 'ready');
    assert.equal(html.includes('href='), status === 'ready');
    if (status === 'ready') {
      assert.match(
        html,
        /href="\/api\/d2c\/sessions\/session%2F1\/versions\/version%2F1\/archive"/,
      );
    } else {
      assert.match(html, /重\s*试/);
    }
    if (status === 'failed') assert.match(html, /对象上传失败/);
  }
});

test('列表重试使用原 ID、名称和快照修订；缺少原 ID 时禁用重试', () => {
  assert.deepEqual(ui.versionRetryRequest(version('failed')), {
    clientRequestId: 'original-request',
    name: '未通过检查的草稿',
    baseFileRevision: 7,
  });
  const missing = { ...version('saving'), clientRequestId: undefined };
  assert.equal(ui.versionRetryRequest(missing), null);
  const html = renderToStaticMarkup(
    createElement(ui.VersionEntry, {
      sessionId: 's',
      version: missing,
      disabled: false,
      retry: () => assert.fail('缺少原 ID 不得发起重试'),
    }),
  );
  assert.match(html, /disabled=""/);
  assert.match(html, /缺少原请求编号/);
});

test('空、过期、未知检查状态均不会被推断为通过', () => {
  for (const summary of [null, {}, { status: 'stale' }, { status: 'success' }]) {
    assert.doesNotMatch(ui.versionValidationLabel(summary), /：通过/);
  }
  assert.equal(ui.versionValidationLabel({ status: 'passed' }), '规则检查：通过');
});

test('真实请求封装：在途去重，网络失败原参数重试，409 后允许重新选择修订', async () => {
  const originalFetch = globalThis.fetch;
  const calls: { path: string; init?: RequestInit }[] = [];
  let finish!: (value: Response) => void;
  let fail!: (reason: Error) => void;
  globalThis.fetch = (async (path, init) => {
    calls.push({ path: String(path), init });
    return new Promise<Response>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
  }) as typeof fetch;
  const request: VersionSaveRequest = { clientRequestId: 'one', name: '初稿', baseFileRevision: 7 };
  try {
    const first = ui.startVersionSave('dedupe', request);
    const second = ui.startVersionSave('dedupe', { ...request, name: '不能替换原参数' });
    assert.equal(first.promise, second.promise);
    assert.equal(calls.length, 1);
    assert.throws(() => ui.startVersionSave('dedupe', { ...request, clientRequestId: 'two' }));
    const rejected = assert.rejects(first.promise!, /网络断开/);
    fail(new Error('网络断开'));
    await rejected;
    const retried = ui.startVersionSave('dedupe', { ...request, baseFileRevision: 99 });
    assert.equal(calls.length, 2);
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), request);
    assert.equal(calls[1].init?.body, calls[0].init?.body);
    assert.equal(calls[1].init?.credentials, 'same-origin');
    assert.equal(new Headers(calls[1].init?.headers).get('X-Requested-With'), 'PixelPrint');
    finish(Response.json({ success: true, data: version('ready') }));
    assert.equal((await retried.promise)?.status, 'ready');

    const conflict = ui.startVersionSave('dedupe', { ...request, clientRequestId: 'two' });
    const conflicted = assert.rejects(conflict.promise!, /修订冲突/);
    finish(Response.json({ success: false, resultMessage: '修订冲突' }, { status: 409 }));
    await conflicted;
    const fresh = ui.startVersionSave('dedupe', {
      ...request,
      clientRequestId: 'three',
      baseFileRevision: 8,
    });
    assert.equal(JSON.parse(String(calls.at(-1)?.init?.body)).baseFileRevision, 8);
    finish(Response.json({ success: true, data: version('saving') }));
    await fresh.promise;
  } finally {
    globalThis.fetch = originalFetch;
  }
});

for (const status of [400, 401, 403, 404, 409, 413, 422]) {
  test(`明确拒绝 ${status} 后释放 pending，允许修改参数重新暂存`, async () => {
    const originalFetch = globalThis.fetch;
    const bodies: VersionSaveRequest[] = [];
    globalThis.fetch = (async (_path, init) => {
      bodies.push(JSON.parse(String(init?.body)) as VersionSaveRequest);
      return bodies.length === 1
        ? Response.json({ success: false, resultMessage: 'NO_SOURCE_FILES / invalid' }, { status })
        : Response.json({ success: true, data: version('ready') });
    }) as typeof fetch;
    const sessionId = `rejected-${status}`;
    const original = { clientRequestId: 'rejected', name: '无源码草稿', baseFileRevision: 0 };
    const corrected = { clientRequestId: 'corrected', name: '修正草稿', baseFileRevision: 1 };
    try {
      const rejected = ui.startVersionSave(sessionId, original);
      await assert.rejects(rejected.promise!, { status });
      const fresh = ui.startVersionSave(sessionId, corrected);
      assert.equal((await fresh.promise)?.status, 'ready');
      assert.deepEqual(bodies, [original, corrected]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
}

test('503 结果不确定时保留 pending，禁止新请求且沿用原始参数重试', async () => {
  const originalFetch = globalThis.fetch;
  const bodies: VersionSaveRequest[] = [];
  globalThis.fetch = (async (_path, init) => {
    bodies.push(JSON.parse(String(init?.body)) as VersionSaveRequest);
    return bodies.length === 1
      ? Response.json({ success: false, resultMessage: '服务暂时不可用' }, { status: 503 })
      : Response.json({ success: true, data: version('ready') });
  }) as typeof fetch;
  const original = { clientRequestId: 'uncertain', name: '原始草稿', baseFileRevision: 7 };
  try {
    const failed = ui.startVersionSave('service-unavailable', original);
    await assert.rejects(failed.promise!, { status: 503 });
    assert.throws(() =>
      ui.startVersionSave('service-unavailable', { ...original, clientRequestId: 'new-request' }),
    );
    assert.equal(bodies.length, 1);
    const retry = ui.startVersionSave('service-unavailable', {
      ...original,
      name: '不得替换名称',
      baseFileRevision: 99,
    });
    await retry.promise;
    assert.deepEqual(bodies, [original, original]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('版本完成事件复用时间线订阅并显示中文状态，不误标文件变更或模型状态', async () => {
  const { timelineEventKinds, describeEvent } = await import('../web/src/workspace/timeline');
  assert.ok(timelineEventKinds.includes('version_changed'));
  for (const [status, label] of [
    ['ready', '暂存完成'],
    ['failed', '暂存失败'],
  ] as const) {
    const event = {
      seq: 42,
      sessionId: 'session-a',
      kind: 'version_changed',
      data: { status, name: '草稿' },
    };
    assert.match(
      describeEvent(event as Parameters<typeof describeEvent>[0]),
      new RegExp(`版本${label}：草稿`),
    );
  }
});

test('空名请求从版本浮层入口保留原参数重试', async () => {
  const originalFetch = globalThis.fetch;
  const bodies: VersionSaveRequest[] = [];
  let finish!: (response: Response) => void;
  globalThis.fetch = (async (_path, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    if (bodies.length === 1) throw new Error('网络断开');
    return new Promise<Response>((resolve) => {
      finish = resolve;
    });
  }) as typeof fetch;
  const request = { clientRequestId: 'empty-name', name: '', baseFileRevision: 7 };
  try {
    await assert.rejects(ui.startVersionSave('unnamed-ui', request).promise!, /网络断开/);
    const html = renderToStaticMarkup(
      createElement(ui.default, {
        sessionId: 'unnamed-ui',
      }),
    );
    assert.match(html, /aria-label="查看会话版本"/);
    const retried = ui.startVersionSave('unnamed-ui', { ...request, name: '不得替换' });
    assert.deepEqual(bodies, [request, request]);
    finish(Response.json({ success: true, data: { ...version('saving'), name: '会话 · r7' } }));
    assert.equal((await retried.promise)?.name, '会话 · r7');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('暂存入口不依赖文件列表加载或AI执行状态', () => {
  const html = renderToStaticMarkup(createElement(ui.default, { sessionId: 'active-session' }));
  const button = [...html.matchAll(/<button\b[^>]*>.*?<\/button>/gs)]
    .map(([value]) => value)
    .find((value) => value.includes('查看会话版本'));
  assert.ok(button);
  assert.doesNotMatch(button, /disabled=/);
});

test('未指定基础修订的请求结果未知时，重试继续使用原请求而非当前新文件', async () => {
  const originalFetch = globalThis.fetch;
  const bodies: VersionSaveRequest[] = [];
  globalThis.fetch = (async (_path, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    if (bodies.length === 1) throw new Error('断开');
    return Response.json({ success: true, data: version('saving') });
  }) as typeof fetch;
  const request = { clientRequestId: 'latest-ui-snapshot', name: '' };
  try {
    await assert.rejects(ui.startVersionSave('latest-ui', request).promise!, /断开/);
    await ui.startVersionSave('latest-ui', { ...request, baseFileRevision: 99 }).promise;
    assert.deepEqual(bodies, [request, request]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('首次版本无法冻结时说明手动暂存入口', () => {
  const failed = {
    ...version('failed'),
    error: { message: '产物超出版本包限额', retryable: false },
  };
  assert.equal(ui.versionRetryRequest(failed), null);
  const html = renderToStaticMarkup(
    createElement(ui.VersionEntry, {
      sessionId: 's',
      version: failed,
      disabled: false,
      retry: () => assert.fail(),
    }),
  );
  assert.match(html, /产物超出版本包限额/);
  assert.match(html, /手动暂存当前修订/);
  assert.doesNotMatch(html, /重试|缺少原请求编号/);
});

test('版本运行截图不使用设计稿兜底，失败与pending不渲染图片', () => {
  for (const captureStatus of ['pending', 'failed'] as const) {
    const html = renderToStaticMarkup(
      createElement(ui.VersionRuntimeCover, {
        version: { ...version('ready'), captureStatus, coverUrl: '/must-not-show.png' },
      }),
    );
    assert.doesNotMatch(html, /<img/);
    assert.match(html, captureStatus === 'pending' ? /正在生成运行截图/ : /运行截图未能生成/);
  }
  const missing = renderToStaticMarkup(
    createElement(ui.VersionRuntimeCover, { version: version('ready') }),
  );
  assert.match(missing, /暂无运行截图/);
  const unsafe = renderToStaticMarkup(
    createElement(ui.VersionRuntimeCover, {
      version: { ...version('ready'), captureStatus: 'ready', coverUrl: 'javascript:alert(1)' },
    }),
  );
  assert.doesNotMatch(unsafe, /<img|javascript:/);
  const ready = renderToStaticMarkup(
    createElement(ui.VersionRuntimeCover, {
      version: { ...version('ready'), captureStatus: 'ready', coverUrl: '/runtime.png' },
    }),
  );
  assert.match(ready, /src="\/runtime.png"/);
  assert.match(ready, /运行截图/);
});

test('暂存失败不显示截图等待，缺图归档仍提供下载', () => {
  const failed = renderToStaticMarkup(
    createElement(ui.VersionEntry, {
      sessionId: 's',
      version: {
        ...version('failed'),
        captureStatus: 'pending',
        error: { message: '冻结资源读取失败，请重试', errorId: 'diagnostic-id' },
      },
      disabled: false,
      retry: () => {},
    }),
  );
  assert.match(failed, /冻结资源读取失败/);
  assert.match(failed, /排查编号.*diagnostic-id/);
  assert.doesNotMatch(failed, /正在生成运行截图|class="version-runtime-cover"/);

  const partial = renderToStaticMarkup(
    createElement(ui.VersionEntry, {
      sessionId: 's',
      version: { ...version('ready'), archiveMissingImages: 2 },
      disabled: false,
      retry: () => {},
    }),
  );
  assert.doesNotMatch(partial, /ZIP 缺少|已丢失的图片/);
  assert.match(partial, /下载 ZIP/);
});

test('保留期限来自服务端，永久/滑动截止时间和未知值分别显示', () => {
  const now = Date.parse('2026-12-10T00:00:00Z');
  assert.equal(
    ui.versionRetentionLabel(
      { ...version('ready'), retention: { permanent: true, expiresAt: null, lastUsedAt: null } },
      now,
    ),
    '永久保留',
  );
  assert.match(
    ui.versionRetentionLabel(
      {
        ...version('ready'),
        retention: {
          permanent: false,
          expiresAt: Date.parse('2026-12-11T00:00:00Z'),
          lastUsedAt: null,
        },
      },
      now,
    ),
    /过期$/,
  );
  assert.equal(ui.versionRetentionLabel(version('ready'), now), '保留期限待确认');
  assert.equal(
    ui.versionUnavailable(
      {
        ...version('ready'),
        retention: {
          permanent: false,
          expiresAt: Date.parse('2026-12-10T00:00:00Z'),
          lastUsedAt: null,
        },
      },
      now,
    ),
    true,
  );
  assert.equal(
    ui.versionUnavailable(
      {
        ...version('ready'),
        retention: {
          permanent: true,
          expiresAt: Date.parse('2026-12-09T00:00:00Z'),
          lastUsedAt: null,
        },
      },
      now,
    ),
    false,
  );
});

test('过期或删除记录不允许下载/重试，不加载截图，旧ready状态不绕过清理标记', () => {
  for (const status of ['ready', 'saving', 'failed'] as const) {
    for (const cleaned of [
      { retention: { permanent: false, expiresAt: 0, lastUsedAt: null } },
      { error: { message: '已清理', reason: 'VERSION_EXPIRED' } },
      { error: { message: '已删除', reason: 'VERSION_DELETED' } },
    ]) {
      const expired = {
        ...version(status),
        coverUrl: '/old.png',
        captureStatus: 'ready' as const,
        ...cleaned,
      };
      assert.equal(ui.versionRetryRequest(expired), null);
      const html = renderToStaticMarkup(
        createElement(ui.VersionEntry, {
          sessionId: 's',
          version: expired,
          disabled: false,
          retry: () => assert.fail(),
        }),
      );
      assert.match(html, /历史已清理/);
      assert.doesNotMatch(html, /href=|<img|缺少原请求编号/);
      assert.match(html, /disabled=""/);
    }
  }
});

test('保留期按epoch毫秒处理，真实日期与空字段不做字符串解析', () => {
  const now = Date.parse('2026-12-10T00:00:00Z');
  const future = Date.parse('2026-12-11T12:34:00Z');
  const row = {
    ...version('ready'),
    retention: { permanent: false, expiresAt: future, lastUsedAt: now },
  };
  assert.equal(ui.versionUnavailable(row, now), false);
  assert.doesNotMatch(ui.versionRetentionLabel(row, now), /1970|待确认|已清理/);
  assert.match(ui.versionRetentionLabel(row, now), /12月11日/);
  assert.equal(ui.versionUnavailable(row, future), true);
  assert.equal(
    ui.versionRetentionLabel(
      { ...row, retention: { permanent: false, expiresAt: null, lastUsedAt: null } },
      now,
    ),
    '保留期限待确认',
  );
  const manual = {
    ...row,
    clientRequestId: 'manual',
    retention: { permanent: true, expiresAt: null, lastUsedAt: now },
  };
  const first = { ...manual, clientRequestId: FIRST_GENERATION_REQUEST_ID };
  for (const permanent of [manual, first])
    assert.equal(ui.versionRetentionLabel(permanent, future + 86400000), '永久保留');
});
