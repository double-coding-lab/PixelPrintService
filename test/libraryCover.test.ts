import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Sequelize, type Model, type ModelStatic } from 'sequelize';
import { FIRST_GENERATION_REQUEST_ID } from '../src/functions/d2c/version/firstGeneration';
import { initD2cSession } from '../src/models/D2cSession';
import { initD2cWorkspace } from '../src/models/D2cWorkspace';
import { initD2cTeam } from '../src/models/D2cTeam';
import { initD2cTeamMember } from '../src/models/D2cTeamMember';
import { initD2cVersion } from '../src/models/D2cVersion';
import { initD2cVersionFile } from '../src/models/D2cVersionFile';
import { initD2cSavedWork } from '../src/models/D2cSavedWork';
import { initD2cSavedWorkFile } from '../src/models/D2cSavedWorkFile';
import { createGalleryService } from '../src/functions/d2c/version/gallery';
import { createSavedWorkService } from '../src/functions/d2c/savedWork/service';
import { workCoverUrl } from '../src/functions/d2c/utils/workCover';

type Row = Record<string, any>;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

/** Realistic frozen metadata: the list must not need the corresponding binary bytes. */
function image(node: string, label = node): Row {
  const path = `design-reference/root-${node}.png`;
  return {
    path,
    pathHash: sha(path),
    kind: 'attachment',
    size: 123,
    sha256: sha(label),
    objectLocator: {
      provider: 'local',
      url: `https://images.example.test/${label}.png`,
      size: 123,
      sha256: sha(label),
      mimeType: 'image/png',
    },
  };
}

/** Frozen preview assets omit design-reference; keep MIME, size and hash consistent. */
function raster(path: string, size = 1000, label = path.split('/').pop()!): Row {
  const file = image('0_1', label);
  const mimeType = /\.png$/i.test(path)
    ? 'image/png'
    : /\.webp$/i.test(path)
      ? 'image/webp'
      : 'image/jpeg';
  return {
    ...file,
    path,
    pathHash: sha(path),
    kind: 'asset',
    size,
    objectLocator: { ...file.objectLocator, size, mimeType },
  };
}

/** Execute real Sequelize MySQL SELECTs in SQLite, including OR pairs and REGEXP filters. */
function fixture() {
  const db = new DatabaseSync(':memory:');
  db.function('LOCATE', (needle, value) =>
    needle == null || value == null ? null : String(value).indexOf(String(needle)) + 1,
  );
  // SQLite returns native SQL values for JSON scalars; MySQL keeps them as JSON.
  db.function('JSON_EXTRACT', (document, path) => {
    if (document === null || typeof path !== 'string') return null;
    let value: unknown = JSON.parse(String(document));
    for (const key of path.slice(2).split('.')) {
      if (value === null || typeof value !== 'object') return null;
      value = (value as Record<string, unknown>)[key];
    }
    return value === undefined ? null : JSON.stringify(value);
  });
  db.function('JSON_UNQUOTE', (value) => {
    if (value === null) return null;
    const text = String(value);
    return text.startsWith('"') ? String(JSON.parse(text)) : text;
  });
  db.function('UNIX_TIMESTAMP', (value) => {
    if (value === null) return null;
    const timestamp = Date.parse(String(value));
    return Number.isFinite(timestamp) ? Math.floor(timestamp / 1000) : null;
  });
  db.function('regexp', (pattern, value) =>
    Number(value != null && new RegExp(String(pattern)).test(String(value))),
  );
  const mysql = new Sequelize('mysql://test:test@localhost/test', { logging: false });
  const models = [
    initD2cSession(mysql),
    initD2cWorkspace(mysql),
    initD2cTeam(mysql),
    initD2cTeamMember(mysql),
    initD2cVersion(mysql),
    initD2cVersionFile(mysql),
    initD2cSavedWork(mysql),
    initD2cSavedWorkFile(mysql),
  ] as ModelStatic<Model>[];
  for (const model of models) {
    const columns = Object.entries(model.getAttributes()).map(([name, attr]) => {
      const numeric = ['size', 'revision', 'workRevision', 'sourceFileRevision'].includes(name);
      return `\`${attr.field ?? name}\` ${numeric ? 'INTEGER' : 'TEXT'}`;
    });
    db.exec(`CREATE TABLE \`${model.tableName}\` (${columns.join(', ')})`);
  }
  const queries: string[] = [];
  mysql.query = (async (query: string, options: Row) => {
    assert.equal(typeof query, 'string');
    assert.match(query, /^SELECT /);
    queries.push(query);
    const statement = db.prepare(query);
    const params = Object.fromEntries(
      Object.entries(options.replacements ?? {}).filter(([key]) => query.includes(':' + key)),
    ) as Record<string, string>;
    const rows = statement.all(params).map((record) => {
      const row: Row = { ...record };
      for (const [key, attr] of Object.entries(options.model?.getAttributes() ?? {}) as [
        string,
        Row,
      ][]) {
        if (attr.type.key === 'JSON' && typeof row[key] === 'string')
          row[key] = JSON.parse(row[key]);
      }
      return row;
    });
    if (options.plain) return rows[0] ?? null;
    return options.raw ? rows : rows.map((row) => options.model.build(row, { isNewRecord: false }));
  }) as typeof mysql.query;
  /** Seed directly so the test never opens a network connection or uses text content storage. */
  function insert(table: string, row: Row) {
    const entries = Object.entries(row);
    db.prepare(
      `INSERT INTO \`${table}\` (${entries.map(([key]) => `\`${key}\``).join(',')}) VALUES (${entries.map(() => '?').join(',')})`,
    ).run(
      ...entries.map(([, value]) => (typeof value === 'object' ? JSON.stringify(value) : value)),
    );
  }
  const forbidden = () => {
    throw new Error('lists must not access binary storage, runtime limits or configuration');
  };
  const gallery = createGalleryService(mysql, forbidden);
  const saved = createSavedWorkService(mysql, { binary: forbidden, readLimits: forbidden });
  function version(id: string, owner = 'alice', status = 'ready', date = '2026-11-23') {
    insert('d2c_version', {
      versionId: id,
      name: id,
      createdUserId: owner,
      status,
      createdAt: date,
      target: 'h5',
    });
  }
  function work(id: string, revision = 1, owner = 'alice', date = '2026-11-23') {
    insert('d2c_saved_work', {
      workId: id,
      ownerEid: owner,
      revision,
      name: id,
      target: 'h5',
      datachange_lasttime: date,
    });
  }
  return { db, queries, insert, version, work, gallery, saved };
}

/** Assert the actual generated cover query projects metadata and contains no expensive ordering. */
function coverQueries(queries: string[], table: string) {
  const covers = queries.filter((query) => query.includes(`FROM \`${table}\``));
  for (const query of covers) {
    assert.doesNotMatch(query, /\b(content|contentRef|configSnapshot|sourceId|sessionId)\b/);
    assert.doesNotMatch(query, /ORDER BY|SELECT \*/);
    assert.match(query, /REGEXP/);
  }
  return covers;
}

