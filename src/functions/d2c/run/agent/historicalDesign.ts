import { createHash } from 'node:crypto';
import {
  AIMessage,
  AIMessageChunk,
  HumanMessage,
  ToolMessage,
  ToolMessageChunk,
  type BaseMessage,
} from '@langchain/core/messages';
import type { HistoryArchive } from './archive';
import { estimateTokens } from './tokens';
import { readToolFeedback } from '../toolFeedback';

/** Archive only completed, read-only node lookups before a unique trusted user boundary. */
export function createHistoricalDesignView(archive: HistoryArchive, budget: number) {
  const saved = new Set<string>();
  return async (messages: BaseMessage[], admissionId?: string, start = 0) => {
    const boundaries = messages.flatMap((message, index) =>
      admissionId && HumanMessage.isInstance(message) && message.id === admissionId ? [index] : [],
    );
    if (boundaries.length !== 1 || boundaries[0] <= start) return messages;
    const boundary = boundaries[0];
    const calls = new Map<string, number>();
    const results = new Map<string, number>();
    for (const message of messages) {
      if (AIMessage.isInstance(message))
        for (const call of message.tool_calls ?? [])
          if (call.id) calls.set(call.id, (calls.get(call.id) ?? 0) + 1);
      if (ToolMessage.isInstance(message))
        results.set(message.tool_call_id, (results.get(message.tool_call_id) ?? 0) + 1);
    }
    const view = [...messages];
    for (let index = start; index < boundary; index++) {
      const request = messages[index];
      if (!AIMessage.isInstance(request) || AIMessageChunk.isInstance(request)) continue;
      for (const call of request.tool_calls ?? []) {
        if (
          !call.id ||
          calls.get(call.id) !== 1 ||
          results.get(call.id) !== 1 ||
          call.name !== 'figma' ||
          call.args.command !== 'inspect-node' ||
          typeof call.args.nodeId !== 'string' ||
          !call.args.nodeId
        )
          continue;
        let next = index + 1;
        while (next < boundary && ToolMessage.isInstance(messages[next])) {
          if ((messages[next] as ToolMessage).tool_call_id === call.id) break;
          next++;
        }
        const result = messages[next];
        if (
          next >= boundary ||
          !ToolMessage.isInstance(result) ||
          ToolMessageChunk.isInstance(result) ||
          result.tool_call_id !== call.id ||
          result.status === 'error' ||
          (result.name && result.name !== call.name) ||
          typeof result.content !== 'string' ||
          readToolFeedback(result.content)
        )
          continue;
        let payload;
        try {
          payload = JSON.parse(result.content);
        } catch {
          continue;
        }
        if (
          payload?.ok !== true ||
          payload.success === false ||
          (payload.error !== undefined && payload.error !== null) ||
          (payload.warnings !== undefined &&
            (!Array.isArray(payload.warnings) || payload.warnings.length > 0)) ||
          !payload.data ||
          typeof payload.data !== 'object' ||
          !Array.isArray(payload.data.nodes) ||
          !payload.data.nodes.length ||
          !payload.data.nodes.every(
            (node: unknown) =>
              node !== null &&
              typeof node === 'object' &&
              !Array.isArray(node) &&
              'attributes' in node &&
              node.attributes !== null &&
              typeof node.attributes === 'object' &&
              !Array.isArray(node.attributes) &&
              'childIds' in node &&
              Array.isArray(node.childIds) &&
              node.childIds.every((id: unknown) => typeof id === 'string'),
          ) ||
          estimateTokens(result.content) <= Math.max(128, Math.min(2048, budget * 0.1))
        )
          continue;
        const original = JSON.stringify({ request: request.toDict(), result: result.toDict() });
        if (Buffer.byteLength(original) > 8 * 1024 * 1024) continue;
        const sha256 = createHash('sha256').update(original).digest('hex');
        const archivePath = `/history/design_${sha256}.json`;
        const reference = JSON.stringify({
          type: 'historical_design_reference',
          tool: call.name,
          command: call.args.command,
          nodeId: call.args.nodeId,
          ...(typeof call.args.fileKey === 'string' ? { fileKey: call.args.fileKey } : {}),
          archivePath,
          sha256,
          characters: original.length,
          message:
            '上一轮已成功读取的设计节点完整原文按历史版本保存。原稿约束继续适用；需要核对该节点或其细节时，用read_file(resource=false)按archivePath和nextOffset完整回读。此引用不表示设计已更新、视觉已通过或需要重新切图；本轮新读取仍提供原文。',
        });
        if (estimateTokens(reference) + 128 >= estimateTokens(result.content)) continue;
        archive.assertHealthy();
        if (!saved.has(archivePath)) {
          const cached = await archive.load(archivePath);
          if (cached === undefined) await archive.save(archivePath, original);
          else if (cached !== original) throw new Error('DEEP_ARCHIVE_INVALID');
          saved.add(archivePath);
        }
        archive.assertHealthy();
        view[next] = new ToolMessage({
          content: reference,
          id: result.id,
          name: result.name,
          tool_call_id: result.tool_call_id,
          status: result.status,
          artifact: result.artifact,
          metadata: result.metadata,
          additional_kwargs: result.additional_kwargs,
          response_metadata: result.response_metadata,
        });
      }
    }
    return view;
  };
}
