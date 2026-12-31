import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createPreviewInspection } from '../src/functions/d2c/preview/inspection';
import type { PreviewService } from '../src/functions/d2c/preview/service';
import { PreviewCaptureError } from '../src/functions/d2c/preview/capture';

/** 固定已就绪修订；构建器替身不能写数据库、上传文件或伪造真实浏览器验收。 */
function service(status = 'ready') {
  const row = {
    previewId: 'preview-one',
    target: 'h5',
    entryPath: 'pages/page/index.tsx',
    fileRevision: 3,
    status,
    error: status === 'failed' ? { code: 'SYNTAX_ERROR', message: '语法错误' } : null,
  };
  return {
    createSession: async () => ({
      current: row,
      lastReady: null,
      entries: [row.entryPath],
      fileRevision: 3,
    }),
    get: async () => row,
    captureInputs: async () => ({
      records: [{ path: 'index.html', size: 4, sha256: 'test-page-hash', mimeType: 'text/html' }],
      files: [{ path: 'index.html', content: Buffer.from('page'), mimeType: 'text/html' }],
      target: 'h5',
      entryPath: row.entryPath,
      fileRevision: 3,
    }),
  } as unknown as PreviewService;
}

test('animation samples share screenshots without turning inconclusive results into passing evidence', async (t) => {
  let attempts = 0;
  const inspection = createPreviewInspection({
    service: service(),
    eid: 'employee',
    sessionId: 'animation',
    signal: new AbortController().signal,
    assertLease: async () => {},
    capture: async (input) => {
      assert.equal(input.inspection?.animation?.selector, '#player');
      attempts++;
      return {
        image: Buffer.from('frame-' + attempts),
        mimeType: 'image/png',
        width: 375,
        height: 900,
        errors: [],
        missingAssets: [],
        truncated: false,
        animation: {
          status: attempts === 1 ? 'unchanged' : attempts === 2 ? 'unavailable' : 'changed',
        },
        coverage: {
          mode: 'page',
          documentHeight: 900,
          x: 0,
          y: 0,
          width: 375,
          height: 900,
          viewportHeight: 900,
          nestedScroll: false,
        },
      };
    },
  });
  t.after(() => inspection.close());
  inspection.changed();
  const inspect = async (atMs?: number) =>
    JSON.parse(
      await inspection.tools.inspect(undefined, { animation: { selector: '#player', atMs } }),
    );
  const still = await inspect();
  assert.equal(still.animation.status, 'unchanged');
  assert.equal(inspection.tools.latestPassingCapture(), undefined);
  const plain = async () => JSON.parse(await inspection.tools.inspect());
  assert.equal((await inspect(650)).imageRef, still.imageRef);
  assert.equal((await plain()).imageRef, still.imageRef);
  assert.equal(inspection.tools.latestPassingCapture(), undefined);
  assert.equal(attempts, 1);
  const missing = await inspect(900);
  assert.equal(missing.animation.status, 'unavailable');
  assert.equal((await plain()).animation.status, 'unavailable');
  assert.equal(inspection.tools.latestPassingCapture(), undefined);
  assert.equal((await inspect(900)).imageRef, missing.imageRef);
  assert.equal(attempts, 2);
  const motion = await inspect(1200);
  assert.equal(motion.animation.status, 'changed');
  assert.notEqual(still.imageRef, motion.imageRef);
  assert.ok(inspection.tools.latestPassingCapture());
  assert.equal((await inspect(1200)).imageRef, motion.imageRef);
  assert.equal((await plain()).imageRef, motion.imageRef);
  assert.ok(inspection.tools.latestPassingCapture());
  assert.equal(attempts, 3);
  await inspection.tools.inspect(
    undefined,
    { animation: { selector: '#player', atMs: 1200 } },
    { force: true },
  );
  assert.equal(attempts, 4);
});

