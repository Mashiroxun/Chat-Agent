// 2026-11-24 补充审查（未精细化区域）回归测试。
// 覆盖时间解析 5 条 + 字符串注入 2 条，均为可纯函数实测的缺陷。
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseWhen, applyMeridian, renderReminderText, formatAt } from '../skills/schedule/index.js';
import { fillPlaceholders } from '../skills/keyword-reply/index.js';

// 固定 2026-11-24 10:00 周二
const NOW = new Date(2026, 10, 24, 10, 0, 0).getTime();
const dateOf = (s) => {
  const r = parseWhen(s, { now: NOW });
  assert.equal(r.ok, true, `解析失败：${s} ${r.error || ''}`);
  const d = new Date(r.at);
  return { day: d.getDate(), h: d.getHours(), m: d.getMinutes(), full: formatAt(r.at, NOW) };
};

// ── P2：0 点被当成 1~11 点 +12 排到中午 ────────────────────────────────
test('今晚0点 / 晚上0点 / 明晚0点 落在次日零点，不是当天中午', () => {
  for (const s of ['今晚0点', '晚上0点']) {
    const x = dateOf(s);
    assert.equal(x.day, 25, s);
    assert.equal(x.h, 0, s);
  }
  const tomorrow = dateOf('明晚0点');
  assert.equal(tomorrow.day, 26);
  assert.equal(tomorrow.h, 0);
  // 对照：凌晨0点 仍是次日零点
  assert.equal(dateOf('凌晨0点').h, 0);
});

// ── P2：明晚12点 与 今晚12点 撞车 ───────────────────────────────────────
test('明晚12点 = 后天零点，今晚12点 = 明天零点，两者不再撞车', () => {
  const tonight = dateOf('今晚12点');
  const tomorrow = dateOf('明晚12点');
  assert.equal(tonight.day, 25);
  assert.equal(tonight.h, 0);
  assert.equal(tomorrow.day, 26);
  assert.equal(tomorrow.h, 0);
  assert.equal(dateOf('后天晚上12点').day, 27);
});

// ── P2：非闰年 2 月 29 日静默溢出到 3 月 1 日 ────────────────────────────
test('非闰年的 2月29日 明确报错，闰年仍正确', () => {
  const bad = parseWhen('2月29日 10:00', { now: NOW });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /不存在|闰年/);
  const N2024 = new Date(2024, 0, 1, 10, 0, 0).getTime();
  const ok = parseWhen('2月29日 10:00', { now: N2024 });
  assert.equal(ok.ok, true);
  const d = new Date(ok.at);
  assert.equal(d.getMonth(), 1);
  assert.equal(d.getDate(), 29);
  // 完整日期同样校验
  assert.equal(parseWhen('2027-02-29 10:00', { now: NOW }).ok, false);
  assert.equal(parseWhen('2028-02-29 10:00', { now: NOW }).ok, true);
});

// ── P3：24点被拒后落到 19:00 ────────────────────────────────────────────
test('今晚24点 / 晚上24点 落在次日零点', () => {
  for (const s of ['今晚24点', '晚上24点']) {
    const x = dateOf(s);
    assert.equal(x.day, 25, s);
    assert.equal(x.h, 0, s);
  }
});

// ── P3：中午1点被夹到 12:00 ─────────────────────────────────────────────
test('中午1点 = 13:00；中午12点仍为 12:00', () => {
  assert.equal(dateOf('中午1点').h, 13);
  assert.equal(dateOf('中午12点').h, 12);
  assert.deepEqual(applyMeridian(1, 0, '中午1点', 'pm', false), { h: 13, m: 0 });
});

// ── P2：{nick} 替换把昵称里的 $ 当替换模式 ────────────────────────────────
test('关键词回复：昵称含 $ 特殊序列时按字面量插入', () => {
  const tpl = '{nick}，你好，欢迎 {nick}';
  assert.equal(fillPlaceholders(tpl, "$'"), "$'，你好，欢迎 $'");
  assert.equal(fillPlaceholders(tpl, '$&'), '$&，你好，欢迎 $&');
  assert.equal(fillPlaceholders(tpl, '$`'), '$`，你好，欢迎 $`');
  assert.equal(fillPlaceholders(tpl, '$$'), '$$，你好，欢迎 $$');
  assert.equal(fillPlaceholders(tpl, ''), '你，你好，欢迎 你');
});

// ── P2：提醒文案标题 / 备注的 $ 注入与占位符二次展开 ──────────────────────
test('提醒文案：标题含 $ 或占位符字面量时保持原样', () => {
  const item = { title: '开会$&', note: '带备注', at: NOW };
  assert.equal(renderReminderText(item, '{title}{note}'), '开会$&（带备注）');
  const item2 = { title: "开会$'", note: '带备注', at: NOW };
  assert.equal(renderReminderText(item2, '{title}{note}'), "开会$'（带备注）");
  // 标题里含 {note} 字面量不能被二次展开
  const item3 = { title: '讨论{note}的事', note: '备注X', at: NOW };
  assert.equal(renderReminderText(item3, '{title}'), '讨论{note}的事');
  // 正常模板仍能正确填充
  assert.match(renderReminderText({ title: '开会', at: NOW }, '{title}{time}'), /^开会11月24日/);
});
