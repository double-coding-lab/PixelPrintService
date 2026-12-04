import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { createGenerationTools } from '../src/functions/d2c/run/tools';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph-checkpoint';
import { FakeToolCallingModel } from 'langchain';
import { runAgent, type AgentRunInput } from '../src/functions/d2c/run/agent/agent';
import { firstEditSource, localSourceChange } from '../src/functions/d2c/run/agent/firstEditSource';
import { editFileText } from '../src/functions/d2c/run/editFile';
import type { GenerationTools } from '../src/functions/d2c/run/types';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const source = 'export const label = "ButtonFixture";';
const question = '只把按钮文案改为“确定”';
const path = 'pages/home/index.tsx';
const other = 'pages/other/index.tsx';
const marker = '下方是已完成的 read_file 回执';
function page(content: string, extra = {}) {
  return JSON.stringify({
    content,
    offset: 0,
    totalCharacters: content.length,
    nextOffset: null,
    sha256: hash(content),
    ...extra,
  });
}
function fixture(files = [path], initial = source) {
  let content = initial,
    lists = 0;
  const reads: string[] = [],
    versions: string[] = [];
  const unused = async () => {
    throw Error('UNEXPECTED_TOOL');
  };
  const tools: GenerationTools = {
    list: async () => {
      lists++;
      return files;
    },
    read: async (file, resource, offset, length) => {
      reads.push(file);
      assert.ok(files.includes(file));
      assert.equal(resource, false);
      assert.equal(offset, 0);
      assert.ok(length && length <= 8192);
      return page(content);
    },
    edit: async (file, oldText, newText, sha) => {
      versions.push(sha);
      content = editFileText(file, content, oldText, newText, sha);
      return JSON.stringify({ ok: true, sha256: hash(content) });
    },
    write: unused,
    remove: unused,
    figma: unused,
    slices: unused,
    rules: unused,
  };
  return {
    tools,
    reads,
    versions,
    lists: () => lists,
    content: () => content,
    change: (value: string) => {
      content = value;
    },
  };
}
function previousRead(target: string, content: string) {
  return [
    new AIMessage({
      content: '',
      tool_calls: [{ id: 'read', name: 'read_file', args: { path: target } }],
    }),
    new ToolMessage({ name: 'read_file', tool_call_id: 'read', content: page(content) }),
  ];
}
async function graph(
  tools: GenerationTools,
  reply: (messages: BaseMessage[], round: number) => AIMessage,
  text = question,
  extra: Partial<AgentRunInput> = {},
) {
  const model = new FakeToolCallingModel();
  model.bindTools = () => model;
  let rounds = 0;
  model._generate = async (messages) => {
    const message = reply(messages, ++rounds);
    return { generations: [{ text: message.text, message }] };
  };
  const result = await runAgent({
    model,
    messages: [new HumanMessage({ id: 'admission', content: text })],
    reasoningUserText: text,
    reasoningAdmissionId: 'admission',
    reasoningContext: { hasSourceFiles: true, hasDesign: false },
    instructions: '完成当前要求',
    maxTurns: 4,
    contextBudgetTokens: 100000,
    signal: new AbortController().signal,
    assertLease: async () => {},
    tools,
    ...extra,
  });
  assert.equal(result.usage.requests, rounds);
  return rounds;
}
/** 页面入口用于最终截图，局部规则调用沿本轮实际写入区块执行。 */
test('局部请求的页面merge收敛至实际修改区块，通过后复用同修订截图与规则', async () => {
  const f = fixture();
  const directory = 'pages/home/blocks/card';
  const checks: unknown[][] = [];
  let captured = false;
  f.tools.localSelfCheckEligible = async () => false;
  f.tools.localRuleDirectory = async () => directory;
  f.tools.localRulesPassed = async () => checks.length === 1;
  f.tools.rules = async (...args) => {
    checks.push(args);
    return JSON.stringify({ ok: true, violations: [] });
  };
  f.tools.preview = {
    build: async () => assert.fail('无需额外构建'),
    needsInspection: async () => false,
    latestPassingCapture: () =>
      captured ? { entry: path, page: true, interaction: false } : undefined,
    inspect: async () => {
      captured = true;
      return JSON.stringify({ ok: true, entryPath: path, fileRevision: 2 });
    },
  };
  await graph(
    f.tools,
    (messages, round) => {
      if (round === 1 || round === 3)
        return new AIMessage({
          content: '',
          tool_calls: [
            {
              name: 'check_rules',
              id: 'rules-' + round,
              args: { path: 'pages/home', mode: 'merge' },
            },
          ],
        });
      if (round === 2)
        return new AIMessage({
          content: '',
          tool_calls: [
            {
              name: 'inspect_preview',
              id: 'final-shot',
              args: { entryPath: path },
            },
          ],
        });
      assert.equal(round, 4);
      const receipt = JSON.parse(messages.filter(ToolMessage.isInstance).at(-1)!.text);
      assert.equal(receipt.reused, true);
      assert.equal(receipt.scope, 'local');
      return new AIMessage('本轮文案与最终截图已核对，完成。');
    },
    question,
    { maxTurns: 8 },
  );
  assert.deepEqual(checks, [[directory, 'block']]);
});

test('明确全量验收和其他页面保持请求范围，不套用局部区块结果', async () => {
  for (const text of [question + '，请执行整页规则验收', question]) {
    const f = fixture();
    f.tools.localSelfCheckEligible = async () => false;
    f.tools.localRuleDirectory = async () => 'pages/home/blocks/card';
    const checks: unknown[][] = [];
    f.tools.rules = async (...args) => {
      checks.push(args);
      return '{"ok":true}';
    };
    const requested = text === question ? 'pages/other' : 'pages/home';
    await graph(
      f.tools,
      (_messages, round) =>
        round === 1
          ? new AIMessage({
              content: '',
              tool_calls: [
                { name: 'check_rules', id: 'explicit', args: { path: requested, mode: 'merge' } },
              ],
            })
          : new AIMessage('已核对'),
      text,
    );
    assert.deepEqual(checks, [[requested, 'merge']]);
  }
});
