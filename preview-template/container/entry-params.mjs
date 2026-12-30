const id = '\0pixelprint:entry-params';

/** 只在预览文档中解析查询串，重复键与 URLSearchParams.get 一样取首值。 */
const query = `
  const params = Object.create(null);
  new URLSearchParams(window.location.search).forEach((value, key) => {
    params[key] ??= value;
  });
`;

/** URL 参数仅放进固定的入口属性，避免将 key、ref 等业务字段展开为 React 属性。 */
export function previewEntryParams(target) {
  return {
    name: 'pixelprint-entry-params',
    resolveId(source) {
      if (source === 'pixelprint:entry-params') return id;
    },
    load(source) {
      if (source !== id) return;
      if (target !== 'rn') return 'export const pageProps = {};';
      return (
        query +
        `
        export const pageProps = Object.keys(params).length ? {
          route: { params },
          params,
          navigation: {
            state: { params },
            getParam: (key, fallback) => params[key] ?? fallback,
          },
        } : {};
      `
      );
    },
  };
}
