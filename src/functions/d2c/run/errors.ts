import { modelWaitSchema, modelTimeoutText } from '../../../shared/modelTimeout';
import {
  ModelRequestEncodingError,
  requestEncodingFailure,
  type RequestEncodingDiagnostic,
} from './agent/requestEncoding';
import {
  credentialFailureText,
  databaseFailureSchema,
  frameworkErrorCodes,
  publicScriptFailureFields,
  scriptReasonSchema,
  scriptPhaseSchema,
} from '../../../shared/failureDetails';
import { TextContentError } from '../content/store';
import {
  CheckpointVerificationError,
  verificationSchema,
  type VerificationDiagnostic,
} from '../content/checkpointVerification';
import { databaseDiagnostics } from '@/common/databaseDiagnostics';
import {
  SliceDiagnosticError,
  sliceDiagnosticSchema,
  type SliceDiagnostics,
} from './sliceDiagnostics';
import { StorageError } from '@/hooks/tools/storage';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { diagnoseGatewayFailure, type GatewayDiagnostics } from './gatewayDiagnostics';

/** 对外只使用固定原因与建议，原始异常通过 Error.cause 留在服务端内存。 */
const reasons = {
  EXECUTION_FAILED: ['任务执行失败', '请提供排查编号，由服务端日志定位失败阶段。'],
  PREPARATION_FAILED: ['执行上下文准备失败', '请检查会话配置、资源副本与历史记录。'],
  HISTORY_INVALID: ['对话工具历史不完整，无法继续执行', '请核对上轮中断记录，暂勿反复发送继续。'],
  RESOURCE_RESTORE_FAILED: ['固定资源或会话文件恢复失败', '请检查对象存储、资源摘要及执行目录。'],
  MODEL_UNAVAILABLE: ['本轮固定模型当前不可用', '请核对 RuntimeConfig 中的模型名称及接口地址。'],
  MODEL_FIRST_CHUNK_TIMEOUT: ['等待模型首包超时', '可稍后重试，或选择其他可用模型。'],
  MODEL_REQUEST_TIMEOUT: ['模型请求总时长超限', '请缩小单次任务范围，或选择其他可用模型重试。'],
  MODEL_REQUEST_FAILED: ['模型请求失败', '请检查模型网关和服务端模型配置。'],
  MODEL_REQUEST_ENCODING_FAILED: [
    '模型请求编码错误',
    '请按排查编号核对请求编码摘要与网关转发正文。',
  ],
  MODEL_RESPONSE_INVALID: [
    '模型返回的工具调用格式无效',
    '模型多次未能给出有效工具参数，已保存产物保留，请核对工具契约后继续。',
  ],
  SUBAGENT_FAILED: [
    '子任务执行或结果交接失败',
    '已保存文件和扫描报告保留，请结合排查编号检查子任务执行与结果交接。',
  ],
  SUBAGENT_REQUEST_LIMIT: [
    '子任务达到局部模型请求次数上限，局部交付未完成',
    '已保存产物保留，主 Agent 可沿原上下文接续完成；此限额仅作用于当前子任务，整轮共享请求预算由 d2c.execution.maxTurns 单独控制。',
  ],
  SUBAGENT_OUTPUT_LIMIT: [
    '子任务达到局部输出上限，局部交付未完成',
    '已保存产物保留，主 Agent 可沿原上下文接续完成或缩小子任务；截断内容不作为完整交付，整轮共享请求预算由 d2c.execution.maxTurns 单独控制。',
  ],
  MODEL_EMPTY_RESPONSE: [
    '模型连续返回空回复，任务未完成',
    '已保存文件和工具结果保留，可继续当前任务；请核对模型网关的可见输出及输出长度限制。',
  ],
  MODEL_OUTPUT_LIMIT: [
    '模型输出被长度上限截断',
    '请拆分本轮生成内容，或联系模型网关维护者核对默认输出限制；截断的工具参数不会执行。',
  ],
  MODEL_REQUEST_LIMIT: [
    '本轮模型请求次数已达到上限，执行已中断',
    '已保存文件和对话仍会保留，可继续当前任务；复杂任务可提高 RuntimeConfig d2c.execution.maxTurns，主任务、子任务及摘要共享此限额。',
  ],
  MODEL_AUTH_FAILED: ['模型网关鉴权失败', '请检查 RuntimeConfig 中的模型调用凭据。'],
  MODEL_RATE_LIMITED: ['模型网关请求受限', '请核对模型配额，稍后再试。'],
  NETWORK_TIMEOUT: ['目标服务连接或响应超时', '请检查目标服务、代理连接和执行超时配置。'],
  NETWORK_UNAVAILABLE: ['无法连接目标服务', '请检查域名解析、目标服务和外网代理连接。'],
  TLS_CERTIFICATE_FAILED: [
    'HTTPS 证书校验失败',
    '请核对部署可信 CA 与 Node 系统证书配置，不要关闭 TLS 校验。',
  ],
  CONTEXT_LIMIT: [
    '当前模型请求超过上下文预算或摘要未能收敛',
    '已接入自动摘要；请检查单条输入、固定提示及摘要结果是否超过本轮预算。',
  ],
  TOOL_FAILED: ['受控工具执行失败', '请结合工具名称和排查编号检查服务端日志。'],
  TOOL_ARGUMENT_INVALID: [
    '工具参数组合无效',
    '请按工具反馈核对命令与参数组合，已保存产物保留；此错误不代表页面规则检查失败。',
  ],
  SCRIPT_OUTPUT_INVALID: [
    '固定脚本输出不完整或格式无效',
    '请检查脚本输出是否完整且符合 JSON 契约；无需重复确认切图。',
  ],
  SCRIPT_FAILED: ['固定脚本执行失败', '请核对脚本依赖、外网代理及设计稿访问权限。'],
  SCRIPT_TIMEOUT: ['固定脚本执行超时', '请检查代理和外网连接，再核对任务执行限额。'],
  SLICE_ALIGNMENT_FAILED: [
    '目标主题与切图基线未完整对齐',
    '请核对切图工具反馈中的缺失图层、基线与目标节点，已完成切图可继续复用。',
  ],
  FIGMA_REQUEST_FAILED: ['Figma 请求或响应校验失败', '请检查设计稿权限、Figma 凭据与代理连接。'],
  FIGMA_EXPORT_URL_MISSING: [
    '有图层暂未取得 Figma 导出地址',
    '已保留完成的切图。请按切图清单定位缺图，可补切指定图层后继续。',
  ],
  FIGMA_ADDRESS_MISSING: ['会话尚未绑定有效 Figma 地址', '请在会话中配置有效设计稿地址。'],
  CREDENTIAL_UNAVAILABLE: ['Figma 凭据不可用', '请检查本人凭据配置及服务端加密材料。'],
  VALIDATION_FAILED: ['生成产物未通过规则检查', '请检查源码、前置切图证据和规则报告。'],
  DELIVERY_INCOMPLETE: [
    '页面生成尚未完成，已保留当前进度',
    '已在原上下文尝试补齐缺失文件；可继续当前任务，已保存的扫描、切图和源码仍会保留。',
  ],
  CONFIRMATION_REQUIRED: ['生成流程需要人工确认', '请核对切图或业务问题；完整确认恢复仍待接入。'],
  CHECKPOINT_VERIFY_UNAVAILABLE: [
    '检查点上传后暂时无法回读',
    '系统将在剩余额度内尝试恢复。如未自动恢复，请稍后继续任务。',
  ],
  STORAGE_FAILED: ['执行数据保存或读取失败', '请检查数据库、对象存储及文件修订状态。'],
  LEASE_LOST: ['本轮执行资格已失效', '请检查租约、服务重启或并发状态。'],
  RUN_TIMEOUT: ['任务达到执行时间限制，已中断', '已保存文件仍会保留，可继续当前任务。'],
  WORKER_INTERRUPTED: ['后台任务已中断', '请核对服务退出或停止操作，已保存文件仍会保留。'],
} as const;

