// R08 bg-landing-form
// 触发: node.name.startsWith('bg-') 或 name === 'bg'
// 反向扫产物,禁止:
//   - jsx: <img ... src=".../bg-..." ... />  或  <img ... src=".../bg.<ext>" ... />
//   - jsx: style={{ ... background... }}
//   - jsx: className="...-bg..." 里空 div (无 children) 且挂 bg
//   - scss: only explicitly marked, visible overflow may use an absolute decoration layer.

export const id = 'R08';
export const name = 'bg-landing-form';

export function check({ cache, product, config, classMap }) {
  const violations = [];
  const bgPrefix = 'bg-';

  // 先看 cache 有没有 bg- 节点 — 用于生成 nodeId 提示
  const bgNodes = [];
  for (const [nodeId, node] of Object.entries(cache.nodes)) {
    if (!node.name) continue;
    if (node.name.startsWith(bgPrefix) || node.name === 'bg') {
      bgNodes.push({ nodeId, name: node.name });
    }
  }
  if (bgNodes.length === 0) return violations;

  // jsx 反向扫
  for (const j of product.jsx) {
    const lines = j.content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // <img src=".../bg-XXX" or .../bg.<ext>
      if (/<img\b[^>]*src=[^>]*bg-/i.test(line)) {
        violations.push(mkV(id, j.rel, i + 1, line.trim(), '<img src="...bg-..."> 应用父容器 background-image 代替', bgNodes[0]));
      } else if (/<img\b[^>]*src=[^>]*\/bg\.[a-z]{2,5}["'`)]/i.test(line)) {
        violations.push(mkV(id, j.rel, i + 1, line.trim(), '<img src="...bg.<ext>"> 应用父容器 background-image 代替', bgNodes[0]));
      }

      // inline style background
      if (/style=\{\{[^}]*background/i.test(line)) {
        violations.push(mkV(id, j.rel, i + 1, line.trim(), 'inline style 挂 background 应用 className + scss background', bgNodes[0]));
      }
    }

    // 空 div 挂 bg-* (整个 <div /> 或空标签,自闭合 or 只有空白 children)
    // 简易匹配: <div className={styles.bg...} data-node-id=... />
    const emptyBgDivRe = /<div\b[^>]*className=\{styles\.(bg[A-Za-z0-9_]*)\}[^>]*\/>/g;
    let m;
    while ((m = emptyBgDivRe.exec(j.content)) !== null) {
      const idx = j.content.slice(0, m.index).split('\n').length;
      violations.push(mkV(id, j.rel, idx, m[0], '空 <div className={styles.bg...} /> 应作为父容器 background 或用父节点直接挂', bgNodes[0]));
    }
  }

  // A dedicated layer needs real design evidence, an owning element, and a non-interactive style.
  for (const s of product.style) {
    const pseudoRe = /([^{};]+)::(before|after)\s*\{([^{}]*)\}/g;
    for (const m of s.content.matchAll(pseudoRe)) {
      const [, selector, pseudo, body] = m;
      if (!/background-image\s*:/i.test(body) && !/background\s*:[^;]*url\(/i.test(body))
        continue;
      const marker = /^\s*\[data-d2c-background-layer=(["'])([^"']+)\1\]\s*$/.exec(
        selector.replace(/\/\*[\s\S]*?\*\//g, ''),
      );
      const nodeId = marker?.[2];
      const node = nodeId && cache.nodes[nodeId];
      const parent = node?._parentId && cache.nodes[node._parentId];
      const owner = nodeId && product.jsx.some((file) =>
        [...file.content.matchAll(/data-d2c-background-layer=(["'])([^"']+)\1/g)]
          .some((attribute) => attribute[2] === nodeId),
      );
      if (
        pseudo === 'before' &&
        owner &&
        bgNodes.some((bg) => bg.nodeId === nodeId) &&
        !node._hidden &&
        !node._inBakedSubtree &&
        overflowsWithoutClipping(node, parent) &&
        /(?:^|;)\s*position\s*:\s*absolute\s*(?:;|$)/i.test(body) &&
        /(?:^|;)\s*pointer-events\s*:\s*none\s*(?:;|$)/i.test(body) &&
        /(?:^|;)\s*content\s*:\s*(?:""|'')\s*(?:;|$)/i.test(body)
      ) continue;
      violations.push(mkV(
        id, s.rel, s.content.slice(0, m.index).split('\n').length, m[0].slice(0, 200),
        '只有设计允许可见溢出的真实背景可用标记过的绝对 ::before 装饰层；其余按设计尺寸与偏移挂父背景',
        bgNodes.find((bg) => bg.nodeId === nodeId) ?? bgNodes[0],
      ));
    }
  }

  return violations;
}

function overflowsWithoutClipping(node, parent) {
  const child = node.absoluteBoundingBox;
  const host = parent?.absoluteBoundingBox;
  if (!child || !host || parent.clipsContent === true) return false;
  const x = child.x - host.x;
  const y = child.y - host.y;
  return x < -0.01 || y < -0.01 || x + child.width > host.width + 0.01 ||
    y + child.height > host.height + 0.01;
}

function mkV(rule, file, line, snippet, expected, bgNode) {
  return {
    rule,
    nodeId: bgNode ? bgNode.nodeId : '(bg node in cache)',
    name: bgNode ? bgNode.name : '(bg node)',
    type: 'JSX/SCSS',
    expected,
    actual: snippet,
    file,
    line,
    snippet,
  };
}
