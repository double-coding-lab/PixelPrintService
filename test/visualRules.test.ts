import './helpers/projectFixture';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PNG } from 'pngjs';
import { visualChecks } from '../src/shared/executionRules';
import { inspectDesign, visualEvidence } from '../src/functions/d2c/rules/visual';
import { ruleRecorder } from '../src/functions/d2c/rules/record';
import { readCatalog, runtimeRuleIndex } from '../src/functions/d2c/rules/catalog';
import { visualProbeSchema, type VisualProbe } from '../src/functions/d2c/preview/interaction';
import type { PreviewCaptureResult } from '../src/functions/d2c/preview/capture';

const base = {
  id: '1:2',
  x: 0,
  y: 0,
  width: 100,
  height: 40,
  text: true,
  fontSize: 16,
  fontWeight: 400,
  lineHeight: 20,
  letterSpacing: 0,
  wrap: true,
  clamp: 2,
  ellipsis: true,
  shadow: false,
  blur: false,
  opacity: 1,
  blend: 'normal',
  border: 0,
  stroke: 'none',
  image: false,
};
const text = {
  id: '1:2',
  type: 'TEXT',
  absoluteBoundingBox: { x: 0, y: 0, width: 200, height: 80 },
  style: {
    fontSize: 32,
    fontWeight: 400,
    lineHeightPx: 40,
    lineHeightUnit: 'PIXELS',
    letterSpacing: 0,
    maxLines: 2,
    textTruncation: 'ENDING',
  },
};
const box = {
  id: '1:3',
  type: 'RECTANGLE',
  absoluteBoundingBox: { x: 220, y: 0, width: 200, height: 80 },
  effects: [{ type: 'DROP_SHADOW' }, { type: 'LAYER_BLUR' }],
  opacity: 0.6,
  blendMode: 'MULTIPLY',
  strokeWeight: 2,
  strokes: [{}],
  strokeDashes: [4, 2],
};
const image = { id: '1:4', type: 'RECTANGLE', fills: [{ type: 'IMAGE', scaleMode: 'FIT' }] };
const tree = {
  id: '1:1',
  value: {
    id: '1:1',
    layoutMode: 'HORIZONTAL',
    absoluteBoundingBox: { x: 0, y: 0, width: 750, height: 100 },
    children: [text, box, image],
  },
};
const probe: VisualProbe = {
  wide: 375,
  narrow: 320,
  nodes: [
    base,
    {
      ...base,
      id: box.id,
      text: false,
      x: 110,
      opacity: 0.6,
      blend: 'multiply',
      shadow: true,
      blur: true,
      border: 1,
      stroke: 'dashed',
    },
    { ...base, id: image.id, text: false, image: true, fit: 'contain', naturalRatio: 1 },
  ],
};
const capture: PreviewCaptureResult = {
  image: Buffer.alloc(0),
  mimeType: 'image/png',
  width: 375,
  height: 900,
  errors: [],
  missingAssets: [],
  truncated: false,
  visual: probe,
};

test('visual checks are soft, discoverable and scoped to the same target index', async () => {
  const items = (await readCatalog('pixelprint')).filter((x) => Object.hasOwn(visualChecks, x.id));
  assert.equal(items.length, 8);
  for (const rule of items) {
    assert.equal(rule.category, 'visual');
    assert.equal(rule.kind, 'soft');
    for (const target of ['h5', 'rn'] as const) {
      assert.ok(rule.descriptions[target]);
      assert.ok(runtimeRuleIndex(target).includes(rule.id + ' '));
    }
  }
});
test('compare at design scale, aggregate attributes per node and count warnings independently', () => {
  const passes = inspectDesign(tree, probe);
  assert.equal(passes.length, 6);
  assert.ok(passes.every((e) => e.result === 'passed'));
  const bad = structuredClone(probe);
  Object.assign(bad.nodes[0], {
    fontWeight: 600,
    fontSize: 18,
    letterSpacing: 1,
    lineHeight: 25,
    wrap: false,
    clamp: 0,
    ellipsis: false,
  });
  Object.assign(bad.nodes[1], {
    x: 125,
    y: 7,
    opacity: 1,
    blend: 'normal',
    shadow: false,
    blur: false,
    stroke: 'solid',
    border: 2,
  });
  bad.nodes[2].fit = 'cover';
  const issues = inspectDesign(tree, bad);
  assert.deepEqual(
    new Set(issues.map((e) => e.id)),
    new Set(['UI-TYPE', 'UI-SPACING', 'UI-WRAP', 'UI-EFFECT', 'UI-STROKE', 'UI-IMAGE-FIT']),
  );
  assert.ok(issues.every((e) => e.result === 'warning'));
  const recorder = ruleRecorder({
    runId: 'r',
    sessionId: 's',
    target: 'rn',
    resource: 'v',
    scope: 'p:e',
  });
  recorder.visual(passes);
  recorder.visual(issues);
  for (const g of recorder.groups.values()) {
    assert.equal(g.checks, 2);
    assert.equal(g.hits, 1);
  }
});
test('missing, mixed, ambiguous, pre-cropped and unrelated nodes have no invented checks', () => {
  assert.deepEqual(inspectDesign(tree, { ...probe, nodes: [] }), []);
  assert.deepEqual(inspectDesign(tree, { ...probe, nodes: [base, base] }), []);
  assert.deepEqual(inspectDesign(tree, probe, 'other'), []);
  const subset = {
    id: tree.id,
    value: { ...tree.value, children: [{ ...text, characterStyleOverrides: [0, 1] }, image] },
  };
  assert.deepEqual(
    inspectDesign(subset, { ...probe, nodes: [base, { ...probe.nodes[2], naturalRatio: 2.5 }] }),
    [],
  );
  assert.equal(
    visualProbeSchema.safeParse({ ...probe, nodes: Array(97).fill(base) }).success,
    false,
  );
  assert.equal(
    visualProbeSchema.safeParse({ ...probe, nodes: [{ ...base, url: 'private' }] }).success,
    false,
  );
});
test('responsive evidence requires both viewport widths and a clean capture', async () => {
  const run = (c: PreviewCaptureResult) => visualEvidence(c, '', null);
  assert.deepEqual(await run({ ...capture, visual: undefined }), []);
  assert.deepEqual(await run({ ...capture, truncated: true }), []);
  assert.deepEqual(await run({ ...capture, visual: { ...probe, narrow: undefined } }), []);
  assert.deepEqual(await run({ ...capture, missingAssets: ['broken'] }), []);
  assert.equal((await run(capture))[0].result, 'passed');
  const [issue] = await run({ ...capture, visual: { ...probe, narrow: 350 } });
  assert.equal(issue.id, 'UI-RESPONSIVE');
  assert.equal(issue.result, 'warning');
  assert.equal(issue.actual, 30);
});
test('local comparison samples matching panels at 2x and excludes divider and uncovered edges', async () => {
  const png = new PNG({ width: 84, height: 40 });
  png.data.fill(255);
  const rect = { x: 0, y: 0, width: 20, height: 20 };
  const local: PreviewCaptureResult = {
    ...capture,
    visual: undefined,
    width: 84,
    height: 40,
    coverage: {
      mode: 'focused',
      ...rect,
      documentHeight: 900,
      viewportHeight: 900,
      nestedScroll: false,
      comparison: { nodeId: '1:2', scale: 2, actual: { ...rect, gaps: [] }, expected: { ...rect } },
    },
  };
  const run = () => visualEvidence({ ...local, image: PNG.sync.write(png) }, '', null);
  for (let y = 0; y < 40; y++) png.data.fill(0, (84 * y + 40) * 4, (84 * y + 44) * 4);
  assert.equal((await run())[0].result, 'passed');
  for (let y = 0; y < 40; y++) png.data.fill(0, (84 * y + 44) * 4, (84 * y + 84) * 4);
  const [issue] = await run();
  assert.equal(issue.id, 'UI-REGION');
  assert.equal(issue.result, 'warning');
  assert.equal(issue.actual, 100);
  local.coverage!.comparison!.actual.width = 21;
  assert.deepEqual(await run(), []);
});

