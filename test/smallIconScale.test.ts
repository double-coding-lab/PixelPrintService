import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { selectSliceScale } from '../src/functions/d2c/run/sliceScale';
import { prepareSlices } from '../src/functions/d2c/run/slices';

/** 自动倍率在导出前由节点自身边界决定，未知数据保留原倍率。 */
test('小图按375逻辑宽选择3倍，背景、长条及无效几何保持2倍', () => {
  for (const [width, height, base, expected] of [
    [12, 12, 375, 3],
    [24, 48, 375, 3],
    [48, 24, 375, 3],
    [24.01, 24.01, 375, 2],
    [24, 48.01, 375, 2],
    [32, 32, 375, 2],
    [4, 200, 375, 2],
    [48, 48, 750, 3],
    [48, 96, 750, 3],
    [48.01, 48.01, 750, 2],
    [0, 12, 375, 2],
    [NaN, 12, 375, 2],
    [Infinity, 12, 375, 2],
    [12, 12, 0, 2],
  ])
    assert.equal(selectSliceScale({ width, height }, base), expected);
  assert.equal(selectSliceScale(null), 2);
  assert.equal(selectSliceScale({ width: '12', height: 12 }), 2);
  assert.equal(selectSliceScale({ width: 16, height: 16 }, 375, 'bg-small'), 2);
  assert.equal(selectSliceScale({ width: 16, height: 16 }, 375, 'img-small'), 3);
});

test('一轮设计读取直接选择倍率，重复切图复用，倍率变化只重导受影响节点', async (t) => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'small-icon-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const exported: { node: string; scale: number }[] = [];
  let trees = 0;
  const children = [
    { id: '2:1', name: 'img-arrow', absoluteBoundingBox: { x: 0, y: 0, width: 16, height: 16 } },
    { id: '2:2', name: 'img-banner', absoluteBoundingBox: { x: 0, y: 0, width: 200, height: 80 } },
    { id: '2:3', name: 'bg-small', absoluteBoundingBox: { x: 0, y: 0, width: 16, height: 16 } },
    { id: '2:4', name: 'img-next', absoluteBoundingBox: { x: 0, y: 0, width: 32, height: 32 } },
  ];
  async function save(relative: string, content: string | Buffer) {
    const filename = path.join(workspace, relative);
    await fs.mkdir(path.dirname(filename), { recursive: true });
    await fs.writeFile(filename, content);
  }
  const options = {
    workspace,
    figmaUrl: 'https://www.figma.com/design/key/?node-id=1-2',
    slug: 'page',
    assetsDir: 'static',
    scope: 'same-design',
    figmaBase: 375,
    signal: new AbortController().signal,
    assertLease: async () => {},
    saveText: save,
    saveBinary: save,
    request: async (address: string, kind: 'json' | 'image') => {
      const url = new URL(address);
      if (url.pathname.endsWith('/nodes')) {
        trees++;
        return Buffer.from(
          JSON.stringify({
            version: 'v1',
            nodes: { '1:2': { document: { id: '1:2', name: 'page', children } } },
          }),
        );
      }
      if (kind === 'json') {
        const node = url.searchParams.get('ids')!,
          scale = Number(url.searchParams.get('scale'));
        exported.push({ node, scale });
        return Buffer.from(
          JSON.stringify({ images: { [node]: `https://images.test/${node}/${scale}` } }),
        );
      }
      const [, nodeId, factor] = url.pathname.split('/');
      const item = children.find((node) => node.id === nodeId)!;
      const bytes = Buffer.alloc(25);
      Buffer.from('89504e470d0a1a0a', 'hex').copy(bytes);
      bytes.writeUInt32BE(item.absoluteBoundingBox.width * Number(factor), 16);
      bytes.writeUInt32BE(item.absoluteBoundingBox.height * Number(factor), 20);
      return bytes;
    },
  };
  const first = await prepareSlices(options);
  assert.equal(trees, 1);
  assert.deepEqual(exported, [
    { node: '2:1', scale: 3 },
    { node: '2:2', scale: 2 },
    { node: '2:3', scale: 2 },
    { node: '2:4', scale: 2 },
  ]);
  assert.ok(first.manifest.themes[0].entries.every((entry) => entry.sizeWarning === null));
  // 模拟历史2倍小图条目：即使字节与摘要仍完整，也不能作为3倍导出复用。
  for (const relative of [
    '.d2c-cache/key/slice-partial-page.json',
    '.d2c-cache/key/slice-manifest-page.json',
  ]) {
    const filename = path.join(workspace, relative);
    const old = JSON.parse(await fs.readFile(filename, 'utf8'));
    for (const record of old.entries ?? [])
      if (record.entry.nodeId === '2:1') record.entry.scale = 2;
    for (const entry of old.themes?.[0]?.entries ?? []) if (entry.nodeId === '2:1') entry.scale = 2;
    await fs.writeFile(filename, JSON.stringify(old));
  }
  exported.length = 0;
  await prepareSlices(options);
  assert.deepEqual(exported, [{ node: '2:1', scale: 3 }]);
  exported.length = 0;
  await prepareSlices(options);
  assert.deepEqual(exported, []);
  // 750宽设计使32x32成为16x16；大图和背景保持原导出参数及有效缓存。
  await prepareSlices({ ...options, figmaBase: 750 });
  assert.deepEqual(exported, [{ node: '2:4', scale: 3 }]);
  exported.length = 0;
  await prepareSlices({ ...options, figmaBase: 750 });
  assert.deepEqual(exported, []);
});
