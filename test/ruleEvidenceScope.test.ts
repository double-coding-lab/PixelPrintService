import './helpers/projectFixture';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { scanDesignRules } from '../src/functions/d2c/run/ruleScan';
import { copyEditChanges, copyEditNodes } from '../src/functions/d2c/run/ruleScan/copyEdit';
import { copyScope } from '../src/functions/d2c/run/ruleScan/localBaseline';
import { nativeScanPending, nativeScanReport } from '../src/functions/d2c/run/ruleScan/report';
import { prepareRuleReuse } from '../src/functions/d2c/run/ruleScan/reuse';

const file = 'pages/detail/index.tsx';
const source = `import {active} from './state';
export const View = () => <>
  <span data-node-id="2:1">{active ? 'open' : ('closed')}</span>
  <span data-node-id="2:2">title</span>
  <span data-node-id="2:3">{'value'}</span>
</>`;
const next = source.replace('open', 'start').replace('closed', 'end').replace('title', 'name');
const directory = 'pixelprint/templates/skills/pp-d2c/rules';
const ruleSources = Object.fromEntries(
  await Promise.all(
    (await fs.readdir(directory))
      .filter((name) => name.endsWith('.md'))
      .map(async (name) => [name, await fs.readFile(directory + '/' + name, 'utf8')]),
  ),
);

/** 每个文本有独立颜色待审，根节点另有几何待审。 */
function input(values = ['open', 'title', 'value']) {
  return {
    rootNodeId: '1:1',
    origin: 'design-origin',
    target: 'h5',
    block: 'pages/detail',
    cacheKey: 'design',
    generatedAt: '2026-01-01',
    config: { unit: { scale: 1 } },
    ruleSources,
    cache: {
      _depth: null,
      node: {
        id: '1:1',
        type: 'FRAME',
        name: 'detail',
        children: [
          ...values.map((characters, i) => ({
            id: '2:' + (i + 1),
            type: 'TEXT',
            name: ['action', 'heading', 'amount'][i],
            characters,
            fills: [{ type: 'SOLID' }],
          })),
          { id: '3:1', type: 'VECTOR', vectorPaths: [{ data: 'M 0 0' }] },
        ],
      },
    },
  };
}

/** 用真实扫描生成完整旧报告，避免通过构造输入指纹放行。 */
function history(proof = true) {
  const scan = scanDesignRules(input());
  if (!proof) delete scan.textProof;
  return nativeScanReport(
    scan,
    JSON.stringify({
      nativeScan: { fingerprint: scan.fingerprint },
      nativeReview: scan.pending.flatMap(({ rule, nodeIds }) =>
        nodeIds.map((nodeId) => ({ rule, nodeId, decision: 'not_applicable', reason: '已复核' })),
      ),
    }),
  );
}

function evidence(content: string, after = next) {
  const changes = copyEditChanges(file, source, after)!;
  return { content, changes, nodeIds: changes.map((c) => c.id) };
}

test('分支和静态文案一起修改，按节点去重且分支不能作为单文案验收证据', () => {
  assert.deepEqual(copyEditNodes(file, source, next), ['2:1', '2:2']);
  assert.deepEqual(copyEditNodes(file, source, source.replace('closed', 'end')), ['2:1']);
  assert.deepEqual(
    copyEditNodes(file, source, source.replace('title', 'name').replace('value', 'price')),
    ['2:2', '2:3'],
  );
  const only = copyEditChanges(file, source, source.replace('open', 'start'))!;
  assert.equal(copyScope(input().cache.node, only[0]), undefined);
  const nested = source.replace("'open'", "(busy ? 'wait' : 'open')");
  assert.deepEqual(copyEditNodes(file, nested, nested.replace('wait', 'loading')), ['2:1']);
});

