import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { planDesignPaint } from '../src/functions/d2c/run/designPaint';
import { paintCoverage } from '../src/functions/d2c/run/paintCoverage';
import { SliceDiagnosticError } from '../src/functions/d2c/run/sliceDiagnostics';
import type { SliceItem } from '../src/functions/d2c/run/slicePlan';
import { prepareSlices } from '../src/functions/d2c/run/slices';
import { toolIssue } from '../src/functions/d2c/run/toolFeedback';

const gradient = {
  type: 'GRADIENT_LINEAR',
  gradientStops: [0, 1].map((position) => ({ position, color: { r: 0, g: 1, b: 1, a: position } })),
};
const card = {
  id: '1:3',
  name: '蒙版',
  type: 'VECTOR',
  absoluteBoundingBox: { x: 100, y: 20, width: 351, height: 68 },
  fills: [gradient, { type: 'SOLID', visible: false }],
  strokes: [{ type: 'SOLID' }],
  strokeAlign: 'INSIDE',
  strokeWeight: 1,
  fillGeometry: [
    {
      path: 'M8 0 H343 C347.41828 0 351 3.58172 351 8 V60 C351 64.41828 347.41828 68 343 68 H8 C3.58172 68 0 64.41828 0 60 V8 C0 3.58172 3.58172 0 8 0 Z',
    },
  ],
};
for (const target of ['rn', 'xtaro']) {
  test(
    target +
      ' plans a rounded gradient component with an inside stroke and checks image substitutions',
    () => {
      const items: SliceItem[] = [];
      const plans = planDesignPaint(card, target, items);
      assert.deepEqual(items, []);
      assert.deepEqual(plans, [
        {
          nodeId: '1:3',
          name: '蒙版',
          strategy: 'linear',
          shape: 'rounded-rectangle',
          radii: [8, 8, 8, 8],
          clip: true,
          stops: 2,
        },
      ]);
      const check = (tag: string) =>
        paintCoverage(plans, [
          {
            path: 'index.tsx',
            content: `const el=<${tag} data-node-id="1:3" style={{borderRadius:8}}/>`,
          },
        ]).map((p) => p.rule);
      const prefix = target === 'xtaro' ? 'X' : '';
      assert.deepEqual(check(prefix + 'LinearGradient'), []);
      assert.deepEqual(check(prefix + 'Image'), ['DESIGN-GRADIENT']);
    },
  );

  test(
    target + ' uses the actual contour for reversed rectangles, mixed corners and circles',
    () => {
      const shape = (data: string) =>
        planDesignPaint(
          { ...card, fillGeometry: [], vectorPaths: [{ data }], size: { x: 20, y: 20 } },
          target,
          [],
        )[0];
      assert.equal(shape('m0 0 v20 h20 v-20 z').shape, 'rectangle');
      assert.deepEqual(
        shape('M0 0 H20 V16 A4 4 0 0 1 16 20 H4 A4 4 0 0 1 0 16 Z').radii,
        [0, 0, 4, 4],
      );
      assert.equal(shape('M10 0 A10 10 0 0 1 10 20 A10 10 0 0 1 10 0 Z').shape, 'circle');
      assert.equal(
        shape(
          'M10 0 C15.523 0 20 4.477 20 10 C20 15.523 15.523 20 10 20 C4.477 20 0 15.523 0 10 C0 4.477 4.477 0 10 0Z',
        ).shape,
        'circle',
      );
    },
  );

  test(target + ' keeps complex, masked and unverified vectors as slices', () => {
    for (const override of [
      { isMask: true },
      { rotation: 1 },
      { cornerSmoothing: 0.4 },
      { strokes: [gradient] },
      { strokeAlign: 'OUTSIDE' },
      { strokeDashes: [1, 2] },
      { effects: [{ visible: true }] },
      { blendMode: 'MULTIPLY' },
      { fills: [gradient, gradient] },
      { fills: [gradient, { type: 'IMAGE' }] },
      { fills: [{ ...gradient, type: 'GRADIENT_RADIAL' }] },
      { fillGeometry: undefined, cornerRadius: 8 },
      { fillGeometry: [...card.fillGeometry, ...card.fillGeometry] },
      ...[
        'M0 0 H351 L170 68 Z',
        'M0 0 H351 V68 H0 Z M2 2 H3 V3 Z',
        'M0 0 H351 V68 H0',
        'M0 0 H351 V68 H0 C20 30 40 20 0 0 Z',
        card.fillGeometry[0].path.replace('347.41828', '300'),
      ].map((path) => ({ fillGeometry: [{ path }] })),
    ]) {
      const items: SliceItem[] = [];
      const [plan] = planDesignPaint({ ...card, ...override }, target, items);
      assert.equal(plan.strategy, 'slice', JSON.stringify(override));
      assert.equal(items[0].nodeId, card.id);
    }
    assert.deepEqual(planDesignPaint({ ...card, name: 'bg-card' }, target, []), []);
  });
}

test('native slice preparation asks for paths once, degrades on size limits and leaves H5 alone', async (t) => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'vector-gradient-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const calls: (string | null)[] = [];
  let tooLarge = false;
  const run = (target: string) =>
    prepareSlices({
      target,
      workspace,
      figmaUrl: 'https://www.figma.com/design/key/?node-id=1-2',
      slug: 'page',
      assetsDir: 'static',
      scope: 'fixed',
      signal: new AbortController().signal,
      assertLease: async () => {},
      saveText: async () => {},
      saveBinary: async () => assert.fail('unexpected PNG'),
      request: async (address) => {
        const url = new URL(address);
        assert.ok(url.pathname.endsWith('/nodes'));
        const geometry = url.searchParams.get('geometry');
        calls.push(geometry);
        if (tooLarge && geometry)
          throw toolIssue(
            'RESOURCE_UNAVAILABLE',
            'FIGMA_REQUEST_FAILED',
            { stage: 'tool', tool: 'prepare_slices' },
            {},
            new SliceDiagnosticError({ phase: 'fetch_node', reason: 'RESPONSE_TOO_LARGE' }),
          );
        return Buffer.from(
          JSON.stringify({
            nodes: {
              '1:2': { document: { id: '1:2', name: 'page', children: geometry ? [card] : [] } },
            },
          }),
        );
      },
    });
  for (const target of ['rn', 'xtaro']) {
    const result = await run(target);
    assert.equal(result.total, 0);
    assert.equal(result.manifest.paint?.[0].shape, 'rounded-rectangle');
  }
  await run('h5');
  assert.equal(planDesignPaint(card, 'h5', [])[0].strategy, 'slice');
  tooLarge = true;
  await run('rn');
  assert.deepEqual(calls, ['paths', 'paths', null, 'paths', null]);
});
