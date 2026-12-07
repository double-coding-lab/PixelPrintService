import './helpers/projectFixture';
import { createRunLeases } from '../src/functions/d2c/run/leases';
import { createRunPersistence } from '../src/functions/d2c/run/persistence';
import { encryptSecret } from '../src/hooks/tools/secrets';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { deserialize, serialize } from 'node:v8';
import { unzipSync, zipSync } from 'fflate';
import { messageFixture } from './helpers/messages';
import { createMessageQueueService } from '../src/functions/d2c/session/queue';
import { createPreviewService } from '../src/functions/d2c/preview/service';
import { createPreviewCache } from '../src/functions/d2c/preview/cache';
import { createGalleryService } from '../src/functions/d2c/version/gallery';
import { createVersionService } from '../src/functions/d2c/version/service';
import { FIRST_GENERATION_REQUEST_ID } from '../src/functions/d2c/version/firstGeneration';

// 串行 sessionStore 事务替身：验证服务集成、锁调用顺序和回滚，非真实 MySQL 并发测试。
const actor = 'employee-a';
const oldOwner = 'source-owner';
const newMember = 'target-member';
const source = 'workspace-a';
const target = 'workspace-b';
const entry = 'src/page/index.tsx';
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
type Fixture = Awaited<ReturnType<typeof fixture>>;
test('WEB CLI 个人工作区保留，会话可独立迁移到团队工作区', async () => {
  const f = await fixture();
  const cliId = `cli-${'a'.repeat(40)}-0`;
  const workspace = f.tables.D2cWorkspace[0];
  Object.assign(workspace, { workspaceId: cliId, createdUserId: actor, teamId: null });
  f.tables.D2cSession[0].workspaceId = cliId;
  f.tables.D2cWorkspaceRevision[0].workspaceId = cliId;
  const original = clone(workspace);
  const moved = await f.sessions.migrate(actor, f.id, {
    workspaceId: target,
    expectedWorkspaceId: cliId,
  });
  assert.equal(moved.sessionId, f.id);
  assert.equal(moved.workspaceId, target);
  assert.deepEqual(f.tables.D2cWorkspace[0], original);
});

/** 保留 Buffer 与 Date，和事务替身采用相同的无损快照。 */
function clone<T>(value: T): T {
  return deserialize(serialize(value));
}

/** 直接调用生产迁移服务，类型检查同时验证正式接口契约。 */
function migrate(f: Fixture, userId = actor, workspaceId = target, expectedWorkspaceId = source) {
  return f.sessions.migrate(userId, f.id, { workspaceId, expectedWorkspaceId });
}

/** 构造两个隔离团队：会话创建者同时为成员，旧工作区所有者并非会话创建者。 */
async function fixture() {
  const f = await messageFixture();
  Object.assign(f.tables.D2cWorkspace[0], { createdUserId: oldOwner, teamId: 'source-team' });
  Object.assign(f.tables.D2cWorkspace[1], {
    createdUserId: 'target-owner',
    teamId: 'target-team',
    configRevision: 7,
    configJson: clone(f.configs),
  });
  for (const [teamId, createdUserId, members] of [
    ['source-team', oldOwner, [actor, oldOwner, 'source-member']],
    ['target-team', 'target-owner', [actor, 'target-owner', newMember]],
  ] as const) {
    f.tables.D2cTeam.push({ teamId, createdUserId });
    for (const userId of members) f.tables.D2cTeamMember.push({ teamId, userId });
  }
  f.tables.D2cWorkspaceRevision.push({
    workspaceId: target,
    resourceRevisionId: 'resource-b',
    status: 'ready',
    bundleHash: 'b'.repeat(64),
    bundleObject: { provider: 'fake-nephele', fileName: 'target-resource' },
  });
  const other = await f.sessions.create(actor, source, { name: '其他会话', target: 'h5' });
  const queue = createMessageQueueService(f.mysql, { readConfig: () => f.runtime });
  return { ...f, otherId: other.sessionId, queue };
}

/** 失败必须保留整库原值，包括事件序号；回滚后从 tables 重新取行。 */
async function unchanged(f: Fixture, operation: () => Promise<unknown>, expected: object) {
  const before = clone(f.tables);
  await assert.rejects(operation, expected);
  assert.deepEqual(f.tables, before);
}

