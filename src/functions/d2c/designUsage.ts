import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import responseData from '@/common/response';
import type { DesignUsageReport, DesignUsageTotals } from '@/shared/designUsage';
import { readDesignUsage } from './session/designUsage';

/** 双引号转义并防范前导空白、控制字符和电子表格公式。 */
function csvCell(value: string | number | null) {
  const text = String(value ?? '未知').replace(/[\u0000-\u001f\u007f]/g, ' ');
  const prefix = /^[\s\p{Cf}]*[=+@\-＝＋＠－]/u.test(text) ? "'" : '';
  return '"' + prefix + text.replace(/"/g, '""') + '"';
}

/** 逐列白名单，排除会话、账号、文件标识、显示名、URL 和全部模型私有数据。 */
export function designUsageCsv(report: DesignUsageReport) {
  const columns = [
    '设计稿代号',
    '会话数',
    '任务数',
    '轮次数',
    '已报输入 Token',
    '已报输出 Token',
    '已报缓存输入 Token',
    '缓存命中率',
    '用量上报',
    '统计范围',
  ];
  function values(reference: string, row: DesignUsageTotals) {
    return [
      reference,
      row.sessionCount,
      row.taskCount,
      row.runCount,
      row.inputTokens,
      row.outputTokens,
      row.cacheInputTokens,
      row.cacheHitRate === null ? null : (row.cacheHitRate * 100).toFixed(2) + '%',
      row.complete
        ? '完整'
        : row.inputTokens === null && row.outputTokens === null
          ? '未知'
          : '部分',
      report.truncated ? '本人最近 ' + report.runLimit + ' 轮内可见设计稿' : '本人可见设计稿',
    ];
  }
  const lines = [
    columns,
    ...report.rows.map((row) => values(row.reference, row)),
    values('合计', report.totals),
  ];
  return '\uFEFF' + lines.map((line) => line.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

/** 查询与下载均以服务端当前登录身份重新鉴权，不接受客户端指定用户或会话。 */
export default async function designUsageRoutes(app: FastifyInstance) {
  app.get('/design-usage', { config: { privatePayload: true } }, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    try {
      const user = await request.getUser();
      if (!user?.userId) return reply.code(401).send(responseData.error({ message: '登录失效' }));
      const query = z
        .object({ format: z.literal('csv').optional() })
        .strict()
        .safeParse(request.query);
      if (!query.success)
        return reply.code(422).send(responseData.error({ message: '查询参数无效' }));
      const report = await readDesignUsage(app.mysql, user.userId);
      if (query.data.format === 'csv') {
        return reply
          .header('Content-Disposition', 'attachment; filename="design-usage.csv"')
          .header('X-Content-Type-Options', 'nosniff')
          .type('text/csv; charset=utf-8')
          .send(designUsageCsv(report));
      }
      return responseData.success({ data: report });
    } catch {
      return reply
        .code(503)
        .send(responseData.error({ message: '暂时无法读取设计稿用量，请重试' }));
    }
  });
}
