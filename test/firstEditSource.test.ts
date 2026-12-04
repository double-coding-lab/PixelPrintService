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
import { messageDesignUrls } from '../src/functions/d2c/run/designContext';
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
const edit = () =>
  new AIMessage({
    content: '',
    tool_calls: [
      { name: 'edit_file', id: 'edit', args: { path, oldText: 'ButtonFixture', newText: '确定' } },
    ],
  });

for (const conflict of [false, true]) {
  test('真实 runAgent 首轮直接编辑，隐式版本绑定预读快照，冲突=' + conflict, async () => {
    const f = fixture([path, 'components/Button.tsx']);
    const rounds = await graph(f.tools, (messages, round) => {
      const notes = messages.filter((m) => m.text.includes(marker));
      if (round === 1) {
        assert.equal(notes.length, 1);
        assert.ok(HumanMessage.isInstance(notes[0]));
        assert.match(notes[0].text, /候选/);
        assert.ok(notes[0].text.includes(hash(source)));
        assert.ok(notes[0].text.includes('ButtonFixture'));
        assert.equal(messages.at(-1)?.text, question);
        assert.ok(!messages.some(ToolMessage.isInstance));
        if (conflict) f.change(source + ' // external change');
        return edit();
      }
      assert.equal(notes.length, 0);
      const receipt = JSON.parse(messages.filter(ToolMessage.isInstance).at(-1)!.text);
      if (conflict) assert.equal(receipt.code, 'EDIT_REVISION_CONFLICT');
      else assert.equal(receipt.ok, true);
      return new AIMessage('完成');
    });
    assert.equal(rounds, 2);
    assert.deepEqual(f.reads, [path]);
    assert.deepEqual(f.versions, [hash(source)]);
    assert.equal(
      f.content(),
      conflict ? source + ' // external change' : source.replace('ButtonFixture', '确定'),
    );
  });
}

test('多页面只取显式或有历史依据的候选，初始清单免第二次 list', async () => {
  const f = fixture([path, other, 'styles.css']);
  f.tools.initialFiles = [path, other, 'styles.css'];
  const explicit = await firstEditSource(f.tools, question + ' ' + other, []);
  assert.equal(explicit?.path, other);
  assert.doesNotMatch(explicit!.note.text, /候选/);
  const recent = await firstEditSource(f.tools, question, previousRead(path, source));
  assert.equal(recent?.path, path);
  assert.match(recent!.note.text, /候选/);
  assert.ok(!recent!.note.text.includes('ButtonFixture'), '历史可见正文只提供当前版本指针');
  const preview = await firstEditSource(f.tools, question, [
    new AIMessage({
      content: '',
      tool_calls: [{ id: 'preview', name: 'inspect_preview', args: {} }],
    }),
    new ToolMessage({
      name: 'inspect_preview',
      tool_call_id: 'preview',
      content: JSON.stringify({ ok: true, entryPath: other }),
    }),
  ]);
  assert.equal(preview?.path, other);
  for (const text of [
    question,
    question + ' index.tsx',
    question + ' ' + path + ' ' + other,
    question + ' ../wrong.tsx',
    question + ' config.json',
    question + ' index.tsx.bak',
  ]) {
    assert.equal(await firstEditSource(f.tools, text, []), undefined);
  }
  assert.deepEqual(f.reads, [other, path, other]);
  assert.equal(f.lists(), 0);
});

test('保护路径、超长或无效回执、脱敏与截断均不提供编辑依据', async () => {
  for (const name of [
    '../bad.tsx',
    '/resources/a.tsx',
    '.d2c-cache/x.ts',
    'config/a.ts',
    'design-reference/x.tsx',
    'package.config.ts',
    'node_modules/lib/x.tsx',
    'public/sample.tsx',
    'check-report.ts',
    'templates/a.tsx',
  ]) {
    const f = fixture([name]);
    assert.equal(await firstEditSource(f.tools, question, []), undefined, name);
    assert.deepEqual(f.reads, []);
  }
  const f = fixture();
  for (const raw of [
    page(source, { nextOffset: source.length }),
    page(source, { offset: 3 }),
    page(source, { totalCharacters: 1000 }),
    page(source, { sha256: hash('secret') }),
    page(source, { path: other }),
    page(source, { error: 'denied' }),
    '{',
    page('x'.repeat(8193)),
    'x'.repeat(60000),
  ]) {
    f.tools.read = async () => raw;
    assert.equal(await firstEditSource(f.tools, question, []), undefined);
  }
});

