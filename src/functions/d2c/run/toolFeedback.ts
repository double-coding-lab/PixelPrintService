import { z } from 'zod';
import { RunExecutionError, type FailureCode, type FailureContext } from './errors';

const definitions = {
  EDIT_REVISION_CONFLICT: [
    'adjust',
    '文件已变化，本次未修改。请重新read_file获取当前内容和sha256，再定位需替换片段。',
  ],
  EDIT_MATCH_INVALID: [
    'adjust',
    '原片段不存在、匹配多次或多个片段重叠，本次未修改。请重新读取并补充上下文，使oldText恰好匹配一次；不要盲目重写整个文件。',
  ],
  NON_TEXT_FILE: [
    'adjust',
    '此文件不能作为 UTF-8 文本读取。图片请使用 PNG、JPEG 或 WebP 原图路径读取；其他二进制文件只核对文件信息，不按文本分页。',
  ],
  INVALID_ASSET_URL: [
    'adjust',
    '源码包含本地图片引用，未写入或验收。RN 使用 source={{uri: 完整URL}}，xTaro 使用 src 字符串。请读取.d2c-cache/<设计稿fileKey>/asset-urls.json，用images中已登记的完整URL替换；禁止localhost、127.0.0.1和webapp占位前缀，不追加static目录。主Agent和子Agent遵循同一规则。',
  ],
  DELEGATION_TASK_TOO_LARGE: [
    'adjust',
    '委派说明 task 超过 8000 个 UTF-8 字节（中文通常每字 3 字节）。请缩短为目标、nodeId、必要约束和资料路径，由子 Agent 使用工具读取详细资料；不要复制 Skill、源码或节点 JSON。子任务尚未启动，可调整后重新委派。',
  ],
  UI_DELEGATION_NOT_APPLICABLE: [
    'adjust',
    'UI 子 Agent 只接受真实 sub- 分块，请提供对应 nodeId 并遵循 Skill 的 micro-sub 例外；无 sub- 页面由主 Agent 读取 Rule-Scan 报告后直接生成源码，不得把页面根的虚拟扫描块当作 UI 分块。',
  ],
  BLOCK_DIRECTORY_INVALID: [
    'adjust',
    'blocks 下的区块目录必须使用小写英文字母、数字和连字符，例如 more-benefits。物理目录不要再添加 sub- 前缀；请先确定英文别名并同步 writePaths、import 和报告路径；Figma 中文图层名与 nodeId 保留，在 .d2c-tasks.md 记录映射。未写入文件。',
  ],
  FILE_WRITE_NOT_ALLOWED: [
    'adjust',
    '此路径是受保护的配置、缓存或规则报告，未执行写入。请将执行进度记入页面目录的 .d2c-tasks.md，源码写入正常产物目录；缓存和检查报告由平台工具生成。',
  ],
  FILE_DELETE_NOT_ALLOWED: [
    'adjust',
    '仅允许删除源码；图片、附件、配置和内部缓存受保护，本次未删除文件。节点缓存由平台维护，需要补全节点时使用设计工具 fetch-node 后重新读取，不要删除缓存来改变校验范围或绕过规则。图片引用请读取最新图片地址表修正，不要删除、重切已保存图片。',
  ],
  FILE_NOT_FOUND: ['adjust', '文件不存在，请核对 resource 和实际文件列表，不要重复猜测路径。'],
  FIGMA_NODE_NOT_FOUND: [
    'adjust',
    'Figma 未返回此节点。请核对 nodeId，用已保存的根节点缓存查找真实子节点后调整参数；若根节点已删除，请用户更新设计稿地址。',
  ],
  FIGMA_IMAGE_NOT_FOUND: [
    'adjust',
    'Figma 未返回此节点的图片地址。请核对真实节点、导出格式及切图清单后调整，不要反复请求同一无效节点。',
  ],
  FIGMA_EXPORT_FILE_MISSING: [
    'adjust',
    '导图脚本未提供可用图片文件。请核对已保存图片、节点和导出参数后调整；不要原样重复调用或修改页面源码来修复导图问题。',
  ],
  FIGMA_CACHE_INCOMPLETE: [
    'adjust',
    '根节点缓存不完整，请先 figma fetch-node 获取会话绑定的完整根节点（不要传 depth），再 inspect-node 或检查规则；不能把被截断节点当作空节点。',
  ],
  FIGMA_ARGUMENT_CONFLICT: ['adjust', 'Figma 参数组合无效，本次未执行。请按具体字段提示调整。'],
  SLICE_NAMES_REQUIRED: [
    'adjust',
    '切图需要补全英文语义名称；请按 needsNames 提供 names 映射后继续，键使用基线 nodeId 或原图层名，值使用简短英文文件名。本次尚未导出或保存图片，无需重导出已有图片。清单分批返回时累计 names 映射后继续。',
  ],
  SLICE_EXPORT_INCOMPLETE: [
    'adjust',
    '部分图层暂时拿不到导出地址，已完成的切图可继续使用。读取 path 指向的部分清单，按 missingExports 定点检查或补切，先处理可继续的区块。不要重复提交相同的批量切图，也不要猜图片地址。仍缺图时标明受影响区域，保留草稿。',
  ],
  SLICE_ALIGNMENT_REQUIRED: [
    'adjust',
    '目标主题与切图基线未能完整对齐，请读取缺失图层并核对 baseUrl 和目标节点。独立页面请显式传 baseUrl 为本次 figmaUrl；同一页面多主题需核对真实对应图层，不能用基线图片冒充目标主题。无需用户重新授权或原样重试。',
  ],
  MODEL_VIEW_REPLAY: [
    'adjust',
    '写入被拒绝，文件未变。历史摘要不能作为源码。先用 read_file 核对目标文件，已有正确代码就继续验收；缺失或只剩占位说明时，从原始材料恢复完整代码，禁止重放摘要。',
  ],
  INVALID_ARGUMENT: ['adjust', '工具参数无效，请按工具约定调整参数后再调用。'],
  RULES_FAILED: ['adjust', '规则检查未通过，请读取检查报告并修复源码后重查。'],
  NETWORK_RETRY: ['retry', '目标服务暂时不可用，可有限重试；写入结果未知时先核对已有文件。'],
  RATE_LIMITED: ['retry', '目标服务限流，请遵守等待时间后有限重试。'],
  RATE_LIMIT_WAIT: ['user', '目标服务要求较长等待时间，请稍后再继续，不提前重试。'],
  ACCESS_REQUIRED: ['user', '目标服务拒绝访问，请检查凭据、设计稿及资源访问权限。'],
  RESOURCE_UNAVAILABLE: ['user', '目标资源不可用，请核对设计稿地址、节点和访问权限。'],
  TLS_REQUIRED: ['user', 'HTTPS 信任校验失败，请检查部署 CA 与网络环境。'],
  CONFIRMATION_REQUIRED: ['user', '需要用户确认切图或尺寸告警，当前不会伪造确认。'],
  RETRY_EXHAUSTED: ['user', '本轮工具重试次数已用完，请处理服务或网络问题后再继续。'],
  ADJUSTMENT_EXHAUSTED: ['user', '本轮同类工具纠错次数已用完，请核对文件和参数后再继续。'],
} as const;
export type ToolFeedbackCode = keyof typeof definitions;

