import './helpers/projectFixture';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { localScope, watchControl } from '../src/functions/d2c/run/runControl';
import { createGenerationTools } from '../src/functions/d2c/run/tools';
import {
  designTarget,
  sliceHash,
  sliceScope,
  automaticSliceManifest,
} from '../src/functions/d2c/run/sliceCache';
import { ToolIssue } from '../src/functions/d2c/run/toolFeedback';
import { RunExecutionError } from '../src/functions/d2c/run/errors';

const a = 'https://www.figma.com/design/first/Page?node-id=1-2';
const b = 'https://www.figma.com/design/second/Page?node-id=3-4';

/** 固定脚本输出离线节点，正式工具完成解析和持久化；切图复用真实完整证据，不访问外网。 */
async function fixture(
  t: TestContext,
  bound: string | null = null,
  verifiedDesigns: string[] = [],
  controls: { localScope?: () => boolean; pendingGuidance?: () => Promise<boolean> } = {},
) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'design-context-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const workspace = path.join(directory, 'workspace');
  const resources = path.join(directory, 'resources');
  const bin = path.join(resources, 'templates/skills/pp-d2c/bin');
  await fs.mkdir(bin, { recursive: true });
  await fs.mkdir(workspace, { recursive: true });
  await fs.writeFile(path.join(workspace, 'pp-d2c.config.json'), '{}');
  await fs.writeFile(
    path.join(bin, 'check-rules.mjs'),
    'console.log(JSON.stringify({ok:true, checked:["R1"], skipped:[], violations:[], warnings:[], cacheKey:process.argv[process.argv.indexOf("--cache-key")+1]}));',
  );
  await fs.mkdir(path.join(workspace, 'pages/page'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'pages/page/index.tsx'), 'export default () => null;');
  await fs.writeFile(
    path.join(bin, 'figma.mjs'),
    `
    import fs from 'node:fs/promises';
    const [command,key,id] = process.argv.slice(2);
    if(command!=='fetch-node') throw new Error('unexpected command');
    const node={id,name:key,type:'FRAME',children:[]};
    const cache='.d2c-cache/'+key+'/nodes/';
    await fs.mkdir(cache,{recursive:true});
    await fs.writeFile(cache+id.replace(':','_')+'.json', JSON.stringify({_depth:null,node}));
    console.log(JSON.stringify({ok:true,data:{node}}));
  `,
  );
  for (const url of [a, b]) {
    const target = designTarget(url);
    const prefix = `.d2c-cache/${target.fileKey}`;
    await fs.mkdir(path.join(workspace, prefix, 'nodes'), { recursive: true });
    await fs.writeFile(
      path.join(workspace, prefix, 'nodes', target.rootNodeId.replace(':', '_') + '.json'),
      JSON.stringify({
        _depth: null,
        node: { id: target.rootNodeId, type: 'FRAME', children: [] },
      }),
    );
    const manifest = automaticSliceManifest({
      themes: [{ slug: 'page', hit: 0, miss: 0, entries: [] }],
    });
    await fs.writeFile(path.join(workspace, prefix, 'slice-manifest-page.json'), manifest);
    await fs.writeFile(
      path.join(workspace, prefix, 'slice-evidence-page.json'),
      JSON.stringify({
        version: 1,
        slug: 'page',
        images: [],
        manifestHash: sliceHash(manifest),
        scope: sliceHash(
          JSON.stringify([
            'paint-v1',
            'h5',
            sliceScope(target.figmaUrl, 'h5', 'config', 'bundle'),
            null,
          ]),
        ),
        design: { figmaUrl: target.figmaUrl },
      }),
    );
  }
  const saved: string[] = [];
  const bindings: string[] = [];
  const controller = new AbortController();
  const runtime = await createGenerationTools({
    ...controls,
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
    target: 'h5',
    figmaUrl: bound,
    verifiedDesigns,
    proxyUrl: '',
    allowedHosts: [],
    textFileBytes: 65536,
    uploadBytes: 65536,
    signal: controller.signal,
    assertLease: async () => {},
    token: async () => 'offline-test-token',
    redact: (value) => value,
    save: async (relative) => {
      saved.push(relative);
    },
    onFigmaDesign: async (address) => {
      bindings.push(address);
    },
    saveBinary: async () => {
      assert.fail('unexpected image upload');
    },
    remove: async () => {
      assert.fail('unexpected delete');
    },
  });
  return { ...runtime, saved, bindings, controller };
}

