// 回归测试：空正文升额重试的 usage 合并（2026-11-18 修，P2）
//
// 推理模型把 max_tokens 全花在 thinking 上、正文为空时，会升额度再请求一次。
// 第一次请求是真实计费的，原实现 `return r2` 把它整份丢掉 → 用量页 / 账本 /
// 遥测系统性偏低，而 onAttempt 已经按两次扣过预算。
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { mergeUsage } = await import('../src/llm.js');

test('两次请求的 usage 相加（含 cached）', () => {
  const first = { prompt_tokens: 100, completion_tokens: 4000, total_tokens: 4100, prompt_tokens_details: { cached_tokens: 60 } };
  const second = { prompt_tokens: 200, completion_tokens: 50, total_tokens: 250, prompt_tokens_details: { cached_tokens: 40 } };
  assert.deepEqual(mergeUsage(first, second), {
    prompt_tokens: 300,
    completion_tokens: 4050,
    total_tokens: 4350,
    prompt_tokens_details: { cached_tokens: 100 }
  });
});

test('只有一侧有 usage：直接返回那一侧，不丢账', () => {
  const u = { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 };
  assert.deepEqual(mergeUsage(u, null), u);
  assert.deepEqual(mergeUsage(null, u), u);
  assert.equal(mergeUsage(null, null), null);
});

test('两侧都没有 cached 时不要凭空造 prompt_tokens_details', () => {
  const merged = mergeUsage(
    { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 }
  );
  assert.equal(merged.total_tokens, 9);
  assert.equal('prompt_tokens_details' in merged, false);
});
