import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const sourcePath = fileURLToPath(new URL('../CHANGELOG.md', import.meta.url));

/** 先转义文本，再仅呈现日志约定的加粗标记，原始 HTML 不进入页面。 */
function inline(text) {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
}

/** 将按日期与事件维护的日志生成无需脚本的可公开浏览页面。 */
export function renderChangelog(markdown) {
  const lines = markdown.trim().split(/\r?\n/);
  if (lines.shift() !== '# PixelPrint 更新日志') throw new Error('更新日志缺少标题');
  const intro = [];
  const entries = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const date = /^## (\d{4}-\d{2}-\d{2})$/.exec(line)?.[1];
    if (date) {
      if (entries.length && entries.at(-1).date <= date)
        throw new Error('更新日期必须唯一并按倒序排列');
      entries.push({ date, items: [] });
    } else if (line.startsWith('- ') && entries.length) {
      entries.at(-1).items.push(line.slice(2));
    } else if (!entries.length && !/^[#-]/.test(line)) intro.push(line);
    else throw new Error('更新日志只接受日期标题、说明和事件列表');
  }
  if (!entries.length || entries.some((entry) => !entry.items.length))
    throw new Error('每个更新日期须包含事件');
  const content = entries
    .map(
      ({ date, items }) => `<section class="release-entry" aria-labelledby="date-${date}">
<h2 id="date-${date}"><time datetime="${date}">${date}</time></h2>
<ul>${items.map((item) => `<li>${inline(item)}</li>`).join('\n')}</ul></section>`,
    )
    .join('\n');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="description" content="PixelPrint 主要功能、体验改进和修复记录。" />
<title>更新日志 · PixelPrint</title>
<link rel="icon" type="image/svg+xml" href="/assets/pixelprint-mark.svg" />
<link rel="stylesheet" href="/assets/landing.css" />
<link rel="stylesheet" href="/assets/changelog.css" /></head>
<body><a class="skip-link" href="#main">跳到更新内容</a>
<header class="site-header wrap"><a class="brand" href="/" aria-label="PixelPrint 首页">
<img src="/assets/pixelprint-mark.svg" width="34" height="34" alt="" /><span>PixelPrint</span></a>
<a class="button button-small button-outline" href="/">返回首页</a></header>
<main id="main" class="release-page wrap"><div class="release-heading">
<p class="eyebrow">PIXELPRINT UPDATES</p><h1>更新日志</h1>
${intro.map((text) => `<p>${inline(text)}</p>`).join('\n')}</div>
<div class="release-timeline">${content}</div>
<a class="release-back" href="#main">回到顶部 ↑</a></main></body></html>\n`;
}

/** 构建和监听均从根日志取内容，避免维护两份更新事件。 */
export function changelogPlugin() {
  return {
    name: 'pixelprint-changelog',
    buildStart() {
      this.addWatchFile(sourcePath);
    },
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'changelog.html',
        source: renderChangelog(readFileSync(sourcePath, 'utf8')),
      });
    },
  };
}