test('自动编译失败只读、按修订去重反馈；未改源码时不查库，不创建额外构建', async () => {
  const api = service();
  let reads = 0;
  let creates = 0;
  let revision = 3;
  let failed = true;
  api.createSession = async () => {
    creates++;
    return { current: null } as never;
  };
  api.existingSession = async () => {
    reads++;
    return {
      current: {
        previewId: 'preview-one',
        validatedFileRevision: revision,
        entryPath: 'pages/page/index.tsx',
        status: failed ? 'failed' : 'building',
        error: {
          code: 'BUILD_FAILED',
          file: 'pages/page/blocks/hero/index.scss',
          message: '预览构建失败',
        },
      },
    } as never;
  };
  const inspection = createPreviewInspection({
    service: api,
    userId: 'employee',
    sessionId: 'session',
    signal: new AbortController().signal,
    assertLease: async () => {},
  });
  assert.equal(await inspection.tools.feedback(), undefined);
  assert.equal(reads, 0);
  inspection.changed();
  const first = JSON.parse((await inspection.tools.feedback())!);
  assert.equal(first.type, 'preview_feedback');
  assert.equal(first.fileRevision, 3);
  assert.equal(first.diagnostic.file, 'pages/page/blocks/hero/index.scss');
  assert.equal(await inspection.tools.feedback(), undefined);
  revision = 4;
  assert.equal(JSON.parse((await inspection.tools.feedback())!).fileRevision, 4);
  failed = false;
  assert.equal(await inspection.tools.feedback(), undefined);
  assert.equal(creates, 0);
  await inspection.close();
});

test('主模型下一次请求收到已有编译失败，不额外调用编译器或增加模型请求', async () => {
  const { FakeToolCallingModel } = await import('langchain');
  const { AIMessage, HumanMessage } = await import('@langchain/core/messages');
  const { runAgent } = await import('../src/functions/d2c/run/agent/agent');
  let calls = 0;
  const model = new FakeToolCallingModel();
  model.bindTools = () => model;
  model._generate = async (messages) => {
    calls++;
    assert.match(JSON.stringify(messages), /preview_feedback.*hero\/index.scss/);
    const message = new AIMessage('已收到真实编译错误');
    return { generations: [{ text: message.text, message }] };
  };
  await runAgent({
    model,
    messages: [new HumanMessage('继续')],
    instructions: 'PARENT',
    maxTurns: 3,
    contextBudgetTokens: 256000,
    signal: new AbortController().signal,
    assertLease: async () => {},
    tools: {
      list: async () => [],
      read: async () => '',
      write: async () => '',
      remove: async () => '',
      figma: async () => '',
      rules: async () => '',
      slices: async () => '',
      preview: {
        feedback: async () => '{"type":"preview_feedback","file":"hero/index.scss"}',
        needsInspection: async () => false,
        build: async () => assert.fail('反馈不创建构建'),
        inspect: async () => assert.fail('反馈不创建截图'),
      },
    },
  });
  assert.equal(calls, 1);
});

test('检查绑定固定修订，普通聊天不重复截图，缓存仅在当前Run可读取', async () => {
  let captures = 0;
  const inspection = createPreviewInspection({
    service: service(),
    userId: 'employee',
    sessionId: 'session',
    signal: new AbortController().signal,
    assertLease: async () => {},
    capture: async () => {
      captures++;
      return {
        image: Buffer.from('image'),
        mimeType: 'image/png',
        width: 375,
        height: 900,
        errors: [],
        missingAssets: [],
        truncated: false,
      };
    },
  });
  assert.equal(await inspection.tools.needsInspection(), false);
  inspection.changed();
  assert.equal(await inspection.tools.needsInspection(), true);
  const result = JSON.parse(await inspection.tools.inspect());
  assert.equal(result.fileRevision, 3);
  assert.equal((await inspection.resolveImage(result.imageRef))?.data.toString(), 'image');
  assert.equal(await inspection.tools.needsInspection(), false);
  await inspection.tools.inspect();
  assert.equal(captures, 1);
  assert.equal(await inspection.resolveImage('preview://outside-run'), null);
  await inspection.close();
  assert.equal(await inspection.resolveImage(result.imageRef), null);
});

