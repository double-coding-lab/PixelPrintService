import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PreviewCaptureError, runLocalPreviewCapture } from '../src/functions/d2c/preview/capture';
import {
  previewInspectionOptionsSchema,
  previewInteractionResultSchema,
  type PreviewInspectionOptions,
} from '../src/functions/d2c/preview/interaction';

const browser = process.env.PREVIEW_CAPTURE_LOCAL_TEST === '1';
type Action = NonNullable<PreviewInspectionOptions['actions']>[number];
const expected = (state: string, extra: Record<string, unknown> = {}) => ({
  type: 'expect',
  selector: '#target',
  state,
  ...extra,
});
const invalid = [
  expected('hidden', { value: false }),
  expected('visible', { value: true }),
  expected('value'),
  expected('value', { value: false }),
  expected('value', { value: 1 }),
  expected('value', { value: null }),
  expected('value', { value: {} }),
  expected('value', { value: 'x'.repeat(257) }),
  expected('value', { value: '', attribute: 'value' }),
  expected('checked'),
  expected('checked', { value: 'false' }),
  expected('checked', { value: 0 }),
  expected('checked', { value: null }),
  expected('checked', { value: true, property: 'checked' }),
  ...['hidden', 'value', 'checked'].flatMap((state) =>
    ['iframe >> input', 'xpath=//*', 'text=secret', '#x\ny', 'x'.repeat(257), ''].map((selector) =>
      expected(state, {
        selector,
        ...(state === 'hidden' ? {} : { value: state === 'checked' ? true : '' }),
      }),
    ),
  ),
  { type: 'evaluate', selector: '#target', code: 'document.cookie' },
  {
    type: 'swipe',
    selector: '#target',
    deltaX: 10,
    deltaY: 0,
    during: [{ atStep: 1, expect: expected('checked', { value: true }) }],
  },
];

/** Generated fixture JS runs only as a bundled asset in the existing isolated renderer. */
function fixture(script: string, actions: Action[]) {
  return {
    target: 'h5' as const,
    signal: new AbortController().signal,
    inspection: { actions },
    files: [
      {
        path: 'index.html',
        mimeType: 'text/html',
        content: Buffer.from(
          '<!doctype html><meta charset="utf-8"><body><script src="./main.js"></script></body>',
        ),
      },
      { path: 'main.js', mimeType: 'text/javascript', content: Buffer.from(script) },
    ],
  };
}

test('state protocol: strict types, bounds, selectors and unchanged action permissions', async () => {
  for (const action of [
    expected('hidden'),
    expected('value', { value: '' }),
    expected('value', { value: 'x'.repeat(256) }),
    expected('checked', { value: true }),
    expected('checked', { value: false }),
  ]) {
    assert.ok(previewInspectionOptionsSchema.safeParse({ actions: [action] }).success);
  }
  for (const action of invalid) {
    assert.equal(
      previewInspectionOptionsSchema.safeParse({ actions: [action] }).success,
      false,
      JSON.stringify(action),
    );
    await assert.rejects(
      runLocalPreviewCapture(fixture('', [action as Action])),
      (error: unknown) =>
        error instanceof PreviewCaptureError && error.reason === 'PREVIEW_CAPTURE_INVALID_INPUT',
    );
  }
  assert.equal(
    previewInspectionOptionsSchema.safeParse({
      actions: Array.from({ length: 13 }, () => expected('hidden')),
    }).success,
    false,
  );
});

test(
  'real browser process rejects invalid state protocol before executing the page',
  { skip: !browser },
  () => {
    for (const action of invalid) {
      const child = spawnSync(
        process.execPath,
        [fileURLToPath(new URL('../preview-browser/capture.mjs', import.meta.url))],
        {
          input: JSON.stringify({ inspection: { actions: [action] } }),
          encoding: 'utf8',
          timeout: 5000,
          maxBuffer: 1024 * 1024,
        },
      );
      assert.ifError(child.error);
      assert.equal(child.status, 0);
      assert.deepEqual(
        JSON.parse(child.stdout),
        { error: 'PREVIEW_CAPTURE_INVALID_INPUT' },
        JSON.stringify(action),
      );
    }
  },
);

