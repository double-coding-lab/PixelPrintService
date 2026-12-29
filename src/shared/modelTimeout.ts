import { z } from 'zod';

export const modelTimeoutMs = z.number().int().min(1000).max(600000);
export const modelTimeoutsSchema = z
  .object({
    firstChunkTimeoutMs: modelTimeoutMs.default(45000),
    requestTimeoutMs: modelTimeoutMs.default(180000),
  })
  .strict();

export const modelSourceSchema = z.enum(['platform', 'user']);
export const diagnosticModelSchema = z
  .string()
  .regex(/^[\w.-][\w./:-]{0,127}$/)
  .refine((name) => !name.includes('//') && !/^(?:sk-|figd_|bearer|token|api[-_]?key)/i.test(name));
export const modelWaitSchema = z.object({
  model: diagnosticModelSchema,
  source: modelSourceSchema,
  limitMs: modelTimeoutMs,
  attempt: z.number().int().min(1).max(3),
});

/** 时间线和诊断共用固定提示，不回显网关错误或未经校验的连接信息。 */
export function modelTimeoutText(
  code: 'MODEL_FIRST_CHUNK_TIMEOUT' | 'MODEL_REQUEST_TIMEOUT',
  value: unknown,
) {
  const first = code === 'MODEL_FIRST_CHUNK_TIMEOUT';
  const parsed = modelWaitSchema.safeParse(value);
  if (!parsed.success) return first ? '等待模型首包超时' : '模型请求总时长超限';
  const { source, model, limitMs, attempt } = parsed.data;
  return (
    (source === 'user' ? '个人' : '平台') +
    '模型 ' +
    model +
    (first ? ' 首包超时' : ' 请求总超时') +
    '（第 ' +
    attempt +
    ' 次尝试，限时 ' +
    limitMs / 1000 +
    ' 秒）'
  );
}
