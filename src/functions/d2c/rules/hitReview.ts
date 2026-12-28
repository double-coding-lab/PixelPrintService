import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { PNG } from 'pngjs';
import type { RuleEvidence } from '../../../shared/ruleCenter';
import type { PreviewCaptureResult } from '../preview/capture';
import { designReferencePaths } from '../run/designReference';
import { designTarget } from '../run/sliceCache';
import { resolveWorkspacePath } from '../utils/paths';
import { executionName } from '../../../shared/executionRules';
import { metrics, native, titles } from './catalog';

type Box = { x: number; y: number; width: number; height: number };
type Layer = {
  id?: string;
  type?: string;
  visible?: boolean;
  absoluteBoundingBox?: Box;
  layoutSizingHorizontal?: string;
  layoutSizingVertical?: string;
  fills?: { visible?: boolean; type?: string }[];
  isMask?: boolean;
  children?: Layer[];
  document?: Layer;
  node?: Layer;
  nodes?: Record<string, Layer>;
};
type Hit = { event: RuleEvidence; generation: number; facts?: Facts; skip?: string };
type Facts = {
  revision: number;
  rule: string;
  expected?: number;
  measured?: number;
  designValue?: number;
  sizing?: string;
  fills?: number;
  solidOnly: boolean;
  scale: number;
  simpleShape: boolean;
  childCount?: number;
  repeatedByMap: boolean;
  gradient: boolean;
  mask: boolean;
  code: string[];
  difference: number;
  changedRatio: number;
  contrast: number;
};
export type HitDecision = {
  index: number;
  verdict: 'false_positive' | 'correct' | 'uncertain';
  confidence: number;
  reason: string;
};
export type HitJudge = (items: Facts[]) => Promise<HitDecision[]>;

/** Compare aligned crops locally. Uniform whitespace cannot corroborate a false alarm. */
export function compareCrops(a: PNG, b: PNG, left: Box, right: Box) {
  for (const [im, r] of [
    [a, left],
    [b, right],
  ] as const)
    if (
      !Object.values(r).every(Number.isFinite) ||
      r.x < 0 ||
      r.y < 0 ||
      r.width < 4 ||
      r.height < 4 ||
      r.x + r.width > im.width + 0.01 ||
      r.y + r.height > im.height + 0.01
    )
      return;
  const w = Math.min(128, Math.floor(left.width)),
    h = Math.min(128, Math.floor(left.height));
  let sum = 0,
    changed = 0,
    variance = 0,
    light = 0;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const offset = (im: PNG, r: Box) =>
        4 *
        (Math.floor(r.y + ((y + 0.5) * r.height) / h) * im.width +
          Math.floor(r.x + ((x + 0.5) * r.width) / w));
      const i = offset(a, left),
        j = offset(b, right);
      let delta = 0;
      for (let c = 0; c < 3; c++) delta += Math.abs(a.data[i + c] - b.data[j + c]);
      delta /= 3;
      sum += delta;
      if (delta > 24) changed++;
      const l = (a.data[i] + a.data[i + 1] + a.data[i + 2]) / 3;
      light += l;
      variance += l * l;
    }
  const n = w * h;
  return {
    difference: Math.round((100 * sum) / n) / 100,
    changedRatio: Math.round((10000 * changed) / n) / 10000,
    contrast: Math.round(Math.sqrt(Math.max(0, variance / n - (light / n) ** 2))),
  };
}

/** A model vote alone cannot change the feedback counter. */
export function corroborated(f: Facts) {
  if (f.difference > 6 || f.changedRatio > 0.06 || f.contrast < 8) return false;
  if (
    (f.rule === '固定宽度' || f.rule === '固定高度') &&
    (f.sizing === 'HUG' || f.sizing === 'FILL') &&
    f.measured !== undefined &&
    f.expected !== undefined &&
    Math.abs(f.measured - f.expected) > 3
  )
    return true;
  if (f.measured !== undefined && f.designValue !== undefined)
    return (
      f.expected !== undefined &&
      Math.abs(f.measured - f.designValue) <= 1 &&
      Math.abs(f.expected - f.designValue) > 3
    );
  if (f.rule === '多层填充') return f.solidOnly && !f.mask;
  if (f.rule === '蒙版与矢量切图') return f.simpleShape && f.solidOnly && !f.mask;
  if (f.rule === '尺寸单位换算') return f.scale === 1 && !f.code.includes('transform');
  // A nearby map call is a hint, never sufficient proof that this list was rendered by it.
  return false;
}

/** Bounded, canonical reads only. No network or extra preview jobs. */
async function read(root: string, file: string, max: number) {
  const name = await resolveWorkspacePath(root, file);
  if ((await fs.stat(name)).size > max) throw new Error();
  return fs.readFile(name);
}
function decode(data: Buffer) {
  if (data.length > 10 * 1024 * 1024 || data.readUInt32BE(16) * data.readUInt32BE(20) > 6000000)
    throw new Error();
  return PNG.sync.read(data);
}
function locate(tree: Layer, id: string) {
  const pending = [tree];
  for (let n = 0; n < 5000 && pending.length; n++) {
    const item = pending.pop()!;
    if (item.id === id) return item;
    if (item.visible === false) continue;
    for (const child of [
      item.document,
      item.node,
      ...Object.values(item.nodes ?? {}),
      ...(item.children ?? []),
    ])
      if (child && pending.length < 5000) pending.push(child);
  }
}

