import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import responseData from '@/common/response';
import {
  usageViews,
  type DesignUsageMetrics,
  type DesignUsageReport,
  type DesignUsageTotals,
  type DesignUsageView,
} from '@/shared/designUsage';
import { readDesignUsage } from './session/designUsage';

/** 双引号转义并防范前导空白、控制字符和电子表格公式。 */
function csvCell(value: string | number | null) {
  const text = String(value ?? '未知').replace(/[\u0000-\u001f\u007f]/g, ' ');
  const prefix = /^[\s\p{Cf}]*[=+@\-＝＋＠－]/u.test(text) ? "'" : '';
  return '"' + prefix + text.replace(/"/g, '""') + '"';
}

const date = z.iso.date();
const querySchema = z
  .object({
    from: date.optional(),
    to: date.optional(),
    group: z
      .union([
        date,
        z.enum(['h5', 'rn', 'unknown', 'undated']),
        z.string().regex(/^[DWC]-[a-f0-9]{12}$/),
      ])
      .optional(),
    format: z.literal('csv').optional(),
    view: z.enum(usageViews).optional(),
  })
  .strict()
  .refine(
    ({ from, to, view, format }) => (!from || !to || from <= to) && (!view || format === 'csv'),
  );

/** 逐列白名单，导出当前维度，名称、模型、原始标识和链接不写入文件。 */
export function designUsageCsv(report: DesignUsageReport, view: DesignUsageView = 'rows') {
  const { from, to, group } = report.filter;
  const scope = [
    report.truncated ? '本人最近 ' + report.runLimit + ' 轮内可见设计稿' : '本人可见设计稿',
    from && '自 ' + from + ' UTC',
    to && '至 ' + to + ' UTC',
    group && '分组 ' + group,
    group?.startsWith('C-') && '包含该渠道的整轮用量',
  ]
    .filter(Boolean)
    .join(' · ');
  const common = [
    '成功请求',
    '失败请求',
    '请求成功率',
    '平均首包毫秒',
    '首包样本数',
    '已报缓存输入 Token',
    '缓存命中率',
    '统计范围',
  ];
  const rate = (value: number | null) => (value === null ? null : (value * 100).toFixed(2) + '%');
  function metrics(row: DesignUsageMetrics) {
    return [
      row.completedRequests,
      row.failedRequests,
      rate(row.successRate),
      row.averageFirstChunkMs,
      row.firstChunkSamples,
      row.cacheInputTokens,
      rate(row.cacheHitRate),
      scope,
    ];
  }
  function values(row: DesignUsageTotals) {
    return [
      row.sessionCount,
      row.taskCount,
      row.runCount,
      row.inputTokens,
      row.outputTokens,
      row.complete
        ? '完整'
        : row.inputTokens === null && row.outputTokens === null
          ? '未知'
          : '部分',
      ...metrics(row),
    ];
  }
  const counts = [
    '会话数',
    '任务数',
    '轮次数',
    '已报输入 Token',
    '已报输出 Token',
    '用量上报',
    ...common,
  ];
  const lines: (string | number | null)[][] = [];
  if (view === 'channels') {
    lines.push(['渠道代号', '来源', ...common]);
    for (const row of report.channels) {
      lines.push([row.reference, row.source === 'user' ? '个人' : '平台', ...metrics(row)]);
    }
  } else if (view === 'tasks') {
    lines.push([
      '任务代号',
      '起始日 UTC',
      '最后日 UTC',
      '范围内最近一轮状态',
      '设计稿代号',
      '工作区代号',
      '目标',
      '渠道代号',
      ...counts,
    ]);
    for (const row of report.tasks) {
      lines.push([
        row.reference,
        row.firstDay,
        row.lastDay,
        row.lastStatus,
        row.design,
        row.workspace,
        row.target,
        row.channels.join(' ') || null,
        ...values(row),
      ]);
    }
    lines.push(['合计', '', '', '', '', '', '', '', ...values(report.totals)]);
  } else {
    const title = {
      rows: '设计稿代号',
      daily: '日期 UTC',
      workspaces: '工作区代号',
      targets: '目标',
    }[view];
    lines.push([title, ...counts]);
    for (const row of report[view]) {
      lines.push([
        row.reference === 'undated' || row.reference === 'unknown' ? null : row.reference,
        ...values(row),
      ]);
    }
    lines.push(['合计', ...values(report.totals)]);
  }
  return '\uFEFF' + lines.map((line) => line.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

/** 查询与下载均以服务端当前登录身份重新鉴权，不接受客户端指定用户或会话。 */
export default async function designUsageRoutes(app: FastifyInstance) {
  app.get('/design-usage', { config: { privatePayload: true } }, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    try {
      const user = await request.getUser();
      if (!user?.userId) return reply.code(401).send(responseData.error({ message: '登录失效' }));
      const query = querySchema.safeParse(request.query);
      if (!query.success)
        return reply.code(422).send(responseData.error({ message: '查询参数无效' }));
      const { format, view, ...filter } = query.data;
      const report = await readDesignUsage(app.mysql, user.userId, filter);
      if (format === 'csv') {
        return reply
          .header('Content-Disposition', 'attachment; filename="design-usage.csv"')
          .header('X-Content-Type-Options', 'nosniff')
          .type('text/csv; charset=utf-8')
          .send(designUsageCsv(report, view));
      }
      return responseData.success({ data: report });
    } catch {
      return reply
        .code(503)
        .send(responseData.error({ message: '暂时无法读取设计稿用量，请重试' }));
    }
  });
}