test('gallery batches one metadata query for the authorized ready page and numeric first design', async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  f.version('a');
  f.version('b');
  f.version('off-page', 'alice', 'ready', '2026-11-01');
  f.version('not-ready', 'alice', 'saving');
  f.version('foreign', 'bob');
  for (const [versionId, file] of [
    ['a', image('10_1')],
    ['a', image('2_10')],
    ['a', image('2_2')],
    ['a', raster('static/theme-page/hero.webp', 999999)],
    ['off-page', image('0_1', 'off-page')],
    ['not-ready', image('0_1', 'not-ready')],
    ['foreign', image('0_1', 'foreign')],
    ['b', { ...image('1_1'), path: 'static/theme-page/icon.png' }],
    ['b', raster('static/theme-page/cover.JPEG')],
  ] as [string, Row][])
    f.insert('d2c_version_file', { versionId, ...file });
  const result = await f.gallery.list('alice', 'mine', 1, 2);
  assert.deepEqual(
    result.rows.map((row) => row.versionId),
    ['b', 'a'],
  );
  assert.equal(result.total, 3);
  assert.ok(result.rows.every((row) => row.canDelete === true));
  assert.equal(result.rows[0].coverUrl, raster('static/theme-page/cover.JPEG').objectLocator.url);
  assert.equal(result.rows[1].coverUrl, image('2_2').objectLocator.url);
  assert.doesNotMatch(JSON.stringify(result), /objectLocator|sha256|pathHash|configSnapshot/);
  assert.doesNotMatch(f.queries.join('\n'), /\b(content|contentRef)\b/);
  const [query] = coverQueries(f.queries, 'd2c_version_file');
  assert.doesNotMatch(query, /\bconfigSnapshot\b/);
  assert.equal(coverQueries(f.queries, 'd2c_version_file').length, 1);
  assert.match(query, /`versionId` IN \('b', 'a'\)/);
  assert.doesNotMatch(query, /off-page|not-ready|foreign/);
  const all = await f.gallery.list('bob', 'all');
  assert.equal(all.total, 4);
  assert.equal(all.rows.find((row) => row.versionId === 'foreign')!.canDelete, true);
  assert.equal(all.rows.find((row) => row.versionId === 'a')!.canDelete, false);
  assert.equal(
    all.rows.find((row) => row.versionId === 'foreign')!.coverUrl,
    image('0_1', 'foreign').objectLocator.url,
  );
});

