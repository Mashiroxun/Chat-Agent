// 2026-12-06：官方价格表的 provider 前缀分支不能走原型链。
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { resolveOfficialPrice, resolveModelPrice } = await import('../src/model-prices.js');

test('openai/__proto__ 与 openai/constructor 不得返回伪 official 条目', () => {
  assert.equal(resolveOfficialPrice('openai/__proto__'), null);
  assert.equal(resolveOfficialPrice('openai/constructor'), null);
  const p = resolveModelPrice('openai/__proto__', { api: { useOfficialPrice: true } });
  assert.equal(p.source, 'unmatched');
  assert.equal(p.in, 0);
  assert.equal(p.out, 0);
});
