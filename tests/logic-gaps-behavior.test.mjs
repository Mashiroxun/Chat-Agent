// 2026-11-27：把"源码文本断言锁逻辑"的高价值目标改为真实行为测试。
// 这些函数都能在 Node 里直接 import 调用，字符串在不代表行为对。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { muteFromTimestamp, isMuteRejection, listMuted, noteMuted, noteUnmuted, isMuted, internals as banInternals } from '../plugins/ban-state/index.js';
import { stickyMemoryText, resetStickyMemoryForTest } from '../src/memory-prompt-cache.js';
import { dayKeyOf } from '../src/usage-stats.js';

// ── ban-state：时长解析（原来只查源码正则）────────────────────────────
test('muteFromTimestamp：未来截止时刻 → 禁言中 + 剩余秒数', () => {
  const now = 1_700_000_000;
  assert.deepEqual(muteFromTimestamp(now + 600, now), { muted: true, remainSec: 600 });
  assert.deepEqual(muteFromTimestamp(now + 1, now), { muted: true, remainSec: 1 });
});

test('muteFromTimestamp：已到期 / 无效值 → 未禁言（含时钟回拨后的过去时刻）', () => {
  const now = 1_700_000_000;
  assert.deepEqual(muteFromTimestamp(now, now), { muted: false, remainSec: 0 });
  assert.deepEqual(muteFromTimestamp(now - 100, now), { muted: false, remainSec: 0 });
  assert.deepEqual(muteFromTimestamp(0, now), { muted: false, remainSec: 0 });
  assert.deepEqual(muteFromTimestamp('abc', now), { muted: false, remainSec: 0 });
});

test('isMuteRejection：只认 result=120 签名，不误杀普通错误', () => {
  assert.equal(isMuteRejection(new Error('OneBot send_group_msg 失败: retcode=100 send group message rejected: result=120 err=""')), true);
  assert.equal(isMuteRejection('send group message rejected: result=120 err=""'), true);
  assert.equal(isMuteRejection(new Error('retcode=100 其它错误')), false);
  assert.equal(isMuteRejection('网络超时'), false);
});

test('禁言状态机：noteMuted/noteUnmuted/isMuted 端到端', () => {
  const key = 'private:logic-test-' + Date.now();
  noteMuted(key, 600);
  assert.equal(isMuted(key), true, '记录后应禁言');
  assert.ok(banInternals && typeof banInternals === 'object', 'internals 应可用');
  noteUnmuted(key);
  assert.equal(isMuted(key), false, '解禁后应立即解除');
});

// ── memory-prompt-cache：记忆段稳定性（TTL 内不变，是新配置的核心契约）──
test('stickyMemoryText：TTL 内用户变化不改变文本（快照冻结）', () => {
  resetStickyMemoryForTest();
  const key = 'group:ttl-behavior';
  const render = (ids) => ids.map((id) => `M(${id})`).join('|');
  const t0 = 1_000_000;
  const first = stickyMemoryText({ chatKey: key, userIds: ['u1'], render, ttlMs: 60_000, now: t0 });
  assert.equal(first, 'M(u1)');
  // TTL 内来了新面孔：文本应保持不变
  const second = stickyMemoryText({ chatKey: key, userIds: ['u1', 'u2'], render, ttlMs: 60_000, now: t0 + 30_000 });
  assert.equal(second, first, 'TTL 内应复用快照，不因新面孔翻转');
  // TTL 到点后重渲染
  const third = stickyMemoryText({ chatKey: key, userIds: ['u1', 'u2'], render, ttlMs: 60_000, now: t0 + 60_001 });
  assert.equal(third, 'M(u1)|M(u2)', 'TTL 到点应刷新');
  resetStickyMemoryForTest();
});

test('stickyMemoryText：注入 now 在未来（时钟回拨）也应视为过期、重渲染', () => {
  resetStickyMemoryForTest();
  const key = 'group:skew-behavior';
  const render = (ids) => ids.map((id) => `M(${id})`).join('|');
  stickyMemoryText({ chatKey: key, userIds: ['u1'], render, ttlMs: 60_000, now: 1_000_000 });
  const skewed = stickyMemoryText({ chatKey: key, userIds: ['u1', 'u2'], render, ttlMs: 60_000, now: 900_000 });
  assert.equal(skewed, 'M(u1)|M(u2)', '时钟回拨时应重新渲染，不卡在旧快照');
  resetStickyMemoryForTest();
});

test('stickyMemoryText：非法参数返回空串，不抛错', () => {
  resetStickyMemoryForTest();
  assert.equal(stickyMemoryText({}), '');
  assert.equal(stickyMemoryText({ chatKey: 'x' }), '');
  assert.equal(stickyMemoryText({ chatKey: 'x', userIds: ['u'], render: null }), '');
});

// ── usage-stats：跨天口径（原来只查源码里 getFullYear 等字符串）────────
test('dayKeyOf：本地时区日边界正确（跨零点 / 补零）', () => {
  const at = (y, m, d, h = 12, min = 0) => new Date(y, m - 1, d, h, min).getTime();
  assert.equal(dayKeyOf(at(2026, 11, 27)), '2026-11-27');
  assert.equal(dayKeyOf(at(2026, 1, 5)), '2026-01-05', '月/日须补零');
  assert.equal(dayKeyOf(at(2026, 12, 31, 23, 59)), '2026-12-31', '23:59 仍属当天');
  assert.equal(dayKeyOf(at(2027, 1, 1, 0, 1)), '2027-01-01', '00:01 已属次日');
});

test('dayKeyOf：无效输入回退到 1970-01-01，不产生 NaN 键', () => {
  assert.equal(dayKeyOf(0), '1970-01-01');
  assert.equal(dayKeyOf(NaN), '1970-01-01');
  assert.equal(dayKeyOf('bad'), '1970-01-01');
});
