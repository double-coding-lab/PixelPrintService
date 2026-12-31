import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { randomUUID } from 'node:crypto';
import { previewInspectionOptionsSchema } from '../../preview/interaction';
import { z } from 'zod';
import { singleCopyRequest } from '../ruleScan/localBaseline';
import type { GenerationTools } from '../types';
import { confirmedWrite } from './context';

type Calls = NonNullable<AIMessage['tool_calls']>;
export const inspectionPlan = previewInspectionOptionsSchema.extend({
  entryPath: z.string().max(512).nullish(),
});

const savedPlans = z.array(
  z.discriminatedUnion('name', [
    z.object({ name: z.literal('inspect_preview'), args: inspectionPlan }),
    z.object({
      name: z.literal('check_rules'),
      args: z.object({ path: z.string(), mode: z.enum(['block', 'merge']) }).strict(),
    }),
  ]),
);

/** 同批提交写入和验收时只冻结已校验的声明，执行时重新分配调用 ID。 */
export function splitEditPlans(calls: Calls) {
  const writes = calls.filter((call) => call.name === 'edit_file' || call.name === 'write_file');
  if (!writes.length || writes.length === calls.length) return;
  const plans = savedPlans.safeParse(calls.filter((call) => !writes.includes(call)));
  if (plans.success) return { writes, plans: plans.data };
}

/** 单步文字修改直接并行检查。连续结构、样式编辑等待显式验收或收尾，保留三步修复保护。 */
export async function afterSaveChecks(
  tools: GenerationTools,
  saved: AIMessage,
): Promise<Calls | undefined> {
  const meta = saved.response_metadata;
  const planned = savedPlans.safeParse(meta.platformVerification);
  const legacy = inspectionPlan.array().safeParse(meta.platformAfterSave);
  const batch = planned.success
    ? planned.data
    : legacy.success
      ? legacy.data.map((args) => ({ name: 'inspect_preview', args }))
      : [];
  if (batch.length)
    return batch.map(({ name, args }) => ({
      name,
      args,
      id: 'local-check-' + randomUUID(),
      type: 'tool_call',
    }));
  const target = await tools.localPreviewTarget?.();
  if (!target) return;
  const minimum = tools.preview?.minimum?.(target.entry);
  if (minimum && !minimum.labels.length) return;
  return [];
}

/** 只消费最新一批完整的写入回执。继续消息、并发冲突或工具反馈均交回模型。 */
export function savedEditBatch(messages: BaseMessage[]) {
  let i = messages.length - 1;
  const results = new Map<string, ToolMessage>();
  while (i >= 0 && ToolMessage.isInstance(messages[i])) {
    const result = messages[i--] as ToolMessage;
    if (results.has(result.tool_call_id)) return;
    results.set(result.tool_call_id, result);
  }
  const source = messages[i];
  if (
    !source ||
    !AIMessage.isInstance(source) ||
    !results.size ||
    source.tool_calls?.length !== results.size
  )
    return;
  for (const call of source.tool_calls) {
    const result = call.id && results.get(call.id);
    if (
      !result ||
      !['edit_file', 'write_file'].includes(call.name) ||
      !confirmedWrite(result, call.name, call.args.path)
    )
      return;
  }
  return source;
}

/** 将独立检查放进同一工具节点。真实源码、设计和规则证据由当前运行的工具提供。 */
export async function localVerificationCalls(
  tools: GenerationTools,
  calls: Calls,
  options: { selfCheck: boolean; interaction: boolean; fullPage: boolean },
): Promise<Calls> {
  if (
    !tools.preview ||
    !tools.localPreviewTarget ||
    calls.some((call) => !['inspect_preview', 'check_rules'].includes(call.name))
  )
    return calls;
  const target = await tools.localPreviewTarget();
  if (!target) return calls;
  const page = target.entry.slice(0, target.entry.lastIndexOf('/'));
  const previews = calls.filter((call) => call.name === 'inspect_preview');
  if (previews.some((call) => call.args.entryPath != null && call.args.entryPath !== target.entry))
    return calls;
  const checks = calls.filter((call) => call.name === 'check_rules');
  if (
    checks.some(
      (call) => call.args.path !== page && !String(call.args.path).startsWith(page + '/blocks/'),
    )
  )
    return calls;
  const batch = [...calls];
  if (!previews.length && !options.interaction && (await tools.preview.needsInspection())) {
    batch.push({
      name: 'inspect_preview',
      id: 'local-preview-' + randomUUID(),
      type: 'tool_call',
      args: { entryPath: target.entry, ...(options.fullPage ? { fullPage: true } : {}) },
    });
  }
  if (
    batch.length &&
    !checks.length &&
    target.design &&
    !(options.selfCheck && (await tools.localSelfCheckEligible?.())) &&
    !(await tools.localRulesPassed?.(target.entry))
  ) {
    const block = options.selfCheck && (await tools.localRuleDirectory?.());
    batch.push({
      name: 'check_rules',
      id: 'local-rules-' + randomUUID(),
      type: 'tool_call',
      args: { path: block || page, mode: block ? 'block' : 'merge' },
    });
  }
  return batch.length !== calls.length || (checks.length && previews.length) ? batch : calls;
}

