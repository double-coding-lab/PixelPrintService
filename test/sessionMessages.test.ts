import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { messageFixture } from './helpers/messages';
import { createMessageService, messageMaxBytes } from '../src/functions/d2c/session/messages';
import { createFileService } from '../src/functions/d2c/files/service';
import { createRunLeases } from '../src/functions/d2c/run/leases';
import { createRunPersistence } from '../src/functions/d2c/run/persistence';

/** 稳定业务原因可判断；断言不依赖底层数据库异常原文。 */
function reason(expected: string) {
  return (error: unknown) => {
    assert.equal((error as { reason: string }).reason, expected);
    return true;
  };
}

test('入队原子保存消息、SDK 输入、轮次和固定快照，通知只在提交后出现', async () => {
  const f = await messageFixture();
  const result = await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: 'request-1',
    content: '  请生成页面\n  保留缩进',
  });
  const run = f.tables.D2cRun[0];
  assert.equal(result.status, 'queued');
  assert.equal(f.tables.D2cSession[0].activeRunId, result.runId);
  assert.equal(run.resourceRevisionId, 'resource-a');
  assert.equal(run.configRevision, 1);
  assert.equal(run.baseFileRevision, 0);
  assert.equal(run.configSnapshot.config.unit.outputBase, 750);
  assert.equal(run.modelSnapshot.MODEL_NAME, 'internal-model');
  assert.equal(run.modelSnapshot.contextBudgetTokens, 16000);
  assert.equal('maxOutputTokens' in run.modelSnapshot, false);
  assert.equal(run.checkpoint, null);
  assert.deepEqual(
    f.tables.D2cTimeline.map((row) => row.seq),
    [1, 2],
  );
  assert.deepEqual(f.tables.D2cTimeline[0].sdkItem, {
    role: 'user',
    content: '  请生成页面\n  保留缩进',
  });
  assert.deepEqual(f.hints, [{ sessionId: f.id, seq: 2 }]);
  const history = await f.sessions.timeline('employee-a', f.id);
  assert.equal(history.entries[0].data.text, '  请生成页面\n  保留缩进');
  assert.equal(history.entries[1].data.status, 'queued');
  assert.doesNotMatch(JSON.stringify(history), /sdkItem|modelSnapshot|test-model-key/);
  assert.doesNotMatch(JSON.stringify(run), /MODEL_API_KEY|test-model-key/);
  f.configs.h5.unit.outputBase = 390;
  f.runtime.modelConfigs[0].MODEL_NAME = 'next-model';
  f.runtime.modelConfigs[0].contextBudgetTokens = 32000;
  assert.equal(run.configSnapshot.config.unit.outputBase, 750);
  assert.equal(run.modelSnapshot.MODEL_NAME, 'internal-model');
  assert.equal(run.modelSnapshot.contextBudgetTokens, 16000);
  assert.equal('maxOutputTokens' in run.modelSnapshot, false);
});

test('旧 Run 快照仍可恢复，但读取时丢弃已停用的单次输出上限', async () => {
  for (const legacy of [undefined, 16384, 0, 'legacy']) {
    const f = await messageFixture();
    const queued = await f.messages.enqueue('employee-a', f.id, {
      clientRequestId: 'legacy-output-limit',
      content: '继续生成页面',
    });
    if (legacy !== undefined) f.tables.D2cRun[0].modelSnapshot.maxOutputTokens = legacy;
    const leases = createRunLeases(f.mysql, { leaseMs: 60000, now: async () => Date.now() });
    const lease = await leases.claim(queued.runId, 'legacy-worker');
    assert.ok(lease);
    const persistence = createRunPersistence(f.mysql, leases, lease, {
      limits: f.runtime.d2c.limits,
      notify: () => {},
      redact: (value) => value,
    });
    const snapshot = await persistence.load();
    assert.equal(snapshot.model.MODEL_NAME, 'internal-model');
    assert.equal(snapshot.model.contextBudgetTokens, 16000);
    assert.equal('maxOutputTokens' in snapshot.model, false);
  }
});

