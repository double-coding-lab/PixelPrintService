import { createHash } from 'node:crypto';
import { createMiddleware } from 'langchain';
import {
  AIMessage,
  AIMessageChunk,
  HumanMessage,
  HumanMessageChunk,
  ToolMessage,
  ToolMessageChunk,
  type BaseMessage,
} from '@langchain/core/messages';
import { z } from 'zod';
import type { SubagentRole } from '../subagent';
import { readToolFeedback } from '../toolFeedback';
import { generationFinishingEvidence, generationFinishingPrompt } from './generationFinishing';
import {
  followupExecutionPrompt,
  followupScopeText,
  localInteractionChange,
  localDesignChange,
} from './followupScope';

export type ReasoningEffort = 'low' | 'high';
const reasonSchema = z.enum([
  'specialist_default',
  'casual_chat',
  'explicit_question',
  'parameter_confirmation',
  'simple_replacement',
  'local_interaction',
  'local_visual',
  'local_design',
  'page_generation',
  'complex_change',
  'ambiguous_task',
  'rules_failed',
]);
const taskSchema = z.enum([
  'rule_scan',
  'ui',
  'design',
  'review',
  'chat',
  'question',
  'confirmation',
  'simple_replacement',
  'local_interaction',
  'local_visual',
  'local_design',
  'page_generation',
  'complex_change',
  'unknown',
]);
export type ReasoningDecision = {
  effort: ReasoningEffort;
  reason: z.infer<typeof reasonSchema>;
  task: z.infer<typeof taskSchema>;
  escalated: boolean;
};
export type ReasoningInput = {
  specialist?: SubagentRole;
  admissionId?: string;
  userText: string;
  hasSourceFiles?: boolean;
  hasDesign?: boolean;
  /** 调用方已确认是已有源码上的局部交互；不从历史摘要推断。 */
  localInteraction?: boolean;
  /** 实时guidance使用其自身正文重算范围，不能沿用最初输入的局部标记。 */
  classifyLocalInteraction?: (text: string) => boolean;
};

const decisionSchema = z
  .object({
    effort: z.enum(['low', 'high']),
    reason: reasonSchema,
    task: taskSchema,
    escalated: z.boolean(),
  })
  .strict()
  .refine(
    (value) =>
      value.escalated === (value.reason === 'rules_failed') &&
      (!value.escalated || value.effort === 'high'),
  );
const policySchema = z
  .object({
    scope: z.enum(['root', 'rule_scan', 'ui', 'design', 'review']),
    admissionId: z.string().min(1).max(200).optional(),
    decision: decisionSchema,
    /** 新授权输入之前的工具 ID 不可再次作为本轮升级证据，摘要移除正文后仍有效。 */
    ignoredCallIds: z.array(z.string()).default([]),
  })
  .strict();
type ReasoningPolicyState = z.infer<typeof policySchema>;

/** 选模包装器与策略节点共享状态投影，保持检查点中的决策可见。 */
export const reasoningStateSchema = z.object({
  _pixelprintReasoning: policySchema.optional(),
  guidanceApplied: z.array(z.string()).optional(),
});

