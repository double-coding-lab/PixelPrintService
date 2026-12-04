import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
test('RNWeb预览保留静态设计节点并合并已有dataSet，不改交付源码或任意组件', async () => {
  const { createPreviewSourceNodes } = await import(
    pathToFileURL(path.resolve('preview-template/container/source-nodes.mjs')).href
  );
  const plugin = createPreviewSourceNodes('rn', '/work');
  const source = `import {View as Box} from 'react-native';export default <Box dataSet={{role:'test'}} data-node-id="1:42" />`;
  const result = plugin.transform(source, '/work/pages/home/index.tsx');
  assert.match(result.code, /dataSet=\{\{\.\.\.\(\{role:'test'\}\),nodeId:"1:42"\}\}/);
  assert.doesNotMatch(result.code, /data-node-id/);
  assert.equal(plugin.transform(source, '/outside/index.tsx'), undefined);
  assert.equal(
    createPreviewSourceNodes('h5', '/work').transform(source, '/work/index.tsx'),
    undefined,
  );
  assert.equal(
    plugin.transform(`export default <Custom data-node-id="1:42"/>`, '/work/index.tsx'),
    undefined,
  );
  assert.equal(
    plugin.transform(
      `import {View} from 'react-native';export default <View {...props} data-node-id="1:42"/>`,
      '/work/index.tsx',
    ),
    undefined,
  );
  const rn = createPreviewSourceNodes('rn', '/work').transform(
    `import {View} from 'react-native';export default <View data-node-id="2:8"/>`,
    '/work/index.tsx',
  );
  assert.match(rn.code, /nodeId:"2:8"/);
});

test('审查从设计节点定位源码，过滤运行类名并识别 CSS Modules 类名', async () => {
  const { inspectorSourceRequest } = await import('../web/src/workspace/PreviewInspector');
  const element = {
    tagName: 'div',
    id: '',
    className: 'css-view-175oi2r r-display-6koalj _routeCard_k8a9bc_1',
    nodeId: 'fixture:target',
    selector: '',
    rect: { x: 0, y: 0, width: 100, height: 20 },
    styles: {},
  };
  assert.deepEqual(inspectorSourceRequest(element), { query: 'fixture:target' });
  assert.deepEqual(inspectorSourceRequest({ ...element, nodeId: '' }), { query: 'routeCard' });
  assert.deepEqual(
    inspectorSourceRequest({ ...element, nodeId: '', className: 'css-view-175oi2r' }, 'width'),
    { query: 'width', property: 'width' },
  );
});
