import { autoReview, decide, reportedCandidate } from '../src/functions/d2c/rules/automatic';
import { designFileDigest } from '../src/functions/d2c/rules/record';
import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import type { Sequelize } from 'sequelize';
import { readCatalog } from '../src/functions/d2c/rules/catalog';
import { ruleRecorder, scopeKey } from '../src/functions/d2c/rules/record';
import ruleRoutes, { transitions } from '../src/functions/d2c/rules/routes';
import { appPath, readAppRoute } from '../web/src/workspace/appRoutes';

test('catalog deduplicates shared IDs but retains target differences', async () => {
  const list = await readCatalog('pixelprint');
  assert.equal(list.length, 73);
  assert.equal(new Set(list.map((r) => r.id)).size, list.length);
  assert.equal(list.filter((r) => r.kind === 'automatic').length, 18);
  assert.equal(list.filter((r) => r.kind === 'soft').length, 13);
  assert.equal(list.filter((r) => r.kind === 'hard').length, 42);
  assert.deepEqual(
    ['visual', 'structure', 'assets', 'delivery', 'reliability'].map(
      (c) => list.filter((r) => r.category === c).length,
    ),
    [51, 7, 6, 4, 5],
  );
  assert.equal(list.find((r) => r.id === 'SLICE-MERGE')?.category, 'visual');
  assert.equal(list.find((r) => r.id === 'SLICE-SHARE')?.category, 'assets');
  const get = (id: string) => list.find((r) => r.id === id)!;
  assert.ok(get('R22').action.includes('不阻断'));
  assert.notEqual(get('R08').descriptions.h5, get('R08').descriptions.rn);
  assert.equal(get('RN04').descriptions.h5, undefined);
  assert.equal(
    appPath(readAppRoute(new URL('https://pp.test/rules?kind=soft'))),
    '/rules?kind=soft',
  );
});
const run = {
  target: 'h5' as const,
  resource: 'rev',
  design: 'design',
  runId: 'run',
  sessionId: 'session',
  scope: 'p:e',
};
test('record only bounded evidence, skip missing results, reject unverified feedback', async () => {
  const r = ruleRecorder(run);
  r.report('not json');
  r.report(
    JSON.stringify({
      checked: ['R01', 'R02'],
      skipped: ['R02'],
      failed: ['R01'],
      passed: [],
      violations: [{ rule: 'R01', nodeId: '1:2', message: 'private' }],
    }),
  );
  assert.equal(r.groups.get('R02')?.checks, 0);
  assert.equal(r.groups.get('R01')?.hits, 1);
  assert.ok(!JSON.stringify([...r.groups]).includes('private'));
  r.review({ nativeReview: [{ rule: 'R07', nodeId: '2:1', decision: 'hit' }] });
  assert.equal(r.groups.get('R07')?.hits, 1);
  const checks = [{ selector: '[data-node-id="1:3"]', width: 20, height: 30, tolerance: 3 }];
  const layout = { checked: 1, truncated: true, issues: [], durationMs: 1 };
  r.layout(layout, checks);
  assert.deepEqual(r.candidates('宽度不对'), []);
  r.layout({ ...layout, truncated: false }, checks);
  assert.deepEqual(r.candidates('宽度不对'), ['width']);
  const sql: string[] = [];
  const db = {
    query: async (q: string) => {
      sql.push(q);
      return q.startsWith('SELECT evidence')
        ? [
            {
              evidence: [
                {
                  node: '1:3',
                  result: 'failed',
                  constraint: r.groups.get('layout-width')?.events[0].constraint,
                },
              ],
            },
          ]
        : [{ ruleId: 'edit-width', revision: 2, status: 'observe' }];
    },
  } as unknown as Sequelize;
  await r.load(db);
  assert.deepEqual(r.select(checks), []);
  await r.save(db, '宽度不对', 'e');
  assert.ok(sql.some((v) => v.startsWith('INSERT INTO d2c_rule_candidate')));
  assert.equal(scopeKey(null, ' E '), 'p:e');
  assert.ok(!transitions('pending').includes('enabled'));
});
test('authenticated directory degrades safely and management rejects unrelated accounts', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  app.decorateRequest('getUser', async () => ({ userId: 'account' }) as never);
  app.decorate('mysql', {
    query: async () => {
      throw Error('database');
    },
    transaction: async (fn: () => unknown) => fn(),
  } as unknown as Sequelize);
  app.register(ruleRoutes, { templateRoot: 'pixelprint' });
  const res = await app.inject('/rules');
  assert.equal(res.json().data.unavailable, true);
  assert.equal(res.json().data.rules.length, 73);
  const review = await app.inject({
    method: 'POST',
    url: '/rules/review',
    headers: { 'x-requested-with': 'PixelPrint' },
    payload: {
      scope: 'p:someone',
      rule: 'edit-width',
      status: 'observe',
      revision: 1,
      reason: 'test',
    },
  });
  assert.equal(review.statusCode, 403);
});

