import { createHash } from 'node:crypto';
import { Op, Transaction, col, fn, where, type Sequelize } from 'sequelize';
import type { D2cRun, D2cRunStatus } from '@/models/D2cRun';
import type { D2cSession } from '@/models/D2cSession';
import type { D2cWorkspace } from '@/models/D2cWorkspace';
import { modelCountersSchema, type ModelCounters } from '@/shared/modelStats';
import type {
  DesignUsageReport,
  DesignUsageTotals,
  DesignUsageGroup,
  DesignUsageFilter,
  DesignUsageMetrics,
} from '@/shared/designUsage';
import { designTarget } from '../run/sliceCache';
import { normalizeUserId, sameUser, visibleWorkspaceWhere } from '../team/access';

const runLimit = 2000;
const statusLabels: Record<D2cRunStatus, string> = {
  queued: '排队中',
  running: '运行中',
  waiting_input: '等待输入',
  stopping: '停止中',
  paused: '已暂停',
  interrupted: '已中断',
  succeeded: '成功',
  failed: '失败',
  cancelled: '已取消',
};
type Run = Pick<
  D2cRun,
  'sessionId' | 'runId' | 'resumeFromRunId' | 'usage' | 'createdAt' | 'status'
>;
type Channel = ModelCounters & { reference: string; displayName: string };
type Entry = {
  run: Run;
  day: string | null;
  design: DesignUsageGroup;
  workspace: DesignUsageGroup;
  target: DesignUsageGroup;
  task: string;
  channels: Channel[];
};

/** 只返回用户范围内可复用的代号，原始 ID 不离开服务端。 */
function reference(user: string, prefix: string, key: string) {
  return (
    prefix +
    '-' +
    createHash('sha256')
      .update(user + ':' + key)
      .digest('hex')
      .slice(0, 12)
  );
}

/** 按会话隔离恢复关系。即使父轮在窗口外，指向同一父轮的分支也只计一个任务。 */
function taskRoots(runs: Run[]) {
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
  return keys.map(root);
}

/** 只信任逐轮采集的安全非负整数，旧的累计快照可能重复。 */
function valid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** 请求结果、首包和缓存分别计样本，不依赖是否有 Token 上报。 */
function metrics(rows: Record<string, unknown>[], channel = false): DesignUsageMetrics {
  let completed = 0,
    failed = 0,
    first = 0,
    ms = 0,
    hits = 0,
    cache = 0;
  let hasResults = false;
  for (const row of rows) {
    const {
      completedRequests,
      failedRequests,
      firstChunkSamples,
      firstChunkTotalMs,
      cacheReportedRequests,
      cacheHitTokens,
      cacheMissTokens,
      reportedRequests,
      inputTokens,
    } = row;
    if (
      valid(completedRequests) &&
      valid(failedRequests) &&
      valid(completedRequests + failedRequests)
    ) {
      completed += completedRequests;
      failed += failedRequests;
      hasResults = true;
    }
    if (
      valid(firstChunkSamples) &&
      firstChunkSamples > 0 &&
      valid(firstChunkTotalMs) &&
      valid(completedRequests) &&
      firstChunkSamples <= completedRequests
    ) {
      first += firstChunkSamples;
      ms += firstChunkTotalMs;
    }
    if (
      valid(cacheReportedRequests) &&
      cacheReportedRequests > 0 &&
      valid(cacheHitTokens) &&
      valid(cacheMissTokens) &&
      (channel ||
        (valid(reportedRequests) &&
          cacheReportedRequests <= reportedRequests &&
          valid(inputTokens) &&
          cacheHitTokens + cacheMissTokens <= inputTokens))
    ) {
      hits += cacheHitTokens;
      cache += cacheHitTokens + cacheMissTokens;
    }
  }
  const finished = completed + failed;
  const known = hasResults && valid(finished);
  const cacheInputTokens = valid(cache) && cache > 0 ? cache : null;
  return {
    completedRequests: known ? completed : null,
    failedRequests: known ? failed : null,
    successRate: known && finished > 0 ? completed / finished : null,
    firstChunkSamples: valid(first) ? first : 0,
    averageFirstChunkMs: valid(first) && first > 0 && valid(ms) ? ms / first : null,
    cacheInputTokens,
    cacheHitRate: cacheInputTokens ? hits / cacheInputTokens : null,
  };
}

/** 旧快照可能包含前轮累计数，不能纳入任一维度。 */
function summarize(entries: Entry[]): DesignUsageTotals {
  const samples = entries.flatMap(({ run: { usage } }) =>
    usage?.trackingVersion === 1 ? [usage] : [],
  );
  let input: number | null = null,
    output: number | null = null;
  let complete = entries.length > 0 && samples.length === entries.length;
  for (const usage of samples) {
    if (!valid(usage.reportedRequests) || !usage.reportedRequests) {
      complete = false;
      continue;
    }
    if (usage.usageComplete !== true) complete = false;
    if (valid(usage.inputTokens)) input = (input ?? 0) + usage.inputTokens;
    else complete = false;
    if (valid(usage.outputTokens)) output = (output ?? 0) + usage.outputTokens;
    else complete = false;
  }
  return {
    ...metrics(samples),
    sessionCount: new Set(entries.map(({ run }) => run.sessionId)).size,
    taskCount: new Set(entries.map(({ task }) => task)).size,
    runCount: entries.length,
    inputTokens: valid(input) ? input : null,
    outputTokens: valid(output) ? output : null,
    complete: complete && valid(input) && valid(output),
  };
}

/** 各维度共用同一份已授权的轮次，保持最近轮次优先。 */
function groupBy<T>(rows: T[], key: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return [...groups.values()];
}