test('首次显式读取根后，inspect与prepare_slices省略地址仍复用同一目标', async (t) => {
  const f = await fixture(t);
  assert.equal(JSON.parse(await f.tools.figma('fetch-node', { figmaUrl: a })).ok, true);
  const inspected = JSON.parse(await f.tools.figma('inspect-node', { nodeId: '1:2', depth: 1 }));
  assert.equal(inspected.ok, true);
  assert.equal(inspected.data.nodes[0].attributes.id, '1:2');
  const slices = JSON.parse(await f.tools.slices('page'));
  assert.equal(slices.reused, true);
  assert.equal(slices.manifest, '.d2c-cache/first/slice-manifest-page.json');
});

test('恢复唯一成功历史后直接切图，多个候选必须显式选择', async (t) => {
  const f = await fixture(t, null, [a]);
  assert.equal(JSON.parse(await f.tools.slices('page')).reused, true);
  const ambiguous = await fixture(t, null, [a, b]);
  await assert.rejects(ambiguous.tools.slices('page'), (error) => {
    assert.ok(error instanceof ToolIssue);
    assert.equal(error.feedback.action, 'adjust');
    return true;
  });
  assert.equal(
    JSON.parse(await ambiguous.tools.slices('page', { figmaUrl: b })).manifest,
    '.d2c-cache/second/slice-manifest-page.json',
  );
});

test('显式读取主题不覆盖会话主稿；未绑定时并行成功读取两个目标也不采用最后一次', async (t) => {
  const bound = await fixture(t, a);
  await bound.tools.figma('fetch-node', { figmaUrl: b });
  assert.equal(JSON.parse(await bound.tools.figma('inspect-node', { nodeId: '1:2' })).ok, true);
  const unbound = await fixture(t);
  await Promise.all([a, b].map((figmaUrl) => unbound.tools.figma('fetch-node', { figmaUrl })));
  await assert.rejects(unbound.tools.figma('inspect-node', { nodeId: '1:2' }), (error) => {
    assert.ok(error instanceof ToolIssue);
    assert.equal(error.feedback.action, 'adjust');
    assert.match(error.feedback.detail!, /多个已读取/);
    return true;
  });
});

test('缺少地址返回参数纠正，取消仍优先中止工具', async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.tools.slices('page'), (error) => {
    assert.ok(error instanceof ToolIssue);
    assert.equal(error.feedback.action, 'adjust');
    return true;
  });
  const cancelled = new RunExecutionError('LEASE_LOST', { stage: 'worker' });
  f.controller.abort(cancelled);
  await assert.rejects(f.tools.slices('page', { figmaUrl: a }), (error) => {
    assert.ok(error instanceof RunExecutionError);
    assert.equal(error.code, 'LEASE_LOST');
    assert.equal(error.cause, cancelled);
    return true;
  });
});

test('读过多稿后显式绑定完整主稿，切图和规则检查使用选定主稿且主题不能覆盖', async (t) => {
  const f = await fixture(t, null, [a, b]);
  await f.tools.figma('fetch-node', { figmaUrl: a, bindSession: true });
  assert.deepEqual(f.bindings, [designTarget(a).figmaUrl]);
  assert.equal(
    JSON.parse(await f.tools.slices('page')).manifest,
    '.d2c-cache/first/slice-manifest-page.json',
  );
  assert.equal(JSON.parse(await f.tools.rules('pages/page', 'block')).cacheKey, 'first');
  await assert.rejects(f.tools.figma('fetch-node', { figmaUrl: b, bindSession: true }), (error) => {
    assert.ok(error instanceof ToolIssue);
    assert.equal(error.feedback.action, 'adjust');
    return true;
  });
  assert.equal(f.bindings.length, 1);
  await f.tools.figma('fetch-node', { figmaUrl: b });
  assert.equal(JSON.parse(await f.tools.rules('pages/page', 'block')).cacheKey, 'first');
});

