import { createHash } from 'node:crypto';
import { Op, Transaction, col, fn, where, type Sequelize } from 'sequelize';
import type { D2cRun } from '@/models/D2cRun';
import type { D2cSession } from '@/models/D2cSession';
import type { D2cWorkspace } from '@/models/D2cWorkspace';
import type { DesignUsageReport, DesignUsageTotals } from '@/shared/designUsage';
import { designTarget } from '../run/sliceCache';
import { normalizeUserId, sameUser, visibleWorkspaceWhere } from '../team/access';

const runLimit = 2000;
type Run = Pick<D2cRun, 'sessionId' | 'runId' | 'resumeFromRunId' | 'usage'>;

/** 按会话隔离恢复关系。即使父轮在窗口外，指向同一父轮的分支也只计一个任务。 */
function countTasks(runs: Run[]) {
  const parents = new Map<string, string>();
  function root(key: string): string {
    while (parents.has(key)) {
      const next = parents.get(key)!;
      key = parents.get(next) ?? next;
    }
    return key;
  }
  const keys = runs.map((run) => {
    const key = JSON.stringify([run.sessionId, run.runId]);
    if (run.resumeFromRunId) {
      const child = root(key);
      const parent = root(JSON.stringify([run.sessionId, run.resumeFromRunId]));
      if (child !== parent) parents.set(child, parent);
    }
    return key;
  });
  return new Set(keys.map(root)).size;
}

/** 只信任逐轮采集的安全非负整数，旧的累计快照可能重复。 */
function valid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** 汇总轮次原始计数，缓存分母只取明确上报命中和未命中的输入。 */
function summarize(runs: Run[]): DesignUsageTotals {
  let input = 0,
    output = 0,
    hits = 0,
    samples = 0;
  let hasInput = false,
    hasOutput = false,
    complete = runs.length > 0;
  for (const { usage } of runs) {
    if (usage?.trackingVersion !== 1 || !valid(usage.reportedRequests) || !usage.reportedRequests) {
      complete = false;
      continue;
    }
    const { inputTokens, outputTokens, cacheReportedRequests, cacheHitTokens, cacheMissTokens } =
      usage;
    if (usage.usageComplete !== true) complete = false;
    if (valid(inputTokens)) {
      input += inputTokens;
      hasInput = true;
    } else complete = false;
    if (valid(outputTokens)) {
      output += outputTokens;
      hasOutput = true;
    } else complete = false;
    if (
      valid(cacheReportedRequests) &&
      cacheReportedRequests > 0 &&
      cacheReportedRequests <= usage.reportedRequests &&
      valid(cacheHitTokens) &&
      valid(cacheMissTokens) &&
      valid(inputTokens) &&
      cacheHitTokens + cacheMissTokens <= inputTokens
    ) {
      hits += cacheHitTokens;
      samples += cacheHitTokens + cacheMissTokens;
    }
  }
  const cacheInputTokens = valid(samples) && samples > 0 ? samples : null;
  return {
    sessionCount: new Set(runs.map((run) => run.sessionId)).size,
    taskCount: countTasks(runs),
    runCount: runs.length,
    inputTokens: hasInput && valid(input) ? input : null,
    outputTokens: hasOutput && valid(output) ? output : null,
    cacheInputTokens,
    cacheHitRate: cacheInputTokens ? hits / cacheInputTokens : null,
    complete: complete && valid(input) && valid(output),
  };
}

/** 仅在服务端使用文件键；链接别名、名称和分享参数不影响分组。 */
function targetOf(address: string) {
  try {
    const url = new URL(address);
    if (address.length > 2048 || url.searchParams.getAll('node-id').length > 1) return;
    const { fileKey, rootNodeId } = designTarget(address);
    return {
      key: JSON.stringify([fileKey, rootNodeId]),
      displayName: '文件 …' + fileKey.slice(-4) + ' · 节点 ' + rootNodeId,
    };
  } catch {
    return;
  }
}