test(
  'real Chromium: design cache and actual preview produce node evidence, independent of AI review',
  { skip: process.env.PREVIEW_CAPTURE_LOCAL_TEST !== '1' },
  async (t) => {
    const { mkdir, mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { runLocalPreviewCapture } = await import('../src/functions/d2c/preview/capture');
    const workspace = await mkdtemp(join(tmpdir(), 'pp-visual-'));
    t.after(() => rm(workspace, { recursive: true, force: true }));
    const cache = join(workspace, '.d2c-cache', 'example', 'nodes');
    await mkdir(cache, { recursive: true });
    await writeFile(join(cache, '1_1.json'), JSON.stringify({ document: tree.value }));
    const c = await runLocalPreviewCapture({
      target: 'h5',
      signal: new AbortController().signal,
      files: [
        {
          path: 'index.html',
          mimeType: 'text/html',
          content: Buffer.from(
            '<!doctype html><style>body{margin:0}div{font:19px/20px sans-serif;width:355px}</style><div data-node-id="1:2">Example</div>',
          ),
        },
      ],
    });
    const events = await visualEvidence(
      c,
      workspace,
      'https://www.figma.com/design/example/Test?node-id=1-1',
    );
    const recorder = ruleRecorder({
      target: 'h5',
      runId: 'run',
      sessionId: 's',
      scope: 'p:e',
      resource: 'res',
    });
    recorder.visual(events);
    const measured = recorder.groups.get('UI-TYPE');
    assert.equal(measured?.hits, 1);
    assert.equal(measured.events[0].node, '1:2');
    assert.equal(measured.events[0].expected, 16);
    assert.equal(measured.events[0].actual, 19);
    assert.equal(recorder.groups.get('UI-RESPONSIVE')?.hits, 1);
    assert.ok(!JSON.stringify(events).includes('Example'));
  },
);

test(
  'Chromium: 单独指定视觉范围时跳过窄屏，只测量目标和子节点，旁支不消耗测量名额',
  { skip: process.env.PREVIEW_CAPTURE_LOCAL_TEST !== '1' },
  async () => {
    const { runLocalPreviewCapture } = await import('../src/functions/d2c/preview/capture');
    const siblings = Array.from(
      { length: 100 },
      (_, i) => '<span data-node-id="2:' + i + '">a</span>',
    ).join('');
    const result = await runLocalPreviewCapture({
      target: 'h5',
      signal: new AbortController().signal,
      inspection: {},
      visualNodeId: '1:2',
      files: [
        {
          path: 'index.html',
          mimeType: 'text/html',
          content: Buffer.from(
            '<!doctype html>' +
              siblings +
              '<section data-node-id="1:2"><span data-node-id="1:3">target</span></section>',
          ),
        },
      ],
    });
    assert.deepEqual(
      result.visual?.nodes.map((n) => n.id),
      ['1:2', '1:3'],
    );
    assert.ok((result.visual?.probeMs ?? -1) >= 0);
    assert.equal(result.visual?.narrow, undefined);
    assert.equal(result.visual?.narrowMs, undefined);
  },
);