test('源码构建诊断供模型调整，基础设施缺失如实降级且不循环截图', async () => {
  const failed = createPreviewInspection({
    service: service('failed'),
    userId: 'employee',
    sessionId: 'session',
    signal: new AbortController().signal,
    assertLease: async () => {},
  });
  failed.changed();
  assert.equal(JSON.parse(await failed.tools.inspect()).diagnostic.code, 'SYNTAX_ERROR');
  assert.equal(await failed.tools.needsInspection(), false);
  await failed.close();
  let calls = 0;
  const missing = createPreviewInspection({
    service: service(),
    userId: 'employee',
    sessionId: 'session',
    signal: new AbortController().signal,
    assertLease: async () => {},
    capture: async () => {
      calls++;
      throw new PreviewCaptureError('PREVIEW_CAPTURE_DOCKER_UNAVAILABLE');
    },
  });
  assert.equal(JSON.parse(await missing.tools.inspect()).status, 'capture_unavailable');
  await missing.tools.inspect();
  assert.equal(calls, 1);
  await missing.close();
});

test('实际截图保存后返回持久引用，保存失败不缓存成功结果', async () => {
  let saves = 0;
  const image = { mimeType: 'image/png' as const, data: Buffer.from('image') };
  const inspection = createPreviewInspection({
    service: service(),
    userId: 'employee',
    sessionId: 'session',
    signal: new AbortController().signal,
    assertLease: async () => {},
    capture: async () => ({
      image: image.data,
      mimeType: image.mimeType,
      width: 375,
      height: 900,
      errors: [],
      missingAssets: [],
      truncated: false,
    }),
    saveCapture: async (value) => {
      saves++;
      assert.equal(value.fileRevision, 3);
      assert.equal(value.entryPath, 'pages/page/index.tsx');
      if (saves === 1) throw new Error('storage unavailable');
      return { imageRef: `attachment://${'a'.repeat(64)}`, image };
    },
  });
  await assert.rejects(inspection.tools.inspect(), /storage unavailable/);
  const saved = JSON.parse(await inspection.tools.inspect());
  assert.match(saved.imageRef, /^attachment:/);
  assert.equal(await inspection.tools.inspect(), JSON.stringify(saved));
  assert.equal(saves, 2);
  assert.deepEqual(await inspection.resolveImage(saved.imageRef), image);
  await inspection.close();
});

test('同修订只复用已通过动作，失败的弹窗检查重新执行', async () => {
  const observed: string[] = [];
  const inspection = createPreviewInspection({
    service: service(),
    eid: 'employee',
    sessionId: 'session',
    signal: new AbortController().signal,
    assertLease: async () => {},
    capture: async (input) => {
      const selector = input.inspection!.actions![0].selector;
      assert.ok(selector);
      const passed = selector === '#pay' || observed.includes(selector);
      observed.push(selector);
      return {
        image: Buffer.from('image-' + observed.length),
        mimeType: 'image/png',
        width: 375,
        height: 900,
        truncated: false,
        errors: [],
        missingAssets: [],
        interaction: {
          passed,
          steps: [{ type: 'click', step: 1, passed, reason: passed ? 'completed' : 'not_visible' }],
        },
      };
    },
  });
  const click = async (selector: string) =>
    JSON.parse(
      await inspection.tools.inspect(undefined, { actions: [{ type: 'click', selector }] }),
    );
  const failed = await click('#rules');
  const passed = await click('#pay');
  assert.equal(failed.interaction.passed, false);
  assert.equal((await click('#rules')).interaction.passed, true);
  assert.deepEqual(await click('#pay'), passed);
  assert.deepEqual(observed, ['#rules', '#pay', '#rules']);
  await inspection.close();
});

