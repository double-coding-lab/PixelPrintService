import { PNG } from 'pngjs';
import { z } from 'zod';
import type { PreviewCaptureResult } from './capture';
import type { SliceAlpha } from '../run/sliceAlpha';

export interface SliceBinding {
  id: string;
  path: string;
  alpha: SliceAlpha;
}
export type SliceTarget = SliceBinding & {
  url?: string;
  box?: number[];
  line?: boolean;
};
export const sliceProbeSchema = z
  .array(
    z
      .object({
        id: z.string().regex(/^[\w:;/-]{1,200}$/),
        state: z.enum([
          'missing',
          'duplicate',
          'hidden',
          'text',
          'broken',
          'image',
          'paint',
          'other',
        ]),
        asset: z.number().int().min(-1).max(2000).optional(),
        fallback: z.boolean().optional(),
        box: z.array(z.number().finite().min(-1e6).max(1e6)).length(4).optional(),
        covered: z.enum(['solid', 'image', 'uncertain']).optional(),
        blocker: z
          .string()
          .regex(/^[\w:;/-]{1,200}$/)
          .optional(),
        sampled: z.boolean().optional(),
      })
      .strict(),
  )
  .max(96);
export type SliceProbe = z.infer<typeof sliceProbeSchema>;
type Asset = { url: string; content: string; mimeType: string };
type Rect = number[];
const tips = {
  transparent: '切图全透明。核对描边和导出边界，线条可按设计用 CSS 绘制并复验。',
  text: '设计标为 img，实际渲染为文字。请使用对应切图，保留节点标识。',
  wrong: '绑定了其他图片。核对当前节点与清单地址。',
  missing: '未找到唯一的图片节点，检查 data-node-id、条件渲染及合并图归属。',
  hidden: '元素不可见或尺寸为零。核对样式、容器和显示条件。',
  broken: '图片没有加载成功。核对资源地址和预取结果。',
  covered: '图片被覆盖。检查遮挡元素及祖先的定位和层叠顺序。',
  suspect: '疑似覆盖，局部核对实际像素后再决定是否调整层级。',
  geometry: '图片位置或尺寸偏离设计。核对容器、定位和缩放，动态布局以实际交互为准。',
  unknown: '未能充分验证图片，不能据此判定通过。',
};
type Reason = keyof typeof tips;
interface Issue {
  id: string;
  reason: Reason;
  blocker?: string;
  expected?: Rect;
  actual?: Rect;
}
export interface SliceAudit {
  checked: number;
  sampled: number;
  recoveredLines?: string[];
  unverified: number;
  failures: number;
  issues: Issue[];
  hints: Partial<typeof tips>;
  truncated: boolean;
}

/** Reuse the existing screenshot. Decode only when an image covers all sampled points.
 * Opaque interior pixels only; antialiasing and low-contrast edges aren't reliable evidence. */
function comparePixels(screen: PNG, icon: PNG, [x, y, w, h]: Rect) {
  if (
    w < 2 ||
    h < 2 ||
    w > 240 ||
    h > 240 ||
    x < 0 ||
    y < 0 ||
    x + w > screen.width ||
    y + h > screen.height
  )
    return;
  const sx = icon.width / w,
    sy = icon.height / h;
  if (Math.abs(sx - sy) > 0.1 || sx < 0.9 || sx > 4.1) return;
  let checked = 0,
    similar = 0;
  for (let j = Math.ceil(y); j < Math.floor(y + h); j++)
    for (let i = Math.ceil(x); i < Math.floor(x + w); i++) {
      const p = (Math.floor((j + 0.5 - y) * sy) * icon.width + Math.floor((i + 0.5 - x) * sx)) * 4;
      if (icon.data[p + 3] < 245) continue;
      const at = (j * screen.width + i) * 4;
      checked++;
      if ([0, 1, 2].every((k) => Math.abs(icon.data[p + k] - screen.data[at + k]) <= 48)) similar++;
    }
  if (checked >= 6) return similar / checked;
}

