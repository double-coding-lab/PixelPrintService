import './helpers/projectFixture';
import assert from 'node:assert/strict';
import test from 'node:test';
import { HumanMessage } from '@langchain/core/messages';
import { createDeepModel } from '../src/functions/d2c/run/agent/model';
import { observeModelRequest } from '../src/functions/d2c/run/agent/modelActivity';
import {
  reserveRuleReview,
  RuleReviewLimit,
  type ReviewBudget,
} from '../src/functions/d2c/run/agent/ruleReviewBudget';

for (const observed of [false, true]) {
  test(`模型出站限制仅用于补审，并行首次扫描沿用原值，事件订阅 ${observed}`, async (t) => {
    const requests = new Map<string, Record<string, unknown>>();
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      requests.set(body.messages[0].content, body);
      return Response.json({
        id: 'review',
        choices: [
          { index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' },
        ],
      });
    });
    const model = createDeepModel({
      baseURL: 'https://example.invalid/v1',
      name: 'test-model',
      apiKey: 'offline',
      contextBudgetTokens: 64000,
      reasoningPolicy: 'provider-default',
    });
    model.streaming = false;
    const budget: ReviewBudget = { inputs: [], tokens: 0 };
    const reviewRequest = reserveRuleReview(budget, 100, 'geometry', []);
    const [response] = await Promise.all([
      observeModelRequest(
        'rule_scan',
        () => model.invoke([new HumanMessage('review')]),
        observed ? async () => {} : undefined,
        undefined,
        undefined,
        { reviewRequest },
      ),
      model.invoke([new HumanMessage('initial')]),
    ]);
    reviewRequest.settle(response);
    assert.equal(requests.size, 2);
    assert.equal(requests.get('review')?.max_tokens, 8192);
    assert.equal(requests.get('initial')?.max_tokens, undefined);
    assert.throws(() => reserveRuleReview(budget, 100, 'geometry', []), RuleReviewLimit);
  });
}

test('补审未收到用量时仍保留预算，同一请求不可二次出站', () => {
  const budget: ReviewBudget = { inputs: [], tokens: 0 };
  const first = reserveRuleReview(budget, 20000, 'one', []);
  first.beforeSend({});
  assert.throws(() => first.beforeSend({}), RuleReviewLimit);
  assert.throws(() => reserveRuleReview(budget, 20000, 'two', []), RuleReviewLimit);
  assert.equal(budget.tokens, 28192);
});