test('同一源码修订的不同交互与聚焦计划使用独立截图缓存，重复计划复用', async () => {
  let captures = 0;
  const saved: string[] = [];
  const inspection = createPreviewInspection({
    service: service(),
    userId: 'employee',
    sessionId: 'session',
    signal: new AbortController().signal,
    assertLease: async () => {},
    capture: async (input) => {
      captures++;
      assert.ok(input.inspection);
      return {
        image: Buffer.from(`image-${captures}`),
        mimeType: 'image/png',
        width: 375,
        height: 900,
        truncated: false,
        errors: [],
        missingAssets: [],
        interaction: {
          passed: true,
          steps:
            input.inspection.actions?.map((action, index) => ({
              step: index + 1,
              type: action.type,
              passed: true,
              reason: 'completed' as const,
            })) ?? [],
        },
      };
    },
    saveCapture: async (value) => {
      saved.push(value.inspectionKey!);
      return {
        imageRef: `attachment://${value.inspectionKey}`,
        image: { mimeType: 'image/png', data: value.capture.image },
      };
    },
  });
  const plan = { actions: [{ type: 'click' as const, selector: '#next' }] };
  const first = JSON.parse(await inspection.tools.inspect(undefined, plan));
  const repeat = JSON.parse(await inspection.tools.inspect(undefined, plan));
  const focused = JSON.parse(
    await inspection.tools.inspect(undefined, { ...plan, focusSelector: '#bottom' }),
  );
  assert.equal(captures, 2);
  assert.equal(first.imageRef, repeat.imageRef);
  assert.notEqual(first.imageRef, focused.imageRef);
  assert.equal(new Set(saved).size, 2);
  assert.equal((await inspection.resolveImage(first.imageRef))?.data.toString(), 'image-1');
  await assert.rejects(
    inspection.tools.inspect(undefined, {
      actions: [{ type: 'evaluate', script: 'private' }],
    } as never),
  );
  assert.equal(captures, 2);
  await inspection.close();
});

test('layout audit shares capture/cache, preserves explicit overrides, and only current mismatches enter delivery', async () => {
  let captures = 0;
  const inspection = createPreviewInspection({
    service: service(),
    userId: 'employee',
    sessionId: 'session',
    signal: new AbortController().signal,
    assertLease: async () => {},
    requireWholePage: true,
    layoutChecks: async () => [{ selector: '#box', width: 80, tolerance: 3 }],
    capture: async (input) => {
      captures++;
      assert.deepEqual(input.inspection?.layoutChecks, [
        { selector: '#box', width: 100, tolerance: 3 },
      ]);
      return {
        image: Buffer.from('image'),
        mimeType: 'image/png',
        width: 375,
        height: 900,
        errors: [],
        missingAssets: [],
        truncated: false,
        layout: {
          checked: 1,
          durationMs: 1,
          truncated: false,
          issues: [{ code: 'width_mismatch', selector: '#box', expected: 100, actual: 40 }],
        },
      };
    },
  });
  inspection.changed();
  const options = { layoutChecks: [{ selector: '#box', width: 100 }] };
  const result = JSON.parse(await inspection.tools.inspect(undefined, options));
  assert.equal(result.layout.issues[0].actual, 40);
  assert.equal(inspection.problems().length, 1);
  inspection.changed();
  assert.deepEqual(inspection.problems(), [], 'stale source evidence is invalidated');
  await inspection.tools.inspect(undefined, options);
  assert.equal(captures, 1, 'unchanged immutable preview reuses capture');
  assert.equal(inspection.problems().length, 1, 'cached failures cannot become passes');
  assert.equal(await inspection.tools.needsInspection(), false);
  await inspection.close();
});

test('focused capture does not discharge initial-generation whole-page inspection', async () => {
  let captures = 0;
  const inspection = createPreviewInspection({
    service: service(),
    userId: 'employee',
    sessionId: 'session',
    signal: new AbortController().signal,
    assertLease: async () => {},
    requireWholePage: true,
    capture: async () => {
      captures++;
      return {
        image: Buffer.from('image'),
        mimeType: 'image/png',
        width: 375,
        height: 900,
        errors: [],
        missingAssets: [],
        truncated: false,
      };
    },
  });
  inspection.changed();
  await inspection.tools.inspect(undefined, { focusSelector: '#button' });
  assert.equal(await inspection.tools.needsInspection(), true);
  await inspection.tools.inspect();
  assert.equal(await inspection.tools.needsInspection(), false);
  assert.equal(captures, 2);
  await inspection.close();
});

