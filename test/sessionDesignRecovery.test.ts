import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { messageFixture } from './helpers/messages';
import { createRunLeases, type RunLease } from '../src/functions/d2c/run/leases';
import { createRunPersistence } from '../src/functions/d2c/run/persistence';

const firstUrl = 'https://www.figma.com/design/FirstFile/?node-id=12-34';
const otherUrl = 'https://www.figma.com/design/OtherFile/?node-id=56-78';

/** 正式消息、租约与持久化服务共用离线事务替身，不启动模型或网络客户端。 */
async function fixture() {
  const f = await messageFixture();
  const clock = { time: 1700000000000 };
  const notices: Array<{ sessionId: string; seq: number }> = [];
  const leases = createRunLeases(f.mysql, {
    leaseMs: 60000,
    now: async () => clock.time,
  });
  const persistence = (lease: RunLease) =>
    createRunPersistence(f.mysql, leases, lease, {
      limits: f.runtime.d2c.limits,
      redact: (text) => text,
      notify: (sessionId, seq) => {
        notices.push({ sessionId, seq });
      },
    });
  let request = 0;
  const start = async (content: string) => {
    const queued = await f.messages.enqueue('employee-a', f.id, {
      clientRequestId: `design-${++request}`,
      content,
    });
    const lease = await leases.claim(queued.runId, 'offline-design-worker');
    assert.ok(lease);
    return { lease, p: persistence(lease) };
  };
  return { ...f, clock, notices, leases, persistence, start };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** 同时核对返回输入、实际存储、公开事件、提交后提示和未改变的源码修订。 */
async function expectBinding(
  f: Fixture,
  run: Awaited<ReturnType<Fixture['start']>>,
  expected: string | null,
  changed = expected !== null,
) {
  const noticeCount = f.notices.length;
  const before = structuredClone({
    files: f.tables.D2cFile,
    fileRevision: f.tables.D2cSession[0].fileRevision,
    validationState: f.tables.D2cSession[0].validationState,
    baseFileRevision: f.tables.D2cRun.find((row) => row.runId === run.lease.runId)!
      .baseFileRevision,
    timelineSeq: f.tables.D2cSession[0].timelineSeq,
  });
  const snapshot = await run.p.load();
  assert.equal(snapshot.figmaUrl, expected, 'load 必须返回已解析的地址');
  assert.equal(f.tables.D2cSession[0].figmaUrl, expected);
  assert.deepEqual(f.tables.D2cFile, before.files);
  assert.equal(f.tables.D2cSession[0].fileRevision, before.fileRevision);
  assert.deepEqual(f.tables.D2cSession[0].validationState, before.validationState);
  assert.equal(
    f.tables.D2cRun.find((row) => row.runId === run.lease.runId)!.baseFileRevision,
    before.baseFileRevision,
  );
  const events = f.tables.D2cTimeline.filter((row) => row.kind === 'session_changed');
  assert.equal(events.length, changed ? 1 : 0);
  assert.equal(f.tables.D2cSession[0].timelineSeq, before.timelineSeq + Number(changed));
  assert.deepEqual(
    f.notices.slice(noticeCount),
    changed ? [{ sessionId: f.id, seq: before.timelineSeq + 1 }] : [],
  );
  if (changed) {
    assert.equal(events[0].runId, run.lease.runId);
    assert.equal(events[0].completed, true);
    assert.equal(events[0].sdkItem, null);
    assert.equal(events[0].displayPayload.figmaUrl, expected);
    const timeline = await f.sessions.timeline('employee-a', f.id);
    assert.equal(timeline.entries.at(-1)?.data.figmaUrl, expected);
  }
  return snapshot;
}

test('首次唯一设计链接在 load 中规范化保存、公开通知，重复或重建 persistence 不重复发事件', async () => {
  const f = await fixture();
  const run = await f.start(
    '请按这个设计实现：https://figma.com/file/FirstFile/Home?node-id=12%3A34&t=share',
  );
  assert.equal(f.tables.D2cSession[0].figmaUrl, null);
  await expectBinding(f, run, firstUrl);
  const events = structuredClone(f.tables.D2cTimeline);
  assert.equal((await run.p.load()).figmaUrl, firstUrl);
  assert.equal((await f.persistence(run.lease).load()).figmaUrl, firstUrl);
  assert.deepEqual(f.tables.D2cTimeline, events);
  assert.equal(f.notices.length, 1);
});

test('纯继续复用历史首条唯一地址，按 seq 选最早用户目标而非当前轮次或存储顺序', async () => {
  const f = await fixture();
  const first = await f.start(`原始设计 ${firstUrl}`);
  await f.leases.settle(first.lease, 'succeeded');
  const second = await f.start(`另一主题 ${otherUrl}`);
  await f.leases.settle(second.lease, 'succeeded');
  const current = await f.start('继续');
  f.tables.D2cTimeline.reverse();
  const snapshot = await expectBinding(f, current, firstUrl);
  assert.equal(snapshot.message.content, '继续');
  assert.ok(snapshot.history.some((item) => 'role' in item && item.role === 'user'));
});

test('恢复地址不修改已有源码、校验结果或文件修订基线', async () => {
  const f = await fixture();
  const setup = await f.start('先保存已有页面');
  await setup.p.load();
  await setup.p.write('pages/App.tsx', 'export default () => null;');
  await f.leases.settle(setup.lease, 'succeeded');
  f.notices.length = 0;
  f.tables.D2cSession[0].validationState = { status: 'passed', fileRevision: 1 };
  const current = await f.start(`设计 ${firstUrl}`);
  const snapshot = await expectBinding(f, current, firstUrl);
  assert.equal(snapshot.files[0].content, 'export default () => null;');
});

test('已绑定地址原样保留，历史首条及本轮其他设计不能覆盖或重复发事件', async () => {
  const f = await fixture();
  f.tables.D2cCredential.push({
    credentialId: 'figma-bound-owner',
    ownerUserId: 'employee-a',
    kind: 'figma',
    status: 'active',
    revision: 1,
  });
  const bound = 'https://figma.com/file/BoundFile/Original?node-id=90%3A12&t=keep';
  f.tables.D2cSession[0].figmaUrl = bound;
  const first = await f.start(`${firstUrl} ${otherUrl}`);
  await f.leases.settle(first.lease, 'succeeded');
  await expectBinding(f, await f.start(`改成 ${otherUrl}`), bound, false);
  assert.ok(f.tables.D2cRun.every((row) => row.credentialId === 'figma-bound-owner'));
});

test('已有会话新轮次使用最新 Figma 凭据，原轮次及幂等请求保留旧凭据', async () => {
  const f = await fixture();
  const old = {
    credentialId: 'figma-old',
    ownerUserId: 'employee-a',
    kind: 'figma',
    status: 'active',
    revision: 1,
  };
  Object.assign(f.tables.D2cSession[0], { figmaUrl: firstUrl, credentialId: old.credentialId });
  f.tables.D2cCredential.push(old);
  const content = '生成页面';
  const first = await f.start(content);
  assert.equal((await first.p.load()).credentialId, 'figma-old');

  f.tables.D2cCredential.push(
    { ...old, credentialId: 'figma-new', revision: 2 },
    { ...old, credentialId: 'figma-revoked', revision: 3, status: 'revoked' },
    { ...old, credentialId: 'foreign-figma', revision: 4, ownerUserId: 'employee-b' },
  );
  const replay = await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: 'design-1',
    content,
  });
  assert.equal(replay.runId, first.lease.runId);
  assert.equal((await first.p.load()).credentialId, 'figma-old');
  await f.leases.settle(first.lease, 'failed');
  const current = await f.start('继续');
  assert.equal((await current.p.load()).credentialId, 'figma-new');
});

