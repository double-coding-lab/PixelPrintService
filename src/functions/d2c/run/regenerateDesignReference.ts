import { randomUUID } from 'node:crypto';
import { designTarget } from './sliceCache';
import { ToolIssue, toolIssue } from './toolFeedback';
import type { AgentRecord, GenerationTools } from './types';

/** 只穿过画布与 Section，提取可作为完整设计基准的顶层页面。 */
export function designReferenceTargets(value: unknown): string[] {
  if (!value || typeof value !== 'object') return [];
  const node = value as { id?: unknown; type?: unknown; children?: unknown; visible?: unknown };
  if (node.visible === false) return [];
  if (node.type !== 'CANVAS') return typeof node.id === 'string' ? [node.id] : [];
  const targets: string[] = [];
  const pending = Array.isArray(node.children) ? [...node.children].reverse() : [];
  while (pending.length) {
    const child = pending.pop();
    if (!child || typeof child !== 'object' || child.visible === false) continue;
    if (child.type === 'FRAME' && typeof child.id === 'string') targets.push(child.id);
    if (child.type === 'SECTION' && Array.isArray(child.children))
      pending.push(...[...child.children].reverse());
  }
  return [...new Set(targets)];
}

/** 使用固定工具调用重新获取设计并保存基准；无模型调用、源码写入或切图操作。 */
export async function regenerateDesignReference(input: {
  figmaUrl: string | null;
  tools: Pick<GenerationTools, 'figma'>;
  record: (entry: AgentRecord) => Promise<void>;
}) {
  if (!input.figmaUrl)
    throw toolIssue(
      'FIGMA_ARGUMENT_CONFLICT',
      'FIGMA_ADDRESS_MISSING',
      {
        stage: 'tool',
        tool: 'figma',
      },
      { detail: '请先绑定设计稿，再重新生成截图。' },
    );
  const target = designTarget(input.figmaUrl);
  /** 进度与失败记录沿用普通工具调用展示；每次截图都验证稳定保存回执。 */
  async function call(command: string, nodeId?: string) {
    const callId = randomUUID();
    const args = {
      command,
      ...(nodeId ? { nodeId } : {}),
      ...(command === 'screenshot' ? { scale: 1 } : {}),
    };
    await input.record({
      kind: 'tool_call',
      name: 'figma',
      callId,
      sdkItem: { type: 'function_call', name: 'figma', callId, arguments: JSON.stringify(args) },
    });
    let output: string;
    let value;
    try {
      output = await input.tools.figma(command, args);
      value = JSON.parse(output);
    } catch (error) {
      await input.record({
        kind: 'tool_result',
        name: 'figma',
        callId,
        sdkItem: {
          type: 'function_call_result',
          callId,
          status: 'error',
          output: JSON.stringify(
            error instanceof ToolIssue
              ? error.feedback
              : {
                  ok: false,
                  message: '设计稿截图生成失败，请稍后重试。',
                },
          ),
        },
      });
      throw error;
    }
    // 完整设计节点已保存在受控缓存中，时间线只记录摘要，避免大稿超出事件大小限制。
    const recorded =
      command === 'fetch-node'
        ? JSON.stringify({ ok: value?.ok, nodeId: value?.data?.node?.id })
        : output;
    await input.record({
      kind: 'tool_result',
      name: 'figma',
      callId,
      sdkItem: { type: 'function_call_result', callId, output: recorded, status: 'completed' },
    });
    return value;
  }
  const fetched = await call('fetch-node');
  const root = fetched?.data?.node;
  const nodes = root?.id === target.rootNodeId ? designReferenceTargets(root) : [];
  if (!nodes.length || nodes.length > 16)
    throw toolIssue(
      'INVALID_ARGUMENT',
      'VALIDATION_FAILED',
      { stage: 'tool', tool: 'figma' },
      { detail: '未找到可截图的页面，或页面超过16个。请将设计稿链接绑定到具体页面。' },
    );
  for (const nodeId of nodes) {
    const captured = await call('screenshot', nodeId);
    if (captured?.ok !== true || captured?.data?.saved !== true)
      throw toolIssue(
        'INVALID_ARGUMENT',
        'VALIDATION_FAILED',
        { stage: 'tool', tool: 'figma' },
        { detail: '设计稿截图尚未保存成功，请核对设计页面后重试。' },
      );
  }
  return nodes.length;
}
