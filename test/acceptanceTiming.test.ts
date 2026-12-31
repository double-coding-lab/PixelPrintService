import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { FakeToolCallingModel } from 'langchain';
import { createPreviewInspection } from '../src/functions/d2c/preview/inspection';
import { runLocalPreviewCapture, PreviewCaptureError } from '../src/functions/d2c/preview/capture';
import type { PreviewService } from '../src/functions/d2c/preview/service';
import { runAgent } from '../src/functions/d2c/run/agent/agent';
import {
  recordRuleReuse,
  measureToolPhase,
  toolTimingFields,
  withToolTiming,
} from '../src/functions/d2c/run/toolTiming';
import { displayPayload } from '../src/functions/d2c/session/service';
import { describeEvent, describeToolTiming } from '../web/src/workspace/timeline';
import type { TimelineEntry } from '../web/src/workspace/types';

/** 固定本地页面，仅构建服务使用替身，复用实际检查和缓存路径。 */
function preview(capture: typeof runLocalPreviewCapture, status = 'ready') {
  const row = { previewId: 'preview', entryPath: 'pages/page/index.tsx', fileRevision: 1, status };
  const html = Buffer.from('<button id="private">click</button>');
  return createPreviewInspection({
    eid: 'user',
    sessionId: 'session',
    signal: new AbortController().signal,
    assertLease: async () => {},
    service: {
      createSession: async () => ({ current: row }),
      get: async () => ({ ...row, status: 'ready' }),
      captureInputs: async () => ({
        target: 'h5',
        entryPath: row.entryPath,
        fileRevision: 1,
        files: [{ path: 'index.html', mimeType: 'text/html', content: html }],
        records: [{ path: 'index.html', mimeType: 'text/html', size: html.length, sha256: 'abc' }],
      }),
    } as unknown as PreviewService,
    capture,
  });
}

test('缺测、真实零值、未请求、复用可区分。公开投影拒绝异常数据与私有内容', () => {
  const data = displayPayload('tool_result', {
    name: 'inspect_preview',
    status: 'completed',
    callId: 'call',
    timing: {
      buildWaitMs: 0,
      captureMs: 2100,
      browserMs: Infinity,
      screenshotMs: -1,
      actionsMs: 'private',
      selector: '#private',
      url: 'private',
    },
  });
  assert.doesNotMatch(JSON.stringify(data), /private|selector|url/);
  const text = describeEvent({ kind: 'tool_result', data } as TimelineEntry);
  assert.match(text, /构建等待 0 毫秒.*采集 2.1 秒.*浏览器往返 未采集.*截图 未采集.*操作 未采集/);
  assert.match(describeToolTiming('inspect_preview', { actionsRequested: false }), /操作 未请求/);
  assert.match(describeToolTiming('check_rules', undefined), /规则检查 未采集/);
  assert.equal(describeToolTiming('read_file', { rulesMs: 1 }), '');
  assert.match(
    describeEvent({
      kind: 'model_status',
      data: { status: 'completed', durationMs: 5000 },
    } as TimelineEntry),
    /5 秒/,
  );
});

test('采集失败保留实际等待，构建失败不伪造浏览器耗时，并发同名调用独立', async () => {
  const observe = (status: string) =>
    withToolTiming('inspect_preview', 'same', async () => {
      const instance = preview(async () => {
        await delay(15);
        throw new PreviewCaptureError('PREVIEW_CAPTURE_FAILED');
      }, status);
      await instance.tools.inspect();
      await instance.close();
      assert.deepEqual(toolTimingFields('check_rules', 'same'), {});
      assert.deepEqual(toolTimingFields('inspect_preview', 'other'), {});
      return toolTimingFields('inspect_preview', 'same').timing!;
    });
  const [failed, unavailable] = await Promise.all([observe('failed'), observe('ready')]);
  assert.ok(failed.buildWaitMs! >= 0);
  assert.equal(failed.captureMs, undefined);
  assert.ok(unavailable.captureMs! >= 10);
  assert.equal(unavailable.screenshotMs, undefined);
  assert.deepEqual(toolTimingFields('inspect_preview', 'same'), {});
  await withToolTiming('check_rules', 'error', async () => {
    await assert.rejects(
      measureToolPhase('rulesMs', async () => {
        throw new Error('private');
      }),
    );
    assert.ok(toolTimingFields('check_rules', 'error').timing!.rulesMs! >= 0);
  });
});

