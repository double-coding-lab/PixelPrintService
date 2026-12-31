import type { NativeRuleScanResult } from './index';
import { ScanReportError } from '../agent/scanReport';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

type Review = {
  rule: string;
  nodeId: string;
  decision: 'hit' | 'not_applicable';
  reason: string;
};

/** 疑难项只按算法授予的规则与节点匹配，不将完整缓存范围自动交给模型重扫。 */
function candidates(scan: NativeRuleScanResult) {
  return new Set(
    scan.pending.flatMap((item) => item.nodeIds.map((id) => JSON.stringify([item.rule, id]))),
  );
}

/** 变更规则由模型复核整个授权范围，其命中仍只能绑定真实范围内节点。 */
function hitCandidates(scan: NativeRuleScanResult) {
  const allowed = candidates(scan);
  const context = scan.report.context as { scope_nodeIds?: unknown } | undefined;
  if (Array.isArray(context?.scope_nodeIds))
    for (const rule of scan.unsupportedRules)
      for (const nodeId of context.scope_nodeIds)
        if (typeof nodeId === 'string') allowed.add(JSON.stringify([rule, nodeId]));
  return allowed;
}

/** 读取模型保留的逐项判断；无效或越界说明不能构成完成证据。 */
function reviews(value: unknown, allowed: Set<string>): Review[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is Review =>
      item &&
      typeof item === 'object' &&
      typeof item.rule === 'string' &&
      typeof item.nodeId === 'string' &&
      allowed.has(JSON.stringify([item.rule, item.nodeId])) &&
      ['hit', 'not_applicable'].includes(item.decision) &&
      typeof item.reason === 'string' &&
      item.reason.trim().length > 0 &&
      item.reason.length <= 2000,
  );
}

/** 新补充必须绑定本次扫描；不能把旧报告或失效批次重新盖上当前指纹。 */
export function assertNativeScanInput(scan: NativeRuleScanResult, content: string): void {
  let value;
  try {
    value = JSON.parse(content);
  } catch {
    throw new ScanReportError('SCAN_REPORT_INVALID', '扫描补充不是合法JSON。');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ScanReportError('SCAN_REPORT_INVALID', '扫描补充必须是报告对象。');
  if (Object.hasOwn(value, 'hits') && !Array.isArray(value.hits))
    throw new ScanReportError(
      'SCAN_REPORT_INVALID',
      'hits 必须是数组；仅追加nativeReview可省略hits，已有命中由平台保留。',
    );
  if (Object.hasOwn(value, 'nativeReview') && !Array.isArray(value.nativeReview))
    throw new ScanReportError('SCAN_REPORT_INVALID', 'nativeReview 必须是判断数组。');
  const semantic =
    (Array.isArray(value.nativeReview) && value.nativeReview.length > 0) ||
    (Array.isArray(value.hits) &&
      value.hits.some(
        (hit: { rule?: string; nodeId?: string }) =>
          hit && hitCandidates(scan).has(JSON.stringify([hit.rule, hit.nodeId])),
      ));
  if (
    (semantic || value.nativeScan !== undefined) &&
    value.nativeScan?.fingerprint !== scan.fingerprint
  )
    throw new ScanReportError(
      'SCAN_REPORT_SCOPE_MISMATCH',
      '补交须携带当前报告的nativeScan.fingerprint；旧输入或未绑定的疑难判断不能认领。',
    );
}

/** 旧结论须绑定稳定文件的原始字节，并完整通过旧输入的逐项核验。 */
function inspectPrior(scan: NativeRuleScanResult, previous: string) {
  const prior = scan.prior;
  if (!prior || createHash('sha256').update(previous).digest('hex') !== prior.digest)
    return { reason: 'report_bytes_changed' };
  const check = inspectNativeScan(prior.scan, previous);
  return check.reason ? { reason: 'prior_' + check.reason } : { prior };
}

/** 供扫描补交使用，不能以同一指纹代替原报告的完整校验。 */
export function verifiedPrior(scan: NativeRuleScanResult, previous: string) {
  return inspectPrior(scan, previous).prior;
}

/** 迁移和诊断共用一次旧报告校验，失败不生成候选文件。 */
export function migrateNativeReport(scan: NativeRuleScanResult, previous: string) {
  const { prior, reason } = inspectPrior(scan, previous);
  if (!prior) return { reason };
  return { candidate: assembleReport(scan, undefined, previous, prior) };
}

/** 保留程序确定性命中，只接纳疑难范围内的模型补充；固定报告头和输入指纹由程序提供。 */
export function nativeScanReport(
  scan: NativeRuleScanResult,
  content?: string,
  previous?: string,
): string {
  if (!previous) return assembleReport(scan, content);
  const checked = scan.prior && inspectPrior(scan, previous);
  if (checked?.prior) return assembleReport(scan, content, previous, checked.prior);
  // 同指纹的部分报告可在原始字节上继续补交，仍按本次编辑剔除失效判断。
  const partial =
    scan.prior?.method === 'sameFingerprint' &&
    (checked?.reason === 'prior_pending_review' || checked?.reason === 'prior_review_hit_missing');
  if (!content && !partial && (scan.prior || scan.reuseFailure)) return assembleReport(scan);
  try {
    if (!canonicalReport(scan, previous, JSON.parse(previous))) previous = undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof ScanReportError)) throw error;
    previous = undefined;
  }
  return assembleReport(scan, content, previous, partial ? scan.prior : undefined);
}