test('条件、依赖、属性、结构、动态值及节点归属不确定时回退', () => {
  for (const after of [
    next.replace('active ?', 'other ?'),
    next.replace('./state', './other'),
    next.replace('span ', 'span hidden '),
    next.replace('2:1', '9:9'),
    next.replace("'end'", 'label'),
    next.replace("'start'", "'start' + suffix"),
    next.replace("'start'", "''"),
    next.replace('name', '<i>name</i>'),
    next.replace('</>', ''),
    next.replace('active ?', 'active && ready ?'),
  ])
    assert.equal(copyEditChanges(file, source, after), undefined, after);
  for (const before of [
    source.replace("'closed'", 'dynamic'),
    source.replace("'closed'", 'getLabel()'),
    source.replace("'closed'", '\x60state:${name}\x60'),
    source.replace('2:3', '2:1'),
    source.replace('"2:3"', "{'2:1'}"),
    source.replace('span ', 'span {...props} '),
  ])
    assert.equal(copyEditChanges(file, before, before.replace('open', 'start')), undefined, before);
});

test('同指纹重开两个文案和共同祖先，未受影响的判断跨报告恢复保留', () => {
  const copyEdit = evidence(history());
  const scan = scanDesignRules({ ...input(), copyEdit });
  const { candidate } = prepareRuleReuse(scan, copyEdit.content, undefined, 1_000_000, (s) => s);
  assert.ok(candidate);
  const reopened = nativeScanPending(scan, candidate);
  assert.deepEqual(
    reopened.pending.map((p) => [p.rule, p.nodeId]),
    [
      ['R06', '2:1'],
      ['R06', '2:2'],
      ['R11', '1:1'],
    ],
  );
  assert.equal(reopened.reviewed, 1);
  const resumed = scanDesignRules({ ...input(), copyEdit: { ...copyEdit, content: candidate } });
  assert.deepEqual(
    nativeScanPending(resumed, nativeScanReport(resumed, undefined, candidate)),
    reopened,
  );
});

test('多处文案中只有静态值同步到缓存时，按旧指纹或 textProof 逐项重验', () => {
  for (const proof of [true, false]) {
    const copyEdit = evidence(history(proof));
    const scan = scanDesignRules({ ...input(['open', 'name', 'value']), copyEdit });
    assert.equal(scan.prior?.method, proof ? 'textProof' : 'v2');
    const migrated = nativeScanReport(scan, undefined, copyEdit.content);
    assert.equal(nativeScanPending(scan, migrated).reviewed, 1);
    for (const values of [
      ['start', 'name', 'value'],
      ['open', 'other', 'value'],
      ['open', 'name', 'price'],
    ])
      assert.equal(scanDesignRules({ ...input(values), copyEdit }).prior, undefined);
    for (const change of [{ id: '2:2', before: 'wrong', after: 'name' }, copyEdit.changes[0]]) {
      const changes = [...copyEdit.changes.slice(0, -1), change];
      assert.equal(
        scanDesignRules({ ...input(['open', 'name', 'value']), copyEdit: { ...copyEdit, changes } })
          .prior,
        undefined,
      );
    }
  }
});

test('历史报告不得跨根、依赖、结构、截断缓存或原始字节复用', () => {
  const copyEdit = evidence(history());
  const scan = scanDesignRules({ ...input(), copyEdit });
  const original = JSON.parse(copyEdit.content);
  const wrongRoot = JSON.stringify({
    ...original,
    context: { ...original.context, rootNodeId: 'other' },
  });
  for (const content of [wrongRoot, copyEdit.content + ' ']) {
    assert.equal(
      prepareRuleReuse(scan, content, undefined, 1_000_000, (s) => s).candidate,
      undefined,
    );
    assert.equal(nativeScanPending(scan, nativeScanReport(scan, undefined, content)).reviewed, 0);
  }
  const base = scanDesignRules(input());
  assert.equal(nativeScanPending(base, nativeScanReport(base, undefined, wrongRoot)).reviewed, 0);
  const changed = input();
  changed.cache.node.children.reverse();
  for (const patch of [
    { rootNodeId: '2:3' },
    { block: 'pages/other' },
    { origin: 'new-origin' },
    { ruleSources: { ...ruleSources, 'R99-extra.md': 'extra' } },
    { config: { unit: { scale: 2 } } },
    { cache: changed.cache },
  ])
    assert.equal(scanDesignRules({ ...input(), ...patch, copyEdit }).prior, undefined);
  assert.throws(
    () =>
      scanDesignRules({
        ...input(),
        cache: { ...input().cache, truncatedSuspects: ['2:2'] },
        copyEdit,
      }),
    /RULE_SCAN_INVALID_CACHE/,
  );
});
