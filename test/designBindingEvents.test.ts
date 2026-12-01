import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { displayPayload } from '../src/functions/d2c/session/service';
import { applySessionEvent } from '../web/src/workspace/timeline';
import type { Session, TimelineEntry } from '../web/src/workspace/types';
import { messageFixture } from './helpers/messages';
import { createRunLeases } from '../src/functions/d2c/run/leases';
import { createRunPersistence } from '../src/functions/d2c/run/persistence';

const url = 'https://www.figma.com/design/first/?node-id=1-2';

test('设计稿绑定事件公开安全地址并实时更新当前会话，保持名称及原有改名兼容', () => {
  const current = {
    sessionId: 'session-a',
    timelineSeq: 2,
    name: 'Page',
    figmaUrl: null,
  } as Session;
  const event = {
    sessionId: 'session-a',
    seq: 3,
    kind: 'session_changed',
    data: displayPayload('session_changed', {
      figmaUrl: url,
      subagentDesignUrl: null,
      private: 'not projected',
    }),
  } as TimelineEntry;
  assert.deepEqual(event.data, { figmaUrl: url });
  assert.equal(applySessionEvent(current, event)?.figmaUrl, url);
  assert.equal(applySessionEvent(current, event)?.name, 'Page');
  assert.equal(applySessionEvent(current, { ...event, seq: 2 }), current);
  assert.equal(applySessionEvent(current, { ...event, sessionId: 'other' }), current);
  assert.deepEqual(displayPayload('session_changed', { name: 'Home' }), { name: 'Home' });
});

test('空元数据、外站及带凭据的绑定事件保持拒绝', () => {
  for (const value of [
    {},
    { figmaUrl: 'https://invalid.example/' },
    { figmaUrl: url + '&token=private' },
  ])
    assert.throws(() => displayPayload('session_changed', value));
});

test('显式主稿选择在租约事务持久保存，重入幂等、后续轮次复用且原绑定不能覆盖', async () => {
  const f = await messageFixture();
  f.tables.D2cCredential.push({
    credentialId: 'figma-design-owner',
    ownerUserId: 'employee-a',
    kind: 'figma',
    status: 'active',
    revision: 1,
  });
  const queued = await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: 'select-main',
    content: '先对比两个稿子，主稿稍后选择',
  });
  const leases = createRunLeases(f.mysql, { leaseMs: 60000, now: async () => Date.now() });
  const lease = (await leases.claim(queued.runId, 'design-main-worker'))!;
  const p = createRunPersistence(f.mysql, leases, lease, {
    limits: f.runtime.d2c.limits,
    notify: () => {},
    redact: (value) => value,
  });
  const before = await p.load();
  await p.bindDesign(url);
  await p.bindDesign(url);
  const selected = await p.load();
  assert.equal(selected.figmaUrl, url);
  assert.equal(selected.subagentDesignUrl, before.subagentDesignUrl);
  assert.equal(f.tables.D2cTimeline.filter((row) => row.kind === 'session_changed').length, 1);
  await assert.rejects(p.bindDesign(url.replace('first', 'second')), {
    reason: 'FIGMA_BINDING_CONFLICT',
  });
  assert.equal(f.tables.D2cSession[0].figmaUrl, url);
  assert.equal(f.tables.D2cSession[0].fileRevision, 0);
  await leases.settle(lease, 'succeeded');
  const next = await f.messages.enqueue('employee-a', f.id, {
    clientRequestId: 'continue-main',
    content: '继续',
  });
  assert.equal(
    f.tables.D2cRun.find((row) => row.runId === next.runId)!.credentialId,
    'figma-design-owner',
  );
  const continued = (await leases.claim(next.runId, 'design-main-worker'))!;
  const nextPersistence = createRunPersistence(f.mysql, leases, continued, {
    limits: f.runtime.d2c.limits,
    notify: () => {},
    redact: (value) => value,
  });
  const resumed = await nextPersistence.load();
  assert.equal(resumed.figmaUrl, url);
  assert.equal(resumed.subagentDesignUrl, before.subagentDesignUrl);
});
