import assert from 'node:assert/strict';
import test from 'node:test';
import {
  inspectorSourceRequest,
  inspectorStyleNames,
  validateInspectorMessage,
  type InspectedElement,
} from '../web/src/workspace/PreviewInspector';
import { inspectorSearchFiles, searchFileContents } from '../web/src/workspace/globalSearch';

const channel = 'test_channel_1234567890';
const element: InspectedElement = {
  tagName: 'div',
  id: 'card',
  className: 'css-view-175oi2r r-display-6koalj',
  nodeId: '12:34',
  selector: '#card > div:nth-of-type(2)',
  rect: { x: -2, y: 10, width: 375.25, height: 200 },
  styles: Object.fromEntries(inspectorStyleNames.map((name) => [name, 'initial'])),
};

function selection(value: unknown) {
  return { type: 'pixelprint:inspect-element', channel, mode: 'pinned', element: value };
}

test('RN 审查属性时用源码样式名，节点 ID 和运行时类均不抢占', () => {
  const source = {} as Window;
  const check = (styleName: unknown) =>
    validateInspectorMessage(
      { data: selection({ ...element, styleName }), source, origin: 'null' },
      source,
      channel,
    );
  const message = check('scrollContent');
  assert.ok(message && 'element' in message && message.element);
  assert.deepEqual(inspectorSourceRequest(message.element, 'padding'), {
    query: 'scrollContent',
    property: 'padding',
  });
  assert.deepEqual(
    inspectorSourceRequest({ ...element, id: '', nodeId: '', styleName: 'scrollContent' }),
    { query: 'scrollContent' },
  );
  assert.equal(check('styles[foo()]'), null);
});

test('审查样式名时跳过规则报告，手动搜索仍覆盖完整副本', () => {
  const draft = [
    { path: 'pages/home/rule-hits.json', content: '{"style":"scrollContent"}' },
    { path: 'pages/home/index.tsx', content: '<View style={styles.scrollContent}/>' },
    { path: 'pages/home/styles.ts', content: 'scrollContent: { padding: 8 }' },
  ];
  const results = searchFileContents(inspectorSearchFiles(draft), 'scrollContent');
  assert.deepEqual(
    results.groups.map((group) => group.path),
    ['pages/home/index.tsx', 'pages/home/styles.ts'],
  );
  assert.equal(searchFileContents(draft, 'scrollContent').count, 3);
});
