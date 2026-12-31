import assert from 'node:assert/strict';
import test from 'node:test';
import { elementLabel, splitElements, withElements } from '../web/src/workspace/elementReference';

test('引用显示目标与序号，超长类名保留首尾', () => {
  const path =
    'div.home-pool__inner > div.home-pool__pool:nth-of-type(2) > img.home-pool__prizeImg:nth-of-type(3)';
  assert.equal(elementLabel(path), 'img.home-pool__prizeImg · 3');
  assert.equal(elementLabel('#submit'), '#submit');
  const label = elementLabel('img.home-' + 'very-long-'.repeat(10) + 'prizeImg');
  assert.ok(label.length <= 30);
  assert.match(label, /^img\.home-.*….*prizeImg$/);
});

test('同名目标保留独立选择器，单独移除不会影响另一条和原文', () => {
  const selectors = ['div.first > img.cover', 'div.second > img.cover'];
  const text = '调整这两张图';
  const first = withElements(text, [], selectors[0]);
  const draft = withElements(text, splitElements(first).elements, selectors[1]);
  const parsed = splitElements(draft);
  assert.equal(parsed.text, text);
  assert.deepEqual(
    parsed.elements.map((e) => e.label),
    ['img.cover', 'img.cover'],
  );
  assert.ok(parsed.elements[0].title.includes(selectors[0]));
  assert.equal(withElements(text, parsed.elements), draft);
  const remaining = withElements(text, parsed.elements.slice(1));
  assert.ok(remaining.includes(selectors[1]) && !remaining.includes(selectors[0]));
  assert.equal(withElements(text, []), text);
  assert.equal(splitElements('预览元素 示例').text, '预览元素 示例');
});

test('历史气泡显示元素引用短标签，单换行、后续正文和代码示例可共存', async () => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { UserMessageBody } = await import('../web/src/workspace/UserMessageBody');
  const selector = '#root > div.home-page > button.home-testToggle';
  const line =
    '预览元素（仅供定位）' +
    JSON.stringify({
      entry: 'pages/home/index.jsx',
      revision: 245,
      selector,
      rect: { width: 239 },
      styles: { position: 'fixed' },
    });
  const value = ['移除页面上的这个按钮', line, '添加到测试场景中去'].join('\r\n');
  const html = renderToStaticMarkup(createElement(UserMessageBody, { value }));
  assert.match(html, /元素引用 · button\.home-testToggle/);
  assert.match(html, /移除页面上的这个按钮/);
  assert.match(html, /添加到测试场景中去/);
  assert.doesNotMatch(html, /仅供定位|position|&quot;rect&quot;/);
  const code = renderToStaticMarkup(
    createElement(UserMessageBody, { value: ['```text', line, '```'].join('\n') }),
  );
  assert.match(code, /仅供定位/);
  assert.doesNotMatch(code, /composer-elements/);
});