export type FailureCode = keyof typeof reasons;

/** 精确映射固定局部限额；调用方须先验证来源，不匹配前缀或异常正文。 */
export function subagentLimitFailureCode(code: unknown) {
  if (code === 'DEEP_SUBAGENT_MAX_TURNS') return 'SUBAGENT_REQUEST_LIMIT' as const;
  if (code === 'DEEP_SUBAGENT_OUTPUT_LIMIT') return 'SUBAGENT_OUTPUT_LIMIT' as const;
}

export type FailureStage = 'prepare' | 'model' | 'tool' | 'validation' | 'storage' | 'worker';
export type FailureTool =
  | 'import_lottie'
  | 'prepare_slices'
  | 'list_files'
  | 'report_progress'
  | 'read_file'
  | 'write_file'
  | 'edit_file'
  | 'delete_file'
  | 'figma'
  | 'ask_user'
  | 'delegate_agent'
  | 'wait_subagents'
  | 'check_rules'
  | 'build_preview'
  | 'inspect_preview'
  | 'read_browser_diagnostics'
  | 'request_click_test';
export type FailureCommand =
  | 'verify-token'
  | 'cache-check'
  | 'fetch-node'
  | 'inspect-node'
  | 'export-image'
  | 'screenshot';
export type FailureContext = {
  modelWait?: z.infer<typeof modelWaitSchema>;
  stage: FailureStage;
  tool?: FailureTool;
  command?: FailureCommand;
  requiresUser?: boolean;
  /** 仅供服务端诊断；公开失败投影不包含文件路径或原始参数。 */
  feedback?: {
    code: string;
    originalCode: string;
    path?: string;
    resource?: boolean;
  };
};

