import { readDraft } from './learning';
import type { FastifyInstance } from 'fastify';
import { QueryTypes, type Sequelize } from 'sequelize';
import { z } from 'zod';
import response from '@/common/response';
import { managedTeamIds, normalizeUserId, TeamError } from '../team/access';
import { ownedSession, SessionError } from '../session/access';
import { checkWriteRequest } from '../utils/request';
import { PUBLIC_TEAM_ID } from '../../../shared/publicTeam';
import type { RuleEntry, RuleRun, RuleStatus } from '../../../shared/ruleCenter';
import { metricKeys, metrics, readCatalog, semantic } from './catalog';
import { autoReview, reportedCandidate } from './automatic';
import { scopeKey } from './record';

const id = z.string().regex(/^[\w-]{1,64}$/);
const pair = z.object({ session: id, run: id });
const select = <T extends object>(
  db: Sequelize,
  sql: string,
  replacements: Record<string, unknown>,
) => db.query<T>(sql, { type: QueryTypes.SELECT, replacements });
function json<T>(value: T[] | string | null): T[] {
  return (typeof value === 'string' ? JSON.parse(value) : value) ?? [];
}
export function transitions(status: RuleStatus): RuleStatus[] {
  return status === 'enabled'
    ? ['disabled', 'observe']
    : status === 'observe'
      ? ['enabled', 'disabled']
      : status === 'pending'
        ? ['observe', 'disabled']
        : ['observe'];
}
type Candidate = {
  scopeKey: string;
  ruleId: string;
  status: RuleStatus;
  revision: number;
  datachange_lasttime: string;
  history: { at: string; status: RuleStatus; reason: string; automatic?: boolean }[] | null;
};
async function directory(
  db: Sequelize,
  userId: string,
  builtins: RuleEntry[],
  publicReviewer: boolean,
) {
  const teams = await select<{ teamId: string; name: string }>(
    db,
    'SELECT t.teamId,t.name FROM d2c_team t JOIN d2c_team_member m ON m.teamId=t.teamId WHERE m.userId=:userId',
    { userId },
  );
  const personal = scopeKey(null, userId);
  const names = new Map(teams.map((t) => [scopeKey(t.teamId, userId), t.name]));
  names.set(personal, '个人工作区');
  names.set(scopeKey(PUBLIC_TEAM_ID, userId), '公共空间');
  const scopes = [...names.keys()];
  const [managed, rows, counts, feedback] = await Promise.all([
    managedTeamIds(
      db,
      userId,
      teams.map((t) => t.teamId),
    ),
    select<Candidate>(db, 'SELECT * FROM d2c_rule_candidate WHERE scopeKey IN (:scopes)', {
      scopes,
    }),
    select<{
      scopeKey: string;
      ruleId: string;
      target: RuleRun['target'];
      checks: number;
      hits: number;
      latest: string;
    }>(
      db,
      'SELECT scopeKey,ruleId,target,SUM(checks) checks,SUM(hits) hits,MAX(createdAt) latest FROM d2c_rule_event WHERE scopeKey IN (:scopes) AND createdAt>=DATE_SUB(NOW(),INTERVAL 30 DAY) GROUP BY scopeKey,ruleId,target',
      { scopes },
    ),
    select<{ scopeKey: string; ruleId: string; samples: number; reports: number }>(
      db,
      `SELECT scopeKey,ruleId,COUNT(DISTINCT IF(kind='sample',runId,NULL)) samples,COUNT(DISTINCT IF(kind IN ('report','auto_report') AND createdAt>=DATE_SUB(NOW(),INTERVAL 30 DAY),runId,NULL)) reports FROM d2c_rule_feedback WHERE scopeKey IN (:scopes) GROUP BY scopeKey,ruleId`,
      { scopes },
    ),
  ]);
  const rules = structuredClone(builtins);
  for (const r of rows) {
    const k = metricKeys.find((key) => r.ruleId === 'edit-' + key);
    const soft = builtins.find(
      (b) => b.kind === 'soft' && Object.hasOwn(semantic, b.id) && r.ruleId === 'review-' + b.id,
    );
    const draft = readDraft(r.ruleId, r.history);
    const shared = r.scopeKey === 't:' + PUBLIC_TEAM_ID;
    if (shared && !publicReviewer && r.status !== 'enabled') continue;
    if ((!k && !soft && !draft) || !names.has(r.scopeKey)) continue;
    rules.push({
      id: r.ruleId,
      scope: r.scopeKey,
      scopeName: names.get(r.scopeKey),
      name: draft
        ? 'AI · ' + draft.name
        : k
          ? '编辑后复查' + metrics[k]
          : '重点复核 · ' + soft!.name,
      category: soft?.category ?? 'visual',
      kind: k ? 'hard' : 'soft',
      status: r.status,
      source: 'learned',
      revision: String(r.revision),
      updated: r.datachange_lasttime,
      canManage: shared
        ? publicReviewer
        : r.scopeKey === personal || managed.has(r.scopeKey.slice(2)),
      descriptions: draft
        ? draft.target === 'all'
          ? { h5: draft.guidance, rn: draft.guidance }
          : { [draft.target ?? 'h5']: draft.guidance }
        : {
            h5: !k
              ? '用户纠错内容与 ' +
                soft!.id +
                ' 的语义命中相关，需人工核实。' +
                soft!.descriptions.h5
              : '用户反馈涉及' +
                metrics[k] +
                '，同一节点曾测量失败，修订后通过。启用后在已有页面编辑的整页预览中，复用设计缓存复查该项。没有明确设计约束的节点跳过。',
          },
      action: draft
        ? '启用后作为适用平台生成和修改的检查建议，按最近更新取 10 条。'
        : !k
          ? '启用后在本次规则中标记需要关注的语义命中，不阻断交付。'
          : '限 H5 编辑预览，复用现有测量，不修改平台内置规则。',
      history: json(r.history).map(({ at, status, reason, automatic }) => ({
        at,
        status,
        reason,
        automatic: !!automatic,
      })),
    });
  }
  const lookup = new Map(rules.map((r) => [(r.scope ?? '') + '/' + r.id, r]));
  const find = (s: string, k: string) => lookup.get(s + '/' + k) ?? lookup.get('/' + k);
  for (const c of counts) {
    const rule = find(c.scopeKey, c.ruleId);
    if (!rule) continue;
    const stats = (rule.stats ??= { checks: 0, hits: 0, reports: 0, latest: c.latest });
    if (Object.hasOwn(rule.descriptions, c.target)) {
      rule.byTarget ??= {};
      const perTarget = (rule.byTarget[c.target] ??= { checks: 0, hits: 0, latest: c.latest });
      perTarget.checks += Number(c.checks);
      perTarget.hits += Number(c.hits);
      if (c.latest > perTarget.latest) perTarget.latest = c.latest;
    }
    stats.checks += Number(c.checks);
    stats.hits += Number(c.hits);
    if (c.latest > stats.latest) stats.latest = c.latest;
  }
  for (const c of feedback) {
    const rule = find(c.scopeKey, c.ruleId.replace(/^audit-/, ''));
    if (!rule) continue;
    rule.samples = (rule.samples ?? 0) + Number(c.samples);
    if (rule.stats) rule.stats.reports += Number(c.reports);
  }
  return rules;
}

