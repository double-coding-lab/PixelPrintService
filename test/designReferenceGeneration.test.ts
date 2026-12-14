import './helpers/projectFixture';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createGenerationTools } from '../src/functions/d2c/run/tools';
/** 每例创建独立可信脚本和私有目录，使用真实 Node 子进程，不连接外部服务。 */
async function toolFixture(t: TestContext, figma: string, rules = 'process.exit(0);') {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'generation-diagnostics-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const resources = path.join(directory, 'resources');
  const workspace = path.join(directory, 'workspace');
  const bin = path.join(resources, 'templates/skills/pp-d2c/bin');
  const slices = path.join(resources, 'templates/skills/pp-d2c-reskin');
  await fs.mkdir(bin, { recursive: true });
  await fs.mkdir(slices, { recursive: true });
  await fs.mkdir(workspace);
  await fs.writeFile(path.join(workspace, 'pp-d2c.config.json'), '{}');
  await fs.writeFile(path.join(bin, 'figma.mjs'), figma);
  await fs.writeFile(path.join(bin, 'check-rules.mjs'), rules);
  await fs.writeFile(
    path.join(slices, 'reskin-slice.mjs'),
    `import fs from 'node:fs';
    fs.writeFileSync('reskin-invoked', 'unexpected');
    throw new Error('Native slices must never invoke reskin-slice.mjs');`,
  );
  const input = {
    restored: {
      directory,
      resources,
      workspace,
      skill: '',
      skillFile: '',
      configHash: '',
      bundleHash: '',
      dispose: async () => {},
    },
    figmaUrl: 'https://www.figma.com/design/fixedKey/Test?node-id=1-2' as string | null,
    target: 'h5' as const,
    proxyUrl: 'http://unused.internal:8080',
    allowedHosts: ['api.figma.com'],
    textFileBytes: 65536,
    uploadBytes: 65536,
    signal: new AbortController().signal,
    token: async () => 'offline-test-token',
    redact: (value: string) => value,
    save: async () => {},
    saveBinary: async () => {},
    remove: async () => {},
    assertLease: async () => {},
  };
  return { input, bin, workspace };
}

/** 真实可信脚本进程生成PNG，验证根截图不再随临时目录清理而丢失。 */
test('根截图固定whole标签与默认1倍尺寸，成功回执返回稳定基准定位', async (t) => {
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6ncAAAAASUVORK5CYII=';
  const f = await toolFixture(
    t,
    `import fs from 'node:fs'; import path from 'node:path';
    const args = process.argv.slice(2);
    if (!args.includes('--tag=whole') || !args.includes('--scale=1')) throw new Error('contract');
    const destination = path.resolve('.d2c-tmp/screenshots/whole-1_2.png');
    fs.mkdirSync(path.dirname(destination), {recursive:true});
    fs.writeFileSync(destination, Buffer.from('${png}', 'base64'));
    console.log(JSON.stringify({ok:true,data:{path:destination,tag:'whole'}}));`,
  );
  const saved: string[] = [];
  const runtime = await createGenerationTools({
    ...f.input,
    saveBinary: async (name) => {
      saved.push(name);
    },
    assetUrls: () => ({ 'design-reference/root-1_2.png': 'https://images.example/root.png' }),
  });
  const result = JSON.parse(await runtime.tools.figma('screenshot', {}));
  assert.equal(result.data.saved, true);
  assert.equal(result.data.path, 'design-reference/root-1_2.png');
  assert.equal(result.data.url, 'https://images.example/root.png');
  assert.equal(saved.length, 1);
  await fs.rm(path.join(f.workspace, '.d2c-tmp'), { recursive: true });
  assert.ok((await fs.stat(path.join(f.workspace, result.data.path))).size > 0);
  await assert.rejects(runtime.tools.write(result.data.path, 'overwrite'));
  await assert.rejects(runtime.tools.remove(result.data.path));
});

test('画布内实际页面截图保存稳定基准，临时目录清理后仍可读取', async (t) => {
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6ncAAAAASUVORK5CYII=';
  const f = await toolFixture(
    t,
    `import fs from 'node:fs'; import path from 'node:path';
    if (process.argv[4] !== '121:706' || !process.argv.includes('--tag=whole')) throw new Error('contract');
    const destination = path.resolve('.d2c-tmp/screenshots/whole-121_706.png');
    fs.mkdirSync(path.dirname(destination), {recursive:true});
    fs.writeFileSync(destination, Buffer.from('${png}', 'base64'));
    console.log(JSON.stringify({ok:true,data:{path:destination}}));`,
  );
  f.input.figmaUrl = 'https://www.figma.com/design/fixedKey/Test?node-id=0-1';
  const cache = path.join(f.workspace, '.d2c-cache/fixedKey/nodes/0_1.json');
  await fs.mkdir(path.dirname(cache), { recursive: true });
  await fs.writeFile(
    cache,
    JSON.stringify({
      node: {
        id: '0:1',
        type: 'CANVAS',
        children: [{ id: '121:706', type: 'FRAME' }],
      },
    }),
  );
  const saved: string[] = [];
  const runtime = await createGenerationTools({
    ...f.input,
    saveBinary: async (name) => {
      saved.push(name);
    },
  });
  const result = JSON.parse(await runtime.tools.figma('screenshot', { nodeId: '121:706' }));
  assert.equal(result.data.saved, true);
  assert.deepEqual(saved, ['design-reference/root-121_706.png']);
  const metadata = JSON.parse(
    await fs.readFile(
      path.join(f.workspace, '.d2c-cache/fixedKey/design-reference-121_706.json'),
      'utf8',
    ),
  );
  assert.equal(metadata.rootNodeId, '121:706');
  assert.match(metadata.sourceUrl, /node-id=121-706/);
  await fs.rm(path.join(f.workspace, '.d2c-tmp'), { recursive: true });
  assert.ok((await fs.stat(path.join(f.workspace, result.data.path))).size > 0);
});

test('根截图返回成功但未重新生成文件时拒绝使用旧同名图', async (t) => {
  const f = await toolFixture(
    t,
    `import path from 'node:path'; console.log(JSON.stringify({ok:true,data:{path:path.resolve('.d2c-tmp/screenshots/whole-1_2.png')}}));`,
  );
  const destination = path.join(f.workspace, '.d2c-tmp/screenshots/whole-1_2.png');
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.writeFile(destination, 'stale');
  let uploads = 0;
  const runtime = await createGenerationTools({
    ...f.input,
    saveBinary: async () => {
      uploads++;
    },
  });
  await assert.rejects(runtime.tools.figma('screenshot', {}));
  assert.equal(uploads, 0);
});