/** 已验证的历史判断按影响范围剔除，新增判断仍按当前扫描授权核对。 */
function assembleReport(
  scan: NativeRuleScanResult,
  content?: string,
  previous?: string,
  prior?: NativeRuleScanResult['prior'],
): string {
  if (content) assertNativeScanInput(scan, content);
  const allowed = candidates(scan);
  const allowedHits = hitCandidates(scan);
  let before: Record<string, any> = {};
  let incoming: Record<string, any> = {};
  try {
    if (previous) before = JSON.parse(previous) ?? {};
  } catch {
    /** 旧报告无当前指纹时重新计算，不能将损坏JSON认领为有效分析。 */
  }
  try {
    if (content) incoming = JSON.parse(content);
  } catch {
    throw new ScanReportError('SCAN_REPORT_INVALID', '扫描补充不是合法JSON。');
  }
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming))
    throw new ScanReportError('SCAN_REPORT_INVALID', '扫描补充必须是报告对象。');
  const compatible = before?.nativeScan?.fingerprint === scan.fingerprint;
  const retained = (item: { rule: string; nodeId: string }) =>
    !prior?.invalidated.has(JSON.stringify([item.rule, item.nodeId]));
  const reviewMap = new Map<string, Review>();
  for (const item of [
    ...reviews(compatible || prior ? before.nativeReview : [], allowed).filter(retained),
    ...reviews(incoming.nativeReview, allowed),
  ])
    reviewMap.set(JSON.stringify([item.rule, item.nodeId]), item);
  const hits = new Map<string, NativeRuleScanResult['report']['hits'][number]>();
  for (const hit of [
    ...((compatible || prior) && Array.isArray(before.hits)
      ? before.hits.filter((hit: any) => hit && retained(hit))
      : []),
    ...(Array.isArray(incoming.hits) ? incoming.hits : []),
  ]) {
    if (!hit || typeof hit !== 'object' || !allowedHits.has(JSON.stringify([hit.rule, hit.nodeId])))
      continue;
    const scopeReview = scan.unsupportedRules.includes(hit.rule)
      ? scan.pending
          .find((item) => item.rule === hit.rule)
          ?.nodeIds.map((id) => reviewMap.get(JSON.stringify([hit.rule, id])))
          .find((item) => item?.decision === 'not_applicable')
      : undefined;
    if (
      scopeReview ||
      reviewMap.get(JSON.stringify([hit.rule, hit.nodeId]))?.decision === 'not_applicable'
    )
      continue;
    if (
      typeof hit.trigger !== 'string' ||
      !hit.trigger.trim() ||
      typeof hit.expected !== 'string' ||
      !hit.expected.trim() ||
      !hit.context ||
      typeof hit.context !== 'object' ||
      Array.isArray(hit.context)
    )
      throw new ScanReportError(
        'SCAN_REPORT_INVALID',
        '疑难项命中须包含完整rule/nodeId/trigger/expected及对象context。',
      );
    hits.set(JSON.stringify([hit.rule, hit.nodeId, hit.trigger]), hit);
  }
  for (const hit of scan.report.hits)
    hits.set(JSON.stringify([hit.rule, hit.nodeId, hit.trigger]), hit);
  return JSON.stringify({
    ...scan.report,
    generated_at:
      compatible && typeof before.generated_at === 'string'
        ? before.generated_at
        : scan.report.generated_at,
    hits: [...hits.values()],
    nativeScan: {
      fingerprint: scan.fingerprint,
      textProof: scan.textProof,
      pending: scan.pending,
      deterministicRules: scan.deterministicRules,
      unsupportedRules: scan.unsupportedRules,
    },
    nativeReview: [...reviewMap.values()],
  });
}

