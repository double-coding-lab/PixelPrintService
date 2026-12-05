import { createHash } from 'node:crypto';
import { z } from 'zod';
import { normalizeRelativePath } from './paths';
import type { PixelPrintTarget } from './targets';

/** 检查配置中的输出目录，不允许将生成结果写入模板或凭据目录。 */
const outputDirectory = z.string().refine((value) => {
  try {
    const parts = normalizeRelativePath(value).split('/');
    return parts.every((part) => !part.startsWith('.') && part !== 'node_modules');
  } catch {
    return false;
  }
});

const baseConfig = z
  .object({
    version: z.string().min(1),
    project: z
      .object({ name: z.string().min(1), framework: z.string(), styleFormat: z.string() })
      .passthrough(),
    unit: z
      .object({
        figmaBase: z.number().positive().finite(),
        outputBase: z.number().positive().finite(),
        outputUnit: z.enum(['px', 'vw']),
        scale: z.number().positive().finite(),
      })
      .passthrough(),
    images: z.object({ assetsDir: outputDirectory, imageBaseUrl: z.string() }).passthrough(),
    output: z.object({ dir: outputDirectory }).passthrough(),
  })
  .passthrough();

const h5Config = baseConfig.extend({
  project: baseConfig.shape.project.extend({
    framework: z.literal('react'),
    styleFormat: z.enum(['css', 'scss']),
  }),
});

const rnConfig = baseConfig.extend({
  project: baseConfig.shape.project.extend({
    framework: z.literal('rn'),
    styleFormat: z.literal('stylesheet'),
  }),
  unit: baseConfig.shape.unit.extend({ outputUnit: z.literal('px') }),
});

const workspaceSchema = z.object({ h5: h5Config, rn: rnConfig });
export type WorkspaceConfigs = z.infer<typeof workspaceSchema>;

/** 工作区生成配置不保存平台/用户凭据；也拒绝原型污染字段。 */
function checkConfigFields(value: unknown, prefix = 'configs', depth = 0) {
  if (depth > 20) throw new Error('工作区配置层级过深');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (
    typeof value !== 'object' ||
    (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value)))
  ) {
    throw new Error('工作区配置必须是 JSON 数据');
  }
  for (const [key, item] of Object.entries(value)) {
    if (
      /^(?:proto|constructor|prototype|token|figmatoken|apikey|modelapikey|appsecret|password|authorization|cookie)$/i.test(
        key.replace(/[-_]/g, ''),
      )
    ) {
      throw new Error(`工作区配置不允许凭据或保留字段：${prefix}.${key}`);
    }
    checkConfigFields(item, `${prefix}.${key}`, depth + 1);
  }
}

/** 验证数据库中工作区的 H5/RN 配置；保留 Skill 的业务扩展字段。 */
export function parseWorkspaceConfigs(value: unknown): WorkspaceConfigs {
  checkConfigFields(value);
  const parsed = workspaceSchema.safeParse(value);
  if (!parsed.success) {
    const fields = [
      ...new Set(parsed.error.issues.map((issue) => issue.path.join('.') || 'configs')),
    ];
    throw new Error(`工作区生成配置无效：${fields.join('、')}`);
  }
  return parsed.data;
}

/** 固定一轮执行的生成配置，与后续工作区编辑分离。 */
export function createConfigSnapshot(
  configs: WorkspaceConfigs,
  target: PixelPrintTarget,
  configRevision: number,
  resourceRevisionId: string,
) {
  if (
    !['h5', 'rn'].includes(target) ||
    !Number.isSafeInteger(configRevision) ||
    configRevision < 1 ||
    !resourceRevisionId.trim()
  ) {
    throw new Error('配置修订无效');
  }
  const validated = parseWorkspaceConfigs(configs);
  const config = JSON.parse(
    JSON.stringify(validated[target]),
  ) as WorkspaceConfigs[PixelPrintTarget];
  const content = JSON.stringify(orderConfig(config));
  return {
    target,
    configRevision,
    resourceRevisionId,
    config,
    hash: createHash('sha256').update(content).digest('hex'),
  };
}

/** 按对象键稳定排序；数组保留业务顺序，输入已通过生成配置 JSON 校验。 */
function orderConfig(value: unknown, template?: unknown): unknown {
  if (Array.isArray(value))
    return value.map((item, index) =>
      orderConfig(item, Array.isArray(template) ? template[index] : undefined),
    );
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const reference =
    template && typeof template === 'object' && !Array.isArray(template)
      ? (template as Record<string, unknown>)
      : undefined;
  const keys = reference
    ? [
        ...Object.keys(reference).filter((key) => Object.hasOwn(record, key)),
        ...Object.keys(record).filter((key) => !Object.hasOwn(reference, key)),
      ]
    : Object.keys(record).sort();
  return Object.fromEntries(keys.map((key) => [key, orderConfig(record[key], reference?.[key])]));
}

/** 对完整配置字节计算摘要；调用方决定稳定排序或历史顺序。 */
function configHash(config: unknown) {
  return createHash('sha256').update(JSON.stringify(config)).digest('hex');
}

/**
 * 恢复固定配置并验证摘要，兼容旧版已校验序列和固定模板可重建的原字段顺序。
 * 每个兼容候选均使用快照本身的值；内容变化或无法重建的旧摘要继续拒绝。
 * 返回原摘要作为轮次身份，避免只因算法升级改变历史恢复基线。
 */
export function restoreConfigSnapshot(
  snapshot: ReturnType<typeof createConfigSnapshot>,
  defaults: WorkspaceConfigs,
) {
  const rebuilt = createConfigSnapshot(
    { ...defaults, [snapshot.target]: snapshot.config },
    snapshot.target,
    snapshot.configRevision,
    snapshot.resourceRevisionId,
  );
  if (!/^[a-f0-9]{64}$/.test(snapshot.hash)) throw new Error('固定配置摘要不匹配');
  if (rebuilt.hash === snapshot.hash) return rebuilt;
  const ordered = orderConfig(snapshot.config, defaults[snapshot.target]);
  const legacy = parseWorkspaceConfigs({ ...defaults, [snapshot.target]: ordered });
  const candidates = [rebuilt.config, snapshot.config, legacy[snapshot.target]];
  if (!candidates.some((config) => configHash(config) === snapshot.hash))
    throw new Error('固定配置摘要不匹配');
  return { ...rebuilt, hash: snapshot.hash };
}
