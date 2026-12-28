import test from 'node:test';
import assert from 'node:assert/strict';
import type { Sequelize } from 'sequelize';
import { readCatalog } from '../src/functions/d2c/rules/catalog';
import { ruleRecorder } from '../src/functions/d2c/rules/record';
import { checks, strategies, type CheckId } from '../src/shared/executionRules';
import { planDesignPaint } from '../src/functions/d2c/run/designPaint';
import type { SliceItem } from '../src/functions/d2c/run/slicePlan';
import { paintCoverage } from '../src/functions/d2c/run/paintCoverage';

const run = {
  target: 'rn' as const,
  resource: 'revision',
  sessionId: 's',
  runId: 'x',
  scope: 'p:e',
};
const valid = {
  checked: ['R01'],
  passed: ['R01'],
  failed: [],
  skipped: [],
  warnings: [],
  violations: [],
};

test('runtime catalog has unique IDs and limits checks and strategies to supported platforms', async () => {
  const rules = await readCatalog('pixelprint');
  for (const id of [...Object.keys(checks), ...Object.keys(strategies)]) {
    const rule = rules.find((r) => r.id === id)!;
    assert.ok(rule?.revision && rule.id.length <= 48);
    assert.equal(rule.kind, Object.hasOwn(strategies, id) ? 'automatic' : 'hard');
    assert.ok(Object.keys(rule.descriptions).length);
  }
  assert.equal(rules.find((r) => r.id === 'H5-SYNC')?.descriptions.rn, undefined);
  assert.equal(rules.find((r) => r.id === 'RN-IMAGE-COVERAGE')?.descriptions.h5, undefined);
});

test('merged artwork and paint strategies use actual plans, independent of failed validation', () => {
  const r = ruleRecorder(run);
  const items: SliceItem[] = [];
  const box = { x: 0, y: 0, width: 20, height: 20 };
  const paint = planDesignPaint(
    {
      id: '1:1',
      name: 'page',
      type: 'FRAME',
      children: [
        {
          id: '1:2',
          name: 'icon',
          type: 'GROUP',
          absoluteBoundingBox: box,
          children: ['1:3', '1:4'].map((id) => ({
            id,
            type: 'VECTOR',
            name: 'Vector',
            absoluteBoundingBox: box,
          })),
        },
        {
          id: '1:5',
          name: 'card',
          type: 'FRAME',
          cornerRadius: 12,
          clipsContent: true,
          fills: [
            {
              type: 'GRADIENT_LINEAR',
              gradientStops: [0, 1].map((position) => ({
                position,
                color: { r: 1, g: 1, b: 1, a: position },
              })),
            },
          ],
        },
        { id: '1:6', name: 'overlay', type: 'RECTANGLE', fills: [{ type: 'GRADIENT_DIAMOND' }] },
      ],
    },
    run.target,
    items,
  );
  const manifest = { themes: [{ entries: items }], paint };
  r.slices('design', manifest);
  r.slices('design', manifest);
  for (const id of ['SLICE-MERGE', 'PAINT-GRADIENT', 'PAINT-CLIP', 'PAINT-SLICE']) {
    assert.equal(r.groups.get(id)?.hits, 1, id);
    assert.equal(r.groups.get(id)?.events[0].result, 'matched');
  }
  assert.ok(!r.groups.has('DESIGN-RADIUS'));
  const measured = new Set<CheckId>();
  const violations = paintCoverage(
    paint,
    [
      {
        path: 'app.tsx',
        content: 'const x=<View data-node-id="1:5" style={{backgroundColor:"#fff"}}/>',
      },
    ],
    measured,
  );
  const failed = violations.map((v) => v.rule);
  r.report(JSON.stringify({ ...valid, violations, failed }), 'merge', [...measured]);
  for (const id of ['DESIGN-RADIUS', 'DESIGN-GRADIENT']) {
    assert.equal(r.groups.get(id)?.hits, 1, id);
    assert.equal(r.groups.get(id)?.events[0].node, '1:5');
  }
  measured.clear();
  paintCoverage(
    paint,
    [{ path: 'app.tsx', content: 'const x=<View data-node-id="1:5" style={dynamic}/>' }],
    measured,
  );
  assert.equal(measured.size, 0);
  paintCoverage(
    paint,
    [
      {
        path: 'app.tsx',
        content: 'const x=<LinearGradient data-node-id="1:5" style={{borderRadius:12}}/>',
      },
    ],
    measured,
  );
  r.report(JSON.stringify(valid), 'merge', [...measured]);
  assert.equal(r.groups.get('DESIGN-RADIUS')?.checks, 2);
  assert.equal(r.groups.get('DESIGN-RADIUS')?.hits, 1);
});

