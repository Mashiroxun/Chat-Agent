// 2026-11-27 BUGHUNT-D2 DST-1：最近 N 天起点不能用固定 86400000。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { resolveRange } from '../src/usage-stats.js';

// resolveRange 用 Date.now() 作基准，测试按"期望日历日"独立计算，
// 不依赖被测函数的实现（也不传参，因为函数只接受 range 一个参数）。
const expectStart = (n) => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (n - 1));   // 与被测实现同语义，但不共用代码路径
  return d;
};

test('resolveRange：days 模式起点是 N-1 天前的本地 0 点（7 个完整日历日）', () => {
  const w = resolveRange('7');
  assert.equal(w.mode, 'days');
  assert.equal(w.label, '最近 7 天');
  assert.ok(Math.abs(Date.now() - w.end) < 5000, 'end 应接近当前时刻');
  const start = new Date(w.start);
  const exp = expectStart(7);
  assert.equal(start.getHours(), 0, '起点须是 0 点');
  assert.equal(start.getFullYear(), exp.getFullYear());
  assert.equal(start.getMonth(), exp.getMonth());
  assert.equal(start.getDate(), exp.getDate(), '起点应是 6 天前的日历日');
});

test('resolveRange：days 模式起点用日历日推进（夏令时安全，不减固定毫秒）', () => {
  // 源码层面锁定：不得再用 -(n-1)*24*60*60*1000
  const src = fs.readFileSync('src/usage-stats.js', 'utf8');
  const from = src.indexOf('function resolveRange');
  const seg = src.slice(from, src.indexOf('export function dayKeyOf', from));
  assert.match(seg, /setDate\(d\.getDate\(\) - \(n - 1\)\)/, '须用 setDate 推进日历日');
  assert.doesNotMatch(seg, /\(n - 1\) \* 24 \* 60 \* 60 \* 1000/, '不得用固定毫秒数');
});

test('resolveRange：边界值 1 / 30 天起点正确', () => {
  for (const [n, label] of [[1, '最近 1 天'], [30, '最近 30 天']]) {
    const w = resolveRange(String(n));
    const start = new Date(w.start);
    const exp = expectStart(n);
    assert.equal(w.label, label);
    assert.equal(start.getHours(), 0);
    assert.equal(start.getDate(), exp.getDate(), `${n} 天窗口起点日历日应正确`);
    assert.equal(start.getMonth(), exp.getMonth());
  }
});
