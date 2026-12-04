import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createGenerationTools } from '../src/functions/d2c/run/tools';
import { createHash } from 'node:crypto';
import { ToolIssue } from '../src/functions/d2c/run/toolFeedback';
import { RunExecutionError, diagnoseRunFailure } from '../src/functions/d2c/run/errors';
import { nativeScanReport } from '../src/functions/d2c/run/ruleScan/report';

const primary = 'https://www.figma.com/design/design/?node-id=1-2';
const secondary = 'https://www.figma.com/design/other/?node-id=8-1';
const block = 'page/blocks/card';
const cachePath = '.d2c-cache/design/nodes/1_2.json';
const referenceUrl = 'https://www.figma.com/design/design/?node-id=8-1';
const referencePath = '.d2c-cache/design/nodes/8_1.json';
const referenceIds = ['8:11', '8:12', '8:13', '8:14'];
const referenceWords = ['Claim', 'Soon', 'Redeem', 'Tomorrow'];
const referenceNode = {
  id: '8:1',
  type: 'FRAME',
  children: referenceIds.map((id, index) => ({
    id,
    type: 'TEXT',
    characters: referenceWords[index],
  })),
};

const node = {
  id: '1:2',
  name: 'page',
  type: 'FRAME',
  children: [
    {
      id: '2:1',
      name: 'sub-card',
      type: 'FRAME',
      children: [{ id: '2:2', type: 'TEXT', characters: 'card' }],
    },
    {
      id: '3:1',
      name: 'sub-sibling',
      type: 'FRAME',
      children: [{ id: '3:2', type: 'TEXT', characters: 'DO_NOT_EXPAND_TO_SIBLING' }],
    },
  ],
};

