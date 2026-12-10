import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import DesignReferencePanel, {
  designReferenceFiles,
} from '../web/src/workspace/DesignReferencePanel';
import type { FileInfo } from '../web/src/workspace/types';

const root: FileInfo = {
  fileId: 'root-design',
  path: 'design-reference/root-92_823.png',
  kind: 'attachment',
  size: 100,
  revision: 2,
  mimeType: 'image/png',
  url: 'https://images.example.com/root.png',
};

test('会话空状态及已有图均提供重新生成入口，忙碌时禁用，冻结版本只读', () => {
  for (const files of [[], [root]]) {
    const html = renderToStaticMarkup(
      React.createElement(DesignReferencePanel, {
        files,
        onRegenerate: async () => {},
      }),
    );
    assert.match(html, /重新生成/);
    const busy = renderToStaticMarkup(
      React.createElement(DesignReferencePanel, {
        files,
        busy: true,
        onRegenerate: async () => {},
      }),
    );
    assert.match(busy, /disabled/);
  }
  assert.doesNotMatch(
    renderToStaticMarkup(
      React.createElement(DesignReferencePanel, {
        files: [root],
      }),
    ),
    /重新生成/,
  );
});

test('原设计稿只读取已保存目标根，不把切图、运行截图或同名源码当原图', () => {
  assert.deepEqual(
    designReferenceFiles([
      root,
      { ...root, fileId: 'slice', path: 'static/theme-page/root-92_823.png' },
      { ...root, fileId: 'runtime', path: 'screenshots/root-92_823.png' },
      { ...root, fileId: 'source', kind: 'source' },
      { ...root, fileId: 'unsafe', path: 'design-reference/../root-92_823.png' },
    ]),
    [root],
  );
  const html = renderToStaticMarkup(React.createElement(DesignReferencePanel, { files: [root] }));
  assert.match(html, /原设计稿/);
  assert.match(html, /图片修订 r2/);
  assert.match(html, /92.*823/);
  assert.match(html, /src="https:\/\/images.example.com\/root.png"/);
  assert.match(html, /ant-image/);
  assert.doesNotMatch(html, /<iframe|<textarea|contenteditable|手机预览|全屏预览|phone-preview/);
});

test('缺失原图显示空状态，加载中显示骨架，不推断或伪造截图', () => {
  assert.match(
    renderToStaticMarkup(React.createElement(DesignReferencePanel, { files: [] })),
    /暂无原设计稿截图/,
  );
  assert.match(
    renderToStaticMarkup(React.createElement(DesignReferencePanel, { loading: true })),
    /ant-skeleton/,
  );
  assert.doesNotMatch(
    renderToStaticMarkup(React.createElement(DesignReferencePanel)),
    /<img[^>]+src=/,
  );
});

test('失效或不安全图片地址明确失败，多份根截图支持选择且不借用会话之外的文件', () => {
  for (const url of [null, 'javascript:alert(1)', 'data:image/png;base64,AA==', '//host/a.png']) {
    const html = renderToStaticMarkup(
      React.createElement(DesignReferencePanel, { files: [{ ...root, url }] }),
    );
    assert.match(html, /设计稿截图暂不可用/);
    assert.doesNotMatch(html, /<img[^>]+src=/);
  }
  const html = renderToStaticMarkup(
    React.createElement(DesignReferencePanel, {
      files: [root, { ...root, fileId: 'other', path: 'design-reference/root-92_999.png' }],
    }),
  );
  assert.match(html, /选择原设计稿截图/);
});
