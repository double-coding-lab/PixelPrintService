import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  designReferenceTargets,
  regenerateDesignReference,
} from '../src/functions/d2c/run/regenerateDesignReference';
import { ToolIssue } from '../src/functions/d2c/run/toolFeedback';
import type { AgentRecord } from '../src/functions/d2c/run/types';

const figmaUrl = 'https://www.figma.com/design/fixedKey/Test?node-id=0-1';
const canvas = {
  id: '0:1',
  type: 'CANVAS',
  children: [
    { id: '1:2', type: 'FRAME', children: [{ id: '9:9', type: 'FRAME' }] },
    { id: '2:1', type: 'SECTION', children: [{ id: '2:2', type: 'FRAME' }] },
    { id: '3:1', type: 'FRAME', visible: false },
  ],
};

test('生成固定流程仅完整拉取设计及截取顶层页面，时间线不重复存储大稿', async () => {
  const calls: Array<[string, unknown]> = [];
  const entries: AgentRecord[] = [];
  const count = await regenerateDesignReference({
    figmaUrl,
    tools: {
      figma: async (command, args) => {
        calls.push([command, args]);
        return JSON.stringify(
          command === 'fetch-node'
            ? { ok: true, data: { node: { ...canvas, large: 'x'.repeat(100000) } } }
            : { ok: true, data: { saved: true, path: `design-reference/root-${args.nodeId}.png` } },
        );
      },
    },
    record: async (entry) => {
      entries.push(entry);
    },
  });
  assert.equal(count, 2);
  assert.deepEqual(
    calls.map(([command]) => command),
    ['fetch-node', 'screenshot', 'screenshot'],
  );
  assert.deepEqual(
    calls.slice(1).map(([, args]) => args),
    [
      { command: 'screenshot', nodeId: '1:2', scale: 1 },
      { command: 'screenshot', nodeId: '2:2', scale: 1 },
    ],
  );
  assert.ok(JSON.stringify(entries).length < 5000);
  assert.equal(entries.filter((entry) => entry.kind === 'tool_result').length, 3);
  assert.deepEqual(designReferenceTargets({ id: '4:5', type: 'FRAME' }), ['4:5']);
  assert.deepEqual(designReferenceTargets({ id: '4:6', type: 'SECTION' }), ['4:6']);
});

test('未绑定设计、目标不一致及没有页面时明确失败，不继续截取', async () => {
  for (const root of [
    null,
    { ...canvas, id: '0:2' },
    { ...canvas, children: [] },
    {
      ...canvas,
      children: Array.from({ length: 17 }, (_, i) => ({ id: `2:${i}`, type: 'FRAME' })),
    },
  ]) {
    let screenshots = 0;
    await assert.rejects(
      regenerateDesignReference({
        figmaUrl,
        tools: {
          figma: async (command) => {
            if (command === 'screenshot') screenshots++;
            return JSON.stringify({ ok: true, data: { node: root } });
          },
        },
        record: async () => {},
      }),
      ToolIssue,
    );
    assert.equal(screenshots, 0);
  }
  await assert.rejects(
    regenerateDesignReference({
      figmaUrl: null,
      tools: {
        figma: async () => {
          throw new Error('must not call');
        },
      },
      record: async () => {},
    }),
    ToolIssue,
  );
});

test('未保存回执不宣称成功，权限或上传异常停止且记录失败，不重复调用', async () => {
  for (const throws of [false, true]) {
    const entries: AgentRecord[] = [];
    let captures = 0;
    await assert.rejects(
      regenerateDesignReference({
        figmaUrl,
        tools: {
          figma: async (command) => {
            if (command === 'fetch-node')
              return JSON.stringify({ ok: true, data: { node: canvas } });
            captures++;
            if (throws) throw new Error('upload failed');
            return JSON.stringify({ ok: true, data: { saved: false } });
          },
        },
        record: async (entry) => {
          entries.push(entry);
        },
      }),
    );
    assert.equal(captures, 1);
    if (throws) assert.equal(entries.at(-1)?.sdkItem.status, 'error');
  }
});
