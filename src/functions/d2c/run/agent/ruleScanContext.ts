import { createHash } from 'node:crypto';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import type { HistoryArchive } from './archive';
import { contextEvidence } from './contextEvidence';
import { estimateTokens } from './tokens';

/** 先交付完整批次。后续仅在扫描工作集超过预算时外置旧大页，回查本身始终返回正文。 */
export function createRuleScanContext(archive: HistoryArchive) {
  const saved = new Set<string>();
  return async (
    messages: BaseMessage[],
    start: number,
    safe: Set<number>,
    pinned: Set<BaseMessage>,
    signal: AbortSignal,
  ) => {
    const view = [...messages];
    let last = messages.length - 1;
    while (last >= start) {
      const message = messages[last];
      if (AIMessage.isInstance(message) && message.tool_calls?.length) break;
      last--;
    }
    // safe 来自原始图上的连续唯一配对。任何断点后的消息都不能作为已消费证明。
    if (!safe.has(last)) return view;
    // 优先复用仍在本次窗口内的相同完整页，不为纯重复读取增加归档 IO。
    const visible = new Set<string>();
    let remaining = 16000;
    for (let index = last; index >= start; index--) {
      const request = messages[index];
      if (
        !AIMessage.isInstance(request) ||
        !request.tool_calls?.length ||
        request.invalid_tool_calls?.length
      )
        continue;
      const end = index + 1 + request.tool_calls.length;
      if (!safe.has(index) || !safe.has(end) || (index !== last && pinned.has(request))) continue;
      const results = messages.slice(index + 1, end);
      if (
        results.some(
          (m) =>
            !ToolMessage.isInstance(m) ||
            m.status === 'error' ||
            m.artifact != null ||
            typeof m.content !== 'string',
        )
      )
        continue;
      const calls = new Map(request.tool_calls.map((call) => [call.id, call]));
      for (const [n, result] of results.entries()) {
        if (!ToolMessage.isInstance(result) || typeof result.content !== 'string') continue;
        const call = calls.get(result.tool_call_id);
        if (!call || !['read_file', 'figma'].includes(call.name)) continue;
        const tokens = estimateTokens(result.content);
        // 中小页也计入工作预算。只有能抵消引用开销且确有净收益的旧页才写归档。
        remaining -= tokens;
        if (tokens < 384) continue;
        const digest = createHash('sha256').update(result.content).digest('hex');
        // 实际回执逐字一致时，默认页长和显式页长交由通用读取视图折叠，避免重复归档。
        const identity = JSON.stringify(
          call.name === 'read_file'
            ? [
                call.name,
                call.args.path,
                call.args.resource === true,
                call.args.view ?? 'full',
                digest,
              ]
            : [call.name, call.args, digest],
        );
        if (result.content.length >= 1024 && visible.has(identity)) {
          remaining += tokens;
          continue;
        }
        if (index === last || remaining >= 0) {
          visible.add(identity);
          continue;
        }
        const evidence = contextEvidence(call.name, call.args, result.content);
        if (!evidence) continue;
        const archivePath = `/history/scan_${digest}.json`;
        const content = JSON.stringify({
          type: 'scan_evidence_reference',
          ...evidence,
          archivePath,
          characters: result.content.length,
          message:
            '已返回过的原始回执，规则仍适用。用 read_file(resource=false) 从 archivePath 的 offset=0 按 nextOffset 回查，或按原参数定点补读。此索引不代表已判断、已覆盖或通过。',
        });
        if (estimateTokens(content) + 128 >= tokens) continue;
        signal.throwIfAborted();
        archive.assertHealthy();
        if (!saved.has(archivePath)) {
          const cached = await archive.load(archivePath);
          if (cached === undefined) await archive.save(archivePath, result.content);
          else if (cached !== result.content) throw new Error('DEEP_ARCHIVE_INVALID');
          saved.add(archivePath);
        }
        signal.throwIfAborted();
        archive.assertHealthy();
        // 不展开消息实例。lc_kwargs 会把旧正文再次带入 toDict 和预算统计。
        view[index + 1 + n] = new ToolMessage({
          content,
          id: result.id,
          name: result.name,
          tool_call_id: result.tool_call_id,
          status: result.status,
          metadata: result.metadata,
          additional_kwargs: result.additional_kwargs,
          response_metadata: result.response_metadata,
        });
      }
    }
    return view;
  };
}