/** 用固定源文件与真实 ZIP 字节构造自动/手动冻结版本，不执行上传或模型调用。 */
function history(f: Fixture) {
  const text = 'export default () => <div>frozen history</div>;';
  const image = Buffer.from('offline image bytes');
  const archive = Buffer.from(zipSync({ [entry]: Buffer.from(text), 'assets/cover.png': image }));
  const objects = new Map<string, Buffer>([
    ['archive', archive],
    ['image', image],
    ['js', Buffer.from(text)],
  ]);
  const object = (fileName: string) => ({
    fileName,
    size: objects.get(fileName)!.length,
    sha256: sha(objects.get(fileName)!),
    url: `https://storage.example.test/${fileName}`,
  });
  for (const [versionId, clientRequestId] of [
    ['automatic', FIRST_GENERATION_REQUEST_ID],
    ['manual', 'manual-request'],
  ]) {
    f.tables.D2cVersion.push({
      versionId,
      clientRequestId,
      sessionId: f.id,
      workspaceId: source,
      status: 'ready',
      target: 'h5',
      name: versionId,
      createdUserId: actor,
      sourceFileRevision: 3,
      manifestHash: 'immutable-manifest',
      resourceRevisionId: 'resource-a',
      configSnapshot: { fixed: 'source-config' },
      archiveObject: object('archive'),
    });
    for (const [filePath, kind, bytes] of [
      [entry, 'source', Buffer.from(text)],
      ['assets/cover.png', 'asset', image],
    ] as const)
      f.tables.D2cVersionFile.push({
        versionId,
        path: filePath,
        pathHash: sha(filePath),
        kind,
        content: kind === 'source' ? bytes.toString() : null,
        objectLocator: kind === 'source' ? null : object('image'),
        mimeType: kind === 'source' ? 'text/plain' : 'image/png',
        size: bytes.length,
        sha256: sha(bytes),
      });
  }
  f.tables.D2cFile.push({
    fileId: 'current-file',
    sessionId: f.id,
    path: entry,
    pathHash: sha(entry),
    kind: 'source',
    content: text,
    objectLocator: null,
    size: Buffer.byteLength(text),
    sha256: sha(text),
    revision: 3,
  });
  Object.assign(f.tables.D2cSession[0], {
    fileRevision: 3,
    contextSummary: { text: 'old context' },
  });
  f.tables.D2cRun.push({
    runId: 'old-run',
    sessionId: f.id,
    clientRequestId: 'old-request',
    status: 'succeeded',
    requestedUserId: oldOwner,
    resourceRevisionId: 'resource-a',
    configRevision: 1,
    configSnapshot: { fixed: 'source-config' },
    credentialId: 'old-owner-credential',
    checkpoint: { immutable: true },
  });
  f.tables.D2cAgentCheckpoint.push({
    sessionId: f.id,
    checkpointId: 'cp',
    payload: Buffer.from('checkpoint'),
  });
  f.tables.D2cAgentWrite.push({
    sessionId: f.id,
    checkpointId: 'cp',
    payload: Buffer.from('write'),
  });
  f.tables.D2cMessageAttachment.push({
    attachmentId: 'attachment',
    sessionId: f.id,
    objectLocator: object('image'),
  });
  f.tables.D2cTimeline.push({
    entryId: 'historic-event',
    sessionId: f.id,
    seq: 1,
    kind: 'message',
    completed: true,
    runId: 'old-run',
    displayPayload: { role: 'assistant', text: '已完成' },
    sdkItem: { private: true },
  });
  f.tables.D2cSession[0].timelineSeq = 1;
  let reads = 0;
  const binary = () => ({
    uploadFile: async () => assert.fail('回归不上传文件'),
    downloadFile: async (locator: Record<string, unknown>) => {
      reads++;
      const bytes = objects.get(String(locator.fileName));
      assert.ok(bytes, '只能读取离线固定对象');
      return Buffer.from(bytes);
    },
  });
  return { text, image, archive, object, binary, reads: () => reads };
}

test('串行 fixture：创建者同时访问两区，目标成员不能提前读取源会话', async () => {
  const f = await fixture();
  assert.equal((await f.sessions.get(actor, f.id)).workspaceId, source);
  assert.equal((await f.sessions.get(oldOwner, f.id)).workspaceId, source);
  await assert.rejects(() => f.sessions.get(newMember, f.id), { statusCode: 404 });
});

