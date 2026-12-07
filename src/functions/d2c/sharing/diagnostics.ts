import { databaseDiagnostics } from '@/common/databaseDiagnostics';

const errorTypes = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'DataCloneError',
  'SequelizeDatabaseError',
  'SequelizeConnectionError',
  'SequelizeConnectionAcquireTimeoutError',
]);
const fixedErrors = new Set([
  'EDIT_REDIS_ATOMIC_UNAVAILABLE',
  'REDIS_ATOMIC_UNAVAILABLE',
  'ORDERED_READ_KEY_MISSING',
]);

/** 仅输出固定类型和数据库白名单元数据；异常正文、SQL、源码与存储定位不进入日志。 */
export function sharingFailureDetails(error: unknown) {
  let errorType = 'unknown';
  let errorCode: string | undefined;
  try {
    if (error instanceof Error) {
      if (errorTypes.has(error.name)) errorType = error.name;
      if (fixedErrors.has(error.message)) errorCode = error.message;
    }
  } catch {
    // 第三方异常对象的 getter 不能覆盖原请求的失败结果。
  }
  return { errorType, ...(errorCode ? { errorCode } : {}), ...databaseDiagnostics(error) };
}
