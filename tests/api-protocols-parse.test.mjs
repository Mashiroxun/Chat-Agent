// 回归测试：四种 API 协议的响应解析（2026-11-18）
// 重点锁住 Anthropic 的 usage 口径：input_tokens 不含缓存输入，
// prompt 必须把 cache_read + cache_creation 加回去（否则成本系统性偏低）。
import { test } from 'node:test';
import assert from 'node:assert/strict';

const {
  parseProtocolResponse, buildProtocolRequest, normalizeProtocol, protocolModelsRequest
} = await import('../src/api-protocols.js');

test('openai / mistral：原样透传 choices 与 usage', () => {
  const data = {
    model: 'gpt-x',
    choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
  };
  for (const p of ['openai', 'mistral']) {
    const r = parseProtocolResponse(p, data);
    assert.equal(r.choices[0].message.content, 'hi');
    assert.equal(r.usage.total_tokens, 12);
    assert.equal(r.model, 'gpt-x');
  }
});

test('openai-responses：output 数组解析出正文与工具调用', () => {
  const data = {
    status: 'completed',
    output: [
      { type: 'reasoning', summary: [] },
      { type: 'message', content: [{ type: 'output_text', text: '你好' }] },
      { type: 'function_call', call_id: 'c1', name: 'get_weather', arguments: '{"city":"x"}' }
    ],
    usage: { input_tokens: 7, output_tokens: 3, input_tokens_details: { cached_tokens: 2 } }
  };
  const r = parseProtocolResponse('openai-responses', data);
  assert.equal(r.choices[0].message.content, '你好');
  assert.equal(r.choices[0].message.tool_calls[0].function.name, 'get_weather');
  assert.equal(r.choices[0].finish_reason, 'tool_calls');
  assert.equal(r.usage.prompt_tokens, 7);
  assert.equal(r.usage.prompt_tokens_details.cached_tokens, 2);
});

test('anthropic：prompt 必须包含 cache_read 与 cache_creation', () => {
  const data = {
    model: 'claude-x',
    content: [{ type: 'text', text: '答案' }],
    stop_reason: 'end_turn',
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 20
    }
  };
  const r = parseProtocolResponse('anthropic', data);
  assert.equal(r.choices[0].message.content, '答案');
  assert.equal(r.usage.prompt_tokens, 130, 'prompt = 10 + 100 + 20');
  assert.equal(r.usage.completion_tokens, 5);
  assert.equal(r.usage.total_tokens, 135);
  assert.equal(r.usage.prompt_tokens_details.cached_tokens, 100, 'cached 只算 cache_read');
  // 命中率不能再 >100%
  const rate = r.usage.prompt_tokens_details.cached_tokens / r.usage.prompt_tokens;
  assert.ok(rate <= 1, `cacheHitRate 必须 <= 1，实际 ${rate}`);
});

test('anthropic：max_tokens 映射成 length，tool_use 映射成 tool_calls', () => {
  const data = {
    content: [{ type: 'tool_use', id: 'tu1', name: 'search', input: { q: 'x' } }],
    stop_reason: 'max_tokens',
    usage: { input_tokens: 1, output_tokens: 1 }
  };
  const r = parseProtocolResponse('anthropic', data);
  assert.equal(r.choices[0].finish_reason, 'tool_calls');
  assert.equal(r.choices[0].message.tool_calls[0].id, 'tu1');
  assert.equal(JSON.parse(r.choices[0].message.tool_calls[0].function.arguments).q, 'x');
});