/** 先选本人最近轮次的轻量标识，按当前可见工作区过滤，再读取授权范围内的设计绑定和用量。 */
export async function readDesignUsage(
  mysql: Sequelize,
  userId: string,
): Promise<DesignUsageReport> {
  const user = normalizeUserId(userId);
  return mysql.transaction(
    { isolationLevel: Transaction.ISOLATION_LEVELS.REPEATABLE_READ },
    async (transaction) => {
      const runs = mysql.models.D2cRun as typeof D2cRun;
      const sessions = mysql.models.D2cSession as typeof D2cSession;
      const owner = where(fn('LOWER', fn('TRIM', col('requestedUserId'))), user);
      const heads = await runs.findAll({
        where: { [Op.and]: [owner], runId: { [Op.ne]: null }, sessionId: { [Op.ne]: null } },
        attributes: ['runId', 'sessionId'],
        order: [['id', 'DESC']],
        limit: runLimit + 1,
        transaction,
        raw: true,
      });
      const scope = { runLimit, truncated: heads.length > runLimit };
      const empty = { ...scope, rows: [], totals: summarize([]) };
      if (!heads.length) return empty;
      const recent = heads.slice(0, runLimit);
      const sessionIds = [...new Set(recent.map((row) => row.sessionId!))];
      const links = await sessions.findAll({
        where: { sessionId: { [Op.in]: sessionIds }, figmaUrl: { [Op.ne]: null } },
        attributes: ['workspaceId'],
        transaction,
        raw: true,
      });
      const candidates = [
        ...new Set(links.flatMap((row) => (row.workspaceId ? [row.workspaceId] : []))),
      ];
      if (!candidates.length) return empty;
      const workspaces = await (mysql.models.D2cWorkspace as typeof D2cWorkspace).findAll({
        where: {
          [Op.and]: [await visibleWorkspaceWhere(mysql, user, {}, transaction)],
          workspaceId: { [Op.in]: candidates },
        },
        attributes: ['workspaceId'],
        transaction,
        raw: true,
      });
      if (!workspaces.length) return empty;
      const allowed = await sessions.findAll({
        where: {
          sessionId: { [Op.in]: sessionIds },
          workspaceId: { [Op.in]: workspaces.map((row) => row.workspaceId!) },
        },
        attributes: ['sessionId', 'figmaUrl'],
        transaction,
        raw: true,
      });
      const targets = new Map<string, { key: string; displayName: string }>();
      for (const session of allowed) {
        const target = session.figmaUrl && targetOf(session.figmaUrl);
        if (target && session.sessionId) targets.set(session.sessionId, target);
      }
      if (!targets.size) return empty;
      const rows = await runs.findAll({
        where: {
          [Op.and]: [owner],
          sessionId: { [Op.in]: [...targets.keys()] },
          runId: { [Op.in]: recent.map((row) => row.runId!) },
        },
        attributes: ['runId', 'resumeFromRunId', 'sessionId', 'requestedUserId', 'usage'],
        raw: true,
        transaction,
      });
      const byId = new Map(
        rows.filter((row) => sameUser(row.requestedUserId, user)).map((row) => [row.runId, row]),
      );
      const groups = new Map<string, { displayName: string; runs: Run[] }>();
      const included: Run[] = [];
      for (const head of recent) {
        const run = byId.get(head.runId);
        const target = targets.get(head.sessionId!);
        if (!run || run.sessionId !== head.sessionId || !target) continue;
        byId.delete(head.runId);
        const group = groups.get(target.key) ?? { displayName: target.displayName, runs: [] };
        group.runs.push(run);
        included.push(run);
        groups.set(target.key, group);
      }
      return {
        ...scope,
        totals: summarize(included),
        rows: [...groups].map(([key, group]) => ({
          reference:
            'D-' +
            createHash('sha256')
              .update(user + ':' + key)
              .digest('hex')
              .slice(0, 12),
          displayName: group.displayName,
          ...summarize(group.runs),
        })),
      };
    },
  );
}