const contextSchema = z.object({
  modelWait: modelWaitSchema.optional().catch(undefined),
  requiresUser: z.boolean().optional(),
  stage: z.enum(['prepare', 'model', 'tool', 'validation', 'storage', 'worker']),
  tool: z
    .enum([
      'import_lottie',
      'prepare_slices',
      'list_files',
      'report_progress',
      'read_file',
      'write_file',
      'edit_file',
      'delete_file',
      'figma',
      'delegate_agent',
      'wait_subagents',
      'ask_user',
      'check_rules',
      'build_preview',
      'inspect_preview',
      'read_browser_diagnostics',
      'request_click_test',
    ])
    .optional(),
  command: z
    .enum([
      'verify-token',
      'cache-check',
      'fetch-node',
      'inspect-node',
      'export-image',
      'screenshot',
    ])
    .optional(),
});

/** 公开字段只接受已知枚举，说明文字始终从固定原因表重建。 */
export const runFailureSchema = contextSchema
  .extend({
    ...databaseFailureSchema.shape,
    ...publicScriptFailureFields,
    errorId: z.string().uuid(),
    code: z.enum(Object.keys(reasons) as [FailureCode, ...FailureCode[]]),
    statusCode: z.number().int().min(100).max(599).optional(),
  })
  .transform((value) => ({
    ...value,
    message:
      value.code === 'MODEL_FIRST_CHUNK_TIMEOUT' || value.code === 'MODEL_REQUEST_TIMEOUT'
        ? modelTimeoutText(value.code, value.modelWait)
        : (credentialFailureText(value.code, value.statusCode)?.message ?? reasons[value.code][0]),
    suggestion:
      credentialFailureText(value.code, value.statusCode)?.suggestion ?? reasons[value.code][1],
  }));

export type RunFailure = z.output<typeof runFailureSchema>;