/** 仅分类入口授权正文；规则只覆盖明确表达，无法确定的语义保持 high。 */
export function initialReasoningDecision(input: ReasoningInput): ReasoningDecision {
  const decide = (
    effort: ReasoningEffort,
    reason: ReasoningDecision['reason'],
    task: ReasoningDecision['task'],
  ): ReasoningDecision => ({ effort, reason, task, escalated: false });
  if (input.specialist)
    return decide(
      input.specialist === 'rule_scan' ? 'low' : 'high',
      'specialist_default',
      input.specialist,
    );
  const text = input.userText.trim().toLowerCase();
  const scopeText = followupScopeText(text);
  if (
    /^(?:你好|您好|嗨|哈喽|早上好|晚上好|谢谢|感谢|辛苦了|再见|hi|hello|hey|thanks|thank you)[!！。，,.?？\s]*$/u.test(
      text,
    )
  )
    return decide('low', 'casual_chat', 'chat');
  const followupAction =
    /(?:并且?|然后|同时|\b(?:and(?:\s+then)?|then|also)\b)\s*(?:(?:帮我|请)\s*|(?:please|only|just|help me)\s+)?(?:实现|生成|修改|修复|重构|开发|refactor\b|implement\b|generate\b|create\b|build\b|rewrite\b|fix\b|repair\b|modify\b|update\b)/u.test(
      text,
    );
  const explicitAction =
    /(?:请直接|帮我|给我)\s*(?:实现|生成|修改|修复|重构|开发|refactor\b|implement\b|generate\b|create\b|build\b|rewrite\b|fix\b|repair\b|modify\b|update\b)|\bplease\s+(?:refactor|implement|generate|create|build|rewrite|fix|repair|modify|update)\b|[?？;；。.!！]\s*(?:(?:then|also)\s+|然后)?(?:实现|生成|修改|修复|重构|开发|refactor\b|implement\b|generate\b|create\b|build\b|rewrite\b|fix\b|repair\b|modify\b|update\b)/u.test(
      text,
    );
  /** how/如何类操作方法问答仍是问答，只有另行明确要求执行才覆盖问答档位。 */
  const asksHow = /^(?:请)?(?:如何|怎么|为什么|什么是)|^(?:what|why|how)\b/u.test(text);
  const action = explicitAction || (followupAction && !asksHow);
  const question =
    /^(?:请)?(?:解释|说明|介绍|告诉我|什么是|为什么|怎么|如何|能否解释|请问)|^(?:what|why|how|explain|describe)\b/u.test(
      text,
    ) ||
    (/[?？]$/u.test(text) &&
      !/(?:创建|新建|生成|开发|实现|替换|修改|修复|重构|改成|改为|replace|change|implement|build)/u.test(
        text,
      ));
  if (question && !action) return decide('low', 'explicit_question', 'question');
  if (
    /(?:跨(?:文件|模块|组件)|多个(?:文件|组件|模块)|复杂布局|响应式|重构|布局错乱|修复.*布局|布局.*修复|cross[- ]file|multi[- ]file|responsive|refactor|complex layout)/u.test(
      scopeText,
    )
  )
    return decide('high', 'complex_change', 'complex_change');
  if (
    /(?:创建|新建|新增|生成|制作|开发|实现|搭建|做|还原).{0,32}(?:页面|界面|网站|落地页)|(?:create|generate|build|implement).{0,40}(?:page|website|screen|landing)/u.test(
      text,
    ) ||
    (input.hasDesign && !input.hasSourceFiles && /(?:实现|生成|还原|开发|制作)/u.test(text))
  )
    return decide('high', 'page_generation', 'page_generation');
  if (
    /^(?:确认|确定|就用|选择|采用|同意|好的?[,，]?就用)/u.test(text) &&
    /(?:颜色|配色|色|宽度|高度|尺寸|单位|字号|文案|图片|主题|语言|px|rpx|vw|h5|rn|color|theme|width)/u.test(
      text,
    ) &&
    !/(?:修改|修复|实现|生成|重构|替换|然后|同时)/u.test(text)
  )
    return decide('low', 'parameter_confirmation', 'confirmation');
  /** 仅排除完整的保留布局约束分句，真实布局修改及混合指令仍参与复杂度判断。 */
  const replacementScope = text
    .split(/[，,。；;!！()（）]|并且|同时|然后|并|且/u)
    .filter(
      (part) =>
        !/^(?:(?:保持|保留|维持)(?:现有|原有|原来的|原)?布局(?:不变)?|(?:现有|原有|原来的|原)?布局(?:保持|维持)?不变|(?:不要|无需|不用|不需要|不)(?:修改|改动|改变|调整|改|动)(?:现有|原有|原来的|原)?布局)$/u.test(
          part.trim(),
        ),
    )
    .join(' ');
  if (input.hasSourceFiles && localDesignChange(scopeText))
    return decide('low', 'local_design', 'local_design');
  /** 限定已有源码上的明确交互，整页、布局及跨模块任务仍走保守档位。 */
  if (
    input.hasSourceFiles &&
    (input.localInteraction ?? input.classifyLocalInteraction?.(input.userText)) === true &&
    localInteractionChange(input.userText, true)
  )
    return decide('low', 'local_interaction', 'local_interaction');
  if (
    input.hasSourceFiles &&
    /(?:仅|只|only|just)/u.test(text) &&
    /(?:图片|颜色|配色|文案|image|colou?r|copy|text)/u.test(text) &&
    /(?:替换|修改|改成|改为|改|更换|换成|换|调整|replace|change|update|swap)/u.test(text) &&
    !/(?:布局|尺寸|大小|宽度|高度|位置|间距|结构|逻辑|交互|动画|功能|新增|添加|布局|layout|logic|animation|resize|spacing)/u.test(
      replacementScope,
    )
  )
    return decide('low', 'simple_replacement', 'simple_replacement');
  /** 小范围既有元素样式修正不要求用户使用“仅/只”等特定措辞。 */
  const visualText = followupScopeText(replacementScope);
  if (
    input.hasSourceFiles &&
    visualText.length <= 600 &&
    /(?:按钮|角标|图标|标题|文字|标签|button|badge|icon|title|label|[a-z][\w-]*-(?:tab|button|icon))/u.test(
      visualText,
    ) &&
    /(?:样式|颜色|配色|字号|字体|圆角|边框|间距|对齐|拉伸|style|colou?r|font|radius|border|spacing|align|stretch)/u.test(
      visualText,
    ) &&
    /(?:修改|修复|调整|改成|改为|应该|不应该|不要|保持|fix|modify|update|change|should)/u.test(
      visualText,
    ) &&
    !/(?:整页|全页|全量|整个|所有|全部|重新|重做|重建|布局|响应式|适配|架构|状态管理|接口|后端|数据库|登录|支付|权限|路由|跨|多个|结构|新增|添加|交互|动画|逻辑|whole|entire|all\b|layout|responsive|architecture|backend|database|auth|payment|routing|multi[- ]|cross[- ]|logic|animation|interaction)/u.test(
      visualText,
    )
  )
    return decide('low', 'local_visual', 'local_visual');
  return decide('high', 'ambiguous_task', 'unknown');
}

