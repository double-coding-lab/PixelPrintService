import { randomInt } from 'node:crypto';

const beijingTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

const imageContentTypes = new Map([
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['webp', 'image/webp'],
  ['gif', 'image/gif'],
  ['ico', 'image/x-icon'],
  ['svg', 'image/svg+xml'],
  ['avif', 'image/avif'],
  ['bmp', 'image/bmp'],
  ['tif', 'image/tiff'],
  ['tiff', 'image/tiff'],
]);

/** 文件服务按原图格式保存 MIME；不通过图片服务重新编码。 */
export function imageContentType(fileName: string) {
  return imageContentTypes.get(/\.([a-z]+)$/i.exec(fileName)?.[1].toLowerCase() ?? '');
}

/** 仅图片使用新对象命名；字体、ZIP 和模板包继续沿用各自的存储协议。 */
export function isImageFileName(fileName: string): boolean {
  return Boolean(imageContentType(fileName));
}

/**
 * 以北京时间和四位密码学随机数创建图片对象名，保留原 basename。
 * 每次上传只调用一次；网络重试与重名冲突交由不可变存储客户端处理。
 */
export function imageObjectName(basename: string, now: Date = new Date()): string {
  if (
    !basename.trim() ||
    basename === '.' ||
    basename === '..' ||
    /[\\/\u0000-\u001f\u007f%?#]/u.test(basename)
  )
    throw new Error('图片对象文件名无效');
  return `${imageObjectDirectory(now)}/${basename}`;
}

/** 分配一个北京时间戳目录；页面/主题的后续上传复用已保存的目录值。 */
export function imageObjectDirectory(now: Date = new Date()): string {
  return `${imageTimestamp(now)}_${randomInt(1000, 10000)}`;
}

/** 会话编号用于隔离同一时间创建的同名会话。目录保留可读名称，不记录用户消息。 */
export function taskImageDirectory(task: { name?: string | null; createdAt: Date; id: string }) {
  const name =
    Array.from(
      (task.name ?? '')
        .normalize('NFC')
        .replace(/[^\p{L}\p{N}._-]+/gu, '-')
        .replace(/^[.\-]+|[.\-]+$/g, ''),
    )
      .slice(0, 30)
      .join('') || '会话';
  const taskId = String(task.id);
  if (!/^\d+$/.test(taskId)) throw new Error('图片目录会话编号无效');
  return `${imageTimestamp(new Date(task.createdAt))}_${name}_${taskId}`;
}

function imageTimestamp(time: Date) {
  const parts = beijingTime.formatToParts(time);
  return ['year', 'month', 'day', 'hour', 'minute', 'second']
    .map((type) => parts.find((part) => part.type === type)!.value)
    .join('');
}
