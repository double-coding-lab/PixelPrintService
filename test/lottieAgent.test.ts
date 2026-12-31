import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { FakeToolCallingModel } from 'langchain';
import { playbackExample } from '../src/functions/d2c/lottie/agent';
import { prepareLottieModule } from '../src/functions/d2c/lottie/import';
import { runAgent } from '../src/functions/d2c/run/agent/agent';
import { createGenerationTools } from '../src/functions/d2c/run/tools';
import {
  createVisualInspectionMiddleware,
  pendingVisualInspection,
} from '../src/functions/d2c/run/agent/visualInspection';
import { createIncrementalVerificationMiddleware } from '../src/functions/d2c/run/agent/incrementalVerification';

test('playback examples prefer platform components and load native bitmaps only when needed', () => {
  const src = 'lottie/test.js';
  assert.match(playbackExample('h5', src, 1), /selectLottieImages/);
  assert.doesNotMatch(playbackExample('h5', src, 1), /loadLottieForNative/);
  assert.doesNotMatch(playbackExample('h5', src, 0), /_ppImages/);
  assert.match(playbackExample('h5', src, 1), /LottieAsync/);
  assert.match(playbackExample('rn', src, 1), /loadLottieForNative/);
  assert.doesNotMatch(playbackExample('rn', src, 0), /loadLottieForNative/);
  assert.match(playbackExample('rn', src, 1), /LottieView/);
});
const url = 'https://animations.example.org/demo.json';
const source = JSON.stringify({
  v: '5.8.0',
  fr: 25,
  ip: 0,
  op: 75,
  w: 100,
  h: 100,
  layers: [],
  nm: 'demo',
});
const target = 'lottie/demo.js';

/** 主图/文件/转换/持久化均走真实实现，只替换外部下载和对象存储。 */
async function fixture(t: TestContext, platform: Parameters<typeof playbackExample>[0] = 'h5') {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lottie-agent-'));
  t.after(() => fs.rm(directory, { force: true, recursive: true }));
  const workspace = path.join(directory, 'workspace');
  await fs.mkdir(workspace);
  await fs.writeFile(path.join(workspace, 'pp-d2c.config.json'), '{}');
  await fs.writeFile(path.join(workspace, 'source.json'), source);
  let lost = false;
  let expireOnUpload = false;
  let offline = false;
  const urls: string[] = [];
  const writes: string[] = [];
  const result = await createGenerationTools({
    restored: {
      directory,
      workspace,
      resources: path.resolve('pixelprint'),
      skill: '',
      skillFile: '',
      configHash: '',
      bundleHash: '',
      dispose: async () => {},
    },
    target: platform,
    figmaUrl: null,
    proxyUrl: '',
    allowedHosts: [],
    textFileBytes: 131072,
    uploadBytes: 131072,
    signal: new AbortController().signal,
    token: async () => assert.fail('unexpected credentials'),
    redact: (v) => v,
    save: async (file) => {
      writes.push(file);
    },
    saveBinary: async () => assert.fail('unexpected binary source'),
    remove: async () => assert.fail('unexpected remove'),
    assertLease: async () => {
      if (lost) throw new Error('LEASE_LOST');
    },
    prepareLottie: async (input) => {
      if (input.url) {
        assert.equal(input.url, url);
        urls.push(input.url);
      }
      return prepareLottieModule(
        input.url
          ? {
              name: input.name,
              fileName: 'demo.json',
              fileBase64: Buffer.from(source).toString('base64'),
            }
          : input,
        {
          uploadFile: async ({ fileName }) => {
            if (offline) throw new Error('private storage detail');
            if (expireOnUpload) lost = true;
            return { fileName, url: 'https://cdn.example.org/' + fileName };
          },
        },
      );
    },
  });
  return {
    ...result,
    workspace,
    writes,
    urls,
    expire: () => {
      expireOnUpload = true;
    },
    offline: () => {
      offline = true;
    },
  };
}

test('真实主 Agent 挂载并调用 URL 导入；再次从当前会话文件导入同名模块幂等，返回紧凑定位', async (t) => {
  const f = await fixture(t);
  const model = new FakeToolCallingModel();
  model.bindTools = (available) => {
    assert.ok(available.some((tool) => 'name' in tool && tool.name === 'import_lottie'));
    return model;
  };
  let calls = 0;
  model._generate = async (messages) => {
    calls++;
    let message;
    if (calls === 1)
      message = new AIMessage({
        content: '',
        tool_calls: [{ name: 'import_lottie', args: { url }, id: 'import-by-url' }],
      });
    else {
      const output = messages.filter(ToolMessage.isInstance).at(-1)!;
      assert.equal(output.name, 'import_lottie');
      const receipt = JSON.parse(output.text);
      assert.deepEqual(
        Object.keys(receipt).sort(),
        [
          'ok',
          'path',
          'archiveUrl',
          'imageCount',
          'changed',
          'replaced',
          'playback',
          'example',
          'guidance',
        ].sort(),
      );
      assert.equal(receipt.ok, true);
      assert.equal(receipt.path, target);
      assert.equal(receipt.imageCount, 0);
      assert.equal(receipt.changed, true);
      assert.equal(receipt.replaced, false);
      assert.deepEqual(receipt.playback, { width: 100, height: 100, durationMs: 3000 });
      assert.match(receipt.example, /LottieAsync.*jsonLoader.*lottie\/demo\.js.*loop:true/);
      assert.ok(output.text.length < 1024);
      message = new AIMessage('动画已导入。');
    }
    return { generations: [{ text: message.text, message }] };
  };
  await runAgent({
    model,
    tools: f.tools,
    messages: [new HumanMessage({ id: 'lottie-user', content: '请仅导入指定动画文件' })],
    instructions: '只导入用户指定的动画文件。',
    signal: new AbortController().signal,
    assertLease: async () => {},
    maxTurns: 4,
    contextBudgetTokens: 32000,
    onMessage: async () => {},
  });
  assert.equal(calls, 2);
  assert.deepEqual(f.urls, [url]);
  assert.deepEqual(f.writes, [target]);
  const file = path.join(f.workspace, target);
  const original = await fs.readFile(file, 'utf8');
  assert.match(original, /export default/);
  const same = JSON.parse(await f.tools.importLottie!({ name: 'demo', path: 'source.json' }));
  assert.equal(same.changed, false);
  assert.deepEqual(f.writes, [target]);
  await fs.writeFile(path.join(f.workspace, 'source.json'), source.replace('demo', 'new'));
  const replaced = JSON.parse(await f.tools.importLottie!({ name: 'demo', path: 'source.json' }));
  assert.equal(replaced.changed, true);
  assert.equal(replaced.replaced, true);
  assert.notEqual(await fs.readFile(file, 'utf8'), original);
});