test('串行迁移保留文件、检查点、历史 Run 和全部冻结快照，不串其他会话，公开事件可读', async () => {
  const f = await fixture();
  history(f);
  f.tables.D2cVersion.push({
    versionId: 'other-version',
    sessionId: f.otherId,
    workspaceId: source,
    status: 'saving',
  });
  const before = clone(f.tables);
  const result = await migrate(f);
  assert.equal(result.sessionId, f.id);
  assert.equal(result.workspaceId, target);
  assert.equal(result.name, '页面');
  assert.equal(result.target, 'h5');
  assert.equal(result.isOwner, true);
  assert.equal(result.fileRevision, 3);
  assert.equal(result.activeRunId, null);
  for (const table of Object.keys(before)) {
    if (['D2cSession', 'D2cVersion', 'D2cTimeline'].includes(table)) continue;
    assert.deepEqual(f.tables[table], before[table], table);
  }
  for (const row of before.D2cVersion)
    assert.deepEqual(
      f.tables.D2cVersion.find((current) => current.versionId === row.versionId),
      { ...row, workspaceId: row.sessionId === f.id ? target : source },
    );
  assert.deepEqual(
    f.tables.D2cSession.find((row) => row.sessionId === f.otherId),
    before.D2cSession[1],
  );
  const session = f.tables.D2cSession[0];
  const { workspaceId: _workspace, timelineSeq: _seq, updatedAt: _time, ...preserved } = session;
  const {
    workspaceId: _oldWorkspace,
    timelineSeq: _oldSeq,
    updatedAt: _oldTime,
    ...original
  } = before.D2cSession[0];
  assert.deepEqual(preserved, original);
  assert.equal(session.timelineSeq, 2);
  assert.deepEqual(f.tables.D2cTimeline.slice(0, 1), before.D2cTimeline);
  assert.equal(f.tables.D2cTimeline.length, 2);
  const events = await f.sessions.timeline(actor, f.id);
  assert.equal(events.entries.at(-1)!.kind, 'session_changed');
  assert.equal(events.entries.at(-1)!.data.workspaceId, target);
  assert.equal(events.entries.at(-1)!.data.previousWorkspaceId, source);
  await assert.rejects(() => f.sessions.get(oldOwner, f.id), { statusCode: 404 });
  await assert.rejects(() => f.sessions.timeline('source-member', f.id), { statusCode: 404 });
  assert.equal((await f.sessions.get(newMember, f.id)).sessionId, f.id);
  assert.equal((await f.sessions.list(newMember, target)).items[0].sessionId, f.id);
  assert.equal(
    (await f.sessions.list(actor, source)).items.some((row) => row.sessionId === f.id),
    false,
  );
});

for (const userId of [oldOwner, 'source-member'])
  test(`串行迁移仅创建者可用，上层管理者/成员 ${userId} 也拒绝`, async () => {
    const f = await fixture();
    f.tables.D2cTeamMember.push({ teamId: 'target-team', userId });
    await unchanged(f, () => migrate(f, userId), {
      statusCode: 403,
      reason: 'SESSION_OWNER_REQUIRED',
    });
  });

for (const unavailable of ['nonmember', 'missing', 'deleted'])
  test(`串行迁移目标隔离 ${unavailable} 沿 ownedWorkspace 返回404`, async () => {
    const f = await fixture();
    if (unavailable === 'nonmember')
      f.tables.D2cTeamMember = f.tables.D2cTeamMember.filter(
        (row) => row.teamId !== 'target-team' || row.userId !== actor,
      );
    if (unavailable === 'deleted') f.tables.D2cWorkspace[1].deletedAt = new Date();
    await unchanged(
      f,
      () => migrate(f, actor, unavailable === 'missing' ? 'missing-workspace' : target),
      { statusCode: 404, reason: 'WORKSPACE_NOT_FOUND' },
    );
  });

