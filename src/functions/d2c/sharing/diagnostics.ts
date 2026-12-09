import { redisFailureCommand } from '../edit/store';
import { TextContentError } from '../content/store';
import { databaseDiagnostics } from '@/common/databaseDiagnostics';

const errorTypes = new Set([
  'Error',
  'TextContentError',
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
  let location: string | undefined;
  let contentCode: string | undefined;
  try {
    if (error instanceof Error) {
      if (errorTypes.has(error.name)) errorType = error.name;
      if (fixedErrors.has(error.message)) errorCode = error.message;
      if (error instanceof TextContentError) contentCode = error.code;
      const redisCommand = redisFailureCommand(error);
      if (redisCommand) {
        if (/^ERR syntax error(?:$|\s)/.test(error.message)) errorCode = 'REDIS_COMMAND_SYNTAX';
        else if (/^ERR unknown command(?:$|\s)/.test(error.message))
          errorCode = 'REDIS_COMMAND_UNSUPPORTED';
        else if (/^NOPERM(?:$|\s)/.test(error.message)) errorCode = 'REDIS_PERMISSION_DENIED';
        else if (/^WRONGTYPE(?:$|\s)/.test(error.message)) errorCode = 'REDIS_KEY_TYPE';
      }
      location = error.stack
        ?.split('\n')
        .slice(1)
        .join('\n')
        .match(
          /(?:src\/functions\/d2c\/(?:edit\/(?:store|service)|sharing\/runtime|preview\/session|content\/(?:store|runtime|backend)|utils\/orderedRead)\.ts|dist\/index\.js):\d+:\d+/,
        )?.[0];
    }
  } catch {
    // 第三方异常对象的 getter 不能覆盖原请求的失败结果。
  }
  const redisCommand = redisFailureCommand(error);
  return {
    errorType,
    ...(errorCode ? { errorCode } : {}),
    ...(redisCommand ? { redisCommand } : {}),
    ...(contentCode ? { contentCode } : {}),
    ...(location ? { location } : {}),
    ...databaseDiagnostics(error),
  };
}