/** Only retain whitelisted style features around a unique source binding. */
function codeAt(files: Map<string, string>, id: string) {
  let found: string | undefined;
  for (const source of files.values()) {
    if (!source.includes(id)) continue;
    for (const match of source.matchAll(/data-node-id\s*=\s*\{?\s*["']([\w:./-]+)["']/g)) {
      if (match[1] !== id) continue;
      if (found !== undefined) return;
      found = source.slice(Math.max(0, match.index! - 120), match.index! + 360);
    }
  }
  if (!found) return;
  return [
    'style',
    'className',
    'width',
    'height',
    'flex',
    'transform',
    'gradient',
    'background',
    'image',
    'mask',
    'position',
    'alignItems',
    'justifyContent',
    '.map(',
  ].filter((k) => found!.toLowerCase().includes(k.toLowerCase()));
}

export function createHitReview(
  workspace: string,
  address: string | null | undefined,
  initial: { path: string; content: string | null }[],
) {
  const sources = new Map<string, string>();
  const hits = new Map<string, Hit>();
  let generation = 0,
    attempts = 0,
    omitted = 0;
  function update(file: string, text: string | null) {
    if (!/\.[jt]sx?$/.test(file)) return;
    if (text && text.includes('data-node-id')) sources.set(file, text);
    else sources.delete(file);
  }
  for (const f of initial) update(f.path, f.content);
  return {
    track(file: string, text: string) {
      generation++;
      update(file, text);
    },
    hit(event: RuleEvidence) {
      if (!['warning', 'failed', 'hit', 'applied'].includes(event.result)) return;
      const key = [
        generation,
        event.id.replace(/^review-/, '').replace(/^edit-/, 'layout-'),
        event.node,
        event.constraint,
      ].join('|');
      if (hits.has(key) && !event.mode) return;
      if (!hits.has(key) && hits.size >= 64) {
        omitted++;
        return;
      }
      hits.set(key, { event, generation });
    },
    /** Bind measurements to the matching capture before the temporary workspace is released. */
    async capture(capture: PreviewCaptureResult, revision: number) {
      const selected = [...hits.values()].filter(
        (h) => h.generation === generation && h.event.node && !h.facts,
      );
      if (
        !selected.length ||
        !address ||
        attempts >= 4 ||
        capture.truncated ||
        capture.coverage?.reason ||
        capture.coverage?.nestedScroll ||
        capture.layout?.truncated ||
        capture.errors.length ||
        capture.missingAssets.length ||
        capture.interaction
      )
        return;
      const before = generation;
      attempts++;
      try {
        const { fileKey, rootNodeId } = designTarget(address);
        const paths = designReferencePaths(fileKey, rootNodeId);
        const safe = paths.image.slice('design-reference/root-'.length, -4);
        const tree = JSON.parse(
          (
            await read(
              workspace,
              '.d2c-cache/' + fileKey + '/nodes/' + safe + '.json',
              16 * 1024 * 1024,
            )
          ).toString(),
        );
        const root = locate(tree, rootNodeId);
        const box = root?.absoluteBoundingBox;
        if (!root || !box || !(box.width > 0)) return;
        const pair = capture.coverage?.comparison;
        if (!pair && (capture.coverage?.mode === 'focused' || capture.width !== 375)) return;
        const runtime = decode(capture.image);
        let design = runtime;
        if (
          pair &&
          (runtime.width !== capture.coverage!.width * 4 + 4 ||
            runtime.height !== capture.coverage!.height * 2)
        )
          return;
        if (!pair) {
          const meta = JSON.parse((await read(workspace, paths.metadata, 65536)).toString());
          const image = await read(workspace, paths.image, 10 * 1024 * 1024);
          if (
            meta.fileKey !== fileKey ||
            meta.rootNodeId !== rootNodeId ||
            meta.resourceWarnings?.length ||
            meta.sha256 !== createHash('sha256').update(image).digest('hex')
          )
            return;
          design = decode(image);
          if (Math.abs(design.height - (design.width * box.height) / box.width) > 3) return;
        }
        if (before !== generation) return;
        for (const hit of selected) {
          const e = hit.event,
            id = e.node!;
          const layer = locate(root, id),
            rect = layer?.absoluteBoundingBox;
          if (!layer || layer.visible === false || !rect) {
            hit.skip = '设计节点缺失';
            continue;
          }
          const code = codeAt(sources, id);
          if (!code?.length) {
            hit.skip = '缺少唯一源码绑定';
            continue;
          }
          const crop = (scale: number) => ({
            x: (rect.x - box.x) * scale,
            y: (rect.y - box.y) * scale,
            width: rect.width * scale,
            height: rect.height * scale,
          });
          let left = crop(design.width / box.width),
            right = crop(375 / box.width);
          if (pair) {
            if (pair.nodeId !== id || !capture.coverage) continue;
            const { actual, expected } = pair;
            if (
              Math.abs(expected.x - right.x) > 1 ||
              Math.abs(expected.y - right.y) > 1 ||
              Math.abs(expected.width - right.width) > 1 ||
              Math.abs(expected.height - right.height) > 1
            )
              continue;
            left = {
              x: (actual.x - capture.coverage.x) * 2,
              y: (actual.y - capture.coverage.y) * 2,
              width: expected.width * 2,
              height: expected.height * 2,
            };
            right = {
              ...left,
              x: left.x + (runtime.width + 4) / 2,
              width: actual.width * 2,
              height: actual.height * 2,
            };
            if (left.x + left.width > (runtime.width - 4) / 2) continue;
          }
          const visual = compareCrops(design, runtime, left, right);
          if (!visual) {
            hit.skip = '截图未覆盖目标区域';
            continue;
          }
          const axis = e.id.replace(/^(edit|layout)-/, '');
          const rule =
            executionName(e.id) ??
            (Object.hasOwn(metrics, axis)
              ? metrics[axis as keyof typeof metrics]
              : (axis.startsWith('RN') ? native : titles)[
                  Number(axis.replace(/^review-/, '').replace(/^RN?/, '')) - 1
                ]);
          if (!rule) continue;
          const fills = layer.fills?.filter((f) => f.visible !== false);
          hit.facts = {
            revision,
            rule,
            expected: e.expected,
            measured: e.actual,
            designValue:
              axis === 'width' || axis === 'height' ? (rect[axis] * 375) / box.width : undefined,
            sizing: axis === 'width' ? layer.layoutSizingHorizontal : layer.layoutSizingVertical,
            fills: fills?.length,
            solidOnly: !!fills?.length && fills.every((f) => f.type === 'SOLID'),
            scale: 375 / box.width,
            simpleShape: layer.type === 'RECTANGLE' && !layer.children?.length,
            childCount: layer.children?.filter((child) => child.visible !== false).length,
            repeatedByMap: code.includes('.map('),
            gradient: !!fills?.some((f) => f.type?.startsWith('GRADIENT')),
            mask: !!layer.isMask,
            code,
            ...visual,
          };
        }
      } catch {
        for (const hit of selected) hit.skip = '设计缓存或截图不可用';
      }
    },
    async finish(judge: HitJudge, report: (e: RuleEvidence) => Promise<string | undefined>) {
      const lines: string[] = [];
      const all = [...hits.values()];
      const ready = all
        .filter((h) => h.facts)
        .sort((a, b) => Number(!!b.event.mode) - Number(!!a.event.mode))
        .slice(0, 8);
      const counts = new Map<string, number>();
      for (const h of all)
        if (!ready.includes(h)) {
          const reason = h.facts
            ? '达到单轮上限'
            : !h.event.node
              ? '仅建议或无节点'
              : (h.skip ?? '缺少同版可比截图');
          counts.set(reason, (counts.get(reason) ?? 0) + 1);
        }
      if (omitted) counts.set('超过证据上限', omitted);
      if (counts.size)
        lines.push(
          '误报复核 · 未判定 · ' + [...counts].map(([k, v]) => k + ' ' + v + ' 项').join('，'),
        );
      if (!ready.length) return lines;
      let votes: HitDecision[];
      try {
        votes = await judge(ready.map((h) => h.facts!));
      } catch {
        return [...lines, '误报复核 · 模型不可用或返回无效，未计数'];
      }
      const counted = new Set<string>();
      for (const [i, { event: e, facts }] of ready.entries()) {
        const v = votes.find((v) => v.index === i);
        const prefix =
          '误报复核 · ' +
          e.id +
          ' · ' +
          e.node +
          ' · r' +
          facts!.revision +
          ' · 差异像素占比 ' +
          (facts!.changedRatio * 100).toFixed(1) +
          '% · ';
        if (!v || v.verdict === 'uncertain' || v.confidence < 0.9) {
          lines.push(prefix + '证据不足 · ' + (v?.reason ?? '缺少结论'));
          continue;
        }
        if (v.verdict === 'correct') {
          lines.push(prefix + '命中合理 · ' + v.reason);
          continue;
        }
        if (!corroborated(facts!)) {
          lines.push(prefix + '疑似误报，缺少独立佐证，未计数 · ' + v.reason);
          continue;
        }
        let action = '内置规则仅记录';
        if (e.mode && e.revision && !counted.has(e.id)) {
          counted.add(e.id);
          try {
            action = (await report(e)) ?? '已计入本轮';
          } catch {
            action = '保存失败，未计数';
          }
        } else if (e.mode) action = '本轮不重复计数';
        lines.push(prefix + '误报 · ' + v.reason + ' · ' + action);
      }
      return lines;
    },
  };
}