/** 真实工具、固定规则脚本和子进程；仅上游Figma适配为离线回执，不访问网络/数据库。 */
async function fixture(
  t: TestContext,
  options: {
    mode?: string;
    bound?: boolean;
    cancel?: boolean;
    leaseFailure?: boolean;
    reference?:
      | 'full'
      | 'cold'
      | 'partial'
      | 'hash-mismatch'
      | 'unprotected'
      | 'missing'
      | 'wrong-root'
      | 'suspects'
      | 'hidden'
      | 'duplicate'
      | 'conflicting';
    noNetwork?: boolean;
  } = {},
) {
  const directory = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'rules-root-recovery-')),
  );
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const workspace = path.join(directory, 'workspace');
  const resources = path.join(directory, 'resources');
  const skill = path.join(resources, 'templates/skills/pp-d2c');
  await fs.cp(path.resolve('pixelprint/templates/skills/pp-d2c/bin'), path.join(skill, 'bin'), {
    recursive: true,
  });
  await fs.cp(path.resolve('pixelprint/templates/skills/pp-d2c/rules'), path.join(skill, 'rules'), {
    recursive: true,
  });
  const write = async (file: string, content: string) => {
    const filename = path.join(workspace, file);
    await fs.mkdir(path.dirname(filename), { recursive: true });
    await fs.writeFile(filename, content);
  };
  await write('pp-d2c.config.json', JSON.stringify({ unit: { scale: 1 } }));
  await write('page/index.tsx', "import Card from './blocks/card'; export default () => <Card/>;");
  const source =
    'export default () => <div data-node-id="2:1"><span data-node-id="2:2">card</span>' +
    (options.reference
      ? referenceIds
          .map((id, index) => `<span data-node-id="${id}">${referenceWords[index]}</span>`)
          .join('')
      : '') +
    '</div>;';
  await write(block + '/index.tsx', source);
  await write(block + '/index.scss', '');
  await write(block + '/assets.txt', 'No images.');
  await write(block + '/rule-hits.json', '{}');
  const truncate = () => write(cachePath, JSON.stringify({ _depth: 1, node }));
  await truncate();
  const savedFiles: Array<{ path: string; kind: 'internal'; sha256: string; size: number }> = [];
  if (options.reference) {
    await write(cachePath, JSON.stringify({ _depth: null, node }));
    await write(
      '.d2c-cache/block-paths.json',
      JSON.stringify({ version: 1, renames: [{ to: block, nodeId: '2:1' }] }),
    );
    const body = JSON.stringify({
      _depth: options.reference === 'partial' ? 1 : null,
      node:
        options.reference === 'wrong-root'
          ? { ...referenceNode, id: '9:1' }
          : options.reference === 'hidden'
            ? {
                ...referenceNode,
                children: referenceNode.children.map((child, index) =>
                  index === 0 ? { ...child, visible: false } : child,
                ),
              }
            : ['duplicate', 'conflicting'].includes(options.reference)
              ? {
                  ...referenceNode,
                  children: [
                    ...referenceNode.children,
                    {
                      ...referenceNode.children[0],
                      characters:
                        options.reference === 'conflicting'
                          ? 'conflicting text'
                          : referenceWords[0],
                    },
                  ],
                }
              : referenceNode,
      ...(options.reference === 'suspects' ? { truncatedSuspects: ['8:12'] } : {}),
    });
    if (options.reference !== 'missing' && options.reference !== 'cold')
      await write(referencePath, body);
    if (options.reference !== 'unprotected' && options.reference !== 'cold')
      savedFiles.push({
        path: referencePath,
        kind: 'internal',
        size: Buffer.byteLength(body),
        sha256: createHash('sha256')
          .update(options.reference === 'hash-mismatch' ? 'other stable bytes' : body)
          .digest('hex'),
      });
  }
  const fetchTrace = path.join(directory, 'fetch.ndjson');
  const ruleTrace = path.join(directory, 'rules.ndjson');
  const script = path.join(skill, 'bin/check-rules.mjs');
  const original = await fs.readFile(script, 'utf8');
  await fs.writeFile(
    script,
    `import {appendFileSync as traceRule} from 'node:fs'; traceRule(${JSON.stringify(ruleTrace)},JSON.stringify(process.argv.slice(2))+'\\n');\n` +
      original.replace(/^#![^\n]*\n/, ''),
  );
  await fs.writeFile(
    path.join(skill, 'bin/figma.mjs'),
    `
    import fs from 'node:fs/promises';
    const [command,key,id,...rest]=process.argv.slice(2);
    await fs.appendFile(${JSON.stringify(fetchTrace)},JSON.stringify({command,key,id,rest})+'\\n');
    const mode=${JSON.stringify(options.mode ?? 'success')};
    if(mode==='failure') { console.log(JSON.stringify({ok:false,error:'节点 '+id+' 在文件 '+key+' 中未找到'})); }
    else {
      const node=id==='8:1'?${JSON.stringify(referenceNode)}:${JSON.stringify(node)};
      const cache={_depth:mode==='still-truncated'?1:null,node,truncatedSuspects:[]};
      if(mode==='wrong-root') cache.node={...node,id:'8:1'};
      await fs.writeFile('.d2c-cache/'+key+'/nodes/'+id.replace(':','_')+'.json',JSON.stringify(cache));
      console.log(JSON.stringify({ok:true,data:{...cache,payload:'BIG_NODE_RECEIPT_DO_NOT_RETRANSMIT'.repeat(1000)}}));
    }
  `,
  );
  const trace = async (file: string): Promise<any[]> => {
    const text = await fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    return text
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };
  const controller = new AbortController();
  const stopped = new RunExecutionError('WORKER_INTERRUPTED', { stage: 'tool' });
  const lostLease = new RunExecutionError('LEASE_LOST', { stage: 'tool' });
  let tokens = 0,
    leaseChecks = 0;
  const bindings: string[] = [];
  const runtime = await createGenerationTools({
    restored: {
      directory,
      workspace,
      resources,
      skill: '',
      skillFile: '',
      configHash: 'config',
      bundleHash: 'bundle',
      dispose: async () => {},
    },
    figmaUrl: options.bound === false ? null : primary,
    verifiedDesigns: options.bound === false ? [primary] : [],
    target: 'h5',
    savedFiles,
    proxyUrl: '',
    allowedHosts: [],
    textFileBytes: 1048576,
    uploadBytes: 1048576,
    signal: controller.signal,
    assertLease: async () => {
      leaseChecks++;
      if (options.leaseFailure) throw lostLease;
    },
    token: async () => {
      tokens++;
      if (options.noNetwork) assert.fail('缓存证据复用不得请求凭据或网络');
      if (options.cancel) {
        controller.abort(stopped);
        throw stopped;
      }
      return 'offline';
    },
    redact: (value) => value,
    save: async () => {},
    saveBinary: async () => {},
    remove: async () => {},
    onFigmaDesign: async (url) => {
      bindings.push(url);
    },
  });
  return {
    ...runtime,
    workspace,
    source,
    removeRoot: () => fs.rm(path.join(workspace, cachePath), { force: true }),
    write,
    truncate,
    controller,
    stopped,
    lostLease,
    bindings,
    tokens: () => tokens,
    leaseChecks: () => leaseChecks,
    fetches: () => trace(fetchTrace),
    checks: () => trace(ruleTrace),
  };
}

