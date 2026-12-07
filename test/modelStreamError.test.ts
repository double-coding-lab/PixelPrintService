import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { APIError } from 'openai/error';
import { createDeepModel } from '../src/functions/d2c/run/agent/model';
import {
  observeModelRequest,
  observeModelProviderFailure,
} from '../src/functions/d2c/run/agent/modelActivity';
import { diagnoseRunFailure, RunExecutionError } from '../src/functions/d2c/run/errors';
import { diagnoseGatewayFailure } from '../src/functions/d2c/run/gatewayDiagnostics';
import { modelRetryPlan } from '../src/functions/d2c/run/agent/modelRetry';
import { prepareModelRequestInit } from '../src/functions/d2c/run/agent/requestEncoding';

const config = {
  baseURL: 'https://example.invalid/v1',
  apiKey: 'offline-fixture',
  name: 'deepseek-flash',
  contextBudgetTokens: 128000,
};

test('未改变正文时保留原init/headers/signal；仅修复字符时按实际字节调整长度', () => {
  const body = JSON.stringify({ messages: [{ role: 'user', content: '中文🙂 literal \\uD800' }] });
  const headers = { 'Content-Type': 'application/json' };
  const init = { method: 'POST', headers, body, signal: new AbortController().signal };
  const before = JSON.stringify(init.headers);
  const prepared = prepareModelRequestInit(init);
  assert.equal(prepared.init, init);
  assert.equal(prepared.init?.headers, headers);
  assert.equal(prepared.diagnostic?.bodyChanged, false);
  assert.equal(JSON.stringify(headers), before);
  const broken = JSON.stringify({ messages: [{ role: 'user', content: '\ud800' }] });
  const oldHeaders = new Headers({ 'content-length': String(Buffer.byteLength(broken)) });
  const old = { ...init, body: broken, headers: oldHeaders };
  const fixed = prepareModelRequestInit(old);
  assert.equal(fixed.diagnostic?.bodyChanged, true);
  assert.equal(
    new Headers(fixed.init?.headers).get('content-length'),
    String(Buffer.byteLength(String(fixed.init?.body))),
  );
  assert.equal(oldHeaders.get('content-length'), String(Buffer.byteLength(broken)));
  assert.equal(JSON.parse(String(fixed.init?.body)).messages[0].content, '�');
});

test('真实SDK流内json_parse_error即使没有HTTP错误状态，仍准确分类、保留编号且不重试', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(
      'event: error\ndata: ' +
        JSON.stringify({
          error: {
            message:
              'JSON syntax error: messages[1].content: unexpected end of hex escape PRIVATE_BODY',
            type: 'invalid_request_error',
            code: 'json_parse_error',
          },
        }) +
        '\n\n',
      { headers: { 'content-type': 'text/event-stream', 'x-request-id': 'stream-json-fixture' } },
    );
  };
  try {
    for (const wrapped of [false, true]) {
      await assert.rejects(
        observeModelRequest(
          'generation',
          async () => {
            try {
              return await createDeepModel(config).invoke('offline fixture');
            } catch (error) {
              observeModelProviderFailure(new Error('framework wrapper'));
              if (wrapped) throw new RunExecutionError('MODEL_REQUEST_FAILED', { stage: 'model' });
              throw error;
            }
          },
          async () => {},
        ),
        (error) => {
          const report = diagnoseRunFailure(
            new RunExecutionError('MODEL_REQUEST_FAILED', { stage: 'model' }, error),
          );
          assert.equal(report.failure.code, 'MODEL_REQUEST_ENCODING_FAILED');
          assert.equal(report.failure.statusCode, undefined);
          assert.equal(report.diagnostics.gatewayCode, 'json_parse_error');
          assert.equal(report.diagnostics.gatewayRequestId, 'stream-json-fixture');
          assert.equal(report.diagnostics.gatewayStatusMissing, true);
          assert.equal(report.diagnostics.modelResponseStatus, 200);
          assert.equal(modelRetryPlan(error, 0), undefined);
          assert.ok(!JSON.stringify(report).includes('PRIVATE_BODY'));
          return true;
        },
      );
    }
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = original;
  }
});

test('无状态SDK错误不伪造400；普通同字段对象不能冒充可信流错误', () => {
  const error = new APIError(
    undefined,
    { code: 'json_parse_error', message: 'JSON syntax error', type: 'invalid_request_error' },
    undefined,
    new Headers({ 'x-request-id': 'stream-fixture' }),
  );
  const diagnostic = diagnoseGatewayFailure(error);
  assert.equal(diagnostic.gatewayCode, 'json_parse_error');
  assert.equal(diagnostic.gatewayStatusMissing, true);
  assert.deepEqual(
    diagnoseGatewayFailure({
      code: 'json_parse_error',
      error: { code: 'json_parse_error', message: 'JSON syntax error' },
    }),
    {},
  );
});

test('上游 ValidatorIterator 错误给出固定原因并终止重试', () => {
  const error = new APIError(
    400,
    {
      code: 400,
      type: 'BadRequestError',
      message: "cannot pickle 'pydantic_core._pydantic_core.ValidatorIterator' object PRIVATE_BODY",
    },
    undefined,
    new Headers({ 'x-request-id': 'validator-iterator-fixture' }),
  );
  const diagnostic = diagnoseGatewayFailure(error);
  assert.equal(
    diagnostic.gatewayReason,
    '网关报告上游模型无法复制消息内容迭代器（ValidatorIterator）',
  );
  assert.equal(diagnostic.gatewayRequestId, 'validator-iterator-fixture');
  assert.doesNotMatch(JSON.stringify(diagnostic), /PRIVATE_BODY/);
  assert.equal(modelRetryPlan(error, 0), undefined);
});