/** 只接受当前上下文完整、唯一且顺序配对的工具消息；字符串、伪角色和嵌套正文不构成证据。 */
export function hasPairedRulesFailure(
  messages: readonly BaseMessage[],
  ignoredIds: readonly string[] = [],
): boolean {
  const ignored = new Set(ignoredIds);
  const calls = new Map<string, number>();
  const results = new Map<string, number>();
  for (const message of messages) {
    if (AIMessage.isInstance(message) && !AIMessageChunk.isInstance(message))
      for (const call of message.tool_calls ?? [])
        if (call.id) calls.set(call.id, (calls.get(call.id) ?? 0) + 1);
    if (ToolMessage.isInstance(message) && !ToolMessageChunk.isInstance(message))
      results.set(message.tool_call_id, (results.get(message.tool_call_id) ?? 0) + 1);
  }
  const pending = new Map<string, string>();
  for (const message of messages) {
    if (AIMessage.isInstance(message) && !AIMessageChunk.isInstance(message)) {
      pending.clear();
      for (const call of message.tool_calls ?? [])
        if (call.id && calls.get(call.id) === 1 && !ignored.has(call.id))
          pending.set(call.id, call.name);
    } else if (ToolMessage.isInstance(message) && !ToolMessageChunk.isInstance(message)) {
      const name = pending.get(message.tool_call_id);
      pending.delete(message.tool_call_id);
      if (
        name === 'check_rules' &&
        results.get(message.tool_call_id) === 1 &&
        (message.name === undefined || message.name === name) &&
        readToolFeedback(message.content)?.code === 'RULES_FAILED'
      )
        return true;
    } else pending.clear();
  }
  return false;
}

type DesignCall = NonNullable<AIMessage['tool_calls']>[number];

/** 按调用元数据缩小候选范围；普通源码读写无需读取任何回执正文。 */
function designEvidenceGroup(call: DesignCall): string | undefined {
  if (call.name === 'inspect_preview' || call.name === 'build_preview') return 'preview';
  if (
    call.name === 'read_file' &&
    !call.args.resource &&
    typeof call.args.path === 'string' &&
    /\.(?:png|jpe?g|webp)$/i.test(call.args.path)
  )
    return 'image';
  if (call.name === 'figma' && ['fetch-node', 'inspect-node'].includes(call.args.command)) {
    const { command, figmaUrl, fileKey, nodeId, depth, subtree, offset, limit } = call.args;
    const fields = [command, figmaUrl, fileKey, nodeId, depth, subtree, offset, limit];
    if (
      fields.every(
        (field) =>
          field == null ||
          typeof field === 'boolean' ||
          typeof field === 'number' ||
          (typeof field === 'string' && field.length <= 2048),
      )
    )
      return JSON.stringify(fields);
  }
}

// 仅缓存不可变回执的短指纹；配对、授权和调用 ID 每次独立验证。恢复后可从同范围回执重建。
const designReceiptKeys = new WeakMap<ToolMessage, { group: string; key?: string }>();