test('串行迁移 source 乐观条件冲突409，合法同区请求返回摘要且不新增事件', async () => {
  const f = await fixture();
  await unchanged(f, () => migrate(f, actor, target, 'stale-workspace'), {
    statusCode: 409,
    reason: 'SESSION_WORKSPACE_CHANGED',
  });
  const before = clone(f.tables);
  const summary = await migrate(f, actor, source, source);
  assert.equal(summary.sessionId, f.id);
  assert.equal(summary.workspaceId, source);
  assert.deepEqual(f.tables, before);
  await unchanged(f, () => migrate(f, oldOwner, source, source), {
    statusCode: 403,
    reason: 'SESSION_OWNER_REQUIRED',
  });
});

for (const status of ['queued', 'running', 'stopping', 'waiting_input', 'interrupted'])
  test(`串行迁移拒绝无 activeRunId 的 ${status} Run`, async () => {
    const f = await fixture();
    f.tables.D2cRun.push({ sessionId: f.id, runId: 'busy-run', status });
    await unchanged(f, () => migrate(f), { statusCode: 409, reason: 'SESSION_BUSY' });
  });

test('串行迁移 activeRunId 独立阻止，其他会话运行不阻止', async () => {
  const f = await fixture();
  f.tables.D2cSession[0].activeRunId = 'missing-run';
  await unchanged(f, () => migrate(f), { statusCode: 409, reason: 'SESSION_BUSY' });
  f.tables.D2cSession[0].activeRunId = null;
  f.tables.D2cRun.push({ sessionId: f.otherId, runId: 'other-busy-run', status: 'running' });
  assert.equal((await migrate(f)).workspaceId, target);
});

for (const status of ['queued', 'guidance_pending'])
  test(`串行迁移拒绝待发送 ${status} 消息，删除终态后可迁移`, async () => {
    const f = await fixture();
    const item = await f.queue.enqueue(actor, f.id, {
      clientRequestId: randomUUID(),
      content: '保留排队消息',
      mode: 'queue',
    });
    // 固定持久队列状态，独立验证 guidance_pending，不引入活动 Run 混淆拒绝原因。
    const event = f.tables.D2cTimeline.at(-1)!;
    Object.assign(event.displayPayload, {
      status,
      ...(status === 'guidance_pending' ? { targetRunId: 'finished-run' } : {}),
    });
    await unchanged(f, () => migrate(f), { statusCode: 409, reason: 'SESSION_BUSY' });
    await f.queue.remove(actor, f.id, item.queueId);
    assert.equal((await migrate(f)).workspaceId, target);
  });

test('串行迁移 saving 版本阻止，打包结束后放行', async () => {
  const f = await fixture();
  f.tables.D2cVersion.push({
    versionId: 'saving',
    sessionId: f.id,
    workspaceId: source,
    status: 'saving',
  });
  await unchanged(f, () => migrate(f), { statusCode: 409, reason: 'SESSION_BUSY' });
  f.tables.D2cVersion[0].status = 'failed';
  assert.equal((await migrate(f)).workspaceId, target);
});

for (const invalid of ['status', 'resource', 'config', 'target'])
  test(`串行迁移校验目标 ready/资源/配置：${invalid}`, async () => {
    const f = await fixture();
    const workspace = f.tables.D2cWorkspace[1];
    if (invalid === 'status') workspace.status = 'preparing';
    if (invalid === 'resource') workspace.activeResourceRevisionId = null;
    if (invalid === 'config') workspace.configJson = {};
    if (invalid === 'target') f.tables.D2cSession[0].target = 'xtaro';
    await unchanged(
      f,
      () => migrate(f),
      invalid === 'status' || invalid === 'resource'
        ? { statusCode: 409, reason: 'WORKSPACE_NOT_READY' }
        : invalid === 'config'
          ? /配置/
          : { statusCode: 422 },
    );
  });

for (const table of ['D2cSession', 'D2cVersion', 'D2cTimeline'])
  test(`串行迁移 ${table} 写入故障整体回滚，重试仅一个事件`, async () => {
    const f = await fixture();
    history(f);
    f.failNext(table);
    await unchanged(f, () => migrate(f), { message: 'injected confidential DB detail' });
    assert.equal((await migrate(f)).workspaceId, target);
    assert.equal(f.tables.D2cTimeline.filter((row) => row.kind === 'session_changed').length, 1);
  });

