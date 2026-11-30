// 2026-11-23 回归：round-robin 并发取号必须真正轮流，不能全部挤到同一个账号。
import { test } from 'node:test';
import assert from 'node:assert/strict';

const mod = await import('../plugins/account-pool/index.js');

mod.setup({
  config: () => ({
    strategy: 'round-robin',
    cooldownMs: 60000,
    accounts: [
      { id: 'a', name: 'A', baseUrl: 'https://a.invalid/v1', key: 'ka', model: 'm', enabled: true },
      { id: 'b', name: 'B', baseUrl: 'https://b.invalid/v1', key: 'kb', model: 'm', enabled: true }
    ]
  }),
  log: () => {}
});

test('pickAccount round-robin：连续多次取号在账号间轮流', () => {
  mod.resetStats();
  const picked = Array.from({ length: 6 }, () => mod.pickAccount()?.id);
  // 前两次必须不同；整体不能出现 6 次全同一个
  assert.notEqual(picked[0], picked[1], `并发取号应轮流，实际 ${picked.join(',')}`);
  assert.equal(new Set(picked.slice(0, 2)).size, 2);
  assert.ok(new Set(picked).size >= 2);
});

test('recordLatency 不推进 lastUsed（跨毫秒也不改变轮转顺序）', async () => {
  mod.resetStats();
  const first = mod.pickAccount();
  const second = mod.pickAccount();
  assert.notEqual(first.id, second.id);
  const before = mod.snapshot().accounts.find((a) => a.id === first.id).lastUsed;
  // 让真实时间跨过 1ms —— 旧实现会把 lastUsed 推到 now，另一个账号反而更"旧"，
  // 下一轮继续选 second（同一账号连庄）。这是全量并发跑时偶发失败的真实成因。
  await new Promise((r) => setTimeout(r, 10));
  mod.recordLatency(first.id, 100);
  const after = mod.snapshot().accounts.find((a) => a.id === first.id).lastUsed;
  assert.equal(after, before, '延迟上报不能改 used 时间戳');
  assert.equal(mod.pickAccount().id, first.id, 'a → b 之后必须回到 a');
});

test('recordLatency 不会把占位时间戳倒推回去（同一毫秒内）', () => {
  mod.resetStats();
  const first = mod.pickAccount();
  const second = mod.pickAccount();
  assert.notEqual(first.id, second.id);
  mod.recordLatency(first.id, 100);
  // 第三次应轮回到 first（recordLatency 不能把占位时间戳倒推或推进）
  const third = mod.pickAccount();
  assert.notEqual(third.id, second.id);
  assert.equal(third.id, first.id, 'a → b → a，轮转顺序不能乱');
});