/** 只记录平台已定义的完整常量；新常量须显式加入，不按 DEEP_ 前缀放行。 */
export { frameworkErrorCodes };
export type FrameworkCode = (typeof frameworkErrorCodes)[number];
const frameworkCodeSchema = z.enum(frameworkErrorCodes);
const errorTypeSchema = z.enum([
  'APIError',
  'TimeoutError',
  'APIConnectionTimeoutError',
  'APIConnectionError',
  'APIUserAbortError',
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'URIError',
  'EvalError',
  'AggregateError',
  'AbortError',
  'RunExecutionError',
  'StorageOperationError',
  'TextContentError',
  'SubagentExecutionError',
  'StorageError',
  'HistoryConversionError',
  'ToolInvocationError',
  'ToolInputParsingException',
  'GraphRecursionError',
  'InvalidUpdateError',
  'GraphInterrupt',
  'NodeInterrupt',
]);
export type DiagnosticErrorType = z.infer<typeof errorTypeSchema>;
const subagentContextSchema = z.object({
  agentId: z.string().uuid(),
  role: z.enum(['design', 'review', 'rule_scan', 'ui']),
  phase: z.enum(['start', 'execute', 'settle', 'observe']),
});
export type SubagentExecutionContext = z.infer<typeof subagentContextSchema>;

/** 子任务上下文只进入后台日志；固定消息与原始 cause 不包含委派参数。 */
export class SubagentExecutionError extends Error {
  constructor(
    public readonly context: SubagentExecutionContext,
    cause: unknown,
  ) {
    super('子任务执行或结果交接失败', { cause });
    this.name = 'SubagentExecutionError';
  }
}

const scriptDiagnosticSchema = z.object({
  scriptReason: scriptReasonSchema,
  scriptPhase: scriptPhaseSchema,
  nodeId: z
    .string()
    .regex(/^\d{1,20}:\d{1,20}$/)
    .optional(),
  statusCode: z.number().int().min(100).max(599).optional(),
  causeCode: z
    .enum([
      'ENOENT',
      'EACCES',
      'EPERM',
      'ENOSPC',
      'EROFS',
      'EMFILE',
      'AbortError',
      'TimeoutError',
      'ETIMEDOUT',
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_HEADERS_TIMEOUT',
      'ECONNRESET',
      'ECONNREFUSED',
      'ENOTFOUND',
      'EAI_AGAIN',
      'UND_ERR_SOCKET',
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      'SELF_SIGNED_CERT_IN_CHAIN',
      'CERT_HAS_EXPIRED',
      'DEPTH_ZERO_SELF_SIGNED_CERT',
      'ERR_TLS_CERT_ALTNAME_INVALID',
    ])
    .optional(),
});
export type ScriptDiagnostics = z.infer<typeof scriptDiagnosticSchema>;

/** 固定脚本失败仅投影枚举、状态和节点编号，原始输出留在私有 cause 链。 */
export class ScriptFailureError extends Error {
  readonly diagnostics: ScriptDiagnostics;
  constructor(diagnostics: ScriptDiagnostics, cause?: unknown) {
    super('固定脚本失败诊断', { cause });
    this.diagnostics = scriptDiagnosticSchema.parse(diagnostics);
  }
}

export type RunFailureReport = {
  failure: RunFailure;
  runId?: string;
  sessionId?: string;
  diagnostics: GatewayDiagnostics &
    z.infer<typeof databaseFailureSchema> &
    Partial<Omit<ScriptDiagnostics, 'causeCode'>> & {
      requestEncoding?: RequestEncodingDiagnostic;
      slice?: SliceDiagnostics;
      frameworkCode?: FrameworkCode;
      errorType?: DiagnosticErrorType;
      subagentId?: string;
      subagentRole?: SubagentExecutionContext['role'];
      subagentPhase?: SubagentExecutionContext['phase'];
      causeCode?: string;
      statusCode?: number;
      exitCode?: number;
      location?: string;
      storageOperation?: 'upload' | 'write_binary' | 'write_text';
      artifactPath?: string;
      bytes?: number;
      contentCode?: TextContentError['code'];
      checkpointVerification?: VerificationDiagnostic;
      storageStage?: string;
      storageReason?: string;
      storageCode?: number;
      feedbackCode?: string;
      originalFeedbackCode?: string;
      readPath?: string;
      resource?: boolean;
    };
};

