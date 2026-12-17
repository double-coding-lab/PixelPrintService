import test from 'node:test';
import assert from 'node:assert/strict';
import type { Sequelize } from 'sequelize';
import { autoReview, promotion, reportedCandidate } from '../src/functions/d2c/rules/automatic';
import {
  changeTracker,
  resumedFeedback,
  assess,
  audit,
  draftId,
  createAuditor,
} from '../src/functions/d2c/rules/learning';
import { ruleRecorder } from '../src/functions/d2c/rules/record';

const ok = {
  confidence: 0.9,
  general: true,
  correct: true,
  supported: true,
  duplicate: false,
  conflict: false,
  safe: true,
};
const draft = { name: '背景遮挡正文', guidance: '检查装饰图层位于可见文字的下方。' };
const id = draftId(draft);
const run = {
  scope: 't:pixelprint-public',
  sessionId: 's',
  runId: 'r',
  resource: 'res',
  fileDigest: 'first',
  target: 'h5' as const,
};
test('review independently checks safety, evidence, duplicates and confidence', async (t) => {
  assert.equal(assess(ok).approved, true);
  for (const patch of [
    { confidence: 0.899 },
    { general: false },
    { correct: false },
    { supported: false },
    { duplicate: true },
    { conflict: true },
    { safe: false },
  ])
    assert.equal(assess({ ...ok, ...patch }).approved, false);
  assert.throws(() => assess({ ...ok, status: 'enabled' }));
  assert.throws(() => assess({ ...ok, confidence: '95%' }));
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://example.invalid/v1/chat/completions');
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, 'same-model');
    const payload = JSON.parse(body.messages[1].content);
    assert.equal(payload.builtins, 'R01');
    assert.equal(payload.candidate.guidance, draft.guidance);
    assert.ok(!payload.feedback.includes('secret.example'));
    return Response.json({ choices: [{ message: { content: JSON.stringify(ok) } }] });
  });
  const decision = await audit(
    { baseURL: 'https://example.invalid/v1', apiKey: 'key', name: 'same-model' },
    '数字看不到 https://secret.example',
    'R01',
    { candidate: draft, others: [], changes: ['z-index'], hits: [] },
  );
  assert.equal(decision.approved, true);
});

test('public preset keeps measurement gates in addition to independent AI approvals', () => {
  const t = { checks: 20, hits: 5, designs: 2, reports: 0, samples: 3 };
  const a = { samples: 3, designs: 2, disputes: 0 };
  assert.equal(promotion('edit-width', t, a)?.status, 'enabled');
  assert.equal(promotion('edit-width', { ...t, hits: 4 }, a), undefined);
  assert.equal(promotion(id, { ...t, checks: 0, hits: 0 }, a)?.status, 'enabled');
  for (const patch of [{ samples: 2 }, { designs: 1 }, { disputes: 1 }])
    assert.equal(promotion(id, t, { ...a, ...patch }), undefined);
  assert.equal(promotion(id, { ...t, reports: 1 }, a), undefined);
  assert.equal(reportedCandidate('audit-' + id, [{ ruleId: 'audit-' + id }]), id);
  assert.equal(reportedCandidate('audit-' + id, []), undefined);
});

test('public candidates observe before use, require different designs, demote on reports and respect manual revisions', async () => {
  const row = { status: 'pending', revision: 1, history: [{ draft }] };
  const votes = new Map<string, { revision: string; fileDigest?: string }>();
  let reports = 0;
  let log = '';
  let locked = false;
  const db = {
    transaction: async (fn: () => Promise<unknown>) => {
      locked = true;
      try {
        return await fn();
      } finally {
        locked = false;
      }
    },
    query: async (sql: string, { replacements: r }: { replacements: Record<string, string> }) => {
      if (sql.includes('FROM d2c_rule_candidate')) return [{ ...row, ruleId: id }];
      if (sql.startsWith('INSERT INTO d2c_rule_event') && r.auditId) {
        assert.ok(locked);
        if (!votes.has(r.runId)) votes.set(r.runId, JSON.parse(r.evidence)[0]);
      }
      if (r.log) log = r.log;
      if (sql.includes(' reports')) return [{ reports }];
      if (sql.includes(' disputes')) {
        const valid = [...votes.values()].filter((v) => v.revision === r.revision && v.fileDigest);
        return [
          {
            samples: valid.length,
            designs: new Set(valid.map((v) => v.fileDigest)).size,
            disputes: 0,
          },
        ];
      }
      if (sql.startsWith('UPDATE d2c_rule_candidate')) {
        assert.equal(r.revision, String(row.revision));
        row.status = r.status;
        row.revision++;
      }
      return [];
    },
  } as unknown as Sequelize;
  async function correct(runId: string, fileDigest?: string) {
    const rec = ruleRecorder({ ...run, runId, fileDigest });
    await rec.load(db);
    assert.equal(rec.guidance(), '');
    await rec.save(db, '数字看不到', 'actor', true, {
      changes: ['z-index'],
      distill: async () => ({ ...draft, guidance: '替换为本轮不同内容' }),
      audit: async (input) => {
        assert.ok(!locked);
        assert.equal(input.candidate.guidance, draft.guidance);
        return assess(ok);
      },
    });
    assert.match(log, /AI 审核 90 分/);
  }
  await correct('one', 'a');
  assert.equal(row.status, 'observe');
  await correct('one', 'a');
  await correct('two', 'a');
  await correct('three', 'a');
  await correct('missing');
  assert.equal(row.status, 'observe');
  await correct('four', 'b');
  assert.equal(row.status, 'enabled');
  const rec = ruleRecorder(run);
  await rec.load(db);
  assert.ok(rec.guidance().includes(draft.guidance));
  assert.equal(rec.groups.get(id)?.events[0].result, 'applied');
  reports = 2;
  await autoReview(db, run.scope, id);
  assert.equal(row.status, 'observe');
  await autoReview(db, run.scope, id, { ...run, revision: 2, ...assess(ok) });
  assert.equal(row.status, 'observe');
  assert.equal(votes.has(run.runId), false);
  await autoReview(db, run.scope, id);
  assert.equal(row.status, 'disabled');
  await autoReview(db, run.scope, id, { ...run, revision: row.revision, ...assess(ok) });
  assert.equal(row.status, 'disabled');
});

