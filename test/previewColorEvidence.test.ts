import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  previewInspectionOptionsSchema,
  previewLayoutResultSchema,
} from '../src/functions/d2c/preview/interaction';

const browser = process.env.PREVIEW_CAPTURE_LOCAL_TEST === '1';
type Capture = {
  error?: string;
  image: string;
  layout: unknown;
  coverage: { mode: string; reason?: string };
  interaction?: { passed: boolean };
};
/** Exercise the trusted subprocess directly without depending on the host schema rollout. */
async function capture(
  html: string,
  layoutChecks?: unknown,
  actions?: unknown[],
  focusSelector?: string,
): Promise<Capture> {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('../preview-browser/capture.mjs', import.meta.url))],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 40000,
    },
  );
  const output: Buffer[] = [];
  const errors: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => output.push(chunk));
  child.stderr.on('data', (chunk: Buffer) => errors.push(chunk));
  const completed = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`capture exit ${code}: ${Buffer.concat(errors)}`)),
    );
  });
  child.stdin.on('error', () => {});
  child.stdin.end(
    JSON.stringify({
      width: 375,
      assetBase: 'https://assets.example.test/',
      inspection: {
        ...(layoutChecks === undefined ? {} : { layoutChecks }),
        ...(actions ? { actions } : {}),
        ...(focusSelector ? { focusSelector } : {}),
      },
      files: [
        {
          path: 'index.html',
          mimeType: 'text/html',
          content: Buffer.from(`<!doctype html><style>body{margin:0}</style>${html}`).toString(
            'base64',
          ),
        },
      ],
    }),
  );
  await completed;
  return JSON.parse(Buffer.concat(output).toString());
}

test('color contract: six-digit literals only, bounded declarations and safe evidence projection', async () => {
  const moduleName = '../preview-browser/layout.mjs';
  const { validLayoutChecks } = await import(moduleName);
  for (const color of ['#12abEF', '#000000', '#ffffff']) {
    const checks = [{ selector: '#title', color }];
    assert.ok(previewInspectionOptionsSchema.safeParse({ layoutChecks: checks }).success);
    assert.ok(validLayoutChecks(checks, () => true));
  }
  for (const color of [
    'green',
    '#abc',
    '#112233ff',
    'rgb(0, 255, 0)',
    'var(--color)',
    'url(https://example.com)',
    '#123456; color:red',
    '#123456\n',
    'x'.repeat(1000),
    null,
    123,
  ]) {
    const checks = [{ selector: '#title', color }];
    assert.equal(previewInspectionOptionsSchema.safeParse({ layoutChecks: checks }).success, false);
    assert.equal(
      validLayoutChecks(checks, () => true),
      false,
    );
  }
  assert.equal(
    previewInspectionOptionsSchema.safeParse({
      layoutChecks: [{ selector: '#a', color: '#000000', property: 'background' }],
    }).success,
    false,
  );
  const base = { durationMs: 1, checked: 1, truncated: false, issues: [] };
  const evidence = { selector: '#title', expected: '#00ff00', actual: '#00ff00', matched: true };
  assert.deepEqual(previewLayoutResultSchema.parse({ ...base, colors: [evidence] }).colors, [
    evidence,
  ]);
  for (const bad of [
    { ...evidence, actual: 'url(https://example.com)' },
    { ...evidence, actual: 'rgba(999, 0, 0, 0.5)', matched: false },
    { ...evidence, actual: 'rgba(0, 255, 0, 0.5)' },
    { ...evidence, cssText: 'secret' },
  ])
    assert.equal(previewLayoutResultSchema.safeParse({ ...base, colors: [bad] }).success, false);
  assert.equal(
    previewLayoutResultSchema.safeParse({ ...base, colors: Array(33).fill(evidence) }).success,
    false,
  );
});

