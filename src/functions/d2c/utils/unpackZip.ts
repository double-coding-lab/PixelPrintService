import { Unzip, UnzipInflate, unzipSync, type UnzipFileInfo } from 'fflate';
import { posix } from 'node:path';

/** 解析 ZIP 到内存，限制解压总量、文件数量与路径；忽略常见系统元数据。 */
export function unpackZip(bytes: Buffer) {
  let count = 0;
  let expanded = 0;
  const entries = new Map<string, UnzipFileInfo>();
  try {
    // 先只读取目录。流式解压阶段再检查实际产出的字节，避免受伪造的声明大小影响。
    unzipSync(bytes, {
      filter(entry) {
        if (
          ++count > 512 ||
          (expanded += entry.originalSize) > 48 * 1024 * 1024 ||
          entry.originalSize > 16 * 1024 * 1024 ||
          (entry.compression === 0 && entry.size !== entry.originalSize)
        )
          throw new Error('ZIP超过解压大小或文件数限制');
        const name = entry.name;
        if (
          !name ||
          name.length > 1024 ||
          /[:\\\x00-\x1f]/.test(name) ||
          name.startsWith('/') ||
          name.split('/').includes('..') ||
          posix.normalize(name) !== name ||
          ['__proto__', 'constructor', 'prototype'].includes(name) ||
          entries.has(name)
        )
          throw new Error('ZIP含无效或重复路径');
        entries.set(name, entry);
        return false;
      },
    });
    const files: Record<string, Uint8Array> = Object.create(null);
    let expected = 0;
    const reader = new Unzip((file) => {
      const entry = entries.get(file.name);
      if (!entry || file.compression !== entry.compression)
        throw new Error('ZIP 文件目录与内容不一致');
      entries.delete(file.name);
      if (
        file.name.endsWith('/') ||
        file.name.split('/').some((part) => part.startsWith('.') || part === '__MACOSX')
      )
        return;
      expected++;
      const chunks: Uint8Array[] = [];
      let size = 0;
      file.ondata = (err, chunk, final) => {
        if (err) throw err;
        size += chunk.length;
        if (size > entry.originalSize || (final && size !== entry.originalSize))
          throw new Error('ZIP 解压大小与文件声明不符');
        chunks.push(chunk);
        if (final) files[file.name] = Buffer.concat(chunks, size);
      };
      file.start();
    });
    reader.register(UnzipInflate);
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      const end = Math.min(bytes.length, offset + 8192);
      reader.push(bytes.subarray(offset, end), end === bytes.length);
    }
    if (entries.size || Object.keys(files).length !== expected) throw new Error('ZIP 文件不完整');
    return files;
  } catch (error) {
    if (error instanceof Error) throw error;
    throw new Error('无法读取ZIP，请重新打包后重试');
  }
}