test('正式 resume 的私有继续输入复用历史首条设计且不新增用户气泡', async () => {
  const f = await fixture();
  const first = await f.start(`原始页面 ${firstUrl}`);
  await f.leases.settle(first.lease, 'interrupted');
  const publicUsers = f.tables.D2cTimeline.filter(
    (row) => row.kind === 'message' && row.displayPayload?.role === 'user',
  ).length;
  const resumed = await f.messages.resume('employee-a', f.id, first.lease.runId, 'resume-design');
  const lease = await f.leases.claim(resumed.runId, 'resume-design-worker');
  assert.ok(lease);
  const snapshot = await expectBinding(f, { lease, p: f.persistence(lease) }, firstUrl);
  assert.equal(snapshot.resumeFromRunId, first.lease.runId);
  assert.equal(
    f.tables.D2cTimeline.filter(
      (row) => row.kind === 'message' && row.displayPayload?.role === 'user',
    ).length,
    publicUsers,
  );
});

for (const content of [
  `[设计稿](${firstUrl})，重复地址：${firstUrl}`,
  `<https://figma.com/file/FirstFile/Home?node-id=12%3A34&t=one>\n${firstUrl}&t=two`,
]) {
  test(`相同 fileKey/node-id 的重复或分享链接只计一个目标：${content}`, async () => {
    const f = await fixture();
    await expectBinding(f, await f.start(content), firstUrl);
  });
}

for (const alternative of [otherUrl, 'https://www.figma.com/design/FirstFile/?node-id=12-35']) {
  test(`最早有效消息有多个目标时不猜选，后续唯一地址及继续均不能绕过：${alternative}`, async () => {
    const f = await fixture();
    const first = await f.start(`设计甲 ${firstUrl}\n设计乙 ${alternative}`);
    await expectBinding(f, first, null);
    await f.leases.settle(first.lease, 'succeeded');
    const later = await f.start(`只看这个 ${otherUrl}`);
    await expectBinding(f, later, null);
    await f.leases.settle(later.lease, 'succeeded');
    await expectBinding(f, await f.start('继续'), null);
  });
}

