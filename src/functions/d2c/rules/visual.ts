import { PNG } from 'pngjs';
import type { VisualId } from '../../../shared/executionRules';
import type { RuleEvidence } from '../../../shared/ruleCenter';
import type { PreviewCaptureResult } from '../preview/capture';
import type { VisualProbe } from '../preview/interaction';
import { cachedDesignTree } from '../preview/layoutBaseline';
import { compareCrops } from './hitReview';

type Box = { x: number; y: number; width: number; height: number };
type Layer = {
  id?: string;
  type?: string;
  visible?: boolean;
  absoluteBoundingBox?: Box;
  layoutMode?: string;
  layoutPositioning?: string;
  layoutWrap?: string;
  style?: {
    fontSize?: number;
    fontWeight?: number;
    letterSpacing?: number;
    lineHeightPx?: number;
    lineHeightUnit?: string;
    maxLines?: number;
    textTruncation?: string;
  };
  characterStyleOverrides?: number[];
  opacity?: number;
  blendMode?: string;
  effects?: { visible?: boolean; type: string }[];
  fills?: { visible?: boolean; type: string; scaleMode?: string }[];
  strokes?: { visible?: boolean }[];
  strokeWeight?: number;
  strokeDashes?: number[];
  individualStrokeWeights?: unknown;
  children?: Layer[];
  document?: Layer;
  node?: Layer;
  nodes?: Record<string, Layer>;
};
export type VisualEvent = RuleEvidence & { id: VisualId; result: 'warning' | 'passed' };
type Sample = VisualProbe['nodes'][number];
type Metric = [string, unknown, unknown, number?];

/** 同一个节点的多个属性作为一次检查，只展示有偏差的字段。 */
function measure(events: VisualEvent[], id: VisualId, node: string | undefined, values: Metric[]) {
  const measured = values.filter(
    ([, a, b]) =>
      a !== undefined &&
      b !== undefined &&
      typeof a === typeof b &&
      (typeof a === 'boolean' ||
        typeof a === 'string' ||
        (Number.isFinite(a) && Number.isFinite(b))),
  );
  if (!measured.length) return;
  const issues = measured.filter(([, a, b, t = 0]) =>
    typeof a === 'number' ? Math.abs(a - (b as number)) > t : a !== b,
  );
  const [label, expected, actual] = issues[0] ?? measured[0];
  const round = (n: number) => Math.round(n * 100) / 100;
  events.push({
    id,
    node,
    result: issues.length ? 'warning' : 'passed',
    detail:
      issues.length > 1
        ? issues
            .map(([key, a, b]) =>
              typeof a === 'number' && typeof b === 'number'
                ? key + '（预期 ' + round(a) + '，实测 ' + round(b) + '）'
                : key,
            )
            .join('、')
        : label,
    ...(issues.length <= 1 && typeof expected === 'number' && typeof actual === 'number'
      ? { expected: round(expected), actual: round(actual) }
      : {}),
  });
}

