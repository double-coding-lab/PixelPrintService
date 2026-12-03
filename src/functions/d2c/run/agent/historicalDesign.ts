import { z } from 'zod';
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

/** 完整抓取回执使用固定脚本合同。浅层缓存、截断、告警及扩展协议保留原文。 */
const fetchedDesign = z
  .object({
    ok: z.literal(true),
    data: z
      .object({
        _depth: z.null(),
        cached: z.boolean(),
        truncatedSuspects: z.array(z.unknown()).length(0),
        provider: z.literal('pencil').optional(),
        node: z.object({ id: z.string().min(1), name: z.string(), type: z.string() }).passthrough(),
      })
      .strict(),
  })
  .strict();

/** 旧节点查询和已消费的完整设计树按版本回读。本轮定点读取保持完整。 */
export function createHistoricalDesignView(archive: HistoryArchive, budget: number) {
  const saved = new Set<string>();
  return async (messages: BaseMessage[], admissionId?: string, start = 0, localDesign = false) => {
    const boundaries = messages.flatMap((message, index) =>
      admissionId && HumanMessage.isInstance(message) && message.id === admissionId ? [index] : [],
    );
    if (boundaries.length !== 1 || (!localDesign && boundaries[0] <= start)) return messages;
    const boundary = boundaries[0];
    const calls = new Map<string, number>();
    const results = new Map<string, number>();
    let end = boundary;
    for (const [index, message] of messages.entries()) {
      if (AIMessage.isInstance(message)) {
        if (localDesign && index > end) end = index;
        for (const call of message.tool_calls ?? [])
          if (call.id) calls.set(call.id, (calls.get(call.id) ?? 0) + 1);
      }
      if (ToolMessage.isInstance(message))
        results.set(message.tool_call_id, (results.get(message.tool_call_id) ?? 0) + 1);
    }
    // 首次收到的本轮抓取（包括并行批次）先完整交给模型。
    const view = [...messages];
    for (let index = start; index < end; index++) {
      const request = messages[index];
      if (!AIMessage.isInstance(request) || AIMessageChunk.isInstance(request)) continue;
      const batchEnd = index < boundary ? boundary : end;
      for (const call of request.tool_calls ?? []) {
        const fetch = localDesign && call.args.command === 'fetch-node';
        const inspect =
          index < boundary &&
          call.args.command === 'inspect-node' &&
          typeof call.args.nodeId === 'string' &&
          call.args.nodeId;
        if (
          !call.id ||
          calls.get(call.id) !== 1 ||
          results.get(call.id) !== 1 ||
          call.name !== 'figma' ||
          (!fetch && !inspect)
        )
          continue;
        let next = index + 1;
        while (next < batchEnd && ToolMessage.isInstance(messages[next])) {
          if ((messages[next] as ToolMessage).tool_call_id === call.id) break;
          next++;
        }
        const result = messages[next];
        if (
          next >= batchEnd ||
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
        const fetched = fetch ? fetchedDesign.safeParse(payload).data : undefined;
        const root = fetched?.data.node;
        if (fetch && (!root || (call.args.nodeId != null && root.id !== call.args.nodeId)))
          continue;
        if (
          payload?.ok !== true ||
          payload.success === false ||
          (payload.error !== undefined && payload.error !== null) ||
          (payload.warnings !== undefined &&
            (!Array.isArray(payload.warnings) || payload.warnings.length > 0)) ||
          !payload.data ||
          typeof payload.data !== 'object' ||
          (!fetch &&
            (!Array.isArray(payload.data.nodes) ||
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
              ))) ||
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
          nodeId: root?.id ?? call.args.nodeId,
          ...(root
            ? {
                name: root.name,
                nodeType: root.type,
                ...(Array.isArray(root.children)
                  ? {
                      childCount: root.children.length,
                      children: root.children.slice(0, 12).map((child) => ({
                        id: typeof child?.id === 'string' ? child.id.slice(0, 200) : undefined,
                        name:
                          typeof child?.name === 'string' ? child.name.slice(0, 100) : undefined,
                      })),
                    }
                  : {}),
              }
            : {}),
          ...(typeof call.args.rootNodeId === 'string' ? { rootNodeId: call.args.rootNodeId } : {}),
          ...(typeof payload.data.cachePath === 'string'
            ? { cachePath: payload.data.cachePath }
            : {}),
          ...(typeof call.args.fileKey === 'string' ? { fileKey: call.args.fileKey } : {}),
          archivePath,
          sha256,
          characters: original.length,
          message:
            '该设计节点的成功回执已按版本完整保存，同稿不同节点按各自编号核对。原稿约束继续适用；需要核对该节点或其细节时，用read_file(resource=false)按archivePath和nextOffset完整回读。此引用不表示设计已更新、视觉已通过或需要重新切图；本轮新读取仍提供原文。',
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
