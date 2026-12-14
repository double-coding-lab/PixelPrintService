import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { StorageError } from '../src/hooks/tools/storage';
import {
  isMissingImageAsset,
  missingImageGuidance,
} from '../src/functions/d2c/utils/missingImageAsset';

test('缺失图片只认可下载阶段的可信404，cause有界且不吞取消和非图片错误', () => {
  const file = { kind: 'asset', path: 'static/a.png', objectLocator: { mimeType: 'image/png' } };
  const missing = new StorageError('download', 'NOT_FOUND', 404);
  assert.equal(isMissingImageAsset(file, new Error('wrapper', { cause: missing })), true);
  for (const error of [
    new StorageError('upload', 'NOT_FOUND', 404),
    new StorageError('download', 'ACCESS_DENIED', 403),
    new Error('404'),
    new DOMException('cancel', 'AbortError'),
  ])
    assert.equal(isMissingImageAsset(file, error), false);
  assert.equal(isMissingImageAsset({ ...file, kind: 'source' }, missing), false);
  assert.equal(isMissingImageAsset({ ...file, objectLocator: null }, missing), false);
  const cycle = new Error('cycle');
  cycle.cause = cycle;
  assert.equal(isMissingImageAsset(file, cycle), false);
});

test('缺图指令允许继续任务、不强制恢复且不混淆编译和视觉验收', () => {
  assert.equal(missingImageGuidance([]), '');
  const text = missingImageGuidance(['static/a.png']);
  assert.ok(text.includes('static/a.png'));
  assert.ok(text.includes('不要求先恢复图片'));
  assert.ok(text.includes('只有用户要求补图'));
  assert.ok(text.includes('空白图'));
  assert.ok(text.includes('编译通过不代表'));
});
