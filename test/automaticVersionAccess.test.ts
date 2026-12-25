import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { messageFixture } from './helpers/messages';
import { FIRST_GENERATION_REQUEST_ID } from '../src/functions/d2c/version/firstGeneration';
import { createGalleryService } from '../src/functions/d2c/version/gallery';
import { createPreviewService } from '../src/functions/d2c/preview/service';

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

test('自动留版只允许当前来源读者访问详情、冻结文件、ZIP和预览，撤权即使已有票据也拒绝', async () => {
  const f = await messageFixture();
  const owner = 'employee-a',
    member = 'employee-b';
  const workspace = f.tables.D2cWorkspace[0];
  workspace.teamId = 'team-a';
  f.tables.D2cTeam.push({ teamId: 'team-a' });
  f.tables.D2cTeamMember.push({ teamId: 'team-a', userId: member });
  const bytes = Buffer.from('fixture');
  const object = {
    fileName: 'sample',
    url: 'https://storage.example.test/raw',
    size: bytes.length,
    sha256: sha(bytes),
  };
  const versionId = 'auto-version';
  const version = {
    versionId,
    sessionId: f.id,
    workspaceId: workspace.workspaceId,
    clientRequestId: FIRST_GENERATION_REQUEST_ID,
    status: 'ready',
    target: 'h5',
    name: '首次生成',
    archiveObject: object,
    sourceFileRevision: 1,
    manifestHash: 'manifest',
    resourceRevisionId: 'r1',
    configSnapshot: { chatContext: { messageId: 'secret-message-id', throughSeq: 99 } },
  };
  f.tables.D2cVersion.push(version);
  const pagePath = 'page.tsx',
    picturePath = 'assets/cover.png';
  for (const [path, kind] of [
    [pagePath, 'source'],
    [picturePath, 'asset'],
  ])
    f.tables.D2cVersionFile.push({
      versionId,
      path,
      pathHash: sha(path),
      kind,
      size: bytes.length,
      sha256: sha(bytes),
      mimeType: kind === 'asset' ? 'image/png' : 'text/plain',
      content: kind === 'source' ? bytes.toString() : null,
      objectLocator: kind === 'source' ? null : object,
    });
  let reads = 0;
  let duringDownload: (() => void) | undefined;
  const binary = () => ({
    uploadFile: async () => assert.fail('访问测试不上传文件'),
    downloadFile: async () => {
      reads++;
      duringDownload?.();
      return bytes;
    },
  });
  const gallery = createGalleryService(f.mysql, binary);
  const previews = createPreviewService(f.mysql, {
    binary,
    run: async () => assert.fail('访问测试不启动构建'),
    readLimits: () => f.runtime.d2c.limits,
  });
  const preview = await previews.create(owner, versionId, pagePath);
  assert.equal(
    (await previews.existing(member, versionId, pagePath))?.previewId,
    preview.previewId,
  );
  const row = f.tables.D2cPreview[0];
  row.status = 'ready';
  const oldToken = 'b'.repeat(64);
  row.buildManifest = {
    ...row.buildManifest,
    publicToken: oldToken,
    files: [
      {
        path: 'assets/app.js',
        mimeType: 'text/javascript',
        size: bytes.length,
        sha256: sha(bytes),
        object,
      },
    ],
  };
  const detail = await gallery.get(member, versionId);
  assert.equal(
    detail.files.find((file) => file.kind === 'asset')?.url,
    `/api/d2c/versions/${versionId}/assets/${sha(picturePath)}`,
  );
  assert.equal((await gallery.file(member, versionId, sha(pagePath))).content, bytes.toString());
  assert.deepEqual((await gallery.asset(member, versionId, sha(picturePath))).content, bytes);
  assert.deepEqual((await gallery.archive(member, versionId)).content, bytes);
  const ticket = await previews.ticket(member, preview.previewId);
  assert.ok(ticket.expiresAt);
  const token = ticket.url.split('/')[3];
  const readAsset = (key: string) => previews.asset('h5', preview.previewId, key, 'assets/app.js');
  assert.deepEqual((await readAsset(token)).content, bytes);
  await assert.rejects(readAsset(oldToken), { statusCode: 404 });
  row.buildManifest.tickets[0].expiresAt = Date.now() - 1;
  await assert.rejects(readAsset(token), { statusCode: 404 });
  const activeToken = (await previews.ticket(member, preview.previewId)).url.split('/')[3];
  async function denied(identity: string) {
    const before = reads;
    for (const operation of [
      () => gallery.get(identity, versionId),
      () => gallery.file(identity, versionId, sha(pagePath)),
      () => gallery.asset(identity, versionId, sha(picturePath)),
      () => gallery.archive(identity, versionId),
      () => previews.create(identity, versionId, pagePath),
      () => previews.existing(identity, versionId, pagePath),
      () => previews.get(identity, preview.previewId),
      () => previews.ticket(identity, preview.previewId),
    ])
      await assert.rejects(operation, { statusCode: 404 });
    assert.equal(reads, before);
  }
  await denied('outsider');
  f.tables.D2cTeamMember.length = 0;
  await denied(member);
  await assert.rejects(readAsset(activeToken), { statusCode: 404 });
  assert.equal((await previews.get(owner, preview.previewId)).status, 'ready');
  const ownerToken = (await previews.ticket(owner, preview.previewId)).url.split('/')[3];
  f.tables.D2cSession[0].deletedAt = new Date();
  for (const deletedWorkspace of [false, true]) {
    if (deletedWorkspace) f.tables.D2cWorkspace[0].deletedAt = new Date();
    const detail = await gallery.get(owner, versionId);
    assert.equal(detail.sourceSession, null);
    assert.ok(!JSON.stringify(detail).includes('secret-message-id'));
    assert.deepEqual((await gallery.archive(owner, versionId)).content, bytes);
    assert.equal((await gallery.file(owner, versionId, sha(pagePath))).content, bytes.toString());
    assert.deepEqual((await gallery.asset(owner, versionId, sha(picturePath))).content, bytes);
    assert.deepEqual((await readAsset(ownerToken)).content, bytes);
    await assert.rejects(gallery.check(owner, versionId, f.id), { statusCode: 404 });
    await assert.rejects(f.sessions.timeline(owner, f.id), { statusCode: 404 });
    await denied('outsider');
    await denied(member);
  }
  f.tables.D2cTeamMember.push({ teamId: 'team-a', userId: member });
  assert.deepEqual((await readAsset(activeToken)).content, bytes);
  // 转为个人归属后，旧团队成员仍持有有效票据也无法读取冻结产物。
  for (const personalTeamId of [null, '']) {
    f.tables.D2cWorkspace[0].teamId = personalTeamId;
    assert.deepEqual((await gallery.archive(owner, versionId)).content, bytes);
    await denied(member);
    await assert.rejects(readAsset(activeToken), { statusCode: 404 });
  }
  f.tables.D2cWorkspace[0].teamId = 'team-a';
  const legacyResult = {
    ...version,
    versionId: 'legacy-result',
    createdAt: new Date(),
    clientRequestId: 'auto:run:old',
  };
  f.tables.D2cVersion.push(legacyResult);
  assert.deepEqual((await gallery.archive(member, legacyResult.versionId)).content, bytes);
  duringDownload = () => {
    f.tables.D2cTeamMember.length = 0;
  };
  await assert.rejects(readAsset(activeToken), { statusCode: 404 });
  duringDownload = undefined;
  const baseline = { ...version, versionId: 'baseline', clientRequestId: 'auto:before:message' };
  f.tables.D2cVersion.push(baseline);
  await assert.rejects(gallery.get(owner, baseline.versionId), { statusCode: 404 });
  f.tables.D2cSession[0].workspaceId = 'migrated';
  await denied(owner);
  await assert.rejects(readAsset(ownerToken), { statusCode: 404 });
  // 相同来源的历史手动版本保留独立生命周期及原有长期预览。
  const manualId = 'manual',
    manualPreview = 'manual-preview';
  f.tables.D2cVersion.push({ ...version, versionId: manualId, clientRequestId: 'manual-version' });
  f.tables.D2cPreview.push({ ...row, previewId: manualPreview, versionId: manualId });
  assert.deepEqual((await gallery.archive('outsider', manualId)).content, bytes);
  assert.equal((await previews.ticket('outsider', manualPreview)).expiresAt, null);
  assert.deepEqual(
    (await previews.asset('h5', manualPreview, oldToken, 'assets/app.js')).content,
    bytes,
  );
});
