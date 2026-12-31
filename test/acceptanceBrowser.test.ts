import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { runLocalPreviewCapture } from '../src/functions/d2c/preview/capture';
import type { EditMinimum } from '../src/functions/d2c/preview/editAcceptance';
import { createPreviewInspection } from '../src/functions/d2c/preview/inspection';
import type { PreviewInspectionOptions } from '../src/functions/d2c/preview/interaction';
import type { PreviewService } from '../src/functions/d2c/preview/service';

const local = { skip: process.env.PREVIEW_CAPTURE_LOCAL_TEST !== '1', timeout: 120_000 };

/** 仅替换构建队列和存储，使用真实本地采集、断言与通过记录。每个页面独占一次修订。 */
async function inspect(
  html: string,
  options: PreviewInspectionOptions = {},
  {
    script = '',
    minimum,
    slice = false,
  }: { script?: string; minimum?: EditMinimum; slice?: boolean } = {},
) {
  const row = {
    previewId: 'local',
    entryPath: 'index.tsx',
    target: 'h5',
    fileRevision: 1,
    status: 'ready',
    error: null,
  };
  const files = [
    {
      path: 'index.html',
      mimeType: 'text/html; charset=utf-8',
      content: Buffer.from(
        `<!doctype html><meta charset="utf-8">${html}<script type="module" src="./main.js"></script>`,
      ),
    },
    { path: 'main.js', mimeType: 'text/javascript; charset=utf-8', content: Buffer.from(script) },
  ];
  const records = files.map(({ path, mimeType, content }) => ({
    path,
    mimeType,
    size: content.length,
    sha256: createHash('sha256').update(content).digest('hex'),
  }));
  const service = {
    createSession: async () => ({
      current: row,
      lastReady: null,
      entries: [row.entryPath],
      fileRevision: 1,
    }),
    get: async () => row,
    captureInputs: async () => ({ ...row, files, records }),
  } as unknown as PreviewService;
  const preview = createPreviewInspection({
    service,
    eid: 'local',
    sessionId: 'local',
    signal: new AbortController().signal,
    assertLease: async () => {},
    fontFaces: [],
    capture: runLocalPreviewCapture,
    minimum: () => minimum,
    layoutChecks: async () => ({
      checks: [],
      targets: slice ? [{ id: 'icon', path: 'icon.svg', alpha: 'visible' }] : [],
    }),
  });
  try {
    preview.changed();
    const report = JSON.parse(await preview.tools.inspect(undefined, options));
    assert.equal(report.ok, true, report.reason);
    assert.equal(report.coverage?.mode, 'page');
    assert.equal(report.truncated, undefined);
    return { report, pass: preview.tools.latestPassingCapture() };
  } finally {
    await preview.close();
  }
}

const label = {
  labels: [{ selector: '#title', text: '示例标题' }],
  motion: false,
  fullPage: false,
};

test('本地 Chromium：静态文案自动核对可见性、内容与溢出，任一不符均不通过', local, async () => {
  const render = (text: string, style = '') =>
    inspect(
      `<div id="title" style="white-space:nowrap;overflow:hidden;${style}">${text}</div>`,
      {},
      { minimum: label },
    );
  const good = await render('示例标题');
  assert.deepEqual(
    good.report.interaction.steps.map((step: { observed: unknown }) => step.observed),
    [true, '示例标题'],
  );
  assert.equal(good.report.layout.checked, 1);
  assert.deepEqual(good.report.layout.issues, []);
  assert.equal(good.pass?.interaction, false);

  const wrong = await render('旧标题');
  assert.equal(wrong.report.interaction.steps[1].reason, 'assertion_failed');
  assert.equal(wrong.pass, undefined);

  const hidden = await render('示例标题', 'display:none');
  assert.equal(hidden.report.interaction.steps[0].observed, false);
  assert.equal(hidden.pass, undefined);

  const clipped = await render('示例标题', 'width:8px');
  assert.equal(clipped.report.interaction.passed, true);
  const [issue] = clipped.report.layout.issues;
  assert.equal(issue.code, 'overflow');
  assert.equal(issue.selector, '#title');
  assert.ok(issue.actual > issue.expected);
  assert.equal(clipped.pass, undefined);
});

