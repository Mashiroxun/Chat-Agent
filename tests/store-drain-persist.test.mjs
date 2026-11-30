// 2026-11-26 回归：drainUnread 的已读标记必须立刻落盘。
//
// 旧实现走 300ms 写节流：一次唤醒里 drainUnread 后模型可能跑几秒~几分钟，
// 这期间进程崩了/被重启，磁盘上的消息仍是未读 —— 重启后同一批消息再次触发，
// 机器人对同一句话回第二遍。测试用「新 ChatStore 立即读盘」复现。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-store-drain-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

const { ChatStore } = await import('../src/store.js');

after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('drainUnread 后立刻新建实例读盘：消息必须已是已读', () => {
  const a = new ChatStore(0);
  a.appendIncoming('group:1', {
    mid: 1, ts: Date.now(), senderId: '2', senderName: '群友', text: '在吗'
  });
  const unread = a.drainUnread('group:1');
  assert.equal(unread.length, 1);

  // 新实例从磁盘加载：不允许再把这条当成未读（否则重启会重复回复）
  const b = new ChatStore(0);
  assert.equal(b.unreadCount('group:1'), 0);
  assert.equal(b.drainUnread('group:1').length, 0);
});
