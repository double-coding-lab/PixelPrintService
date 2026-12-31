import { createHash } from 'node:crypto';
import { ToolMessage, type AIMessage, type BaseMessage } from '@langchain/core/messages';
import { z } from 'zod';
import { estimateTokens } from './tokens';

// 同一验收轮次的所有绑定根共用，原生重算和首次完整扫描不占用。
const maxCalls = 3;
const maxTokens = 48_000;
// 供应商将推理和结构化逐项判断合并计入输出，必须在同一总预算内一并预留。
const maxOutput = 8192;
export const reviewBudgetSchema = z.object({
  inputs: z.array(z.string().length(64)).max(maxCalls),
  tokens: z.number().int().nonnegative().max(maxTokens),
  stopped: z.boolean().optional(),
});
export type ReviewBudget = z.infer<typeof reviewBudgetSchema>;

/** 仅供自动补审内部中止，不能把共享存储、租约或取消异常转为局部结果。 */
export class RuleReviewLimit extends Error {
  constructor() {
    super('RULE_REVIEW_LIMIT');
  }
}

/** 待判断视图和新工具证据共同标识输入。忽略消息 ID、重试编号和不断增长的旧对话。 */
function evidenceKey(view: string, messages: BaseMessage[]) {
  const receipts = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!ToolMessage.isInstance(message)) break;
    receipts.push(JSON.stringify([message.name, message.content]));
  }
  return createHash('sha256')
    .update(JSON.stringify([view, receipts.sort()]))
    .digest('hex');
}

/** 请求前预留输入和输出，网关缺报时不退额度。失败重试仍占用原请求的预算。 */
export function reserveRuleReview(
  budget: ReviewBudget,
  tokens: number,
  view: string,
  messages: BaseMessage[],
) {
  const key = evidenceKey(view, messages);
  if (budget.stopped || budget.inputs.length >= maxCalls || budget.inputs.includes(key))
    throw new RuleReviewLimit();
  const available = maxTokens - budget.tokens;
  if (tokens + maxOutput > available) throw new RuleReviewLimit();
  budget.inputs.push(key);
  budget.tokens += tokens + maxOutput;
  let sent = false;
  return {
    /** 在 SDK 完成协议转换后再核对一次，防止隐藏的工具或思考正文绕过预算。 */
    beforeSend(request: unknown) {
      const actual = Math.max(tokens, estimateTokens(request));
      if (sent || actual + maxOutput > available) throw new RuleReviewLimit();
      sent = true;
      budget.tokens += actual - tokens;
      tokens = actual;
      return maxOutput;
    },
    /** 缓存输入计入总量。供应商实际超限时禁止执行这一响应中的工具。 */
    settle(response: AIMessage) {
      const usage = response.usage_metadata;
      const output = usage?.output_tokens ?? estimateTokens(response.toDict());
      const total = Math.max(
        usage?.total_tokens ?? 0,
        (usage?.input_tokens ?? tokens) + output,
        tokens + output,
      );
      if (!Number.isSafeInteger(total) || total > available || output > maxOutput)
        throw new RuleReviewLimit();
      if (usage) budget.tokens += total - tokens - maxOutput;
    },
  };
}
export type ReviewRequest = ReturnType<typeof reserveRuleReview>;
