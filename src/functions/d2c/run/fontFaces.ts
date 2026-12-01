import { parse } from 'postcss-scss';
import type { Container, Root } from 'postcss';
import type { FontFace } from '@/config/fontFaces';

const begin = '/* pixelprint:font-faces:start */';
const end = '/* pixelprint:font-faces:end */';
const managed =
  /\n?\/\* pixelprint:font-faces:start \*\/[\s\S]*?\/\* pixelprint:font-faces:end \*\/\n?/g;

/** 只识别静态 family 列表；变量与表达式交由原样式处理，不猜造字体名。 */
function families(value: string) {
  return value.split(',').map((part) =>
    part
      .trim()
      .replace(/^(['"])(.*)\1$/, '$2')
      .toLowerCase(),
  );
}

/** CSS 的普通、粗体与数值字重；动态及相对字重不能伪造成已知使用。 */
function weight(value: string | undefined): number | undefined {
  if (!value || value === 'normal') return 400;
  if (value === 'bold') return 700;
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 && number <= 1000 ? number : undefined;
}

/** 未配置精确字重时按CSS字体匹配顺序取一款，避免把同字体所有文件一次注入。 */
function matchingFace(catalog: readonly FontFace[], family: string, wanted: number, style: string) {
  const familyFaces = catalog.filter((face) => face.family.toLowerCase() === family);
  const exactStyle = familyFaces.filter((face) => face.style === style);
  const candidates = exactStyle.length
    ? exactStyle
    : familyFaces.filter((face) => face.style === 'normal');
  const rank = (value: number) =>
    wanted < 400
      ? value <= wanted
        ? wanted - value
        : 1000 + value - wanted
      : wanted <= 500
        ? value >= wanted && value <= 500
          ? value - wanted
          : value < wanted
            ? 1000 + wanted - value
            : 2000 + value - wanted
        : value >= wanted
          ? value - wanted
          : 1000 + wanted - value;
  return candidates.sort((a, b) => rank(a.weight) - rank(b.weight))[0];
}

/** 保留原始样式，只重建平台标记区域；字体声明随源码保存，预览和导出使用相同字节。 */
export function injectFontFaces(relative: string, content: string, catalog: readonly FontFace[]) {
  if (!/\.(css|scss)$/i.test(relative)) return content;
  const source = content.replace(managed, '');
  let root: Root;
  try {
    root = parse(source, { from: relative });
  } catch {
    return content;
  }
  const requested = new Set<string>();
  const existing = new Set<string>();
  const usedFamilies = new Set<string>();
  const inheritedWeights = new Set<number>();
  const key = (face: FontFace) => `${face.family.toLowerCase()}\n${face.weight}\n${face.style}`;
  const declarations = (node: Container) => {
    const values: Record<string, string> = {};
    for (const child of node.nodes ?? []) {
      if (child.type !== 'decl') continue;
      const prop = child.prop.toLowerCase();
      values[prop] = child.value.trim();
      if (prop !== 'font') continue;
      const shorthand =
        /^(.*?)\b\d*\.?\d+(?:px|em|rem|pt|pc|in|cm|mm|vh|vw|%)(?:\s*\/\s*[^\s]+)?\s+(.+)$/i.exec(
          child.value,
        );
      if (!shorthand) continue;
      values['font-family'] = shorthand[2];
      values['font-weight'] = /\b(bold|[1-9]\d{0,2}|1000)\b/i.exec(shorthand[1])?.[1] ?? '400';
      values['font-style'] = /\bitalic\b/i.test(shorthand[1]) ? 'italic' : 'normal';
    }
    return values;
  };
  root.walkAtRules('font-face', (node) => {
    const props = declarations(node);
    for (const face of catalog)
      if (
        families(props['font-family'] ?? '').includes(face.family.toLowerCase()) &&
        weight(props['font-weight']) === face.weight &&
        (props['font-style'] ?? 'normal') === face.style
      )
        existing.add(key(face));
  });
  root.walkRules((node) => {
    const props = declarations(node);
    const ancestry = { ...props };
    for (let parent = node.parent; parent && parent.type !== 'root'; parent = parent.parent) {
      const inherited = declarations(parent);
      for (const prop of ['font-family', 'font-weight', 'font-style'])
        ancestry[prop] ??= inherited[prop];
    }
    const used = families(ancestry['font-family'] ?? '');
    const usedWeight = weight(ancestry['font-weight']);
    const style = ancestry['font-style'] ?? 'normal';
    if (!ancestry['font-family'] && props['font-weight'] && usedWeight)
      inheritedWeights.add(usedWeight);
    for (const family of used) {
      if (!catalog.some((face) => face.family.toLowerCase() === family)) continue;
      usedFamilies.add(family);
      const selected = matchingFace(catalog, family, usedWeight ?? 400, style);
      if (selected) requested.add(key(selected));
    }
  });
  // 跨选择器继承的字重没有显式family时，保留已用字体所需的候选，避免正文粗体回退。
  for (const family of usedFamilies)
    for (const usedWeight of inheritedWeights) {
      const selected = matchingFace(catalog, family, usedWeight, 'normal');
      if (selected) requested.add(key(selected));
    }
  const selected = catalog.filter((face) => requested.has(key(face)) && !existing.has(key(face)));
  if (!selected.length) return source;
  const css = selected
    .map((face) =>
      [
        '@font-face {',
        `  font-family: ${JSON.stringify(face.family)};`,
        `  src: url(${JSON.stringify(face.src)}) format(${JSON.stringify(face.format)});`,
        `  font-style: ${face.style};`,
        `  font-weight: ${face.weight};`,
        `  font-display: ${face.display};`,
        '}',
      ].join('\n'),
    )
    .join('\n\n');
  return `${source.trimEnd()}\n\n${begin}\n${css}\n${end}\n`;
}