/** 按当前授权重建整份报告，校验根、规则、程序命中和判断范围，允许未完成的分批补交。 */
function canonicalReport(scan: NativeRuleScanResult, content: string, report: Record<string, any>) {
  if (
    report?.nativeScan?.fingerprint !== scan.fingerprint ||
    typeof report.generated_at !== 'string' ||
    !report.generated_at.trim()
  )
    return false;
  const canonical = JSON.parse(assembleReport(scan, undefined, content));
  if (report.nativeScan.textProof === undefined) delete canonical.nativeScan.textProof;
  return isDeepStrictEqual(report, canonical);
}

/** 零命中也须明确说明；结构正确及complete=true不能代替疑难项实际交接。 */
export function inspectNativeScan(scan: NativeRuleScanResult, content: string) {
  const invalid = (reason: string, problem: string) => ({
    reason,
    problems: [problem],
    remainingCount: null,
  });
  let report;
  try {
    report = JSON.parse(content);
  } catch {
    return invalid('invalid_report', '原生扫描报告不是合法JSON');
  }
  if (
    !report ||
    typeof report !== 'object' ||
    !Array.isArray(report.hits) ||
    report.hits.some((hit: unknown) => !hit || typeof hit !== 'object')
  )
    return invalid('invalid_hits', '原生扫描报告缺少有效hits数组');
  if (report?.nativeScan?.fingerprint !== scan.fingerprint)
    return invalid('fingerprint_mismatch', '程序扫描输入指纹不一致，需重新取得当前扫描结果');
  const decisions = new Map(
    reviews(report.nativeReview, candidates(scan)).map((item) => [
      JSON.stringify([item.rule, item.nodeId]),
      item,
    ]),
  );
  const problems: string[] = [];
  let remainingCount = 0;
  let reason = '';
  for (const expected of scan.report.hits) {
    if (!report.hits.some((hit: unknown) => isDeepStrictEqual(hit, expected)))
      problems.push(`程序命中缺失或改变：${expected.rule} ${expected.nodeId}`);
  }
  if (problems.length) reason = 'hit_mismatch';
  for (const item of scan.pending)
    for (const id of item.nodeIds) {
      const review = decisions.get(JSON.stringify([item.rule, id]));
      if (!review) {
        remainingCount++;
        reason ||= 'pending_review';
        problems.push(`疑难项未完成：${item.rule} ${id}，请补nativeReview判断和理由`);
      } else if (
        review.decision === 'hit' &&
        !report.hits.some(
          (hit: { rule: string; nodeId: string }) =>
            hit.rule === item.rule &&
            (hit.nodeId === id ||
              (scan.unsupportedRules.includes(item.rule) &&
                hitCandidates(scan).has(JSON.stringify([hit.rule, hit.nodeId])))),
        )
      ) {
        remainingCount++;
        reason ||= 'review_hit_missing';
        problems.push(`疑难项缺少实际命中：${item.rule} ${id}`);
      }
    }
  // 检查报告头、范围、规则集合、约束、判断与额外命中，不能只凭一个相同指纹放行。
  if (!problems.length) {
    try {
      const hitCandidatesForReport = hitCandidates(scan);
      if (
        !canonicalReport(scan, content, report) ||
        report.hits.some((hit: { rule: string; nodeId: string }) => {
          if (!hitCandidatesForReport.has(JSON.stringify([hit.rule, hit.nodeId]))) return false;
          const id = scan.unsupportedRules.includes(hit.rule)
            ? scan.pending.find((item) => item.rule === hit.rule)?.nodeIds[0]
            : hit.nodeId;
          return decisions.get(JSON.stringify([hit.rule, id]))?.decision !== 'hit';
        })
      )
        problems.push('原生扫描报告来源、规则覆盖或判断与当前范围不一致');
    } catch (error) {
      if (!(error instanceof ScanReportError)) throw error;
      problems.push(error.detail);
    }
  }
  return { problems, remainingCount, reason: reason || (problems.length ? 'report_mismatch' : '') };
}