/** 先解析完整窗口内的续跑链，再按日期与分组筛选，避免跨日续跑被拆成多个任务。 */
function aggregate(
  entries: Entry[],
  filter: DesignUsageFilter,
  truncated: boolean,
): DesignUsageReport {
  const selected = entries.filter(
    ({ day, design, workspace, target, channels }) =>
      (!filter.from || (day && day >= filter.from)) &&
      (!filter.to || (day && day <= filter.to)) &&
      (!filter.group ||
        [day ?? 'undated', design.reference, workspace.reference, target.reference].includes(
          filter.group,
        ) ||
        channels.some((channel) => channel.reference === filter.group)),
  );
  function breakdown(field: 'design' | 'workspace' | 'target') {
    return groupBy(selected, (row) => row[field].reference).map((group) => ({
      ...group[0][field],
      ...summarize(group),
    }));
  }
  return {
    runLimit,
    truncated,
    filter,
    totals: summarize(selected),
    rows: breakdown('design'),
    workspaces: breakdown('workspace'),
    targets: breakdown('target'),
    daily: groupBy(selected, (row) => row.day ?? 'undated')
      .map((group) => ({
        reference: group[0].day ?? 'undated',
        displayName: group[0].day ?? '未知日期',
        ...summarize(group),
      }))
      .sort((a, b) => b.reference.localeCompare(a.reference)),
    channels: groupBy(
      selected.flatMap((row) => row.channels),
      (row) => row.reference,
    ).map((group) => {
      const { source, model, displayName, reference } = group[0];
      return { source, model, displayName, reference, ...metrics(group, true) };
    }),
    tasks: groupBy(selected, (row) => row.task).map((group) => {
      const { task, design, workspace, target, run } = group[0];
      const status: D2cRunStatus = run.status;
      const days = group.flatMap((row) => (row.day ? [row.day] : [])).sort();
      return {
        reference: task,
        displayName: task,
        design: design.reference,
        workspace: workspace.reference,
        target: target.displayName,
        firstDay: days[0] ?? null,
        lastDay: days.at(-1) ?? null,
        lastStatus: Object.hasOwn(statusLabels, status) ? statusLabels[status] : null,
        channels: [
          ...new Set(group.flatMap((row) => row.channels.map((channel) => channel.reference))),
        ],
        ...summarize(group),
      };
    }),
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
  filter: DesignUsageFilter = {},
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
      const truncated = heads.length > runLimit;
      const empty = aggregate([], filter, truncated);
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
        attributes: ['workspaceId', 'name'],
        transaction,
        raw: true,
      });
      if (!workspaces.length) return empty;
      const allowed = await sessions.findAll({
        where: {
          sessionId: { [Op.in]: sessionIds },
          workspaceId: { [Op.in]: workspaces.map((row) => row.workspaceId!) },
        },
        attributes: ['sessionId', 'workspaceId', 'figmaUrl', 'target'],
        transaction,
        raw: true,
      });
      const workspaceGroups = new Map(
        workspaces.map((row) => [
          row.workspaceId,
          {
            reference: reference(user, 'W', row.workspaceId!),
            displayName: row.name || '未命名工作区',
          },
        ]),
      );
      const targets = new Map<string, Pick<Entry, 'design' | 'workspace' | 'target'>>();
      for (const session of allowed) {
        const design = session.figmaUrl && targetOf(session.figmaUrl);
        const workspace = workspaceGroups.get(session.workspaceId);
        if (!design || !workspace || !session.sessionId) continue;
        const platform =
          session.target === 'h5' || session.target === 'rn' ? session.target : 'unknown';
        targets.set(session.sessionId, {
          design: { reference: reference(user, 'D', design.key), displayName: design.displayName },
          workspace,
          target: {
            reference: platform,
            displayName: platform === 'unknown' ? '未知' : platform.toUpperCase(),
          },
        });
      }
      if (!targets.size) return empty;
      const rows = await runs.findAll({
        where: {
          [Op.and]: [owner],
          sessionId: { [Op.in]: [...targets.keys()] },
          runId: { [Op.in]: recent.map((row) => row.runId!) },
        },
        attributes: [
          'runId',
          'resumeFromRunId',
          'sessionId',
          'requestedUserId',
          'usage',
          'createdAt',
          'status',
        ],
        raw: true,
        transaction,
      });
      const byId = new Map(
        rows.filter((row) => sameUser(row.requestedUserId, user)).map((row) => [row.runId, row]),
      );
      const included: Run[] = [];
      for (const head of recent) {
        const run = byId.get(head.runId);
        if (!run || run.sessionId !== head.sessionId || !targets.has(head.sessionId!)) continue;
        byId.delete(head.runId);
        included.push(run);
      }
      const roots = taskRoots(included);
      const entries = included.map((run, index) => {
        const day =
          run.createdAt instanceof Date && Number.isFinite(run.createdAt.getTime())
            ? run.createdAt.toISOString().slice(0, 10)
            : null;
        const stats = run.usage?.trackingVersion === 1 ? run.usage.modelStats : null;
        const channels: Channel[] = [];
        if (Array.isArray(stats))
          for (const raw of stats) {
            const parsed = modelCountersSchema.safeParse(raw);
            if (!parsed.success) continue;
            const row = parsed.data;
            channels.push({
              ...row,
              reference: reference(user, 'C', row.source + ':' + row.model),
              displayName: (row.source === 'user' ? '个人' : '平台') + ' · ' + row.model,
            });
          }
        return {
          run,
          day,
          ...targets.get(run.sessionId!)!,
          task: reference(user, 'T', roots[index]),
          channels,
        };
      });
      return aggregate(entries, filter, truncated);
    },
  );
}
