import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  followupScopeText,
  localInteractionChange,
  needsFollowupVisualBaseline,
} from '../src/functions/d2c/run/agent/followupScope';
import { initialReasoningDecision } from '../src/functions/d2c/run/agent/reasoning';

test('局部范围以本次实际要求判断，保留约束不误判成布局重构', () => {
  for (const text of [
    '修复按钮点击切换，保持原有布局不变',
    '添加弹窗关闭按钮，保留样式和素材',
    '点击复选框切换勾选状态',
    'add tap to toggle the panel',
    '点击全选按钮，勾选全部复选框',
    'click to select all checkboxes, preserve existing layout',
  ]) {
    assert.equal(localInteractionChange(text, true), true, text);
    assert.equal(
      initialReasoningDecision({ userText: text, hasSourceFiles: true, localInteraction: true })
        .task,
      'local_interaction',
      text,
    );
  }
  for (const text of [
    '创建完整页面并实现点击',
    '跨模块修改点击逻辑',
    '修复弹窗并添加支付接口',
    '重做整个页面的交互',
    '重做全部页面的点击交互',
    '修改所有页面的点击行为',
    '修改按钮点击 https://example.org/page，修改数据库',
    'change click behavior on all pages',
    '解释如何实现按钮点击',
    '修改按钮点击，同时修改数据库',
  ])
    assert.equal(localInteractionChange(text, true), false, text);
  assert.equal(localInteractionChange('修复按钮点击', false), false);
  assert.match(followupScopeText('修改按钮，保持布局不变但添加后端接口'), /后端接口/);
});

test('视觉基线只在明确保留要求时强制，简单交互由Agent按需选择', () => {
  assert.equal(needsFollowupVisualBaseline('添加按钮点击切换'), false);
  assert.equal(needsFollowupVisualBaseline('添加按钮点击切换，保持原有样式不变'), true);
  assert.equal(needsFollowupVisualBaseline('add click, preserve existing layout'), true);
});

test('已有源码定位索引有界、排序稳定且不暴露内部资源路径', async () => {
  const { generationPlan } = await import('../src/functions/d2c/run/generationPlan');
  const files = [
    'pages/home/index.tsx',
    'pages/home/index.scss',
    '.d2c-cache/private.js',
    '../outside.js',
    '/host/file.ts',
    'assets/image.png',
  ];
  const plan = generationPlan({}, files);
  assert.match(plan, /可直接并行读取相关文件/);
  assert.match(plan, /2\/2/);
  assert.doesNotMatch(plan, /private\.js|outside\.js|host\/file\.ts|image\.png/);
  assert.equal(plan, generationPlan({}, [...files].reverse()));
  const large = generationPlan({}, [
    'pages/home/index.tsx',
    'pages/home/index.scss',
    ...Array.from({ length: 300 }, (_, i) => `pages/home/blocks/part-${i}/index.tsx`),
  ]);
  const indexLine = large.split('\n').find((line) => line.includes('源码定位索引'))!;
  assert.match(indexLine, /64\/302/);
  assert.match(indexLine, /\["pages\/home\/index.scss","pages\/home\/index.tsx"/);
  assert.ok(indexLine.length < 6400);
  assert.doesNotMatch(generationPlan({}, []), /源码定位索引/);
});