/** 失败信封中的report依然来自真实固定规则脚本。 */
function checked(output: string) {
  const value = JSON.parse(output);
  assert.notEqual(value.code, 'FIGMA_CACHE_INCOMPLETE');
  assert.ok(!output.includes('BIG_NODE_RECEIPT_DO_NOT_RETRANSMIT'));
  return value.report ? JSON.parse(value.report) : value;
}

test('截断根在同一次block检查中完整补抓，真实规则保持区块根与原范围，不向模型重复大节点回执', async (t) => {
  const f = await fixture(t);
  const report = checked(
    await f.tools.rules(block, 'block', { rootNodeId: '2:1', figmaUrl: primary }),
  );
  const fetches = await f.fetches();
  assert.equal(fetches.length, 1);
  assert.deepEqual(fetches[0], { command: 'fetch-node', key: 'design', id: '1:2', rest: [] });
  const checks = await f.checks();
  assert.ok(checks.length > 0);
  for (const args of checks) {
    assert.ok(args.includes('--block'));
    assert.ok(!args.includes('--merge'));
    assert.equal(args[args.indexOf('--root') + 1], '2:1');
    assert.ok(!args.includes('--r21-reference-text'));
    assert.ok(args.some((arg: string) => arg.endsWith('/page/blocks/card')));
  }
  assert.equal(report.ok, true, JSON.stringify(report.violations));
  assert.ok(!report.violations?.some((entry: { nodeId?: string }) => entry.nodeId === '3:2'));
  assert.deepEqual(f.bindings, []);
  assert.equal(await f.tools.figmaTarget!(), primary);
  await assert.rejects(
    f.tools.rules(block, 'block'),
    (error: unknown) => error instanceof ToolIssue && error.feedback.code === 'INVALID_ARGUMENT',
  );
  await f.write(
    '.d2c-cache/block-paths.json',
    JSON.stringify({ version: 1, renames: [{ to: block, nodeId: '2:1' }] }),
  );
  checked(await f.tools.rules(block, 'block'));
  assert.equal((await f.fetches()).length, 1);
  await f.truncate();
  assert.equal(
    JSON.parse(await f.tools.rules(block, 'block', { rootNodeId: '2:1' })).code,
    'FIGMA_CACHE_INCOMPLETE',
  );
  assert.equal((await f.fetches()).length, 1);
});

for (const mode of ['still-truncated', 'wrong-root'])
  test(`补抓未得到可信完整根保持原缺口且不重试：${mode}`, async (t) => {
    const f = await fixture(t, { mode });
    assert.equal(
      JSON.parse(await f.tools.rules(block, 'block', { rootNodeId: '2:1' })).code,
      'FIGMA_CACHE_INCOMPLETE',
    );
    assert.equal((await f.checks()).length, 0);
    assert.equal(
      JSON.parse(await f.tools.rules(block, 'block', { rootNodeId: '2:1' })).code,
      'FIGMA_CACHE_INCOMPLETE',
    );
    assert.equal((await f.fetches()).length, 1);
  });

test('补抓上游失败保持真实节点故障与未补齐缺口，后续检查不再次fetch', async (t) => {
  const f = await fixture(t, { mode: 'failure' });
  for (let i = 0; i < 2; i++)
    await assert.rejects(f.tools.rules(block, 'block', { rootNodeId: '2:1' }), (error: unknown) => {
      assert.ok(error instanceof ToolIssue);
      assert.equal(error.feedback.code, 'FIGMA_NODE_NOT_FOUND');
      assert.match(error.feedback.detail!, /FIGMA_CACHE_INCOMPLETE/);
      assert.equal(diagnoseRunFailure(error.failure).failure.code, 'FIGMA_REQUEST_FAILED');
      return true;
    });
  assert.equal((await f.fetches()).length, 1);
  assert.equal((await f.checks()).length, 0);
});

