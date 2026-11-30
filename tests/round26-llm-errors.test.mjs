// 2026-11-23 回归：上下文超长识别覆盖 Anthropic/Google 措辞；本地超时/坏 JSON 也挂中文解释。
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { isContextLengthError } = await import('../src/llm.js');
const { annotateApiError } = await import('../src/error-l10n.js');
const { safeRefererForCrossOrigin } = await import('../src/safe-fetch.js');

test('isContextLengthError：OpenAI / Anthropic / Google 三类措辞都命中', () => {
  assert.equal(isContextLengthError(400, 'This model maximum context length is 128000 tokens'), true);
  assert.equal(isContextLengthError(400, 'prompt is too long: 208310 tokens > 200000 maximum'), true);
  assert.equal(isContextLengthError(413, 'input token count exceeds the maximum number of tokens allowed'), true);
  assert.equal(isContextLengthError(400, '上下文超出模型上限'), true);
  assert.equal(isContextLengthError(500, 'prompt is too long'), false, '500 不是上下文问题');
  assert.equal(isContextLengthError(400, 'invalid api key'), false);
});

test('annotateApiError：本地超时与坏 JSON 也有中文 human 卡片', () => {
  const timeout = new Error('模型请求超时（5000ms）');
  annotateApiError(timeout, { status: 0 });
  assert.equal(timeout.human?.title, '模型响应超时');

  const badJson = new Error('模型 API 返回了无法解析的 JSON：响应不是合法 JSON');
  annotateApiError(badJson, { status: 0 });
  assert.ok(badJson.human?.title, `应命中坏 JSON 规则：${JSON.stringify(badJson.human)}`);
});

test('跨源 Referer：保留 origin+path（防盗链），丢掉 query/hash（签名）', () => {
  assert.equal(
    safeRefererForCrossOrigin('https://www.bilibili.com/video/BV1xx?token=SECRET#t=1'),
    'https://www.bilibili.com/video/BV1xx'
  );
  assert.equal(safeRefererForCrossOrigin('https://www.douyin.com/?modal_id=1'), 'https://www.douyin.com/');
  assert.equal(safeRefererForCrossOrigin('not a url'), '');
});
