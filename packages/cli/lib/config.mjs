import { mkdir, readFile, writeFile, rename, rm, lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const DEFAULT_SERVER = 'https://pp.lantao.work';

/** 凭据绑定明确的平台来源，只允许 HTTPS 或本机开发地址。 */
export function serverOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('平台地址无效');
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !['', '/'].includes(url.pathname) ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    )
  )
    throw new Error('平台地址必须是 HTTPS 根地址，本机开发可使用 HTTP');
  return url.origin;
}

/** 登录凭据使用私有目录与原子写入；不接受符号链接作为配置目录或文件。 */
export class ConfigStore {
  constructor(
    directory = process.env.PIXELPRINT_CONFIG_DIR ||
      path.join(
        process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'),
        'pixelprint-community',
      ),
  ) {
    this.directory = path.resolve(directory);
    this.filename = path.join(this.directory, 'config.json');
  }
  async load() {
    try {
      const directory = await lstat(this.directory);
      const file = await lstat(this.filename);
      if (
        directory.isSymbolicLink() ||
        !directory.isDirectory() ||
        file.isSymbolicLink() ||
        !file.isFile()
      )
        throw new Error('CLI 配置必须是普通私有文件');
      if (process.platform !== 'win32' && directory.mode & 0o077)
        throw new Error('CLI 配置目录权限过宽，请 chmod 700 配置目录');
      if (process.platform !== 'win32' && file.mode & 0o077)
        throw new Error('CLI 凭据权限过宽，请 chmod 600 配置文件');
      const value = JSON.parse(await readFile(this.filename, 'utf8'));
      if (
        value.version !== 1 ||
        !value.profiles ||
        typeof value.profiles !== 'object' ||
        Array.isArray(value.profiles)
      )
        throw new Error('CLI 配置格式无效');
      return value;
    } catch (error) {
      if (error.code === 'ENOENT') return { version: 1, profiles: {} };
      throw error;
    }
  }
  async save(value) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const directory = await lstat(this.directory);
    if (directory.isSymbolicLink() || !directory.isDirectory()) throw new Error('CLI 配置目录无效');
    if (process.platform !== 'win32' && directory.mode & 0o077)
      throw new Error('CLI 配置目录权限过宽，请 chmod 700 配置目录');
    const tmp = path.join(this.directory, `.config-${randomUUID()}`);
    try {
      await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      await rename(tmp, this.filename);
    } finally {
      await rm(tmp, { force: true });
    }
  }
}