test('a later high score cannot override a disputed pending candidate', async () => {
  const db = {
    transaction: async (fn: () => Promise<unknown>) => fn(),
    query: async (sql: string) => {
      if (sql.includes('FOR UPDATE')) return [{ revision: 1, status: 'pending' }];
      if (sql.startsWith('SELECT runId')) return [{ runId: 'previous' }];
      assert.ok(sql.startsWith('INSERT INTO d2c_rule_event'));
      return [];
    },
  } as unknown as Sequelize;
  assert.match(
    (await autoReview(db, run.scope, id, { ...run, revision: 1, ...assess(ok) })) ?? '',
    /争议/,
  );
});

test('second reviewer uses its own key, falls back once only on failure and honors personal bindings', async (t) => {
  const configs = ['first', 'second', 'third'].map((name) => ({
    MODEL_BASE_URL: 'https://' + name + '.invalid/v1',
    MODEL_NAME: name,
    MODEL_API_KEY: name + '-key',
  }));
  const input = { candidate: draft, others: [], hits: [], changes: ['z-index'] };
  let calls: string[] = [];
  let mode = 'pass';
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const name = JSON.parse(String(init.body)).model;
    calls.push(name);
    assert.equal(url, 'https://' + name + '.invalid/v1/chat/completions');
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer ' + name + '-key');
    if (mode === 'down' || (name === 'second' && mode === 'http'))
      return new Response(null, { status: 503 });
    if (name === 'second' && mode === 'timeout') throw new DOMException('Timeout', 'TimeoutError');
    const result =
      name === 'second' && mode === 'reject'
        ? { ...ok, conflict: true }
        : name === 'second' && mode === 'low'
          ? { ...ok, confidence: 0.8 }
          : name === 'second' && mode === 'bad'
            ? {}
            : ok;
    return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
  });
  const review = createAuditor(configs, '文字被遮挡', 'R01');
  for (mode of ['pass', 'reject', 'low', 'timeout', 'http', 'bad']) {
    calls = [];
    const result = await review(input);
    const fallback = ['timeout', 'http', 'bad'].includes(mode);
    assert.equal(result.approved, !['reject', 'low'].includes(mode));
    assert.deepEqual(calls, fallback ? ['second', 'first'] : ['second']);
    assert.equal(result.reason.includes('回退'), fallback);
  }
  mode = 'down';
  calls = [];
  await assert.rejects(review(input), /第二模型不可用，第一模型不可用/);
  assert.deepEqual(calls, ['second', 'first']);
  mode = 'pass';
  calls = [];
  await createAuditor(configs.slice(0, 1), '反馈', 'R01')(input);
  assert.deepEqual(calls, ['first']);
  calls = [];
  await createAuditor(configs, '反馈', 'R01', {
    name: 'bound',
    apiKey: 'bound-key',
    baseURL: 'https://bound.invalid/v1',
  })(input);
  assert.deepEqual(calls, ['bound']);
});
test('resume follows only the linked original user text, without attachments', async () => {
  const entries = [
    {
      kind: 'message',
      runId: 'original',
      sdkItem: {
        role: 'user',
        content: [
          { type: 'input_text', text: '数字不可见' },
          { type: 'input_image', text: 'hidden' },
        ],
      },
    },
    { kind: 'message', runId: 'other', sdkItem: { role: 'user', content: '其他需求' } },
    { kind: 'stage', runId: 'next', sdkItem: { role: 'user', content: '继续' } },
  ];
  assert.equal(await resumedFeedback('next', entries, async () => 'original'), '数字不可见');
  assert.equal(await resumedFeedback('next', entries, async () => 'next'), '');
  assert.equal(await resumedFeedback('missing', entries, async () => null), '');
});
test('only concrete changes supplement a valid verdict and never bypass vetoes', () => {
  const content = '.private {position: static; z-index: 1; color:red;}';
  const tracker = changeTracker([{ path: 'a', content }]);
  tracker.track('a', '.private {position: relative; z-index: 1; color:var(--private);}');
  assert.deepEqual(tracker.details(), ['position 移除 static', 'position 新增 relative']);
  tracker.track('a', content);
  assert.deepEqual(tracker.details(), []);
  const low = { ...ok, name: '多余标题', confidence: 0.35 };
  assert.equal(assess(low).approved, false);
  assert.equal(assess(low, true).approved, true);
  assert.equal(assess({ ...low, safe: false }, true).approved, false);
  assert.equal(assess({ ...low, conflict: true }, true).approved, false);
});
test('DeepSeek short requests disable thinking and reject truncated JSON', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    assert.deepEqual(body.thinking, { type: 'disabled' });
    assert.equal(body.max_tokens, 2048);
    assert.equal(body.chat_template_kwargs, undefined);
    return Response.json({
      choices: [{ finish_reason: 'length', message: { content: JSON.stringify(ok) } }],
    });
  });
  await assert.rejects(
    audit(
      { name: 'deepseek-v4.1-flash', apiKey: 'test', baseURL: 'https://example.invalid' },
      '用户反馈',
      'R01',
      { candidate: draft, others: [], changes: [], hits: [] },
    ),
    /truncated/,
  );
});