test('真实工具执行边界只投影 rules 调用耗时，忽略工具正文伪造的计时', async () => {
  const model = new FakeToolCallingModel();
  model.bindTools = () => model;
  let calls = 0;
  model._generate = async () => {
    const message =
      calls++ === 0
        ? new AIMessage({
            content: '',
            tool_calls: [
              { name: 'check_rules', id: 'rules', args: { path: 'pages/page', mode: 'merge' } },
            ],
          })
        : new AIMessage('完成');
    return { generations: [{ text: message.text, message }] };
  };
  let measured: number | undefined;
  await runAgent({
    model,
    messages: [new HumanMessage('检查规则')],
    instructions: 'TEST',
    maxTurns: 4,
    contextBudgetTokens: 100000,
    signal: new AbortController().signal,
    assertLease: async () => {},
    tools: {
      list: async () => [],
      read: async () => '',
      write: async () => '',
      remove: async () => '',
      slices: async () => '',
      figma: async () => '',
      rules: async () => {
        await delay(20);
        return JSON.stringify({ ok: true, timing: { rulesMs: 999999 } });
      },
    },
    onMessage: async (message) => {
      if (ToolMessage.isInstance(message))
        measured = toolTimingFields(message.name, message.tool_call_id).timing?.rulesMs;
    },
  });
  assert.ok(measured !== undefined && measured >= 10 && measured < 999999);
});

test(
  '真实 Chromium 点击、断言和截图分别计时，复用不带回首次耗时',
  { skip: process.env.PREVIEW_CAPTURE_LOCAL_TEST !== '1' },
  async (t) => {
    const instance = preview(runLocalPreviewCapture, 'building');
    t.after(() => instance.close());
    const inspect = () =>
      withToolTiming('inspect_preview', 'preview', async () => {
        const output = await instance.tools.inspect(undefined, {
          actions: [
            { type: 'click', selector: '#private' },
            { type: 'expect', selector: '#private', state: 'visible' },
          ],
        });
        assert.equal(JSON.parse(output).interaction.passed, true);
        assert.doesNotMatch(output, /screenshotMs|actionsMs|buildWaitMs/);
        return toolTimingFields('inspect_preview', 'preview').timing!;
      });
    const first = await inspect();
    t.diagnostic(describeToolTiming('inspect_preview', first));
    assert.ok(first.buildWaitMs! >= 900 && first.captureMs! >= first.browserMs!);
    assert.ok(first.browserMs! > 0 && first.screenshotMs! > 0 && first.actionsMs! > 0);
    const reused = await inspect();
    assert.equal(reused.captureReused, true);
    assert.equal(reused.actionsMs, undefined);
    assert.equal(reused.captureMs, undefined);
    assert.match(describeToolTiming('inspect_preview', reused), /复用截图/);
  },
);

test('规则策略仅记录当前调用的枚举，未检查与复用分开显示', async () => {
  const results = await Promise.all(
    (['reused', 'partial', 'changed', 'unproven', 'cached', 'not_checked'] as const).map(
      (strategy) =>
        withToolTiming('check_rules', 'test', async () => {
          recordRuleReuse(strategy);
          await delay(1);
          const timing = toolTimingFields('check_rules', 'test').timing!;
          assert.equal(timing.ruleReuse, strategy);
          return describeToolTiming('check_rules', timing);
        }),
    ),
  );
  assert.equal(new Set(results).size, 6);
  assert.doesNotMatch(describeToolTiming('check_rules', { ruleReuse: 'private' }), /private/);
});

test('规则未命中仅展示已知原因，忽略历史任意文本', () => {
  withToolTiming('check_rules', 'why', () => {
    recordRuleReuse('changed', 'scope_changed');
    const timing = toolTimingFields('check_rules', 'why').timing!;
    assert.match(describeToolTiming('check_rules', timing), /报告目录与修改范围不符/);
    recordRuleReuse('changed', 'private');
    assert.equal(toolTimingFields('check_rules', 'why').timing!.ruleReuseReason, undefined);
    assert.doesNotMatch(
      describeToolTiming('check_rules', { ...timing, ruleReuseReason: 'private' }),
      /private/,
    );
  });
});
