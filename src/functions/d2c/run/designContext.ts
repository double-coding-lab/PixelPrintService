import { designTarget } from './sliceCache';
import { toolIssue } from './toolFeedback';
import type { FailureTool } from './errors';

type HistoryEntry = {
  completed: boolean;
  runId?: string | null;
  sdkItem: Record<string, unknown> | null;
};

/** 按本仓支持的设计协议保留消息中的各个节点链接。 */
export function messageDesignUrls(text: string) {
  const targets = new Set<string>();
  for (const match of text.matchAll(/https:\/\/[^\s<>"'`)\]（）【】，。！？；、,;|]+/giu)) {
    try {
      const address = match[0].replace(/[}>.:：]+$/gu, '');
      const url = new URL(address);
      if (
        address.length > 2048 ||
        url.hash ||
        url.searchParams.getAll('node-id').length > 1 ||
        [...url.searchParams.keys()].some((key) =>
          /token|auth|password|secret|credential|key/i.test(key),
        )
      )
        continue;
      targets.add(designTarget(address).figmaUrl);
    } catch {
      // 非官方链接或缺少有效节点的文本不作为会话绑定。
    }
  }
  return targets;
}

/** 只从用户文本块提取官方设计目标，图片、助手和工具正文不参与绑定。 */
export function recoverSessionDesign(entries: readonly HistoryEntry[]) {
  for (const entry of entries) {
    if (!entry.completed || entry.sdkItem?.role !== 'user') continue;
    const content = entry.sdkItem.content;
    const text =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .filter((block) => block?.type === 'input_text' && typeof block.text === 'string')
              .map((block) => block.text)
              .join('\n')
          : '';
    const targets = messageDesignUrls(text);
    // 首次出现多个设计目标时保留歧义，不能由后续主题消息悄悄选定主稿。
    if (targets.size) return targets.size === 1 ? [...targets][0] : undefined;
  }
}

/** 恢复已配对且完整拉取成功的显式目标，不根据调用意图或未知结果猜测成功。 */
export function verifiedFigmaTargets(entries: readonly HistoryEntry[], ruleTargets?: Set<string>) {
  // R21 额外要求调用与回执在同一次 run 中唯一、完整；默认设计绑定沿用原兼容口径。
  const seen = new Set<string>(),
    ambiguous = new Set<string>();
  if (ruleTargets)
    for (const entry of entries) {
      const item = entry.sdkItem;
      if (
        !entry.completed ||
        !entry.runId ||
        typeof item?.callId !== 'string' ||
        !['function_call', 'function_call_result'].includes(String(item.type))
      )
        continue;
      const key = JSON.stringify([entry.runId, item.callId, item.type]);
      if (seen.has(key)) ambiguous.add(JSON.stringify([entry.runId, item.callId]));
      seen.add(key);
    }
  const calls = new Map<string, HistoryEntry>();
  const targets = new Set<string>();
  for (const entry of entries) {
    if (!entry.completed || !entry.sdkItem) continue;
    const item = entry.sdkItem;
    if (item.type === 'function_call' && item.name === 'figma' && typeof item.callId === 'string') {
      calls.set(item.callId, entry);
      continue;
    }
    if (item.type !== 'function_call_result' || item.status !== 'completed') continue;
    const call = calls.get(String(item.callId));
    if (!call || call.runId !== entry.runId || (item.name != null && item.name !== 'figma'))
      continue;
    try {
      const args = JSON.parse(String(call.sdkItem!.arguments));
      if (args.command !== 'fetch-node' || typeof args.figmaUrl !== 'string') continue;
      const target = designTarget(args.figmaUrl, args.rootNodeId ?? undefined);
      if (args.nodeId != null && args.nodeId !== target.rootNodeId) continue;
      const output =
        Array.isArray(item.output) && item.output.length === 1 ? item.output[0] : item.output;
      const value = JSON.parse(
        typeof output === 'string'
          ? output
          : output && typeof output === 'object' && ['text', 'input_text'].includes(output.type)
            ? output.text
            : '',
      );
      if (
        value?.ok === true &&
        value.data?.node?.id === target.rootNodeId &&
        value.data?._depth == null
      ) {
        targets.add(target.figmaUrl);
        if (
          ruleTargets &&
          entry.runId &&
          !ambiguous.has(JSON.stringify([entry.runId, item.callId])) &&
          designTarget(args.figmaUrl).figmaUrl === target.figmaUrl &&
          value.data._depth === null &&
          Array.isArray(value.data.truncatedSuspects) &&
          !value.data.truncatedSuspects.length
        )
          ruleTargets.add(target.figmaUrl);
      }
    } catch {
      // 历史缺少参数、结果或完整证据时保持未知。
    }
  }
  return [...targets];
}

/** 显式地址、固定主稿、唯一成功目标依次解析；多稿不使用“最后一次调用”作为默认。 */
export function createFigmaDesignContext(
  boundUrl: string | null,
  verified: readonly string[] = [],
) {
  let bound = boundUrl ? designTarget(boundUrl) : undefined;
  const targets = new Map<string, ReturnType<typeof designTarget>>();
  for (const url of verified) {
    const target = designTarget(url);
    targets.set(target.figmaUrl, target);
  }
  return {
    binding() {
      return bound;
    },
    /** 只由显式主稿选择且完整读取成功的调用提交，已有绑定不得覆盖。 */
    bind(target: ReturnType<typeof designTarget>) {
      if (bound && bound.figmaUrl !== target.figmaUrl)
        throw toolIssue(
          'FIGMA_ARGUMENT_CONFLICT',
          'FIGMA_ADDRESS_MISSING',
          { stage: 'tool', tool: 'figma' },
          {
            detail:
              '会话已有主稿；读取其他主题请省略 bindSession 并显式传 figmaUrl，不能覆盖主稿。',
          },
        );
      bound = target;
    },
    current() {
      return bound ?? (targets.size === 1 ? targets.values().next().value : undefined);
    },
    remember(target: ReturnType<typeof designTarget>) {
      targets.set(target.figmaUrl, target);
    },
    resolve(tool: FailureTool, explicit?: string, rootNodeId?: string) {
      const address = explicit ?? this.current()?.figmaUrl;
      if (!address)
        throw toolIssue(
          'FIGMA_ARGUMENT_CONFLICT',
          'FIGMA_ADDRESS_MISSING',
          { stage: 'tool', tool },
          {
            detail:
              targets.size > 1
                ? '存在多个已读取的设计目标，请在本次调用的 figmaUrl 显式传入所需设计稿链接；不能按最近读取顺序选择。'
                : '会话尚未绑定设计稿，请在本次调用的 figmaUrl 传入用户提供的官方 HTTPS 链接（含 node-id）；补齐参数后继续。',
          },
        );
      try {
        return designTarget(address, rootNodeId);
      } catch {
        throw toolIssue(
          'FIGMA_ARGUMENT_CONFLICT',
          'FIGMA_ADDRESS_MISSING',
          { stage: 'tool', tool },
          {
            detail:
              'figmaUrl 必须是官方 HTTPS 设计稿链接并包含有效 node-id；请纠正本次地址，不能回退到其他设计稿。',
          },
        );
      }
    },
  };
}
