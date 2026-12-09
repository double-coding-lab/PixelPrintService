import assert from 'node:assert/strict';
import test from 'node:test';
import type { RedisClient } from '../src/hooks/tools/redis';
import { createRedisCommand } from '../src/functions/d2c/edit/store';
import { sharingFailureDetails } from '../src/functions/d2c/sharing/diagnostics';
import { TextContentError } from '../src/functions/d2c/content/store';

/** 命令失败沿用原异常；诊断只提供固定命令/原因，不序列化命令参数或上游正文。 */
test('作品Redis故障关联固定命令、保留异常身份并隐藏键和源码', async () => {
  for (const [message, errorCode] of [
    ['ERR syntax error private-source-token', 'REDIS_COMMAND_SYNTAX'],
    ['ERR unknown command private-source-token', 'REDIS_COMMAND_UNSUPPORTED'],
    ['NOPERM private-source-token', 'REDIS_PERMISSION_DENIED'],
    ['WRONGTYPE private-source-token', 'REDIS_KEY_TYPE'],
  ]) {
    const error = new Error(message);
    const adapter = {
      async sendCommand() {
        throw error;
      },
    } as unknown as RedisClient;
    const command = createRedisCommand(adapter);
    await assert.rejects(
      command('private-key', ['SET', 'private-key', 'private-source', 'PXAT', '123']),
      (value) => value === error,
    );
    const details = sharingFailureDetails(error);
    assert.equal(details.redisCommand, 'SET');
    assert.equal(details.errorCode, errorCode);
    assert.doesNotMatch(JSON.stringify(details), /private|123|PXAT/);
    assert.equal(Object.hasOwn(error, 'redisCommand'), false);
  }
});

test('未知异常不根据正文猜测Redis故障，正文错误保留固定分类及应用代码定位', () => {
  assert.equal(sharingFailureDetails(new Error('ERR syntax error secret')).errorCode, undefined);
  const error = new TextContentError('INVALID_CONFIG');
  error.stack =
    'TextContentError: private-object\n at read (/private/user/src/functions/d2c/content/runtime.ts:83:11)\n at credential (/private/token.js:1:1)';
  const details = sharingFailureDetails(error);
  assert.equal(details.contentCode, 'INVALID_CONFIG');
  assert.equal(details.location, 'src/functions/d2c/content/runtime.ts:83:11');
  assert.doesNotMatch(JSON.stringify(details), /private|token|credential/);
  const hostile = new Error();
  Object.defineProperty(hostile, 'name', {
    get() {
      throw new Error('secret');
    },
  });
  assert.doesNotThrow(() => sharingFailureDetails(hostile));
});