test('saved covers use frozen runtime images, with no design fallback or foreign-owner metadata', async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  f.work('a', 2);
  f.work('b', 3);
  f.work('foreign-work', 1, 'bob');
  f.db
    .prepare("UPDATE d2c_saved_work SET configSnapshot = ? WHERE workId = 'a'")
    .run(JSON.stringify({ runtimeCoverUrl: 'https://images.example.test/runtime.png' }));
  f.insert('d2c_saved_work_file', {
    ownerEid: 'alice',
    workId: 'b',
    workRevision: 3,
    ...image('0_1', 'wrong-design'),
  });
  const result = await f.saved.list('alice', 1, 2);
  assert.equal(result.total, 2);
  assert.deepEqual(
    result.items.map((item) => [item.workId, item.coverUrl]),
    [
      ['b', null],
      ['a', 'https://images.example.test/runtime.png'],
    ],
  );
  assert.doesNotMatch(
    JSON.stringify(result),
    /configSnapshot|objectLocator|ownerUserId|sha256|wrong-design/,
  );
  assert.equal(f.queries.filter((q) => q.includes('FROM `d2c_saved_work_file`')).length, 0);
  for (const query of f.queries.filter((q) => q.includes('configSnapshot')))
    assert.doesNotMatch(query, /ORDER BY/);
});

test('frozen raster fallback checks MIME, rejects private/unsafe paths, and skips invalid large candidates', () => {
  const files = [
    raster('static/small.png', 50),
    raster('static/z.webp', 500),
    raster('static/a.JPEG', 500),
    { ...raster('static/broken.jpg', 9999), objectLocator: null },
  ];
  assert.equal(workCoverUrl(files as any), raster('static/a.JPEG').objectLocator.url);
  assert.equal(workCoverUrl(files.reverse() as any), raster('static/a.JPEG').objectLocator.url);
  assert.equal(workCoverUrl([...files, image('9_1')] as any), image('9_1').objectLocator.url);
  assert.equal(
    workCoverUrl([...files, { ...image('0_0'), sha256: 'bad' }] as any),
    raster('static/a.JPEG').objectLocator.url,
  );
  for (const path of [
    'assets/cover.png',
    'assets/cover.jpg',
    'assets/cover.JPEG',
    'assets/cover.WeBp',
  ]) {
    const file = raster(path);
    assert.equal(workCoverUrl([file] as any), file.objectLocator.url);
    assert.equal(
      workCoverUrl([
        { ...file, objectLocator: { ...file.objectLocator, mimeType: 'text/html' } },
      ] as any),
      null,
    );
  }
  for (const path of [
    'assets/cover.svg',
    'assets/cover.html',
    'assets/cover.gif',
    'assets/cover.avif',
    'internal/cover.png',
    '__preview/cover.png',
    '.d2c-cache/cover.png',
    'node_modules/cover.png',
    'assets/../cover.png',
    '/assets/cover.png',
    'assets/%2e%2e/cover.png',
    'assets\\cover.png',
  ])
    assert.equal(workCoverUrl([raster(path)] as any), null, path);
  const file = raster('assets/cover.png');
  assert.equal(workCoverUrl([{ ...file, kind: 'internal' }] as any), null);
  assert.equal(
    workCoverUrl([
      { ...file, objectLocator: { ...file.objectLocator, mimeType: 'image/webp' } },
    ] as any),
    null,
  );
});

test('legacy generic binary receipts remain cover candidates without reading image bodies', async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  f.version('legacy', 'alice');
  const root = image('1_4', 'legacy-root');
  root.objectLocator.mimeType = 'application/octet-stream';
  f.insert('d2c_version_file', { versionId: 'legacy', ...root });
  const result = await f.gallery.list('alice', 'mine');
  assert.equal(result.rows[0].coverUrl, root.objectLocator.url);
  assert.equal(coverQueries(f.queries, 'd2c_version_file').length, 1);
  for (const path of [
    'assets/cover.png',
    'assets/cover.jpg',
    'assets/cover.JPEG',
    'assets/cover.webp',
  ]) {
    const file = raster(path);
    file.objectLocator.mimeType = 'application/octet-stream';
    assert.equal(workCoverUrl([file] as any), file.objectLocator.url);
    assert.equal(workCoverUrl([{ ...file, sha256: sha('other') }] as any), null);
    assert.equal(
      workCoverUrl([
        { ...file, objectLocator: { ...file.objectLocator, mimeType: 'text/html' } },
      ] as any),
      null,
    );
  }
});