test('并发同一请求只保存一轮，重建服务仍幂等；同请求不同正文返回冲突', async () => {
  const f = await messageFixture();
  const input = { clientRequestId: 'request-1', content: '生成页面' };
  const results = await Promise.all([
    f.messages.enqueue('employee-a', f.id, input),
    f.messages.enqueue('employee-a', f.id, input),
  ]);
  assert.deepEqual(results[0], results[1]);
  assert.equal(f.tables.D2cRun.length, 1);
  assert.equal(f.tables.D2cTimeline.length, 2);
  assert.equal(f.hints.length, 1);
  const fresh = createMessageService(f.mysql, {
    readConfig: () => {
      throw new Error('bad config');
    },
  });
  assert.deepEqual(await fresh.enqueue('employee-a', f.id, input), results[0]);
  await assert.rejects(
    fresh.enqueue('employee-a', f.id, { ...input, content: '不同正文' }),
    reason('REQUEST_CONFLICT'),
  );
});

test('不同请求竞争同一会话仅一个入队；不同会话独立使用相同请求 ID', async () => {
  const f = await messageFixture();
  const results = await Promise.allSettled(
    ['one', 'two'].map((clientRequestId) =>
      f.messages.enqueue('employee-a', f.id, { clientRequestId, content: '生成页面' }),
    ),
  );
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(f.tables.D2cRun.length, 1);
  const other = await f.sessions.create('employee-a', 'workspace-a', { name: 'RN', target: 'rn' });
  await f.messages.enqueue('employee-a', other.sessionId!, {
    clientRequestId: f.tables.D2cRun[0].clientRequestId,
    content: '生成 RN',
  });
  assert.equal(f.tables.D2cRun.length, 2);
  assert.equal(f.tables.D2cRun[1].configSnapshot.target, 'rn');
  assert.equal(f.tables.D2cRun[1].configSnapshot.config.unit.outputBase, 375);
});

test('消息或轮次写入失败全部回滚，不发出提交提示', async () => {
  for (const table of ['D2cRun', 'D2cTimeline', 'D2cSession']) {
    const f = await messageFixture();
    f.failNext(table);
    await assert.rejects(
      f.messages.enqueue('employee-a', f.id, { clientRequestId: 'one', content: '不能部分保存' }),
    );
    assert.equal(f.tables.D2cRun.length, 0);
    assert.equal(f.tables.D2cTimeline.length, 0);
    assert.equal(f.tables.D2cSession[0].activeRunId, null);
    assert.equal(f.tables.D2cSession[0].timelineSeq, 0);
    assert.equal(f.hints.length, 0);
  }
  const f = await messageFixture();
  const create = f.mysql.models.D2cTimeline.create.bind(f.mysql.models.D2cTimeline);
  let calls = 0;
  f.mysql.models.D2cTimeline.create = (async (...args: unknown[]) => {
    if (++calls === 2) throw new Error('stage write failed');
    return create(...(args as Parameters<typeof create>));
  }) as typeof f.mysql.models.D2cTimeline.create;
  await assert.rejects(
    f.messages.enqueue('employee-a', f.id, { clientRequestId: 'one', content: 'stage失败' }),
  );
  assert.equal(f.tables.D2cRun.length, 0);
  assert.equal(f.tables.D2cTimeline.length, 0);
  assert.equal(f.hints.length, 0);
});

test('排队期间阻止文件编辑，取消后解除；重复取消不影响后续轮次', async () => {
  const f = await messageFixture();
  const input = { clientRequestId: 'first', content: '第一条' };
  const first = await f.messages.enqueue('employee-a', f.id, input);
  const files = createFileService(f.mysql, () => ({ textFileBytes: 100, filesPerSession: 10 }));
  const file = { path: 'Page.tsx', content: 'v1', baseFileRevision: 0 };
  await assert.rejects(files.create('employee-a', f.id, file), reason('SESSION_BUSY'));
  const cancelled = await f.messages.cancelQueued('employee-a', f.id, first.runId);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(f.tables.D2cSession[0].activeRunId, null);
  assert.deepEqual(
    f.hints.map((hint) => hint.seq),
    [2, 3],
  );
  await files.create('employee-a', f.id, file);
  assert.deepEqual(await f.messages.enqueue('employee-a', f.id, input), cancelled);
  const second = await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: 'second',
    content: '第二条',
  });
  assert.equal(f.tables.D2cRun[1].baseFileRevision, 1);
  await f.messages.cancelQueued('employee-a', f.id, first.runId);
  assert.equal(f.tables.D2cSession[0].activeRunId, second.runId);
});

