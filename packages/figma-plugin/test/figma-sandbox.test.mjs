import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { build } from 'esbuild';

test('Figma main bundle works without DOM, URL, fetch, or private fileKey access', async () => {
  const messages = [];
  let saved, opened;
  const api = {
    currentPage: { selection: [{ id: '1:2', name: '画板' }] },
    get fileKey() {
      throw Error('private API unavailable');
    },
    showUI: () => {},
    on: () => {},
    ui: { postMessage: (m) => messages.push(m) },
    clientStorage: {
      getAsync: async () => ({}),
      setAsync: async (k, v) => (saved = v),
    },
    openExternal: (url) => (opened = url),
  };
  const bundled = await build({
    entryPoints: ['src/figma.mjs'],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: 'es2017',
    define: { __html__: JSON.stringify('<html/>') },
  });
  const context = vm.createContext({ figma: api });
  vm.runInContext(bundled.outputFiles[0].text, context);
  assert.equal(messages[0].value.fileKey, null);
  assert.equal(messages[0].value.ids[0], '1:2');
  await api.ui.onmessage({
    id: 'save',
    type: 'save',
    value: {
      link: 'https://figma.com/design/abc/',
      target: 'h5',
      token: 'secret',
    },
  });
  assert.equal(saved.link, 'https://figma.com/design/abc/');
  assert.equal(saved.token, undefined);
  await api.ui.onmessage({
    id: 'open',
    type: 'open',
    value: 'https://platform.example/workbench/w/sessions/s',
  });
  assert.equal(opened, 'https://platform.example/workbench/w/sessions/s');
  await api.ui.onmessage({
    id: 'bad',
    type: 'open',
    value: 'https://platform.example@evil.example/',
  });
  assert.equal(messages.at(-1).error.includes('失败'), true);
});
