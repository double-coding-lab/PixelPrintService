import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { Op, type Sequelize } from 'sequelize';
import type { D2cVersion } from '../src/models/D2cVersion';
import type { D2cVersionFile } from '../src/models/D2cVersionFile';
import { hydrateVersionFiles } from '../src/functions/d2c/version/fileSnapshots';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
/** 只模拟版本清单与不可变正文，不读当前会话文件或外部存储。 */
function fixture() {
  const file = {
    versionId: 'original',
    path: 'src/App.tsx',
    pathHash: hash('src/App.tsx'),
    kind: 'source',
    size: 4,
    sha256: hash('page'),
    content: 'page',
    contentRef: null,
    objectLocator: null,
  };
  const original = { ...file };
  const metadata = { ...file, versionId: 'latest', content: null };
  const version = {
    versionId: 'latest',
    sessionId: 'session-a',
    target: 'h5',
    configSnapshot: { fileReferences: { [file.pathHash]: 'original' } },
  };
  const parent = { versionId: 'original', sessionId: 'session-a', target: 'h5' };
  const mysql = {
    models: {
      D2cVersion: {
        findAll: async ({ where }: any) =>
          where.versionId[Op.in].includes(parent.versionId) && where.sessionId === parent.sessionId
            ? [parent]
            : [],
      },
      D2cVersionFile: { findAll: async () => [original] },
    },
  } as unknown as Sequelize;
  const hydrate = () =>
    hydrateVersionFiles(
      mysql,
      version as unknown as D2cVersion,
      [metadata] as unknown as D2cVersionFile[],
    );
  return { original, metadata, version, parent, mysql, hydrate };
}

test('未变文件只保存元数据，读取按完整清单水合，源对象和版本行不被改写', async () => {
  const f = fixture();
  const rows = await f.hydrate();
  assert.equal(rows[0].content, 'page');
  assert.equal(rows[0].versionId, 'latest');
  assert.equal(f.metadata.content, null);
  assert.equal(f.original.content, 'page');
});

test('源正文元数据不一致、丢失或跨会话引用时拒绝读取，不借用当前文件', async () => {
  for (const axis of ['digest', 'size', 'missing', 'session', 'target', 'cycle']) {
    const f = fixture();
    if (axis === 'digest') f.original.sha256 = hash('other');
    if (axis === 'size') f.original.size++;
    if (axis === 'missing') f.original.content = null as never;
    if (axis === 'session') f.parent.sessionId = 'other-session';
    if (axis === 'target') f.parent.target = 'rn';
    if (axis === 'cycle') f.version.configSnapshot.fileReferences[f.metadata.pathHash] = 'latest';
    await assert.rejects(f.hydrate(), /版本文件引用不可用/, axis);
  }
});

test('已有完整版本保持直接读取；外置正文描述复用并留给原完整性读取器校验', async () => {
  const f = fixture();
  const plain = { ...f.version, configSnapshot: {} };
  assert.deepEqual(
    await hydrateVersionFiles(
      f.mysql,
      plain as unknown as D2cVersion,
      [f.original] as unknown as D2cVersionFile[],
    ),
    [f.original],
  );
  f.original.content = null as never;
  f.original.contentRef = {
    sha256: f.original.sha256,
    size: 4,
    scope: 'session:session-a',
  } as never;
  const rows = await f.hydrate();
  assert.deepEqual(rows[0].contentRef, f.original.contentRef);
  assert.equal(rows[0].content, null);
});
