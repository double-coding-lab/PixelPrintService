import type { NativeRuleScanResult } from './index';
import { type inspectNativeScan, migrateNativeReport } from './report';

/** 旧报告核验失败或写回会被截断、脱敏时，不改变稳定文件。 */
export function prepareRuleReuse(
  scan: NativeRuleScanResult,
  content: string,
  blocked: string | undefined,
  byteLimit: number,
  redact: (text: string) => string,
) {
  if (blocked || !scan.prior) return { reason: blocked ?? scan.reuseFailure };
  const { candidate, reason } = migrateNativeReport(scan, content);
  if (!candidate) return { reason };
  if (Buffer.byteLength(candidate) > byteLimit) return { reason: 'report_too_large' };
  if (redact(candidate) !== candidate) return { reason: 'report_redacted' };
  return { candidate };
}

/** 仅暴露可定位的范围、计数和固定原因，不回传源码、文本证据、规则原文或设计地址。 */
export function nativeScanDiagnostic(
  scan: NativeRuleScanResult,
  file: string,
  saved: Record<string, any>,
  check: ReturnType<typeof inspectNativeScan>,
  reuse: ReturnType<typeof prepareRuleReuse>,
) {
  const migrated = !!reuse.candidate;
  const fingerprintMatched = saved.nativeScan?.fingerprint === scan.fingerprint;
  const reason =
    migrated && check.remainingCount
      ? 'reopened_review'
      : !fingerprintMatched && reuse.reason
        ? reuse.reason
        : check.reason;
  const pending =
    !!check.remainingCount && ['pending_review', 'review_hit_missing'].includes(check.reason);
  const changed = [
    'unsupported_rules',
    'text_outside_edit',
    'scope_changed',
    'requested_root_mismatch',
    'report_root_mismatch',
    'reference_changed',
    'origin_changed',
    'assets_changed',
    'revision_changed',
    'report_bytes_changed',
    'source_changed',
    'cache_changed',
    'flat_page_changed',
    'non_copy_edit',
  ].includes(reason);
  return {
    reason,
    action: pending ? 'review_pending' : 'rescan_scope',
    status: pending ? 'partial' : changed ? 'changed' : 'unproven',
    file,
    rootNodeId: (scan.report.context as { rootNodeId: string }).rootNodeId,
    fingerprintMatched,
    hasTextProof: saved.nativeScan?.textProof !== undefined,
    method: migrated ? scan.prior?.method : undefined,
    hitCount: Array.isArray(saved.hits) ? saved.hits.length : 0,
    reviewCount: Array.isArray(saved.nativeReview) ? saved.nativeReview.length : 0,
    pendingCount: scan.pending.reduce((n, item) => n + item.nodeIds.length, 0),
    reopenedCount: migrated ? scan.prior!.invalidated.size : 0,
    remainingCount: check.remainingCount,
  } as const;
}