test('records gate failures and warning-only evidence, ignores unsupported and skipped checks', () => {
  const r = ruleRecorder(run);
  r.report(
    JSON.stringify({
      ...valid,
      warnings: [
        { rule: 'GATE-cache-truncation', reason: 'suspect' },
        { rule: 'scope' },
        { rule: 'SLICE-MERGE' },
        { rule: 'not-registered' },
      ],
      failed: ['RN-IMAGE-COVERAGE', 'H5-BLOCK-DEPENDENCY'],
    }),
    'block',
  );
  assert.equal(r.groups.get('GATE-cache-truncation')?.hits, 1);
  assert.equal(r.groups.get('RN-IMAGE-COVERAGE')?.hits, 1);
  for (const id of [
    'scope',
    'SLICE-MERGE',
    'not-registered',
    'H5-BLOCK-DEPENDENCY',
    'IMG-reconcile',
  ])
    assert.ok(!r.groups.has(id));
  r.report(
    JSON.stringify({
      ...valid,
      warnings: [{ rule: 'IMG-reconcile', reason: '未找到清单，跳过三方对账' }],
    }),
    'merge',
  );
  assert.equal(r.groups.get('IMG-reconcile')?.checks, 0);
  assert.ok(!r.groups.has('GATE-slice-confirm'));
  r.report(JSON.stringify({ ...valid, failed: ['IMG-reconcile'] }), 'merge');
  assert.equal(r.groups.get('IMG-reconcile')?.hits, 1);
  assert.equal(r.groups.get('GATE-slice-confirm')?.hits, 0);
});

test('preview color and overflow require measurements', () => {
  const r = ruleRecorder(run);
  const selector = '[data-node-id="1:2"]';
  const layout = { durationMs: 1, checked: 1, truncated: false, issues: [] };
  const checks = [{ selector, color: '#ffffff', overflow: true, tolerance: 3 }];
  r.layout(layout, checks);
  assert.equal(r.groups.get('layout-color')?.checks, 0);
  r.layout(
    {
      ...layout,
      issues: [
        { selector, code: 'color_mismatch', expected: '#ffffff', actual: '#000000' },
        { selector, code: 'overflow' },
      ],
    },
    checks,
  );
  assert.equal(r.groups.get('layout-color')?.hits, 1);
  assert.equal(r.groups.get('layout-overflow')?.hits, 1);
  r.layout({ ...layout, truncated: true }, checks);
  assert.equal(r.groups.get('layout-overflow')?.checks, 2);
});

test('persist full counts with bounded evidence, no raw file names and no correction for auto matches', async () => {
  const r = ruleRecorder(run);
  for (let i = 0; i < 45; i++) r.match('NATIVE-IMAGE-URL', 'private/file' + i);
  const rows: Record<string, unknown>[] = [];
  const db = {
    query: async (sql: string, options: { replacements: Record<string, unknown> }) => {
      if (sql.startsWith('INSERT INTO d2c_rule_event (')) rows.push(options.replacements);
      return [];
    },
  } as unknown as Sequelize;
  let called = false;
  await r.save(db, '改一下', 'e', true, {
    changes: ['其他源码变更'],
    distill: async () => {
      called = true;
      return null;
    },
  });
  assert.equal(rows[0].hits0, 45);
  assert.equal(JSON.parse(String(rows[0].events0)).length, 32);
  assert.ok(!JSON.stringify(rows).includes('private/file'));
  assert.equal(called, false);
});