const sliceNameSchema = z.object({
  nodeId: z.string().max(256),
  name: z.string().max(200),
  parentName: z.string().max(200).nullable(),
});
const sliceNamesLimit = 50;

/** 对外只投影固定分类和提示，不读取上游错误正文来决定分类。 */
export const toolFeedbackSchema = z
  .preprocess(
    (input) => {
      // 旧反馈中的同名附加字段原本不属于合同；继续忽略，不能使历史反馈失效或改类。
      if (input && typeof input === 'object' && !Array.isArray(input)) {
        const { needsNames, needsNamesTotal, ...value } = input as Record<string, unknown>;
        if (value.code !== 'SLICE_NAMES_REQUIRED') return value;
      }
      return input;
    },
    z.object({
      type: z.literal('tool_feedback'),
      ok: z.literal(false),
      code: z.enum(Object.keys(definitions) as [ToolFeedbackCode, ...ToolFeedbackCode[]]),
      retryAfterMs: z.number().int().min(0).max(300000).optional(),
      path: z.string().max(1024).optional(),
      resource: z.boolean().optional(),
      detail: z.string().max(2000).optional(),
      needsNames: z.array(sliceNameSchema).max(sliceNamesLimit).optional(),
      needsNamesTotal: z.number().int().positive().optional(),
    }),
  )
  .transform(({ needsNames, needsNamesTotal, ...value }) => ({
    ...value,
    ...(value.code === 'SLICE_NAMES_REQUIRED'
      ? { needsNames, needsNamesTotal, hint: definitions.SLICE_NAMES_REQUIRED[1] }
      : {}),
    action: definitions[value.code][0],
    message: definitions[value.code][1] + (value.detail ? ` ${value.detail}` : ''),
    retryable: definitions[value.code][0] === 'retry',
  }));
