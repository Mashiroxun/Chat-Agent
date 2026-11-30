// 2026-11-27：时钟安全基石 src/elapsed.js 的完整行为测试。
// 直接 import 真实函数、断言输入输出，不依赖源码字符串。
// 每个用例标注它守住的语义，便于将来回归时定位。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { elapsedSince, withinWindow, expiredSince, expiredSinceFile } from '../src/elapsed.js';

const NOW = 1_000_000;

// ── elapsedSince ───────────────────────────────────────────────────────
test('elapsedSince：正常时间差逐字节等价于减法', () => {
  assert.equal(elapsedSince(NOW - 1234, NOW), 1234);
  assert.equal(elapsedSince(NOW, NOW), 0, '同一时刻差值为 0');
});

test('elapsedSince：未来时间戳返回 Infinity（时钟回拨/备份恢复）', () => {
  assert.equal(elapsedSince(NOW + 1, NOW), Infinity);
  assert.equal(elapsedSince(NOW + 3_600_000, NOW), Infinity);
});

test('elapsedSince：非法输入不抛错、返回 Infinity（容错工具自身不能打挂调用方）', () => {
  for (const bad of [NaN, Infinity, -Infinity, undefined, 'not-a-number', Symbol('x'), {}, () => {}]) {
    assert.equal(elapsedSince(bad, NOW), Infinity, `${String(bad)} 应返回 Infinity`);
  }
});

test('elapsedSince：默认 now 用 Date.now()，不显式传也能工作', () => {
  const before = Date.now();
  const d = elapsedSince(before - 50);
  assert.ok(d >= 0 && d < 5000, `默认 now 下应得到小正数，实际 ${d}`);
});

// ── withinWindow ────────────────────────────────────────────────────────
test('withinWindow：窗口内为 true、边界与超窗为 false（左闭右开）', () => {
  assert.equal(withinWindow(NOW - 100, 500, NOW), true);
  assert.equal(withinWindow(NOW - 499, 500, NOW), true, '窗口内接近上界仍 true');
  assert.equal(withinWindow(NOW - 500, 500, NOW), false, '恰好到上界视为已出窗');
  assert.equal(withinWindow(NOW - 501, 500, NOW), false);
});

test('withinWindow：未来时间戳恒 false —— 这是所有"冷却中"判据防卡死的核心', () => {
  assert.equal(withinWindow(NOW + 1, 5000, NOW), false);
  assert.equal(withinWindow(NOW + 86_400_000, 5000, NOW), false);
});

test('withinWindow：非正/非法窗口一律 false（不会把"永不过期"误判成"永远在窗口"）', () => {
  assert.equal(withinWindow(NOW, 0, NOW), false);
  assert.equal(withinWindow(NOW, -1, NOW), false);
  assert.equal(withinWindow(NOW, NaN, NOW), false);
  assert.equal(withinWindow(NOW, Infinity, NOW), false);
});

// ── expiredSince ────────────────────────────────────────────────────────
test('expiredSince：独立期望值（不拿 withinWindow 自证，避免同源断言）', () => {
  // 期望值由"是否超出窗口"独立推导，不引用被测模块的另一个函数
  const cases = [
    [NOW - 100, 500, false],   // 窗口内 → 未过期
    [NOW - 499, 500, false],
    [NOW - 500, 500, true],    // 恰好到上界 → 已过期（左闭右开）
    [NOW - 1000, 500, true],   // 超窗 → 已过期
    [NOW + 100, 500, true],    // 未来时间戳 → 视为过期
    [NOW, 0, true],            // 非正窗口 → 无条件过期
    [NOW, -1, true]
  ];
  for (const [at, w, expected] of cases) {
    assert.equal(expiredSince(at, w, NOW), expected, `at=${at} w=${w}`);
  }
});

test('expiredSince：未来时间戳判为已过期（宁可重试，不静默卡死）', () => {
  assert.equal(expiredSince(NOW + 1000, 5000, NOW), true);
});

// ── expiredSinceFile ────────────────────────────────────────────────────
test('expiredSinceFile：正常过期判定与 expiredSince 一致', () => {
  assert.equal(expiredSinceFile(NOW - 100, 500, NOW), false);
  assert.equal(expiredSinceFile(NOW - 501, 500, NOW), true);
  assert.equal(expiredSinceFile(NOW - 500, 500, NOW), false, '恰好到上界未超窗');
});

test('expiredSinceFile：轻微超前（<1min）当作刚写入，不误判过期', () => {
  // Windows 上 mtimeMs 常比 Date.now() 超前几秒；严格版会误判、导致每次重拉
  assert.equal(expiredSinceFile(NOW + 1000, 500, NOW), false);
  assert.equal(expiredSinceFile(NOW + 59_000, 500, NOW), false);
});

test('expiredSinceFile：明显超前（>1min）视为时间不可信、判过期', () => {
  assert.equal(expiredSinceFile(NOW + 60_001, 500, NOW), true);
  assert.equal(expiredSinceFile(NOW + 86_400_000, 500, NOW), true);
});

test('expiredSinceFile：非法输入一律判过期（保守：宁可重做，不吃坏缓存）', () => {
  for (const bad of [NaN, Infinity, undefined, 'x', Symbol('s')]) {
    assert.equal(expiredSinceFile(bad, 500, NOW), true, `at=${String(bad)}`);
  }
  assert.equal(expiredSinceFile(NOW, 0, NOW), true, '窗口 0 无条件过期');
  assert.equal(expiredSinceFile(NOW, -1, NOW), true, '负窗口无条件过期');
});

// ── 回归契约：老代码那批"负数差值恒真"的真实场景 ──────────────────────
test('回归：时钟回拨 2 小时后，所有冷却/去重判据都必须放行', () => {
  const skewedNow = NOW - 2 * 3_600_000;  // now 比记录时刻早 2 小时
  const recordAt = NOW;
  assert.equal(withinWindow(recordAt, 30_000, skewedNow), false, '登录退避不应卡死');
  assert.equal(withinWindow(recordAt, 300_000, skewedNow), false, '记忆快照不应卡死');
  assert.equal(expiredSince(recordAt, 24 * 3_600_000, skewedNow), true, '24h 缓存不应永不过期');
});