test('取消与失租保持终止，不继续规则脚本或把故障降级成缓存提示', async (t) => {
  for (const options of [{ cancel: true }, { leaseFailure: true }]) {
    const f = await fixture(t, options);
    await assert.rejects(f.tools.rules(block, 'block', { rootNodeId: '2:1' }), (error: unknown) => {
      assert.ok(error instanceof RunExecutionError);
      assert.equal(error.code, options.cancel ? 'WORKER_INTERRUPTED' : 'LEASE_LOST');
      return true;
    });
    assert.equal((await f.checks()).length, 0);
    assert.equal((await f.fetches()).length, 0);
  }
});

test('无绑定主稿不猜目标，过期scope不能切换主稿，原完整根不自动补抓', async (t) => {
  const unbound = await fixture(t, { bound: false });
  assert.equal(
    JSON.parse(await unbound.tools.rules(block, 'block', { rootNodeId: '2:1' })).code,
    'FIGMA_CACHE_INCOMPLETE',
  );
  assert.equal(unbound.tokens(), 0);
  const f = await fixture(t);
  await assert.rejects(
    f.tools.rules(block, 'block', { rootNodeId: '2:1', figmaUrl: secondary }),
    (error: unknown) =>
      error instanceof ToolIssue && error.feedback.code === 'FIGMA_ARGUMENT_CONFLICT',
  );
  assert.equal(f.tokens(), 0);
  assert.equal(await f.tools.figmaTarget!(), primary);
  await f.write(cachePath, JSON.stringify({ _depth: null, node }));
  checked(await f.tools.rules(block, 'block', { rootNodeId: '2:1' }));
  assert.equal(f.tokens(), 0);
  assert.deepEqual(f.bindings, []);
});

test('根补证先于native报告核对，同一完整缓存指纹可继续原区块检查', async (t) => {
  const f = await fixture(t);
  await f.write(cachePath, JSON.stringify({ _depth: null, node, truncatedSuspects: [] }));
  const scan = await f.tools.scanRules!(block + '/rule-hits.json', '2:1');
  const nativeReview = scan.pending.flatMap((item) =>
    item.nodeIds.map((nodeId) => ({
      rule: item.rule,
      nodeId,
      decision: 'not_applicable',
      reason: 'Fixture has no additional trigger.',
    })),
  );
  await f.write(
    block + '/rule-hits.json',
    nativeScanReport(
      scan,
      JSON.stringify({ nativeScan: { fingerprint: scan.fingerprint }, nativeReview }),
    ),
  );
  await f.truncate();
  checked(await f.tools.rules(block, 'block'));
  assert.equal((await f.fetches()).length, 1);
  for (const args of await f.checks()) assert.equal(args[args.indexOf('--root') + 1], '2:1');
});

/** R21失败保持原报告，比较反向文案证据的最小ID集合。 */
function r21(output: string) {
  const result = checked(output);
  return (result.violations ?? [])
    .filter((value: { rule: string }) => value.rule === 'R21')
    .map((value: { nodeId: string }) => value.nodeId)
    .sort();
}

test('显式同稿参考根的稳定完整缓存直接恢复本次R21证据，零fetch且主稿不变', async (t) => {
  const f = await fixture(t, { reference: 'full', noNetwork: true });
  const output = await f.tools.rules(block, 'block', { userDesignUrls: [referenceUrl] });
  assert.deepEqual(r21(output), []);
  assert.ok(!output.includes('BIG_NODE_RECEIPT'));
  const calls = await f.checks();
  const args = calls.at(-1)!;
  assert.equal(args[args.indexOf('--root') + 1], '2:1');
  assert.ok(args.includes('--block') && !args.includes('--merge'));
  assert.deepEqual(
    args
      .flatMap((value: string, index: number) =>
        value === '--r21-reference-text' ? [args[index + 1]] : [],
      )
      .sort(),
    referenceIds,
  );
  assert.equal(f.tokens(), 0);
  assert.deepEqual(await f.fetches(), []);
  assert.deepEqual(f.bindings, []);
  assert.equal(await f.tools.figmaTarget!(), primary);
  // 之后即使仍显式引用，也须重新核对稳定摘要，不能记住跨请求的“已验证”。
  await f.write(
    referencePath,
    JSON.stringify({
      _depth: null,
      node: { ...referenceNode, children: referenceNode.children.slice(0, 1) },
    }),
  );
  assert.deepEqual(
    r21(await f.tools.rules(block, 'block', { userDesignUrls: [referenceUrl] })),
    referenceIds,
  );
  assert.equal(f.tokens(), 0);
});

