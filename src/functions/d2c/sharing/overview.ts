import { literal } from 'sequelize';

/** 主对话只需要子任务入口；长正文和思考在打开对应子 Agent 后按原接口读取。 */
export function publicOverviewPayload() {
  return literal(`CASE
    WHEN \`kind\` = 'stage' AND JSON_UNQUOTE(JSON_EXTRACT(\`displayPayload\`, '$.stage')) = 'subagent'
    THEN JSON_REMOVE(\`displayPayload\`, '$.message', '$.reasoning')
    ELSE \`displayPayload\`
  END`);
}

/** 列表读取模式；省略时保留各入口原有的完整投影。 */
export type TimelineView = 'full' | 'summary';

/** 在数据库层只选择思考标识及子任务入口，避免大 JSON 进入应用进程。 */
export function timelineSummaryPayload() {
  return literal(`CASE
    WHEN \`kind\` = 'reasoning_delta'
    THEN JSON_OBJECT(
      'streamId', JSON_EXTRACT(\`displayPayload\`, '$.streamId'),
      'status', JSON_EXTRACT(\`displayPayload\`, '$.status'),
      'detailSeq', \`seq\`)
    WHEN \`kind\` = 'stage' AND JSON_UNQUOTE(JSON_EXTRACT(\`displayPayload\`, '$.stage')) = 'subagent'
    THEN JSON_OBJECT(
      'stage', 'subagent',
      'agentId', JSON_EXTRACT(\`displayPayload\`, '$.agentId'),
      'role', JSON_EXTRACT(\`displayPayload\`, '$.role'),
      'status', JSON_EXTRACT(\`displayPayload\`, '$.status'))
    ELSE \`displayPayload\`
  END`);
}
