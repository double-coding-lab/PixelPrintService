import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { runRulesReport } from '../src/functions/d2c/run/rulesWorkspace';

const valid = { ok: true, checked: ['R1'], skipped: [], violations: [], warnings: [] };
const output = JSON.stringify(valid);
const mapping = { original: output, directory: '/copy', workspace: '/source', references: 1 };

test('映射副本报告截断时只重跑副本，成功后再合并', async () => {
  let attempts = 0;
  const result = await runRulesReport(
    async () => ({ code: 0, output: ++attempts === 1 ? '{"ok":' : output }),
    mapping,
  );
  assert.equal(attempts, 2);
  assert.equal(result?.code, 0);
  assert.equal(JSON.parse(result!.output).ok, true);
});

test('无效报告、退出码冲突和检查范围不一致都不能放行', async () => {
  for (const bad of [
    { code: 0, output: '{}' },
    { code: 1, output },
    { code: 0, output: JSON.stringify({ ...valid, checked: ['R2'] }) },
  ]) {
    let attempts = 0;
    assert.equal(
      await runRulesReport(async () => {
        attempts++;
        return bad;
      }, mapping),
      undefined,
    );
    assert.equal(attempts, 2);
  }
});

test('真实违规和执行异常都不重试', async () => {
  let attempts = 0;
  const violation = {
    code: 1,
    output: JSON.stringify({ ...valid, ok: false, violations: [{ rule: 'R1' }] }),
  };
  assert.deepEqual(
    await runRulesReport(async () => {
      attempts++;
      return violation;
    }),
    violation,
  );
  const abort = new Error('aborted');
  await assert.rejects(
    runRulesReport(async () => {
      attempts++;
      throw abort;
    }),
    abort,
  );
  assert.equal(attempts, 2);
});
