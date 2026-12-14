import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createImageDirectories,
  imageDirectoriesPath,
} from '../src/functions/d2c/run/imageDirectories';
import { taskImageDirectory } from '../src/functions/d2c/utils/imageObjectName';
import type { ExecutionFile } from '../src/functions/d2c/run/workspace';

/** 只模拟稳定文件记录，测试不访问对象存储或数据库。 */
function file(path: string, content: string | null, fileName?: string): ExecutionFile {
  return {
    path,
    content,
    kind: fileName ? 'asset' : 'internal',
    objectLocator: fileName ? { fileName } : null,
    size: 1,
    sha256: 'offline',
  };
}

test('默认会话取设计分组，设计词使用英文，其余中文标题使用无声调拼音', () => {
  const task = { createdAt: new Date('2026-12-14T05:34:39Z'), id: '23' };
  for (const name of ['H5 会话', 'RN-会话', 'xTaro 会话', '', null]) {
    assert.equal(
      taskImageDirectory({ ...task, name }, 'design-reference'),
      '20261214133439_design-reference_23',
    );
  }
  assert.equal(taskImageDirectory({ ...task, name: '主标题' }), '20261214133439_main-title_23');
  assert.equal(
    taskImageDirectory({ ...task, name: '学生版本' }),
    '20261214133439_xue-sheng-ban-ben_23',
  );
  assert.equal(
    taskImageDirectory({ ...task, name: ' Café VIP 2 ' }),
    '20261214133439_cafe-vip-2_23',
  );
});

test('同主题并行图片及嵌套同名图片共用前缀，不同主题仅在上层目录隔离', async () => {
  const saves: string[] = [];
  const directories = createImageDirectories({
    files: [],
    taskDirectory: () => '20261214113000_xue-sheng-ban-ben_15',
    assetsDir: 'static/',
    save: async (content) => {
      saves.push(content);
    },
  });
  const [banner, icon, nested, other] = await Promise.all([
    directories.name('static/theme-red/banner.png'),
    directories.name('static/theme-red/icon.png'),
    directories.name('static/theme-red/icons/icon.png'),
    directories.name('static/theme-blue/banner.png'),
  ]);
  const prefix = banner.split('/')[0];
  assert.equal(prefix, '20261214113000_xue-sheng-ban-ben_15');
  assert.equal(icon, `${prefix}/icon.png`);
  assert.equal(nested, `${prefix}/icons/icon.png`);
  assert.equal(other, `${prefix}_2/banner.png`);
  assert.equal(saves.length, 2);
  assert.deepEqual(
    JSON.parse(saves[1]).directories.map((entry: { scope: string }) => entry.scope),
    ['static/theme-red', 'static/theme-blue'],
  );
});

test('上传前先保存目录，下一轮补切或重试读取同一映射且不重新分配', async () => {
  let saved = '';
  const first = createImageDirectories({
    files: [],
    taskDirectory: () => '20261214113000_xue-sheng-ban-ben_15',
    assetsDir: 'assets/images/',
    save: async (content) => {
      saved = content;
    },
  });
  const name = await first.name('assets/images/theme-page/banner.png');
  assert.ok(saved);
  const restarted = createImageDirectories({
    files: [file(imageDirectoriesPath, saved)],
    taskDirectory: () => '20261214113000_xue-sheng-ban-ben_15',
    assetsDir: 'assets/images/',
    save: async () => assert.fail('已有主题不应重新保存目录'),
  });
  assert.equal(await restarted.name('assets/images/theme-page/banner.png'), name);
  assert.equal(
    await restarted.name('assets/images/theme-page/missing.png'),
    name.replace('banner.png', 'missing.png'),
  );
});