/** 只从工具自身的结构化结果提取证据，缓存路径不能单独证明节点内容相同。 */
function localDesignEvidence(
  call: DesignCall,
  receipt: ToolMessage,
  group: string,
): string | undefined {
  if (receipt.status === 'error') return;
  const cached = call.name === 'figma' ? designReceiptKeys.get(receipt) : undefined;
  if (cached?.group === group) return cached.key;
  const block = Array.isArray(receipt.content)
    ? receipt.content.length === 1 && receipt.content[0]
    : receipt.content;
  const text = typeof block === 'string' ? block : block && block.type === 'text' && block.text;
  if (typeof text !== 'string') return;
  let key: string | undefined;
  try {
    const value = JSON.parse(text);
    if (
      group === 'preview' &&
      value?.ok === false &&
      value.status === 'failed' &&
      typeof value.previewId === 'string' &&
      value.previewId.length <= 200 &&
      [
        'MODULE_NOT_FOUND',
        'UNSUPPORTED_IMPORT',
        'MODULE_NOT_ALLOWED',
        'SYNTAX_ERROR',
        'STYLE_UNDEFINED_VARIABLE',
      ].includes(value.diagnostic?.code)
    )
      key = createHash('sha256').update(text).digest('hex');
    else if (value?.ok === true) {
      if (
        call.name === 'inspect_preview' &&
        typeof value.imageRef === 'string' &&
        /^(?:preview|attachment):\/\/[a-f0-9]{64}$/.test(value.imageRef)
      )
        key = value.imageRef;
      if (
        group === 'image' &&
        value.path === call.args.path &&
        typeof value.imageRef === 'string' &&
        /^artifact:\/\/[a-f0-9]{64}$/.test(value.imageRef)
      )
        key = value.imageRef;
      if (call.name === 'figma') {
        const data = value.data;
        if (call.args.command === 'inspect-node' && !Array.isArray(data?.nodes)) return;
        const nodeId =
          call.args.command === 'fetch-node' ? data?.node?.id : data?.nodes?.[0]?.attributes?.id;
        if (typeof nodeId === 'string' && nodeId.length > 0 && nodeId.length <= 256) {
          // 有版本哈希时使用缓存、节点与版本。无版本时直接哈希工具原文，不再序列化节点树。
          const digest =
            typeof data.sha256 === 'string' && /^[a-f0-9]{64}$/.test(data.sha256)
              ? data.sha256
              : createHash('sha256').update(text).digest('hex');
          const path =
            typeof data.cachePath === 'string' && data.cachePath.length <= 1024
              ? data.cachePath
              : undefined;
          key = JSON.stringify([path, nodeId, digest]);
        }
      }
    }
  } catch {
    // 无法解析的回执不能升级模型。
  }
  if (call.name === 'figma') designReceiptKeys.set(receipt, { group, key });
  return key;
}