test(
  'real Chromium: dialog open, close and unmount emit true/false visibility evidence',
  { skip: !browser, timeout: 45000 },
  async () => {
    const result = await runLocalPreviewCapture(
      fixture(
        `
    document.body.innerHTML='<button id="open">Open</button><div id="dialog" hidden><button id="close">Close</button><button id="remove">Remove</button></div>';
    const dialog=document.querySelector('#dialog');
    document.querySelector('#open').onclick=()=>{dialog.hidden=false};
    document.querySelector('#close').onclick=()=>{dialog.hidden=true};
    document.querySelector('#remove').onclick=()=>{dialog.remove()};
  `,
        [
          { type: 'expect', selector: '#dialog', state: 'hidden' },
          { type: 'click', selector: '#open' },
          { type: 'expect', selector: '#dialog', state: 'visible' },
          { type: 'click', selector: '#close' },
          { type: 'expect', selector: '#dialog', state: 'hidden' },
          { type: 'click', selector: '#open' },
          { type: 'expect', selector: '#dialog', state: 'visible' },
          { type: 'click', selector: '#remove' },
          { type: 'expect', selector: '#dialog', state: 'hidden' },
          { type: 'expect', selector: '#dialog', state: 'visible' },
        ],
      ),
    );
    assert.deepEqual(
      result.interaction?.steps
        .filter((step) => step.type === 'expect')
        .map((step) => [step.passed, step.observed, step.reason]),
      [
        [true, false, 'matched'],
        [true, true, 'matched'],
        [true, false, 'matched'],
        [true, true, 'matched'],
        [true, false, 'matched'],
        [false, undefined, 'not_found'],
      ],
    );
    assert.ok(previewInteractionResultSchema.safeParse(result.interaction).success);
  },
);

test(
  'real Chromium: hidden DOM passes, visible/offscreen DOM and ambiguous selectors stay rejected',
  { skip: !browser, timeout: 45000 },
  async () => {
    const selectors = [
      '#absent',
      '#display',
      '#visibility',
      '#opacity',
      '#ancestor span',
      '#zero',
      '.many',
      '#shown',
      '#offscreen',
      '[',
      '#clipped span',
    ];
    const result = await runLocalPreviewCapture(
      fixture(
        `
    document.body.innerHTML='<div id="display" style="display:none">D</div><div id="visibility" style="visibility:hidden">V</div><div id="opacity" style="opacity:0">O</div><div id="ancestor" hidden><span>A</span></div><div id="zero" style="width:0;height:0">Z</div><div class="many" hidden>A</div><div class="many" hidden>B</div><div id="shown">Shown</div><div id="offscreen" style="position:absolute;left:-500px;width:100px">Offscreen</div><div id="clipped" style="height:1px;overflow:hidden"><span style="display:block;transform:translateY(100px)">Clipped</span></div>';
  `,
        selectors.map((selector) => ({ type: 'expect', selector, state: 'hidden' })),
      ),
    );
    assert.deepEqual(
      result.interaction?.steps.map((step) => [step.passed, step.reason, step.observed]),
      [
        ...Array.from({ length: 6 }, () => [true, 'matched', false]),
        [false, 'ambiguous_selector', undefined],
        [false, 'assertion_failed', true],
        [false, 'assertion_failed', true],
        [false, 'invalid_selector', undefined],
        [false, 'assertion_failed', true],
      ],
    );
  },
);

test(
  'real Chromium: native input/select/textarea values reflect edits rather than attributes or own getters',
  { skip: !browser, timeout: 45000 },
  async () => {
    const result = await runLocalPreviewCapture(
      fixture(
        `
    document.body.innerHTML='<button id="edit">Edit</button><input id="input" value="initial"><textarea id="area">initial area</textarea><select id="select"><option value="a" selected>A</option><option value="b">B</option></select><input id="empty"><input id="long"><input id="own" value="native">';
    document.querySelector('#long').value='x'.repeat(257);
    Object.defineProperty(document.querySelector('#own'),'value',{get(){throw new Error('private getter must not run')}});
    document.querySelector('#edit').onclick=()=>{
      document.querySelector('#input').value='typed 输入';
      document.querySelector('#area').value='line1\\nline2';
      document.querySelector('#select').value='b';
    };
  `,
        [
          { type: 'expect', selector: '#input', state: 'value', value: 'initial' },
          { type: 'click', selector: '#edit' },
          { type: 'expect', selector: '#input', state: 'value', value: 'typed 输入' },
          { type: 'expect', selector: '#area', state: 'value', value: 'line1\nline2' },
          { type: 'expect', selector: '#select', state: 'value', value: 'b' },
          {
            type: 'expect',
            selector: '#input',
            state: 'attribute',
            attribute: 'value',
            value: 'initial',
          },
          { type: 'expect', selector: '#empty', state: 'value', value: '' },
          { type: 'expect', selector: '#own', state: 'value', value: 'native' },
          { type: 'expect', selector: '#long', state: 'value', value: 'x'.repeat(256) },
        ],
      ),
    );
    const steps = result.interaction!.steps;
    assert.ok(
      steps.slice(0, 8).every((step) => step.passed),
      JSON.stringify(result.interaction),
    );
    assert.deepEqual(
      steps.map((step) => step.observed),
      [
        'initial',
        undefined,
        'typed 输入',
        'line1\nline2',
        'b',
        'initial',
        '',
        'native',
        'x'.repeat(256),
      ],
    );
    assert.equal(
      steps[8].reason,
      'assertion_failed',
      'truncated prefixes cannot pass exact equality',
    );
    assert.ok(!result.errors.some((error) => error.code === 'PAGE_RUNTIME_ERROR'));
  },
);