test('partial/action-only capture cannot erase unresolved width evidence', async () => {
  const inspection = createPreviewInspection({
    service: service(),
    userId: 'employee',
    sessionId: 'session',
    signal: new AbortController().signal,
    assertLease: async () => {},
    capture: async (input) => ({
      image: Buffer.from('image'),
      mimeType: 'image/png',
      width: 375,
      height: 900,
      errors: [],
      missingAssets: [],
      truncated: false,
      layout: {
        checked: input.inspection?.layoutChecks?.length ?? 0,
        durationMs: 1,
        truncated: false,
        issues: input.inspection?.layoutChecks?.length
          ? [{ code: 'width_mismatch', selector: '#box', expected: 100, actual: 40 }]
          : [],
      },
    }),
  });
  await inspection.tools.inspect(undefined, { layoutChecks: [{ selector: '#box', width: 100 }] });
  assert.equal(inspection.problems().length, 1);
  await inspection.tools.inspect(undefined, { focusSelector: '#other' });
  assert.equal(inspection.problems().length, 1);
  await inspection.tools.inspect(undefined, { focusSelector: '#other' });
  assert.equal(inspection.problems().length, 1, 'cache hits also retain unrelated failures');
  await inspection.close();
});

test('局部收尾证据来自改后的截图，源码再变更后失效', async () => {
  const inspection = createPreviewInspection({
    service: service(),
    eid: 'employee',
    sessionId: 'session',
    signal: new AbortController().signal,
    assertLease: async () => {},
    capture: async () => ({
      image: Buffer.from('current screenshot'),
      mimeType: 'image/png',
      width: 375,
      height: 900,
      errors: [],
      missingAssets: [],
      truncated: false,
      coverage: {
        mode: 'page',
        documentHeight: 900,
        x: 0,
        y: 0,
        width: 375,
        height: 900,
        viewportHeight: 900,
        nestedScroll: false,
      },
    }),
  });
  await inspection.tools.inspect();
  assert.equal(inspection.tools.latestPassingCapture(), undefined);
  inspection.changed();
  await inspection.tools.inspect();
  assert.equal(inspection.tools.latestPassingCapture()?.entry, 'pages/page/index.tsx');
  assert.equal(inspection.tools.latestPassingCapture()?.interaction, false);
  inspection.changed();
  assert.equal(inspection.tools.latestPassingCapture(), undefined);
  await inspection.close();
});

test('color failures clear only on measured matching color evidence; geometry remains independent', async () => {
  let phase = 'mismatch';
  const inspection = createPreviewInspection({
    service: service(),
    eid: 'employee',
    sessionId: 'session',
    signal: new AbortController().signal,
    assertLease: async () => {},
    capture: async () => ({
      image: Buffer.from('image'),
      mimeType: 'image/png',
      width: 375,
      height: 900,
      errors: [],
      missingAssets: [],
      truncated: false,
      layout: {
        checked: 1,
        durationMs: 1,
        truncated: phase === 'truncated',
        colors:
          phase === 'unmeasured'
            ? []
            : [
                {
                  selector: '#title',
                  expected: '#17212b',
                  actual: phase === 'mismatch' ? '#008000' : '#17212b',
                  matched: phase !== 'mismatch',
                },
              ],
        issues:
          phase === 'mismatch'
            ? [
                {
                  code: 'color_mismatch',
                  selector: '#title',
                  expected: '#17212b',
                  actual: '#008000',
                },
                { code: 'width_mismatch', selector: '#title', expected: 100, actual: 40 },
              ]
            : phase === 'missing'
              ? [{ code: 'not_found', selector: '#title' }]
              : [],
      },
    }),
  });
  const options = { layoutChecks: [{ selector: '#title', color: '#17212B' }] };
  const first = JSON.parse(await inspection.tools.inspect(undefined, options));
  assert.equal(first.layout.colors[0].actual, '#008000');
  assert.equal(inspection.problems().length, 2);
  assert.ok(
    inspection
      .problems()
      .find((value) => value.includes('color_mismatch') && !value.includes('CSS px')),
  );
  assert.ok(
    inspection
      .problems()
      .find((value) => value.includes('width_mismatch') && value.includes('CSS px')),
  );
  phase = 'unmeasured';
  await inspection.tools.inspect(undefined, options, { force: true });
  assert.equal(inspection.problems().length, 2, 'no color measurement cannot clear a failure');
  for (phase of ['truncated', 'missing']) {
    await inspection.tools.inspect(undefined, options, { force: true });
    assert.equal(inspection.problems().length, 2, phase);
  }
  phase = 'match';
  const matched = JSON.parse(await inspection.tools.inspect(undefined, options, { force: true }));
  assert.equal(matched.layout.colors[0].matched, true);
  assert.equal(
    inspection.problems().length,
    1,
    'measured color passes without clearing unchecked width',
  );
  assert.match(inspection.problems()[0], /width_mismatch/);
  await inspection.tools.inspect(
    undefined,
    { layoutChecks: [{ selector: '#title', width: 100 }] },
    { force: true },
  );
  assert.deepEqual(inspection.problems(), []);
  await inspection.close();
});

