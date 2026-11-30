// 回归测试：读存档失败时绝不能用空状态覆盖历史（P0，2026-11-18 修）
//
// 背景：loadChat 原来把「文件不存在」和「读失败（EBUSY/EPERM/EACCES/EMFILE）」
// 当成同一件事返回空状态。空状态会被 #state 缓存，下一条消息到达时 saveChat
// 拿它整份覆盖原存档 —— 该群全部历史不可恢复，且只有一行日志。
//
// 这里只盯住那条边界：注入一次瞬时读失败，断言磁盘上的历史原样保留。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-agent-store-read-'));
process.env.QQ_AGENT_DATA_DIR = tmp;

// env 必须在动态 import 之前写入（config.js 在模块加载时求值 DATA_DIR）
const { ChatStore } = await import('../src/store.js');

after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const MESSAGES_DIR = path.join(tmp, 'messages');

function seedChat(chatKey, count = 3) {
  fs.mkdirSync(MESSAGES_DIR, { recursive: true });
  const safe = String(chatKey).replace(/[^a-z0-9_]/gi, '_');
  const file = path.join(MESSAGES_DIR, `${safe}.json`);
  const messages = Array.from({ length: count }, (_, i) => ({
    id: i + 1, mid: i + 1, ts: 1000 + i, senderId: String(i + 1), senderName: `U${i + 1}`,
    text: `history-${i + 1}`, self: false, read: true
  }));
  fs.writeFileSync(file, JSON.stringify({ chatKey, nextLocalId: count + 1, messages }));
  return file;
}

test('读存档抛 EBUSY（重读仍失败）：拒绝写入，历史原样保留', () => {
  const file = seedChat('group:601');
  const store = new ChatStore(0);

  const realRead = fs.readFileSync;
  let failures = 0;
  fs.readFileSync = function patched(p, ...rest) {
    if (String(p) === file && failures < 2) {   // 首次 + 退避重读都失败
      failures += 1;
      const e = new Error('模拟杀软独占 (EBUSY)');
      e.code = 'EBUSY';
      throw e;
    }
    return realRead.call(fs, p, ...rest);
  };
  let result;
  try {
    result = store.appendIncoming('group:601', { mid: 9, ts: 9999, senderId: '9', senderName: 'N', text: 'new-message' });
  } finally {
    fs.readFileSync = realRead;
  }

  assert.equal(failures, 2, '应当触发一次短退避重读');
  assert.ok(result, 'appendIncoming 仍返回内存条目（调用方不崩）');

  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(onDisk.messages.length, 3, '磁盘上的 3 条历史必须原样保留');
  assert.deepEqual(onDisk.messages.map((m) => m.text), ['history-1', 'history-2', 'history-3']);
  assert.equal(onDisk.nextLocalId, 4, 'nextLocalId 不能被覆盖成 2');
  assert.equal(
    fs.readdirSync(MESSAGES_DIR).some((f) => f.includes('.corrupt-')),
    false,
    '读失败不生成 .corrupt（读不出来，没有可备份的原料）'
  );
});

test('读存档抛 EBUSY 但重读成功：正常追加，不误判损坏', () => {
  const file = seedChat('group:602');
  const store = new ChatStore(0);

  const realRead = fs.readFileSync;
  let failures = 0;
  fs.readFileSync = function patched(p, ...rest) {
    if (String(p) === file && failures < 1) {
      failures += 1;
      const e = new Error('模拟一次性占用 (EBUSY)');
      e.code = 'EBUSY';
      throw e;
    }
    return realRead.call(fs, p, ...rest);
  };
  try {
    store.appendIncoming('group:602', { mid: 9, ts: 9999, senderId: '9', senderName: 'N', text: 'after-retry' });
  } finally {
    fs.readFileSync = realRead;
  }

  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(onDisk.messages.length, 4, '重读成功后应正常追加');
  assert.equal(onDisk.messages[3].text, 'after-retry');
});

test('文件不存在（ENOENT）：按新会话正常创建', () => {
  const store = new ChatStore(0);
  store.appendIncoming('group:603', { mid: 1, ts: 1, senderId: '1', senderName: 'A', text: 'first' });
  const onDisk = JSON.parse(fs.readFileSync(path.join(MESSAGES_DIR, 'group_603.json'), 'utf8'));
  assert.equal(onDisk.messages.length, 1);
  assert.equal(onDisk.messages[0].text, 'first');
});
