import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { generationOrigin, isPageSource } from '../src/functions/d2c/version/firstGeneration';
import { inspectGenerationDelivery } from '../src/functions/d2c/run/delivery';

/** 使用与稳定文件一致的摘要，检查只解析文本，不运行生成代码。 */
function file(path: string, content = '') {
  return { path, content, sha256: createHash('sha256').update(content).digest('hex') };
}

test('交付检查发现缺失样式和子组件，支持索引、静态导出和动态本地导入', () => {
  const files = [
    file(
      'pages/page/index.tsx',
      "import './index.scss'; import Card from '../blocks/Card'; export { Footer } from './Footer'; const next = import('./next');",
    ),
  ];
  const missing = inspectGenerationDelivery(files, true, new Set());
  assert.equal(missing.problems.length, 4);
  assert.ok(missing.problems.some((value) => value.includes('./index.scss')));
  const ready = inspectGenerationDelivery(
    [
      ...files,
      file('pages/page/index.scss', '.page {}'),
      file('pages/blocks/Card/index.tsx', 'export default 1;'),
      file('pages/page/Footer.tsx', 'export const Footer = 1;'),
      file('pages/page/next.js', 'export default 1;'),
    ],
    true,
    new Set(),
  );
  assert.deepEqual(ready.problems, []);
  assert.notEqual(missing.signature, ready.signature);
});

test('明确生成要求不能只保存扫描报告；普通聊天及纯规则违规不要求重新生成', () => {
  assert.equal(
    inspectGenerationDelivery([file('pages/page/rule-hits.json', '{}')], true, new Set()).problems
      .length,
    1,
  );
  assert.deepEqual(inspectGenerationDelivery([], false, new Set()).problems, []);
  assert.deepEqual(
    inspectGenerationDelivery(
      [
        file('pages/page/index.tsx', 'export default 1;'),
        file('pages/page/check-report.json', '{"passed":false}'),
      ],
      true,
      new Set(),
    ).problems,
    [],
  );
});

test('包导入、注释、字符串和显式类型依赖不误判；修改范围不追究无关旧文件', () => {
  const files = [
    file(
      'pages/index.tsx',
      "import React from 'react'; import type { X } from './types'; // import './fake';\nconst text = \"import './fake2'\"; export default 1;",
    ),
    file('pages/old.tsx', "import './missing.scss';"),
  ];
  assert.deepEqual(
    inspectGenerationDelivery(files, false, new Set(['pages/index.tsx'])).problems,
    [],
  );
});

test('只有 H5 禁止页面依赖区块，组合模式仍检查缺少的组件', () => {
  const entry = file(
    'pages/home/index.tsx',
    "import Header from './blocks/header'; import styles from './styles'; export default () => <Header/>;",
  );
  const files = [
    entry,
    file('pages/home/styles.ts', 'export default {};'),
    file('pages/home/blocks/header/index.tsx', 'export default () => null;'),
  ];
  assert.deepEqual(inspectGenerationDelivery(files, true, new Set(), false).problems, []);
  assert.match(inspectGenerationDelivery(files, true, new Set(), true).problems.join(), /JSX/);
  assert.match(
    inspectGenerationDelivery(files.slice(0, 2), true, new Set(), false).problems.join(),
    /尚未保存/,
  );
  for (const directive of ['import', 'use', 'forward']) {
    const sheet = file('pages/home/index.scss', '@' + directive + " './blocks/header/index.scss';");
    assert.match(
      inspectGenerationDelivery(
        [...files, sheet],
        false,
        new Set([sheet.path]),
        true,
      ).problems.join(),
      /实际样式/,
    );
  }
  const sheet = file(
    'pages/home/index.scss',
    "// @import './blocks/header/index.scss';\n.title { color:red; }",
  );
  assert.deepEqual(
    inspectGenerationDelivery([...files.slice(1), sheet], false, new Set([sheet.path]), true)
      .problems,
    [],
  );
});

test('导入动画不算首次生成页面，交付时可从页面引用动画模块', () => {
  const animation = file('lottie/庆祝.js', 'export default {layers: []};');
  assert.equal(
    generationOrigin(
      [{ ...animation, kind: 'source' }],
      [{ kind: 'file_changed', displayPayload: { path: animation.path } }],
    ),
    'empty',
  );
  assert.equal(isPageSource('pages/ch.js'), true);
  assert.equal(isPageSource('lottie/scene.jsx'), true);
  assert.match(
    inspectGenerationDelivery([animation], true, new Set()).problems.join(),
    /尚未保存页面源码/,
  );
  const block = file('pages/home/blocks/card/index.jsx', 'export default () => null;');
  assert.match(
    inspectGenerationDelivery([animation, block], true, new Set(), true).problems.join(),
    /只保存了区块/,
  );
  const entry = file(
    'pages/home/index.jsx',
    "import data from '../../lottie/庆祝'; export default () => data.layers.length;",
  );
  assert.deepEqual(
    inspectGenerationDelivery([entry, animation], true, new Set(), true).problems,
    [],
  );
});
