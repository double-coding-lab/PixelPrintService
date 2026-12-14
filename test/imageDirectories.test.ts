import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createImageDirectories,
  imageDirectoriesPath,
} from '../src/functions/d2c/run/imageDirectories';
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

test('同主题并行图片及嵌套同名图片共用前缀，不同主题仅在上层目录隔离', async () => {
  const saves: string[] = [];
  const directories = createImageDirectories({
    files: [],
    taskDirectory: () => '20261214113000_学生版本_15',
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
  assert.equal(prefix, '20261214113000_学生版本_15');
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
    taskDirectory: () => '20261214113000_学生版本_15',
    assetsDir: 'assets/images/',
    save: async (content) => {
      saved = content;
    },
  });
  const name = await first.name('assets/images/theme-page/banner.png');
  assert.ok(saved);
  const restarted = createImageDirectories({
    files: [file(imageDirectoriesPath, saved)],
    taskDirectory: () => '20261214113000_学生版本_15',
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
    taskDirectory: () => '20261214113000_学生版本_15',
    assetsDir: 'static/',
    save: async (content) => {
      saved = content;
    },
  });
  assert.equal(
    await directories.name('static/theme-red/new.png'),
    '20261214113000_学生版本_15/new.png',
  );
  assert.equal(
    await directories.name('static/theme-blue/new.png'),
    '20261214113000_学生版本_15_2/new.png',
  );
  assert.equal(JSON.parse(saved).directories.length, 2);
  assert.deepEqual(files, before);
});

test('映射保存失败不返回上传地址，重试与其他主题不会覆盖已保存映射', async () => {
  let fail = true,
    saved = '';
  const directories = createImageDirectories({
    files: [],
    taskDirectory: () => '20261214113000_学生版本_15',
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
    taskDirectory: () => '20261214113000_学生版本_15',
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
      taskDirectory: () => '20261214113000_学生版本_15',
      assetsDir: 'static',
      save: async () => {},
    }),
  );
  const directories = createImageDirectories({
    files: [],
    taskDirectory: () => '20261214113000_学生版本_15',
    assetsDir: 'static',
    save: async () => assert.fail('invalid'),
  });
  for (const relative of ['static/../a.png', 'static/a.png/', '/static/a.png', 'static/a.ts'])
    assert.throws(() => directories.name(relative));
});
