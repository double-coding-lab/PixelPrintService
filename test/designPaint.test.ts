import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolMessage } from '@langchain/core/messages';
import { planDesignPaint } from '../src/functions/d2c/run/designPaint';
import { paintCoverage } from '../src/functions/d2c/run/paintCoverage';
import { prepareImageMessages } from '../src/functions/d2c/run/agent/images';
import type { SliceItem } from '../src/functions/d2c/run/slicePlan';

const gradient = {
  type: 'GRADIENT_LINEAR',
  gradientStops: [0, 1].map((position) => ({ position, color: { r: 0, g: 1, b: 0, a: position } })),
};
const card = {
  id: '1:2',
  type: 'FRAME',
  name: 'card',
  rectangleCornerRadii: [0, 0, 12, 12],
  clipsContent: true,
  fills: [gradient],
};
test('untagged gradients preserve stops and bottom corners, including nested overlays', () => {
  for (const target of ['h5', 'rn', 'xtaro']) {
    const items: SliceItem[] = [];
    const plans = planDesignPaint(
      {
        ...card,
        children: [
          { ...card, id: '1:3', name: 'overlay' },
          { ...card, id: '1:4', visible: false },
          { ...card, id: '1:5', name: 'bg-card' },
        ],
      },
      target,
      items,
    );
    assert.deepEqual(
      plans.map((p) => p.nodeId),
      ['1:2', '1:3'],
    );
    assert.equal(plans[0].strategy, target === 'h5' ? 'css' : 'linear');
    assert.equal(plans[0].stops, 2);
    assert.equal(plans[0].clip, true);
    assert.deepEqual(plans[0].radii, [0, 0, 12, 12]);
    assert.equal(items.length, 0);
  }
});
test('unsupported native gradients export decorative nodes only and retain live children', () => {
  const items: SliceItem[] = [];
  const plans = planDesignPaint(
    {
      ...card,
      fills: [{ ...gradient, type: 'GRADIENT_DIAMOND' }],
      children: [
        { ...card, id: '1:3', type: 'TEXT' },
        { ...card, id: '1:4', type: 'VECTOR' },
        { ...card, id: '1:5', clipsContent: false, fills: [{ ...gradient, opacity: 0 }] },
      ],
    },
    'rn',
    items,
  );
  assert.deepEqual(
    plans.map((p) => p.strategy),
    ['isolate', 'slice', 'slice'],
  );
  assert.deepEqual(
    items.map((i) => i.nodeId),
    ['1:3', '1:4'],
  );
});
test('another gradient cannot hide a solid fill or missing lower corner', () => {
  const check = (content: string) =>
    paintCoverage(planDesignPaint(card, 'rn', []), [{ path: 'card.tsx', content }]).map(
      (p) => p.rule,
    );
  assert.deepEqual(
    check(
      'const x=<View data-node-id="1:2" style={{backgroundColor:"#fff",borderBottomLeftRadius:12}}><LinearGradient/></View>',
    ),
    ['DESIGN-GRADIENT', 'DESIGN-RADIUS'],
  );
  assert.deepEqual(
    check(
      'const x=<LinearGradient data-node-id="1:2" style={{borderBottomLeftRadius:12,borderBottomRightRadius:12}}/>',
    ),
    [],
  );
});
test('block screenshot is design evidence and not runtime evidence', async () => {
  const imageRef = 'capture://' + 'a'.repeat(64);
  const msg = new ToolMessage({
    name: 'figma',
    tool_call_id: 'shot',
    content: JSON.stringify({ ok: true, kind: 'design-block', imageRef }),
  });
  const view = await prepareImageMessages([msg], async (ref) =>
    ref === imageRef ? { mimeType: 'image/png', data: Buffer.from('image') } : null,
  );
  assert.ok(view.hasImages);
  assert.match(JSON.stringify(view.messages), /设计区块截图/);
  assert.doesNotMatch(msg.text, /base64/);
});
