// 2026-12-10：OpenCode Go 的 Claude 必须走原生 Anthropic Messages 端点。
//   OpenAI 兼容端点只会写 cache_write_5m、cache_read 恒 0；原生端点 + system 上的
//   cache_control 才能读到稳定前缀（实测第二次命中 3991/4045 tok）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProtocolRequest } from '../src/api-protocols.js';
import { authHeaders } from '../src/llm.js';

const baseBody = {
  model: 'claude-haiku-5-5',
  messages: [{ role: 'system', content: 'stable system prompt' }, { role: 'user', content: 'hi' }],
  temperature: 0.8,
  tools: [{ type: 'function', function: { name: 'x', description: 'd', parameters: { type: 'object' } } }],
};

test('OpenCode Go Claude：改走 /anthropic/v1/messages，Bearer 鉴权，system 带 cache_control', () => {
  const r = buildProtocolRequest('anthropic', {
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    apiKey: 'sk-test',
    model: 'claude-haiku-5-5',
    openaiBody: baseBody,
    extraHeaders: { authorization: 'Bearer sk-test', 'x-opencode-session': 's1' },
  });
  assert.equal(r.url, 'https://opencode.ai/inference/go/anthropic/v1/messages');
  assert.equal(r.headers.authorization, 'Bearer sk-test');
  assert.equal(r.headers['x-api-key'], undefined, 'OpenCode Go 不能同时发 x-api-key');
  assert.equal(r.headers['x-opencode-session'], 's1');
  assert.ok(Array.isArray(r.body.system), 'system 必须是 content block 数组');
  assert.equal(r.body.system[0].cache_control?.type, 'ephemeral');
  assert.equal(r.body.temperature, undefined, '该模型已弃用 temperature，传了会 400');
  assert.equal(r.body.tools.length, 1);
});

test('普通 Anthropic 端点保持原行为：x-api-key、string system、temperature 保留', () => {
  const r = buildProtocolRequest('anthropic', {
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'sk-test',
    model: 'claude-sonnet-5',
    openaiBody: baseBody,
  });
  assert.equal(r.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(r.headers['x-api-key'], 'sk-test');
  assert.equal(r.headers.authorization, undefined);
  assert.equal(typeof r.body.system, 'string');
  assert.equal(r.body.temperature, 0.8);
});

test('authHeaders：OpenCode Go Anthropic 端点用 Bearer + 稳定会话头', () => {
  const h = authHeaders('sk-test', 'https://opencode.ai/inference/go/anthropic/v1', 'claude-haiku-5-5', 'anthropic', 'group:1');
  assert.equal(h.authorization, 'Bearer sk-test');
  assert.match(h['x-opencode-session'], /^qqagent-/);
  assert.equal(h['user-agent'], 'qq-agent/0.3');
  // 同一 chatKey 派生的会话 ID 必须稳定
  const h2 = authHeaders('sk-test', 'https://opencode.ai/inference/go/anthropic/v1', 'claude-haiku-5-5', 'anthropic', 'group:1');
  assert.equal(h['x-opencode-session'], h2['x-opencode-session']);
  // 非 OpenCode Anthropic 仍然不能带 Bearer
  const plain = authHeaders('sk-test', 'https://api.anthropic.com', 'claude', 'anthropic', 'group:1');
  assert.equal(plain.authorization, undefined);
});
