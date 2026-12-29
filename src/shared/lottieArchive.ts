/** 长期引用的动画清单和图片按内容摘要写入独立目录，与运行预览和版本回收隔离。 */
export const lottieArchiveDirectory = 'lottie-permanent';

/** 文件服务器可在业务目录前增加分区和通道，删除时按完整路径段保护。 */
export function isLottieArchiveKey(key: string) {
  return key.split('/').includes(lottieArchiveDirectory);
}
