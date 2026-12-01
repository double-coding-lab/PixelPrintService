import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { defaultFontFaces, fontFacesSchema, fontFaceSources } from '../src/config/fontFaces';
import { injectFontFaces } from '../src/functions/d2c/run/fontFaces';
import { createGenerationTools } from '../src/functions/d2c/run/tools';
import { prefetchFontAssets } from '../src/functions/d2c/preview/fontAssets';

const family = 'Alibaba PuHuiTi';
const inject = (css: string) => injectFontFaces('pages/home/index.scss', css, defaultFontFaces);
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

test('only used family and weights are emitted; comments, string values and unrelated files stay unchanged', () => {
  for (const css of [
    '',
    '.a { color: red; }',
    `/* font-family: '${family}' */ .a { content: 'font-family: ${family}'; }`,
  ])
    assert.equal(inject(css), css);
  const css = `.a { font-family: '${family}', sans-serif; font-weight: 700; }`;
  const result = inject(css);
  assert.match(result, /AlibabaPuHuiTi-Bold[.]woff2/);
  assert.doesNotMatch(
    result,
    /Regular[.]woff2|Light[.]woff2|Medium[.]woff2|Heavy[.]woff2|FZLanTing/,
  );
  assert.equal((result.match(/@font-face/g) ?? []).length, 1);
  assert.ok(result.startsWith(css));
  assert.equal(injectFontFaces('assets.txt', css, defaultFontFaces), css);
  assert.equal(injectFontFaces('pages/home/styles.ts', css, defaultFontFaces), css);
});

test('SCSS inheritance, standalone weight selectors, shorthand and browser weight fallback retain necessary faces', () => {
  const result = inject(
    `.page { font-family: '${family}'; .title { font-weight: bold; } } .strong { font-weight: 900; }`,
  );
  for (const file of ['Regular', 'Bold', 'Heavy'])
    assert.match(result, new RegExp(file + '[.]woff2'));
  assert.doesNotMatch(result, /Light[.]woff2|Medium[.]woff2|FZLanTing/);
  assert.match(inject(`.a { font: 500 16px/1.3 '${family}'; }`), /Medium[.]woff2/);
  assert.match(inject(`.a { font-family: '${family}'; font-weight: 600; }`), /Bold[.]woff2/);
  assert.match(
    inject(`.a { font-family: FZLanTingYuanS-H-GB; font-weight: 700; }`),
    /GB-full[.]woff2/,
  );
});

test('managed declarations are idempotent and removed when unused; authored declarations and invalid CSS are preserved', () => {
  const source = `.a { font-family: '${family}'; font-weight: 700; }`;
  const first = inject(source);
  assert.equal(inject(first), first);
  const changed = inject(first.replace('font-weight: 700;', 'font-weight: 500;'));
  assert.match(changed, /Medium[.]woff2/);
  assert.doesNotMatch(changed, /Bold[.]woff2/);
  assert.doesNotMatch(
    inject(first.replace(`font-family: '${family}';`, 'font-family: sans-serif;')),
    /@font-face/,
  );
  assert.doesNotMatch(injectFontFaces('x.scss', first, []), /@font-face/);
  const authored = `@font-face { font-family: '${family}'; src: url('https://font.example/custom.woff2'); font-weight: 700; }\n${source}`;
  assert.equal(inject(authored), authored);
  const broken = `.a { font-family: '${family}';`;
  assert.equal(inject(broken), broken);
});

test('font configuration validates each face, duplicate identities and only permits configured HTTPS font origins', () => {
  assert.equal(fontFacesSchema.parse(defaultFontFaces).length, 6);
  assert.equal(fontFaceSources(defaultFontFaces), 'https://images3.c-ctrip.com');
  assert.equal(fontFaceSources([]), '');
  for (const patch of [
    { src: 'javascript:alert(1)' },
    { src: 'http://font.example/a.woff2' },
    { src: 'https://user:password@font.example/a.woff2' },
    { family: 'x; color:red' },
    { weight: 0 },
    { weight: 400.5 },
  ])
    assert.equal(fontFacesSchema.safeParse([{ ...defaultFontFaces[0], ...patch }]).success, false);
  assert.equal(
    fontFacesSchema.safeParse([defaultFontFaces[0], defaultFontFaces[0]]).success,
    false,
  );
  assert.equal(
    fontFaceSources([{ ...defaultFontFaces[0], src: 'https://bad.example/a\nscript' }]),
    '',
  );
});