test('取消事务失败保留排队状态；通知故障不影响已保存或已取消结果', async () => {
  const f = await messageFixture();
  const service = createMessageService(f.mysql, {
    readConfig: () => f.runtime,
    notify: () => {
      throw new Error('notification failure');
    },
  });
  const result = await service.enqueue('employee-a', f.id, {
    clientRequestId: 'one',
    content: '保存',
  });
  f.failNext('D2cTimeline');
  await assert.rejects(service.cancelQueued('employee-a', f.id, result.runId));
  assert.equal(f.tables.D2cRun[0].status, 'queued');
  assert.equal(f.tables.D2cSession[0].activeRunId, result.runId);
  assert.equal((await service.cancelQueued('employee-a', f.id, result.runId)).status, 'cancelled');
});

test('跨用户、缺资源或配置、失效凭据均拒绝入队且没有部分记录', async () => {
  const mutations = [
    (f: Awaited<ReturnType<typeof messageFixture>>) => {
      f.tables.D2cWorkspace[0].status = 'updating';
    },
    (f: Awaited<ReturnType<typeof messageFixture>>) => {
      f.tables.D2cWorkspaceRevision[0].workspaceId = 'workspace-b';
    },
    (f: Awaited<ReturnType<typeof messageFixture>>) => {
      f.tables.D2cWorkspaceRevision[0].bundleObject = null;
    },
    (f: Awaited<ReturnType<typeof messageFixture>>) => {
      f.tables.D2cWorkspace[0].configJson = null;
    },
    (f: Awaited<ReturnType<typeof messageFixture>>) => {
      f.runtime.modelConfigs[0].MODEL_API_KEY = '';
    },
    (f: Awaited<ReturnType<typeof messageFixture>>) => {
      f.tables.D2cSession[0].credentialId = 'missing-credential';
    },
  ];
  for (const mutate of mutations) {
    const f = await messageFixture();
    mutate(f);
    await assert.rejects(
      f.messages.enqueue('employee-a', f.id, { clientRequestId: 'one', content: 'test' }),
    );
    assert.equal(f.tables.D2cRun.length, 0);
    assert.equal(f.tables.D2cTimeline.length, 0);
    assert.equal(f.hints.length, 0);
  }
  const f = await messageFixture();
  await assert.rejects(
    f.messages.enqueue('employee-b', f.id, { clientRequestId: 'one', content: 'test' }),
    reason('WORKSPACE_NOT_FOUND'),
  );
});

test('无凭据允许排队普通对话，有引用时核对有效归属且不解密 Token', async () => {
  const f = await messageFixture();
  f.tables.D2cSession[0].credentialId = 'credential-a';
  f.tables.D2cCredential.push({
    credentialId: 'credential-a',
    ownerUserId: 'employee-b',
    kind: 'figma',
    status: 'active',
    ciphertext: 'private-ciphertext',
  });
  const input = { clientRequestId: 'one', content: 'test' };
  await assert.rejects(
    f.messages.enqueue('employee-a', f.id, input),
    reason('CREDENTIAL_UNAVAILABLE'),
  );
  f.tables.D2cCredential[0].ownerUserId = 'employee-a';
  f.tables.D2cCredential[0].status = 'revoked';
  await assert.rejects(
    f.messages.enqueue('employee-a', f.id, input),
    reason('CREDENTIAL_UNAVAILABLE'),
  );
  f.tables.D2cCredential[0].status = 'active';
  await f.messages.enqueue('employee-a', f.id, input);
  assert.equal(f.tables.D2cRun[0].credentialId, 'credential-a');
  assert.doesNotMatch(
    JSON.stringify(f.tables.D2cRun) + JSON.stringify(f.tables.D2cTimeline),
    /private-ciphertext/,
  );
});