test('empty lists skip the frozen file query and invalid pagination fails before querying', async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  assert.deepEqual((await f.gallery.list('alice', 'mine')).rows, []);
  assert.deepEqual((await f.saved.list('alice')).items, []);
  assert.equal(coverQueries(f.queries, 'd2c_version_file').length, 0);
  assert.equal(coverQueries(f.queries, 'd2c_saved_work_file').length, 0);
  const count = f.queries.length;
  await assert.rejects(f.gallery.list('alice', 'mine', 0));
  await assert.rejects(f.saved.list('alice', 0));
  assert.equal(f.queries.length, count);
});

test('design cover integrity, safe URLs and numeric ordering are deterministic', () => {
  const good = image('2_2');
  const many = [image('10_0'), image('2_10'), good, image('9007199254740993_0')];
  assert.equal(workCoverUrl(many as any), good.objectLocator.url);
  assert.equal(workCoverUrl(many.reverse() as any), good.objectLocator.url);
  for (const override of [
    { path: 'static/theme-page/hero.png' },
    { path: 'design-reference/root-1_2.png/../root-2_2.png' },
    { path: 'design-reference/root-2_2.svg' },
    { pathHash: sha('wrong-path') },
    { kind: 'source' },
    { size: 0 },
    { size: 1.2 },
    { sha256: 'bad' },
    { objectLocator: null },
    { objectLocator: [] },
    { objectLocator: { ...good.objectLocator, size: 124 } },
    { objectLocator: { ...good.objectLocator, sha256: sha('wrong-bytes') } },
    { objectLocator: { ...good.objectLocator, mimeType: 'text/html' } },
    { objectLocator: { ...good.objectLocator, url: 'javascript:alert(1)' } },
    {
      objectLocator: {
        ...good.objectLocator,
        url: 'https://user:secret@images.example.test/a.png',
      },
    },
  ])
    assert.equal(workCoverUrl([{ ...good, ...override }] as any), null, JSON.stringify(override));
  assert.equal(workCoverUrl([]), null);
  assert.equal(
    workCoverUrl([{ ...good, pathHash: 'bad' }, image('3_0')] as any),
    image('3_0').objectLocator.url,
  );
});

test('自动留版按来源权限筛选后分页、计数和选择封面，软删除保留作品', async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  f.version('manual');
  for (const [key, teamId] of [
    ['private', ''],
    ['team', 'team-a'],
    ['public', 'pixelprint-public'],
  ]) {
    f.insert('d2c_workspace', { workspaceId: key, createdUserId: ' Alice ', teamId });
    f.insert('d2c_session', { sessionId: key, workspaceId: key });
    f.insert('d2c_version', {
      versionId: key,
      sessionId: key,
      workspaceId: key,
      clientRequestId: FIRST_GENERATION_REQUEST_ID,
      createdUserId: 'alice',
      status: 'ready',
      createdAt: '2030-01-01',
    });
    f.insert('d2c_version_file', { versionId: key, ...image('1_1', key) });
  }
  f.insert('d2c_team', { teamId: 'team-a' });
  f.insert('d2c_team_member', { teamId: 'team-a', userId: 'bob' });
  const first = await f.gallery.list('BOB', 'all', 1, 1);
  const next = await f.gallery.list('bob', 'all', 2, 1);
  assert.equal(first.total, 3);
  assert.deepEqual([first.rows[0].versionId, next.rows[0].versionId], ['team', 'public']);
  assert.match(first.rows[0].coverUrl!, /^\/api\/d2c\/versions\/team\/assets\/[a-f0-9]{64}$/);
  assert.ok(
    f.queries
      .filter((q) => q.includes('FROM `d2c_version`'))
      .every((q) => q.includes('EXISTS') && q.includes('D2cVersion.workspaceId')),
  );
  assert.ok(!f.queries.some((q) => /^SELECT .* FROM `d2c_(workspace|session)` AS/.test(q)));
  assert.equal((await f.gallery.list('alice', 'mine')).total, 4);
  f.db.exec('DELETE FROM d2c_team_member');
  assert.equal((await f.gallery.list('bob', 'all')).total, 2);
  f.db.exec("UPDATE d2c_session SET deletedAt='now' WHERE sessionId='private'");
  f.db.exec("UPDATE d2c_workspace SET deletedAt='now' WHERE workspaceId='public'");
  f.db.exec("UPDATE d2c_version SET workspaceId='private' WHERE versionId='team'");
  // 软删除保留可见产物，来源错配或没有个人工作区权限的版本仍不可见。
  for (const [viewer, expected] of [
    ['alice', ['manual', 'private', 'public']],
    ['bob', ['manual', 'public']],
  ] as const) {
    const page = await f.gallery.list(viewer, 'all');
    assert.equal(page.total, expected.length);
    assert.deepEqual(page.rows.map((r) => r.versionId).sort(), expected);
  }
});