test('旧会话的新上传使用具名目录并保留全部旧对象定位', async () => {
  const files = [
    file(
      '.d2c-cache/image-directories.json',
      JSON.stringify({
        format: 1,
        directories: [{ scope: 'static/theme-red', directory: '20261111164606_7118' }],
      }),
    ),
    file('static/theme-red/z.png', null, '8/channel/20261111164614_3219/z.png'),
    file('static/theme-red/a.png', null, '8/channel/20261111164606_7118/a.png'),
    file('static/theme-blue/a.png', null, '8/channel/20261111164800_1234/a.png'),
  ];
  const before = structuredClone(files);
  let saved = '';
  const directories = createImageDirectories({
    files,
    taskDirectory: () => '20261214113000_xue-sheng-ban-ben_15',
    assetsDir: 'static/',
    save: async (content) => {
      saved = content;
    },
  });
  assert.equal(
    await directories.name('static/theme-red/new.png'),
    '20261214113000_xue-sheng-ban-ben_15/new.png',
  );
  assert.equal(
    await directories.name('static/theme-blue/new.png'),
    '20261214113000_xue-sheng-ban-ben_15_2/new.png',
  );
  assert.equal(JSON.parse(saved).directories.length, 2);
  assert.deepEqual(files, before);
});

test('已保存的默认中文目录只在上传时升级，旧图片地址及同名主题均保留', async () => {
  const base = '20261214133439_summer-trip_23';
  const legacy = '20261214133439_H5-会话_23';
  const files = [
    file(
      imageDirectoriesPath,
      JSON.stringify({
        format: 1,
        directories: [
          { scope: 'design-reference', directory: legacy },
          { scope: 'static/theme-other', directory: base },
        ],
      }),
    ),
    file('design-reference/root-121_706.png', null, legacy + '/root-121_706.png'),
  ];
  const before = structuredClone(files);
  const updates: string[] = [];
  const directories = createImageDirectories({
    files,
    taskDirectory: (label) => {
      assert.equal(label, 'design-reference');
      return base;
    },
    assetsDir: 'static',
    save: async (value) => {
      updates.push(value);
    },
  });
  assert.equal(
    await directories.name('design-reference/root-121_707.png'),
    base + '_2/root-121_707.png',
  );
  assert.equal(
    await directories.name('design-reference/root-121_708.png'),
    base + '_2/root-121_708.png',
  );
  assert.equal(await directories.name('static/theme-other/banner.png'), base + '/banner.png');
  assert.equal(updates.length, 1);
  assert.deepEqual(files, before);
  const mapping = JSON.parse(updates[0]).directories;
  assert.deepEqual(mapping, [
    { scope: 'design-reference', directory: base + '_2' },
    { scope: 'static/theme-other', directory: base },
  ]);
});

test('映射保存失败不返回上传地址，重试与其他主题不会覆盖已保存映射', async () => {
  let fail = true,
    saved = '';
  const directories = createImageDirectories({
    files: [],
    taskDirectory: () => '20261214113000_xue-sheng-ban-ben_15',
    assetsDir: 'static',
    save: async (content) => {
      if (fail) throw new Error('SAVE_FAILED');
      saved = content;
    },
  });
  await assert.rejects(directories.name('static/theme-red/a.png'), /SAVE_FAILED/);
  fail = false;
  const name = await directories.name('static/theme-red/a.png');
  await directories.name('static/theme-blue/a.png');
  const restart = createImageDirectories({
    files: [file(imageDirectoriesPath, saved)],
    taskDirectory: () => '20261214113000_xue-sheng-ban-ben_15',
    assetsDir: 'static',
    save: async () => {},
  });
  assert.equal(await restart.name('static/theme-red/a.png'), name);
  assert.equal(JSON.parse(saved).directories.length, 2);
});

test('损坏映射阻断恢复，路径穿越与非图片不产生映射写入', () => {
  assert.throws(() =>
    createImageDirectories({
      files: [file(imageDirectoriesPath, '{')],
      taskDirectory: () => '20261214113000_xue-sheng-ban-ben_15',
      assetsDir: 'static',
      save: async () => {},
    }),
  );
  const directories = createImageDirectories({
    files: [],
    taskDirectory: () => '20261214113000_xue-sheng-ban-ben_15',
    assetsDir: 'static',
    save: async () => assert.fail('invalid'),
  });
  for (const relative of ['static/../a.png', 'static/a.png/', '/static/a.png', 'static/a.ts'])
    assert.throws(() => directories.name(relative));
});
