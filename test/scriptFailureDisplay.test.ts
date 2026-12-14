import './helpers/projectFixture';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  diagnoseRunFailure,
  RunExecutionError,
  ScriptFailureError,
  runFailureSchema,
} from '../src/functions/d2c/run/errors';
import { readFailureDetails, scriptFailureFacts } from '../src/shared/failureDetails';
import { getEventFailure } from '../web/src/workspace/timeline';
import {
  ErrorDiagnosticsResults,
  errorDiagnosticText,
  projectErrorDiagnostics,
} from '../web/src/workspace/ErrorDiagnostics';
import type { TimelineEntry } from '../web/src/workspace/types';
import type { ErrorDiagnostics } from '../shared/errorDiagnostics';

// Node can render the component markup without Vite's stylesheet transform.
const styles = registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith('file:') && url.endsWith('.css'))
      return { format: 'module', source: '', shortCircuit: true };
    return nextLoad(url, context);
  },
});
const { TimelineEvent } = await import('../web/src/workspace/SessionPanel').finally(() =>
  styles.deregister(),
);

/** Fixed safe diagnostics survive the normal classifier, public schema and browser projection. */
function report() {
  return diagnoseRunFailure(
    new RunExecutionError(
      'TOOL_FAILED',
      { stage: 'tool', tool: 'figma', command: 'export-image' },
      new ScriptFailureError(
        { scriptReason: 'IMAGE_NOT_FOUND', scriptPhase: 'node_lookup' },
        new Error('PRIVATE_UPSTREAM_BODY'),
      ),
    ),
  );
}
test('script phase and cause persist through public failure while arbitrary upstream fields are excluded', () => {
  const failure = report().failure;
  assert.equal(failure.scriptReason, 'IMAGE_NOT_FOUND');
  assert.equal(failure.scriptPhase, 'node_lookup');
  const parsed = runFailureSchema.parse({
    ...failure,
    scriptReason: 'PRIVATE_SECRET',
    scriptPhase: 'PRIVATE_PATH',
    raw: 'PRIVATE_BODY',
  });
  assert.equal(parsed.scriptReason, undefined);
  assert.equal(parsed.scriptPhase, undefined);
  assert.doesNotMatch(JSON.stringify(parsed), /PRIVATE/);
  assert.equal(readFailureDetails({ scriptReason: 'PRIVATE', scriptPhase: 'PRIVATE' }), undefined);
  assert.deepEqual(scriptFailureFacts({}), []);
});
test('timeline card shows the fixed image cause and phase; legacy cards keep unknown without inventing details', () => {
  const entry: TimelineEntry = {
    entryId: 'entry',
    seq: 1,
    sessionId: 'session',
    runId: 'run',
    kind: 'run_status',
    at: '2026-12-03T04:48:22Z',
    data: {
      status: 'failed',
      failure: {
        ...report().failure,
        code: 'TOOL_FAILED',
        tool: 'figma',
        command: 'export-image',
        stage: 'tool',
      },
    },
  };
  assert.equal(getEventFailure(entry)?.scriptReason, 'IMAGE_NOT_FOUND');
  const html = renderToStaticMarkup(
    React.createElement(TimelineEvent, { entry, onLayoutChange: () => {} }),
  );
  assert.match(html, /未返回节点导出图片地址/);
  assert.match(html, /定位节点导出图片/);
  assert.doesNotMatch(html, /PRIVATE_UPSTREAM_BODY/);
  const { scriptReason: _reason, scriptPhase: _phase, ...old } = report().failure;
  const legacy = renderToStaticMarkup(
    React.createElement(TimelineEvent, {
      entry: {
        ...entry,
        data: {
          status: 'failed',
          failure: {
            ...old,
            code: 'TOOL_FAILED',
            tool: 'figma',
            command: 'export-image',
            stage: 'tool',
          },
        },
      },
      onLayoutChange: () => {},
    }),
  );
  assert.doesNotMatch(legacy, /导出\/脚本原因|失败环节/);
});
test('error drawer and copy share safe script facts, independent of untrusted extra diagnostic fields', () => {
  const failure = report().failure;
  const snapshot: ErrorDiagnostics = {
    sessionId: 'session',
    observedAt: '2026-12-03T04:48:22Z',
    snapshotSeq: 1,
    snapshotToken: 'a'.repeat(64),
    total: 1,
    executionErrors: 1,
    toolCorrections: 0,
    ruleFailures: 0,
    filteredTotal: 1,
    hasMore: false,
    nextBefore: null,
    coverage: { complete: true, scannedEvents: 1, limit: 20000, historical: 'saved_events_only' },
    items: [
      {
        id: 'error',
        seq: 1,
        at: '2026-12-03T04:48:22Z',
        runId: 'run',
        category: 'tool',
        scope: 'main',
        code: 'TOOL_FAILED',
        message: failure.message,
        stage: 'tool',
        tool: 'figma',
        command: 'export-image',
        agentId: null,
        agentRole: 'main',
        errorId: failure.errorId,
        requestId: null,
        attempt: null,
        recovery: 'unknown',
        failureDetails: { ...failure, raw: 'PRIVATE_RAW' } as never,
      },
    ],
  };
  const safe = projectErrorDiagnostics(snapshot, 'session');
  assert.equal(safe.items[0].failureDetails?.scriptReason, 'IMAGE_NOT_FOUND');
  const copy = errorDiagnosticText('session', safe.items[0]);
  const html = renderToStaticMarkup(
    React.createElement(ErrorDiagnosticsResults, {
      snapshot: safe,
      loading: false,
      error: '',
      expanded: new Set(['error']),
      onToggle: () => {},
    }),
  );
  for (const value of [copy, html]) {
    assert.match(value, /未返回节点导出图片地址/);
    assert.match(value, /定位节点导出图片/);
    assert.doesNotMatch(value, /PRIVATE_RAW|PRIVATE_UPSTREAM_BODY/);
  }
});

test('401 与 403 凭据提示在服务端和历史会话投影中一致，解密故障保留原提示', () => {
  for (const statusCode of [401, 403, undefined]) {
    const failure = runFailureSchema.parse({
      code: 'CREDENTIAL_UNAVAILABLE',
      stage: 'tool',
      tool: 'figma',
      command: 'verify-token',
      statusCode,
      errorId: 'b6ed12c4-9d04-444f-8315-612274a126d0',
    });
    const entry = {
      kind: 'run_status',
      data: {
        status: 'failed',
        failure: { ...failure, message: '旧提示', suggestion: '旧建议' },
      },
    } as unknown as TimelineEntry;
    const shown = getEventFailure(entry)!;
    assert.equal(shown.message, failure.message);
    assert.equal(shown.suggestion, failure.suggestion);
    if (statusCode) {
      assert.match(shown.message, new RegExp('HTTP ' + statusCode));
      assert.match(shown.suggestion, /当前环境/);
      assert.doesNotMatch(shown.suggestion, /加密材料/);
    } else {
      assert.match(shown.suggestion, /加密材料/);
    }
  }
});
