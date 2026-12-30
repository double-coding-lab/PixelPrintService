import type { PixelPrintTarget } from '../utils/targets';

export const imageRuntimePath = 'lottie/_ppImages.js';

/** 仅保留历史模块的精确后缀，供静态解析与归档摘要校验。 */
export const nativeImageLoader = `
/** 给需要内嵌位图的原生播放器准备 source。仅在播放时下载，不改写默认动画数据。 */
export async function loadLottieForNative(animation, signal) {${nativeBody()}
`;

/** 新旧模块共用原生端的去重、并发上限及取消逻辑。 */
function nativeBody() {
  return `
  if (!animation.assets || !animation.assets.length) return animation;
  const assets = animation.assets.slice();
  const urls = [...new Set(assets.map(asset => asset.p).filter(url =>
    typeof url === 'string' && (url.startsWith('https://') || url.startsWith('http://'))
  ))];
  if (!urls.length) return animation;
  const images = new Map();
  async function load(url) {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error('动画图片加载失败（HTTP ' + response.status + '）');
    const blob = await response.blob();
    try {
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('动画图片读取失败'));
        reader.readAsDataURL(blob);
      });
      images.set(url, data);
    } finally {
      if (typeof blob.close === 'function') blob.close();
    }
  }
  for (let start = 0; start < urls.length; start += 4) {
    await Promise.all(urls.slice(start, start + 4).map(load));
  }
  return { ...animation, assets: assets.map(asset =>
    images.has(asset.p) ? { ...asset, p: images.get(asset.p), u: '', e: 1 } : asset
  ) };
}`;
}

const webLoader = `// PixelPrint Lottie image loader
let support;
const probe = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAEAdQy5LVrXCBiOh/AAA=';

/** 同一运行环境共享检测中的 Promise，失败和超时都回退到原图。 */
function supportsWebp(ImageApi) {
  if (support) return support;
  support = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 1500);
    function done(ok) {
      clearTimeout(timer);
      resolve(ok);
    }
    try {
      if (typeof Image !== 'undefined' && typeof document !== 'undefined') {
        const image = new Image();
        image.onload = () => done(image.width === 1 && image.height === 1);
        image.onerror = () => done(false);
        image.src = probe;
      } else if (ImageApi && typeof ImageApi.getSize === 'function') {
        ImageApi.getSize(probe, (w, h) => done(w === 1 && h === 1), () => done(false));
      } else if (ImageApi && typeof ImageApi.getImageInfo === 'function') {
        ImageApi.getImageInfo({ src: probe, success: ({width, height}) => done(width === 1 && height === 1), fail: () => done(false) });
      } else done(false);
    } catch { done(false); }
  });
  return support;
}

/** 保留原始动画，选择当前设备能解码的位图。 */
export async function selectLottieImages(animation, ImageApi) {
  if (!animation.assets || !animation.assets.some(asset => asset.ppWebp)) return animation;
  if (!await supportsWebp(ImageApi)) return animation;
  return { ...animation, assets: animation.assets.map(asset =>
    asset.ppWebp ? { ...asset, p: asset.ppWebp } : asset
  ) };
}
`;

/** 每个会话只维护一份图片加载模块，纯矢量动画不创建。 */
export function imageRuntime(target: PixelPrintTarget, images: number, hasWebp: boolean) {
  if (!images || (target === 'h5' && !hasWebp)) return;
  const content =
    target === 'h5'
      ? webLoader
      : webLoader +
        `
/** 原生播放器仅在实际挂载时内嵌所选图片。 */
export async function loadLottieForNative(animation, signal, ImageApi) {
  animation = await selectLottieImages(animation, ImageApi);${nativeBody()}
`;
  return { path: imageRuntimePath, content };
}
