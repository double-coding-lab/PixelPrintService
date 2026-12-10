import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  persistDesignReference,
  designReferencePaths,
  isDesignReferenceRoot,
} from '../src/functions/d2c/run/designReference';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6ncAAAAASUVORK5CYII=',
  'base64',
);

test('画布基准接受顶层和Section内页面，拒绝页面内部图层、其他根及缺失缓存', () => {
  const cache = {
    node: {
      id: '0:1',
      type: 'CANVAS',
      children: [
        { id: '121:706', type: 'FRAME', children: [{ id: '2:3', type: 'FRAME' }] },
        { id: '3:1', type: 'SECTION', children: [{ id: '3:2', type: 'FRAME' }] },
        { id: '4:1', type: 'GROUP', children: [{ id: '4:2', type: 'FRAME' }] },
        { id: '5:1', type: 'FRAME', visible: false },
      ],
    },
  };
  assert.equal(isDesignReferenceRoot('0:1', '0:1', undefined), true);
  for (const id of ['121:706', '3:2']) assert.equal(isDesignReferenceRoot('0:1', id, cache), true);
  for (const id of ['2:3', '4:2', '5:1', '9:9'])
    assert.equal(isDesignReferenceRoot('0:1', id, cache), false);
  assert.equal(isDesignReferenceRoot('0:2', '121:706', cache), false);
  assert.equal(isDesignReferenceRoot('0:1', '121:706', undefined), false);
  assert.equal(
    isDesignReferenceRoot('0:1', '121:706', { node: { ...cache.node, type: 'FRAME' } }),
    false,
  );
});

/** 使用真实临时文件与注入的存储记录，既不请求Figma也不上传外部对象。 */
async function fixture(t: test.TestContext) {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'design-reference-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const paths = designReferencePaths('fixedKey', '1:2');
  const outputPath = path.join(workspace, paths.temporary);
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, png);
  const calls: string[] = [];
  const input = {
    workspace,
    fileKey: 'fixedKey',
    nodeId: '1:2',
    outputPath,
    figmaUrl: 'https://www.figma.com/design/fixedKey/Page?node-id=1-2&t=share#ignored',
    scale: 1,
    maxBytes: 1024,
    saveBinary: async (relative: string, content: Buffer) => {
      calls.push(relative);
      assert.deepEqual(content, png);
    },
    save: async (relative: string, _content: string, internal: boolean) => {
      calls.push(relative);
      assert.equal(internal, true);
    },
  };
  return { input, calls, paths };
}

test('根截图先上传真实图片再记录来源；基准位于切图目录外且不声称锁定设计版本', async (t) => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.input.workspace, '.d2c-cache/fixedKey'), { recursive: true });
  await fs.writeFile(
    path.join(f.input.workspace, '.d2c-cache/fixedKey/meta.json'),
    JSON.stringify({ lastModified: '2026-11-03T01:00:00Z' }),
  );
  const result = await persistDesignReference(f.input);
  assert.deepEqual(f.calls, [f.paths.image, f.paths.metadata]);
  assert.equal(result.width, 1);
  assert.equal(result.height, 1);
  assert.equal(result.designLastModified, '2026-11-03T01:00:00Z');
  assert.equal(result.versionVerified, false);
  assert.equal(result.sourceUrl, 'https://www.figma.com/design/fixedKey/Page?node-id=1-2');
  assert.deepEqual(await fs.readFile(path.join(f.input.workspace, f.paths.image)), png);
  assert.equal(
    JSON.parse(await fs.readFile(path.join(f.input.workspace, f.paths.metadata), 'utf8')).sha256,
    result.sha256,
  );
});

test('拒绝任意输出路径、符号链接、伪造PNG和超限图片，均不保存', async (t) => {
  const f = await fixture(t);
  await assert.rejects(persistDesignReference({ ...f.input, outputPath: '/etc/passwd' }));
  await assert.rejects(persistDesignReference({ ...f.input, maxBytes: 32 }));
  await fs.writeFile(f.input.outputPath, Buffer.alloc(50));
  await assert.rejects(persistDesignReference(f.input));
  await fs.unlink(f.input.outputPath);
  const elsewhere = path.join(f.input.workspace, 'elsewhere.png');
  await fs.writeFile(elsewhere, png);
  await fs.symlink(elsewhere, f.input.outputPath);
  await assert.rejects(persistDesignReference(f.input));
  assert.deepEqual(f.calls, []);
  assert.throws(() => designReferencePaths('../bad', '1:2'));
});

test('上传失败保留临时原图且不会留下成功元数据', async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    persistDesignReference({
      ...f.input,
      saveBinary: async () => {
        throw new Error('upload failed');
      },
    }),
    /upload failed/,
  );
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await fs.readFile(f.input.outputPath), png);
  await assert.rejects(fs.stat(path.join(f.input.workspace, f.paths.metadata)), { code: 'ENOENT' });
});