export type ToolFeedback = z.output<typeof toolFeedbackSchema>;

/** 构造可传给模型的工具结果；false 表示操作未成功，不代表整轮必须终止。 */
export function toolFeedback(
  code: ToolFeedbackCode,
  extra: { path?: string; resource?: boolean; retryAfterMs?: number; detail?: string } = {},
) {
  return toolFeedbackSchema.parse({ type: 'tool_feedback', ok: false, code, ...extra });
}

/** 命名预检只保留有界的真实节点字段；总数用于分批补齐，不混入原始节点或SDK数据。 */
export function sliceNamesRequiredFeedback(needsNames: readonly z.infer<typeof sliceNameSchema>[]) {
  return toolFeedbackSchema.parse({
    type: 'tool_feedback',
    ok: false,
    code: 'SLICE_NAMES_REQUIRED',
    needsNames: needsNames.slice(0, sliceNamesLimit).map(({ nodeId, name, parentName }) => ({
      nodeId: nodeId.slice(0, 256),
      name: name.slice(0, 200),
      parentName: parentName === null ? null : parentName.slice(0, 200),
    })),
    needsNamesTotal: needsNames.length,
  });
}

/** 只解析可信工具返回的结构化反馈，普通正文和任意错误字符串不参与分类。 */
export function readToolFeedback(output: unknown): ToolFeedback | undefined {
  /** SDK 会把字符串工具结果封装为 text 对象；只拆单个文本块，不拼接图片或文件。 */
  const block = Array.isArray(output) && output.length === 1 ? output[0] : output;
  if (block && typeof block === 'object' && ['text', 'input_text'].includes(block.type))
    output = block.text;
  if (typeof output !== 'string') return;
  try {
    const result = toolFeedbackSchema.safeParse(JSON.parse(output));
    return result.success ? result.data : undefined;
  } catch {
    return;
  }
}

/** 可纠正或需用户处理的问题与必须中断的运行异常使用不同类型。 */
export class ToolIssue extends Error {
  constructor(
    public readonly feedback: ToolFeedback,
    public readonly failure: RunExecutionError,
  ) {
    super(feedback.message);
    this.name = 'ToolIssue';
  }
}

/** 将工具问题绑定固定失败码，需用户处理时用于本轮结算与前端提示。 */
export function toolIssue(
  code: ToolFeedbackCode,
  failureCode: FailureCode,
  context: FailureContext,
  extra: { retryAfterMs?: number; path?: string; resource?: boolean; detail?: string } = {},
  cause?: unknown,
) {
  return new ToolIssue(
    toolFeedback(code, extra),
    new RunExecutionError(failureCode, { ...context, requiresUser: true }, cause),
  );
}