/** 仅比较有设计依据的属性，跳过已烘焙到图片中的效果。 */
function inspectLayer(layer: Layer, s: Sample, scale: number, events: VisualEvent[]) {
  const size = (x?: number) => (typeof x === 'number' ? x * scale : undefined);
  const style = layer.style;
  if (layer.type === 'TEXT' && s.text && style && !layer.characterStyleOverrides?.some(Boolean)) {
    measure(events, 'UI-TYPE', s.id, [
      ['字号', size(style.fontSize), s.fontSize, 0.5],
      ['字重', style.fontWeight, s.fontWeight, 1],
      [
        '行高',
        !style.lineHeightUnit || style.lineHeightUnit === 'PIXELS'
          ? size(style.lineHeightPx)
          : undefined,
        s.lineHeight,
        1,
      ],
      ['字间距', size(style.letterSpacing), s.letterSpacing, 0.25],
    ]);
    const lines = style.maxLines;
    const multi =
      (lines && lines > 1) ||
      (style.lineHeightPx && (layer.absoluteBoundingBox?.height ?? 0) > style.lineHeightPx * 1.6);
    const wrap: Metric[] = [];
    if (multi) wrap.push(['允许换行', true, s.wrap]);
    if (lines && lines > 1) wrap.push(['最大行数', lines, s.clamp]);
    if (style.textTruncation === 'ENDING') wrap.push(['末尾省略', true, s.ellipsis || s.clamp > 0]);
    measure(events, 'UI-WRAP', s.id, wrap);
  }
  if (s.image) {
    const fills = layer.fills?.filter((x) => x.visible !== false);
    const fill = fills?.length === 1 && fills[0].type === 'IMAGE' ? fills[0] : undefined;
    // 已按画板比例导出的切图无法区分原图与预裁剪结果。
    if (
      fill &&
      s.fit &&
      s.naturalRatio &&
      Math.abs(s.naturalRatio / (s.width / s.height) - 1) > 0.02
    ) {
      const expected =
        fill.scaleMode === 'FIT' ? 'contain' : fill.scaleMode === 'FILL' ? 'cover' : undefined;
      measure(events, 'UI-IMAGE-FIT', s.id, [['图片缩放模式', expected, s.fit]]);
    }
    return;
  }
  const effects = layer.effects?.filter((x) => x.visible !== false) ?? [];
  const blend = layer.blendMode?.toLowerCase().replaceAll('_', '-');
  const values: Metric[] = [];
  if (effects.some((x) => ['DROP_SHADOW', 'INNER_SHADOW'].includes(x.type)))
    values.push(['阴影', true, s.shadow]);
  if (effects.some((x) => ['LAYER_BLUR', 'BACKGROUND_BLUR'].includes(x.type)))
    values.push(['模糊', true, s.blur]);
  if (typeof layer.opacity === 'number') values.push(['不透明度', layer.opacity, s.opacity, 0.02]);
  if (
    blend &&
    /^(multiply|screen|overlay|darken|lighten|color-dodge|color-burn|hard-light|soft-light|difference|exclusion|hue|saturation|color|luminosity)$/.test(
      blend,
    )
  )
    values.push(['混合模式', blend, s.blend]);
  measure(events, 'UI-EFFECT', s.id, values);
  if (
    ['RECTANGLE', 'FRAME'].includes(layer.type ?? '') &&
    layer.strokes?.some((x) => x.visible !== false) &&
    !layer.individualStrokeWeights &&
    layer.strokeWeight &&
    layer.strokeWeight > 0
  ) {
    const dashed = !!layer.strokeDashes?.length;
    measure(events, 'UI-STROKE', s.id, [
      ['描边宽度', size(layer.strokeWeight), s.border, 0.5],
      ['描边样式', true, dashed ? ['dashed', 'dotted'].includes(s.stroke) : s.stroke === 'solid'],
    ]);
  }
}

/** 以相邻节点实际边界作差，不依赖生成代码是否使用 gap、margin 或嵌套容器。 */
export function inspectDesign(
  tree: { value: Layer; id: string },
  probe: VisualProbe,
  focus?: string,
) {
  const events: VisualEvent[] = [];
  const samples = new Map(probe.nodes.map((s) => [s.id, s]));
  if (samples.size !== probe.nodes.length) return events;
  const pending = [tree.value];
  let root: Layer | undefined;
  for (let n = 0; pending.length && n < 5000; n++) {
    const item = pending.pop()!;
    if (item.id === tree.id) {
      root = item;
      break;
    }
    pending.push(
      ...(item.children ?? []),
      ...(item.document ? [item.document] : []),
      ...(item.node ? [item.node] : []),
      ...Object.values(item.nodes ?? {}),
    );
  }
  const width = root?.absoluteBoundingBox?.width;
  if (!root || !width || width <= 0 || !Number.isFinite(width)) return events;
  const scale = 375 / width;
  const queue = [{ layer: root, inside: !focus }];
  for (let n = 0; queue.length && n < 5000; n++) {
    const { layer, inside } = queue.pop()!;
    if (layer.visible === false) continue;
    const active = inside || layer.id === focus;
    const sample = layer.id ? samples.get(layer.id) : undefined;
    if (active && sample) inspectLayer(layer, sample, scale, events);
    const horizontal = layer.layoutMode === 'HORIZONTAL';
    let prev: Layer | undefined;
    for (const child of layer.children ?? []) {
      if (child.visible === false) continue;
      queue.push({ layer: child, inside: active });
      if (
        !active ||
        (!horizontal && layer.layoutMode !== 'VERTICAL') ||
        layer.layoutWrap === 'WRAP' ||
        child.layoutPositioning === 'ABSOLUTE'
      )
        continue;
      const a = prev?.id ? samples.get(prev.id) : undefined,
        b = child.id ? samples.get(child.id) : undefined;
      const left = prev?.absoluteBoundingBox,
        right = child.absoluteBoundingBox;
      prev = child;
      if (!a || !b || !left || !right) continue;
      const gap = (p: Box, q: Box) => (horizontal ? q.x - p.x - p.width : q.y - p.y - p.height);
      const cross = (p: Box, q: Box) => (horizontal ? q.y - p.y : q.x - p.x);
      measure(events, 'UI-SPACING', b.id, [
        ['相邻间距', gap(left, right) * scale, gap(a, b), 3],
        ['交叉轴偏移', cross(left, right) * scale, cross(a, b), 3],
      ]);
    }
  }
  return events;
}