test('本地 Chromium：纯文案断言通过仍须排除不透明遮挡', local, async () => {
  const render = (background: string) =>
    inspect(
      `
      <div id="title">示例标题</div>
      <div style="position:relative;width:40px;height:40px">
        <img data-node-id="icon" width="40" height="40" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40'/%3E%3C/svg%3E">
        <div data-node-id="mask" style="position:absolute;inset:0;background:${background}"></div>
      </div>`,
      {},
      { minimum: label, slice: true },
    );
  const clear = await render('transparent');
  assert.equal(clear.report.sliceAudit.sampled, 1);
  assert.equal(clear.report.sliceAudit.failures, 0);
  assert.ok(clear.pass);

  const covered = await render('white');
  assert.equal(covered.report.interaction.passed, true);
  assert.equal(covered.report.sliceAudit.failures, 1);
  assert.deepEqual(covered.report.sliceAudit.issues, [
    { id: 'icon', reason: 'covered', blocker: 'mask' },
  ]);
  assert.equal(covered.pass, undefined);
});

test('本地 Chromium：同一面板点击往返，第二次点击无效时拒绝通过', local, async () => {
  const render = (toggle: string) =>
    inspect(
      '<button>切换</button><section hidden>内容</section>',
      {
        actions: [
          { type: 'expect', selector: 'section', state: 'hidden' },
          { type: 'click', selector: 'button' },
          { type: 'expect', selector: 'section', state: 'visible' },
          { type: 'click', selector: 'button' },
          { type: 'expect', selector: 'section', state: 'hidden' },
        ],
      },
      {
        script: `const panel = document.querySelector('section');
      document.querySelector('button').onclick = () => { panel.hidden = ${toggle}; };`,
      },
    );
  const roundTrip = await render('!panel.hidden');
  assert.deepEqual(
    roundTrip.report.interaction.steps.map((step: { observed?: boolean }) => step.observed),
    [false, undefined, true, undefined, false],
  );
  assert.equal(roundTrip.pass?.interaction, true);

  const stuck = await render('false');
  assert.equal(stuck.report.interaction.steps[3].passed, true);
  assert.equal(stuck.report.interaction.steps[4].reason, 'assertion_failed');
  assert.equal(stuck.pass, undefined);
});

test('本地 Chromium：仅播放器实际像素变化通过，静止与缺失均不通过', local, async () => {
  const player = '<svg width="120" height="24"><rect width="16" height="16"/></svg>';
  const render = (html: string) => inspect(html, { animation: { selector: 'svg', atMs: 400 } });
  const moving = await render(`<style>
    @keyframes move { to { transform:translateX(100px) } }
    rect { animation:move 2s linear infinite }
  </style>${player}`);
  assert.equal(moving.report.animation.status, 'changed');
  assert.ok(moving.pass);
  const still = await render(player);
  assert.equal(still.report.animation.status, 'unchanged');
  assert.equal(still.pass, undefined);
  const missing = await render('<div>等待播放</div>');
  assert.equal(missing.report.animation.status, 'unavailable');
  assert.equal(missing.pass, undefined);
});

test('本地 Chromium：即使文案和截图齐全，运行异常或资源缺失仍阻断验收', local, async () => {
  const html = '<div id="title">示例标题</div>';
  const broken = await inspect(
    html,
    {},
    { minimum: label, script: 'throw new Error("fixture failure")' },
  );
  assert.equal(broken.report.interaction.passed, true);
  assert.ok(
    broken.report.errors.some(({ code }: { code: string }) => code === 'PAGE_RUNTIME_ERROR'),
  );
  assert.equal(broken.pass, undefined);

  const missing = await inspect(html + '<img src="./missing.png">', {}, { minimum: label });
  assert.equal(missing.report.interaction.passed, true);
  assert.deepEqual(missing.report.missingAssets, ['/dist/missing.png']);
  assert.equal(missing.pass, undefined);
});