for (const reverse of [false, true])
  test(`串行迁移按 workspaceId 排序锁两区，再锁会话（反向=${reverse}）`, async (t) => {
    const f = await fixture();
    if (reverse) f.tables.D2cSession[0].workspaceId = target;
    const locks: Array<{ table: string; ids: string[]; transaction: unknown }> = [];
    for (const table of ['D2cWorkspace', 'D2cSession']) {
      const model = f.mysql.models[table];
      for (const method of ['findOne', 'findAll'] as const) {
        const original = model[method].bind(model);
        t.mock.method(model, method, async (options: Record<string, any>) => {
          const result = await original(options);
          if (options.lock)
            locks.push({
              table,
              transaction: options.transaction,
              ids: (Array.isArray(result) ? result : result ? [result] : []).map((row) =>
                table === 'D2cWorkspace'
                  ? (row.get?.('workspaceId') ?? (row as any).workspaceId)
                  : (row.get?.('sessionId') ?? (row as any).sessionId),
              ),
            });
          return result;
        });
      }
    }
    await migrate(f, actor, reverse ? source : target, reverse ? target : source);
    const firstSession = locks.findIndex((lock) => lock.table === 'D2cSession');
    assert.ok(firstSession >= 0, '必须取得会话 UPDATE 锁');
    const workspaces = locks.slice(0, firstSession).filter((lock) => lock.table === 'D2cWorkspace');
    assert.deepEqual([...new Set(workspaces.flatMap((lock) => lock.ids))], [source, target]);
    assert.ok(locks[0].transaction);
    assert.ok(
      locks.every((lock) => lock.transaction === locks[0].transaction),
      '所有锁在同一事务',
    );
  });

test('串行迁移后新消息采用目标资源配置及当前 actor 凭据，历史 Run 不变', async () => {
  const f = await fixture();
  history(f);
  // 本例加载真实执行输入，历史必须是有效的可回放消息。
  f.tables.D2cTimeline[0].sdkItem = { role: 'assistant', content: '已完成' };
  for (const [credentialId, ownerUserId] of [
    ['old-owner-credential', oldOwner],
    ['actor-credential', actor],
    ['member-credential', newMember],
  ])
    f.tables.D2cCredential.push({ credentialId, ownerUserId, kind: 'figma', status: 'active' });
  const keys = {
    activeKeyId: 'migration-test',
    keys: { 'migration-test': 'offline-migration-model-encryption-material' },
  };
  Object.assign(f.runtime.d2c, { secrets: keys });
  const credentials = f.mysql.models.D2cCredential as any;
  credentials.unscoped = () => credentials;
  for (const userId of [actor, newMember]) {
    const credentialId = `model-${userId}`;
    const encrypted = await encryptSecret(
      JSON.stringify({
        MODEL_BASE_URL: f.runtime.modelConfigs[0].MODEL_BASE_URL,
        MODEL_NAME: f.runtime.modelConfigs[0].MODEL_NAME,
        personal: true,
        token: `offline-model-token-${userId}`,
      }),
      { ownerUserId: userId, credentialId, kind: 'model' },
      keys,
    );
    f.tables.D2cCredential.push({
      credentialId,
      ownerUserId: userId,
      kind: 'model',
      status: 'active',
      revision: 1,
      ...encrypted,
    });
  }
  f.tables.D2cSession[0].credentialId = 'old-owner-credential';
  const oldRun = clone(f.tables.D2cRun[0]);
  await migrate(f);
  for (const [userId, credentialId] of [
    [actor, 'actor-credential'],
    [newMember, 'member-credential'],
  ]) {
    const response = await f.messages.enqueue(userId, f.id, {
      clientRequestId: randomUUID(),
      content: '继续完善页面',
    });
    const run = f.tables.D2cRun.find((row) => row.runId === response.runId)!;
    assert.equal(run.resourceRevisionId, 'resource-b');
    assert.equal(run.configRevision, 7);
    assert.equal(run.configSnapshot.resourceRevisionId, 'resource-b');
    assert.equal(run.configSnapshot.configRevision, 7);
    assert.equal(run.requestedUserId, userId);
    assert.equal(run.modelSnapshot.modelCredentialId, `model-${userId}`);
    assert.equal(run.credentialId, credentialId);
    assert.equal(run.baseFileRevision, 3);
    const leases = createRunLeases(f.mysql, { leaseMs: 60000, now: async () => Date.now() });
    const lease = await leases.claim(run.runId, 'migration-worker');
    assert.ok(lease, '迁移后后台可从目标工作区领取新任务');
    const loaded = await createRunPersistence(f.mysql, leases, lease, {
      limits: f.runtime.d2c.limits,
      notify: () => {},
      redact: (value) => value,
    }).load();
    assert.equal(loaded.resourceRevisionId, 'resource-b');
    assert.equal(loaded.ownerUserId, userId);
    assert.equal(
      loaded.files.find((file) => file.path === entry)?.content,
      'export default () => <div>frozen history</div>;',
    );
    run.status = 'succeeded';
    f.tables.D2cSession[0].activeRunId = null;
  }
  assert.deepEqual(f.tables.D2cRun[0], oldRun);
});

