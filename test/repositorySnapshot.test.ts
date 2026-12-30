import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { PUBLIC_TEAM_ID } from '../src/shared/publicTeam';
import { sessionStore } from './helpers/sessionStore';
import { createSessionService } from '../src/functions/d2c/session/service';
import { registerRepository } from '../src/functions/d2c/repository/routes';

const main = 'a'.repeat(40),
  feature = 'b'.repeat(40),
  next = 'c'.repeat(40);
const source = {
  url: 'https://github.com/example/demo.git',
  root: 'app',
  branch: 'main',
  sha: main,
};
const target = { branch: 'feature/ui', sha: feature };

/** Simulate only read-only Git plumbing; fail on unexpected commands, never contact a host. */
test('repository snapshots isolate branch, directory and revision, reuse sessions and roll back on conflicts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pp-snapshot-'));
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  });
  const setMain = (sha: string) => writeFileSync(join(dir, 'head'), sha);
  setMain(main);
  writeFileSync(
    join(dir, 'git'),
    `#!/bin/sh
shift 6
head=$(cat "${dir}/head")
case "$1" in
  init) ;;
  ls-remote) printf 'ref: refs/heads/main\\tHEAD\\n%s\\trefs/heads/main\\n%s\\trefs/heads/feature/ui\\n' "$head" "${feature}" ;;
  fetch) case "$*" in
    *refs/heads/main) printf '%s' "$head" > head ;;
    *refs/heads/feature/ui) printf '%s' "${feature}" > head ;;
    *) exit 1 ;;
  esac ;;
  rev-parse) cat head ;;
  ls-tree) printf '100644 blob abc 4\\tapp/App.tsx\\000100644 blob def 4\\tother/App.tsx\\000' ;;
  cat-file) read oid; test "$oid" = abc || exit 1; printf 'abc blob 4\\ncode\\n' ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
  process.env.PATH = dir + ':' + path;
  const store = sessionStore();
  const { mysql, tables } = store;
  const workspaceId = 'workspace-a',
    userId = 'alice';
  tables.D2cWorkspace[0].createdUserId = userId;
  const service = createSessionService(mysql);
  const original = await service.create(
    userId,
    workspaceId,
    { target: 'h5', name: 'demo' },
    undefined,
    undefined,
    {
      sessionId: 'original',
      binding: source,
      insert: async () => {},
    },
  );
  tables.D2cSession[0].fileRevision = 3;
  tables.D2cFile.push({ sessionId: original.sessionId, path: 'App.tsx', content: 'local edits' });
  const app = Fastify();
  t.after(() => app.close());
  let editing = false;
  app.decorate('mysql', mysql);
  app.decorate('redis', {
    sendCommand: async () =>
      editing ? JSON.stringify({ expiresAt: new Date(Date.now() + 60000) }) : null,
  } as never);
  let actor = userId;
  app.decorateRequest('getUser', async () => ({ userId: actor, name: actor }) as never);
  registerRepository(app, service, (() => ({
    d2c: { limits: { filesPerSession: 10, textFileBytes: 200, uploadBytes: 200 } },
  })) as never);
  const base = { workspaceId, source, fileRevision: 3 };
  const post = async (payload: object, sessionId = 'original') => {
    const result = await app.inject({
      method: 'POST',
      url: '/sessions/' + sessionId + '/repository-snapshot',
      payload,
    });
    return { status: result.statusCode, ...result.json() };
  };
  const list = await post(base);
  assert.deepEqual(list.data.heads, [{ branch: 'main', sha: main }, target]);
  assert.equal((await post({ ...base, workspaceId: 'workspace-b', target })).status, 409);
  assert.equal((await post({ ...base, fileRevision: 2, target })).status, 409);
  assert.equal((await post({ ...base, source: { ...source, root: 'other' }, target })).status, 409);
  assert.equal(
    (
      await post({
        ...base,
        source: { ...source, url: 'https://github.com/example/other.git' },
        target,
      })
    ).status,
    409,
  );
  editing = true;
  assert.equal((await post({ ...base, target })).status, 409);
  editing = false;
  tables.D2cSession[0].activeRunId = 'running';
  assert.equal((await post({ ...base, target })).status, 409);
  tables.D2cSession[0].activeRunId = null;
  assert.equal((await post({ ...base, target: { ...target, sha: main } })).status, 409);
  assert.equal((await post({ ...base, target: { ...target, branch: 'missing' } })).status, 422);
  const refresh = { ...base, target: { branch: 'main' } };
  assert.equal((await post(refresh)).data.sessionId, 'original');
  assert.equal(tables.D2cSession.length, 1);
  // Simulate a concurrent edit after the fetch, just before the seed's final locked check.
  store.failNext('D2cSession', () => {
    tables.D2cSession[0].fileRevision++;
    return false;
  });
  assert.equal((await post({ ...base, target })).status, 409);
  assert.equal(tables.D2cSession.length, 1);
  assert.equal(tables.D2cSession[0].fileRevision, 3);
  store.failNext('D2cFile');
  assert.equal((await post({ ...base, target })).status, 500);
  assert.equal(tables.D2cSession.length, 1);
  assert.equal(tables.D2cFile.length, 1);
  const switched = await post({ ...base, target });
  assert.equal(switched.status, 200, JSON.stringify(switched));
  assert.equal(switched.data.reused, false);
  assert.deepEqual(switched.data.repository, { ...source, ...target });
  assert.equal(tables.D2cFile[1].content, 'code');
  assert.equal(tables.D2cFile[1].path, 'App.tsx');
  assert.equal(tables.D2cFile[1].sessionId, switched.data.sessionId);
  const back = await post(
    {
      workspaceId,
      source: switched.data.repository,
      fileRevision: 1,
      target: { branch: 'main', sha: main },
    },
    switched.data.sessionId,
  );
  assert.equal(back.data.sessionId, 'original');
  assert.equal(back.data.reused, true);
  setMain(next);
  const updated = await post(refresh);
  assert.equal(updated.data.repository.sha, next);
  assert.equal(updated.data.reused, false);
  assert.notEqual(updated.data.sessionId, 'original');
  assert.equal((await post(refresh)).data.sessionId, updated.data.sessionId);
  assert.equal(tables.D2cSession.length, 3);
  assert.deepEqual(tables.D2cSession[0].repository, source);
  assert.equal(tables.D2cFile[0].content, 'local edits');
  const previous = tables.D2cSession.find((row) => row.sessionId === switched.data.sessionId)!;
  previous.repository.root = 'other';
  const otherDirectory = await post({ ...base, target });
  assert.equal(otherDirectory.data.reused, false);
  assert.equal(otherDirectory.data.repository.root, 'app');
  assert.notEqual(otherDirectory.data.sessionId, switched.data.sessionId);
  const candidate = tables.D2cSession.find(
    (row) => row.sessionId === otherDirectory.data.sessionId,
  )!;
  candidate.createdUserId = 'bob';
  const otherUser = await post({ ...base, target });
  assert.equal(otherUser.data.reused, false);
  assert.notEqual(otherUser.data.sessionId, otherDirectory.data.sessionId);

  // 从相同仓库独立导入两次，协作仅限同一组。旧会话仍按原先的创建人复用。
  tables.D2cWorkspace[0].teamId = PUBLIC_TEAM_ID;
  const launch = async () => {
    const result = await app.inject({
      method: 'POST',
      url: '/workspaces/' + workspaceId + '/repository-sessions',
      payload: {
        name: 'shared',
        remote: { url: source.url, branch: 'main', root: source.root },
      },
    });
    assert.equal(result.statusCode, 200, result.body);
    return result.json().data;
  };
  const shared = await launch();
  const separate = await launch();
  const request = { ...base, source: { ...source, sha: next }, fileRevision: 1, target };
  const branch = await post(request, shared.sessionId);
  assert.equal(branch.data.reused, false);
  actor = 'bob';
  const joined = await post(request, shared.sessionId);
  assert.equal(joined.data.reused, true);
  assert.equal(joined.data.sessionId, branch.data.sessionId);
  assert.equal((await post(request, separate.sessionId)).data.reused, false);
  assert.equal((await post({ ...base, target })).data.sessionId, otherDirectory.data.sessionId);
  actor = userId;
  assert.equal((await post({ ...base, target })).data.sessionId, otherUser.data.sessionId);
  actor = 'bob';
  tables.D2cWorkspace[0].teamId = null;
  assert.equal((await post(request, shared.sessionId)).status, 404);
});
