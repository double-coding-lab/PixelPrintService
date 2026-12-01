import { safeText, pause } from './http.mjs';
const terminal = new Set(['succeeded', 'failed', 'cancelled', 'interrupted', 'waiting_input']);

/** 只展示平台白名单事件中的可读字段，保留失败编号，不展开工具参数与源码正文。 */
export function describe(entry) {
  const d = entry.data || {};
  if (entry.kind === 'message') return `${d.role === 'user' ? '你' : '助手'}：${d.text || ''}`;
  if (entry.kind === 'user_question') return `需要回答：${d.question || ''}`;
  if (entry.kind === 'run_status')
    return `执行状态：${d.status || ''}${d.failure?.message ? `；${d.failure.message}` : ''}${d.failure?.errorId ? `；排查编号 ${d.failure.errorId}` : ''}`;
  if (entry.kind === 'tool_call' || entry.kind === 'tool_result')
    return `工具 ${d.name || ''}：${d.status || entry.kind}${d.feedback?.message ? `；${d.feedback.message}` : ''}`;
  if (entry.kind === 'stage') return `阶段：${d.stage || d.name || d.action || d.status || ''}`;
  if (entry.kind === 'file_changed') return `文件更新：${d.path || ''}`;
  return '';
}

/** 从可信时间线按序补读，SSE只负责增量通知；失败重连沿用游标。 */
export async function watchProgress(
  client,
  id,
  { after = 0, runId, signal, emit, follow = true, timeoutMs = 10800000 },
) {
  const started = Date.now();
  let cursor = after;
  let retries = 0;
  let lastStatus;
  const readProgress = async (route) => {
    let attempt = 0;
    for (;;) {
      try {
        return await client.data(route);
      } catch (error) {
        if (
          !follow ||
          !error.retryable ||
          ++attempt > 10 ||
          signal?.aborted ||
          Date.now() - started >= timeoutMs
        )
          throw error;
        emit('connection', { message: '平台暂不可用，正在补读进度', nextSeq: cursor });
        await pause(Math.min(attempt * 1000, 10000), signal);
      }
    }
  };
  const consume = (entry) => {
    if (
      !Number.isSafeInteger(entry.seq) ||
      entry.seq <= cursor ||
      (entry.sessionId && entry.sessionId !== id)
    )
      return;
    cursor = entry.seq;
    const text = describe(entry);
    if (text)
      emit('event', { seq: entry.seq, kind: entry.kind, runId: entry.runId, text: safeText(text) });
    if (entry.kind === 'run_status' && (!runId || entry.runId === runId))
      lastStatus = entry.data?.status;
  };
  for (;;) {
    signal?.throwIfAborted();
    if (Date.now() - started >= timeoutMs)
      throw new Error('本地等待已超时，平台任务继续；可用 progress --watch 重新连接');
    const page = await readProgress(
      `/api/d2c/sessions/${encodeURIComponent(id)}/timeline?afterSeq=${cursor}&limit=100`,
    );
    if (!Array.isArray(page?.entries)) throw new Error('平台时间线格式无效');
    const previous = cursor;
    for (const entry of page.entries) consume(entry);
    if (page.hasMore) {
      if (cursor === previous) throw new Error('平台时间线游标没有前进');
      continue;
    }
    const session = await readProgress(`/api/d2c/sessions/${encodeURIComponent(id)}`);
    const status =
      runId && session.activeRunId !== runId ? lastStatus : session.activeRunStatus || lastStatus;
    if (session.activeRunId && (!runId || session.activeRunId === runId)) lastStatus = status;
    if (!follow || terminal.has(status)) {
      emit('progress', {
        sessionId: id,
        runId: runId || session.activeRunId,
        status: status || 'idle',
        nextSeq: cursor,
        pendingQuestion: session.pendingQuestion || null,
      });
      return { sessionId: id, status: status || 'idle', nextSeq: cursor };
    }
    // An idle session is readable without starting an execution.
    if (!session.activeRunId && !runId && !lastStatus) {
      emit('progress', { sessionId: id, status: 'idle', nextSeq: cursor });
      return { sessionId: id, status: 'idle', nextSeq: cursor };
    }
    // 轮次可能在时间线查询后完成；只有补读到终态才结束等待。
    if (!session.activeRunId && lastStatus && !terminal.has(lastStatus)) {
      await pause(100, signal);
      continue;
    }
    try {
      const remaining = timeoutMs - (Date.now() - started);
      const streamCursor = cursor;
      const { response } = await client.response(
        `/api/d2c/sessions/${encodeURIComponent(id)}/events?afterSeq=${cursor}`,
        { accept: 'text/event-stream', timeoutMs: Math.min(65000, remaining) },
      );
      if ([401, 403, 404].includes(response.status)) {
        await response.body?.cancel();
        const error = new Error(`无权读取会话进度或会话已不存在（HTTP ${response.status}）`);
        error.retryable = false;
        throw error;
      }
      if (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream')) {
        await response.body?.cancel();
        throw new Error('实时进度暂不可用');
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        for (;;) {
          signal?.throwIfAborted();
          const { value, done } = await reader.read();
          if (done) break;
          buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');
          if (buffer.length > 2 * 1024 * 1024) throw new Error('实时事件超过读取上限');
          let boundary;
          while ((boundary = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const event = frame
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trimStart())
              .join('\n');
            if (!event) continue;
            const entry = JSON.parse(event);
            if (entry.reason === 'TIMELINE_UNAVAILABLE') throw new Error('实时进度暂不可用');
            consume(entry);
            if (terminal.has(lastStatus)) break;
          }
          if (terminal.has(lastStatus)) break;
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      retries = 0;
      if (cursor === streamCursor) await pause(1000, signal);
    } catch (error) {
      if (signal?.aborted || error.retryable === false || /登录已失效/.test(error.message))
        throw error;
      retries++;
      emit('connection', { message: '进度连接已断开，正在从已接收游标补读', nextSeq: cursor });
      await pause(Math.min(1000 * retries, 10000), signal);
    }
  }
}