/** 存储调用上下文仅供后台日志诊断，不进入公开失败事件。 */
export class StorageOperationError extends Error {
  constructor(
    public readonly operation: 'upload' | 'write_binary' | 'write_text',
    public readonly artifactPath: string,
    public readonly bytes: number,
    cause: unknown,
  ) {
    super('存储操作失败', { cause });
  }
}

/** 只关联一次失败的对象身份；不保留错误正文，也不延长错误对象生命周期。 */
const failureOccurrences = new WeakMap<object, string>();

/** 有界遍历 cause，防止循环引用或异常 getter 阻断原有失败处理。 */
function failureChain(error: unknown): object[] {
  const chain: object[] = [];
  const seen = new Set<object>();
  let current = error;
  while (current && typeof current === 'object' && chain.length < 16 && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    try {
      current = 'cause' in current ? current.cause : undefined;
    } catch {
      break;
    }
  }
  return chain;
}

/** 每次实际模型请求失败都创建新身份，即使 SDK 重用了同一个 Error 对象。 */
export function beginFailureOccurrence(error: unknown): void {
  const id = randomUUID();
  for (const item of failureChain(error)) failureOccurrences.set(item, id);
}

/** 同一错误向外包装或跨层记录时复用排查编号，避免把一次失败算成多次。 */
function failureOccurrenceId(error: unknown): string {
  const chain = failureChain(error);
  const id = chain.map((item) => failureOccurrences.get(item)).find(Boolean) ?? randomUUID();
  for (const item of chain) failureOccurrences.set(item, id);
  return id;
}

/** 仅允许平台自己定义的固定原因，拒绝任意异常正文与上游响应。 */
const storageReasons = new Set([
  'Storage 文件服务环境无效',
  'Storage 响应超过大小限制',
  'Storage 响应为空',
  'Storage 文件所属环境不匹配',
  'Storage 文件标识无效',
  'Storage 文件下载地址无效',
  'Storage 文件配置读取失败',
  'RuntimeConfig d2c.storage 或 limits.uploadBytes 配置无效',
  '文件为空或超过 RuntimeConfig/简单上传大小限制',
  '文件名或类型无效',
  'Storage 文件令牌请求失败',
  'Storage 文件令牌返回无效',
  'Storage 文件上传失败',
  'Storage 文件上传返回无效',
  'Storage 文件令牌请求或解析失败',
  'Storage 文件上传请求或解析失败',
  'Storage 文件下载失败',
  'Storage 文件大小或摘要不一致',
  'Storage 文件定位、请求或内容无效',
]);

/** 保存可信错误分类与上下文，禁止把 cause 的消息、正文或命令参数当成公开说明。 */
export class RunExecutionError extends Error {
  constructor(
    public readonly code: FailureCode,
    public readonly context: FailureContext,
    cause?: unknown,
  ) {
    super(reasons[code][0], { cause });
    this.name = 'RunExecutionError';
  }
}

/** 添加外层上下文但保留内层已知失败分类，供工具、SDK 与执行器逐层传递。 */
export function executionError(error: unknown, code: FailureCode, context: FailureContext) {
  return error instanceof RunExecutionError
    ? new RunExecutionError(error.code, { ...context, ...error.context }, error)
    : new RunExecutionError(code, context, error);
}