/** 说明文档不参与构建，补充记录不应作废已取得的最终截图。 */
test('最终截图后仅更新说明不触发重验，源码图片字体变动仍失效', async () => {
  let captures = 0;
  const inspection = createPreviewInspection({
    service: service(),
    userId: 'employee',
    sessionId: 'session',
    signal: new AbortController().signal,
    assertLease: async () => {},
    capture: async () => {
      captures++;
      return {
        image: Buffer.from('image'),
        mimeType: 'image/png',
        width: 375,
        height: 900,
        errors: [],
        missingAssets: [],
        truncated: false,
        coverage: {
          mode: 'page',
          documentHeight: 900,
          x: 0,
          y: 0,
          width: 375,
          height: 900,
          viewportHeight: 900,
          nestedScroll: false,
        },
      };
    },
  });
  inspection.changed({ path: 'pages/home/index.tsx', kind: 'source' });
  await inspection.tools.inspect();
  const pass = inspection.tools.latestPassingCapture?.();
  assert.ok(pass);
  for (const file of [
    { path: 'pages/home/blocks/card/assets.txt', kind: 'source' as const },
    { path: 'pages/home/README.md', kind: 'source' as const },
    { path: '.d2c-cache/nodes/root.json', kind: 'internal' as const },
  ]) {
    inspection.changed(file);
    assert.equal(await inspection.tools.needsInspection(), false);
    assert.deepEqual(inspection.tools.latestPassingCapture?.(), pass);
  }
  assert.equal(captures, 1);
  for (const file of [
    { path: 'pages/home/styles.ts', kind: 'source' as const },
    { path: 'assets/button.png', kind: 'asset' as const },
    { path: 'assets/font.woff2', kind: 'asset' as const },
  ]) {
    inspection.changed(file);
    assert.equal(await inspection.tools.needsInspection(), true);
    assert.equal(inspection.tools.latestPassingCapture?.(), undefined);
  }
  await inspection.close();
});

test('没有设计截图时保留节点范围，命中缓存不重发纠偏，显式整页检查独立执行', async () => {
  const { rulePerformance } = await import('../src/functions/d2c/rules/performance');
  const timing = rulePerformance();
  const captures: Array<string | undefined> = [],
    baselines: Array<string | undefined> = [],
    compared: Array<string | undefined> = [];
  const inspection = createPreviewInspection({
    service: service(),
    eid: 'e',
    sessionId: 's',
    signal: new AbortController().signal,
    assertLease: async () => {},
    timing,
    editScope: () => '1:2',
    layoutChecks: async (id) => {
      baselines.push(id);
      return [];
    },
    capture: async (input) => {
      captures.push(input.visualNodeId);
      return {
        image: Buffer.from('png'),
        mimeType: 'image/png',
        width: 375,
        height: 900,
        errors: [],
        missingAssets: [],
        truncated: false,
      };
    },
    onVisual: async (_capture, id) => {
      compared.push(id);
      return [{ id: 'UI-TYPE', node: '1:2', result: 'warning' }];
    },
  });
  inspection.changed();
  assert.equal(JSON.parse(await inspection.tools.inspect()).visualWarnings.length, 1);
  assert.equal(JSON.parse(await inspection.tools.inspect()).visualWarnings, undefined);
  assert.equal(timing.costs.limited, 1);
  await inspection.tools.inspect(undefined, { fullPage: true });
  assert.deepEqual(captures, ['1:2', undefined]);
  assert.deepEqual(compared, captures);
  assert.equal(baselines[0], '1:2');
  assert.equal(baselines.at(-1), undefined);
  assert.equal(timing.costs.stages.visual?.calls, 2);
  await inspection.close();
});

