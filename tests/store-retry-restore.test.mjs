// 回归测试：重试按触发批 id 精确恢复未读（2026-11-18 修，P2）
//
// 时间窗恢复会把"失败会话运行期间到达、并且已被后续会话正常回复过"的消息
// 一起翻回未读 → 重试再回一遍 → 群里两条重复回复。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-agent-retry-restore-'));
process.env.QQ_AGENT_DATA_DIR = tmp;

const { ChatStore } = await import('../src/store.js');

after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const KEY = 'group:7001';

function seed() {
  fs.mkdirSync(path.join(tmp, 'messages'), { recursive: true });
  const now = Date.now();
  const messages = [1, 2, 3, 4].map((i) => ({
    id: i, mid: i, ts: now - (5 - i) * 1000, senderId: String(i), senderName: `U${i}`,
    text: `m${i}`, self: false, read: true
  }));
  fs.writeFileSync(path.join(tmp, 'messages', 'group_7001.json'), JSON.stringify({ chatKey: KEY, nextLocalId: 5, messages }));
  return messages;
}

test('按 id 只恢复触发批，运行期间到达的消息保持已读', () => {
  seed();
  const store = new ChatStore(0);
  // 触发批 = id 1、2；3、4 是运行期间到达、已被后续会话回复过的
  const n = store.markUnreadByIds(KEY, [1, 2]);
  assert.equal(n, 2);

  const onDisk = JSON.parse(fs.readFileSync(path.join(tmp, 'messages', 'group_7001.json'), 'utf8'));
  const read = Object.fromEntries(onDisk.messages.map((m) => [m.id, m.read]));
  assert.deepEqual(read, { 1: false, 2: false, 3: true, 4: true }, '不能把已回复过的 3/4 翻回未读');
});

test('时间窗的老路径仍然可用（无 trigger 时的兜底）', () => {
  seed();
  const store = new ChatStore(0);
  const now = Date.now();
  const n = store.markUnreadInWindow(KEY, now - 5000, now);
  assert.equal(n, 4, '兜底路径仍按窗口恢复');
});
