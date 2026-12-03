import { build } from 'esbuild';
import fs from 'node:fs/promises';
import { origin } from '../src/core/source.mjs';
const config = JSON.parse(await fs.readFile('plugin.config.json', 'utf8'));
config.platformOrigin = origin(config.platformOrigin);
if (config.figmaPluginId && !/^\d+$/.test(config.figmaPluginId))
  throw Error('请填写 Figma 提供的数字插件 ID');
await fs.rm('dist', { recursive: true, force: true });
await fs.mkdir('dist', { recursive: true });
const options = {
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  target: 'es2017',
};
const main = await build({ ...options, entryPoints: ['src/figma.mjs'] });
const ui = await build({
  ...options,
  target: 'es2020',
  entryPoints: ['src/ui/figma-entry.mjs'],
  define: { __PLUGIN_CONFIG__: JSON.stringify({ platformOrigin: config.platformOrigin }) },
});
const html = (await fs.readFile('src/ui/index.html', 'utf8'))
  .replace('<!-- LOGO -->', await fs.readFile('assets/pixelprint-mark.svg', 'utf8'))
  .replace('<!-- STYLE -->', `<style>${await fs.readFile('src/ui/style.css', 'utf8')}</style>`)
  .replace(
    '<!-- SCRIPT -->',
    `<script>${ui.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')}</script>`,
  );
await fs.writeFile('dist/code.js', main.outputFiles[0].contents);
await fs.writeFile('dist/ui.html', html);
await fs.writeFile(
  'dist/manifest.json',
  JSON.stringify(
    {
      name: 'PixelPrint · Figma 生成代码',
      ...(config.figmaPluginId ? { id: String(config.figmaPluginId) } : {}),
      api: '1.0.0',
      main: 'code.js',
      ui: 'ui.html',
      editorType: ['figma'],
      documentAccess: 'dynamic-page',
      networkAccess: {
        allowedDomains: [config.platformOrigin],
        reasoning: '通过本人平台账号提交所选设计节点并查看生成进度',
      },
    },
    null,
    2,
  ) + '\n',
);
console.log(
  `Figma 插件已构建到 dist/；${config.figmaPluginId ? '已配置插件 ID' : '请填写 Figma 开发插件 ID 后重新构建并导入 manifest.json'}`,
);
