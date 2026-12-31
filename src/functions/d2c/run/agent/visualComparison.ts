import { z } from 'zod';
import { previewCoverageSchema } from '../../preview/interaction';
import { visualEvidence } from '../../rules/visual';
import type { ImageResolver } from './images';

const count = z.number().int().nonnegative();
const receipt = z.object({
  ok: z.literal(true),
  entryPath: z.string().min(1).max(512),
  fileRevision: count,
  imageRef: z.string().regex(/^(?:preview|attachment):\/\/[a-f0-9]{64}$/),
  width: count.positive(),
  height: count.positive(),
  errors: z.array(z.object({ code: z.string() })),
  missingAssets: z.array(z.string()),
  coverage: previewCoverageSchema.optional(),
  truncated: z.boolean().optional(),
  interaction: z.object({ passed: z.boolean() }).optional(),
  minimumChecks: z.object({ covered: z.boolean() }).optional(),
  sliceAudit: z
    .object({
      failures: count,
      unverified: count,
      truncated: z.boolean(),
      issues: z.array(z.object({ reason: z.string() })).max(10),
    })
    .optional(),
  layout: z
    .object({
      issues: z.array(z.object({ code: z.string() })).max(40),
      truncated: z.boolean(),
    })
    .optional(),
  visualWarnings: z
    .array(
      z.object({
        id: z.string(),
        node: z.string().optional(),
        result: z.literal('warning'),
        actual: z.number().finite().optional(),
        expected: z.number().finite().optional(),
      }),
    )
    .max(8)
    .optional(),
  visualNotice: z.string().optional(),
});
type Receipt = z.infer<typeof receipt>;

type Finding = 'missing_asset' | 'covered' | 'overflow' | 'slice_failure' | 'layout_failure';
type Uncertainty =
  | 'suspected_cover'
  | 'slice_unverified'
  | 'geometry'
  | 'visual_warning'
  | 'region_diff';

export interface VisualComparison {
  pixels: 'unavailable' | 'within_tolerance' | 'different';
  changedPercent?: number;
  findings: Finding[];
  uncertain: Uncertainty[];
  review?: string;
}

/** 只接受当前节点的采样值。没有指标时直接复用浏览器已拼好的等比例双栏图。 */
async function sampleRegion(report: Receipt, resolveImage?: ImageResolver) {
  const { coverage, width, height, imageRef } = report;
  const pair = coverage?.comparison;
  if (
    !pair ||
    coverage.mode !== 'focused' ||
    coverage.x + coverage.width > 375 ||
    coverage.height > 900 ||
    coverage.y + coverage.height > 12000 ||
    width !== coverage.width * 4 + 4 ||
    height !== coverage.height * 2
  )
    return;
  const metric = report.visualWarnings?.find(
    (item) =>
      item.id === 'UI-REGION' &&
      item.node === pair.nodeId &&
      item.expected === 15 &&
      item.actual !== undefined &&
      item.actual >= 15 &&
      item.actual <= 100,
  );
  if (metric) return metric;
  if (!resolveImage) return;
  const image = await resolveImage(imageRef);
  if (
    image?.mimeType !== 'image/png' ||
    !Buffer.isBuffer(image.data) ||
    image.data.length > 10 * 1024 * 1024
  )
    return;
  try {
    // 不传探针，visualEvidence 只比较两个局部裁片，不读取工作区或重新构建。
    const [event] = await visualEvidence(
      {
        coverage,
        width,
        height,
        image: image.data,
        mimeType: 'image/png',
        errors: [],
        missingAssets: [],
        truncated: false,
      },
      '',
      null,
    );
    return event;
  } catch {
    // 损坏的 PNG 不作证，保留其余浏览器诊断。
    return;
  }
}

/** 只归纳已验证的浏览器回执。局部采样不代表整页通过，普通运行截图没有像素基准。 */
export async function comparePreviewVisuals(
  value: unknown,
  resolveImage?: ImageResolver,
): Promise<VisualComparison | undefined> {
  const parsed = receipt.safeParse(value);
  if (!parsed.success) return;
  const report = parsed.data;
  const { coverage, layout, sliceAudit, visualWarnings = [] } = report;
  const findings = new Set<Finding>();
  const uncertain = new Set<Uncertainty>();
  if (
    report.missingAssets.length ||
    report.errors.some(({ code }) => code === 'CDN_ASSET_NOT_FOUND')
  )
    findings.add('missing_asset');
  for (const { reason } of sliceAudit?.issues ?? []) {
    if (reason === 'covered') findings.add('covered');
    else if (reason === 'broken') findings.add('missing_asset');
    else if (reason === 'suspect') uncertain.add('suspected_cover');
    else if (reason === 'geometry') uncertain.add('geometry');
    else if (['transparent', 'text', 'wrong'].includes(reason)) findings.add('slice_failure');
    else uncertain.add('slice_unverified');
  }
  if (sliceAudit?.failures && !findings.size) findings.add('slice_failure');
  if (sliceAudit?.unverified || sliceAudit?.truncated) uncertain.add('slice_unverified');
  for (const issue of layout?.issues ?? [])
    findings.add(issue.code === 'overflow' ? 'overflow' : 'layout_failure');
  for (const warning of visualWarnings) {
    if (warning.id === 'UI-RESPONSIVE') findings.add('overflow');
    else if (warning.id !== 'UI-REGION') uncertain.add('visual_warning');
  }
  const complete =
    coverage &&
    !coverage.reason &&
    !coverage.nestedScroll &&
    !report.truncated &&
    !report.errors.length &&
    !report.missingAssets.length &&
    !layout?.truncated &&
    report.interaction?.passed !== false &&
    report.minimumChecks?.covered !== false;
  const sample = complete && !findings.size ? await sampleRegion(report, resolveImage) : undefined;
  if (sample?.result === 'warning') uncertain.add('region_diff');
  const review = complete && !findings.size && uncertain.size && !report.visualNotice;
  return {
    pixels: !sample
      ? 'unavailable'
      : sample.result === 'warning'
        ? 'different'
        : 'within_tolerance',
    ...(sample && { changedPercent: sample.actual }),
    findings: [...findings],
    uncertain: [...uncertain],
    ...(review && {
      review:
        '请用本次已载入的截图复审标记区域，排除预期变化，只按已确认的缺陷修复。缺图或缺少可比基准时说明未核验，不推断像素一致，不重复截图。',
    }),
  };
}