for (const reference of [
  'partial',
  'hash-mismatch',
  'unprotected',
  'missing',
  'wrong-root',
  'suspects',
] as const)
  test(`参考缓存未获完整可信证据时不授权、不自动fetch：${reference}`, async (t) => {
    const f = await fixture(t, { reference, noNetwork: true });
    assert.deepEqual(
      r21(await f.tools.rules(block, 'block', { userDesignUrls: [referenceUrl] })),
      referenceIds,
    );
    assert.equal(f.tokens(), 0);
    assert.deepEqual(await f.fetches(), []);
  });

test('完整缓存仍拒绝错文案与未知ID；未显式引用、跨稿及跨host不授权', async (t) => {
  const f = await fixture(t, { reference: 'full', noNetwork: true });
  for (const userDesignUrls of [[], [secondary]]) {
    assert.deepEqual(r21(await f.tools.rules(block, 'block', { userDesignUrls })), referenceIds);
  }
  await assert.rejects(
    f.tools.rules(block, 'block', {
      userDesignUrls: [referenceUrl.replace('www.figma.com', 'untrusted.example')],
    }),
  );
  // 官方URL别名会被designTarget规范为同一host，不应误当跨稿。
  assert.deepEqual(
    r21(
      await f.tools.rules(block, 'block', {
        userDesignUrls: [referenceUrl.replace('www.figma.com', 'figma.com')],
      }),
    ),
    [],
  );
  await f.write(
    block + '/index.tsx',
    f.source.replace('>Claim<', '>wrong<') +
      '\nconst extra=<span data-node-id="99:8">Claim</span>;',
  );
  assert.deepEqual(r21(await f.tools.rules(block, 'block', { userDesignUrls: [referenceUrl] })), [
    '8:11',
    '99:8',
  ]);
  assert.equal(f.tokens(), 0);
  assert.deepEqual(f.bindings, []);
});

test('没有稳定参考缓存时仍可沿用原手动fetch路径，不必放宽R21', async (t) => {
  const f = await fixture(t, { reference: 'unprotected' });
  assert.deepEqual(
    r21(await f.tools.rules(block, 'block', { userDesignUrls: [referenceUrl] })),
    referenceIds,
  );
  const fetched = JSON.parse(await f.tools.figma('fetch-node', { figmaUrl: referenceUrl }));
  assert.equal(fetched.data.node.id, '8:1');
  assert.deepEqual(
    r21(await f.tools.rules(block, 'block', { userDesignUrls: [referenceUrl] })),
    [],
  );
  assert.equal((await f.fetches()).length, 1);
  assert.equal(await f.tools.figmaTarget!(), primary);
});

for (const reference of ['hidden', 'duplicate', 'conflicting'] as const)
  test(`稳定完整参考树仍拒绝不可见、单树重复或冲突文案：${reference}`, async (t) => {
    const f = await fixture(t, { reference, noNetwork: true });
    assert.deepEqual(r21(await f.tools.rules(block, 'block', { userDesignUrls: [referenceUrl] })), [
      '8:11',
    ]);
    assert.equal(f.tokens(), 0);
  });

test('明确绑定且inferScope必需主根时，missing只补抓一次并保持block范围', async (t) => {
  const f = await fixture(t);
  await f.write(
    '.d2c-cache/block-paths.json',
    JSON.stringify({ version: 1, renames: [{ to: block, nodeId: '2:1' }] }),
  );
  await f.removeRoot();
  assert.equal(checked(await f.tools.rules(block, 'block')).ok, true);
  assert.equal((await f.fetches()).length, 1);
  const args = (await f.checks()).at(-1)!;
  assert.ok(args.includes('--block') && !args.includes('--merge'));
  assert.equal(args[args.indexOf('--root') + 1], '2:1');
  await f.removeRoot();
  assert.equal(JSON.parse(await f.tools.rules(block, 'block')).code, 'FIGMA_CACHE_INCOMPLETE');
  assert.equal((await f.fetches()).length, 1);
});

test('missing主根但没有native报告的普通H5 merge不新增网络，未知cache形状也不自动补抓', async (t) => {
  const f = await fixture(t, { noNetwork: true });
  await f.removeRoot();
  await f.tools.rules('page', 'merge');
  assert.equal(f.tokens(), 0);
  await f.write(cachePath, 'null');
  await assert.rejects(f.tools.rules(block, 'block'));
  assert.equal(f.tokens(), 0);
});