test('问答只发一次模型请求，预算超限或二次脱敏时不登记隐式版本', async () => {
  const f = fixture();
  assert.equal(
    await graph(
      f.tools,
      (messages) => {
        assert.ok(!messages.some((m) => m.text.includes(marker)));
        return new AIMessage('按钮说明');
      },
      '如何修改按钮文案？',
    ),
    1,
  );
  assert.equal(f.lists(), 0);
  for (const transform of [false, true]) {
    const f = fixture([path], transform ? source : '🚋🧩'.repeat(1800));
    await graph(
      f.tools,
      (messages, round) => {
        assert.ok(!messages.some((m) => m.text.includes(marker)));
        if (round === 1) return edit();
        assert.match(messages.filter(ToolMessage.isInstance).at(-1)!.text, /尚无该文件的读写回执/);
        return new AIMessage('需要读取');
      },
      question,
      transform
        ? { transformMessage: (m) => (m.text.includes(marker) ? new HumanMessage('redacted') : m) }
        : {},
    );
    assert.deepEqual(f.versions, []);
  }
});

test('检查点重新进入仅从当前工具恢复快照及版本，旧回执不跨轮登记', async () => {
  const f = fixture();
  const checkpoint = Object.assign(new MemorySaver(), {
    config: (namespace = '', id?: string) => ({
      configurable: {
        thread_id: 'first-edit',
        checkpoint_ns: namespace,
        ...(id ? { checkpoint_id: id } : {}),
      },
    }),
  }) as unknown as AgentRunInput['checkpoint'];
  await graph(
    f.tools,
    (messages) => {
      assert.ok(messages.some((m) => m.text.includes(hash(source))));
      return new AIMessage('已核对');
    },
    question,
    { checkpoint },
  );
  const changed = source + ' // newest';
  f.change(changed);
  const message = new HumanMessage({ id: 'again', content: question });
  await graph(
    f.tools,
    (messages, round) => {
      if (round === 1) {
        const notes = messages.filter((m) => m.text.includes(marker));
        assert.equal(notes.length, 1);
        assert.ok(notes[0].text.includes(hash(changed)));
        assert.ok(notes[0].text.includes('newest'));
        return edit();
      }
      return new AIMessage('完成');
    },
    question,
    { messages: [message], reasoningAdmissionId: 'again', checkpoint },
  );
  assert.deepEqual(f.versions, [hash(changed)]);
});