/** 版本预览只固定 ready 构建对象；模型、构建器与对象下载均不访问外网。 */
test('串行迁移自动/手动版本源码、图片、ZIP、预览保留，旧自动票据复查新权限', async (t) => {
  const f = await fixture();
  const h = history(f);
  const gallery = createGalleryService(f.mysql, h.binary);
  const versions = createVersionService(f.mysql, {
    binary: h.binary,
    readLimits: () => f.runtime.d2c.limits,
  });
  const previews = createPreviewService(f.mysql, {
    binary: h.binary,
    readLimits: () => f.runtime.d2c.limits,
    run: async () => assert.fail('固定版本不执行构建'),
  });
  t.after(() => previews.close());
  t.after(() => versions.close());
  const tickets = new Map<string, { previewId: string; token: string }>();
  for (const id of ['automatic', 'manual']) {
    const preview = await previews.create(oldOwner, id, entry);
    const row = f.tables.D2cPreview.find((row) => row.previewId === preview.previewId)!;
    row.status = 'ready';
    row.buildManifest.files = [
      {
        path: 'assets/app.js',
        mimeType: 'text/javascript',
        size: Buffer.byteLength(h.text),
        sha256: sha(h.text),
        object: h.object('js'),
      },
    ];
    const ticket = await previews.ticket(oldOwner, preview.previewId);
    tickets.set(id, { previewId: preview.previewId, token: ticket.url.split('/')[3] });
  }
  const before = clone(f.tables.D2cPreview);
  await migrate(f);
  assert.deepEqual(f.tables.D2cPreview, before, '迁移不修改既有预览、票据和资源修订');
  for (const id of ['automatic', 'manual']) {
    assert.equal((await gallery.file(newMember, id, sha(entry))).content, h.text);
    if (id === 'automatic')
      assert.deepEqual(
        (await gallery.asset(newMember, id, sha('assets/cover.png'))).content,
        h.image,
      );
    const archive = await versions.archive(newMember, f.id, id);
    assert.deepEqual(archive.content, h.archive);
    assert.equal(Buffer.from(unzipSync(archive.content)[entry]).toString(), h.text);
    assert.deepEqual((await gallery.archive(newMember, id)).content, h.archive);
    const detail = await gallery.get(newMember, id);
    assert.ok(detail);
    const { previewId } = tickets.get(id)!;
    assert.equal((await previews.existing(newMember, id, entry))!.previewId, previewId);
    assert.equal((await previews.get(newMember, previewId)).status, 'ready');
    const ticket = await previews.ticket(newMember, previewId);
    assert.deepEqual(
      (await previews.asset('h5', previewId, ticket.url.split('/')[3], 'assets/app.js')).content,
      Buffer.from(h.text),
    );
    await assert.rejects(() => versions.archive(oldOwner, f.id, id), { statusCode: 404 });
  }
  const oldAutomatic = tickets.get('automatic')!;
  const reads = h.reads();
  for (const operation of [
    () => gallery.get(oldOwner, 'automatic'),
    () => gallery.archive(oldOwner, 'automatic'),
    () => gallery.file(oldOwner, 'automatic', sha(entry)),
    () => gallery.asset(oldOwner, 'automatic', sha('assets/cover.png')),
    () => previews.ticket(oldOwner, oldAutomatic.previewId),
    () => previews.asset('h5', oldAutomatic.previewId, oldAutomatic.token, 'assets/app.js'),
  ])
    await assert.rejects(operation, { statusCode: 404 });
  assert.equal(h.reads(), reads, '失权在对象读取前拒绝');
  // 手动版本沿既有公开作品契约，迁移不会撤回公开预览或下载。
  const manual = tickets.get('manual')!;
  assert.deepEqual((await gallery.archive('outsider', 'manual')).content, h.archive);
  assert.deepEqual(
    (await previews.asset('h5', manual.previewId, manual.token, 'assets/app.js')).content,
    Buffer.from(h.text),
  );
});

