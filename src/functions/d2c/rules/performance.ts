import type { RuleCosts, RuleStage } from '../../../shared/ruleCenter';
import type { VisualEvent } from './visual';

/** 本轮各阶段分别计时。批量测量不拆分成虚构的单条规则耗时。 */
export function rulePerformance() {
  const costs: RuleCosts = { stages: {}, limited: 0 };
  function sample(stage: RuleStage, ms: number) {
    if (!Number.isFinite(ms) || ms < 0) return;
    const stat = (costs.stages[stage] ??= { calls: 0, totalMs: 0, maxMs: 0 });
    stat.calls++;
    stat.totalMs = Math.round((stat.totalMs + ms) * 100) / 100;
    stat.maxMs = Math.max(stat.maxMs, Math.round(ms * 100) / 100);
  }
  async function measure<T>(stage: RuleStage, work: () => Promise<T>) {
    const start = performance.now();
    try {
      return await work();
    } finally {
      sample(stage, performance.now() - start);
    }
  }
  return { costs, sample, measure };
}

/** 每个运行独立计数。只限制发给模型的软提示，原始证据和硬门禁保留。 */
export function visualFeedback() {
  const history = new Map<string, { signature: string; revision: number; count: number }>();
  return (entry: string, revision: number, events: VisualEvent[]) => {
    const warnings: VisualEvent[] = [];
    let limited = 0;
    for (const e of events) {
      const key = JSON.stringify([entry, e.id, e.node]);
      if (e.result === 'passed') {
        history.delete(key);
        continue;
      }
      const signature = JSON.stringify([e.detail, e.expected, e.actual]);
      const prior = history.get(key);
      const previous = prior?.signature === signature ? prior : undefined;
      if (previous && (previous.count >= 2 || previous.revision === revision)) {
        limited++;
        continue;
      }
      if (warnings.length >= 8) continue;
      warnings.push(e);
      history.set(key, { signature, revision, count: (previous?.count ?? 0) + 1 });
    }
    return { warnings, limited };
  };
}
