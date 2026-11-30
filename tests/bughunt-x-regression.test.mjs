// 2026-11-27 BUGHUNT-X1~X4 真实 bug 回归测试。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { looksLikeLeak } from '../src/reply-confirm.js';
import { parseOffset, parseDay } from '../skills/schedule/index.js';

const read = (p) => fs.readFileSync(p, 'utf8');

// ── X2 定时提醒 ────────────────────────────────────────────────────────
test('X2-1：一个半小时 = 90 分钟，不再当半小时', () => {
  assert.equal(parseOffset('一个半小时后'), 90 * 60000);
  assert.equal(parseOffset('两个半小时后'), 150 * 60000);
  assert.equal(parseOffset('半小时后'), 30 * 60000);
});

test('X2-2：一周后 = 7 天，不再排到今天', () => {
  const now = new Date('2026-11-27T10:00:00');
  const r = parseDay('一周后', now);
  const diff = Math.round((r.date - now) / 86400000);
  assert.equal(diff, 7, `应 7 天后，实际 ${diff}`);
  const r2 = parseDay('两周后', now);
  assert.equal(Math.round((r2.date - now) / 86400000), 14);
});

test('X2-3：重复日程推进前撤销旧 core 提醒，但未触发的不能抢撤', () => {
  const s = read('skills/schedule/index.js');
  const at = s.indexOf('BUGHUNT-X2 BUG-3');
  const seg = s.slice(at, at + 900);
  assert.ok(seg.includes('stillPending && now - dueAt < stale'), '核心还没发时要跳过，不能把这一次吞掉');
  assert.ok(seg.includes('reminders.cancel(prevCoreIdOld)'), '已发/超时的旧提醒仍须撤销');
});

// ── X3 回复兜底 ────────────────────────────────────────────────────────
test('X3-1：正常问句/配置说明不再被误判成泄露，真 Key 仍拦', () => {
  assert.equal(looksLikeLeak('你是QQ群机器人吗'), false, '正常问句不得误伤');
  assert.equal(looksLikeLeak('apiKey: 填你的密钥'), false, '占位说明不得误伤');
  assert.equal(looksLikeLeak('apiKey: 123456'), true, '短真 Key 仍须拦');
  assert.equal(looksLikeLeak('key 是 sk-abcdefghijklmnopqrstuvwx'), true);
});

test('X3-2：nudgeTurn 恢复轮级复位，且 nudge 延续轮跳过一次', () => {
  const s = read('src/orchestrator.js');
  assert.ok(s.includes('session.nudgePendingNextRound'), '须有延续轮标记');
  assert.ok(s.includes('else session.nudgeTurn = false;'), '须轮级复位');
});

// ── X1 遥测 ────────────────────────────────────────────────────────────
test('X1-1：installId 写盘失败返回 null，且不带上报', () => {
  const t = read('src/telemetry.js');
  const seg = t.slice(t.indexOf('BUGHUNT-X1 BUG-1'), t.indexOf('BUGHUNT-X1 BUG-1') + 300);
  assert.ok(seg.includes('return null'), '写盘失败须返回 null');
  assert.ok(/跳过上报|本次跳过/.test(seg), '须写日志');
  assert.ok(t.includes('if (!id) return false;'), 'report 须跳过');
});

// ── X4 外链与窗口 ──────────────────────────────────────────────────────
test('X4-1：openExternal 的 Promise 被 catch，不污染崩溃现场', () => {
  const m = read('electron/main.js');
  assert.equal((m.match(/Promise\.resolve\(shell\.openExternal\(r\.url\)\)\.catch/g) || []).length, 2,
    '两处外链调用都须 catch');
});

test('X4-2：子框架导航守卫补上，iframe 不能绕过外链白名单', () => {
  const m = read('electron/main.js');
  assert.equal((m.match(/will-frame-navigate/g) || []).length >= 2, true, '主窗口与 widget 都须拦');
});

test('X4-3：窗口 maximized 不再把字符串 false 当 true', () => {
  const w = read('electron/window-state.js');
  const seg = w.slice(w.indexOf('BUGHUNT-X4 BUG-4'), w.indexOf('BUGHUNT-X4 BUG-4') + 250);
  assert.ok(seg.includes("maxRaw === 'true'"), '须严格解析字符串');
  assert.ok(!seg.includes('!!raw.maximized'), '不得再用 !!');
});

test('X4-4：看门狗终态框不再假装有自动关闭', () => {
  const m = read('electron/main.js');
  const seg = m.slice(m.indexOf('function giveUpWatchdog'), m.indexOf('function giveUpWatchdog') + 1600);
  assert.ok(!seg.includes('autoCloseMs:'), '不得再设无效的自动关闭');
});
