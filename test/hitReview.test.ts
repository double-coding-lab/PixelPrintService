import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { PNG } from 'pngjs';
import type { Sequelize } from 'sequelize';
import { createHitReview, type HitJudge } from '../src/functions/d2c/rules/hitReview';
import { createHitJudge } from '../src/functions/d2c/rules/learning';
import { autoReview } from '../src/functions/d2c/rules/automatic';
import { ruleRecorder } from '../src/functions/d2c/rules/record';

const input = {
  target: 'h5' as const,
  resource: 'res',
  design: 'digest',
  fileDigest: 'file',
  runId: 'run',
  sessionId: 'sid',
  scope: 'p:test',
};
const source = '<div data-node-id="1:2" style={{width:100}}>PRIVATE</div>';
const vote = {
  index: 0,
  verdict: 'false_positive' as const,
  confidence: 0.97,
  reason: '仅单层纯色且局部一致',
};
const yes: HitJudge = async () => [vote];
function png(flip = false) {
  const img = new PNG({ width: 375, height: 80 });
  for (let i = 0; i < img.data.length; i += 4) {
    const c = Math.floor(i / 4) % 375 < 50 !== flip ? 240 : 30;
    img.data.set([c, c, c, 255], i);
  }
  return PNG.sync.write(img);
}
async function fixture(t: test.TestContext, fills = ['SOLID']) {
  const dir = await mkdtemp(join(tmpdir(), 'pp-hit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = 'example',
    base = join(dir, '.d2c-cache', key);
  await mkdir(join(base, 'nodes'), { recursive: true });
  await mkdir(join(dir, 'design-reference'));
  const rect = { x: 0, y: 0, width: 375, height: 80 };
  const layer = {
    id: '1:2',
    type: 'FRAME',
    absoluteBoundingBox: { ...rect, width: 100 },
    fills: fills.map((type) => ({ type })),
    layoutSizingHorizontal: 'FILL',
  };
  const root = { id: '1:1', absoluteBoundingBox: rect, children: [layer] };
  await writeFile(join(base, 'nodes/1_1.json'), JSON.stringify({ document: root }));
  const image = png();
  await writeFile(join(dir, 'design-reference/root-1_1.png'), image);
  await writeFile(
    join(base, 'design-reference-1_1.json'),
    JSON.stringify({
      fileKey: key,
      rootNodeId: '1:1',
      sha256: createHash('sha256').update(image).digest('hex'),
    }),
  );
  const review = createHitReview(dir, 'https://www.figma.com/design/example/Test?node-id=1-1', [
    { path: 'index.tsx', content: source },
  ]);
  const capture = {
    image,
    width: 375,
    height: 80,
    mimeType: 'image/png' as const,
    truncated: false,
    errors: [],
    missingAssets: [],
  };
  return { review, capture };
}
const event = {
  id: 'review-R07',
  node: '1:2',
  mode: 'enabled' as const,
  result: 'hit' as const,
  revision: '3',
};
test('命中时单层纯色、实际截图一致，自动记一轮，后续修改不污染原证据', async (t) => {
  const { review, capture } = await fixture(t);
  const r = ruleRecorder(input, review);
  let reports = 0,
    log = '';
  const db = {
    transaction: async (fn: () => unknown) => fn(),
    query: async (sql: string, o: { replacements: Record<string, string> }) => {
      if (sql.includes('SELECT ruleId,revision,status'))
        return [{ ruleId: event.id, status: 'enabled', revision: 3 }];
      if (sql.includes('FOR UPDATE')) return [{ status: 'enabled', revision: 3 }];
      if (sql.includes('auto_report') && sql.includes('INSERT INTO d2c_rule_feedback')) reports++;
      if (sql.includes('SELECT SUM')) return [{ reports: 1 }];
      if (o.replacements.log) log = o.replacements.log;
      return [];
    },
  } as unknown as Sequelize;
  await r.load(db);
  r.review({ hits: [{ rule: 'R07', nodeId: '1:2' }] });
  await review.capture(capture, 8);
  review.track('index.tsx', '');
  await r.save(db, '', 'test', true, {
    changes: [],
    judge: async (items) => {
      assert.equal(items.length, 1);
      assert.equal(items[0].difference, 0);
      assert.equal(items[0].revision, 8);
      assert.doesNotMatch(JSON.stringify(items), /PRIVATE|1:2|base64/);
      return yes(items);
    },
  });
  assert.equal(reports, 1);
  assert.match(log, /误报复核.*review-R07.*已计入本轮/);
});
test('真实多层填充、视觉差异、低置信、模型不可用均不扣分', async (t) => {
  for (const [fills, flip, judge, reason] of [
    [['SOLID', 'GRADIENT_LINEAR'], false, yes, /缺少独立佐证/],
    [['SOLID'], true, yes, /缺少独立佐证/],
    [['SOLID'], false, async () => [{ ...vote, confidence: 0.5 }], /证据不足/],
    [['SOLID'], false, async () => [{ ...vote, verdict: 'correct' as const }], /命中合理/],
    [
      ['SOLID'],
      false,
      async () => {
        throw Error();
      },
      /模型不可用/,
    ],
  ] as const) {
    const { review, capture } = await fixture(t, [...fills]);
    review.hit(event);
    await review.capture({ ...capture, image: png(flip) }, 9);
    let count = 0;
    const lines = await review.finish(judge, async () => {
      count++;
      return undefined;
    });
    assert.equal(count, 0);
    assert.match(lines.join(''), reason);
  }
});
test('仅提示、旧代码与后续截图不混用，缺少可比证据不调用模型', async (t) => {
  const { review, capture } = await fixture(t);
  review.hit(event);
  review.hit({ id: 'ai-test', result: 'applied' });
  review.track('index.tsx', source + ' ');
  await review.capture(capture, 10);
  let calls = 0;
  const lines = await review.finish(
    async () => {
      calls++;
      return [];
    },
    async () => undefined,
  );
  assert.equal(calls, 0);
  assert.match(lines.join(''), /缺少同版可比截图/);
  assert.match(lines.join(''), /仅建议/);
});
test('布局误套固定宽度可复核；同轮多次只计一次', async (t) => {
  const { review, capture } = await fixture(t);
  for (const constraint of ['a', 'b'])
    review.hit({
      ...event,
      id: 'edit-width',
      result: 'failed',
      constraint,
      expected: 110,
      actual: 100,
    });
  await review.capture(capture, 11);
  let count = 0;
  const lines = await review.finish(
    async (items) => items.map((_, index) => ({ ...vote, index })),
    async () => {
      count++;
      return undefined;
    },
  );
  assert.equal(count, 1);
  assert.match(lines.join(''), /不重复计数/);
});
test('版本锁拦截迟到复核，两轮独立证据触发逐级降级', async () => {
  for (const [revision, status, next] of [
    [2, 'enabled', ''],
    [3, 'enabled', 'observe'],
    [3, 'observe', 'disabled'],
  ] as const) {
    const writes: string[] = [];
    const db = {
      transaction: async (fn: () => unknown) => fn(),
      query: async (sql: string, o: { replacements: Record<string, string> }) => {
        if (sql.includes('FOR UPDATE')) return [{ revision: 3, status }];
        if (sql.includes('INSERT INTO')) writes.push('report');
        if (sql.includes('SELECT SUM')) {
          assert.match(sql, /DISTINCT.*auto_report/);
          return [{ reports: 2 }];
        }
        if (sql.includes('UPDATE d2c_rule_candidate')) writes.push(o.replacements.status);
        return [];
      },
    } as unknown as Sequelize;
    await autoReview(db, input.scope, event.id, undefined, {
      revision,
      runId: 'run',
      actor: 'test',
    });
    assert.deepEqual(writes, next ? ['report', next] : []);
  }
});
test('第二模型结构错误回退第一模型，明确否决不再重试', async (t) => {
  const { review, capture } = await fixture(t);
  review.hit(event);
  await review.capture(capture, 1);
  const models = ['first', 'second'].map((MODEL_NAME) => ({
    MODEL_NAME,
    MODEL_BASE_URL: 'https://example.invalid',
    MODEL_API_KEY: 'fake',
  }));
  const seen: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { model } = JSON.parse(String(init.body));
    seen.push(model);
    const content = JSON.stringify({
      decisions: seen.length === 1 ? [] : [{ ...vote, verdict: 'correct' }],
    });
    return Response.json({ choices: [{ message: { content } }] });
  });
  for (let i = 0; i < 2; i++) await review.finish(createHitJudge(models), async () => undefined);
  assert.deepEqual(seen, ['second', 'first', 'second']);
});

test('局部截图只使用相同节点的左右两栏，排除中间分隔线', async (t) => {
  const { review, capture } = await fixture(t);
  const pair = new PNG({ width: 404, height: 160 });
  for (let y = 0; y < 160; y++)
    for (let x = 0; x < 404; x++) {
      const c = x >= 200 && x < 204 ? 120 : x % 204 < 100 ? 220 : 20;
      pair.data.set([c, c, c, 255], (y * 404 + x) * 4);
    }
  const expected = { x: 0, y: 0, width: 100, height: 80 };
  review.hit(event);
  await review.capture(
    {
      ...capture,
      width: 404,
      height: 160,
      image: PNG.sync.write(pair),
      coverage: {
        ...expected,
        mode: 'focused',
        documentHeight: 80,
        viewportHeight: 900,
        nestedScroll: false,
        comparison: { nodeId: '1:2', scale: 2, expected, actual: { ...expected, gaps: [] } },
      },
    },
    12,
  );
  let count = 0;
  await review.finish(yes, async () => {
    count++;
    return undefined;
  });
  assert.equal(count, 1);
});
