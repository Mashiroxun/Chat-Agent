// 2026-11-29 静默失败专项 回归测试（第三批：自查部分）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(p, 'utf8');

// ── UI：非 JSON 响应不得被判成功 ──────────────────────────────────────
test('暂停接口用严格判定（非 JSON 不再当成功）', () => {
  const s = read('ui/app/01-boot.js');
  assert.ok(s.includes("if (r?.ok !== true) throw"), '暂停须严格判 ok===true');
  assert.ok(!s.includes("if (r && r.ok === false) throw new Error(r.error || '服务端未确认')"), '不得再用 === false');
});

test('连接向导密码提交用严格判定', () => {
  const s = read('ui/app/03-connection.js');
  assert.ok(s.includes('if (!r || r.ok !== true) {'), '须严格判定');
});

// ── store：影响"是否回复/是否可见"的状态翻转必须立即落盘 ──────────────
test('markAllRead 立即落盘（否则重启后又变未读、重复回复）', () => {
  const s = read('src/store.js');
  const at = s.indexOf('markAllRead(chatKey) {');
  const seg = s.slice(at, at + 420);
  assert.ok(seg.includes('immediate: true'), '须 immediate');
});

test('clearChat 立即落盘（否则清空后又回来）', () => {
  const s = read('src/store.js');
  const at = s.indexOf('clearChat(chatKey) {');
  const seg = s.slice(at, at + 420);
  assert.ok(seg.includes('immediate: true'), '须 immediate');
});

test('markRecalled 立即落盘（撤回状态不丢）', () => {
  const s = read('src/store.js');
  const at = s.indexOf('markRecalled(chatKey, mid) {');
  const seg = s.slice(at, at + 420);
  assert.ok(seg.includes('immediate: true'), '须 immediate');
});

test('removeByLocalIds / 重试翻回未读 均立即落盘', () => {
  const s = read('src/store.js');
  const seg1 = s.slice(s.indexOf('removeByLocalIds(chatKey'), s.indexOf('removeByLocalIds(chatKey') + 600);
  assert.ok(seg1.includes('immediate: true'), '删除须 immediate');
  assert.equal((s.match(/saveChat\(st, \{ immediate: true \}\)/g) || []).length >= 6, true,
    '至少 6 处状态翻转走立即落盘');
});

// ── 配置保存：价格框不在 DOM 时不得删用户单价 ──────────────────────────
test('保存配置只在价格框存在时同步 modelPrices', () => {
  const s = read('ui/app/08-modals.js');
  assert.ok(s.includes('const priceInEl = $(\'#cfg-price-in\');'), '须检测价格框存在');
  assert.ok(s.includes('if (curModel && priceInEl) {'), '价格同步须有 DOM 前提');
});
