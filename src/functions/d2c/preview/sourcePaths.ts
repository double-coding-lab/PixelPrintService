import type { D2cFile } from '../../../models/D2cFile';

/** 与隔离构建器保持相同模板边界，报告与内部配置不参与输入摘要。 */
export function participates(file: Pick<D2cFile, 'kind' | 'path'>) {
  if (file.kind === 'internal' || !file.path) return false;
  if (file.path.startsWith('design-reference/')) return false;
  const parts = file.path.split('/');
  if (
    parts.some(
      (part) =>
        /^(?:node_modules|internal|__preview|config|configs|dist|build|coverage)$/i.test(part) ||
        /^(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.ya?ml|yarn\.lock|bun\.lockb?|(?:vite|postcss|babel|webpack|rollup|eslint|prettier|tailwind|next|metro|preview|tsconfig|jsconfig)(?:[.-].*)?|.*\.config\.[^.]+)$/i.test(
          part,
        ),
    )
  )
    return false;
  const asset = /\.(?:png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wav)$/i.test(
    file.path,
  );
  return (
    asset ||
    (!file.path.startsWith('public/') && /\.(?:tsx?|jsx?|css|scss|sass|json)$/i.test(file.path))
  );
}

/** 预览与首轮源码使用相同的默认入口，多个候选无法区分时交给调用方选择。 */
export function defaultPreviewEntry(entries: string[]) {
  const preferred = entries.filter((entry) =>
    /^(?:src\/)?pages\/[^/]+\/index\.(?:tsx|jsx)$/i.test(entry),
  );
  const conventional = [
    'src/App.tsx',
    'src/App.jsx',
    'App.tsx',
    'App.jsx',
    'src/index.tsx',
    'index.tsx',
  ].filter((entry) => entries.includes(entry));
  return preferred.length === 1
    ? preferred[0]
    : preferred.length === 0 && conventional.length === 1
      ? conventional[0]
      : entries.length === 1
        ? entries[0]
        : undefined;
}