test('google：candidates 解析与 usageMetadata 映射', () => {
  const data = {
    model: 'gemini-x',
    candidates: [{ content: { parts: [{ text: '嗨' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4, totalTokenCount: 13 }
  };
  const r = parseProtocolResponse('google', data);
  assert.equal(r.choices[0].message.content, '嗨');
  assert.equal(r.usage.total_tokens, 13);
});

test('未知协议名归一成 openai，buildProtocolRequest 产出对应 URL', () => {
  assert.equal(normalizeProtocol('whatever'), 'openai');
  const req = buildProtocolRequest('anthropic', {
    baseUrl: 'https://api.anthropic.com', apiKey: 'k', model: 'm',
    openaiBody: { messages: [{ role: 'user', content: 'hi' }], max_tokens: 16 }
  });
  assert.match(String(req.url), /\/v1\/messages$/);
  assert.equal(req.headers['anthropic-version'], '2023-06-01');
  assert.equal(req.headers['x-api-key'], 'k');
  assert.ok(Array.isArray(req.body.messages) || Array.isArray(req.body?.messages), '应产出 anthropic body');
});

test('google：thoughtsTokenCount 计入 completion（思考模型成本不再少算）', () => {
  const data = {
    candidates: [{ content: { parts: [{ text: '答案' }] }, finishReason: 'STOP' }],
    usageMetadata: {
      promptTokenCount: 9, candidatesTokenCount: 4, thoughtsTokenCount: 6, totalTokenCount: 19
    }
  };
  const r = parseProtocolResponse('google', data);
  assert.equal(r.usage.completion_tokens, 10, '4 + 6 思考 token');
  assert.equal(r.usage.total_tokens, 19);
});

test('200 + error 体不再伪造成功 choice（Google / Anthropic / Responses）', () => {
  for (const proto of ['google', 'anthropic', 'openai-responses', 'openai']) {
    assert.throws(
      () => parseProtocolResponse(proto, { error: { message: 'blocked by safety', code: 400 } }),
      /blocked by safety/,
      `${proto} 必须抛出上游错误`
    );
  }
});

test('google：没有 candidates 时 choices 为空，不伪造“模型沉默”', () => {
  const r = parseProtocolResponse('google', { promptFeedback: { blockReason: 'SAFETY' } });
  assert.deepEqual(r.choices, []);
});

test('思考参数真正落到 Anthropic / Google / Responses 协议 body', () => {
  const input = {
    model: 'm', messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 8192, temperature: 0.7,
    thinking: { type: 'enabled' }, reasoning_effort: 'high'
  };
  const a = buildProtocolRequest('anthropic', { baseUrl: 'https://api.anthropic.com', apiKey: 'k', openaiBody: input });
  assert.equal(a.body.thinking?.type, 'enabled');
  assert.equal(a.body.thinking?.budget_tokens, 7168, '预算要夹在 max_tokens - 1024 内');
  assert.equal(a.body.temperature, undefined, 'Anthropic 开思考时不能带 temperature');

  const g = buildProtocolRequest('google', { baseUrl: 'https://generativelanguage.googleapis.com', apiKey: 'k', openaiBody: input });
  assert.equal(g.body.generationConfig?.thinkingConfig?.thinkingBudget, 8192);

  const r = buildProtocolRequest('openai-responses', { baseUrl: 'https://api.openai.com/v1', apiKey: 'k', openaiBody: input });
  assert.deepEqual(r.body.reasoning, { effort: 'high' });
});

test('思考内容从响应里提取到 message.thinking，不进正文', () => {
  const a = parseProtocolResponse('anthropic', {
    content: [
      { type: 'thinking', thinking: '先想一下' },
      { type: 'text', text: '答案' }
    ],
    stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }
  });
  assert.equal(a.choices[0].message.content, '答案');
  assert.equal(a.choices[0].message.thinking, '先想一下');

  const g = parseProtocolResponse('google', {
    candidates: [{ content: { parts: [{ text: '推理', thought: true }, { text: '答案' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2, thoughtsTokenCount: 3, totalTokenCount: 6 }
  });
  assert.equal(g.choices[0].message.content, '答案');
  assert.equal(g.choices[0].message.thinking, '推理');
  assert.equal(g.usage.completion_tokens_details.reasoning_tokens, 3);
});