/** 兼容既有交付检查，结构化原因留给规则检查回执。 */
export function nativeScanProblems(scan: NativeRuleScanResult, content: string): string[] {
  return inspectNativeScan(scan, content).problems;
}

/** 仅返回尚未交接的疑难项；完整报告留在文件中，不为查询进度重复传输程序命中。 */
export function nativeScanPending(
  scan: NativeRuleScanResult,
  content: string,
  offset = 0,
  limit = 32,
) {
  const report = JSON.parse(content);
  if (report?.nativeScan?.fingerprint !== scan.fingerprint)
    throw new ScanReportError('SCAN_REPORT_SCOPE_MISMATCH', '待判断视图与当前扫描指纹不一致。');
  const decisions = new Map(
    reviews(report.nativeReview, candidates(scan)).map((item) => [
      JSON.stringify([item.rule, item.nodeId]),
      item,
    ]),
  );
  const missing = new Set(nativeScanProblems(scan, content));
  const pending = scan.pending.flatMap((item) =>
    item.nodeIds.flatMap((nodeId) => {
      const review = decisions.get(JSON.stringify([item.rule, nodeId]));
      if (review && !missing.has(`疑难项缺少实际命中：${item.rule} ${nodeId}`)) return [];
      return [{ rule: item.rule, nodeId, reason: item.reason, ...(review ? { review } : {}) }];
    }),
  );
  const start = Math.max(0, Math.floor(offset));
  const size = Math.max(1, Math.min(64, Math.floor(limit)));
  const total = scan.pending.reduce((sum, item) => sum + item.nodeIds.length, 0);
  return {
    view: 'scan_pending' as const,
    fingerprint: scan.fingerprint,
    total,
    reviewed: total - pending.length,
    remaining: pending.length,
    hitCount: report.hits.length,
    complete: missing.size === 0,
    pending: pending.slice(start, start + size),
    offset: start,
    nextOffset: start + size < pending.length ? start + size : null,
    unsupportedRules: scan.unsupportedRules,
  };
}

/** 新旧Skill规则保持冻结，平台仅替换确定性扫描，疑难项继续按对应原规则判断。 */
export function nativeScanInstructions(paths: string[]) {
  return [
    `平台已完成确定性规则扫描并保存${JSON.stringify(paths)}。下方待判断视图提供当前指纹与未完成项；只对其中的规则和节点补充判断，不重新全量扫描。`,
    '需要后续待判断项时用read_file(path=报告路径,view="scan_pending",offset=回执nextOffset,length=32)，此视图的offset/length是条目数。完整报告仍可按普通read_file字符分页读取，仅在确需核对原文时使用。提交回执会直接返回剩余项与完成状态，不要为确认写入而重复读取完整报告。',
    '程序命中及报告头由平台保护；读取pending对应的真实规则和必要节点，不逐条重抄已计算的尺寸、填充、布局。未知或变更规则按原文完整判断，不能视为通过。',
    '每个pending中的nodeId都须在报告nativeReview中保存{rule,nodeId,decision:"hit"或"not_applicable",reason:"真实判断理由"}；hit还须保存对应hits项，未命中也要明确理由。分批用write_file(merge=true,complete=false)，最后complete=true。',
    '疑难项每批补交必须携带nativeScan:{fingerprint:当前报告的原值}，包括只追加hits的批次；不使用旧报告指纹或省略当前输入绑定。',
    '只补疑难判断时，content仅提交{"nativeScan":{"fingerprint":"从当前报告复制原值"},"nativeReview":[{"rule":"实际规则","nodeId":"实际节点","decision":"not_applicable","reason":"真实理由"}]}。无需复制报告头、程序hits或完整报告；新增命中才追加hits数组。content优先直接传JSON对象，由平台序列化；兼容字符串时须为合法JSON，不能拼接未转义的引号或换行。',
    'unsupportedRules表示新增或变化的规则：pending根节点是整范围复核任务，读取该规则并检查scope_nodeIds内真实节点；nativeReview按根节点汇总，hits按实际命中节点保存。只修改已授权范围，不能因为规则变化而扩大范围。',
    '这些是生成前约束，代码生成后仍须执行对应端check_rules；deferredChecks是生成后待检查项，不代表已经通过。',
  ].join('\n');
}
