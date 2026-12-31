import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ruleRecorder } from '../src/functions/d2c/rules/record';
import { createGenerationTools } from '../src/functions/d2c/run/tools';
import { ToolIssue } from '../src/functions/d2c/run/toolFeedback';

import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { FakeToolCallingModel } from 'langchain';
import { runAgent } from '../src/functions/d2c/run/agent/agent';
import { currentRuleDesignUrls } from '../src/functions/d2c/run/agent/ruleDesignUrls';
import { nativeScanReport } from '../src/functions/d2c/run/ruleScan/report';

const execute = promisify(execFile);
const block = 'page/blocks/card';
const rootNodeId = '2:1';
const imagePath = 'static/theme-page/icon.png';
const imageUrl = 'https://images.example.test/opaque.png';
const manifestPath = '.d2c-cache/design/slice-manifest-page.json';
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
type Report = {
  ok: boolean;
  violations: Array<{ rule: string; nodeId: string; actual?: string }>;
  warnings: Array<{ rule: string; reason: string }>;
  platformAssetView?: { references: number };
};

/** 真实固定脚本只读合成设计缓存；可信切图清单从稳定文件恢复，不请求 Figma/Token/网络。 */
async function fixture(t: TestContext, target: 'h5' | 'rn', frozenChecker?: string) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'block-scope-')));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const workspace = path.join(directory, 'workspace');
  const resources = path.join(directory, 'resources');
  const skill = target === 'h5' ? 'pp-d2c' : 'pp-d2c-rn';
  const bin = path.join(resources, 'templates/skills', skill, 'bin');
  await fs.cp(path.resolve('pixelprint/templates/skills', skill, 'bin'), bin, { recursive: true });
  await fs.cp(
    path.resolve('pixelprint/templates/skills', skill, 'rules'),
    path.join(bin, '../rules'),
    { recursive: true },
  );
  const script = path.join(bin, 'check-rules.mjs');
  const callsFile = path.join(directory, 'calls.ndjson');
  const original = await fs.readFile(frozenChecker ?? script, 'utf8');
  // Observe both real script processes, including the temporary CDN view, without replacing checks.
  await fs.writeFile(
    script,
    `import { appendFileSync as scopeTrace } from 'node:fs';\n` +
      `scopeTrace(${JSON.stringify(callsFile)}, JSON.stringify({args:process.argv.slice(2),cwd:process.cwd()})+'\\n');\n` +
      original.replace(/^#![^\n]*\n/, ''),
  );
  const write = async (relative: string, content: string | Buffer) => {
    const filename = path.join(workspace, relative);
    await fs.mkdir(path.dirname(filename), { recursive: true });
    await fs.writeFile(filename, content);
  };
  const design = {
    id: '1:2',
    type: 'FRAME',
    name: 'page',
    children: [
      {
        id: rootNodeId,
        type: 'FRAME',
        name: 'sub-card',
        children: [
          { id: '2:2', type: 'TEXT', name: 'owned text', characters: 'card' },
          { id: '2:3', type: 'RECTANGLE', name: 'img-icon', fills: [{ type: 'IMAGE' }] },
        ],
      },
      {
        id: '3:1',
        type: 'FRAME',
        name: 'sub-sibling',
        children: [
          { id: '3:2', type: 'TEXT', name: 'missing sibling text', characters: 'sibling' },
          { id: '3:3', type: 'RECTANGLE', name: 'img-sibling', fills: [{ type: 'IMAGE' }] },
          { id: '3:4', type: 'VECTOR', name: 'different sibling structure' },
        ],
      },
    ],
  };
  const image = Buffer.alloc(24);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(image);
  image.writeUInt32BE(1, 16);
  image.writeUInt32BE(1, 20);
  const manifest = JSON.stringify({
    themes: [
      {
        slug: 'page',
        hit: 1,
        miss: 0,
        confirmed: true,
        entries: [{ nodeId: '2:3', filename: 'icon.png', filepath: imagePath }],
      },
    ],
  });
  const source =
    target === 'h5'
      ? `export default function Card(){return <div data-node-id="2:1"><span data-node-id="2:2">card</span><img data-node-id="2:3" src="${imageUrl}"/><div data-node-id="3:1"/></div>;}`
      : `import { View, Text, Image } from 'react-native'; export default function Card(){return <View data-node-id="2:1"><Text data-node-id="2:2">card</Text><Image data-node-id="2:3" source={{uri:'${imageUrl}'}}/><View data-node-id="3:1"/></View>;}`;
  await write('pp-d2c.config.json', JSON.stringify({ unit: { scale: 1 } }));
  await write('.d2c-cache/design/nodes/1_2.json', JSON.stringify({ _depth: null, node: design }));
  await write(manifestPath, manifest);
  await write(imagePath, image);
  await write(`${block}/index.tsx`, source);
  await write(`${block}/rule-hits.json`, '{}');
  await write(`${block}/assets.txt`, '- icon.png nodeId=2:3');
  await write('page/rule-hits.json', '{}');
  await write('page/assets.txt', 'Page root has no images.');
  await write(
    'page/index.tsx',
    target === 'h5'
      ? `import Card from './blocks/card'; export default () => <Card/>;`
      : `import {View,ScrollView} from 'react-native'; import Card from './blocks/card'; export default () => <View><ScrollView><Card/></ScrollView></View>;`,
  );
  const calls = async (): Promise<Array<{ args: string[]; cwd: string }>> => {
    try {
      return (await fs.readFile(callsFile, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  };
  const check = async (
    mode: 'block' | 'merge',
    scoped = false,
    extraArgs: string[] = [],
  ): Promise<Report> => {
    const args = [
      script,
      `--${mode}`,
      path.join(workspace, mode === 'block' ? block : 'page'),
      '--cache-key',
      'design',
    ];
    if (scoped) args.push('--root', rootNodeId);
    args.push(...extraArgs);
    let output: string;
    try {
      output = (await execute(process.execPath, args, { cwd: workspace })).stdout;
    } catch (error) {
      const failure = error as { code: number; stdout: string; stderr: string };
      assert.equal(failure.code, 1, failure.stderr);
      output = failure.stdout;
    }
    return JSON.parse(output);
  };
  const record = ruleRecorder({
    target,
    resource: 'rev',
    scope: 'p:e',
    sessionId: 's',
    runId: 'r',
  });
  const runtime = (
    figmaUrl = 'https://www.figma.com/design/design/Page?node-id=1-2',
    cachedFetch = false,
    references: Array<{ path: string; kind: 'internal' | 'source'; sha256: string }> = [],
    trackLocalEditEvidence = false,
  ) =>
    createGenerationTools({
      ruleRecord: record,
      restored: {
        directory,
        workspace,
        resources,
        skill: '',
        skillFile: '',
        configHash: 'config',
        bundleHash: 'bundle',
        dispose: async () => {},
      },
      figmaUrl,
      target,
      trackLocalEditEvidence,
      proxyUrl: 'http://unused.test:8080',
      allowedHosts: [],
      textFileBytes: 65536,
      uploadBytes: 65536,
      signal: new AbortController().signal,
      savedFiles: [
        ...references,
        { path: imagePath, kind: 'asset', size: image.length, sha256: sha(image) },
        { path: manifestPath, kind: 'internal', sha256: sha(manifest) },
      ],
      reusableLegacyManifests: [manifestPath],
      assetUrls: () => ({ [imagePath]: imageUrl }),
      token: async () =>
        cachedFetch
          ? 'offline-cache-test'
          : assert.fail('rule checks must not request credentials'),
      redact: (value) => value,
      save: async () => {},
      saveFlatPair: async () => {},
      saveBinary: async () => {},
      remove: async () => {},
      assertLease: async () => {},
    });
  return { workspace, source, design, write, calls, check, runtime, record };
}

test('Lottie reuses only successful merge checks for unchanged inputs', async (t) => {
  const checker = path.join(
    await fs.mkdtemp(path.join(os.tmpdir(), 'animation-check-')),
    'check.mjs',
  );
  t.after(() => fs.rm(path.dirname(checker), { recursive: true, force: true }));
  await fs.writeFile(
    checker,
    `console.log(JSON.stringify({ok:true,checked:[],skipped:[],warnings:[],violations:[]}))`,
  );
  const f = await fixture(t, 'h5', checker);
  const file = 'lottie/demo.js';
  const data = 'export default {};';
  await f.write(file, data);
  await f.write('page/index.tsx', f.source);
  const { tools } = await f.runtime(undefined, false, [
    { path: file, kind: 'source', sha256: sha(data) },
  ]);
  const first = await tools.rules('page', 'merge');
  assert.equal(report(first).ok, true, first);
  const count = (await f.calls()).length;
  assert.ok(count > 0);
  assert.equal(await tools.rules('page', 'merge'), first);
  assert.equal((await f.calls()).length, count);
  await tools.write('page/extra.js', 'export default 1;');
  await tools.rules('page', 'merge');
  assert.ok((await f.calls()).length > count);
});

/** 运行工具失败信封保留的仍是真实检查报告。 */
function report(output: string): Report {
  const parsed = JSON.parse(output);
  const value = parsed.report ? JSON.parse(parsed.report) : parsed;
  assert.ok(Array.isArray(value.violations));
  assert.ok(
    !value.warnings?.some((warning: { reason: string }) => /rule crashed/.test(warning.reason)),
    output,
  );
  return value;
}

for (const target of ['h5', 'rn'] as const) {
  test(`${target}: real script trusted root prevents leaked sibling DOM from widening the inferred LCA`, async (t) => {
    const f = await fixture(t, target);
    const inferred = await f.check('block');
    assert.ok(inferred.violations.some((hit) => hit.nodeId === '3:2' && hit.rule === 'R21'));
    const scoped = await f.check('block', true);
    assert.ok(
      scoped.warnings.some(
        (warning) => warning.rule === 'scope' && warning.reason.includes('2:1(--root)'),
      ),
    );
    assert.ok(!scoped.violations.some((hit) => ['3:2', '3:3'].includes(hit.nodeId)));
    assert.ok(
      scoped.violations.some((hit) => hit.nodeId === '3:1' && hit.rule === 'R21'),
      'out-of-scope DOM itself must remain invalid',
    );
    await f.write(`${block}/index.tsx`, f.source.replace('data-node-id="2:2"', ''));
    assert.ok(
      (await f.check('block', true)).violations.some(
        (hit) => hit.nodeId === '2:2' && hit.rule === 'R21',
      ),
    );
    const merged = await f.check('merge');
    assert.ok(merged.violations.some((hit) => hit.nodeId === '3:2' && hit.rule === 'R21'));
    assert.ok(merged.violations.some((hit) => hit.nodeId === '3:3' && hit.rule === 'R02'));
  });

  test(`${target}: real generation tools bind both original/CDN script calls and never scope a page merge`, async (t) => {
    const f = await fixture(t, target);
    const runtime = await f.runtime();
    const scoped = report(await runtime.tools.rules(block, 'block', { rootNodeId }));
    const calls = await f.calls();
    assert.equal(calls.length, 2, 'must run the original and published-image view');
    assert.notEqual(calls[0].cwd, calls[1].cwd);
    for (const call of calls) {
      assert.equal(call.args.filter((arg) => arg === '--root').length, 1);
      assert.equal(call.args[call.args.indexOf('--root') + 1], rootNodeId);
    }
    assert.equal(scoped.platformAssetView?.references, 1);
    assert.ok(!scoped.violations.some((hit) => ['3:2', '3:3'].includes(hit.nodeId)));
    assert.ok(scoped.violations.some((hit) => hit.nodeId === '3:1'));
    assert.equal(await fs.readFile(path.join(f.workspace, block, 'index.tsx'), 'utf8'), f.source);
    await assert.rejects(
      runtime.tools.rules('page', 'merge', { rootNodeId }),
      (error) => error instanceof ToolIssue && error.feedback.code === 'INVALID_ARGUMENT',
    );
    assert.equal((await f.calls()).length, 2, 'invalid merge must not invoke any script');
    assert.ok(!f.record.groups.has('IMG-reconcile'));
    const merged = report(await runtime.tools.rules('page', 'merge'));
    assert.equal(f.record.groups.get('IMG-reconcile')?.checks, 1);
    assert.equal(f.record.groups.get('GATE-cache-truncation')?.checks, 2);
    if (target === 'h5') assert.equal(f.record.groups.get('H5-BLOCK-DEPENDENCY')?.hits, 1);
    else assert.equal(f.record.groups.get('RN-IMAGE-COVERAGE')?.checks, 1);
    assert.equal(
      merged.violations.some((hit) => hit.rule === 'H5-BLOCK-DEPENDENCY'),
      target === 'h5',
    );
    const mergeCalls = (await f.calls()).slice(2);
    assert.equal(mergeCalls.length, 2);
    for (const call of mergeCalls) assert.ok(!call.args.includes('--root'));
    assert.ok(merged.violations.some((hit) => hit.nodeId === '3:2' && hit.rule === 'R21'));
    assert.ok(merged.violations.some((hit) => hit.nodeId === '3:3' && hit.rule === 'R02'));
  });
}

/** 使用实际迁移文件的路径和字段，保留其他页面同名区块。 */
function mapping(...ids: string[]) {
  const renames = [
    {
      from: 'other/blocks/sub-card',
      to: 'other/blocks/card',
      originalName: 'sub-card',
      nodeId: '3:1',
    },
    ...ids.map((nodeId) => ({
      from: 'page/blocks/sub-card',
      to: block,
      originalName: 'sub-card',
      nodeId,
    })),
  ];
  return JSON.stringify({ version: 1, baseFileRevision: 2, fileRevision: 3, renames });
}

async function savedScan(
  tools: Awaited<ReturnType<typeof createGenerationTools>>['tools'],
  id: string,
) {
  const scan = await tools.scanRules!(block + '/rule-hits.json', id);
  const nativeReview = scan.pending.flatMap((item) =>
    item.nodeIds.map((nodeId) => ({
      rule: item.rule,
      nodeId,
      decision: 'not_applicable',
      reason: 'Fixture contains no additional design trigger.',
    })),
  );
  return nativeScanReport(
    scan,
    JSON.stringify({ nativeScan: { fingerprint: scan.fingerprint }, nativeReview }),
  );
}

for (const target of ['h5', 'rn'] as const) {
  test(`${target}: main Agent check_rules binds disk scope in both script processes`, async (t) => {
    const f = await fixture(t, target);
    const { tools } = await f.runtime();
    if (target === 'h5')
      await f.write(block + '/rule-hits.json', await savedScan(tools, rootNodeId));
    else await f.write('.d2c-cache/block-paths.json', mapping(rootNodeId));
    const model = new FakeToolCallingModel();
    model.bindTools = () => model;
    let called = false;
    model._generate = async () => {
      const message = called
        ? new AIMessage('已检查区块。')
        : new AIMessage({
            content: '',
            tool_calls: [
              {
                id: 'block-check',
                name: 'check_rules',
                args: {
                  path: block + '/',
                  mode: 'block',
                  scope: { rootNodeId: '3:1' },
                },
              },
            ],
          });
      called = true;
      return { generations: [{ text: message.text, message }] };
    };
    let output = '';
    await runAgent({
      model,
      tools,
      messages: [new HumanMessage('检查 card 区块。')],
      onMessage: async (message) => {
        if (ToolMessage.isInstance(message) && message.name === 'check_rules')
          output = message.text;
      },
      instructions: '',
      maxTurns: 5,
      contextBudgetTokens: 24000,
      signal: new AbortController().signal,
      assertLease: async () => {},
    });
    const calls = await f.calls();
    assert.equal(calls.length, 2);
    assert.notEqual(calls[0].cwd, calls[1].cwd);
    for (const call of calls) assert.deepEqual(call.args.slice(-2), ['--root', rootNodeId]);
    const checked = report(output);
    assert.equal(checked.platformAssetView?.references, 1);
    assert.ok(!checked.violations.some((hit) => ['3:2', '3:3'].includes(hit.nodeId)));
    assert.ok(checked.violations.some((hit) => hit.nodeId === '3:1' && hit.rule === 'R21'));
  });
}

test('unknown, stale and conflicting block evidence stop before check-rules starts', async (t) => {
  const f = await fixture(t, 'h5');
  const { tools } = await f.runtime();
  const check = () => tools.rules(block, 'block');
  const invalid = (error: unknown) =>
    error instanceof ToolIssue && error.feedback.code === 'INVALID_ARGUMENT';
  const mappingFile = '.d2c-cache/block-paths.json';
  const reportFile = block + '/rule-hits.json';
  await f.write(
    reportFile,
    JSON.stringify({ context: { rootNodeId }, hits: [{ nodeId: rootNodeId }] }),
  );
  await f.write(mappingFile, mapping());
  await assert.rejects(check, invalid);
  await f.write(mappingFile, mapping('99:1'));
  await assert.rejects(check, invalid);
  await f.write(mappingFile, mapping(rootNodeId, '3:1'));
  await assert.rejects(check, invalid);
  const saved = JSON.parse(await savedScan(tools, rootNodeId));
  await f.write(reportFile, JSON.stringify(saved));
  await f.write(mappingFile, mapping('3:1'));
  await assert.rejects(check, invalid);
  await f.write(mappingFile, mapping(rootNodeId));
  await f.write(reportFile, JSON.stringify({ ...saved, block: 'other/blocks/card' }));
  await assert.rejects(check, invalid);
  saved.nativeScan.fingerprint = 'stale';
  await f.write(reportFile, JSON.stringify(saved));
  assert.match(await check(), /GATE-native-rule-scan/);
  assert.deepEqual(await f.calls(), []);
});

for (const id of ['I2:1;4:1', 'instance-a/library:card']) {
  test(`restored block scope preserves the exact instance ID ${id}`, async (t) => {
    const f = await fixture(t, 'rn');
    f.design.children[0].id = id;
    await f.write(
      '.d2c-cache/design/nodes/1_2.json',
      JSON.stringify({ _depth: null, node: f.design }),
    );
    await f.write(block + '/index.tsx', f.source.replace(rootNodeId, id));
    const { tools } = await f.runtime();
    await f.write(block + '/rule-hits.json', await savedScan(tools, id));
    await f.write('.d2c-cache/block-paths.json', mapping(id));
    const result = report(await tools.rules(block, 'block'));
    assert.ok(
      result.warnings.some((w) => w.rule === 'scope' && w.reason.includes(id + '(--root)')),
    );
    assert.ok(!result.violations.some((hit) => hit.nodeId === '3:2'));
    assert.ok(result.violations.some((hit) => hit.nodeId === '3:1'));
  });
}

for (const managed of [false, true])
  test(
    managed
      ? '验收编排只执行一次整页合并，拒绝重复检查代替修复'
      : '旧工具接入时两次页面检查仍限于绑定区块，主动写页面后恢复 merge',
    async (t) => {
      const f = await fixture(t, 'h5');
      const page = 'pages/home';
      const directory = page + '/blocks/card';
      const entry = page + '/index.tsx';
      await fs.mkdir(path.join(f.workspace, 'pages'));
      await fs.rename(path.join(f.workspace, 'page'), path.join(f.workspace, page));
      const markup = `<div data-node-id="2:1">card<img data-node-id="2:3" src="${imageUrl}"/></div>`;
      await f.write(directory + '/index.tsx', 'export default () => ' + markup);
      await f.write(entry, 'export default () => <main>' + markup + '</main>');
      await f.write(
        '.d2c-cache/block-paths.json',
        mapping(rootNodeId).replaceAll('page/blocks', page + '/blocks'),
      );
      const { tools } = await f.runtime();
      const text =
        '补上卡片背景图，卡片随数量拉伸（https://www.figma.com/design/design/Card?node-id=2-1）。';
      const request = { path: page, mode: 'merge' };
      const expected = { path: directory, mode: 'block' };
      const steps = [
        {
          name: 'edit_file',
          args: { path: directory + '/index.tsx', oldText: '>card<', newText: '>six<' },
        },
        { name: 'inspect_preview', args: { entryPath: entry } },
        { name: 'check_rules', args: request },
        { name: 'check_rules', args: request },
        {
          name: 'write_file',
          args: { path: page + '/shared.scss', content: 'main { padding: 4px; }' },
        },
        { name: 'check_rules', args: request },
      ];
      let index = 0;
      const model = new FakeToolCallingModel();
      model.bindTools = () => model;
      model._generate = async () => {
        const step = steps[index++];
        const message = step
          ? new AIMessage({ content: '', tool_calls: [{ ...step, id: 'step-' + index }] })
          : new AIMessage('检查完成');
        return { generations: [{ text: message.text, message }] };
      };
      const receipts: string[] = [];
      const dispatched: unknown[] = [];
      const screenshots: string[] = [];
      const result = await runAgent({
        model,
        tools: {
          ...tools,
          acceptanceSnapshot: managed ? tools.acceptanceSnapshot : undefined,
          preview: {
            inspect: async (file) => {
              assert.equal(file, entry);
              assert.match(await fs.readFile(path.join(f.workspace, entry), 'utf8'), />six</);
              screenshots.push(file!);
              return JSON.stringify({ ok: true, entryPath: entry, fileRevision: 2 });
            },
            build: async () => assert.fail(),
            needsInspection: async () => false,
          },
        },
        messages: [new HumanMessage({ id: 'admission', content: text })],
        reasoningUserText: text,
        reasoningAdmissionId: 'admission',
        reasoningContext: { hasDesign: true, hasSourceFiles: true },
        onMessage: async (message) => {
          if (AIMessage.isInstance(message))
            for (const call of message.tool_calls ?? []) {
              if (call.name === 'check_rules') dispatched.push(call.args);
            }
          if (ToolMessage.isInstance(message) && message.name === 'check_rules')
            receipts.push(message.text);
        },
        instructions: '',
        maxTurns: 10,
        contextBudgetTokens: 100000,
        signal: new AbortController().signal,
        assertLease: async () => {},
      });
      assert.deepEqual(screenshots, [entry]);
      if (managed) {
        assert.equal(result.acceptance?.status, 'failed');
        assert.deepEqual(dispatched, [request]);
        assert.equal(receipts.length, 1);
        assert.ok(report(receipts[0]).violations.some((hit) => hit.nodeId === '3:2'));
        assert.deepEqual(
          (await f.calls()).map((c) => c.args[0]),
          ['--merge', '--merge'],
        );
        assert.equal(index, 3);
        return;
      }
      assert.deepEqual(dispatched, [expected, expected, request]);
      assert.deepEqual(
        receipts.map((r) => JSON.parse(r).actualScope),
        [expected, expected, undefined],
      );
      for (const r of receipts.slice(0, 2)) {
        assert.ok(report(r).violations.some((hit) => hit.nodeId === '2:2'));
        assert.ok(!report(r).violations.some((hit) => hit.nodeId === '3:2'));
      }
      assert.ok(report(receipts[2]).violations.some((hit) => hit.nodeId === '3:2'));
      const calls = await f.calls();
      assert.deepEqual(
        calls.map((c) => c.args[0]),
        ['--block', '--block', '--block', '--block', '--merge', '--merge'],
      );
      for (const c of calls.slice(0, 4)) assert.deepEqual(c.args.slice(-2), ['--root', rootNodeId]);
    },
  );

test('规则范围记录包含样式、删除、其他区块和共享依赖', async (t) => {
  for (const external of ['page/blocks/banner/index.css', 'shared/theme.ts', 'page/index.tsx']) {
    const f = await fixture(t, 'rn');
    const { tools } = await f.runtime();
    assert.equal(await tools.onlyWroteBlock!(block), false);
    await tools.write(block + '/badge.css', '.badge { color: red; }');
    assert.equal(await tools.onlyWroteBlock!(block), true);
    await tools.write('page/.d2c-tasks.md', '检查');
    if (external.endsWith('.tsx')) await tools.remove(external);
    else await tools.write(external, '/* shared */');
    await tools.remove(block + '/badge.css');
    assert.equal(await tools.onlyWroteBlock!(block), false);
  }
});

// The public replay uses synthetic nodes and Figma URLs only.
for (const target of ['h5', 'rn'] as const) {
  test(`${target}: authenticated reference fetch enables only the four matching reverse R21 labels`, async (t) => {
    const f = await fixture(t, target);
    await f.write('.d2c-cache/block-paths.json', mapping(rootNodeId));
    const base = 'https://www.figma.com/design/design/?node-id=';
    const reference = base + '8-1',
      other = base + '9-1';
    const ids = ['8:11', '8:12', '8:13', '8:14'];
    const words = ['Claim', 'Soon', 'Redeem', 'Tomorrow'];
    const refTree = {
      id: '8:1',
      type: 'FRAME',
      name: 'states',
      children: ids.map((id, i) => ({ id, type: 'TEXT', characters: words[i], name: words[i] })),
    };
    const refPath = '.d2c-cache/design/nodes/8_1.json';
    const writeRef = (depth: number | null, tree = refTree) =>
      f.write(refPath, JSON.stringify({ _depth: depth, node: tree }));
    await writeRef(null);
    const Tag = target === 'h5' ? 'span' : 'Text';
    const states = ids
      .map((id, i) => `{state === ${i} && <${Tag} data-node-id="${id}">${words[i]}</${Tag}>}`)
      .join('');
    const sixCoupons = `{[0,1,2,3,0,2].map(state => <>${states}</>)}`;
    const source = f.source.replace(/<(?:div|View) data-node-id="3:1"\/>/, sixCoupons);
    await f.write(block + '/index.tsx', source);
    const { tools } = await f.runtime(undefined, true);
    const refs = (...links: string[]) => ({ userDesignUrls: links });
    const check = async (scope?: { userDesignUrls: string[] }) =>
      report(await tools.rules(block, 'block', scope));
    const r21 = (r: Report) =>
      r.violations
        .filter((v) => v.rule === 'R21')
        .map((v) => v.nodeId)
        .sort();
    const before = await check(refs(reference));
    assert.deepEqual(r21(before), ids);
    // Actual tool path. H5 fetches an explicit independent URL; RN fetches the node under the bound file.
    const fetched = await tools.figma(
      'fetch-node',
      target === 'h5' ? { figmaUrl: reference, rootNodeId: '8:1' } : { nodeId: '8:1' },
    );
    assert.equal(JSON.parse(fetched).data.node.id, '8:1');
    assert.deepEqual(r21(await check()), ids);
    assert.deepEqual(
      r21(await check(refs(other, reference.replace('/design/design/', '/design/other/')))),
      ids,
    );
    // Let the graph inject only URLs from the current user admission into the real tool.
    const user = new HumanMessage({
      id: 'current-links',
      content: `Check the block ${base}2-1 using the states at ${reference}`,
    });
    const fake = new FakeToolCallingModel();
    fake.bindTools = () => fake;
    let checked = '';
    fake._generate = async () => {
      const message = checked
        ? new AIMessage('done')
        : new AIMessage({
            content: '',
            tool_calls: [{ id: 'rule', name: 'check_rules', args: { path: block, mode: 'block' } }],
          });
      return { generations: [{ text: message.text, message }] };
    };
    await runAgent({
      model: fake,
      tools,
      messages: [user],
      reasoningAdmissionId: user.id,
      reasoningUserText: user.text,
      onMessage: async (m) => {
        if (ToolMessage.isInstance(m) && m.name === 'check_rules') checked = m.text;
      },
      instructions: '',
      maxTurns: 5,
      contextBudgetTokens: 24000,
      signal: new AbortController().signal,
      assertLease: async () => {},
    });
    const good = report(checked);
    assert.deepEqual(r21(good), []);
    assert.deepEqual(
      good.violations,
      before.violations.filter((v) => v.rule !== 'R21'),
    );
    assert.deepEqual(good.warnings, before.warnings);
    assert.ok((await f.calls()).at(-1)?.args.includes('--r21-reference-text'));
    await f.write(
      block + '/index.tsx',
      source.replace('data-node-id="2:2"', '').replace('>Claim<', '>wrong<') +
        `\nconst extra=<${Tag} data-node-id="99:8">Claim</${Tag}>;`,
    );
    assert.deepEqual(r21(await check(refs(reference))), ['2:2', ids[0], '99:8']);
    await f.write(block + '/index.tsx', source);
    await writeRef(1);
    assert.deepEqual(r21(await check(refs(reference))), ids);
    await writeRef(null, { ...refTree, children: [...refTree.children, refTree.children[1]] });
    assert.deepEqual(r21(await check(refs(reference))), [ids[1]]);
    await writeRef(null, {
      ...refTree,
      children: refTree.children.map((n, i) => (i === 0 ? { ...n, type: 'FRAME' } : n)),
    });
    assert.deepEqual(r21(await check(refs(reference))), [ids[0]]);
  });
}

test('reference URLs come only from this user admission or its applied guidance', () => {
  const a = 'https://www.figma.com/design/doc/?node-id=1-2',
    b = a.replace('1-2', '4-5');
  const human = (id: string, text: string) => new HumanMessage({ id, content: text });
  const history = [human('prior', b), human('entry', a), new AIMessage(b), human('platform', b)];
  assert.deepEqual(currentRuleDesignUrls(history, 'entry', []), [a]);
  assert.deepEqual(currentRuleDesignUrls(history, 'entry', ['prior']), [a]);
  assert.deepEqual(currentRuleDesignUrls([...history, human('new', b)], 'entry', ['new']), [b]);
  assert.deepEqual(currentRuleDesignUrls([...history, human('new', 'stop')], 'entry', ['new']), []);
  assert.deepEqual(currentRuleDesignUrls(history, 'entry', ['missing']), []);
  assert.deepEqual(currentRuleDesignUrls(history, undefined, []), []);
});

// Reference text admission is independent of whether forward design coverage is scoped.
for (const target of ['h5', 'rn'] as const) {
  for (const variant of ['page-block', 'real-block', 'merge'] as const) {
    test(`${target}: ${variant} admits protected literal reference evidence without narrowing coverage`, async (t) => {
      const f = await fixture(t, target);
      const mode = variant === 'merge' ? 'merge' : 'block';
      const product = variant === 'real-block' ? block : 'page';
      if (variant === 'real-block')
        await f.write('.d2c-cache/block-paths.json', mapping(rootNodeId));
      const reference = 'https://www.figma.com/design/design/?node-id=8-1';
      const ids = ['8:11', '8:12', '8:13', '8:14'];
      const words = ['Claim', 'Soon', 'Redeem', 'Tomorrow'];
      const refPath = '.d2c-cache/design/nodes/8_1.json';
      const cache = JSON.stringify({
        _depth: null,
        node: {
          id: '8:1',
          type: 'FRAME',
          children: ids.map((id, i) => ({ id, type: 'TEXT', characters: words[i] })),
        },
      });
      await f.write(refPath, cache);
      const Tag = target === 'h5' ? 'span' : 'Text';
      const states = ids
        .map((id, i) => `<${Tag} data-node-id="${id}">${words[i]}</${Tag}>`)
        .join('');
      const source = f.source.replace(/<(?:div|View) data-node-id="3:1"\/>/, states);
      await f.write(block + '/index.tsx', source);
      if (variant !== 'real-block') {
        await f.write(
          'page/index.tsx',
          f.source.replace(/(<(?:div|View) data-node-id="3:1"\/>)/, '$1' + states),
        );
      }
      const { tools } = await f.runtime(undefined, false, [
        { path: refPath, kind: 'internal', sha256: sha(cache) },
      ]);
      const before = report(await tools.rules(product, mode));
      assert.deepEqual(
        before.violations
          .filter((v) => ids.includes(v.nodeId))
          .map((v) => v.nodeId)
          .sort(),
        ids,
        JSON.stringify(before),
      );
      const user = new HumanMessage({
        id: 'reference-admission',
        content: `Check ${product} using ${reference}`,
      });
      const fake = new FakeToolCallingModel();
      fake.bindTools = () => fake;
      let checked = '';
      fake._generate = async () => {
        const message = checked
          ? new AIMessage('done')
          : new AIMessage({
              content: '',
              tool_calls: [
                { id: 'reference-check', name: 'check_rules', args: { path: product, mode } },
              ],
            });
        return { generations: [{ text: message.text, message }] };
      };
      await runAgent({
        model: fake,
        tools,
        messages: [user],
        reasoningAdmissionId: user.id,
        reasoningUserText: user.text,
        onMessage: async (m) => {
          if (ToolMessage.isInstance(m) && m.name === 'check_rules') checked = m.text;
        },
        instructions: '',
        maxTurns: 5,
        contextBudgetTokens: 24000,
        signal: new AbortController().signal,
        assertLease: async () => {},
      });
      const after = report(checked);
      assert.deepEqual(
        after.violations,
        before.violations.filter((v) => !ids.includes(v.nodeId)),
      );
      assert.deepEqual(after.warnings, before.warnings);
      if (variant !== 'real-block')
        assert.ok(
          after.violations.some((v) => v.rule === 'R21' && v.nodeId === '3:2'),
          'whole page forward coverage must remain',
        );
      const calls = await f.calls();
      assert.equal(calls.length, 4, 'original and CDN view each run the actual fixed script');
      for (const call of calls.slice(-2)) {
        assert.ok(call.args.includes(`--${mode}`));
        assert.equal(call.args.includes('--root'), variant === 'real-block');
        assert.equal(call.args.filter((arg) => arg === '--r21-reference-text').length, 4);
      }
      if (variant === 'real-block') {
        await tools.rules(product, mode, { rootNodeId, userDesignUrls: [reference] });
        for (const call of (await f.calls()).slice(-2))
          assert.equal(call.args.filter((arg) => arg === '--r21-reference-text').length, 4);
      }
      await tools.rules(product, mode, {
        userDesignUrls: [reference.replace('/design/design/', '/design/other/')],
      });
      for (const call of (await f.calls()).slice(-2))
        assert.ok(!call.args.includes('--r21-reference-text'));
      const beforeBadHost = (await f.calls()).length;
      await assert.rejects(
        tools.rules(product, mode, {
          userDesignUrls: [reference.replace('www.figma.com', 'untrusted.example')],
        }),
        (error: unknown) =>
          error instanceof Error &&
          error.cause instanceof Error &&
          /Invalid Figma design URL/.test(error.cause.message),
      );
      assert.equal((await f.calls()).length, beforeBadHost);
      // A protected digest is verified anew; changed/partial bytes cannot retain admission.
      await f.write(refPath, cache.replace('"_depth":null', '"_depth":1'));
      await tools.rules(product, mode, { userDesignUrls: [reference] });
      for (const call of (await f.calls()).slice(-2))
        assert.ok(!call.args.includes('--r21-reference-text'));
      await f.write(refPath, cache + ' ');
      await tools.rules(product, mode, { userDesignUrls: [reference] });
      for (const call of (await f.calls()).slice(-2))
        assert.ok(!call.args.includes('--r21-reference-text'));
      await f.write(refPath, cache);
      // Every occurrence within this product must agree, including another source file.
      await f.write(
        product + '/extra.tsx',
        `const bad=<${Tag} data-node-id="8:11">wrong</${Tag}>;`,
      );
      const bad = report(await tools.rules(product, mode, { userDesignUrls: [reference] }));
      assert.ok(bad.violations.some((v) => v.nodeId === '8:11'));
      for (const call of (await f.calls()).slice(-2)) {
        const admitted = call.args.flatMap((arg, i) =>
          arg === '--r21-reference-text' ? [call.args[i + 1]] : [],
        );
        assert.deepEqual(admitted.sort(), ids.slice(1));
      }
      await f.write(
        product + '/extra.tsx',
        `const bad=<${Tag} data-node-id="8:11">{dynamic}</${Tag}>;`,
      );
      await tools.rules(product, mode, { userDesignUrls: [reference] });
      for (const call of (await f.calls()).slice(-2)) {
        const admitted = call.args.flatMap((arg, i) =>
          arg === '--r21-reference-text' ? [call.args[i + 1]] : [],
        );
        assert.deepEqual(admitted.sort(), ids.slice(1));
      }
      if (mode === 'merge') {
        const count = (await f.calls()).length;
        await assert.rejects(
          tools.rules(product, mode, { rootNodeId, userDesignUrls: [reference] }),
          (error: unknown) =>
            error instanceof ToolIssue && error.feedback.code === 'INVALID_ARGUMENT',
        );
        assert.equal((await f.calls()).length, count);
      }
    });
  }
}

test('局部改动回执包含实际同步后的入口摘要，新资源引用仍走固定检查', async (t) => {
  const f = await fixture(t, 'h5');
  const page = 'pages/home';
  const blockFile = page + '/blocks/card/index.tsx';
  const entry = page + '/index.tsx';
  await fs.mkdir(path.join(f.workspace, 'pages'));
  await fs.rename(path.join(f.workspace, 'page'), path.join(f.workspace, page));
  const markup = '<div data-node-id="2:1">old</div>';
  const blockCode = 'export default () => ' + markup;
  const pageCode = 'export default () => <main>' + markup + '</main>';
  await f.write(blockFile, blockCode);
  await f.write(entry, pageCode);
  const { tools } = await f.runtime(
    undefined,
    false,
    [
      { path: blockFile, kind: 'source', sha256: sha(blockCode) },
      { path: entry, kind: 'source', sha256: sha(pageCode) },
    ],
    true,
  );
  const receipt = JSON.parse(await tools.write(blockFile, blockCode.replace('old', 'new')));
  const actualEntry = await fs.readFile(path.join(f.workspace, entry), 'utf8');
  assert.equal(actualEntry, pageCode.replace('old', 'new'));
  assert.deepEqual(receipt.flatSync, {
    block: blockFile,
    entry,
    entryChanged: true,
    entrySha256: sha(actualEntry),
  });
  assert.equal(await tools.localSelfCheckEligible?.(), true);
  assert.deepEqual(await tools.localPreviewTarget?.(), { entry, design: true });
  await tools.write(blockFile, blockCode.replace('2:1', '2:2'));
  assert.equal(await tools.localSelfCheckEligible?.(), false);
});

for (const target of ['h5', 'rn'] as const) {
  test(`${target}: primary page coverage and explicit reference styles use separate node sets`, async (t) => {
    const f = await fixture(t, target);
    // A standalone fetched block overwrites the merged cache's parent pointer.
    // It must not disconnect main-page descendants from positive coverage.
    await f.write(
      '.d2c-cache/design/nodes/2_1.json',
      JSON.stringify({ _depth: null, node: f.design.children[0] }),
    );
    const refPath = '.d2c-cache/design/nodes/8_1.json';
    const cache = JSON.stringify({
      _depth: null,
      node: {
        id: '8:1',
        type: 'FRAME',
        name: 'reference',
        children: [
          {
            id: '8:11',
            type: 'TEXT',
            name: 'reference label',
            characters: 'Claim',
            fills: [{ type: 'SOLID', color: { r: 1, g: 0, b: 0 } }],
          },
          { id: '8:12', type: 'TEXT', name: 'unused reference text', characters: 'Unused' },
          { id: '8:13', type: 'RECTANGLE', name: 'img-unused', fills: [{ type: 'IMAGE' }] },
        ],
      },
    });
    await f.write(refPath, cache);
    const tag =
      target === 'h5'
        ? '<span className="reference" data-node-id="8:11">Claim</span>'
        : '<Text style={styles.reference} data-node-id="8:11">Claim</Text>';
    await f.write(
      block + '/index.tsx',
      f.source.replace(/<(?:div|View) data-node-id="3:1"\/>/, tag),
    );
    const stylePath = block + (target === 'h5' ? '/index.scss' : '/styles.ts');
    const style =
      target === 'h5'
        ? '.reference { color: #000000; }'
        : "import { StyleSheet } from 'react-native'; export const styles = StyleSheet.create({ reference: { color: '#000000' } });";
    await f.write(stylePath, style);
    await f.write('.d2c-cache/block-paths.json', mapping(rootNodeId));
    const { tools } = await f.runtime(undefined, false, [
      { path: refPath, kind: 'internal', sha256: sha(cache) },
    ]);
    const reference = 'https://www.figma.com/design/design/?node-id=8-1';
    for (const mode of ['block', 'merge'] as const) {
      const product = mode === 'block' ? block : 'page';
      const checked = report(await tools.rules(product, mode, { userDesignUrls: [reference] }));
      assert.ok(
        checked.violations.some((v) => v.rule === 'R06' && v.nodeId === '8:11'),
        JSON.stringify(checked),
      );
      assert.ok(
        !checked.violations.some((v) => ['8:12', '8:13'].includes(v.nodeId)),
        'unused reference nodes are not required',
      );
      assert.ok(
        !checked.violations.some((v) => v.rule === 'R21' && v.nodeId === '8:11'),
        'real literal provenance survives block pruning',
      );
      if (mode === 'merge') {
        assert.ok(
          checked.violations.some((v) => v.rule === 'R02' && v.nodeId === '3:3'),
          'main page image remains required',
        );
        assert.ok(
          checked.violations.some((v) => v.rule === 'R21' && v.nodeId === '3:2'),
          'main page text remains required',
        );
      }
      for (const call of (await f.calls()).slice(-2)) {
        assert.equal(call.args[call.args.indexOf('--main-root') + 1], '1:2');
        assert.equal(call.args.includes('--root'), mode === 'block');
      }
    }
    await f.write(stylePath, style.replace('#000000', '#ff0000'));
    const passed = report(await tools.rules(block, 'block', { userDesignUrls: [reference] }));
    assert.equal(passed.ok, true, JSON.stringify(passed));
    await f.write(
      block + '/index.tsx',
      f.source
        .replace('data-node-id="2:2"', '')
        .replace(/<(?:div|View) data-node-id="3:1"\/>/, tag),
    );
    const missingPrimary = report(
      await tools.rules('page', 'merge', { userDesignUrls: [reference] }),
    );
    assert.ok(
      missingPrimary.violations.some((v) => v.rule === 'R21' && v.nodeId === '2:2'),
      'a standalone block cache must not erase main descendants',
    );
    await f.write(
      block + '/index.tsx',
      f.source.replace(/<(?:div|View) data-node-id="3:1"\/>/, tag.replace('Claim', 'Wrong')),
    );
    const wrong = report(await tools.rules(block, 'block', { userDesignUrls: [reference] }));
    assert.ok(wrong.violations.some((v) => v.rule === 'R21' && v.nodeId === '8:11'));
  });
}

/** 真实旧冻结入口快照，依赖仍使用包内真实 RN 规则；不依赖测试时的 git HEAD。 */
test('rn: frozen parser ignores main-root without changing legacy scope or provenance', async (t) => {
  const legacy = path.resolve('test/fixtures/check-rules-rn-before-main-root.mjs');
  const f = await fixture(t, 'rn', legacy);
  const referencePath = '.d2c-cache/design/nodes/8_1.json';
  const reference = JSON.stringify({
    _depth: null,
    node: {
      id: '8:1',
      type: 'FRAME',
      children: [
        { id: '8:11', type: 'TEXT', characters: 'Claim' },
        { id: '8:12', type: 'TEXT', characters: 'Unused' },
        { id: '8:13', type: 'RECTANGLE', name: 'img-reference', fills: [{ type: 'IMAGE' }] },
      ],
    },
  });
  await f.write(referencePath, reference);
  await f.write(
    block + '/index.tsx',
    f.source.replace(
      '</View>;}',
      '<Text data-node-id="8:11">Claim</Text><View data-node-id="99:1"/></View>;}',
    ),
  );
  const { tools } = await f.runtime(undefined, false, [
    { path: referencePath, kind: 'internal', sha256: sha(reference) },
  ]);
  for (const mode of ['block', 'merge'] as const) {
    const scoped = mode === 'block';
    // Existing reference arguments are identical on both sides. Only main-root is new.
    const existing = ['--r21-reference-text', '8:11'];
    const baseline = await f.check(mode, scoped, existing);
    const candidate = await f.check(mode, scoped, ['--main-root', '1:2', ...existing]);
    assert.deepEqual(candidate, baseline, 'unknown option must not change any old rule evidence');
    assert.equal(candidate.ok, false);
    assert.ok(
      candidate.violations.some((v) => v.rule === 'R21' && v.nodeId === '99:1'),
      'fabricated ID remains rejected',
    );
    const checked = report(
      await tools.rules(scoped ? block : 'page', mode, {
        ...(scoped ? { rootNodeId } : {}),
        userDesignUrls: ['https://www.figma.com/design/design/?node-id=8-1'],
      }),
    );
    assert.equal(checked.ok, false, 'restored old package must not manufacture a passing report');
    assert.deepEqual(
      checked.violations.filter((v) => v.rule === 'R21'),
      baseline.violations.filter((v) => v.rule === 'R21'),
    );
    if (!scoped) {
      for (const nodeId of ['3:3', '8:13'])
        assert.ok(
          checked.violations.some((v) => v.rule === 'R02' && v.nodeId === nodeId),
          'legacy whole-cache image coverage remains',
        );
      for (const nodeId of ['3:2', '8:12'])
        assert.ok(
          checked.violations.some((v) => v.rule === 'R21' && v.nodeId === nodeId),
          'legacy whole-cache text coverage remains',
        );
    }
    for (const call of (await f.calls()).slice(-2)) {
      assert.equal(call.args[call.args.indexOf('--main-root') + 1], '1:2');
      assert.equal(call.args.includes('--root'), scoped);
      assert.equal(call.args.filter((arg) => arg === '--r21-reference-text').length, 1);
    }
  }
});

test('H5 保存时就地展开四段 SCSS，保留区块并拦截后续未合并的修改', async (t) => {
  const f = await fixture(t, 'h5');
  const runtime = await f.runtime();
  const names = ['bundle', 'qiangquan', 'benefits', 'toolbox'];
  for (const name of names)
    await runtime.tools.write(
      'page/blocks/' + name + '/index.scss',
      '.' + name + ' { display: block; }',
    );
  const entry = 'page/index.scss';
  const receipt = JSON.parse(
    await runtime.tools.write(
      entry,
      '.before {}\n' +
        names.map((name) => "@import './blocks/" + name + "/index.scss';").join('\n') +
        '\n.after {}',
    ),
  );
  const content = await fs.readFile(path.join(f.workspace, entry), 'utf8');
  assert.equal(receipt.sha256, sha(content));
  assert.deepEqual(content.match(/\.\w+/g), [
    '.before',
    ...names.map((name) => '.' + name),
    '.after',
  ]);
  assert.doesNotMatch(content, /blocks|@import/);
  assert.equal(
    await fs.readFile(path.join(f.workspace, 'page/blocks/bundle/index.scss'), 'utf8'),
    '.bundle { display: block; }',
  );
  assert.deepEqual((await runtime.delivery(false)).problems, []);
  await runtime.tools.write(entry, "@use './blocks/bundle/index.scss';");
  assert.match((await runtime.delivery(false)).problems.join(), /index.scss.*blocks/);
});

for (const platform of ['rn'] as const) {
  test(platform + ' 交付保留组合模式和独立样式', async (t) => {
    const f = await fixture(t, platform);
    const runtime = await f.runtime();
    assert.match(runtime.tools.outputPlan!, /merge.mode=component。/);
    await runtime.tools.write('page/blocks/header/index.tsx', 'export default () => null;');
    await runtime.tools.write('page/styles.ts', 'export default {};');
    await runtime.tools.write(
      'page/index.tsx',
      "import Header from './blocks/header'; import styles from './styles'; export default () => <Header/>;",
    );
    assert.deepEqual((await runtime.delivery(true)).problems, []);
  });
}
