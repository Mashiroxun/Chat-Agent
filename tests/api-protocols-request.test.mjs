// 协议请求头（2026-11-19）：多 API 接入时，本地/中转端点常常没有 Key，
// 也可能需要额外路由头（如 OpenCode）。不能把空 Key 写成空 x-api-key /
// x-goog-api-key，也不能把 extraHeaders 只带给 OpenAI 家族。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildProtocolRequest } from '../src/api-protocols.js';
import { authHeaders } from '../src/llm.js';

const body = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };

test('Anthropic：无 Key 不发空 x-api-key，仍带 extraHeaders', () => {
  const r = buildProtocolRequest('anthropic', {
    baseUrl: 'http://127.0.0.1:8080', model: 'm', apiKey: '', openaiBody: body,
    extraHeaders: { 'x-opencode-session': 's1' }
  });
  assert.equal(r.headers['x-api-key'], undefined);
  assert.equal(r.headers['x-opencode-session'], 's1');
  assert.equal(r.headers['anthropic-version'], '2023-06-01');
  assert.equal(r.url, 'http://127.0.0.1:8080/v1/messages');
});

test('Google：无 Key 不发空 x-goog-api-key，仍带 extraHeaders', () => {
  const r = buildProtocolRequest('google', {
    baseUrl: 'http://127.0.0.1:8080', model: 'gemini-x', apiKey: '', openaiBody: body,
    extraHeaders: { 'x-opencode-session': 's1' }
  });
  assert.equal(r.headers['x-goog-api-key'], undefined);
  assert.equal(r.headers['x-opencode-session'], 's1');
  assert.match(r.url, /\/models\/gemini-x:generateContent$/);
});

test('OpenAI 家族：extraHeaders 仍可覆盖/追加', () => {
  const r = buildProtocolRequest('openai', {
    baseUrl: 'http://127.0.0.1:11434/v1', model: 'llava', apiKey: '', openaiBody: body,
    extraHeaders: { 'x-opencode-session': 's1' }
  });
  assert.equal(r.headers.authorization, undefined, '空 Key 不能发 Bearer');
  assert.equal(r.headers['x-opencode-session'], 's1');
  assert.equal(r.url, 'http://127.0.0.1:11434/v1/chat/completions');
});

test('authHeaders：Bearer 只给 OpenAI 家族，Google/Anthropic 不能带', () => {
  assert.equal(authHeaders('sk-test', 'https://generativelanguage.googleapis.com', 'gemini-x', 'google').authorization, undefined);
  assert.equal(authHeaders('sk-test', 'https://api.anthropic.com', 'claude', 'anthropic').authorization, undefined);
  assert.equal(authHeaders('sk-test', 'https://api.deepseek.com/v1', 'deepseek', 'openai').authorization, 'Bearer sk-test');
  assert.equal(authHeaders('sk-test', 'https://api.deepseek.com/v1', 'deepseek', 'openai-responses').authorization, 'Bearer sk-test');
});
