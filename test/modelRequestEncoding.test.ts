import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { AIMessage, HumanMessage, mapStoredMessagesToChatMessages } from '@langchain/core/messages';
import { createDeepModel } from '../src/functions/d2c/run/agent/model';
import {
  prepareModelRequestBody,
  ModelRequestEncodingError,
} from '../src/functions/d2c/run/agent/requestEncoding';
import {
  observeModelRequest,
  type ModelActivity,
} from '../src/functions/d2c/run/agent/modelActivity';
import { diagnoseRunFailure, RunExecutionError } from '../src/functions/d2c/run/errors';
import { modelRetryPlan } from '../src/functions/d2c/run/agent/modelRetry';
import { unicodePrefix } from '../src/functions/d2c/utils/unicode';
import { createAgentTextStream } from '../src/functions/d2c/run/agent/textStream';

const literal = '中文🙂\\uD800\\n "quoted"';

test('合法中文、emoji、代码转义和嵌套 JSON 字符串逐字保留，异常代理字符仅修复请求副本', () => {
  const valid = JSON.stringify(
    { messages: [{ role: 'user', content: literal }], tools: [] },
    null,
    2,
  );
  assert.equal(prepareModelRequestBody(valid).body, valid);
  const input = {
    messages: [
      { role: 'user', content: literal + '\ud800' },
      { role: 'assistant', content: '\udc00', reasoning_content: '\ud800' },
    ],
    tools: [{ description: '\udc00' }],
  };
  const source = JSON.stringify(input);
  const fixed = prepareModelRequestBody(source);
  assert.equal(JSON.parse(fixed.body).messages[0].content, literal + '�');
  assert.equal(input.messages[0].content, literal + '\ud800');
  assert.equal(fixed.diagnostic.repairedCodeUnits, 4);
  assert.equal(fixed.diagnostic.repairedStrings, 4);
  assert.deepEqual(fixed.diagnostic.repairedMessageIndexes, [0, 1]);
  assert.equal(fixed.diagnostic.bytes, Buffer.byteLength(fixed.body));
  assert.equal(fixed.diagnostic.sha256, createHash('sha256').update(fixed.body).digest('hex'));
  assert.throws(() => prepareModelRequestBody('{invalid private text'), ModelRequestEncodingError);
  const invalid = new ModelRequestEncodingError();
  assert.equal(modelRetryPlan(new Error('connection failed', { cause: invalid }), 0), undefined);
  assert.equal(
    diagnoseRunFailure(new RunExecutionError('MODEL_REQUEST_FAILED', { stage: 'model' }, invalid))
      .failure.code,
    'MODEL_REQUEST_ENCODING_FAILED',
  );
  assert.throws(() => prepareModelRequestBody('{"\\ud800":1,"�":2}'), ModelRequestEncodingError);
});

test('真实 SDK 请求出口覆盖思考、恢复历史和工具协议，失败保留脱敏摘要及明确分类', async () => {
  const original = globalThis.fetch;
  const events: ModelActivity[] = [];
  let calls = 0;
  const history = [
    new HumanMessage(literal + '\ud800'),
    new AIMessage({ content: 'old', additional_kwargs: { reasoning_content: '\udc00' } }),
    new HumanMessage('continue'),
  ];
  const restored = mapStoredMessagesToChatMessages(
    history.map((message) => JSON.parse(JSON.stringify(message.toDict()))),
  );
  globalThis.fetch = async (_url, init) => {
    calls++;
    const body = JSON.parse(String(init?.body));
    assert.equal(body.messages[0].content, literal + '�');
    assert.equal(body.messages[1].reasoning_content, '�');
    assert.ok(body.messages.every((m: { content: string }) => m.content.isWellFormed()));
    return new Response(
      JSON.stringify({
        error: {
          code: 'json_parse_error',
          type: 'invalid_request_error',
          message:
            'JSON syntax error: messages[1].content: unexpected end of hex escape PRIVATE_BODY',
        },
      }),
      {
        status: 400,
        headers: { 'content-type': 'application/json', 'x-request-id': 'encoding-fixture' },
      },
    );
  };
  try {
    await assert.rejects(
      observeModelRequest(
        'generation',
        () =>
          createDeepModel({
            baseURL: 'https://example.invalid/v1',
            apiKey: 'offline-fixture',
            name: 'deepseek-flash',
            contextBudgetTokens: 128000,
          }).invoke(restored),
        async (event) => {
          events.push(event);
        },
      ),
      (error) => {
        assert.equal(modelRetryPlan(error, 0), undefined);
        const report = diagnoseRunFailure(
          new RunExecutionError('MODEL_REQUEST_FAILED', { stage: 'model' }, error),
        );
        assert.equal(report.failure.code, 'MODEL_REQUEST_ENCODING_FAILED');
        assert.equal(report.failure.message, '模型请求编码错误');
        assert.equal(report.diagnostics.gatewayRequestId, 'encoding-fixture');
        assert.equal(report.diagnostics.requestEncoding?.repairedCodeUnits, 2);
        assert.ok(!JSON.stringify(report).includes('PRIVATE_BODY'));
        assert.ok(!JSON.stringify(report).includes(literal));
        return true;
      },
    );
    assert.equal(calls, 1);
    assert.equal(events.at(-1)?.diagnosticFailure?.code, 'MODEL_REQUEST_ENCODING_FAILED');
    assert.equal(events.at(-1)?.requestEncoding?.repairedCodeUnits, 2);
    assert.equal(history[0].content, literal + '\ud800');
  } finally {
    globalThis.fetch = original;
  }
});

test('展示截断与跨分片 emoji 保持完整，原始累计值能接续后半字符', async () => {
  assert.equal(unicodePrefix('a🙂b', 2), 'a');
  assert.equal(unicodePrefix('a🙂b', 3), 'a🙂');
  const snapshots: string[] = [];
  const stream = createAgentTextStream({
    emit: async (item) => {
      snapshots.push(item.text);
    },
    sanitize: (text) => text,
    intervalMs: 0,
  });
  stream.open('fixture');
  await stream.append('fixture', 'a\ud83d');
  await stream.append('fixture', '\ude42b');
  await stream.close('fixture');
  assert.deepEqual(snapshots, ['a', 'a🙂b']);
});
