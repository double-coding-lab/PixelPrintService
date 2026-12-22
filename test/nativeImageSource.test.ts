import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { nativeImageSource } from '../src/functions/d2c/run/nativeImageSource';
import { createGenerationTools } from '../src/functions/d2c/run/tools';
import { ToolIssue } from '../src/functions/d2c/run/toolFeedback';

const file = 'pages/home/blocks/entry-card/index.tsx';
const asset = 'assets/theme-student-ai-entry-card/ai-assistant-icon.png';
const ref = '../../../../' + asset;
const url = 'https://images.example.test/card.png?version=1&size=2';
const urls = {
  [asset]: url,
  'assets/other/ai-assistant-icon.png': 'https://images.example.test/other.png',
};
const invalid = (error: unknown) =>
  error instanceof ToolIssue && error.feedback.code === 'INVALID_ASSET_URL';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
for (const target of ['rn', 'xtaro'] as const) {
  const value = target === 'rn' ? `{ uri: "${url}" }` : `"${url}"`;
  const image = target === 'rn' ? 'Image source' : 'XImage src';
  test(target + ' 区分同名图片，静态导入与组件属性替换，注释及已有 URL 原样保留', () => {
    const note = `// require('${ref}')\nconst message="require('${ref}')";`;
    const source = `${note}\nimport art from '${ref}';\nconst logo = require('${ref}');\nconst el=<${image}={require('${ref}')}/>;`;
    const mapped = nativeImageSource(target, file, source, urls)!;
    assert.equal(
      mapped,
      `${note}\nconst art = ${value};\nconst logo = ${value};\nconst el=<${image}={${value}}/>;`,
    );
    assert.equal(nativeImageSource(target, file, mapped, urls), mapped);
    assert.equal(
      nativeImageSource(target, file, `<${image}="${ref}"/>`, urls),
      `<${image}={${value}}/>`,
    );
    assert.equal(
      nativeImageSource(target, file, `const a={uri: '${ref}'}`, urls),
      `const a={uri: "${url}"}`,
    );
    assert.equal(nativeImageSource(target, file, "require('./ai-assistant-icon.png')", urls), null);
    assert.equal(
      nativeImageSource(target, file, "require('./styles')", urls),
      "require('./styles')",
    );
  });
}
for (const target of ['rn', 'xtaro', 'h5'] as const) {
  test(target + ' 写入和局部编辑共用真实 URL，验收阻止遗留本地切图，H5 不变', async (t) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'native-images-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const workspace = path.join(directory, 'workspace');
    await fs.mkdir(path.join(workspace, path.dirname(file)), { recursive: true });
    await fs.writeFile(path.join(workspace, 'pp-d2c.config.json'), '{}');
    const bin = path.join(
      directory,
      'templates/skills',
      target === 'h5' ? 'pp-d2c' : 'pp-d2c-rn',
      'bin',
    );
    await fs.mkdir(bin, { recursive: true });
    for (const script of ['figma.mjs', 'check-rules.mjs'])
      await fs.writeFile(path.join(bin, script), '');
    let saved = '';
    const { tools } = await createGenerationTools({
      restored: {
        directory,
        workspace,
        resources: directory,
        skill: '',
        skillFile: '',
        configHash: 'cfg',
        bundleHash: 'res',
        dispose: async () => {},
      },
      target,
      figmaUrl: 'https://www.figma.com/design/example/Page?node-id=1-2',
      proxyUrl: '',
      allowedHosts: [],
      textFileBytes: 65536,
      uploadBytes: 65536,
      signal: new AbortController().signal,
      assertLease: async () => {},
      assetUrls: () => urls,
      token: async () => assert.fail(),
      redact: (v) => v,
      save: async (name, content) => {
        if (name === file) saved = content;
      },
      saveBinary: async () => assert.fail(),
      remove: async () => assert.fail(),
    });
    const local = `const iconSource = require('${ref}');`;
    const result = await tools.write(file, local);
    if (target === 'h5') {
      assert.equal(saved, local);
      return;
    }
    assert.equal(
      saved,
      `const iconSource = ${target === 'rn' ? `{ uri: "${url}" }` : `"${url}"`};`,
    );
    assert.equal(JSON.parse(result).sha256, sha(saved));
    const edited = await tools.edit(
      file,
      saved,
      local.replace('iconSource', 'newIcon'),
      sha(saved),
    );
    assert.equal(JSON.parse(edited).sha256, sha(saved));
    assert.ok(saved.includes('newIcon') && saved.includes(url) && !saved.includes('require'));
    await assert.rejects(tools.write(file, "const unknown=require('./unknown.png')"), invalid);
    assert.equal(await fs.readFile(path.join(workspace, file), 'utf8'), saved);
    await fs.writeFile(path.join(workspace, file), local);
    await assert.rejects(tools.rules(path.dirname(file), 'block'), invalid);
  });
}
