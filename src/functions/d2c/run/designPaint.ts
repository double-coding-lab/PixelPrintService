import type { FigmaSliceNode, SliceItem } from './slicePlan';

type Paint = {
  type?: string;
  visible?: boolean;
  opacity?: number;
  blendMode?: string;
  gradientStops?: Array<{
    position: number;
    color: { r: number; g: number; b: number; a: number };
  }>;
};
type Node = Omit<FigmaSliceNode, 'fills' | 'children'> & {
  type?: string;
  opacity?: number;
  cornerRadius?: number;
  rectangleCornerRadii?: number[];
  clipsContent?: boolean;
  isMask?: boolean;
  fills?: (Paint | null)[];
  children?: Node[];
};
export type PaintPlan = {
  nodeId: string;
  name: string;
  strategy?: 'css' | 'linear' | 'slice' | 'isolate';
  radii?: number[];
  clip?: boolean;
  stops?: number;
};

function visible(node: Node) {
  return node.visible !== false && node.opacity !== 0 && !/^x(?:-|$)/.test(node.name);
}

/** Never rasterize a parent containing live text, controls or explicitly marked assets. */
function decorative(node: Node): boolean {
  return (
    !/^(?:TEXT|INSTANCE|COMPONENT|COMPONENT_SET)$/.test(node.type ?? '') &&
    !/^(?:btn|input|sub|block|img|bg|fixed|scrollx|scrolly)(?:-|$)/.test(node.name) &&
    (node.children ?? []).filter(visible).every(decorative)
  );
}

/** Inspect actual visible paints, including unlabelled overlay layers. Explicit assets own their descendants. */
export function planDesignPaint(root: Node, target: string, items: SliceItem[]) {
  const plans: PaintPlan[] = [];
  const used = new Set(items.map((item) => item.filename.toLowerCase()));
  const tagged = new Set(items.map((item) => item.nodeId));
  let serial = 0;
  function visit(node: Node, parent: Node | null) {
    if (!visible(node) || tagged.has(node.id) || /^(img|bg)(-|$)/.test(node.name)) return;
    const fills = Array.isArray(node.fills)
      ? node.fills.filter((p): p is Paint => !!p && p.visible !== false && p.opacity !== 0)
      : [];
    const gradients = fills.filter((p) => p.type?.startsWith('GRADIENT_'));
    const children = (node.children ?? []).filter(visible);
    const plan: PaintPlan = { nodeId: node.id, name: node.name };
    const radii = node.rectangleCornerRadii ?? Array(4).fill(node.cornerRadius ?? 0);
    if (
      Array.isArray(radii) &&
      radii.length === 4 &&
      radii.every((r) => Number.isFinite(r) && r >= 0) &&
      radii.some((r) => r > 0) &&
      (fills.length || node.clipsContent)
    ) {
      plan.radii = radii;
      plan.clip = node.clipsContent === true;
    }
    if (gradients.length) {
      const native = target !== 'h5';
      const supported = gradients.every(
        (p) =>
          (p.type === 'GRADIENT_LINEAR' ||
            (!native && ['GRADIENT_RADIAL', 'GRADIENT_ANGULAR'].includes(p.type ?? ''))) &&
          (!p.blendMode || p.blendMode === 'NORMAL' || p.blendMode === 'PASS_THROUGH') &&
          Array.isArray(p.gradientStops) &&
          p.gradientStops.length >= 2,
      );
      const code =
        supported &&
        !node.isMask &&
        !(native && node.type === 'TEXT') &&
        !['VECTOR', 'BOOLEAN_OPERATION', 'STAR', 'POLYGON', 'LINE'].includes(node.type ?? '') &&
        !fills.some((p) => p.type === 'IMAGE');
      plan.stops = gradients.reduce((sum, p) => sum + (p.gradientStops?.length ?? 0), 0);
      if (code) plan.strategy = native ? 'linear' : 'css';
      else if (!children.length || decorative(node)) {
        plan.strategy = 'slice';
        let filename: string;
        do {
          filename = 'gradient-layer-' + ++serial;
        } while (used.has(filename));
        used.add(filename);
        items.push({
          nodeId: node.id,
          name: node.name,
          parentName: parent?.name ?? null,
          filename,
          renderBounds: node.absoluteRenderBounds,
          boundingBox: node.absoluteBoundingBox,
        });
        plans.push(plan);
        return;
      } else plan.strategy = 'isolate';
    }
    if (plan.strategy || plan.radii) plans.push(plan);
    for (const child of children) visit(child, node);
  }
  visit(root, null);
  return plans;
}
