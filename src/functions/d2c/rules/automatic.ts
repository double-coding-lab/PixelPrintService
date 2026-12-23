import { QueryTypes, type Sequelize } from 'sequelize';
import { PUBLIC_TEAM_ID } from '../../../shared/publicTeam';
import type { RuleStatus, RuleTarget } from '../../../shared/ruleCenter';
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

export function needsAudit(scope: string, rule: string) {
  return rule.startsWith('ai-') || scope === 't:' + PUBLIC_TEAM_ID;
}

function candidate(rule: string) {
  return bases.has(rule) || /^ai-[a-f0-9]{24}$/.test(rule);
}

/** 仅接受本次存在的候选或审核证据。 */
export function reportedCandidate(rule: string, rows: { ruleId: string }[]) {
  const original = rule.replace(/^audit-/, '');
  if (candidate(original) && rows.some((r) => r.ruleId === rule)) return original;
  return rows.find((r) => bases.get(r.ruleId) === rule)?.ruleId;
}

type Vote = {
  target?: RuleTarget;
  runId: string;
  sessionId: string;
  resource: string;
  design?: string;
  fileDigest?: string;
  revision: number;
  approved: boolean;
  reason: string;
};
type AuditTotals = { samples: number; designs: number; disputes: number };
export function promotion(rule: string, t: Totals, a: AuditTotals): Change | undefined {
  if (t.reports !== 0 || a.disputes !== 0 || !(a.samples >= 3 && a.designs >= 2)) return;
  if (!rule.startsWith('ai-') && decide('observe', t)?.status !== 'enabled') return;
  return {
    status: 'enabled',
    reason: 'AI 复核通过 ' + a.samples + ' 轮，覆盖 ' + a.designs + ' 份设计稿，无争议或误报',
  };
}