test(
  'real Chromium: checkbox toggles and radio exclusivity expose real checked booleans',
  { skip: !browser, timeout: 45000 },
  async () => {
    const result = await runLocalPreviewCapture(
      fixture(
        `
    document.body.innerHTML='<input id="check" type="checkbox" checked><input id="a" type="radio" name="choice" checked><input id="b" type="radio" name="choice">';
    document.querySelector('#check').checked=false;
    Object.defineProperty(document.querySelector('#check'),'checked',{get(){throw new Error('private getter must not run')}});
  `,
        [
          { type: 'expect', selector: '#check', state: 'checked', value: false },
          { type: 'click', selector: '#check' },
          { type: 'expect', selector: '#check', state: 'checked', value: true },
          {
            type: 'expect',
            selector: '#check',
            state: 'attribute',
            attribute: 'checked',
            value: '',
          },
          { type: 'click', selector: '#check' },
          { type: 'expect', selector: '#check', state: 'checked', value: false },
          { type: 'expect', selector: '#a', state: 'checked', value: true },
          { type: 'expect', selector: '#b', state: 'checked', value: false },
          { type: 'click', selector: '#b' },
          { type: 'expect', selector: '#a', state: 'checked', value: false },
          { type: 'expect', selector: '#b', state: 'checked', value: true },
          { type: 'expect', selector: '#b', state: 'checked', value: false },
        ],
      ),
    );
    assert.ok(
      result.interaction!.steps.slice(0, 11).every((step) => step.passed),
      JSON.stringify(result.interaction),
    );
    assert.equal(result.interaction!.steps[11].reason, 'assertion_failed');
    assert.equal(result.interaction!.steps[11].observed, true);
  },
);

test(
  'real Chromium: wrong targets, missing nodes, invalid and ambiguous selectors cannot yield form evidence',
  { skip: !browser, timeout: 45000 },
  async () => {
    const result = await runLocalPreviewCapture(
      fixture(
        `
    document.body.innerHTML='<div id="fake" role="checkbox" aria-checked="true"></div><input id="text"><input class="many" type="checkbox"><input class="many" type="checkbox">';
      Object.defineProperty(document.querySelector('#text'),'type',{get(){return 'checkbox'}});
    Object.defineProperty(document.querySelector('#fake'),'value',{get(){throw new Error('private getter')}});
    Object.defineProperty(document.querySelector('#fake'),'checked',{get(){throw new Error('private getter')}});
  `,
        [
          { type: 'expect', selector: '#fake', state: 'value', value: '' },
          { type: 'expect', selector: '#fake', state: 'checked', value: false },
          { type: 'expect', selector: '#text', state: 'checked', value: false },
          { type: 'expect', selector: '#absent', state: 'value', value: '' },
          { type: 'expect', selector: '#absent', state: 'checked', value: false },
          { type: 'expect', selector: '.many', state: 'value', value: '' },
          { type: 'expect', selector: '.many', state: 'checked', value: false },
          { type: 'expect', selector: '[', state: 'value', value: '' },
          { type: 'expect', selector: '[', state: 'checked', value: false },
        ],
      ),
    );
    assert.deepEqual(
      result.interaction?.steps.map((step) => step.reason),
      [
        'action_failed',
        'action_failed',
        'action_failed',
        'not_found',
        'not_found',
        'ambiguous_selector',
        'ambiguous_selector',
        'invalid_selector',
        'invalid_selector',
      ],
    );
    assert.ok(
      result.interaction!.steps.every((step) => !step.passed && step.observed === undefined),
    );
  },
);

test(
  'real Chromium: new assertions retain opaque origin, network blocking and click timeouts',
  { skip: !browser, timeout: 45000 },
  async (t) => {
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      res.end('private');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as { port: number }).port;
    const started = Date.now();
    const result = await runLocalPreviewCapture(
      fixture(
        `
    document.body.innerHTML='<button id="disabled" disabled>Disabled</button><input id="check" type="checkbox"><input id="value" value="safe">';
    document.body.dataset.opaque=String(origin==='null');
    fetch('http://127.0.0.1:${port}/fetch').catch(()=>{});
    const image=new Image(); image.src='http://127.0.0.1:${port}/image'; document.body.append(image);
  `,
        [
          { type: 'click', selector: '#disabled' },
          { type: 'expect', selector: '#missing', state: 'hidden' },
          { type: 'expect', selector: '#check', state: 'checked', value: false },
          { type: 'expect', selector: '#value', state: 'value', value: 'safe' },
          {
            type: 'expect',
            selector: 'body',
            state: 'attribute',
            attribute: 'data-opaque',
            value: 'true',
          },
        ],
      ),
    );
    assert.equal(result.interaction?.steps[0].reason, 'timeout');
    assert.ok(result.interaction!.steps.slice(1).every((step) => step.passed));
    assert.equal(requests, 0);
    assert.ok(result.missingAssets.some((asset) => asset.includes('/image')));
    assert.ok(
      Date.now() - started < 20000,
      'bounded click failure must not consume the process deadline',
    );
  },
);