test('缺图不复用、不进入视觉验收，恢复后另存附件并复用成功结果', async () => {
  const keys: string[] = [];
  let attempts = 0,
    visual = 0,
    evidence = 0;
  const inspection = createPreviewInspection({
    service: service(),
    userId: 'owner',
    sessionId: 'session',
    registeredImages: () => ['image-a'],
    signal: new AbortController().signal,
    assertLease: async () => {},
    capture: async (input) => {
      attempts++;
      assert.deepEqual(input.registeredImages, ['image-a']);
      return {
        mimeType: 'image/png',
        image: Buffer.from('image' + attempts),
        width: 375,
        height: 820,
        errors: attempts === 2 ? [{ code: 'ASSET_NOT_READY' }] : [],
        missingAssets: attempts === 1 ? ['image-a'] : [],
        truncated: false,
      };
    },
    saveCapture: async (value) => {
      keys.push(value.inspectionKey!);
      return {
        imageRef: 'attachment://' + value.inspectionKey,
        image: { data: value.capture.image, mimeType: 'image/png' },
      };
    },
    onVisual: async () => {
      visual++;
      return [];
    },
    onEvidence: async () => {
      evidence++;
    },
  });
  const first = JSON.parse(await inspection.tools.inspect());
  assert.match(first.message, /无法验收/);
  const pending = JSON.parse(await inspection.tools.inspect());
  assert.match(pending.message, /未就绪.*无法验收/);
  assert.equal(visual + evidence, 0);
  const second = await inspection.tools.inspect();
  assert.deepEqual(JSON.parse(second).missingAssets, []);
  assert.notEqual(keys[0], keys[1]);
  assert.equal(await inspection.tools.inspect(), second);
  assert.deepEqual([attempts, visual, evidence], [3, 1, 1]);
  await inspection.close();
});

test('切图验收按当前资产与修订去重，透明切图仅在本次确认 CSS 线条后解除', async () => {
  let fixed = false,
    calls = 0;
  const target = { id: '1:4', path: 'line.png', alpha: 'empty' as const, line: true, url: 'first' };
  const bindings = new Map([['page', [target]]]);
  const preview = createPreviewInspection({
    service: service(),
    userId: 'viewer',
    sessionId: 'session',
    signal: new AbortController().signal,
    assertLease: async () => {},
    layoutChecks: async () => ({ checks: [], targets: [target] }),
    capture: async (input) => {
      calls++;
      assert.equal(input.sliceTargets?.[0].id, target.id);
      return {
        image: Buffer.from('image'),
        mimeType: 'image/png',
        width: 375,
        height: 900,
        missingAssets: [],
        truncated: false,
        errors: fixed ? [] : [{ code: 'SLICE_VISUAL_FAILED' }],
        sliceAudit: {
          checked: 1,
          sampled: 0,
          unverified: 0,
          failures: fixed ? 0 : 1,
          truncated: false,
          issues: fixed ? [] : [{ id: target.id, reason: 'transparent' }],
          hints: { transparent: '全透明' },
          recoveredLines: fixed ? [target.id] : [],
        },
      };
    },
  });
  assert.ok(preview.hasSliceIssues(bindings));
  preview.changed();
  await preview.tools.inspect();
  await preview.tools.inspect();
  assert.equal(calls, 1);
  assert.match(preview.problems().join(''), /1:4.*全透明/);
  fixed = true;
  target.url = 'second';
  await preview.tools.inspect();
  assert.equal(calls, 2);
  assert.deepEqual(preview.problems(), []);
  assert.equal(preview.hasSliceIssues(bindings), false);
  preview.changed();
  assert.ok(preview.hasSliceIssues(bindings));
});

