import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import LazyDetails from '../web/src/workspace/LazyDetails';
import ReasoningDetails from '../web/src/workspace/ReasoningDetails';
import {
  createReasoningDetailReader,
  readReasoningDetail,
} from '../web/src/workspace/reasoningDetail';
import { mergeTimeline } from '../web/src/workspace/timeline';
import type { TimelineEntry } from '../web/src/workspace/types';

const streamId = 'a1b2c3d4-1234-4567-890a-123456789abc';
const thought = (seq: number, text?: string): TimelineEntry => ({
  entryId: `e${seq}`,
  sessionId: 's',
  runId: 'r',
  seq,
  kind: 'reasoning_delta',
  at: '2026-12-03T00:00:00Z',
  data: { streamId, status: 'completed', ...(text === undefined ? { detailSeq: seq } : { text }) },
});
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('collapsed details never invoke heavy renderers or parse legacy inline Markdown', () => {
  let renders = 0;
  const html = renderToStaticMarkup(
    React.createElement(LazyDetails, {
      summary: '详情',
      children: () => {
        renders++;
        return React.createElement('div', null, 'heavy');
      },
    }),
  );
  assert.equal(renders, 0);
  assert.doesNotMatch(html, /heavy/);
  assert.match(html, /详情/);
  assert.doesNotMatch(
    renderToStaticMarkup(
      React.createElement(ReasoningDetails, {
        text: '**sensitive-thought** ![image](https://example.test/image.png)',
      }),
    ),
    /sensitive-thought|markdown-message|<img/,
  );
  assert.match(
    renderToStaticMarkup(React.createElement(ReasoningDetails, { entry: thought(1) })),
    /思考/,
  );
});

test('summary snapshots and legacy inline snapshots share the same stream merge rules', () => {
  const first = thought(1),
    second = thought(2),
    legacy = thought(3, 'full legacy thought');
  assert.deepEqual(mergeTimeline([first], [second], 's', Infinity), [second]);
  assert.deepEqual(mergeTimeline([second], [legacy], 's', Infinity), [legacy]);
  const invalid = thought(4);
  invalid.data.detailSeq = 2;
  assert.deepEqual(mergeTimeline([second], [invalid], 's', Infinity), [second]);
});

test('visible thought reader coalesces rapid revisions, serializes reads and ignores late responses after close', async () => {
  const reads: number[] = [],
    snapshots: unknown[] = [],
    resolves: Array<(value: string) => void> = [];
  const reader = createReasoningDetailReader(
    '/sessions/s',
    (state) => snapshots.push(state),
    async (entry) => {
      reads.push(entry.seq);
      return new Promise((resolve) => resolves.push(resolve));
    },
    0,
  );
  reader.refresh(thought(1));
  for (let seq = 2; seq <= 100; seq++) reader.refresh(thought(seq));
  assert.deepEqual(reads, [1]);
  resolves.shift()!('first');
  await tick();
  assert.deepEqual(reads, [1, 100]);
  const count = snapshots.length;
  reader.dispose();
  resolves.shift()!('late private thought');
  await tick();
  assert.equal(snapshots.length, count);
  reader.refresh(thought(101));
  assert.deepEqual(reads, [1, 100]);
});

test('closing cancels network and queued streaming refresh; read errors wait for explicit retry', async () => {
  let calls = 0;
  let signal: AbortSignal | undefined;
  const reader = createReasoningDetailReader(
    '/sessions/s',
    () => {},
    async (_entry, _root, current) => {
      calls++;
      signal = current;
      if (calls === 1) throw Error('offline');
      return 'retry';
    },
    10,
  );
  reader.refresh(thought(1));
  await tick();
  assert.equal(calls, 1);
  reader.retry();
  await tick();
  assert.equal(calls, 2);
  reader.refresh(thought(2));
  reader.dispose();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(signal?.aborted, true);
  assert.equal(calls, 2);
});

test('thought detail request uses the active read root and rejects mismatched event identities', async (t) => {
  const previous = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = previous;
  });
  const requests: string[] = [];
  let detail = thought(5, 'body');
  globalThis.fetch = async (input, init) => {
    requests.push(String(input));
    assert.equal(init?.cache, 'no-store');
    return new Response(JSON.stringify({ success: true, data: { entry: detail } }));
  };
  assert.equal(
    await readReasoningDetail(thought(5), '/plaza/sessions/share', new AbortController().signal),
    'body',
  );
  assert.equal(requests[0], '/api/d2c/plaza/sessions/share/timeline/5/detail');
  detail = { ...detail, sessionId: 'other-session' };
  await assert.rejects(
    () => readReasoningDetail(thought(5), '/sessions/s', new AbortController().signal),
    /响应无效/,
  );
});