test('生产工具复用初始清单，显式 list 仍发现新文件；大文件预读在载入前退出', async (t) => {
  const directory = await fs.mkdtemp(join(os.tmpdir(), 'first-source-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, 'workspace'),
    resources = join(directory, 'resources');
  const bin = join(resources, 'templates/skills/pp-d2c/bin');
  await fs.mkdir(bin, { recursive: true });
  await fs.mkdir(workspace);
  for (const script of ['figma.mjs', 'check-rules.mjs']) await fs.writeFile(join(bin, script), '');
  await fs.writeFile(join(workspace, 'pp-d2c.config.json'), '{}');
  const file = join(workspace, 'index.tsx');
  await fs.writeFile(file, source);
  const { tools } = await createGenerationTools({
    restored: {
      directory,
      workspace,
      resources,
      skill: '',
      skillFile: '',
      configHash: '',
      bundleHash: '',
      dispose: async () => {},
    },
    figmaUrl: null,
    target: 'h5',
    proxyUrl: 'http://unused.invalid',
    allowedHosts: [],
    textFileBytes: 100000,
    uploadBytes: 100000,
    signal: new AbortController().signal,
    token: async () => '',
    redact: (value) => value.replaceAll('sensitive', 'filtered'),
    save: async () => {},
    saveBinary: async () => {},
    remove: async () => {},
    assertLease: async () => {},
  });
  await fs.writeFile(join(workspace, 'Button.tsx'), '');
  assert.deepEqual(tools.initialFiles, ['index.tsx']);
  assert.deepEqual(await tools.list(), ['Button.tsx', 'index.tsx']);
  const optionalRead = () =>
    firstEditSource({ ...tools, list: async () => assert.fail('重复遍历工作区') }, question, []);
  assert.equal((await optionalRead())?.path, 'index.tsx');
  await fs.writeFile(file, 'sensitive');
  assert.equal(await optionalRead(), undefined);
  await fs.writeFile(file, 'x'.repeat(65536));
  const opens = t.mock.method(fs, 'open');
  const reads = t.mock.method(fs, 'readFile');
  assert.equal(await optionalRead(), undefined);
  assert.equal(opens.mock.callCount(), 0);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(JSON.parse(await tools.read('index.tsx', false, 0, 7)).nextOffset, 7);
});

const blockDir = 'pages/home/blocks/card';
const blockSource = blockDir + '/index.tsx';
const blockStyle = blockDir + '/index.scss';
const reportFile = blockDir + '/rule-hits.json';
const mappingFile = '.d2c-cache/block-paths.json';
const url = 'https://www.figma.com/design/fixture/card?node-id=';
const change = '补上卡片背景图，卡片随数量拉伸（' + url + '2-1）。按钮四态参考（' + url + '2-3）。';

function nativeHeader(block = blockDir, root = '2:1', fileKey = 'fixture') {
  return JSON.stringify({
    block,
    cache_key: fileKey,
    generated_by: 'native-rule-scan',
    hits: [],
    context: { scan_kind: 'design_triggers', rootNodeId: root, scope_nodeIds: [root] },
    nativeScan: { fingerprint: hash('synthetic fingerprint') },
  });
}

/** 合成恢复清单；记录实际读取，禁止首次定位额外遍历或读取设计树。 */
function linkedFixture(metadata: Record<string, string>, additional: string[] = []) {
  const files = [path, blockSource, blockStyle, ...Object.keys(metadata), ...additional];
  const f = fixture(files);
  f.tools.initialFiles = files;
  f.tools.list = async () => assert.fail('unexpected listing');
  const reads: string[] = [];
  f.tools.read = async (name, resource, start, length, maxBytes) => {
    reads.push(name);
    assert.ok(files.includes(name));
    assert.equal(resource, false);
    assert.equal(start, 0);
    assert.ok(length && maxBytes && maxBytes <= 256 * 1024);
    return page(metadata[name] ?? source);
  };
  return { tools: f.tools, reads };
}

test('本轮唯一根优先于页面，长源码时截图后的模型请求仍收到局部验收范围', async () => {
  const f = linkedFixture({ [reportFile]: nativeHeader() });
  const read = f.tools.read;
  f.tools.read = async (...args) =>
    args[0] === blockSource ? page('x'.repeat(9000)) : read(...args);
  const checks: unknown[][] = [];
  f.tools.rules = async (...args) => {
    checks.push(args);
    return JSON.stringify({ ok: true, checked: ['R01'], skipped: [], violations: [] });
  };
  const screenshots: unknown[] = [];
  f.tools.preview = {
    build: async () => assert.fail(),
    needsInspection: async () => false,
    inspect: async (entryPath) => {
      screenshots.push(entryPath);
      return JSON.stringify({ ok: true, entryPath, fileRevision: 3, observedCount: 6 });
    },
  };
  await graph(
    f.tools,
    (messages, round) => {
      const guidance = messages
        .filter((m) => m.type === 'system')
        .map((m) => m.text)
        .join('\n');
      assert.ok(guidance.includes(JSON.stringify(blockSource)));
      assert.ok(guidance.includes(JSON.stringify(blockStyle)));
      assert.ok(guidance.includes(JSON.stringify(path) + ' 仅用于预览截图'));
      assert.ok(
        guidance.includes('check_rules(' + JSON.stringify({ path: blockDir, mode: 'block' }) + ')'),
      );
      assert.match(guidance, /实际修改页面公共区域、共享依赖/);
      if (round === 1)
        return new AIMessage({
          content: '',
          tool_calls: [
            { id: 'local-check', name: 'check_rules', args: { path: blockDir, mode: 'block' } },
          ],
        });
      if (round === 2)
        return new AIMessage({
          content: '',
          tool_calls: [{ id: 'preview', name: 'inspect_preview', args: { entryPath: path } }],
        });
      assert.equal(round, 3);
      assert.match(messages.filter(ToolMessage.isInstance).at(-1)!.text, /observedCount/);
      return new AIMessage('核对完成');
    },
    change,
  );
  assert.deepEqual(checks, [
    [
      blockDir,
      'block',
      {
        userDesignUrls: [
          'https://www.figma.com/design/fixture/?node-id=2-1',
          'https://www.figma.com/design/fixture/?node-id=2-3',
        ],
        recoverMissingReference: true,
      },
    ],
  ]);
  assert.deepEqual(screenshots, [path]);
  assert.deepEqual(f.reads, [reportFile]);
});

test('映射按当前设计文档和精确节点匹配；多个根、无来源、截断证据交回定位', async () => {
  const mapping = JSON.stringify({
    version: 1,
    renames: [{ from: 'pages/home/blocks/sub-card', to: blockDir, nodeId: '2:1' }],
  });
  const f = linkedFixture({ [mappingFile]: mapping });
  const recent = previousRead(path, source);
  assert.equal(localSourceChange('这里改为六张，见 ' + url + '2-1', true), true);
  assert.equal(localSourceChange('这里改为六张，见 ' + url + '2-1', false), false);
  assert.equal(await firstEditSource(f.tools, change, recent), undefined);
  f.tools.figmaTarget = async () => url + '1-1';
  const hit = await firstEditSource(f.tools, change, recent);
  assert.equal(hit?.path, blockSource);
  assert.equal(JSON.parse(hit!.receipt).content, source);
  assert.equal((await firstEditSource(f.tools, change + ' 修改 ' + path, recent))?.path, path);
  f.tools.figmaTarget = async () => url.replace('/fixture/', '/another/') + '1-1';
  assert.equal(await firstEditSource(f.tools, change, recent), undefined);
  const second = 'pages/home/blocks/button';
  for (const meta of [
    { [reportFile]: nativeHeader(), [second + '/rule-hits.json']: nativeHeader(second, '2:3') },
    { [reportFile]: nativeHeader(blockDir, '2:1', 'other-file') },
    { [reportFile]: nativeHeader(second) },
    { [reportFile]: JSON.stringify({ context: { rootNodeId: '2:1' } }) },
    { [reportFile]: '{' },
  ]) {
    const ambiguous = linkedFixture(meta, [second + '/index.tsx']);
    assert.equal(await firstEditSource(ambiguous.tools, change, recent), undefined);
    assert.ok(!ambiguous.reads.includes(path));
  }
  const truncated = linkedFixture({ [reportFile]: nativeHeader() });
  truncated.tools.read = async () => page('{}', { totalCharacters: 3000, nextOffset: 2 });
  assert.equal(await firstEditSource(truncated.tools, change, recent), undefined);
  const capped = linkedFixture(
    Object.fromEntries(
      Array.from({ length: 13 }, (_, i) => [
        'pages/home/blocks/block-' + i + '/rule-hits.json',
        '{}',
      ]),
    ),
  );
  assert.equal(await firstEditSource(capped.tools, change, recent), undefined);
  assert.deepEqual(capped.reads, []);
});

test('公开运行时只解析本仓支持的设计链接', () => {
  assert.equal(
    messageDesignUrls('https://example.invalid/design/abcdefghijklmnopqrstuv?node=instance%2Fcard')
      .size,
    0,
  );
  assert.equal(messageDesignUrls(change).size, 2);
});

test('唯一设计链接的局部编辑区分整页截图与用户明确的页面验收', () => {
  for (const extra of ['再给整页截图', '无需整页校验', 'full-page screenshot'])
    assert.equal(localSourceChange(change + extra, true), true, extra);
  for (const extra of [
    '完成后对页面做全量验收',
    '对当前页面级校验',
    '验收整个页面',
    'run a full-page check',
    '执行 check_rules(merge)',
  ])
    assert.equal(localSourceChange(change + extra, true), false, extra);
});

test('局部改文案采用自证，规则跳过记录不宣称通过', async () => {
  const f = fixture();
  f.tools.localSelfCheckEligible = async () => true;
  await graph(f.tools, (messages, round) => {
    if (round === 1) {
      return new AIMessage({
        content: '',
        tool_calls: [
          {
            id: 'local-self-check',
            name: 'check_rules',
            args: { path: 'pages/home', mode: 'merge' },
          },
        ],
      });
    }
    const receipt = messages.filter(ToolMessage.isInstance).at(-1);
    assert.match(receipt?.text ?? '', /"status":"not_checked"/);
    return new AIMessage('将核对实际预览');
  });
});

test('初次 D2C 不使用局部自证替代固定规则', async () => {
  const f = fixture([]);
  let askedForLocalEvidence = false;
  let checked = false;
  f.tools.localSelfCheckEligible = async () => {
    askedForLocalEvidence = true;
    return true;
  };
  f.tools.rules = async () => {
    checked = true;
    return JSON.stringify({ ok: true });
  };
  await graph(
    f.tools,
    (_messages, round) =>
      round === 1
        ? new AIMessage({
            content: '',
            tool_calls: [
              {
                id: 'initial-rules',
                name: 'check_rules',
                args: { path: 'pages/home', mode: 'merge' },
              },
            ],
          })
        : new AIMessage('规则检查完成'),
    '根据设计稿生成首页',
    { reasoningContext: { hasSourceFiles: false, hasDesign: true } },
  );
  assert.equal(checked, true);
  assert.equal(askedForLocalEvidence, false);
});
