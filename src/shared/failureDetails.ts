import { z } from 'zod';

/** 数据库诊断仅公开固定代码、类型、阶段和编号，不含 SQL 或绑定值。 */
export const databaseErrorCodes = [
  'ER_OUT_OF_SORTMEMORY',
  'ER_LOCK_DEADLOCK',
  'ER_LOCK_WAIT_TIMEOUT',
  'ER_CON_COUNT_ERROR',
  'ER_BAD_FIELD_ERROR',
  'ER_NO_SUCH_TABLE',
  'ER_DATA_TOO_LONG',
  'ER_NET_PACKET_TOO_LARGE',
  'ER_DUP_ENTRY',
  'ER_DISK_FULL',
  'ER_QUERY_TIMEOUT',
  'ER_SERVER_SHUTDOWN',
  'ER_ACCESS_DENIED_ERROR',
  'ER_TOO_MANY_USER_CONNECTIONS',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_SEQUENCE_TIMEOUT',
  'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
] as const;
export const databaseErrorTypes = [
  'SequelizeDatabaseError',
  'SequelizeConnectionError',
  'SequelizeConnectionAcquireTimeoutError',
  'SequelizeConnectionTimedOutError',
  'SequelizeConnectionRefusedError',
  'SequelizeHostNotFoundError',
  'SequelizeHostNotReachableError',
  'SequelizeAccessDeniedError',
  'SequelizeTimeoutError',
  'SequelizeUniqueConstraintError',
  'SequelizeForeignKeyConstraintError',
  'SequelizeExclusionConstraintError',
  'SequelizeValidationError',
] as const;
export const databaseOperations = [
  'lease.lookup_run',
  'lease.lookup_session',
  'lease.lock_admission',
  'lease.count_active',
  'lease.lock_workspace',
  'lease.lock_session',
  'lease.lock_run',
  'lease.clock',
  'lease.renew',
  'lease.write',
] as const;
export const databaseFailureSchema = z.object({
  databaseCode: z.enum(databaseErrorCodes).optional().catch(undefined),
  databaseErrorType: z.enum(databaseErrorTypes).optional().catch(undefined),
  databaseOperation: z.enum(databaseOperations).optional().catch(undefined),
  databaseTransactionPhase: z.enum(['begin', 'action', 'commit']).optional().catch(undefined),
  databaseAttempt: z.number().int().min(1).max(3).optional().catch(undefined),
  databaseErrno: z.number().int().positive().max(65535).optional().catch(undefined),
  databaseSqlState: z
    .string()
    .regex(/^[A-Z0-9]{5}$/)
    .optional()
    .catch(undefined),
});

/** 框架固定错误码由服务端分类与前端诊断共用。 */
export const frameworkErrorCodes = [
  'DEEP_ARCHIVE_EXISTS',
  'DEEP_ARCHIVE_FAILED',
  'DEEP_ARCHIVE_INVALID',
  'DEEP_ARCHIVE_LIMIT',
  'DEEP_ARCHIVE_MISSING',
  'DEEP_ARCHIVE_PAGE',
  'DEEP_ARCHIVE_PATH',
  'DEEP_ARCHIVE_UNAVAILABLE',
  'DEEP_BACKGROUND_SUBAGENT_RESULT_MISSING',
  'DEEP_BACKGROUND_SUBAGENT_SCOPE_CHANGED',
  'DEEP_BACKGROUND_SUBAGENT_UNJOINED',
  'DEEP_CHECKPOINTER_REQUIRED',
  'DEEP_CHECKPOINT_INTERRUPT_INVALID',
  'DEEP_CHECKPOINT_RECOVERY_INVALID',
  'DEEP_CHECKPOINT_RESUME_INVALID',
  'DEEP_CHECKPOINT_RESUME_MISSING',
  'DEEP_CHECKPOINT_UNFINISHED',
  'DEEP_CHECKPOINT_USAGE_INVALID',
  'DEEP_CONTEXT_BUDGET',
  'DEEP_MAX_TURNS',
  'DEEP_MESSAGE_ALREADY_APPLIED',
  'DEEP_MESSAGE_TRANSFORM_INVALID',
  'DEEP_MODEL_TOOL_ARGUMENTS_INVALID',
  'DEEP_NEW_MESSAGE_ID_REQUIRED',
  'DEEP_READ_ONLY_PATH',
  'DEEP_SKILL_DISCOVERY_FAILED',
  'DEEP_SUBAGENT_BACKGROUND_CORRUPT',
  'DEEP_SUBAGENT_BACKGROUND_INVALID',
  'DEEP_SUBAGENT_BACKGROUND_MISSING',
  'DEEP_SUBAGENT_CHECKPOINT_DELETE_DENIED',
  'DEEP_SUBAGENT_CHECKPOINT_SCOPE',
  'DEEP_SUBAGENT_MAX_TURNS',
  'DEEP_SUBAGENT_OUTPUT_LIMIT',
  'DEEP_SUBAGENT_PROGRESS_CHANGED',
  'DEEP_SUBAGENT_SAVED_FILE_MISSING',
  'DEEP_SUBAGENT_WRITE_SCOPE',
  'DEEP_SUMMARY_EMPTY',
  'DEEP_SUMMARY_INPUT_BUDGET',
  'DEEP_SUMMARY_INVALID',
  'DEEP_UNREGISTERED_TOOL',
] as const;