/** 检查点中的 high 只描述上一次选档。重试同一批次可复现决策，后续批次重新判断。 */
function localDesignDecision(
  messages: BaseMessage[],
  current: ReasoningPolicyState,
): ReasoningDecision {
  const low: ReasoningDecision = {
    task: 'local_design',
    effort: 'low',
    reason: 'local_design',
    escalated: false,
  };
  const authorized = messages.filter(
    (message) =>
      current.admissionId && HumanMessage.isInstance(message) && message.id === current.admissionId,
  );
  if (authorized.length !== 1 || HumanMessageChunk.isInstance(authorized[0])) return low;
  const boundary = messages.indexOf(authorized[0]);
  if (boundary === messages.length - 1) {
    const content = authorized[0].content;
    const image =
      Array.isArray(content) &&
      content.some((block) => {
        if (block.type !== 'image_url') return false;
        const image = block.image_url;
        const url = image && typeof image === 'object' && 'url' in image ? image.url : image;
        return (
          typeof url === 'string' &&
          /^(?:attachment|capture|preview):\/\/[a-zA-Z0-9_-]{1,128}$/.test(url)
        );
      });
    return image ? { ...low, effort: 'high' } : low;
  }
  if (!ToolMessage.isInstance(messages.at(-1))) return low;
  let requestIndex = messages.length - 1;
  while (requestIndex > boundary && ToolMessage.isInstance(messages[requestIndex])) requestIndex--;
  const latestRequest = messages[requestIndex];
  if (
    !AIMessage.isInstance(latestRequest) ||
    AIMessageChunk.isInstance(latestRequest) ||
    !latestRequest.tool_calls?.some(
      (call) => call.name === 'check_rules' || designEvidenceGroup(call),
    )
  )
    return low;
  // 跨工具批次重复的 ID 也不能作为证据，包括被摘要移走的旧授权 ID。
  const calls = new Set<string>();
  const results = new Set<string>();
  const invalid = new Set(current.ignoredCallIds);
  for (const message of messages) {
    if (AIMessage.isInstance(message))
      for (const call of message.tool_calls ?? []) {
        if (!call.id) continue;
        if (calls.has(call.id)) invalid.add(call.id);
        calls.add(call.id);
      }
    if (ToolMessage.isInstance(message)) {
      if (results.has(message.tool_call_id)) invalid.add(message.tool_call_id);
      results.add(message.tool_call_id);
    }
  }
  // 从最新批次往前查，旧回执只用于识别同一张图或同一份缓存，不能升级当前请求。
  const fresh = new Map<string, Set<string>>();
  for (let end = messages.length - 1; end > boundary; end--) {
    if (!ToolMessage.isInstance(messages[end])) continue;
    const latest = end === messages.length - 1;
    const receipts = new Map<string, ToolMessage>();
    while (end > boundary && ToolMessage.isInstance(messages[end])) {
      const result = messages[end--] as ToolMessage;
      receipts.set(result.tool_call_id, result);
    }
    const request = messages[end];
    const batch =
      AIMessage.isInstance(request) && !AIMessageChunk.isInstance(request)
        ? request.tool_calls
        : undefined;
    if (
      !batch?.length ||
      receipts.size !== batch.length ||
      !batch.every((call) => {
        if (!call.id || invalid.has(call.id)) return false;
        const receipt = receipts.get(call.id);
        return (
          receipt &&
          !ToolMessageChunk.isInstance(receipt) &&
          (receipt.name === undefined || receipt.name === call.name)
        );
      })
    ) {
      if (latest) return low;
      continue;
    }
    for (const call of batch) {
      const receipt = receipts.get(call.id!)!;
      if (
        latest &&
        call.name === 'check_rules' &&
        readToolFeedback(receipt.content)?.code === 'RULES_FAILED'
      )
        return { ...low, effort: 'high', reason: 'rules_failed', escalated: true };
      const group = designEvidenceGroup(call);
      if (!group || (!latest && !fresh.has(group))) continue;
      const key = localDesignEvidence(call, receipt, group);
      if (!key) continue;
      const keys = fresh.get(group) ?? new Set<string>();
      if (latest) fresh.set(group, keys.add(key));
      else if (keys.delete(key) && !keys.size) fresh.delete(group);
    }
    if (!fresh.size) return low;
  }
  return fresh.size ? { ...low, effort: 'high' } : low;
}

/** 安全读取守卫所需的四个固定决策字段，不返回恢复水位或任意检查点附加数据。 */
export function readReasoningDecision(state: unknown): ReasoningDecision | undefined {
  if (!state || typeof state !== 'object') return;
  const parsed = policySchema.safeParse((state as Record<string, unknown>)._pixelprintReasoning);
  return parsed.success ? parsed.data.decision : undefined;
}

