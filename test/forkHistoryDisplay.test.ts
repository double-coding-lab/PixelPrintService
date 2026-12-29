import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { sessionStore } from './helpers/sessionStore';
import { forkSession } from '../src/functions/d2c/sharing/fork';
import { createSessionService } from '../src/functions/d2c/session/service';
import { groupConversationRounds } from '../web/src/workspace/roundProjection';
import ConversationRound from '../web/src/workspace/ConversationRound';
import type { TimelineEntry } from '../web/src/workspace/types';

/** 在个人空间创建含不同作者和两轮对话的分支，保留非连续的源序号。 */
function fixture() {
  const { mysql, tables } = sessionStore();
  const workspaceId = 'workspace-a';
  const viewer = tables.D2cWorkspace[0].createdUserId;
  tables.D2cSession.push({
    sessionId: 'source',
    workspaceId,
    createdUserId: viewer,
    target: 'h5',
    fileRevision: 0,
    timelineSeq: 10,
  });
  for (const kind of ['figma', 'model'])
    tables.D2cCredential.push({ credentialId: kind, ownerUserId: viewer, kind, status: 'active' });
  for (const [index, text] of ['需求一', '过程一', '结果一', '需求二', '结果二'].entries()) {
    const authorUserId = index === 0 ? 'Alice' : index === 3 ? 'Bob' : undefined;
    tables.D2cTimeline.push({
      sessionId: 'source',
      seq: index * 2 + 1,
      runId: index < 3 ? 'first-run' : 'second-run',
      entryId: randomUUID(),
      messageId: randomUUID(),
      completed: true,
      kind: 'message',
      displayPayload: { role: authorUserId ? 'user' : 'assistant', text, authorUserId },
    });
  }
  const fork = (sessionId = 'source') =>
    forkSession(
      mysql,
      viewer,
      { sessionId },
      { workspaceId, credentialId: 'figma', clientRequestId: randomUUID() },
      { personalModelCredential: async () => 'model' },
    );
  const read = async (sessionId: string, after = 0, limit = 100) =>
    (await createSessionService(mysql).timeline(viewer, sessionId, after, limit))
      .entries as unknown as TimelineEntry[];
  return { mysql, tables, fork, read };
}

test('分支与再次分支保留作者头像，折叠中间回复，不继承运行或回放身份', async () => {
  const { tables, fork, read } = fixture();
  const first = await fork();
  const second = await fork(first.sessionId);
  const keys = new Set<string>();
  for (const { sessionId } of [first, second]) {
    const entries = await read(sessionId);
    assert.ok(entries.every((row) => row.runId === null));
    const groups = groupConversationRounds(entries, 'first-run');
    const [a, b] = groups.slice(-2);
    assert.deepEqual([a.entries.length, b.entries.length], [3, 2]);
    assert.equal(a.active, false);
    assert.equal(b.entries[0].data.authorUserId, 'Bob');
    assert.equal(a.entries[1].data.authorUserId, undefined);
    const key = a.entries[0].data.forkRound!;
    assert.match(key, /^[a-f0-9]{64}$/);
    assert.ok(!keys.has(key));
    keys.add(key);
    const html = renderToStaticMarkup(
      React.createElement(ConversationRound, {
        ...a,
        onLayoutChange: () => {},
        renderMessage: (entry) => entry.data.text,
      }),
    );
    assert.match(html, /aria-label="Alice"/);
    assert.match(html, /过程回复.*1.*条/);
    assert.match(html, /结果一/);
    assert.doesNotMatch(html, /过程一|执行过程|正在处理/);
    const copied = tables.D2cTimeline.filter((row) => row.sessionId === sessionId);
    assert.doesNotMatch(
      JSON.stringify(copied.map((row) => row.sdkItem)),
      /forkRound|authorUserId|first-run/,
    );
  }
});

test('旧分支按当前页核对历史，来源不符或无权读取时仍可独立查看', async () => {
  const { mysql, tables, fork, read } = fixture();
  const { sessionId } = await fork();
  for (const row of tables.D2cTimeline.filter((row) => row.sessionId === sessionId)) {
    delete row.displayPayload.authorUserId;
    delete row.displayPayload.forkRound;
  }
  const page = () => read(sessionId, 4, 2);
  const [question, answer] = await page();
  assert.equal(question.data.authorUserId, 'Bob');
  assert.ok(answer.data.forkRound);
  assert.equal(question.data.forkRound, answer.data.forkRound);
  const source = tables.D2cTimeline.find((row) => row.sessionId === 'source' && row.seq === 7)!;
  source.displayPayload.text = '其他消息';
  assert.equal((await page())[0].data.authorUserId, undefined);
  source.displayPayload.text = '需求二';
  tables.D2cSession[0].workspaceId = 'workspace-b';
  const fallback = await page();
  assert.equal(fallback[0].data.text, '需求二');
  assert.equal(fallback[0].data.authorUserId, undefined);
  assert.ok(fallback.every((row) => !row.data.forkRound));
  assert.equal(groupConversationRounds(fallback, null).length, 2);

  const shareId = randomUUID();
  const header = tables.D2cTimeline.find((row) => row.sessionId === sessionId && row.seq === 1)!;
  header.sdkItem.forkSource = { shareId, throughSeq: 10 };
  const share = { shareId, enabled: true, sessionId: 'source' };
  Object.assign(mysql.models, { D2cSessionShare: { findOne: async () => share } });
  assert.equal((await page())[0].data.authorUserId, 'Bob');
  share.enabled = false;
  assert.equal((await page())[0].data.authorUserId, undefined);
});