test('续聊采用本人最新 Figma 修订，已入队轮次和幂等重试保留旧凭据', async () => {
  const f = await messageFixture();
  const session = f.tables.D2cSession[0];
  session.credentialId = 'figma-old';
  const old = {
    credentialId: 'figma-old',
    ownerUserId: 'employee-a',
    kind: 'figma',
    status: 'active',
    revision: 1,
  };
  f.tables.D2cCredential.push(old);
  const first = { clientRequestId: 'before-rotation', content: '生成页面' };
  const queued = await f.messages.enqueue('employee-a', f.id, first);
  const run = f.tables.D2cRun[0];
  assert.equal(run.credentialId, 'figma-old');

  f.tables.D2cCredential.push(
    { ...old, credentialId: 'figma-new', revision: 2 },
    { ...old, credentialId: 'figma-revoked', revision: 3, status: 'revoked' },
    { ...old, credentialId: 'model-new', revision: 4, kind: 'model' },
    { ...old, credentialId: 'other-owner', revision: 5, ownerUserId: 'employee-b' },
  );
  assert.deepEqual(await f.messages.enqueue('employee-a', f.id, first), queued);
  assert.equal(run.credentialId, 'figma-old');
  run.status = 'failed';
  session.activeRunId = null;
  await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: 'after-rotation',
    content: '继续',
  });
  assert.deepEqual(
    f.tables.D2cRun.map((row) => row.credentialId),
    ['figma-old', 'figma-new'],
  );
});

test('未结束状态或残留 activeRunId 阻止新入队；不擅自恢复旧轮次', async () => {
  for (const status of [
    'queued',
    'running',
    'waiting_input',
    'stopping',
    'paused',
    'interrupted',
  ]) {
    const f = await messageFixture();
    f.tables.D2cRun.push({ runId: 'old', sessionId: f.id, clientRequestId: 'old', status });
    await assert.rejects(
      f.messages.enqueue('employee-a', f.id, { clientRequestId: 'new', content: 'test' }),
      reason('SESSION_BUSY'),
    );
  }
  const f = await messageFixture();
  f.tables.D2cSession[0].activeRunId = 'orphan';
  await assert.rejects(
    f.messages.enqueue('employee-a', f.id, { clientRequestId: 'new', content: 'test' }),
    reason('SESSION_BUSY'),
  );
});

test('取消只处理本人当前且从未领取的排队轮次，运行中与失配轮次拒绝', async () => {
  for (const patch of [
    { status: 'running' },
    { leaseOwner: 'worker-a' },
    { leaseExpiresAt: new Date() },
    { heartbeatAt: new Date() },
  ]) {
    const f = await messageFixture();
    const queued = await f.messages.enqueue('employee-a', f.id, {
      clientRequestId: 'one',
      content: 'test',
    });
    Object.assign(f.tables.D2cRun[0], patch);
    await assert.rejects(
      f.messages.cancelQueued('employee-a', f.id, queued.runId),
      reason('RUN_NOT_QUEUED'),
    );
    assert.equal(f.tables.D2cSession[0].activeRunId, queued.runId);
  }
  const f = await messageFixture();
  const queued = await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: 'one',
    content: 'test',
  });
  await assert.rejects(
    f.messages.cancelQueued('employee-b', f.id, queued.runId),
    reason('WORKSPACE_NOT_FOUND'),
  );
  await assert.rejects(
    f.messages.cancelQueued('employee-a', f.id, 'missing'),
    reason('RUN_NOT_FOUND'),
  );
  f.tables.D2cSession[0].activeRunId = 'other-run';
  await assert.rejects(
    f.messages.cancelQueued('employee-a', f.id, queued.runId),
    reason('RUN_CONFLICT'),
  );
});