/** 新 admission 隔离旧证据；恢复沿用原任务，局部设计按当前批次重算。 */
export function updateReasoningState(input: ReasoningInput, state: unknown): ReasoningPolicyState {
  const value = state && typeof state === 'object' ? (state as Record<string, unknown>) : {};
  const messages = Array.isArray(value.messages) ? (value.messages as BaseMessage[]) : [];
  const parsed = policySchema.safeParse(value._pixelprintReasoning);
  const previous = parsed.success ? parsed.data : undefined;
  /** 只信任guidance中间件已应用的ID；截图/验收等平台Human消息不构成新授权。 */
  const guidance = Array.isArray(value.guidanceApplied) ? value.guidanceApplied : [];
  const initialBoundary = input.admissionId
    ? messages.findIndex(
        (message) => HumanMessage.isInstance(message) && message.id === input.admissionId,
      )
    : -1;
  if (!input.specialist && (input.admissionId === undefined || initialBoundary >= 0)) {
    for (const id of [...guidance].reverse()) {
      if (typeof id !== 'string') continue;
      const matching = messages.filter(
        (message) => HumanMessage.isInstance(message) && message.id === id,
      );
      // 恢复时当前 guidance 正文已移出历史，不能回滚到更早的 guidance。
      if (
        input.admissionId === undefined &&
        previous?.scope === 'root' &&
        previous.decision.task === 'local_design' &&
        id === previous.admissionId &&
        matching.length !== 1
      )
        break;
      if (matching.length !== 1 || messages.indexOf(matching[0]) <= initialBoundary) continue;
      input = {
        ...input,
        admissionId: id,
        userText: matching[0].text,
        localInteraction: input.classifyLocalInteraction?.(matching[0].text) === true,
      };
      break;
    }
  }
  const scope = input.specialist ?? 'root';
  const sameScope = previous?.scope === scope;
  const newAdmission =
    input.admissionId !== undefined && (!sameScope || input.admissionId !== previous?.admissionId);
  let current: ReasoningPolicyState;
  if (sameScope && !newAdmission) current = previous!;
  else {
    const boundary =
      input.admissionId === undefined
        ? -1
        : messages.findIndex(
            (message) => HumanMessage.isInstance(message) && message.id === input.admissionId,
          );
    const old =
      newAdmission || previous ? (boundary < 0 ? messages : messages.slice(0, boundary)) : [];
    const ignoredCallIds = new Set<string>();
    for (const message of old) {
      if (AIMessage.isInstance(message))
        for (const call of message.tool_calls ?? []) if (call.id) ignoredCallIds.add(call.id);
      if (ToolMessage.isInstance(message)) ignoredCallIds.add(message.tool_call_id);
    }
    current = {
      scope,
      ...(input.admissionId === undefined ? {} : { admissionId: input.admissionId }),
      decision: initialReasoningDecision(input),
      ignoredCallIds: [...ignoredCallIds],
    };
  }
  if (current.decision.task === 'local_design')
    return { ...current, decision: localDesignDecision(messages, current) };
  if (
    !current.decision.escalated &&
    current.decision.effort === 'low' &&
    hasPairedRulesFailure(messages, current.ignoredCallIds)
  )
    return {
      ...current,
      decision: { ...current.decision, effort: 'high', reason: 'rules_failed', escalated: true },
    };
  return current;
}

/** 每次模型调用前仅更新可检查点化策略；不改写消息、失败次数、模型或工具执行。 */
export function createReasoningMiddleware(input: ReasoningInput) {
  return createMiddleware({
    name: 'PixelPrintReasoning',
    stateSchema: reasoningStateSchema,
    beforeModel: (state) => ({ _pixelprintReasoning: updateReasoningState(input, state) }),
    wrapModelCall: (request, handler) => {
      const policy = policySchema.safeParse(request.state._pixelprintReasoning);
      if (
        !input.specialist &&
        policy.success &&
        policy.data.scope === 'root' &&
        policy.data.decision.effort === 'high' &&
        generationFinishingEvidence(
          request.state.messages,
          policy.data.admissionId,
          request.state.guidanceApplied,
        )
      )
        return handler({
          ...request,
          systemMessage: request.systemMessage.concat(`\n${generationFinishingPrompt}`),
        });
      if (
        policy.success &&
        policy.data.scope === 'root' &&
        policy.data.decision.task === 'local_design'
      )
        return handler({
          ...request,
          systemMessage: request.systemMessage.concat(
            `\n${followupExecutionPrompt}\n已有区块设计修改：先从目标区块源码确认已有状态、切图和样式。现有证据足够时直接编辑；只对缺少的细节读取对应设计节点。平铺页面优先一次改完区块内的关联项，保存回执显示入口已同步时直接复用。出现副本冲突时按回执定位具体差异。用最新页面入口截图核对可变背景的固定边缘、拉伸区间及各状态，说明实际看到的结果与未覆盖项。拿到真实截图时，一次核对本轮各项要求并说明具体依据；同一入口、修订和状态可沿用已记录的观察。出现新图、新需求、具体反证或源码变更时复核受影响项。若边缘在整页截图中看不清，可定点截图或用尺寸检查确认。最终真实页面截图核对通过、其他必要检查完成后直接交付，避免为了重复说明而改动源码或资源清单。`,
          ),
        });
      if (
        policy.success &&
        policy.data.scope === 'root' &&
        ['local_visual', 'simple_replacement'].includes(policy.data.decision.task)
      )
        return handler({
          ...request,
          systemMessage: request.systemMessage.concat(
            `\n${followupExecutionPrompt}\n本轮是已有元素的${policy.data.decision.task === 'local_visual' ? '局部样式调整' : '局部修改'}：只读取本次给出的设计节点或确实缺少的证据。旧设计回执的历史引用可完整回读，不能据此认为资料丢失或要求重做。截图不等于视觉通过，仍须看图确认。`,
          ),
        });
      return handler(request);
    },
  });
}