test('区分截图异常与资源问题，所有未恢复的资源故障都阻断视觉验收', async () => {
  for (const [code, reason] of [
    ['CDN_ASSET_UNAVAILABLE', /网络或上游/],
    ['CDN_ASSET_NOT_FOUND', /404/],
    ['FONT_ASSET_NOT_FOUND', /404/],
    ['CDN_ASSET_MIME_INVALID', /格式无效/],
    ['CDN_TOTAL_LIMIT', /限额/],
    ['NETWORK_BLOCKED', /阻止/],
    ['CDN_ASSET_FETCH_FAILED', /待核实/],
  ] as const) {
    const instance = createPreviewInspection({
      service: service(),
      eid: 'owner',
      sessionId: 'session',
      signal: new AbortController().signal,
      assertLease: async () => {},
      capture: async () => ({
        mimeType: 'image/png',
        image: Buffer.from('image'),
        width: 375,
        height: 820,
        errors: [{ code }],
        missingAssets: ['private-resource'],
        truncated: false,
      }),
      onVisual: async () => assert.fail('资源不完整'),
      onEvidence: async () => assert.fail('不应记录为通过'),
    });
    try {
      const inspection = JSON.parse(await instance.tools.inspect());
      assert.match(inspection.message, reason);
      assert.doesNotMatch(inspection.message, /private-resource/);
      assert.match(inspection.message, /无法验收/);
      assert.equal(instance.tools.latestPassingCapture?.(), undefined);
    } finally {
      await instance.close();
    }
  }
});

test('操作通过后同一产物的默认态截图保留交互证明，重建、跨页、改动、失败均不能沿用', async (t) => {
  for (const mode of [
    'same',
    'bytes',
    'revision',
    'entry',
    'preview',
    'edit',
    'broken',
    'cached',
  ]) {
    const api = service();
    const row = await (api as any).get();
    const original = api.captureInputs.bind(api);
    let digest = 'v1',
      broken = false;
    api.captureInputs = async (...args) => {
      const bundle = await original(...args);
      return { ...bundle, records: bundle.records.map((file) => ({ ...file, sha256: digest })) };
    };
    const session = createPreviewInspection({
      service: api,
      eid: 'employee',
      sessionId: mode,
      signal: new AbortController().signal,
      assertLease: async () => {},
      capture: async ({ inspection }) => ({
        image: Buffer.from('test'),
        mimeType: 'image/png',
        width: 375,
        height: 900,
        errors: [],
        missingAssets: broken ? ['lost.png'] : [],
        truncated: false,
        coverage: {
          mode: 'page',
          documentHeight: 900,
          x: 0,
          y: 0,
          width: 375,
          height: 900,
          viewportHeight: 900,
          nestedScroll: false,
        },
        interaction: {
          passed: true,
          steps: (inspection?.actions ?? []).map((action, i) => ({
            type: action.type,
            step: i + 1,
            passed: true,
            reason: 'completed' as const,
          })),
        },
      }),
    });
    t.after(() => session.close());
    session.changed();
    if (mode === 'cached') await session.tools.inspect();
    await session.tools.inspect(undefined, {
      actions: [
        { type: 'click', selector: '#toggle' },
        { type: 'expect', selector: '#result', state: 'visible' },
      ],
    });
    assert.equal(session.tools.latestPassingCapture()?.interaction, true, mode);
    if (mode === 'bytes') digest = 'v2';
    if (mode === 'entry') row.entryPath = 'pages/other/index.tsx';
    if (mode === 'preview') row.previewId = 'other';
    if (mode === 'revision') row.fileRevision++;
    if (mode === 'edit') session.changed();
    if (mode === 'broken') broken = true;
    await session.tools.inspect();
    const pass = session.tools.latestPassingCapture();
    assert.equal(pass?.interaction === true, mode === 'same' || mode === 'cached', mode);
    if (mode === 'broken') assert.equal(pass, undefined);
  }
});
