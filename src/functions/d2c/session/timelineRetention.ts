import { QueryTypes, type Sequelize, type Transaction } from 'sequelize';

const batchSize = 64;
const tools = "kind IN ('tool_call', 'tool_result')";
const stage = "JSON_UNQUOTE(JSON_EXTRACT(displayPayload, '$.stage'))";
const status = "JSON_UNQUOTE(JSON_EXTRACT(displayPayload, '$.status'))";
const processStage = `kind = 'stage' AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(displayPayload, '$.action')), '') <> 'message_queue'`;
const childTool = `${processStage} AND ${stage} = 'subagent'
  AND ${status} IN ('tool_started', 'tool_completed', 'tool_feedback', 'tool_failed')`;

/** JSON null、对象和空串都不是有效调用 ID，继续尝试下一处旧格式字段。 */
function jsonCallId(column: 'sdkItem' | 'displayPayload') {
  const value = `JSON_EXTRACT(${column}, '$.callId')`;
  return `CASE WHEN JSON_TYPE(${value}) = 'STRING' THEN NULLIF(JSON_UNQUOTE(${value}), '') END`;
}

// 兼容只有 SDK callId 的旧行。子 Agent 的展示调用使用独立命名空间。
// JSON 数组保留各段边界；投影为字符串，避免驱动自动解析 JSON。
const callId = `COALESCE(NULLIF(toolCallId, ''), ${jsonCallId('sdkItem')}, ${jsonCallId('displayPayload')})`;
const pairKey = `CASE
  WHEN ${tools} AND ${callId} IS NOT NULL THEN CAST(JSON_ARRAY('tool', ${callId}) AS CHAR)
  WHEN ${childTool} AND ${jsonCallId('displayPayload')} IS NOT NULL THEN CAST(JSON_ARRAY('child',
    JSON_UNQUOTE(JSON_EXTRACT(displayPayload, '$.agentId')),
    JSON_UNQUOTE(JSON_EXTRACT(displayPayload, '$.callId'))) AS CHAR)
  END`;

const scope = 'sessionId = $sessionId AND runId = $runId';
const steps = `FROM d2c_timeline t WHERE ${scope} AND (
  ${tools} OR kind IN ('log', 'tool_log', 'model_status', 'reasoning_delta') OR
  (${processStage} AND ${stage} IN ('slices', 'subagent'))
)`;
// 中断或崩溃时可能只有累计快照。保留最后可见正文及其原始展示语义；
// 同流有正式回复、后续快照或废弃标记时，才回收相应的 text_delta。
const deltas = `FROM d2c_timeline t WHERE ${scope} AND kind = 'text_delta' AND (
    ${status} = 'discarded' OR
    t.seq NOT IN (
      SELECT MAX(s.seq) FROM d2c_timeline s WHERE s.sessionId = $sessionId AND s.runId = $runId
        AND s.kind = 'text_delta' AND s.seq IS NOT NULL
      GROUP BY JSON_UNQUOTE(JSON_EXTRACT(s.displayPayload, '$.streamId'))) OR
    JSON_UNQUOTE(JSON_EXTRACT(t.displayPayload, '$.streamId')) IN (
      SELECT JSON_UNQUOTE(JSON_EXTRACT(m.displayPayload, '$.streamId')) FROM d2c_timeline m
      WHERE m.sessionId = $sessionId AND m.runId = $runId AND m.kind = 'message'
        AND JSON_UNQUOTE(JSON_EXTRACT(m.displayPayload, '$.role')) = 'assistant')
)`;

/**
 * 调用方在同一事务内锁定会话、Run 并确认终态、72 小时到期及无活动任务。
 * 按原序号选小批候选，工具配对可跨批边界，于同次 DELETE 一并移除。
 * 不读取正文、重排 seq 或修改 timelineSeq。返回 true 表示本轮已无可回收事件。
 */
export async function cleanupExpiredTimelineBatch(
  mysql: Sequelize,
  sessionId: string,
  runId: string,
  transaction: Transaction,
): Promise<boolean> {
  const options = { bind: { sessionId, runId }, transaction };
  // 先回收高频诊断。最后再按流归组，避免每批对几千条推理和子任务事件重复做聚合。
  const rows = await mysql.query<{ id: string; pairKey: string | null }>(
    `SELECT CAST(t.id AS CHAR) AS id, ${pairKey} AS pairKey ${steps} ORDER BY t.seq LIMIT ${batchSize + 1}`,
    { ...options, type: QueryTypes.SELECT },
  );
  if (rows.length <= batchSize) {
    rows.push(
      ...(await mysql.query<{ id: string; pairKey: null }>(
        `SELECT CAST(t.id AS CHAR) AS id, NULL AS pairKey ${deltas} ORDER BY t.seq LIMIT ${batchSize + 1 - rows.length}`,
        { ...options, type: QueryTypes.SELECT },
      )),
    );
  }
  if (!rows.length) return true;
  const batch = rows.slice(0, batchSize);
  const pairs = [...new Set(batch.flatMap((row) => (row.pairKey === null ? [] : [row.pairKey])))];
  /** SQL 仅拼接固定前缀和序号；历史 callId、JSON 内容和行号全部作为独立驱动参数。 */
  function parameters(prefix: 'id' | 'pair', values: string[]) {
    const bind: Record<string, string> = { sessionId, runId };
    const list = values
      .map((value, index) => {
        const name = prefix + index;
        bind[name] = value;
        return prefix === 'id' ? `CAST($${name} AS UNSIGNED)` : '$' + name;
      })
      .join(', ');
    return { list, bind };
  }
  const selected = new Set(batch.map((row) => row.id));
  if (pairs.length) {
    // 普通查询查齐跨页配对，实际 DELETE 只按主键锁定本批，避免锁住整轮历史。
    const keys = parameters('pair', pairs);
    const paired = await mysql.query<{ id: string }>(
      `SELECT CAST(id AS CHAR) AS id FROM d2c_timeline WHERE ${scope}
        AND kind IN ('tool_call', 'tool_result', 'stage') AND (${pairKey}) IN (${keys.list})`,
      { transaction, bind: keys.bind, type: QueryTypes.SELECT },
    );
    for (const row of paired) selected.add(row.id);
  }
  const ids = parameters('id', [...selected]);
  await mysql.query(`DELETE FROM d2c_timeline WHERE ${scope} AND id IN (${ids.list})`, {
    transaction,
    bind: ids.bind,
    type: QueryTypes.DELETE,
  });
  if (rows.length <= batchSize) return true;
  if (!selected.has(rows[batchSize].id)) return false;
  // 第 65 行也可能是已随首批删除的结果；按事务内实际剩余项报告完成。
  for (const query of [steps, deltas]) {
    if (
      (await mysql.query(`SELECT 1 ${query} LIMIT 1`, { ...options, type: QueryTypes.SELECT }))
        .length
    )
      return false;
  }
  return true;
}
