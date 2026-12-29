/** 随可交付 JS 提供原生播放器的位图加载入口。JSON 归档与默认导出始终使用图床地址。 */
export const nativeImageLoader = `
/** 给需要内嵌位图的原生播放器准备 source。仅在播放时下载，不改写默认动画数据。 */
export async function loadLottieForNative(animation, signal) {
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
}
`;
