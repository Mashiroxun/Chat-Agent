// 2026-11-28：重复日程到点时，tick 不能抢在核心提醒循环之前撤销未触发的旧提醒。
//
// 核心提醒循环每 20s 轮询一次，schedule tick 每 30s 一次，谁先跑不确定。
// 旧实现 `now >= nextAt` 就无条件 cancel(coreReminderId)：tick 先跑时那条提醒
// 还没发出去就被删掉，nextAt 也推进了 —— 这一次提醒永久丢失，且没有任何日志。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-schedule-tick-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

const schedule = await import(pathToFileURL(path.join(APP, 'skills/schedule/index.js')).href);

const SCHEDULE_FILE = path.join(TMP, 'skills', 'schedule', 'schedules.json');

function writeSchedules(items) {
  fs.mkdirSync(path.dirname(SCHEDULE_FILE), { recursive: true });
  fs.writeFileSync(SCHEDULE_FILE, JSON.stringify({ items }, null, 1), 'utf8');
}
function readSchedules() {
  return JSON.parse(fs.readFileSync(SCHEDULE_FILE, 'utf8'));
}

function makeReminders() {
  const map = new Map();
  let seq = 0;
  return {
    map,
    add(entry) {
      const id = `r${++seq}`;
      map.set(id, { id, fired: false, ...entry });
      return { id };
    },
    cancel(id) { return map.delete(id); },
    pending() { return [...map.values()].filter((r) => !r.fired); },
    markFired(id) { const r = map.get(id); if (r) r.fired = true; }
  };
}

after(() => {
  try { schedule.deactivate(); } catch { /* ignore */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('到点时旧提醒还没发：tick 不撤销、不推进，等核心发完再推进', async () => {
  const now = Date.now();
  const reminders = makeReminders();
  const item = {
    id: 's_pending', title: '每天', chatKey: 'group:1', at: now - 60_000,
    enabled: true, repeat: { type: 'daily' }, coreReminderId: 'core_old', createdBy: ''
  };
  writeSchedules([item]);
  // 旧提醒到点但核心循环还没轮到它（仍在 pending）
  reminders.map.set('core_old', { id: 'core_old', chatKey: 'group:1', dueAt: now - 60_000, fired: false });

  const r1 = await schedule.tick({ now, reminders, settings: { keepDays: 30, staleMs: 7200000 } });
  assert.equal(r1.advanced, 0, '核心还没发，不能推进');
  assert.equal(reminders.map.has('core_old'), true, '未触发的旧提醒不能被撤销');
  assert.equal(readSchedules().items[0].nextAt, undefined, 'nextAt 不能提前推进');

  // 核心提醒循环发完了
  reminders.markFired('core_old');

  const r2 = await schedule.tick({ now: now + 1000, reminders, settings: { keepDays: 30, staleMs: 7200000 } });
  assert.equal(r2.advanced, 1, '旧提醒发完后正常推进');
  const saved = readSchedules().items[0];
  assert.ok(saved.nextAt > now, 'nextAt 推进到下一次');
  assert.notEqual(saved.coreReminderId, 'core_old', '挂上新提醒');
  assert.equal(reminders.map.size, 1, '只留一条新提醒');
});

test('重复日程解析：每周 20:00 是“每周”，不是“周二”', () => {
  // 2026-11-28 是周六 10:00
  const now = new Date(2026, 10, 28, 10, 0, 0).getTime();
  const p = schedule.parseWhen('每周 20:00', { now });
  assert.equal(p.ok, true);
  assert.equal(p.repeat?.type, 'weekly');
  assert.equal(p.repeat?.weekday, undefined, '没写星期几时由起始日期决定');
  const d = new Date(p.at);
  assert.equal(d.getDay(), 6, '起始日期应还是今天（周六），不能被 20 点里的 2 带到周二');
  assert.equal(d.getHours(), 20);
});

test('重复日程解析：每两周 / 每隔一周都按周计间隔', () => {
  assert.deepEqual(schedule.parseRepeat('每两周'), { type: 'interval', days: 14 });
  assert.deepEqual(schedule.parseRepeat('每隔一周'), { type: 'interval', days: 14 });
  assert.deepEqual(schedule.parseRepeat('每3周'), { type: 'interval', days: 21 });
  assert.deepEqual(schedule.parseRepeat('每周一'), { type: 'weekly', weekday: 1 });
  assert.deepEqual(schedule.parseRepeat('每周 20:00'), { type: 'weekly' });
  // 2026-12-06（回归复查）：「每隔一天」不是每天；「每隔 3 天」仍按常见的每 3 天。
  assert.deepEqual(schedule.parseRepeat('每隔一天'), { type: 'interval', days: 2 });
  assert.deepEqual(schedule.parseRepeat('每隔3天'), { type: 'interval', days: 3 });
  assert.deepEqual(schedule.parseRepeat('每2天'), { type: 'interval', days: 2 });
});

test('旧提醒超时很久仍是孤儿：撤销并推进，避免重复日程永远卡住', async () => {
  const now = Date.now();
  const reminders = makeReminders();
  const item = {
    id: 's_stale', title: '每天', chatKey: 'group:1', at: now - 5 * 3600_000,
    enabled: true, repeat: { type: 'daily' }, coreReminderId: 'core_stale', createdBy: ''
  };
  writeSchedules([item]);
  reminders.map.set('core_stale', { id: 'core_stale', chatKey: 'group:1', dueAt: now - 5 * 3600_000, fired: false });

  const r = await schedule.tick({ now, reminders, settings: { keepDays: 30, staleMs: 7200000 } });
  assert.equal(r.advanced, 1, '超过 stale 的孤儿提醒应被撤销并推进');
  assert.equal(reminders.map.has('core_stale'), false, '孤儿童提醒已撤销');
});
