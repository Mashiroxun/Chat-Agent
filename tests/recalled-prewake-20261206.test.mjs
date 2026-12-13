// 2026-12-06 回归：已撤回的 @ 消息不得在预判阶段创建等待会话。
//
// 旧实现 #predictTier / scheduleWake 直接用 store.peekUnread，撤回消息在
// drainUnread 之后才被 filterVisibleTriggerEntries 过滤 → 会话页留下一条
// aborted，且撤回原文已写进 trigger/triggerSummary。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-recalled-prewake-'));
process.env.QQ_AGENT_DATA_DIR = TMP;
fs.writeFileSync(path.join(TMP, 'config.json'), JSON.stringify({
  api: { model: 'test-model' },
  store: { contextTier: 1, atCount: 20 },
}), 'utf8');

const { Orchestrator } = await import('../src/orchestrator.js');

after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

function makeOrch(messages) {
  const store = {
    peekUnread: (chatKey, limit = 3) => messages.filter((m) => !m.read && !m.self).slice(-Math.max(1, limit)),
    drainUnread: (chatKey) => {
      const unread = messages.filter((m) => !m.read && !m.self);
      for (const m of messages) m.read = true;
      return unread;
    },
    unreadCount: () => messages.filter((m) => !m.read && !m.self).length,
    markAllRead: () => {
      let n = 0;
      for (const m of messages) if (!m.read && !m.self) { m.read = true; n++; }
      return n;
    },
    listChats: () => ['group:1'],
    getChatMeta: () => ({ unread: 0, lastTs: 0 }),
    recent: () => [],
    activeMembers: () => [],
    findByMid: () => null,
    appendSelf: () => {},
    appendIncoming: () => null,
  };
  const created = [];
  const sessions = {
    current: new Map(),
    get: (id) => sessions.current.get(id) || null,
    update: () => {},
    finish: (id, status) => { const s = sessions.current.get(id); if (s) s.status = status; },
    create: (args) => {
      const s = { id: `waiting-${created.length + 1}`, status: args.status || 'running', ...args };
      created.push(s);
      sessions.current.set(s.id, s);
      return s;
    },
  };
  const orch = new Orchestrator({
    store,
    memory: {},
    sender: { sendTextBatch: async () => ({ sent: [], failed: [] }) },
    sessions,
    onebot: { selfId: '10000', connected: true, call: async () => ({}) },
    emit: () => {},
    reminders: null,
    videoReader: null,
  });
  return { orch, created };
}

function clearWake(orch, chatKey) {
  const t = orch.wakeTimers.get(chatKey);
  if (t) clearTimeout(t);
  orch.wakeTimers.delete(chatKey);
  orch.pendingWake.delete(chatKey);
}

test('撤回的 @ 不创建等待会话、不进入 triggerSummary', () => {
  const messages = [{
    id: 1, senderId: '20000', senderName: 'u',
    text: '@机器人 撤回内容', atSelf: true, recalled: true, read: false, self: false,
  }];
  const { orch, created } = makeOrch(messages);
  orch.scheduleWake('group:1', 5000);
  assert.equal(created.length, 0, '撤回消息不应创建等待会话');
  clearWake(orch, 'group:1');
});

test('同一批里还有可见 @ 时，等待会话只带可见消息', () => {
  const messages = [
    {
      id: 1, senderId: '20000', senderName: 'u',
      text: '@机器人 撤回内容', atSelf: true, recalled: true, read: false, self: false,
    },
    {
      id: 2, senderId: '20001', senderName: 'v',
      text: '@机器人 可见内容', atSelf: true, recalled: false, read: false, self: false,
    },
  ];
  const { orch, created } = makeOrch(messages);
  orch.scheduleWake('group:1', 5000);
  assert.equal(created.length, 1, '可见 @ 应创建等待会话');
  assert.equal(created[0].trigger.length, 1);
  assert.equal(created[0].trigger[0].id, 2);
  assert.ok(!String(created[0].triggerSummary).includes('撤回内容'));
  clearWake(orch, 'group:1');
});
