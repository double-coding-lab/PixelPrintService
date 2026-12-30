import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { localDataImports } from '../container/localAnimationImports.mjs';

test('only relative literal imports of existing data can join the page chunk', () => {
  const files = new Map([
    [
      'anim.js',
      '// source\nexport default {"x":1};\nexport async function loadLottieForNative() { return fetch("/test"); }',
    ],
    ['anim.json', '{"x":2}'],
    ['effect.js', 'export default sideEffect();'],
  ]);
  const analyze = (expression) => localDataImports('pages/home.tsx', expression, files);
  assert.deepEqual([...analyze("() => import('../anim.js')")], ['../anim.js']);
  assert.deepEqual([...analyze("import /*webpackChunkName*/ ('../anim.json')")], ['../anim.json']);
  for (const expr of [
    'import(variable)',
    "import('../effect.js')",
    "import('react')",
    "import('../missing.json')",
    "import('../anim.js?raw')",
    "import('../../anim.js')",
    "import('../anim.js', options)",
  ])
    assert.equal(analyze(expr), undefined);
});

test('saving local animation data keeps a refreshable page and updates its chunk', async () => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'pp-lottie-preview-')));
  const previous = process.env.PIXELPRINT_PREVIEW_ROOT;
  process.env.PIXELPRINT_PREVIEW_ROOT = directory;
  try {
    const input = path.join(directory, 'input');
    await mkdir(input);
    await writeFile(
      path.join(input, 'page.tsx'),
      `import player from 'lottie-web/build/player/lottie_light';
export default function Page(){ return <button onClick={async()=>player.loadAnimation({animationData:(await import('./anim.js')).default})}>Play</button>; }`,
    );
    const animation = path.join(input, 'anim.js');
    await writeFile(animation, 'export default {"nm":"FirstAnimation"};');
    const { buildPreview } = await import('../container/build.mjs');
    const options = {
      target: 'h5',
      entry: 'page.tsx',
      unit: 'px',
      rawBase: 750,
      hot: true,
      incremental: true,
    };
    const output = path.join(directory, 'output');
    async function manifest() {
      const html = await readFile(path.join(output, 'index.html'), 'utf8');
      const meta = /name="pp-refresh" content="([^"]+)"/.exec(html);
      assert.ok(meta, 'page must support in-frame refresh');
      const [, runtime, page] = meta[1].split(',');
      return { runtime, page, code: await readFile(path.join(output, page), 'utf8') };
    }
    const first = await buildPreview(options);
    assert.equal(first.prebundled, true);
    const before = await manifest();
    assert.match(before.code, /FirstAnimation/);
    await writeFile(animation, 'export default {"nm":"SecondAnimation"};');
    const second = await buildPreview({ ...options, cache: first });
    assert.equal(second.prebundled, true);
    const after = await manifest();
    assert.equal(after.runtime, before.runtime);
    assert.notEqual(after.page, before.page);
    assert.match(after.code, /SecondAnimation/);
    assert.doesNotMatch(after.code, /FirstAnimation/);
    await writeFile(animation, 'export default {nm: String(Date.now())};');
    assert.equal((await buildPreview({ ...options, cache: second })).prebundled, false);
  } finally {
    if (previous === undefined) delete process.env.PIXELPRINT_PREVIEW_ROOT;
    else process.env.PIXELPRINT_PREVIEW_ROOT = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