test('capture prefetch reads only referenced configured fonts and rejects invalid bytes without following arbitrary URLs', async (t) => {
  const face = defaultFontFaces[4];
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    requests.push(url);
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    return new Response(Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(16)]));
  });
  const signal = new AbortController().signal;
  const input = [
    {
      content: Buffer.from(
        `@font-face { src: url('${face.src}'); } /* https://other.example/private.woff2 */`,
      ),
      mimeType: 'text/css',
    },
  ];
  const result = await prefetchFontAssets(input, defaultFontFaces, signal);
  assert.deepEqual(requests, [face.src]);
  assert.equal(result.assets[0].mimeType, 'font/woff2');
  assert.deepEqual(result.missingAssets, []);
  await prefetchFontAssets(
    [{ content: Buffer.from('.page { color: red; }'), mimeType: 'text/css' }],
    defaultFontFaces,
    signal,
  );
  assert.equal(requests.length, 1);
  t.mock.method(globalThis, 'fetch', async () => new Response('<html>not a font</html>'));
  const failed = await prefetchFontAssets(input, defaultFontFaces, signal);
  assert.equal(failed.assets.length, 0);
  assert.deepEqual(failed.missingAssets, [face.src]);
  assert.ok(failed.errors.has('FONT_ASSET_FETCH_FAILED'));
});

test('generation write/edit persists injected bytes and returns the actual hash for sequential edits', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'font-faces-tools-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const workspace = path.join(directory, 'workspace');
  const resources = path.join(directory, 'resources');
  const bin = path.join(resources, 'templates/skills/pp-d2c/bin');
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(bin, { recursive: true });
  for (const file of ['figma.mjs', 'check-rules.mjs'])
    await fs.writeFile(path.join(bin, file), 'throw new Error("must not execute");');
  await fs.writeFile(path.join(workspace, 'pp-d2c.config.json'), '{}');
  const saved = new Map<string, string>();
  const forbidden = async (): Promise<never> => {
    assert.fail('must not request network or binary storage');
  };
  const { tools } = await createGenerationTools({
    restored: {
      directory,
      workspace,
      resources,
      skill: '',
      skillFile: '',
      configHash: '',
      bundleHash: '',
      dispose: async () => {},
    },
    target: 'h5',
    figmaUrl: null,
    proxyUrl: '',
    allowedHosts: [],
    textFileBytes: 65536,
    uploadBytes: 65536,
    signal: new AbortController().signal,
    token: forbidden,
    redact: (value) => value,
    save: async (file, content) => {
      saved.set(file, content);
    },
    saveBinary: forbidden,
    remove: forbidden,
    assertLease: async () => {},
  });
  const file = 'pages/home/index.scss';
  await tools.write(file, `.a { font-family: '${family}'; font-weight: 400; }`);
  const initial = saved.get(file)!;
  assert.match(initial, /Regular[.]woff2/);
  assert.equal(await fs.readFile(path.join(workspace, file), 'utf8'), initial);
  const receipt = JSON.parse(
    await tools.edit(
      file,
      `font-family: '${family}'; font-weight: 400;`,
      `font-family: '${family}'; font-weight: 700;`,
      sha(initial),
    ),
  );
  const updated = saved.get(file)!;
  assert.equal(receipt.sha256, sha(updated));
  assert.match(updated, /Bold[.]woff2/);
  assert.doesNotMatch(updated, /Regular[.]woff2/);
  await tools.edit(
    file,
    `font-family: '${family}'; font-weight: 700;`,
    `font-family: '${family}'; font-weight: 500;`,
    receipt.sha256,
  );
  assert.match(saved.get(file)!, /Medium[.]woff2/);
});