/** 审核请求已在事务外结束。锁内重新验证版本，迟到结果不能覆盖人工决策。 */
export async function autoReview(
  db: Sequelize,
  scope: string,
  rule: string,
  vote?: Vote,
  report?: { revision: number; runId: string; actor: string },
) {
  if (!candidate(rule)) return;
  const audited = needsAudit(scope, rule);
  return db.transaction(async (transaction) => {
    const args = { scope, rule };
    const [row] = await db.query<{ revision: number; status: RuleStatus }>(
      'SELECT status,revision FROM d2c_rule_candidate WHERE scopeKey=:scope AND ruleId=:rule FOR UPDATE',
      { type: QueryTypes.SELECT, transaction, replacements: args },
    );
    if (!row || row.status === 'disabled' || (vote && row.revision !== vote.revision))
      return '状态已变化，跳过';
    const auditId = 'audit-' + rule;
    const replacements = {
      ...args,
      auditId,
      base: bases.get(rule) ?? rule,
      revision: String(row.revision),
    };
    const select = { type: QueryTypes.SELECT as const, transaction, replacements };
    if (report) {
      if (row.revision !== report.revision || !['enabled', 'observe'].includes(row.status))
        return '版本已变化，未计数';
      await db.query(
        `INSERT INTO d2c_rule_feedback(scopeKey,ruleId,runId,kind,userId)
      VALUES(:scope,:rule,:runId,'auto_report',:actor) ON DUPLICATE KEY UPDATE ruleId=VALUES(ruleId)`,
        { transaction, replacements: { ...args, runId: report.runId, actor: report.actor } },
      );
    }
    let change: Change | undefined;
    if (audited && vote) {
      if (row.status === 'enabled') return '规则已启用';
      const first = row.status === 'pending' && vote.approved;
      const evidence = JSON.stringify([
        {
          id: auditId,
          result: vote.approved ? 'hit' : 'skipped',
          revision: String(row.revision + Number(first)),
          fileDigest: vote.fileDigest,
          ...(!vote.approved ? { reason: vote.reason } : {}),
        },
      ]);
      await db.query(
        `INSERT INTO d2c_rule_event (runId,sessionId,scopeKey,ruleId,target,resource,design,checks,hits,evidence)
 VALUES (:runId,:sessionId,:scope,:auditId,:target,:resource,:design,1,:approved,:evidence)
 ON DUPLICATE KEY UPDATE ruleId=VALUES(ruleId)`,
        {
          transaction,
          replacements: {
            ...vote,
            target: vote.target ?? 'h5',
            ...replacements,
            design: vote.design ?? '',
            approved: Number(vote.approved),
            evidence,
          },
        },
      );
      if (!vote.approved) return '保留原状态，待人工复核';
      if (first) {
        // 待审核出现分歧时不能通过下一次高分直接开启新版本。
        const [conflict] = await db.query<{ runId: string }>(
          `SELECT runId FROM d2c_rule_event
 WHERE scopeKey=:scope AND ruleId=:auditId AND hits=0
 AND JSON_UNQUOTE(JSON_EXTRACT(evidence,'$[0].revision'))=:revision LIMIT 1`,
          select,
        );
        if (conflict) return '已有争议，待人工复核';
        change = { status: 'observe', reason: vote.reason };
      }
    }
    if (row.status === 'pending') {
      if (audited && !change) return;
      if (!audited) {
        const [count] = await db.query<Totals>(
          "SELECT COUNT(DISTINCT runId) samples FROM d2c_rule_feedback WHERE scopeKey=:scope AND ruleId=:rule AND kind='sample'",
          select,
        );
        change = decide(row.status, count);
      }
    } else {
      const [counts] = await db.query<Totals>(
        `SELECT SUM(IF(e.fileKey IS NOT NULL AND e.ruleId=:rule,e.checks,0)) checks,
 SUM(IF(e.fileKey IS NOT NULL AND e.ruleId=:rule,e.hits,0)) hits,
 COUNT(DISTINCT IF(e.hits>0 AND e.ruleId=:rule,e.fileKey,NULL)) designs,
 COUNT(DISTINCT IF(EXISTS(SELECT 1 FROM d2c_rule_feedback f WHERE f.scopeKey=e.scopeKey AND f.ruleId IN (:rule,:base,:auditId) AND f.runId=e.runId AND f.kind IN ('report','auto_report')),e.runId,NULL)) reports
 FROM (SELECT ev.scopeKey,ev.runId,ev.ruleId,ev.checks,ev.hits,JSON_UNQUOTE(JSON_EXTRACT(ev.evidence,'$[0].fileDigest')) fileKey
 FROM d2c_rule_event ev WHERE ev.scopeKey=:scope AND ev.ruleId IN (:rule,:auditId)
 AND JSON_UNQUOTE(JSON_EXTRACT(ev.evidence,'$[0].revision'))=:revision) e`,
        select,
      );
      const t = { ...counts, reports: Number(counts.reports) };
      if (!audited || t.reports > 0) change = decide(row.status, t);
      else if (row.status === 'observe') {
        const [a] = await db.query<AuditTotals>(
          `SELECT COUNT(DISTINCT IF(hits=1 AND JSON_EXTRACT(evidence,'$[0].fileDigest') IS NOT NULL,runId,NULL)) samples,
 COUNT(DISTINCT IF(hits=1,JSON_UNQUOTE(JSON_EXTRACT(evidence,'$[0].fileDigest')),NULL)) designs,
 SUM(hits=0) disputes FROM d2c_rule_event
 WHERE scopeKey=:scope AND ruleId=:auditId
 AND JSON_UNQUOTE(JSON_EXTRACT(evidence,'$[0].revision'))=:revision`,
          select,
        );
        change = promotion(rule, t, {
          samples: Number(a.samples),
          designs: Number(a.designs),
          disputes: Number(a.disputes),
        });
        if (!change && vote)
          return a.disputes > 0
            ? '存在争议，待人工复核'
            : '观察中，已验证 ' + a.samples + ' 轮、' + a.designs + ' 份设计稿';
      }
    }
    if (!change) return vote ? '保留原状态' : undefined;
    await db.query(
      `UPDATE d2c_rule_candidate SET status=:status,revision=revision+1,
 history=JSON_ARRAY_APPEND(COALESCE(history,JSON_ARRAY()),'$',JSON_OBJECT('at',:at,'status',:status,'reason',:reason,'automatic',TRUE))
 WHERE scopeKey=:scope AND ruleId=:rule AND revision=:revision`,
      { transaction, replacements: { ...replacements, ...change, at: new Date().toISOString() } },
    );
    return { observe: '进入观察', enabled: '自动启用', disabled: '停用', pending: '待审核' }[
      change.status
    ];
  });
}