/** 使用已有双栏局部截图，按拼图时的裁切原点取样，不把周围空白和分隔线算入目标。 */
function inspectPair(c: PreviewCaptureResult) {
  const area = c.coverage,
    pair = area?.comparison;
  if (
    !area ||
    !pair ||
    c.width !== area.width * 4 + 4 ||
    c.height !== area.height * 2 ||
    area.height > 900 ||
    area.width > 375
  )
    return;
  const { actual: a, expected: e, scale } = pair;
  const dx = a.x - area.x,
    dy = a.y - area.y;
  const ox = Math.max(0, Math.min(375 - area.width, e.x - dx)),
    oy = Math.max(0, e.y - dy);
  const box = (x: number, y: number, r: Box) => ({
    x: x * scale,
    y: y * scale,
    width: r.width * scale,
    height: r.height * scale,
  });
  const left = box(e.x - ox, e.y - oy, e),
    right = box(dx, dy, a);
  if (
    [left, right].some(
      (b) => b.x < 0 || b.x + b.width > area.width * 2 || b.y < 0 || b.y + b.height > c.height,
    )
  )
    return;
  right.x += area.width * 2 + 4;
  if (
    c.image.length < 24 ||
    c.image.readUInt32BE(16) !== c.width ||
    c.image.readUInt32BE(20) !== c.height
  )
    return;
  const png = PNG.sync.read(c.image);
  const result = compareCrops(png, png, left, right);
  if (!result) return;
  return {
    id: 'UI-REGION',
    node: pair.nodeId,
    detail: '差异采样占比 (%)',
    expected: 15,
    actual: Math.round(result.changedRatio * 10000) / 100,
    result: result.changedRatio > 0.15 ? 'warning' : 'passed',
  } satisfies VisualEvent;
}

/** 老截图服务不返回探针时仍可使用真实局部对比图。 */
export async function visualEvidence(
  c: PreviewCaptureResult,
  workspace: string,
  url: string | null,
  focus = c.coverage?.comparison?.nodeId,
) {
  const events: VisualEvent[] = [];
  if (c.truncated || c.errors.length || c.missingAssets.length || c.interaction?.passed === false)
    return events;
  const pair = !focus || focus === c.coverage?.comparison?.nodeId ? inspectPair(c) : undefined;
  if (pair) events.push(pair);
  const probe = c.visual;
  if (!probe) return events;
  if (!focus && !c.coverage?.comparison && probe.narrow !== undefined) {
    const delta = Math.max(0, probe.wide - 375, probe.narrow - 320);
    events.push({
      id: 'UI-RESPONSIVE',
      detail: probe.wide - 375 > probe.narrow - 320 ? '375 px 横向溢出' : '320 px 横向溢出',
      expected: 0,
      actual: delta,
      result: delta > 3 ? 'warning' : 'passed',
    });
  }
  if (probe.nodes.length) {
    const tree = await cachedDesignTree(workspace, url).catch(() => undefined);
    if (tree) events.push(...inspectDesign(tree, probe, focus));
  }
  return events;
}
