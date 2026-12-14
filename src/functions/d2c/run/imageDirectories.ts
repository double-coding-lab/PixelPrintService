import path from 'node:path';
import { isImageFileName } from '../utils/imageObjectName';
import { normalizeRelativePath } from '../utils/paths';
import type { ExecutionFile } from './workspace';

/** 与旧映射分开保存，滚动发布时旧执行器仍能读取自己的目录格式。 */
export const imageDirectoriesPath = '.d2c-cache/image-task-directories.json';
const asciiTaskDirectory = /^\d{14}_[a-z0-9._-]+_\d+(?:_\d+)?$/i;
const taskDirectoryPattern = /^\d{14}_[\p{L}\p{N}._-]+_\d+(?:_\d+)?$/u;

/** 一个主题只分配一次上传目录；主题内子目录原样保留，避免同名文件相互覆盖。 */
export function createImageDirectories(input: {
  files: ExecutionFile[];
  assetsDir: string;
  taskDirectory: (fallbackName: string) => string;
  save: (content: string) => Promise<void>;
}) {
  const root = normalizeRelativePath(input.assetsDir.replace(/^\//, '').replace(/\/$/, ''));
  const directories = new Map<string, string>();
  const saved = input.files.find((file) => file.path === imageDirectoriesPath);
  if (saved) {
    if (saved.kind !== 'internal' || typeof saved.content !== 'string')
      throw new Error('图片目录映射无效');
    const value = JSON.parse(saved.content);
    if (value?.format !== 1 || !Array.isArray(value.directories))
      throw new Error('图片目录映射无效');
    for (const entry of value.directories) {
      if (
        !entry ||
        typeof entry.scope !== 'string' ||
        (entry.scope !== '.' && normalizeRelativePath(entry.scope) !== entry.scope) ||
        typeof entry.directory !== 'string' ||
        !taskDirectoryPattern.test(entry.directory) ||
        directories.has(entry.scope) ||
        [...directories.values()].includes(entry.directory)
      )
        throw new Error('图片目录映射无效');
      directories.set(entry.scope, entry.directory);
    }
  }

  /** 配置图片根下的首层目录是主题；设计基线等其他图片按自身父目录隔离。 */
  function locate(relative: string) {
    const normalized = normalizeRelativePath(relative);
    if (normalized !== relative || !isImageFileName(normalized)) throw new Error('图片路径无效');
    const within = normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : '';
    const scope = within.includes('/')
      ? `${root}/${within.split('/')[0]}`
      : within
        ? root
        : path.posix.dirname(normalized);
    return { scope, name: scope === '.' ? normalized : normalized.slice(scope.length + 1) };
  }

  let queue = Promise.resolve();

  return {
    /** 目录先经租约保存再发起上传；并行图片、重试和跨轮恢复取得同一主题前缀。 */
    name(relative: string): Promise<string> {
      const { scope, name } = locate(relative);
      const result = queue.then(async () => {
        let directory = directories.get(scope);
        if (!directory || !asciiTaskDirectory.test(directory)) {
          const label =
            scope === root || scope === '.'
              ? 'design-assets'
              : path.posix.basename(scope).replace(/^theme-/, '');
          const base = input.taskDirectory(label);
          if (!asciiTaskDirectory.test(base)) throw new Error('图片目录映射无效');
          const next = new Map(directories);
          const used = new Set(next.values());
          directory = base;
          for (let suffix = 2; used.has(directory); suffix++) directory = `${base}_${suffix}`;
          next.set(scope, directory);
          await input.save(
            JSON.stringify({
              format: 1,
              directories: [...next].map(([scope, directory]) => ({ scope, directory })),
            }),
          );
          directories.set(scope, directory);
        }
        return `${directory}/${name}`;
      });
      queue = result.then(
        () => {},
        () => {},
      );
      return result;
    },
  };
}
