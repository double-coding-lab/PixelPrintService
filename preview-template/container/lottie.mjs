import { readFileSync } from 'node:fs';

/** RN 和 xTaro 的浏览器预览用 SVG 播放器展示本地动画数据；业务源码仍引用原生播放器。 */
export function previewLottie(target) {
  if (target !== 'rn' && target !== 'xtaro') return;
  const id = '\0pixelprint:lottie-view';
  return {
    name: 'pixelprint-lottie-view',
    enforce: 'pre',
    resolveId(source) {
      if (source === 'lottie-react-native') return id;
    },
    load(source) {
      if (source === id) return readFileSync(new URL('./lottie-view.mjs', import.meta.url), 'utf8');
    },
  };
}
