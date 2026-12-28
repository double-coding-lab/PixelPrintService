import ts from 'typescript';
import type { PaintPlan } from './designPaint';

/** Check attributable static styles only. Dynamic themes and unmarked components need visual review. */
export function paintCoverage(
  plans: PaintPlan[],
  sources: { path: string; content: string }[],
  measured?: { add(id: 'DESIGN-GRADIENT' | 'DESIGN-RADIUS'): void },
) {
  const byId = new Map(plans.map((p) => [p.nodeId, p]));
  const problems: {
    rule: string;
    nodeId: string;
    name: string;
    file: string;
    line: number;
    type: string;
    snippet: string;
    expected: string;
    actual: string;
  }[] = [];
  const css = sources
    .filter((s) => /\.(?:css|scss|less)$/.test(s.path))
    .map((s) => s.content)
    .join('\n');
  for (const { path, content } of sources) {
    if (!/\.[jt]sx?$/.test(path) || !content.includes('data-node-id')) continue;
    const file = ts.createSourceFile(
      path,
      content,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    function visit(node: ts.Node) {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const attrs = new Map(
          node.attributes.properties
            .filter(ts.isJsxAttribute)
            .map((a) => [a.name.getText(), a.initializer?.getText() ?? '']),
        );
        const id = attrs.get('data-node-id')?.match(/^\{?["']([^"']+)["']\}?$/)?.[1];
        const plan = byId.get(id ?? '');
        if (!plan) return;
        const tag = node.tagName.getText();
        const style = attrs.get('style') ?? '';
        const cls = attrs.get('className') ?? '';
        let body = style;
        for (const [, key] of (style + ' ' + cls).matchAll(/\bstyles?\.(\w+)/g)) {
          body +=
            ' ' + (content.match(new RegExp('\\b' + key + '\\s*:\\s*\\{([^{}]*)\\}'))?.[1] ?? '');
        }
        for (const key of cls.match(/[\w-]+/g) ?? []) {
          if (key !== 'styles')
            body += ' ' + (css.match(new RegExp('\\.' + key + '\\s*\\{([^{}]*)\\}'))?.[1] ?? '');
        }
        function issue(rule: string, expected: string, actual: string) {
          problems.push({
            rule,
            nodeId: plan!.nodeId,
            name: plan!.name,
            file: path,
            type: 'SOURCE',
            line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1,
            snippet: tag,
            expected,
            actual,
          });
        }
        const gradient = /Gradient$/.test(tag) || /gradient\s*\(/i.test(body);
        const image = /^(?:img|X?Image|ImageBackground)$/.test(tag) || /url\s*\(/.test(body);
        if (plan.strategy && plan.strategy !== 'isolate' && (image || gradient))
          measured?.add('DESIGN-GRADIENT');
        if (plan.shape && plan.strategy === 'linear' && image && !gradient)
          issue('DESIGN-GRADIENT', '规则矢量背景使用线性渐变组件', '使用图片');
        if (
          plan.strategy &&
          plan.strategy !== 'isolate' &&
          !gradient &&
          !image &&
          /\b(?:background(?:Color|-color)?|color)\s*:\s*['"]?(?:#|rgba?\(|white|transparent)/i.test(
            body,
          )
        ) {
          issue('DESIGN-GRADIENT', '保留设计渐变或使用对应切图', '该层仅检测到纯色');
        }
        if (
          !plan.radii ||
          image ||
          !body.trim() ||
          !/(?:background|radius|overflow|colors?\s*:)/i.test(body)
        )
          return;
        const corners = ['top-left', 'top-right', 'bottom-right', 'bottom-left'];
        const normalized = body.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
        const short = normalized
          .match(/border-radius\s*:\s*['"]?([\d.\w% ]+)/)?.[1]
          .trim()
          .split(/\s+/);
        if (short || /border-(?:top|bottom)-(?:left|right)-radius/.test(normalized))
          measured?.add('DESIGN-RADIUS');
        const missing = corners.filter((corner, i) => {
          if (!plan.radii![i]) return false;
          const local = normalized.match(
            new RegExp('border-' + corner + '-radius\\s*:\\s*([^,;}]+)'),
          )?.[1];
          const v = local ?? short?.[short.length === 3 && i === 3 ? 1 : i % short.length];
          return v
            ? /^['"]?0(?:px|%|rem)?['"]?\s*$/.test(v)
            : !normalized.includes('border-radius') && !/\.\.\.|\bstyles?\.|\?/.test(style);
        });
        if (missing.length)
          issue(
            'DESIGN-RADIUS',
            '按设计四角 ' + plan.radii.join('/') + ' 设置圆角并检查背景裁剪',
            '缺少圆角 ' + missing.join(', '),
          );
      }
    }
    function walk(node: ts.Node) {
      visit(node);
      ts.forEachChild(node, walk);
    }
    walk(file);
  }
  return problems;
}
