import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const local = { skip: process.env.PREVIEW_CAPTURE_LOCAL_TEST !== '1' };
const lazy = '<img loading="lazy" width="40" height="40" style="position:fixed;top:40000px"';
const pixel = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';

/** Exercise the real offline child protocol, including CSP, without a host prefetch or build. */
function capture(html, script = '', inspection = {}) {
  const files = [
    ['index.html', 'text/html', '<!doctype html><body>' + html + '<script src="main.js"></script>'],
    ['main.js', 'text/javascript', script],
  ].map(([path, mimeType, body]) => ({
    path,
    mimeType,
    content: Buffer.from(body).toString('base64'),
  }));
  const child = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./capture.mjs', import.meta.url))],
    {
      input: JSON.stringify({
        width: 375,
        files,
        inspection,
        assetBase: 'https://assets.example.test/images/',
      }),
      timeout: 20000,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
    },
  );
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  assert.equal(result.error, undefined);
  assert.ok(result.image.length);
  return result;
}

test('empty placeholders and unrequested hidden lazy images do not poison the page', local, () => {
  const result = capture(
    '<img><img src=""><img src=" "><img hidden loading="lazy" src="unused.png">',
  );
  assert.deepEqual(result.missingAssets, []);
  assert.deepEqual(result.errors, []);
});

test(
  'a delayed image settles in place after a single click before layout is collected',
  local,
  () => {
    const result = capture(
      '<button>show</button>',
      `const button = document.querySelector('button');
    button.onclick = () => {
      if (document.querySelector('img')) throw Error('repeated click');
      button.insertAdjacentHTML('afterend', '${lazy} src="pending.png">');
      setTimeout(() => {
        const img = document.querySelector('img');
        img.src = '${pixel}';
        img.style.top = '50px';
        document.body.style.height = '1350px';
      }, 470);
    };`,
      { actions: [{ type: 'click', selector: 'button' }] },
    );
    assert.deepEqual(result.missingAssets, []);
    assert.deepEqual(result.errors, []);
    assert.equal(result.interaction.passed, true);
    assert.ok(result.height >= 1350);
  },
);

test('unsettled offscreen sources still block, including srcset before selection', local, () => {
  const result = capture(`${lazy} src="pending.png">${lazy} srcset="pending-set.png 1x">`);
  assert.ok(result.missingAssets.includes('/dist/pending.png'));
  assert.ok(result.missingAssets.includes('srcset:'));
  assert.ok(result.errors.some(({ code }) => code === 'ASSET_NOT_READY'));
});

test('actual failures survive DOM removal, hidden layout, SVG, CSS and image decode', local, () => {
  const result = capture(
    '<img hidden src="real.png"><img src="data:image/png;base64,AAAA">' +
      '<div style="background:url(background.png);height:40px"></div>' +
      '<svg><image href="vector.png" width="20" height="20"/></svg>',
    `const img = new Image();
    img.onerror = () => img.remove();
    document.body.append(img);
    img.src='https://assets.example.test/images/unavailable.png';`,
  );
  assert.deepEqual(result.missingAssets.sort(), [
    '/dist/background.png',
    '/dist/real.png',
    '/dist/vector.png',
    'data:',
    'https://assets.example.test/images/unavailable.png',
  ]);
  assert.ok(result.errors.some(({ code }) => code === 'CDN_ASSET_NOT_PREFETCHED'));
  assert.ok(!result.errors.some(({ code }) => code === 'ASSET_NOT_READY'));
});

test('late player mounting still requires measured motion', local, () => {
  const result = capture(
    '<div id="host"></div>',
    `setTimeout(() => {
      document.querySelector('#host').innerHTML =
        '<style>@keyframes move{to{transform:translateX(80px)}}rect{animation:move 1s linear infinite}</style>' +
        '<svg width="100" height="20"><rect width="10" height="10"/></svg>';
    }, 490);`,
    { animation: { selector: '#host', atMs: 350 } },
  );
  assert.equal(result.animation.status, 'changed');
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.missingAssets, []);
});
