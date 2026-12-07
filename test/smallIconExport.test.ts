import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createGenerationTools } from '../src/functions/d2c/run/tools';

/** 旧脚本按格式复用的离线替身，真实平台工具仍执行、同步并保存缓存。 */
test('补切自动3倍避开旧2倍缓存，成功后可复用；显式倍率优先且后续可恢复自动选择', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'small-export-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const workspace = path.join(directory, 'workspace'),
    resources = path.join(directory, 'resources');
  const bin = path.join(resources, 'templates/skills/pp-d2c/bin');
  await fs.mkdir(bin, { recursive: true });
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lfoAAAAASUVORK5CYII=',
    'base64',
  );
  const initial: Record<string, string | Buffer> = {
    'pp-d2c.config.json': JSON.stringify({
      unit: { figmaBase: 375 },
      images: { assetsDir: 'static/' },
    }),
    'static/icon.png': image,
    '.d2c-cache/key/nodes/1_2.json': JSON.stringify({
      node: {
        id: '1:2',
        name: 'page',
        children: [
          {
            id: '2:1',
            name: 'img-icon',
            absoluteBoundingBox: { x: 0, y: 0, width: 16, height: 16 },
          },
        ],
      },
    }),
    '.d2c-cache/key/images.json': JSON.stringify({
      '2:1': { path: 'static/icon.png', format: 'png' },
    }),
    '.d2c-cache/key/image-exports.json': JSON.stringify({
      images: [{ nodeId: '2:1', path: 'static/icon.png' }],
    }),
  };
  for (const [relative, content] of Object.entries(initial)) {
    await fs.mkdir(path.dirname(path.join(workspace, relative)), { recursive: true });
    await fs.writeFile(path.join(workspace, relative), content);
  }
  await fs.writeFile(path.join(bin, 'check-rules.mjs'), 'throw Error("unused");');
  await fs.writeFile(
    path.join(bin, 'figma.mjs'),
    `
import fs from 'node:fs';
const args=process.argv.slice(2), node=args[2], scale=Number(args.find(a=>a.startsWith('--scale='))?.split('=')[1]??2);
if(args[0]!=='export-image')throw Error('unused command');
const index=JSON.parse(fs.readFileSync('.d2c-cache/key/images.json','utf8'));
const hit=index[node];
if(!hit){fs.writeFileSync('static/icon.png',Buffer.from('${image.toString('base64')}','base64'));index[node]={path:'static/icon.png',format:'png'};fs.writeFileSync('.d2c-cache/key/images.json',JSON.stringify(index));}
console.log(JSON.stringify({ok:true,data:{path:'static/icon.png',format:'png',reused:!!hit,observedScale:scale}}));
`,
  );
  const saved = new Map<string, string>();
  const runtime = await createGenerationTools({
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
    target: 'h5',
    figmaUrl: 'https://www.figma.com/design/key/?node-id=1-2',
    proxyUrl: 'http://unused.invalid:8080',
    allowedHosts: [],
    textFileBytes: 65536,
    uploadBytes: 65536,
    signal: new AbortController().signal,
    assertLease: async () => {},
    token: async () => 'offline-token',
    savedFiles: Object.entries(initial)
      .filter(([file]) => file !== 'pp-d2c.config.json')
      .map(([file, content]) => ({
        path: file,
        kind: file.endsWith('.png') ? ('asset' as const) : ('internal' as const),
        sha256: createHash('sha256').update(content).digest('hex'),
        size: Buffer.byteLength(content),
      })),
    redact: (v) => v,
    save: async (file, content) => {
      saved.set(file, content);
    },
    saveBinary: async (_file, content) => content,
    remove: async () => assert.fail('must retain source'),
  });
  const invoke = async (scale?: number) =>
    JSON.parse(
      await runtime.tools.figma('export-image', {
        nodeId: '2:1',
        filename: 'icon',
        format: 'png',
        ...(scale === undefined ? {} : { scale }),
      }),
    );
  const first = await invoke();
  assert.equal(first.ok, true);
  assert.equal(first.data.observedScale, 3);
  assert.equal(first.data.reused, false);
  assert.equal(JSON.parse(saved.get('.d2c-cache/key/images.json')!)['2:1'].scale, 3);
  const second = await invoke();
  assert.equal(second.data.reused, true);
  assert.equal(second.data.observedScale, 3);
  const explicit = await invoke(2);
  assert.equal(explicit.data.observedScale, 2);
  assert.equal(explicit.data.reused, false);
  const third = await invoke();
  assert.equal(third.data.observedScale, 3);
  assert.equal(third.data.reused, false);
});
