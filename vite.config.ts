import { buildSync } from 'esbuild';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { changelogPlugin } from './scripts/changelog.mjs';

export default defineConfig({
  root: 'web',
  plugins: [
    react(),
    changelogPlugin(),
    {
      name: 'pixelprint-page-guard',
      transformIndexHtml: {
        order: 'post',
        handler(html) {
          // 首屏入口脚本本身可能加载失败，监测不能依赖它或额外网络请求。
          const guard = buildSync({
            entryPoints: ['web/src/pageGuard.ts'],
            bundle: true,
            format: 'iife',
            target: 'es2020',
            minify: true,
            write: false,
          }).outputFiles[0].text;
          const marker = '<meta charset="UTF-8" />';
          if (!html.includes(marker)) throw new Error('缺少页面监测脚本注入位置');
          return html.replace(marker, (meta) => meta + '\n<script>' + guard + '</script>');
        },
      },
    },
  ],
  build: {
    outDir: '../dist/public',
    emptyOutDir: false,
  },
});