for (const kind of ['invalid', 'offline', 'lost-lease'] as const)
  test('文件越界、输入错误、存储或租约失效都保留已保存模块：' + kind, async (t) => {
    const f = await fixture(t);
    const importer = f.tools.importLottie!;
    const local = { name: 'demo', path: 'source.json' };
    assert.equal(JSON.parse(await importer(local)).changed, true);
    const before = await fs.readFile(path.join(f.workspace, target));
    await fs.writeFile(path.join(f.workspace, 'source.json'), source.replace('demo', 'new'));
    if (kind === 'invalid') {
      const outside = path.join(f.workspace, '../outside.json');
      await fs.writeFile(outside, source);
      await fs.symlink(outside, path.join(f.workspace, 'link.json'));
      for (const args of [
        { path: '../outside.json' },
        { path: outside },
        { path: 'link.json' },
        { url, path: 'source.json' },
        {},
      ])
        assert.equal(JSON.parse(await importer(args)).ok, false);
      await fs.writeFile(path.join(f.workspace, 'source.json'), '{}');
      assert.equal(JSON.parse(await importer(local)).ok, false);
    } else {
      if (kind === 'offline') f.offline();
      else f.expire();
      await assert.rejects(
        importer(local),
        (error) => error instanceof Error && !error.message.includes('private storage detail'),
      );
    }
    assert.deepEqual(await fs.readFile(path.join(f.workspace, target)), before);
    assert.deepEqual(f.writes, [target]);
  });

test('交互/视觉验收只在已引用候选模块被实际替换时失效', async () => {
  const archiveUrl =
    'https://cdn.example.org/' + createHash('sha256').update(source).digest('hex') + '.json';
  for (const receipt of [
    { ok: true, path: target, archiveUrl, changed: true, replaced: true },
    { ok: true, path: target, archiveUrl, changed: true, replaced: false },
    { ok: true, path: target, archiveUrl, changed: false, replaced: false },
    { ok: false, message: '导入失败' },
  ]) {
    const messages = [
      new AIMessage({
        content: '',
        tool_calls: [{ id: 'import', name: 'import_lottie', args: { url } }],
      }),
      new ToolMessage({
        name: 'import_lottie',
        tool_call_id: 'import',
        content: JSON.stringify(receipt),
      }),
    ];
    const expected = !!(receipt.changed && receipt.replaced);
    const visual = createVisualInspectionMiddleware().beforeModel;
    assert.ok(visual && typeof visual === 'function');
    const updated = await visual(
      {
        messages,
        _pixelprintVisualInspection: {
          hasCapture: true,
          dirty: false,
          mutations: 0,
          steps: 0,
          seen: [],
          entryPath: 'pages/home/index.jsx',
          scopes: {},
        },
      } as never,
      {} as never,
    );
    assert.equal(!!pendingVisualInspection(updated as Record<string, unknown>, true), expected);
    const check = createIncrementalVerificationMiddleware({
      userText: '点击名字',
      hasSourceFiles: true,
      finish: async () => {},
    }).beforeModel;
    assert.ok(check && typeof check === 'object' && 'hook' in check);
    const state = (await check.hook(
      {
        messages,
        _pixelprintIncrementalVerification: {
          text: '点击名字',
          enabled: true,
          baselineAttempted: true,
          passed: true,
        },
      } as never,
      {} as never,
    )) as { _pixelprintIncrementalVerification: { passed: boolean; sourceChanged: boolean } };
    assert.equal(state._pixelprintIncrementalVerification.passed, !expected);
    assert.equal(state._pixelprintIncrementalVerification.sourceChanged, expected);
  }
});

test('同一会话两份实体动画只保存一次公共模块，导入回执区分数据和图片加载入口', async (t) => {
  const f = await fixture(t, 'rn');
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=';
  const input = {
    ...JSON.parse(source),
    assets: [
      { id: 'png', p: 'data:image/png;base64,' + png, ppWebp: 'https://untrusted.example/x' },
    ],
  };
  await fs.writeFile(path.join(f.workspace, 'source.json'), JSON.stringify(input));
  for (const name of ['first', 'second']) {
    const result = JSON.parse(await f.tools.importLottie!({ name, path: 'source.json' }));
    assert.equal(result.ok, true, result.message);
    assert.equal(result.imageRuntime, 'lottie/_ppImages.js');
    assert.match(result.example, /loadLottieForNative.*from .*_ppImages/);
    const data = await fs.readFile(path.join(f.workspace, result.path), 'utf8');
    assert.doesNotMatch(data, /function|untrusted/);
    assert.match(data, /"ppWebp":"https:.*\.webp"/);
  }
  assert.deepEqual(f.writes, ['lottie/_ppImages.js', 'lottie/first.js', 'lottie/second.js']);
});
