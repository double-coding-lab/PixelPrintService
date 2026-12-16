import { QueryTypes, type Sequelize } from 'sequelize';
import { PUBLIC_TEAM_ID } from '../../../shared/publicTeam';
import type { RuleStatus } from '../../../shared/ruleCenter';
import { metricKeys, semantic } from './catalog';

type Totals = { samples: number; checks: number; hits: number; designs: number; reports: number };
type Change = { status: RuleStatus; reason: string };

/** 一次只推进一级。观察与启用按各自版本计数，停用后只允许人工恢复。 */
export function decide(status: RuleStatus, t: Totals): Change | undefined {
  if (status === 'pending' && t.samples >= 3)
    return { status: 'observe', reason: '已收集 3 轮独立纠错样例' };
  if (status === 'enabled' && t.reports >= 2)
    return { status: 'observe', reason: '启用后有 2 轮误报反馈，退回观察' };
  if (status !== 'observe') return;
  if (t.reports >= 2) return { status: 'disabled', reason: '观察期间有 2 轮误报反馈，暂停使用' };
  if (t.reports === 0 && t.checks >= 20 && t.hits >= 5 && t.designs >= 2)
    return {
      status: 'enabled',
      reason: `观察期检查 ${t.checks} 次，命中 ${t.hits} 次，覆盖 ${t.designs} 份命中设计稿，无误报反馈`,
    };
}

const bases = new Map<string, string>([
  ...metricKeys.map((k) => ['edit-' + k, 'layout-' + k] as const),
  ...Object.keys(semantic).map((k) => ['review-' + k, k] as const),
]);

/** 用户在同一轮的内置项或观察项上报告误报，均只影响实际参与的候选规则。 */
export function reportedCandidate(rule: string, rows: { ruleId: string }[]) {
  return rows.find((r) => (r.ruleId === rule && bases.has(rule)) || bases.get(r.ruleId) === rule)
    ?.ruleId;
}

/** 按规则加行锁，和人工审核共享版本号。只在新增证据时计算，不扫描其他作用域。 */
export async function autoReview(db: Sequelize, scope: string, rule: string) {
  if (!bases.has(rule) || scope === 't:' + PUBLIC_TEAM_ID) return;
  await db.transaction(async (transaction) => {
    const args = { scope, rule };
    const [row] = await db.query<{ revision: number; status: RuleStatus }>(
      'SELECT status,revision FROM d2c_rule_candidate WHERE scopeKey=:scope AND ruleId=:rule FOR UPDATE',
      { type: QueryTypes.SELECT, transaction, replacements: args },
    );
    if (!row || row.status === 'disabled') return;
    const replacements = { ...args, base: bases.get(rule), revision: String(row.revision) };
    const [counts] = await db.query<Totals>(
      row.status === 'pending'
        ? "SELECT COUNT(DISTINCT runId) samples FROM d2c_rule_feedback WHERE scopeKey=:scope AND ruleId=:rule AND kind='sample'"
        : `SELECT SUM(IF(e.fileKey IS NOT NULL,e.checks,0)) checks, SUM(IF(e.fileKey IS NOT NULL,e.hits,0)) hits,
        COUNT(DISTINCT IF(e.hits>0,e.fileKey,NULL)) designs,
        SUM(EXISTS(SELECT 1 FROM d2c_rule_feedback f WHERE f.scopeKey=e.scopeKey AND f.ruleId IN (:rule,:base) AND f.runId=e.runId AND f.kind='report')) reports
       FROM (SELECT ev.scopeKey,ev.runId,ev.checks,ev.hits,JSON_EXTRACT(ev.evidence,'$[0].fileDigest') fileKey
       FROM d2c_rule_event ev JOIN d2c_rule_candidate c ON c.scopeKey=ev.scopeKey AND c.ruleId=ev.ruleId
       WHERE ev.scopeKey=:scope AND ev.ruleId=:rule AND ev.target='h5' AND ev.createdAt>=c.datachange_lasttime
       AND JSON_UNQUOTE(JSON_EXTRACT(ev.evidence,'$[0].revision'))=:revision) e`,
      { type: QueryTypes.SELECT, transaction, replacements },
    );
    const change = decide(row.status, { ...counts, reports: Number(counts.reports) });
    if (!change) return;
    await db.query(
      `UPDATE d2c_rule_candidate SET status=:status,revision=revision+1,
      history=JSON_ARRAY_APPEND(COALESCE(history,JSON_ARRAY()),'$',JSON_OBJECT('at',:at,'status',:status,'reason',:reason,'automatic',TRUE))
      WHERE scopeKey=:scope AND ruleId=:rule AND revision=:revision`,
      { transaction, replacements: { ...replacements, ...change, at: new Date().toISOString() } },
    );
  });
}
