import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import { ruleReuseReason } from '../../../shared/ruleReuse';

const duration = z.number().int().nonnegative().max(86_400_000).optional().catch(undefined);
const browserDuration = z.number().int().nonnegative().max(75_000).optional().catch(undefined);

/** 旧浏览器没有细分字段。单项缺测不影响截图、其他计时及历史事件。 */
export const browserTimingSchema = z.object({
  screenshotMs: browserDuration,
  actionsMs: browserDuration,
});
export const toolTimingSchema = browserTimingSchema.extend({
  buildWaitMs: duration,
  captureMs: duration,
  browserMs: duration,
  rulesMs: duration,
  ruleReuseReason: z.string().transform(ruleReuseReason).optional().catch(undefined),
  ruleReuse: z
    .enum(['reused', 'partial', 'unproven', 'changed', 'full', 'cached', 'not_checked'])
    .optional()
    .catch(undefined),
  captureReused: z.boolean().optional().catch(undefined),
  actionsRequested: z.boolean().optional().catch(undefined),
});
type ToolTiming = z.infer<typeof toolTimingSchema>;
const active = new AsyncLocalStorage<{ name: string; callId: string; timing: ToolTiming }>();

/** 一次执行独享一个计时器，父子图、并发轮次和相同 callId 之间不共享数据。 */
export function withToolTiming<T>(name: string, callId: string | undefined, run: () => T): T {
  if (!callId || (name !== 'inspect_preview' && name !== 'check_rules')) return run();
  return active.run({ name, callId, timing: {} }, run);
}

/** 只随本次真实结果投影，历史补写及其他工具不继承计时。 */
export function toolTimingFields(name?: string, callId?: string) {
  const current = active.getStore();
  if (!current || current.name !== name || current.callId !== callId) return {};
  return { timing: toolTimingSchema.parse(current.timing) };
}

/** 只记策略枚举，不携带素材、路径或规则原文。 */
export function recordRuleReuse(value: NonNullable<ToolTiming['ruleReuse']>, reason?: string) {
  const current = active.getStore();
  if (current?.name !== 'check_rules') return;
  current.timing.ruleReuse = value;
  const safe = ruleReuseReason(reason);
  if (safe) current.timing.ruleReuseReason = safe;
  else delete current.timing.ruleReuseReason;
}

/** 使用单调时钟。浏览器重试累计传输等待，内部截图和操作仅代表最终返回的那次。 */
export async function measureToolPhase<T>(
  phase: 'buildWaitMs' | 'captureMs' | 'browserMs' | 'rulesMs',
  run: () => Promise<T>,
): Promise<T> {
  const current = active.getStore();
  if (!current || current.name !== (phase === 'rulesMs' ? 'check_rules' : 'inspect_preview'))
    return run();
  const start = performance.now();
  try {
    return await run();
  } finally {
    current.timing[phase] = (current.timing[phase] ?? 0) + Math.round(performance.now() - start);
  }
}

/** 禁止把浏览器原始输出、动作内容或选择器传入展示层。 */
export function recordPreviewTiming(
  actionsRequested: boolean,
  result?: 'reused' | z.infer<typeof browserTimingSchema>,
) {
  const current = active.getStore();
  if (current?.name !== 'inspect_preview') return;
  current.timing.actionsRequested = actionsRequested;
  if (result === 'reused') current.timing.captureReused = true;
  else if (result) {
    current.timing.screenshotMs = result.screenshotMs;
    if (actionsRequested) current.timing.actionsMs = result.actionsMs;
  }
}