test('非完整根或非读取命令不能绑定主稿，子任务也没有绑定写权限', async (t) => {
  const f = await fixture(t);
  const { createSubagentTools } = await import('../src/functions/d2c/run/agent/subagentTools');
  for (const [command, args] of [
    ['inspect-node', { figmaUrl: a, bindSession: true }],
    ['fetch-node', { figmaUrl: a, bindSession: true, nodeId: '1:3' }],
  ] as const)
    await assert.rejects(f.tools.figma(command, args), (error) => error instanceof ToolIssue);
  const original = createSubagentTools(f.tools, 'ui', ['pages/page/blocks/a/index.tsx']);
  await f.tools.figma('fetch-node', { figmaUrl: a, bindSession: true });
  await assert.rejects(
    original.figma('inspect-node', { nodeId: '1:2' }),
    (error) => error instanceof ToolIssue,
  );
  const child = createSubagentTools(f.tools, 'ui', ['pages/page/blocks/a/index.tsx']);
  await assert.rejects(
    child.figma('inspect-node', { bindSession: true }),
    (error) => error instanceof ToolIssue,
  );
  assert.deepEqual(f.bindings, [designTarget(a).figmaUrl]);
});

test('子任务冻结委派时设计；主稿绑定在队列前方时也不能借同节点ID读取或校验新稿', async (t) => {
  const f = await fixture(t);
  await f.tools.figma('fetch-node', { figmaUrl: a });
  const { createSubagentTools } = await import('../src/functions/d2c/run/agent/subagentTools');
  const child = createSubagentTools(f.tools, 'ui', ['pages/page/blocks/a/index.tsx']);
  assert.equal(
    JSON.parse(await child.figma('inspect-node', { nodeId: '1:2' })).data.nodes[0].attributes.name,
    'first',
  );
  const binding = f.tools.figma('fetch-node', {
    figmaUrl: b,
    rootNodeId: '1:2',
    bindSession: true,
  });
  const inspections = [
    child.figma('inspect-node', { nodeId: '1:2' }),
    child.rules('pages/page/blocks/a', 'block'),
  ];
  await Promise.all(
    inspections.map(async (operation) =>
      assert.rejects(operation, (error) => {
        assert.ok(error instanceof ToolIssue);
        assert.equal(error.feedback.code, 'FIGMA_ARGUMENT_CONFLICT');
        return true;
      }),
    ),
  );
  await binding;
  const current = createSubagentTools(f.tools, 'ui', ['pages/page/blocks/a/index.tsx']);
  assert.equal(
    JSON.parse(await current.figma('inspect-node', { nodeId: '1:2' })).data.nodes[0].attributes
      .name,
    'second',
  );
});

test('局部生成先指定节点，待注入引导阻止旧切图启动且不取消整轮', async (t) => {
  const scoped = localScope('只实现火车票首页「学生出行·AI助手」入口的两种形态');
  assert.equal(scoped, true);
  assert.equal(localScope('几个louceng，我都改成img切图了，你更新一下'), true);
  assert.equal(localScope('只更新这几个louceng，其他不动'), true);
  assert.equal(localScope('重新生成整个页面，有几个楼层改了', true), false);
  assert.equal(localScope('按钮改为蓝色', scoped), true);
  assert.equal(localScope('改成整个页面', scoped), false);
  const f = await fixture(t, a, [], {
    localScope: () => scoped,
    pendingGuidance: async () => true,
  });
  await assert.rejects(f.tools.figma('screenshot', {}), ToolIssue);
  assert.equal(JSON.parse(await f.tools.slices('page')).status, 'scope_required');
  for (const [slug, rootNodeId] of [
    ['card', '1:3'],
    ['inline', '1:4'],
    ['card', '1:5'],
  ]) {
    assert.equal(JSON.parse(await f.tools.slices(slug, { rootNodeId })).status, 'guidance_pending');
  }
  assert.equal(f.controller.signal.aborted, false);
  assert.deepEqual(f.saved, []);
});
test('暂停探测读失败后重试，命中一次即退出，结束后忽略在途结果', async () => {
  let calls = 0;
  let stopped = 0;
  const close = watchControl(
    async () => {
      if (++calls === 1) throw Error();
      return true;
    },
    () => {
      stopped++;
    },
    5,
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  close();
  assert.equal(stopped, 1);
  const dispose = watchControl(
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return true;
    },
    () => {
      stopped++;
    },
    2,
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  dispose();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(stopped, 1);
});