/** 成功回执须与本轮实际写入范围相符。没有设计绑定时仍保留预览要求。 */
export async function localRequirements(
  tools: GenerationTools,
  selfCheck: boolean,
  requireMerge = false,
) {
  if (!tools.localRulesPassed) return;
  const target = await tools.localPreviewTarget?.();
  if (!target) return;
  const rulesReady =
    !target.design ||
    !!(selfCheck && (await tools.localSelfCheckEligible?.())) ||
    (await tools.localRulesPassed(target.entry, requireMerge));
  return { entry: target.entry, rulesReady };
}

/** 独立核对已保存页面和有效回执。交互任务由有序动作中间件负责，不能用一次普通截图替代。 */
export async function assessLocalEdit(
  tools: GenerationTools,
  selfCheck: boolean,
  fullPage: boolean,
) {
  const preview = tools.preview;
  if (!preview?.latestPassingCapture) return;
  const target = await localRequirements(tools, selfCheck);
  if (!target) return;
  const problems: string[] = [];
  const minimum = preview.minimum?.(target.entry);
  const capture = preview.latestPassingCapture();
  if (
    !capture ||
    capture.entry !== target.entry ||
    ((fullPage || minimum?.fullPage) && !capture.page)
  ) {
    problems.push(
      preview.inspectionIssue?.(target.entry) ??
        (minimum?.motion
          ? '缺少当前入口动画像素变化的采样证据。'
          : minimum?.labels.length
            ? '缺少修改后文字、可见性和溢出检查结果。'
            : '缺少当前入口完整有效的预览证据。'),
    );
  }
  if (!target.rulesReady) {
    problems.push(
      (await tools.localRuleIssue?.(target.entry)) ?? '当前修改范围尚无有效的规则通过记录。',
    );
  }
  return { entry: target.entry, passed: !problems.length, reason: problems.join('') };
}

/** 仅对有唯一旧值、新值的替换请求自动交付，额外任务、互动与视觉要求留给原流程。 */
export async function copyCloseout(tools: GenerationTools, entry: string, text: string) {
  const request = singleCopyRequest(text);
  if (!request || !tools.preview || !tools.localCopyEvidence) return;
  const proof = await tools.localCopyEvidence(entry);
  if (
    !proof ||
    !Number.isSafeInteger(proof.historical) ||
    proof.historical < 0 ||
    proof.change.before !== request.before ||
    proof.change.after !== request.after
  )
    return;
  const minimum = tools.preview.minimum?.(entry);
  const label = minimum?.labels[0];
  if (
    !minimum ||
    minimum.motion ||
    minimum.labels.length !== 1 ||
    !label ||
    label.selector !== '[data-node-id="' + proof.change.id + '"]' ||
    label.text !== proof.change.after
  )
    return;
  if (!proof.historical && !(await tools.localRulesPassed?.(entry))) return;
  const capture = tools.preview.latestPassingCapture?.();
  if (
    !capture &&
    !tools.preview.inspectionIssue?.(entry) &&
    (await tools.preview.needsInspection())
  )
    return { refresh: true as const };
  if (!capture || capture.entry !== entry || (minimum.fullPage && !capture.page)) return;
  return {
    summary:
      '文案已替换。预览已核对新文字、可见性和溢出。' +
      (proof.historical
        ? '本次修改未新增或加重违规。整页检查仍未通过，保留 ' +
          proof.historical +
          ' 条与本次文案无关的历史问题。'
        : '当前修订的整页规则检查已通过。'),
  };
}