test('directory keeps team and personal evidence separate and strips audit identity', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  app.decorateRequest('getUser', async () => ({ userId: 'account' }) as never);
  const mine = 'p:account';
  const candidate = {
    datachange_lasttime: '2026-12-15T12:00:00.000Z',
    scopeKey: mine,
    ruleId: 'edit-width',
    revision: 1,
    status: 'pending',
    history: JSON.stringify([
      { status: 'pending', at: '2026-12-15', reason: 'test', userId: 'hidden-identity' },
    ]),
  };
  app.decorate('mysql', {
    models: {},
    query: async (q: string, opts: { replacements: { scopes: string[] } }) => {
      if (q.includes('FROM d2c_team ')) return [];
      assert.ok(!opts.replacements.scopes.includes('p:other'));
      if (q.includes('FROM d2c_rule_candidate'))
        return [
          candidate,
          { ...candidate, ruleId: 'review-R07', history: null },
          { ...candidate, scopeKey: 'p:other' },
        ];
      if (q.includes('FROM d2c_rule_event'))
        return [
          {
            scopeKey: mine,
            ruleId: 'SLICE-MERGE',
            target: 'h5',
            checks: '3',
            hits: '3',
            latest: '2026-12-15',
          },
          {
            scopeKey: mine,
            ruleId: 'SLICE-MERGE',
            target: 'rn',
            checks: '2',
            hits: '2',
            latest: '2026-12-16',
          },
          { scopeKey: mine, ruleId: 'edit-width', checks: '2', hits: '1', latest: '2026-12-15' },
        ];
      return [];
    },
  } as unknown as Sequelize);
  app.register(ruleRoutes, { templateRoot: 'pixelprint' });
  const res = await app.inject('/rules');
  assert.equal(res.json().data.unavailable, false);
  const rules = res.json().data.rules;
  const merge = rules.find((r: { id: string }) => r.id === 'SLICE-MERGE');
  assert.equal(merge.stats.hits, 5);
  assert.equal(merge.byTarget.rn.hits, 2);
  assert.equal(merge.byTarget.h5.hits, 3);
  const generated = rules.filter((r: { source: string }) => r.source === 'learned');
  assert.equal(generated.length, 2);
  assert.equal(generated[0].updated, candidate.datachange_lasttime);
  assert.equal(generated[0].stats.hits, 1);
  assert.equal(generated[1].kind, 'soft');
  assert.deepEqual(generated[1].history, []);
  assert.ok(!res.body.includes('hidden-identity'));
  const cross = await app.inject({
    method: 'POST',
    url: '/rules/review',
    headers: { 'x-requested-with': 'PixelPrint', 'sec-fetch-site': 'cross-site' },
    payload: {},
  });
  assert.equal(cross.statusCode, 403);
});

test('feedback never activates a new rule, and only enabled metrics select checks', async () => {
  const rec = ruleRecorder(run);
  const proposed: string[] = [];
  const db = {
    transaction: async (fn: () => unknown) => fn(),
    query: async (sql: string, opts: { replacements: { id: string } }) => {
      if (sql.startsWith('SELECT ruleId'))
        return [
          { ruleId: 'edit-height', status: 'enabled', revision: 2 },
          { ruleId: 'edit-width', status: 'observe', revision: 5 },
        ];
      if (sql.startsWith('INSERT INTO d2c_rule_candidate')) proposed.push(opts.replacements.id);
      return [];
    },
  } as unknown as Sequelize;
  await rec.load(db);
  const checks = [{ selector: '[data-node-id="1:2"]', height: 80, width: 30, tolerance: 3 }];
  const filtered = rec.select(checks);
  assert.equal(filtered[0].height, 80);
  assert.equal(filtered[0].width, undefined);
  rec.layout({ checked: 1, truncated: false, durationMs: 1, issues: [] }, checks);
  rec.review({ hits: [{ rule: 'R07', nodeId: '1:2' }] });
  await rec.save(db, '宽度不对，渐变也需要修复', 'e');
  assert.deepEqual(proposed, ['review-R07']);
  assert.equal(rec.groups.get('edit-height')?.events[0].revision, '2');
});

test('automatic review requires independent samples, measurements and multiple designs', () => {
  const enough = { samples: 3, checks: 20, hits: 5, designs: 2, reports: 0 };
  assert.equal(decide('pending', { ...enough, samples: 2 }), undefined);
  assert.equal(decide('pending', enough)?.status, 'observe');
  for (const less of [{ checks: 19 }, { hits: 4 }, { designs: 1 }, { reports: 1 }])
    assert.equal(decide('observe', { ...enough, ...less }), undefined);
  assert.equal(decide('observe', enough)?.status, 'enabled');
  assert.equal(decide('enabled', { ...enough, reports: 1 }), undefined);
  assert.equal(decide('enabled', { ...enough, reports: 2 })?.status, 'observe');
  assert.equal(decide('observe', { ...enough, reports: 2 })?.status, 'disabled');
  assert.equal(decide('disabled', enough), undefined);
  assert.equal(
    designFileDigest('https://www.figma.com/design/abc/foo?node-id=1'),
    designFileDigest('https://figma.com/file/abc/?node-id=2'),
  );
  assert.notEqual(
    designFileDigest('https://www.figma.com/design/abc/'),
    designFileDigest('https://www.figma.com/design/def/'),
  );
  assert.equal(designFileDigest('invalid'), undefined);
});

test('public teams participate in review but disabled rules stay disabled', async () => {
  let queries = 0;
  const db = {
    transaction: async (fn: () => unknown) => fn(),
    query: async () => {
      queries++;
      return [{ status: 'disabled', revision: 4 }];
    },
  } as unknown as Sequelize;
  await autoReview(db, 'p:a', 'R07');
  assert.equal(queries, 0);
  await autoReview(db, 't:pixelprint-public', 'edit-width');
  assert.equal(queries, 1);
  await autoReview(db, 'p:a', 'edit-width');
  assert.equal(queries, 2);
});

test('a report on the original rule only affects its observed counterpart in that run', () => {
  const rows = [{ ruleId: 'layout-width' }, { ruleId: 'edit-width' }, { ruleId: 'review-R07' }];
  assert.equal(reportedCandidate('layout-width', rows), 'edit-width');
  assert.equal(reportedCandidate('edit-width', rows), 'edit-width');
  assert.equal(reportedCandidate('R07', rows), 'review-R07');
  assert.equal(reportedCandidate('layout-height', rows), undefined);
  assert.equal(reportedCandidate('layout-width', rows.slice(0, 1)), undefined);
});