/** Aggregate bounded observations; no DOM text, pixels or resource URLs enter model history. */
export function auditSlices(
  targets: SliceTarget[],
  probe: SliceProbe | undefined,
  assets: Asset[],
  capture: PreviewCaptureResult,
): SliceAudit {
  const result: SliceAudit = {
    checked: 0,
    sampled: 0,
    unverified: 0,
    failures: 0,
    issues: [],
    hints: {},
    truncated: targets.length > 96,
  };
  const byId = new Map(probe?.map((v) => [v.id, v]));
  let screen: PNG | undefined,
    attempts = 0;
  for (const t of targets.slice(0, 96)) {
    const p = byId.get(t.id);
    const warn = (reason: Reason, hard = false) => {
      if (hard) result.failures++;
      if (result.issues.length >= 10) {
        result.truncated = true;
        if (!hard) return;
        const soft = result.issues.findIndex((i) =>
          ['geometry', 'suspect', 'unknown', 'missing', 'hidden'].includes(i.reason),
        );
        if (soft < 0) return;
        result.issues.splice(soft, 1);
      }
      result.hints[reason] = tips[reason];
      result.issues.push({
        id: t.id,
        reason,
        ...(p?.blocker ? { blocker: p.blocker } : {}),
        ...(reason === 'geometry' ? { expected: t.box, actual: p?.box } : {}),
      });
    };
    if (t.alpha === 'empty' && !(t.line && p?.fallback && ['paint', 'image'].includes(p.state))) {
      result.checked++;
      warn('transparent', true);
      continue;
    }
    if (!p) {
      result.unverified++;
      warn('unknown');
      continue;
    }
    if (['missing', 'duplicate'].includes(p.state)) {
      result.unverified++;
      warn('missing');
      continue;
    }
    result.checked++;
    if (p.sampled) result.sampled++;
    const asset = assets[p.asset ?? -1];
    if (p.state === 'broken') {
      warn('broken', true);
      continue;
    }
    if (p.state === 'text') {
      warn('text', true);
      continue;
    }
    if (p.state === 'hidden') {
      warn('hidden');
      result.unverified++;
      continue;
    }
    if (p.state === 'other' || (p.state === 'paint' && !(t.line && p.fallback))) {
      result.unverified++;
      warn('missing');
      continue;
    }
    if (t.url && !asset && !(t.line && p.fallback)) {
      result.unverified++;
      warn('unknown');
      continue;
    }
    if (t.url && asset && t.url !== asset.url && !(t.line && p.fallback)) {
      // Build-only WebP substitutions intentionally have a different URL.
      if (asset.mimeType === 'image/webp') {
        result.unverified++;
        warn('unknown');
      } else warn('wrong', true);
      continue;
    }
    if (p.covered === 'solid') {
      warn('covered', true);
      continue;
    }
    if (p.covered) {
      let similarity: number | undefined;
      if (
        p.covered === 'image' &&
        asset?.mimeType === 'image/png' &&
        p.box &&
        !capture.coverage?.comparison &&
        capture.width === 375 &&
        capture.width * capture.height <= 1_500_000 &&
        attempts++ < 6 &&
        asset.content.length < 1024 * 1024
      ) {
        try {
          const bytes = Buffer.from(asset.content, 'base64');
          if (bytes.readUInt32BE(16) * bytes.readUInt32BE(20) <= 262144) {
            screen ??= PNG.sync.read(capture.image);
            similarity = comparePixels(screen, PNG.sync.read(bytes), p.box);
          }
        } catch {
          /* Missing pixel evidence must not turn into a confident finding. */
        }
      }
      if (similarity !== undefined && similarity < 0.05) {
        warn('covered', true);
        continue;
      }
      if (similarity === undefined || similarity < 0.65) {
        warn('suspect');
        result.unverified++;
        continue;
      }
    }
    if (t.alpha === 'empty') (result.recoveredLines ??= []).push(t.id);
    if (
      t.box &&
      p.box &&
      t.box.some((v, i) => Math.abs(v - p.box![i]) > Math.max(4, (t.box![(i % 2) + 2] || 0) * 0.12))
    )
      warn('geometry');
  }
  return result;
}
