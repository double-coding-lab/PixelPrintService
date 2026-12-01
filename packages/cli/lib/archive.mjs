import { unzipSync } from 'fflate';
import { mkdir, writeFile, rename, rm, lstat } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX_ARCHIVE = 100 * 1024 * 1024;
const MAX_CONTENT = 512 * 1024 * 1024;

/** 解压前检查ZIP目录、压缩体积和Unix类型，拒绝路径穿越、符号链接及ZIP64。 */
function parseArchive(bytes) {
  if (bytes.length > MAX_ARCHIVE || bytes.length < 22) throw new Error('源码ZIP大小无效');
  const buffer = Buffer.from(bytes);
  let end = -1;
  for (let offset = buffer.length - 22; offset >= Math.max(0, buffer.length - 65557); offset--)
    if (
      buffer.readUInt32LE(offset) === 0x06054b50 &&
      offset + 22 + buffer.readUInt16LE(offset + 20) === buffer.length
    ) {
      end = offset;
      break;
    }
  if (end < 0 || buffer.readUInt16LE(end + 4) || buffer.readUInt16LE(end + 6))
    throw new Error('源码ZIP目录无效');
  const count = buffer.readUInt16LE(end + 10),
    centralSize = buffer.readUInt32LE(end + 12);
  let cursor = buffer.readUInt32LE(end + 16),
    total = 0;
  if (
    count > 10000 ||
    count === 65535 ||
    cursor + centralSize !== end ||
    buffer.readUInt16LE(end + 8) !== count
  )
    throw new Error('源码ZIP超出解压限制');
  const names = new Set();
  const files = [];
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > end || buffer.readUInt32LE(cursor) !== 0x02014b50)
      throw new Error('源码ZIP目录损坏');
    const length = buffer.readUInt16LE(cursor + 28),
      extra = buffer.readUInt16LE(cursor + 30),
      comment = buffer.readUInt16LE(cursor + 32);
    const name = buffer.subarray(cursor + 46, cursor + 46 + length).toString('utf8');
    const mode = buffer.readUInt32LE(cursor + 38) >>> 16,
      type = mode & 0o170000;
    const size = buffer.readUInt32LE(cursor + 24),
      compressed = buffer.readUInt32LE(cursor + 20);
    const key = name.replace(/\/$/, '').toLowerCase();
    if (
      !name ||
      name.includes('\\') ||
      /[\x00-\x1f\x7f:]/.test(name) ||
      name.startsWith('/') ||
      name
        .split('/')
        .some(
          (part, n, parts) =>
            part === '..' ||
            part === '.' ||
            (!part && n < parts.length - 1) ||
            /[. ]$/.test(part) ||
            /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
        ) ||
      names.has(key) ||
      ![0, 0o100000, 0o040000].includes(type) ||
      buffer.readUInt16LE(cursor + 8) & 1 ||
      ![0, 8].includes(buffer.readUInt16LE(cursor + 10)) ||
      size === 0xffffffff ||
      compressed === 0xffffffff ||
      size > 100 * 1024 * 1024 ||
      (total += size) > MAX_CONTENT
    )
      throw new Error('源码ZIP包含不安全或重复路径，或超出解压限制');
    names.add(key);
    files.push({ name, size });
    cursor += 46 + length + extra + comment;
    if (cursor > end) throw new Error('源码ZIP目录损坏');
  }
  if (cursor !== end) throw new Error('源码ZIP目录无效');
  const regularNames = new Set(
    files.filter((entry) => !entry.name.endsWith('/')).map((entry) => entry.name.toLowerCase()),
  );
  for (const { name } of files) {
    const parts = name.replace(/\/$/, '').split('/');
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/').toLowerCase();
      if (regularNames.has(parent)) throw new Error('源码ZIP路径相互冲突');
    }
  }
  return { files, end };
}

/** 仅暴露已验证目录；解压时同时保留该目录的唯一终点。 */
export function inspectArchive(bytes) {
  return parseArchive(bytes).files;
}

/** 提交远端任务前先检查输出目录，避免无效下载创建多余版本。 */
export async function requireNewOutput(destination) {
  const output = path.resolve(destination);
  try {
    await lstat(output);
    throw new Error('输出目录已存在，请选择新的 --out 路径');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return output;
}

/** 只向全新的输出目录原子落盘，始终保留本地已有项目。 */
export async function extractArchive(bytes, destination) {
  const { files: entries, end } = parseArchive(bytes);
  const output = path.resolve(destination);
  try {
    await lstat(output);
    throw new Error('输出目录已存在，请选择新的 --out 路径');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await mkdir(path.dirname(output), { recursive: true });
  const stage = path.join(path.dirname(output), `.pixelprint-${randomUUID()}`);
  await mkdir(stage, { mode: 0o700 });
  try {
    // 删除已校验EOCD后的注释并归零长度，防止解压器在注释内选择另一份目录。
    const canonical = Buffer.from(bytes.subarray(0, end + 22));
    canonical.writeUInt16LE(0, end + 20);
    const approved = new Map(entries.map((entry) => [entry.name, entry.size]));
    const data = unzipSync(new Uint8Array(canonical), {
      filter: (file) => {
        if (!approved.has(file.name) || approved.get(file.name) !== file.originalSize)
          throw new Error('源码ZIP解压目录与校验目录不一致');
        return !file.name.endsWith('/');
      },
    });
    for (const entry of entries) {
      if (entry.name.endsWith('/')) continue;
      const content = data[entry.name];
      if (!content || content.byteLength !== entry.size) throw new Error('源码ZIP正文与目录不一致');
      const target = path.join(stage, entry.name);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content, { flag: 'wx', mode: 0o600 });
    }
    // POSIX rename does not replace a nonempty directory; require absent destination again.
    try {
      await lstat(output);
      throw new Error('输出目录已被创建，已保留现有目录');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await rename(stage, output);
    return {
      directory: output,
      files: entries.filter((entry) => !entry.name.endsWith('/')).length,
    };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
