// 2026-11-28：reminders.json 坏掉时不能静默当“空文件”，否则下一次写操作会把
// 所有待触发提醒永久覆盖。和 schedule / knowledge-memes 同一条自愈链。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-reminders-selfheal-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

const { ReminderStore } = await import('../src/reminders.js');
const FILE = path.join(TMP, 'reminders.json');

after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('reminders.json 全 NUL：隔离为 .corrupt-*，不静默清空', () => {
  fs.writeFileSync(FILE, Buffer.alloc(64, 0));
  const store = new ReminderStore();
  assert.equal(store.pending().length, 0);
  const corrupt = fs.readdirSync(TMP).filter((f) => f.startsWith('reminders.json.corrupt-'));
  assert.equal(corrupt.length, 1, '坏文件必须留档');
  // 隔离后可以正常写入
  store.add({ chatKey: 'group:1', text: '喝水', dueAt: Date.now() + 60000 });
  assert.equal(new ReminderStore().pending('group:1').length, 1);
});

test('reminders.json 结构异常（不是 {reminders:[]}）也隔离', () => {
  fs.writeFileSync(FILE, JSON.stringify([{ id: 'x' }]), 'utf8');
  const store = new ReminderStore();
  assert.equal(store.pending().length, 0);
  const corrupt = fs.readdirSync(TMP).filter((f) => f.startsWith('reminders.json.corrupt-'));
  assert.ok(corrupt.length >= 1);
});