test('串行迁移保留会话预览缓存和 sessionId，源所有者旧票据失效、目标成员可读', async (t) => {
  const f = await fixture();
  const h = history(f);
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'session-migration-'));
  // 沿 sessionPreview 测试约定，只在本 fixture 适配只读文件快照，不修改共享 helper。
  const model = f.mysql.models.D2cFile;
  const findAll = model.findAll.bind(model);
  t.mock.method(model, 'findAll', (options: Record<string, any>) =>
    findAll(
      options.transaction && !options.lock ? { ...options, transaction: undefined } : options,
    ),
  );
  const previews = createPreviewService(f.mysql, {
    cache: createPreviewCache(root),
    binary: h.binary,
    readLimits: () => f.runtime.d2c.limits,
    run: async () => [
      {
        path: 'index.html',
        mimeType: 'text/html',
        content: Buffer.from('<div>offline preview</div>'),
      },
    ],
  });
  t.after(async () => {
    await previews.close();
    await rm(root, { recursive: true, force: true });
  });
  const preview = (await previews.createSession(oldOwner, f.id, entry)).current!;
  await previews.work(new AbortController().signal);
  assert.equal((await previews.get(oldOwner, preview.previewId)).status, 'ready');
  const oldTicket = await previews.ticket(oldOwner, preview.previewId);
  const before = clone(f.tables.D2cPreview);
  await migrate(f);
  assert.deepEqual(f.tables.D2cPreview, before);
  await assert.rejects(
    () => previews.asset('h5', preview.previewId, oldTicket.url.split('/')[3], 'index.html'),
    { statusCode: 404 },
  );
  assert.equal((await previews.get(newMember, preview.previewId)).status, 'ready');
  assert.equal(
    f.tables.D2cPreview.find((row) => row.previewId === preview.previewId)!.sessionId,
    f.id,
  );
  const ticket = await previews.ticket(newMember, preview.previewId);
  assert.equal(
    (
      await previews.asset('h5', preview.previewId, ticket.url.split('/')[3], 'index.html')
    ).content.toString(),
    '<div>offline preview</div>',
  );
});

for (const blocked of ['active', 'queue', 'saving', 'not-ready'])
  test(`串行同区 no-op 仍校验空闲及 ready：${blocked}`, async () => {
    const f = await fixture();
    if (blocked === 'active') f.tables.D2cSession[0].activeRunId = 'active-run';
    if (blocked === 'queue')
      await f.queue.enqueue(actor, f.id, {
        clientRequestId: randomUUID(),
        content: '同区也不能丢弃排队消息',
        mode: 'queue',
      });
    if (blocked === 'saving')
      f.tables.D2cVersion.push({
        versionId: 'saving',
        sessionId: f.id,
        workspaceId: source,
        status: 'saving',
      });
    if (blocked === 'not-ready') f.tables.D2cWorkspace[0].status = 'preparing';
    await unchanged(f, () => migrate(f, actor, source, source), {
      statusCode: 409,
      reason: blocked === 'not-ready' ? 'WORKSPACE_NOT_READY' : 'SESSION_BUSY',
    });
  });

for (const identity of ['outsider', oldOwner])
  test(`串行迁移初次读权限/创建者校验失败不进入事务：${identity}`, async (t) => {
    const f = await fixture();
    let transactions = 0;
    t.mock.method(f.mysql, 'transaction', async () => {
      transactions++;
      assert.fail('初次授权失败不应开启迁移事务');
    });
    await unchanged(
      f,
      () => migrate(f, identity),
      identity === oldOwner
        ? { statusCode: 403, reason: 'SESSION_OWNER_REQUIRED' }
        : { statusCode: 404 },
    );
    assert.equal(transactions, 0);
  });