/** 从有限 cause 链选取可安全记录的数值和网络码，不序列化原始 Error 或任意字符串。 */
export function diagnoseRunFailure(
  error: unknown,
  code: FailureCode = 'EXECUTION_FAILED',
  context: FailureContext = { stage: 'worker' },
): RunFailureReport {
  let current = error;
  let classified: RunExecutionError | undefined;
  let localLimit: ReturnType<typeof subagentLimitFailureCode>;
  let trustedChain = true;
  let encodingInvalid = false;
  const seen = new Set<unknown>();
  const diagnostics: RunFailureReport['diagnostics'] = databaseDiagnostics(error);
  const genericCodes = new Set<FailureCode>([
    'EXECUTION_FAILED',
    'MODEL_REQUEST_FAILED',
    'TOOL_FAILED',
    'SUBAGENT_FAILED',
  ]);
  const priorityCodes = new Set<FailureCode>([
    'STORAGE_FAILED',
    'LEASE_LOST',
    'RUN_TIMEOUT',
    'WORKER_INTERRUPTED',
    'MODEL_FIRST_CHUNK_TIMEOUT',
    'MODEL_REQUEST_TIMEOUT',
    'NETWORK_TIMEOUT',
    'NETWORK_UNAVAILABLE',
    'TLS_CERTIFICATE_FAILED',
  ]);
  const allowedCodes = new Set([
    'ECONNREFUSED',
    'ECONNRESET',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ETIMEDOUT',
    'EHOSTUNREACH',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_SOCKET',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'CERT_HAS_EXPIRED',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'ERR_TLS_CERT_ALTNAME_INVALID',
    'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
    'MODULE_NOT_FOUND',
    'ERR_MODULE_NOT_FOUND',
    'ENOENT',
    'EACCES',
    'ENOSPC',
    'ENOMEM',
  ]);
  for (let depth = 0; current && typeof current === 'object' && depth < 8; depth++) {
    if (seen.has(current)) break;
    seen.add(current);
    diagnostics.requestEncoding ??= requestEncodingFailure(current);
    encodingInvalid ||= current instanceof ModelRequestEncodingError;
    trustedChain &&= current instanceof Error;
    if (
      current instanceof RunExecutionError &&
      (!classified ||
        (!priorityCodes.has(classified.code) && priorityCodes.has(current.code)) ||
        (genericCodes.has(classified.code) && !genericCodes.has(current.code)) ||
        (current.code === 'MODEL_REQUEST_FAILED' &&
          ['EXECUTION_FAILED', 'TOOL_FAILED', 'SUBAGENT_FAILED'].includes(classified.code)) ||
        (['SUBAGENT_REQUEST_LIMIT', 'SUBAGENT_OUTPUT_LIMIT'].includes(classified.code) &&
          ![
            'SUBAGENT_REQUEST_LIMIT',
            'SUBAGENT_OUTPUT_LIMIT',
            'EXECUTION_FAILED',
            'SUBAGENT_FAILED',
            'TOOL_FAILED',
          ].includes(current.code)))
    )
      classified = current;
    if (current instanceof SubagentExecutionError && diagnostics.subagentId === undefined) {
      const parsed = subagentContextSchema.safeParse(current.context);
      if (parsed.success) {
        diagnostics.subagentId = parsed.data.agentId;
        diagnostics.subagentRole = parsed.data.role;
        diagnostics.subagentPhase = parsed.data.phase;
      }
    }
    if (current instanceof RunExecutionError && current.context.feedback) {
      const feedback = current.context.feedback;
      const allowedFeedback =
        /^(?:FILE_NOT_FOUND|NON_TEXT_FILE|FILE_DELETE_NOT_ALLOWED|FIGMA_CACHE_INCOMPLETE|FIGMA_NODE_NOT_FOUND|FIGMA_IMAGE_NOT_FOUND|SLICE_EXPORT_INCOMPLETE|INVALID_ARGUMENT|MODEL_VIEW_REPLAY|FIGMA_ARGUMENT_CONFLICT|RULES_FAILED|NETWORK_RETRY|RATE_LIMITED|RATE_LIMIT_WAIT|ACCESS_REQUIRED|RESOURCE_UNAVAILABLE|TLS_REQUIRED|CONFIRMATION_REQUIRED|RETRY_EXHAUSTED|ADJUSTMENT_EXHAUSTED)$/;
      if (allowedFeedback.test(feedback.code)) diagnostics.feedbackCode ??= feedback.code;
      if (allowedFeedback.test(feedback.originalCode))
        diagnostics.originalFeedbackCode ??= feedback.originalCode;
      const relative = feedback.path?.replace(/^\/(?:resources|history)\//, '');
      if (
        current.context.tool === 'read_file' &&
        relative &&
        relative.length <= 1024 &&
        !/[:\\\x00-\x1f\x7f?#%]/.test(relative) &&
        !relative.startsWith('/') &&
        !relative.split('/').some((part) => !part || part === '.' || part === '..')
      ) {
        diagnostics.readPath ??= feedback.path;
        if (typeof feedback.resource === 'boolean') diagnostics.resource ??= feedback.resource;
      }
    }
    if (current instanceof SliceDiagnosticError) {
      const parsed = sliceDiagnosticSchema.safeParse(current.diagnostic);
      if (parsed.success) diagnostics.slice ??= parsed.data;
    }
    if (current instanceof ScriptFailureError) {
      const parsed = scriptDiagnosticSchema.safeParse(current.diagnostics);
      if (parsed.success) Object.assign(diagnostics, parsed.data);
    }
    if (current instanceof TextContentError) diagnostics.contentCode ??= current.code;
    if (trustedChain && current instanceof CheckpointVerificationError) {
      const parsed = verificationSchema.safeParse(current.verification);
      if (parsed.success) diagnostics.checkpointVerification ??= parsed.data;
    }
    if (current instanceof StorageOperationError) {
      diagnostics.storageOperation ??= current.operation;
      const relative = current.artifactPath;
      if (
        relative.length <= 1024 &&
        !/[:\\\x00-\x1f\x7f?#]/.test(relative) &&
        !relative.startsWith('/') &&
        !relative.split('/').some((part) => part === '..')
      )
        diagnostics.artifactPath ??= relative;
      if (Number.isSafeInteger(current.bytes) && current.bytes >= 0)
        diagnostics.bytes ??= current.bytes;
    }
    if (current instanceof StorageError) {
      if (current.networkCode && allowedCodes.has(current.networkCode))
        diagnostics.causeCode ??= current.networkCode;
      if (['config', 'token', 'upload', 'download'].includes(current.stage))
        diagnostics.storageStage ??= current.stage;
      if (storageReasons.has(current.message)) diagnostics.storageReason ??= current.message;
      if (Number.isSafeInteger(current.code) && current.code! >= 0 && current.code! <= 2147483647)
        diagnostics.storageCode ??= current.code;
    }

    const value = current as {
      code?: unknown;
      status?: unknown;
      statusCode?: unknown;
      cause?: unknown;
      stack?: unknown;
      message?: unknown;
      name?: unknown;
    };
    const framework = frameworkCodeSchema.safeParse(value.message);
    const frameworkCode = framework.success ? framework : frameworkCodeSchema.safeParse(value.code);
    if (frameworkCode.success) diagnostics.frameworkCode = frameworkCode.data;
    if (trustedChain && frameworkCode.success)
      localLimit ??= subagentLimitFailureCode(frameworkCode.data);
    const errorType = errorTypeSchema.safeParse(
      current instanceof StorageOperationError
        ? 'StorageOperationError'
        : current instanceof Error &&
            [
              'APIError',
              'APIConnectionTimeoutError',
              'APIConnectionError',
              'APIUserAbortError',
            ].includes(current.constructor.name)
          ? current.constructor.name
          : value.name,
    );
    if (errorType.success) diagnostics.errorType = errorType.data;
    const status = value.statusCode ?? value.status;
    if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599)
      diagnostics.statusCode ??= status;
    if (typeof value.code === 'string' && allowedCodes.has(value.code))
      diagnostics.causeCode ??= value.code;
    if (
      typeof value.code === 'number' &&
      Number.isInteger(value.code) &&
      value.code >= 0 &&
      value.code <= 255
    )
      diagnostics.exitCode ??= value.code;
    /** 只保留已知源码文件名与行列号，不记录原始堆栈、绝对路径或异常消息。 */
    if (typeof value.stack === 'string') {
      const location = value.stack
        .slice(0, 65536)
        .split('\n')
        .slice(1)
        .join('\n')
        .match(
          /(?:src\/functions\/d2c\/(?:run\/(?:agent\/[A-Za-z][A-Za-z0-9_-]{0,63}|agent|execute|tools|worker|workspace|persistence|leases|history)|session\/(?:messages|service|access))\.ts|dist\/index\.js):\d{1,8}:\d{1,8}(?!\d)/,
        );
      if (location) diagnostics.location = location[0];
    }
    current = value.cause;
  }
  let selectedCode = classified?.code ?? code;
  const selectedContext = { ...context, ...classified?.context };
  if (selectedContext.stage === 'model') Object.assign(diagnostics, diagnoseGatewayFailure(error));
  /** 网络码和 HTTP 状态只在相应请求阶段细化固定原因，不根据上游正文猜测错误。 */
  if (
    !priorityCodes.has(selectedCode) &&
    (selectedContext.stage === 'model' || selectedContext.stage === 'tool')
  ) {
    if (diagnostics.causeCode?.includes('TIMEOUT') || diagnostics.causeCode === 'ETIMEDOUT')
      selectedCode = 'NETWORK_TIMEOUT';
    else if (diagnostics.causeCode && /CERT|SIGNATURE/.test(diagnostics.causeCode))
      selectedCode = 'TLS_CERTIFICATE_FAILED';
    else if (
      diagnostics.causeCode &&
      ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH'].includes(
        diagnostics.causeCode,
      )
    )
      selectedCode = 'NETWORK_UNAVAILABLE';
    else if (selectedContext.stage === 'model' && [401, 403].includes(diagnostics.statusCode ?? 0))
      selectedCode = 'MODEL_AUTH_FAILED';
    else if (selectedContext.stage === 'model' && diagnostics.statusCode === 429)
      selectedCode = 'MODEL_RATE_LIMITED';
  }
  if (
    (diagnostics.contentCode || diagnostics.storageOperation) &&
    [
      'EXECUTION_FAILED',
      'TOOL_FAILED',
      'SUBAGENT_FAILED',
      'SUBAGENT_REQUEST_LIMIT',
      'SUBAGENT_OUTPUT_LIMIT',
    ].includes(selectedCode)
  ) {
    selectedCode = 'STORAGE_FAILED';
    selectedContext.stage = 'storage';
  }
  /** 只有可信 cause 链上的精确局部码可细化通用失败，真实模型/存储/停止分类优先。 */
  if (localLimit && ['EXECUTION_FAILED', 'TOOL_FAILED', 'SUBAGENT_FAILED'].includes(selectedCode))
    selectedCode = localLimit;
  if (
    ['MODEL_REQUEST_FAILED', 'EXECUTION_FAILED'].includes(selectedCode) &&
    (encodingInvalid ||
      diagnostics.gatewayCode === 'json_parse_error' ||
      diagnostics.gatewayReason === '网关报告模型请求 JSON 或 Unicode 编码无效')
  ) {
    selectedCode = 'MODEL_REQUEST_ENCODING_FAILED';
    selectedContext.stage = 'model';
  }
  if (
    selectedCode === 'STORAGE_FAILED' &&
    diagnostics.contentCode === 'VERIFY_FAILED' &&
    diagnostics.checkpointVerification?.retryable
  ) {
    selectedCode = 'CHECKPOINT_VERIFY_UNAVAILABLE';
    selectedContext.stage = 'storage';
  }
  const failure = runFailureSchema.parse({
    errorId: failureOccurrenceId(error),
    ...(diagnostics.scriptReason ? { scriptReason: diagnostics.scriptReason } : {}),
    ...(diagnostics.scriptPhase ? { scriptPhase: diagnostics.scriptPhase } : {}),
    code: selectedCode,
    ...databaseDiagnostics(error),
    ...selectedContext,
    ...(diagnostics.statusCode ? { statusCode: diagnostics.statusCode } : {}),
  });
  return { failure, diagnostics };
}