for (const invalid of [
  'http://www.figma.com/design/FirstFile/?node-id=12-34',
  'https://www.figma.com.evil.example/design/FirstFile/?node-id=12-34',
  'https://evil.example/figma.com/design/FirstFile/?node-id=12-34',
  'https://www.figma.com/design/FirstFile/Home',
  'https://www.figma.com/design/FirstFile/?node-id=invalid',
  'https://www.figma.com/proto/FirstFile/?node-id=12-34',
  'https://user:synthetic@www.figma.com/design/FirstFile/?node-id=12-34',
  'https://www.figma.com:8443/design/FirstFile/?node-id=12-34',
]) {
  test(`无效或非官方 HTTPS 带节点设计地址不绑定，也不阻挡后来的有效消息：${invalid}`, async () => {
    const f = await fixture();
    const first = await f.start(`参考 ${invalid}`);
    await expectBinding(f, first, null);
    await f.leases.settle(first.lease, 'succeeded');
    await expectBinding(f, await f.start(`设计 ${firstUrl}`), firstUrl);
  });
}

test('同条用户消息中的无效地址不算第二个设计目标', async () => {
  const f = await fixture();
  await expectBinding(
    f,
    await f.start(`参考 http://figma.com/design/OtherFile/?node-id=56-78，设计 ${firstUrl}`),
    firstUrl,
  );
});

test('助手正文和配对工具输出不能作为绑定来源，也不制造早期歧义', async () => {
  const f = await fixture();
  const first = await f.start('请先分析需求');
  await first.p.record({
    kind: 'message',
    text: `${firstUrl} ${otherUrl}`,
    sdkItem: { role: 'assistant', content: `${firstUrl} ${otherUrl}` },
  });
  await first.p.record({
    kind: 'tool_call',
    name: 'figma',
    callId: 'offline-figma',
    sdkItem: {
      type: 'function_call',
      name: 'figma',
      callId: 'offline-figma',
      arguments: JSON.stringify({ figmaUrl: firstUrl }),
    },
  });
  await first.p.record({
    kind: 'tool_result',
    callId: 'offline-figma',
    sdkItem: {
      type: 'function_call_result',
      callId: 'offline-figma',
      status: 'completed',
      output: `${firstUrl} ${otherUrl}`,
    },
  });
  await expectBinding(f, first, null);
  await f.leases.settle(first.lease, 'succeeded');
  await expectBinding(f, await f.start(`我选择 ${otherUrl}`), otherUrl);
});

test('未完成用户时间线不参与恢复，后来的完成消息仍可唯一绑定', async () => {
  const f = await fixture();
  const first = await f.start(`${firstUrl} ${otherUrl}`);
  await f.leases.settle(first.lease, 'succeeded');
  const incomplete = f.tables.D2cTimeline.find((row) => row.sdkItem?.role === 'user')!;
  incomplete.completed = false;
  const current = await f.start(`使用 ${otherUrl}`);
  await expectBinding(f, current, otherUrl);
  assert.equal(incomplete.completed, false);
});

test('多模态用户消息从 input_text 恢复唯一目标，图片引用不当作地址', async () => {
  const f = await fixture();
  const first = await f.start('请还原设计');
  const row = f.tables.D2cTimeline.find((entry) => entry.sdkItem?.role === 'user')!;
  row.sdkItem.content = [
    { type: 'input_text', text: `[页面](${firstUrl})` },
    { type: 'input_image', attachmentId: 'offline-attachment' },
    { type: 'input_text', text: '继续生成' },
  ];
  await expectBinding(f, first, firstUrl);
});

test('多模态消息多个 input_text 块含不同目标仍视为早期歧义', async () => {
  const f = await fixture();
  const first = await f.start('参考两个设计');
  f.tables.D2cTimeline.find((row) => row.sdkItem?.role === 'user')!.sdkItem.content = [
    { type: 'input_text', text: firstUrl },
    { type: 'input_text', text: otherUrl },
  ];
  await expectBinding(f, first, null);
  await f.leases.settle(first.lease, 'succeeded');
  await expectBinding(f, await f.start(`继续 ${firstUrl}`), null);
});

for (const table of ['D2cSession', 'D2cTimeline']) {
  test(`地址绑定或事件写入失败时整体回滚且不通知，重试可恢复：${table}`, async () => {
    const f = await fixture();
    const run = await f.start(`设计 ${firstUrl}`);
    const before = structuredClone(f.tables);
    f.failNext(table);
    await assert.rejects(run.p.load());
    assert.deepEqual(f.tables, before);
    assert.deepEqual(f.notices, []);
    await expectBinding(f, run, firstUrl);
  });
}

for (const lost of ['owner', 'expired'] as const) {
  test(`失租 load 不得保存地址或发事件：${lost}`, async () => {
    const f = await fixture();
    const run = await f.start(`设计 ${firstUrl}`);
    if (lost === 'expired') f.clock.time += 60001;
    const p = lost === 'owner' ? f.persistence({ ...run.lease, owner: 'wrong-owner' }) : run.p;
    const before = structuredClone(f.tables);
    await assert.rejects(p.load(), { reason: 'LEASE_LOST' });
    assert.deepEqual(f.tables, before);
    assert.deepEqual(f.notices, []);
  });
}
