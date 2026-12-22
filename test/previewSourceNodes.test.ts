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

test('RN 预览保留静态样式名，不执行动态表达式或改写原样式', async () => {
  const { createPreviewSourceNodes } = await import(
    pathToFileURL(path.resolve('preview-template/container/source-nodes.mjs')).href
  );
  const plugin = createPreviewSourceNodes('rn', '/work');
  const transform = (jsx: string) =>
    plugin.transform(
      `import { View as Box } from 'react-native'; export default ${jsx}`,
      '/work/page.tsx',
    )?.code;
  assert.match(transform('<Box style={styles.scrollContent} />'), /ppStyle:"scrollContent"/);
  assert.match(
    transform(`<Box style={[sheet['root'], active && styles.bold]} data-node-id="a" />`),
    /nodeId:"a",ppStyle:"root"/,
  );
  const merged = transform('<Box dataSet={getData()} style={s.title} data-node-id={item.id} />');
  assert.match(merged, /ppStyle:"title"/);
  assert.equal(merged.match(/getData\(\)/g).length, 1);
  assert.ok(merged.includes('data-node-id={item.id}'));
  for (const expr of ['styles[key]', 'getStyle()', '{padding: 4}', 'active && styles.bold'])
    assert.equal(transform(`<Box style={${expr}} />`), undefined);
});