test('missing主根仅由稳定native报告依赖触发merge补证，原检查模式保留', async (t) => {
  const f = await fixture(t);
  await f.write(cachePath, JSON.stringify({ _depth: null, node, truncatedSuspects: [] }));
  const scan = await f.tools.scanRules!(block + '/rule-hits.json', '2:1');
  const nativeReview = scan.pending.flatMap((item) =>
    item.nodeIds.map((nodeId) => ({
      rule: item.rule,
      nodeId,
      decision: 'not_applicable',
      reason: 'No additional fixture trigger.',
    })),
  );
  await f.tools.write(
    block + '/rule-hits.json',
    nativeScanReport(
      scan,
      JSON.stringify({ nativeScan: { fingerprint: scan.fingerprint }, nativeReview }),
    ),
  );
  await f.removeRoot();
  checked(await f.tools.rules('page', 'merge'));
  assert.equal((await f.fetches()).length, 1);
  assert.ok((await f.checks()).every((args) => args.includes('--merge')));
});

test('missing主根但binding为空时不猜主稿、不自动fetch', async (t) => {
  const f = await fixture(t, { bound: false, noNetwork: true });
  await f.removeRoot();
  assert.equal(JSON.parse(await f.tools.rules(block, 'block')).code, 'FIGMA_CACHE_INCOMPLETE');
  assert.equal(f.tokens(), 0);
});

test('缺失同稿参考只在同一次局部校验补取一次，保留四个来源和原范围', async (t) => {
  const f = await fixture(t, { reference: 'cold' });
  const source = await fs.readFile(path.join(f.workspace, block, 'index.tsx'), 'utf8');
  const scope = { userDesignUrls: [referenceUrl] };
  assert.deepEqual(r21(await f.tools.rules(block, 'block', scope)), referenceIds);
  assert.deepEqual(await f.fetches(), [], '旧调用及首次生成没有补证授权');

  const result = await f.tools.rules(block, 'block', { ...scope, recoverMissingReference: true });
  assert.deepEqual(r21(result), []);
  assert.equal(checked(result).ok, true);
  assert.ok(!result.includes('BIG_NODE_RECEIPT'));
  assert.deepEqual(await f.fetches(), [
    { command: 'fetch-node', key: 'design', id: '8:1', rest: [] },
  ]);
  const calls = await f.checks();
  assert.equal(calls.length, 3);
  assert.ok(calls.every((args) => args[args.indexOf('--root') + 1] === '2:1'));
  assert.equal(await fs.readFile(path.join(f.workspace, block, 'index.tsx'), 'utf8'), source);
  for (const id of referenceIds) assert.ok(source.includes(`data-node-id="${id}"`));
  assert.deepEqual(f.bindings, []);
});

test('补证不能通过错文案，保持失败且同一运行不重复取参考根', async (t) => {
  const f = await fixture(t, { reference: 'cold' });
  const filename = block + '/index.tsx';
  const source = await fs.readFile(path.join(f.workspace, filename), 'utf8');
  await f.write(filename, source.replace('>Claim<', '>Different<'));
  const scope = { userDesignUrls: [referenceUrl], recoverMissingReference: true };
  const result = await f.tools.rules(block, 'block', scope);
  assert.deepEqual(r21(result), referenceIds);
  assert.match(JSON.parse(result).detail, /无法验证全部来源/);
  assert.equal((await f.checks()).length, 1);
  assert.deepEqual(r21(await f.tools.rules(block, 'block', scope)), [referenceIds[0]]);
  assert.equal((await f.fetches()).length, 1);
});

test('多参考歧义、其它稿件和正向覆盖失败均不会自动取证', async (t) => {
  const f = await fixture(t, { reference: 'cold', noNetwork: true });
  for (const userDesignUrls of [[referenceUrl, referenceUrl.replace('8-1', '9-1')], [secondary]]) {
    const result = await f.tools.rules(block, 'block', {
      userDesignUrls,
      recoverMissingReference: true,
    });
    assert.deepEqual(r21(result), referenceIds);
  }
  const filename = block + '/index.tsx';
  const source = await fs.readFile(path.join(f.workspace, filename), 'utf8');
  await f.write(filename, source.replace(' data-node-id="2:2"', ''));
  const output = await f.tools.rules(block, 'block', {
    userDesignUrls: [referenceUrl],
    recoverMissingReference: true,
  });
  assert.ok(r21(output).includes('2:2'));
  assert.deepEqual(await f.fetches(), []);
});