/** 受控脚本诊断统一使用固定枚举，禁止回显上游响应或任意异常文本。 */
export const scriptReasonLabels = {
  NODE_NOT_FOUND: '目标节点不存在',
  IMAGE_NOT_FOUND: '未返回节点导出图片地址',
  INVALID_ARGUMENT: '导出参数不符合约定',
  CREDENTIAL_MISSING: '设计平台凭据缺失',
  HTTP_ERROR: '上游请求失败',
  NETWORK_ERROR: '上游网络异常',
  HOST_NOT_ALLOWED: '资源主机未获允许',
  RESPONSE_TOO_LARGE: '图片或响应超过大小上限',
  REDIRECT_BLOCKED: '资源重定向被阻止',
  INVALID_JSON: '上游返回的内容不是有效 JSON',
  FILE_SYSTEM_ERROR: '导出文件读写失败',
  REPORTED_ERROR: '上游报告错误或渲染资源告警',
  INVALID_OUTPUT: '导出响应或图片内容无效',
  PROCESS_FAILED: '受控脚本进程失败',
} as const;
export const scriptPhaseLabels = {
  request: '发送请求',
  response: '校验响应',
  body: '读取响应正文或图片',
  node_lookup: '定位节点导出图片',
  cache: '读取或更新缓存',
  output: '保存导出结果',
  process: '执行受控脚本',
} as const;
export const scriptReasonSchema = z.enum(
  Object.keys(scriptReasonLabels) as [
    keyof typeof scriptReasonLabels,
    ...Array<keyof typeof scriptReasonLabels>,
  ],
);
export const scriptPhaseSchema = z.enum(
  Object.keys(scriptPhaseLabels) as [
    keyof typeof scriptPhaseLabels,
    ...Array<keyof typeof scriptPhaseLabels>,
  ],
);
export const publicScriptFailureFields = {
  scriptReason: scriptReasonSchema.optional().catch(undefined),
  scriptPhase: scriptPhaseSchema.optional().catch(undefined),
};

/** 展示及复制共用安全投影；旧记录缺失时不补造原因。 */
export function scriptFailureFacts(value: unknown): [string, string][] {
  const details = readFailureDetails(value);
  const facts: [string, string][] = [];
  if (details?.scriptReason)
    facts.push([
      '导出/脚本原因',
      `${scriptReasonLabels[details.scriptReason]}（${details.scriptReason}）`,
    ]);
  if (details?.scriptPhase)
    facts.push(['失败环节', `${scriptPhaseLabels[details.scriptPhase]}（${details.scriptPhase}）`]);
  return facts;
}

/** 公开诊断仅含固定错误类型、系统码和执行阶段，不接受异常正文、源码或堆栈。 */
export const failureDetailsSchema = z.object({
  ...publicScriptFailureFields,
  ...databaseFailureSchema.shape,
  errorType: z
    .enum([
      'Error',
      'TypeError',
      'RangeError',
      'SyntaxError',
      'ReferenceError',
      'AggregateError',
      'AbortError',
      'RunExecutionError',
      'SubagentExecutionError',
      'ToolInvocationError',
      'ToolInputParsingException',
      'GraphRecursionError',
      'InvalidUpdateError',
      'APIConnectionTimeoutError',
      'APIConnectionError',
      'APIUserAbortError',
      'StorageOperationError',
      'TextContentError',
      'StorageError',
    ])
    .optional()
    .catch(undefined),
  causeCode: z
    .enum([
      'ECONNREFUSED',
      'ECONNRESET',
      'ENOTFOUND',
      'EAI_AGAIN',
      'ETIMEDOUT',
      'ABORT_ERR',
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
    ])
    .optional()
    .catch(undefined),
  frameworkCode: z.enum(frameworkErrorCodes).optional().catch(undefined),
  statusCode: z.number().int().min(100).max(599).optional().catch(undefined),
  subagentPhase: z.enum(['start', 'execute', 'settle', 'observe']).optional().catch(undefined),
});
export type FailureDetails = z.infer<typeof failureDetailsSchema>;

/** 缺少安全诊断时保持未知；不把任意字符串或历史未知原因推测为具体故障。 */
export function readFailureDetails(value: unknown): FailureDetails | undefined {
  const parsed = failureDetailsSchema.safeParse(value);
  if (!parsed.success) return;
  const fields = Object.fromEntries(
    Object.entries(parsed.data).filter(([, item]) => item !== undefined),
  );
  return Object.keys(fields).length ? fields : undefined;
}

/** 只根据可信错误码与 HTTP 状态细化提示，兼容历史会话。 */
export function credentialFailureText(code: unknown, statusCode: unknown) {
  if (code !== 'CREDENTIAL_UNAVAILABLE') return undefined;
  if (statusCode === 401)
    return {
      message: '设计平台拒绝了当前凭据（HTTP 401）',
      suggestion:
        'Token 可能已过期、被撤销或填写错误。请打开当前环境的「设置 → 连接设计平台」，在对应平台重新保存个人 Token，再继续原会话。',
    };
  if (statusCode === 403)
    return {
      message: '当前凭据无权访问设计平台资源（HTTP 403）',
      suggestion:
        '请检查 Token 的读取权限，以及本人是否有权访问该设计稿；如更新 Token，请在当前环境的「设置 → 连接设计平台」重新保存后继续原会话。',
    };
  return undefined;
}
