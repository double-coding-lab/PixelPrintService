import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import MarkdownMessage from '../web/src/components/MarkdownMessage';

function render(text: string) {
  return renderToStaticMarkup(React.createElement(MarkdownMessage, { text }));
}

test('聊天中的裸链接在中文标点处结束，说明全文留在链接外', () => {
  const url =
    'https://images3.c-ctrip.com/train/activity/2026/20261229-houbu/fenshu-2-spring-gold-arrow.json';
  const description = '，这样可以吗，同时请注意不要把原有score- card.png图删除，隐藏就好';
  const html = render(url + description);
  assert.ok(html.includes('href="' + url + '"'));
  assert.ok(html.includes('>' + url + '</a>' + description));
});

test('保留裸链接中的中文路径、查询与编码标点，并支持 www 链接', () => {
  const html = render(
    'https://example.org/动画?q=春%EF%BC%8C节#详情。请查看 www.example.org/demo，收到',
  );
  const url = 'https://example.org/动画?q=春%EF%BC%8C节#详情';
  assert.ok(html.includes('href="' + new URL(url).href + '"'));
  assert.ok(html.includes('>' + url + '</a>。请查看'));
  assert.ok(html.includes('href="http://www.example.org/demo"'));
  assert.ok(html.includes('>www.example.org/demo</a>，收到'));
});

test('显式 Markdown 链接、尖括号链接和代码中的中文标点按原文保留', () => {
  const raw = 'https://example.org/春，夏';
  const html = render('[' + raw + '](' + raw + ') <' + raw + '> `' + raw + '`');
  assert.equal(html.split('href="' + new URL(raw).href + '"').length - 1, 2);
  assert.ok(html.includes('<code>' + raw + '</code>'));
});
