import assert from 'node:assert/strict';
import test from 'node:test';
import { rulePerformance, visualFeedback } from '../src/functions/d2c/rules/performance';
import { ruleRecorder } from '../src/functions/d2c/rules/record';
import { layoutChecksFromCache } from '../src/functions/d2c/preview/layoutBaseline';

test('分阶段统计调用次数、累计和峰值，异常仍计时，结果随本轮证据保存', async () => {
  const recorder = ruleRecorder({
    target: 'h5',
    runId: 'run',
    sessionId: 's',
    scope: 'p:e',
    resource: 'res',
  });
  const { sample, measure, costs } = recorder.timing;
  for (const ms of [12.25, 4, NaN, -1]) sample('layout', ms);
  assert.deepEqual(costs.stages.layout, { calls: 2, totalMs: 16.25, maxMs: 12.25 });
  await assert.rejects(
    measure('block', async () => {
      throw Error('block failed');
    }),
    /block failed/,
  );
  assert.equal(costs.stages.block?.calls, 1);
  assert.equal(rulePerformance().costs.stages.block, undefined);
  costs.limited = 2;
  let saved;
  const db = {
    async query(_sql: string, { replacements }: { replacements: { log?: string } }) {
      if (replacements.log) saved = JSON.parse(replacements.log)[0].costs;
      return [];
    },
  };
  await recorder.save(db as unknown as Parameters<typeof recorder.save>[0], '', 'e', false);
  assert.deepEqual(saved, costs);
});

test('相同视觉偏差每个修订只提示一次，跨修订最多两次，按页面、节点和规则隔离', () => {
  const filter = visualFeedback();
  const hit = { id: 'UI-TYPE', node: '1:2', result: 'warning', expected: 16, actual: 18 } as const;
  assert.deepEqual(filter('one', 1, [hit]), { warnings: [hit], limited: 0 });
  assert.equal(filter('one', 1, [hit]).limited, 1);
  assert.equal(filter('one', 2, [hit]).warnings.length, 1);
  assert.equal(filter('one', 3, [hit]).limited, 1);
  assert.equal(filter('two', 3, [hit]).warnings.length, 1);
  assert.equal(
    filter('one', 3, [
      { ...hit, node: '1:3' },
      { ...hit, id: 'UI-RESPONSIVE' },
    ]).warnings.length,
    2,
  );
  assert.equal(filter('one', 4, [{ ...hit, actual: 17 }]).warnings.length, 1);
  filter('one', 4, [{ ...hit, result: 'passed' }]);
  assert.equal(filter('one', 4, [{ ...hit, actual: 17 }]).warnings.length, 1);
  const many = Array.from({ length: 9 }, (_, i) => ({ ...hit, node: '2:' + i }));
  assert.equal(filter('one', 5, many).warnings.length, 8);
  assert.deepEqual(filter('one', 5, many), { warnings: [many[8]], limited: 8 });
});

test('局部布局在应用 32 项上限前筛选子树，缺失目标时不检查旁支', () => {
  const frame = (id: string) => ({
    id,
    type: 'FRAME',
    layoutSizingHorizontal: 'FIXED',
    absoluteBoundingBox: { x: 0, y: 0, width: 200, height: 40 },
  });
  const root = {
    ...frame('1:1'),
    children: [
      ...Array.from({ length: 40 }, (_, i) => frame('2:' + i)),
      { ...frame('1:2'), children: [frame('1:3')] },
    ],
  };
  assert.equal(layoutChecksFromCache(root, root.id).length, 32);
  assert.deepEqual(
    layoutChecksFromCache(root, root.id, '1:2').map((x) => x.selector),
    ['[data-node-id="1:2"]', '[data-node-id="1:3"]'],
  );
  assert.deepEqual(layoutChecksFromCache(root, root.id, '1:5'), []);
});
