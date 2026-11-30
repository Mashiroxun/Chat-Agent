// 2026-11-27：LLM 重试决策的行为测试。
// 原来 tests/round10/round21 用源码文本断言锁"401/402/403 排在 502 之前"这类
// 顺序——顺序对不代表决策对。这里直接调用纯函数，逐条断言决策结果。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isRetryableError } from '../src/llm.js';

const E = (msg, props = {}) => Object.assign(new Error(msg), props);

test('isRetryableError：明确的客户端错误不重试（含欠费/鉴权/配置错误）', () => {
  for (const msg of [
    'HTTP 400 Bad Request', 'HTTP 401 Unauthorized', 'HTTP 402 Payment Required',
    'HTTP 403 Forbidden', 'HTTP 404 Not Found', 'HTTP 405', 'HTTP 409', 'HTTP 413', 'HTTP 422',
    'unauthorized', 'forbidden', 'invalid api key', 'incorrect api key',
    'Invalid URL', 'Failed to parse URL'
  ]) {
    assert.equal(isRetryableError(E(msg)), false, `不应重试：${msg}`);
  }
});

test('isRetryableError：5xx / 408 / 429 可重试', () => {
  for (const msg of [
    'HTTP 500 Internal Server Error', 'HTTP 502 Bad Gateway', 'HTTP 503', 'HTTP 504',
    'HTTP 408 Request Timeout', 'HTTP 429 Too Many Requests',
    'rate limit exceeded', '限流', 'too many requests', 'quota exceeded'
  ]) {
    assert.equal(isRetryableError(E(msg)), true, `应重试：${msg}`);
  }
});

test('isRetryableError：403 不被后面的 502 规则误判（顺序相关的真实回归）', () => {
  // 曾有审查怀疑 /502|网关/ 排在 403 之后会把 403 判可重试 —— 实测钉死
  assert.equal(isRetryableError(E('HTTP 403 Forbidden gateway')), false, '403+网关字样仍不重试');
  assert.equal(isRetryableError(E('HTTP 502 Bad Gateway')), true, '502 仍可重试');
});

test('isRetryableError：noRetry 标记与主动中止优先于所有关键词', () => {
  assert.equal(isRetryableError(E('HTTP 500', { noRetry: true })), false, 'noRetry 优先');
  for (const msg of ['aborted', '已取消', 'cancel', '中止']) {
    assert.equal(isRetryableError(E(msg)), false, `中止不重试：${msg}`);
  }
});

test('isRetryableError：网络层与超时故障可重试', () => {
  for (const msg of [
    'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN',
    'socket hang up', 'fetch failed', 'network error', '超时', 'timeout',
    '模型请求失败: ECONNRESET'
  ]) {
    assert.equal(isRetryableError(E(msg)), true, `应重试：${msg}`);
  }
});

test('isRetryableError：未知错误默认不重试（保守，避免白烧额度）', () => {
  assert.equal(isRetryableError(E('some random failure')), false);
  assert.equal(isRetryableError(''), false);
  assert.equal(isRetryableError(undefined), false);
});