/** Keep rule data inside the authenticated D2C plugin. */
export default async function ruleRoutes(app: FastifyInstance, options: { templateRoot: string }) {
  function reviewer(account: string) {
    const ids = app.runtimeConfig?.get<{ d2c?: { publicRuleReviewers?: unknown } }>()?.d2c
      ?.publicRuleReviewers;
    return (
      Array.isArray(ids) &&
      ids.some((id) => typeof id === 'string' && id.trim().toLowerCase() === account.toLowerCase())
    );
  }
  let catalog: Promise<RuleEntry[]> | undefined;
  app.addHook('preHandler', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!(await req.getUser())?.userId)
      return reply.code(401).send(response.error({ message: '登录失效' }));
    if (req.method === 'POST' && !checkWriteRequest(req))
      return reply.code(403).send(response.error({ message: '请从平台提交' }));
  });
  app.setErrorHandler((e, req, reply) => {
    const status =
      e instanceof z.ZodError
        ? 422
        : e instanceof SessionError || e instanceof TeamError
          ? e.statusCode
          : 503;
    return reply.code(status).send(
      response.error({
        message:
          status === 503
            ? '规则记录暂不可用'
            : status === 422
              ? '请检查规则请求参数'
              : '无法访问此记录',
      }),
    );
  });
  app.get('/rules', async (req) => {
    const userId = normalizeUserId((await req.getUser()).userId);
    const base = await (catalog ??= readCatalog(options.templateRoot).catch((e) => {
      catalog = undefined;
      throw e;
    }));
    try {
      return response.success({
        data: {
          rules: await directory(app.mysql, userId, base, reviewer(userId)),
          unavailable: false,
        },
      });
    } catch {
      return response.success({ data: { rules: base, unavailable: true } });
    }
  });
  /** 按审核事件分页，候选的当前状态不改变历史否决。 */
  app.get('/rules/rejections', async (req, reply) => {
    const account = normalizeUserId((await req.getUser()).userId);
    const { scope, before } = z
      .object({
        scope: z.string().regex(/^[pt]:[\w-]{1,64}$/),
        before: z
          .string()
          .regex(/^\d{1,20}$/)
          .optional(),
      })
      .strict()
      .parse(req.query);
    const team = scope.slice(2);
    const allowed =
      scope === 't:' + PUBLIC_TEAM_ID
        ? reviewer(account)
        : scope === scopeKey(null, account) ||
          (scope.startsWith('t:') && (await managedTeamIds(app.mysql, account, [team])).has(team));
    if (!allowed)
      return reply.code(403).send(response.error({ message: '没有该空间的规则审核权限' }));
    type Entry = {
      id: string;
      ruleId: string;
      runId: string;
      sessionId: string;
      workspaceId: string | null;
      createdAt: string;
      vote: { revision?: string; reason?: string }[] | null;
      learning: NonNullable<RuleRun['learning']>[] | null;
    };
    const records = await select<Entry>(
      app.mysql,
      `SELECT CAST(a.id AS CHAR) id,SUBSTRING(a.ruleId,7) ruleId,a.runId,a.sessionId,a.createdAt,a.evidence vote,l.evidence learning,w.workspaceId
    FROM d2c_rule_event a
    LEFT JOIN d2c_rule_event l ON l.runId=a.runId AND l.ruleId='learning' AND l.scopeKey=a.scopeKey AND l.sessionId=a.sessionId
    LEFT JOIN d2c_session s ON s.sessionId=a.sessionId AND s.deletedAt IS NULL
    LEFT JOIN d2c_workspace w ON w.workspaceId=s.workspaceId AND w.deletedAt IS NULL AND
      (CASE WHEN w.teamId IS NULL THEN CONCAT('p:',LOWER(w.createdUserId)) ELSE CONCAT('t:',w.teamId) END)=a.scopeKey
    WHERE a.scopeKey=:scope AND a.ruleId LIKE 'audit-%' AND a.hits=0 ${before ? 'AND a.id<:before' : ''}
    ORDER BY a.id DESC LIMIT 16`,
      { scope, before: before ?? null },
    );
    const items = records.slice(0, 15).map((r) => {
      const vote = json(r.vote)[0];
      const log = json(r.learning)[0];
      const prefix = r.ruleId + ' · ';
      const old = log?.audits?.find(
        (line) =>
          line.startsWith(prefix) && line.includes('AI 审核') && line.includes('待人工复核'),
      );
      return {
        ruleId: r.ruleId,
        runId: r.runId,
        createdAt: r.createdAt,
        revision: vote?.revision,
        reason:
          vote?.reason ||
          old?.slice(prefix.length).replace(/ · 保留原状态，待人工复核$/, '') ||
          '历史审核未记录具体原因',
        changes: log?.changes ?? [],
        ...(r.workspaceId ? { workspaceId: r.workspaceId, sessionId: r.sessionId } : {}),
      };
    });
    return response.success({ data: { items, next: records.length > 15 ? records[14].id : null } });
  });
  async function readRun(userId: string, params: unknown) {
    const { session, run } = pair.parse(params);
    const { workspace } = await ownedSession(app.mysql, userId, session, undefined, 'read');
    const scope = scopeKey(workspace.teamId, workspace.createdUserId!);
    const args = { scope, run, session };
    const rows = await select<
      Pick<RuleRun, 'resource' | 'target'> & {
        evidence: RuleRun['events'] | null;
        ruleId: string;
        checks: number;
        hits: number;
      }
    >(
      app.mysql,
      'SELECT resource,target,ruleId,evidence,checks,hits FROM d2c_rule_event WHERE sessionId=:session AND runId=:run AND scopeKey=:scope',
      args,
    );
    return { rows, args };
  }
  app.get('/rules/:session/:run', async (req) => {
    const userId = normalizeUserId((await req.getUser()).userId);
    const { rows, args } = await readRun(userId, req.params);
    const reported = await select<{ ruleId: string }>(
      app.mysql,
      "SELECT ruleId FROM d2c_rule_feedback WHERE runId=:run AND scopeKey=:scope AND userId=:userId AND kind='report'",
      { ...args, userId },
    );
    return response.success({
      data: rows.length
        ? {
            resource: rows[0].resource,
            target: rows[0].target,
            learning: json(rows.find((r) => r.ruleId === 'learning')?.evidence ?? null)[0],
            counts: Object.fromEntries(
              rows
                .filter((r) => r.ruleId !== 'learning')
                .map((r) => [r.ruleId, { checks: Number(r.checks), hits: Number(r.hits) }]),
            ),
            events: rows
              .filter((r) => r.ruleId !== 'learning')
              .flatMap((r) => json(r.evidence))
              .map((event: RuleRun['events'][number] & { fileDigest?: string }) => {
                const { fileDigest, ...e } = event;
                return e;
              }),
            reported: reported.map((r) => r.ruleId),
          }
        : null,
    });
  });
  app.post('/rules/:session/:run/report', async (req, reply) => {
    const userId = normalizeUserId((await req.getUser()).userId);
    const { rows, args } = await readRun(userId, req.params);
    const rule = id.parse((req.body as { rule?: string })?.rule);
    if (
      !rows.some(
        (r) =>
          r.ruleId === rule &&
          json(r.evidence).some((e) => ['warning', 'failed', 'hit', 'applied'].includes(e.result)),
      )
    )
      return reply.code(409).send(response.error({ message: '未找到对应命中' }));
    await app.mysql.query(
      "INSERT INTO d2c_rule_feedback(scopeKey,ruleId,runId,userId,kind) VALUES(:scope,:rule,:run,:userId,'report') ON DUPLICATE KEY UPDATE ruleId=VALUES(ruleId)",
      { replacements: { ...args, userId, rule } },
    );
    const candidate = reportedCandidate(rule, rows);
    if (candidate) await autoReview(app.mysql, args.scope, candidate);
    return response.success({ data: true });
  });
  app.post('/rules/review', async (req, reply) => {
    const userId = normalizeUserId((await req.getUser()).userId);
    const body = z
      .object({
        scope: z.string().regex(/^[pt]:[\w-]{1,64}$/),
        rule: id,
        revision: z.number().int().positive(),
        status: z.enum(['observe', 'enabled', 'disabled']),
        reason: z.string().trim().min(1).max(120),
        rejectedRunId: id.optional(),
      })
      .strict()
      .parse(req.body);
    const team = body.scope.slice(2);
    const ok = await app.mysql.transaction(async (transaction) => {
      if (
        body.scope === 't:' + PUBLIC_TEAM_ID
          ? !reviewer(userId)
          : body.scope !== scopeKey(null, userId) &&
            (!body.scope.startsWith('t:') ||
              !(await managedTeamIds(app.mysql, userId, [team], transaction)).has(team))
      )
        throw new TeamError(403, 'FORBIDDEN', '无权审核');
      const where = 'scopeKey=:scope AND ruleId=:rule AND revision=:revision';
      const [row] = await app.mysql.query<Candidate>(
        'SELECT * FROM d2c_rule_candidate WHERE ' + where + ' FOR UPDATE',
        { type: QueryTypes.SELECT, transaction, replacements: body },
      );
      if (!row) return false;
      // 仅允许当前版本的真实否决记录越过待审核到启用的限制。
      if (body.rejectedRunId) {
        if (
          !(
            (row.status === 'pending' &&
              (body.status === 'observe' || body.status === 'enabled')) ||
            (row.status === 'observe' && body.status === 'enabled')
          )
        )
          return false;
        const [vote] = await app.mysql.query<{ runId: string }>(
          `SELECT runId FROM d2c_rule_event WHERE scopeKey=:scope AND ruleId=:auditId AND runId=:rejectedRunId AND hits=0
          AND JSON_UNQUOTE(JSON_EXTRACT(evidence,'$[0].revision'))=:auditRevision LIMIT 1`,
          {
            type: QueryTypes.SELECT,
            transaction,
            replacements: {
              ...body,
              auditId: 'audit-' + body.rule,
              auditRevision: String(body.revision),
            },
          },
        );
        if (!vote) return false;
      } else if (!transitions(row.status).includes(body.status)) return false;
      const history = [
        ...json(row.history),
        {
          at: new Date().toISOString(),
          status: body.status,
          reason: body.reason,
          ...(body.rejectedRunId ? { rejectedRunId: body.rejectedRunId } : {}),
          userId,
        },
      ];
      await app.mysql.query(
        'UPDATE d2c_rule_candidate SET status=:status,revision=revision+1,history=:history WHERE ' +
          where,
        { transaction, replacements: { ...body, history: JSON.stringify(history) } },
      );
      return true;
    });
    return ok
      ? response.success({ data: true })
      : reply.code(409).send(response.error({ message: '规则状态已变化，请刷新' }));
  });
}
