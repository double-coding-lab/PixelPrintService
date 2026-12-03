import assert from 'node:assert/strict';
import test from 'node:test';
import { versionRetryRequest } from '../web/src/workspace/VersionsPanel';
import type { VersionMetadata } from '../web/src/workspace/types';

test('上传失败能重试冻结版本，无法冻结的版本不发起无效重试', () => {
  const version: VersionMetadata = {
    versionId: 'v1',
    clientRequestId: 'auto:first-generation:v1',
    name: '首页',
    status: 'failed',
    target: 'h5',
    sourceFileRevision: 2,
    validationSummary: { status: 'passed' },
    createdAt: '2026-12-03T03:00:00Z',
    error: { message: '版本打包未完成，请重试' },
  };
  assert.equal(versionRetryRequest(version)?.baseFileRevision, 2);
  version.error = { message: '产物超出版本包限额', retryable: false };
  assert.equal(versionRetryRequest(version), null);
});
