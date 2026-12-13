// 2026-12-04 LLM 链路回归：
//   ① 200 + 错误信封的 status 要参与可重试判定
//   ② Responses 协议 max_output_tokens 必须优先报 length，截断参数不能洗成合法 JSON
//   ③ 已发出请求的超时仍不重试，但要标 degradable 进降级记忆
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const { isRetryableError } = await import('../src/llm.js');
const { parseProtocolResponse } = await import('../src/api-protocols.js');

test('结构化 5xx/429 走重试，4xx 不走；noRetry 仍然优先', () => {
  const mk = (status, message = '') => Object.assign(new Error(message), { status });
  assert.equal(isRetryableError(mk(503, 'The model is overloaded. Please try again later.')), true);
  assert.equal(isRetryableError(mk(429, 'slow down')), true);
  assert.equal(isRetryableError(mk(408, 'timeout')), true);
  assert.equal(isRetryableError(mk(400, 'bad request')), false);
  assert.equal(isRetryableError(mk(401, 'unauthorized')), false);
  assert.equal(isRetryableError(Object.assign(mk(503), { noRetry: true })), false);
  assert.equal(isRetryableError(new Error('Anthropic overloaded_error')), true);
});

test('Responses：max_output_tokens 截断优先报 length，坏参数不被包装成合法 JSON', () => {
  const truncated = {
    status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' },
    output: [{
      type: 'function_call',
      call_id: 'c1',
      name: 'send_message',
      arguments: '{"messages":[{"text":"hi'
    }],
    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 }
  };
  const r = parseProtocolResponse('openai-responses', truncated);
  assert.equal(r.choices[0].finish_reason, 'length');
  const args = r.choices[0].message.tool_calls[0].function.arguments;
  assert.throws(() => JSON.parse(args), '截断参数不能被洗成 {value:...}');
});

test('Responses：正常 function_call 仍是 tool_calls 且参数可解析', () => {
  const ok = {
    status: 'completed',
    output: [{
      type: 'function_call',
      call_id: 'c2',
      name: 'send_message',
      arguments: '{"messages":[{"text":"hi"}]}'
    }],
    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 }
  };
  const r = parseProtocolResponse('openai-responses', ok);
  assert.equal(r.choices[0].finish_reason, 'tool_calls');
  assert.deepEqual(JSON.parse(r.choices[0].message.tool_calls[0].function.arguments), { messages: [{ text: 'hi' }] });
});

test('降级记忆接线：post-send 超时/解析失败都标 degradable', () => {
  const src = fs.readFileSync(new URL('../src/llm.js', import.meta.url), 'utf8');
  assert.match(src, /e\.degradable = requestSent/, '超时路径要标 degradable');
  assert.match(src, /parseFail\.degradable = true/, '解析失败路径要标 degradable');
  assert.match(src, /lastError\.degradable === true \|\| isRetryableError\(lastError\)/, '降级记忆要识别 degradable');
});