test(
  'real Chromium: matching, mismatch, inheritance, RGB equivalence and alpha survive projection',
  { skip: !browser, timeout: 45000 },
  async () => {
    const result = await capture(
      `
    <div style="color:rgb(0,255,0)"><span id="inherited">Inherited</span></div>
    <div id="match" style="color:#00ff00">Match</div>
    <div id="wrong" style="color:#112233">Mismatch</div>
    <div id="alpha" style="color:rgba(0,255,0,.5)">Translucent</div>
    <div id="transparent" style="color:rgba(0,255,0,0)">Transparent</div>
    <div id="opaque" style="color:rgba(0,255,0,1)">Opaque</div>`,
      ['inherited', 'match', 'wrong', 'alpha', 'transparent', 'opaque'].map((id) => ({
        selector: `#${id}`,
        color: '#00FF00',
      })),
    );
    assert.equal(result.error, undefined);
    const layout = previewLayoutResultSchema.parse(result.layout);
    assert.deepEqual(
      layout.colors?.map(({ actual, matched }) => [actual, matched]),
      [
        ['#00ff00', true],
        ['#00ff00', true],
        ['#112233', false],
        ['rgba(0, 255, 0, 0.5)', false],
        ['rgba(0, 255, 0, 0)', false],
        ['#00ff00', true],
      ],
    );
    assert.deepEqual(
      layout.issues.map((v) => v.code),
      Array(3).fill('color_mismatch'),
    );
    assert.ok(result.image.length);
  },
);

test(
  'real Chromium: dark → green → restored dark each reports actual post-click screenshot state',
  { skip: !browser, timeout: 45000 },
  async () => {
    const html = `<style>#title{color:#17212b}body:has(#green:checked) #title{color:rgb(0,128,0)}</style>
    <input id="green" type="checkbox"><label for="green">Toggle green</label><div id="title">Title</div>`;
    const checks = [{ selector: '#title', color: '#17212b', width: 375 }];
    for (const clicks of [0, 1, 2]) {
      const result = await capture(
        html,
        checks,
        Array.from({ length: clicks }, () => ({ type: 'click', selector: '#green' })),
      );
      assert.equal(result.error, undefined);
      const layout = previewLayoutResultSchema.parse(result.layout);
      assert.deepEqual(layout.colors, [
        {
          selector: '#title',
          expected: '#17212b',
          actual: clicks === 1 ? '#008000' : '#17212b',
          matched: clicks !== 1,
        },
      ]);
      assert.equal(layout.issues.length, clicks === 1 ? 1 : 0);
      if (clicks) assert.equal(result.interaction?.passed, true);
    }
  },
);

test(
  'real Chromium: color checks preserve page, long-page, focused and nested-scroll capture modes',
  { skip: !browser, timeout: 45000 },
  async () => {
    for (const mode of ['page', 'long', 'focused', 'nested']) {
      const html = `<div style="${mode === 'nested' ? 'height:100px;overflow:auto' : ''}"><div style="height:${mode === 'page' ? 20 : 13000}px"><div id="title" style="color:#123456">Title</div></div></div>`;
      const result = await capture(
        html,
        [{ selector: '#title', color: '#123456' }],
        undefined,
        mode === 'focused' ? '#title' : undefined,
      );
      assert.equal(result.error, undefined, mode);
      assert.equal(result.coverage.mode, mode === 'focused' ? 'focused' : 'page');
      assert.equal(previewLayoutResultSchema.parse(result.layout).colors?.[0].matched, true);
      assert.ok(result.image.length);
    }
  },
);

test(
  'real Chromium: color selectors fail closed and unresolved targets never report a match',
  { skip: !browser, timeout: 45000 },
  async () => {
    for (const selector of ['[', 'xpath=//*', 'iframe >> #title', 'x'.repeat(257)]) {
      const result = await capture('<div id="title">Title</div>', [{ selector, color: '#000000' }]);
      assert.equal(result.error, 'PREVIEW_CAPTURE_INVALID_INPUT', selector);
    }
    const result = await capture(
      '<div class="dup">A</div><div class="dup">B</div><div id="hidden" style="display:none">Hidden</div>',
      ['#missing', '.dup', '#hidden'].map((selector) => ({ selector, color: '#000000' })),
    );
    const layout = previewLayoutResultSchema.parse(result.layout);
    assert.deepEqual(layout.colors, []);
    assert.deepEqual(
      layout.issues.map((v) => v.code),
      ['not_found', 'ambiguous_selector', 'not_visible'],
    );
  },
);