test('消息限制按 UTF-8 字节验证，空白和非法输入不入库，事件序号不溢出', async () => {
  const f = await messageFixture();
  for (const content of [
    '',
    ' \n ',
    '\ud800',
    'a\0b',
    '中'.repeat(Math.floor(messageMaxBytes / 3) + 1),
  ])
    await assert.rejects(
      f.messages.enqueue('employee-a', f.id, { clientRequestId: 'one', content }),
      reason('INVALID_MESSAGE'),
    );
  await assert.rejects(
    f.messages.enqueue('employee-a', f.id, { clientRequestId: '../bad', content: 'test' }),
    reason('INVALID_IDENTIFIER'),
  );
  f.tables.D2cSession[0].timelineSeq = 4294967293;
  await assert.rejects(
    f.messages.enqueue('employee-a', f.id, { clientRequestId: 'one', content: 'test' }),
    reason('REVISION_EXHAUSTED'),
  );
  assert.equal(f.tables.D2cRun.length, 0);
});

test('入队保留取消事件序号空间，私有 SDK 与额外展示字段不透传', async () => {
  const f = await messageFixture();
  f.tables.D2cSession[0].timelineSeq = 4294967291;
  const queued = await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: 'one',
    content: '测试边界',
  });
  f.tables.D2cTimeline[0].sdkItem = { private: 'never expose sdk' };
  f.tables.D2cTimeline[0].displayPayload.secret = 'never expose extra';
  f.tables.D2cTimeline[1].displayPayload.checkpoint = 'never expose checkpoint';
  await f.messages.cancelQueued('employee-a', f.id, queued.runId);
  const history = await f.sessions.timeline('employee-a', f.id, 4294967291);
  assert.deepEqual(
    history.entries.map((entry) => entry.seq),
    [4294967292, 4294967293, 4294967294],
  );
  assert.doesNotMatch(JSON.stringify(history), /never expose|sdkItem|checkpoint/);
  await assert.rejects(
    f.messages.enqueue('employee-a', f.id, { clientRequestId: 'two', content: '超限' }),
    reason('REVISION_EXHAUSTED'),
  );
});

test('旧个人设计稿会话未绑凭据时关联本人有效凭据，缺失时原子拒绝', async () => {
  const f = await messageFixture();
  f.tables.D2cSession[0].figmaUrl = 'https://www.figma.com/design/abc?node-id=1-2';
  f.tables.D2cCredential.push({
    credentialId: 'other',
    ownerUserId: 'employee-b',
    kind: 'figma',
    status: 'active',
    revision: 9,
  });
  const input = { clientRequestId: 'cli-one', content: '开始生成' };
  await assert.rejects(
    f.messages.enqueue('employee-a', f.id, input),
    reason('CREDENTIAL_UNAVAILABLE'),
  );
  assert.equal(f.tables.D2cRun.length, 0);
  assert.equal(f.tables.D2cTimeline.length, 0);
  f.tables.D2cCredential.push({
    credentialId: 'mine',
    ownerUserId: 'employee-a',
    kind: 'figma',
    status: 'active',
    revision: 1,
  });
  await f.messages.enqueue('employee-a', f.id, input);
  assert.equal(f.tables.D2cRun[0].credentialId, 'mine');
  assert.equal(f.tables.D2cRun[0].requestedUserId, 'employee-a');
});

test('换模型的提示附在对应用户消息上，仅在实际模型改变时出现', async () => {
  const f = await messageFixture();
  for (const [index, modelName] of ['internal-model', 'second', 'second'].entries()) {
    f.runtime.modelConfigs[0].MODEL_NAME = modelName;
    await f.messages.enqueue('employee-a', f.id, {
      clientRequestId: 'switch-' + index,
      content: '继续调整',
    });
    const run = f.tables.D2cRun.at(-1)!;
    run.id = index + 1;
    run.status = 'succeeded';
    f.tables.D2cSession[0].activeRunId = null;
  }
  const history = await f.sessions.timeline('employee-a', f.id);
  assert.deepEqual(
    history.entries
      .filter((e) => e.kind === 'message')
      .map((e) => [e.data.previousModel, e.data.switchedModel]),
    [
      [undefined, undefined],
      ['平台 · internal-model', '平台 · second'],
      [undefined, undefined],
    ],
  );
});
