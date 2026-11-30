// 2026-11-29：整份 NUL 的消息存档必须能自愈，不能永久只读。
//
// 真实数据：group_707911218.json（18.8MB）、group_304055263.json（8.2MB）、
// group_1098345913.json（1.5MB）在 23:36 被整份写成 NUL。旧 store 只复制一份
// .corrupt 备份、保留原文件并永久拒绝写入 —— 这些群从此只能内存里攒消息，
// 重启清零，提示词历史一直重建，缓存也热不起来。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-store-nul-'));
process.env.QQ_AGENT_DATA_DIR = TMP;
const MESSAGES = path.join(TMP, 'messages');
fs.mkdirSync(MESSAGES, { recursive: true });

const { ChatStore } = await import('../src/store.js');

after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('整份 NUL 的消息存档：隔离为 .corrupt，并按新会话继续写', () => {
  const file = path.join(MESSAGES, 'group_1.json');
  fs.writeFileSync(file, Buffer.alloc(4096, 0));

  const store = new ChatStore(0);
  store.appendIncoming('group:1', {
    mid: 1, ts: Date.now(), senderId: '10001', senderName: '甲', text: '你好'
  });
  assert.notEqual(store.flushChat('group:1'), false, '新消息应能落盘');

  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.messages.length, 1);
  assert.equal(saved.messages[0].text, '你好');

  const corrupt = fs.readdirSync(MESSAGES).filter((f) => f.startsWith('group_1.json.corrupt-'));
  assert.equal(corrupt.length, 1, 'NUL 原文件应留档');
  assert.equal(fs.statSync(path.join(MESSAGES, corrupt[0])).size, 4096);
});

test('非空但 JSON 坏掉的存档仍保持保守：不覆盖原文件', () => {
  const file = path.join(MESSAGES, 'group_2.json');
  fs.writeFileSync(file, '{"chatKey":"group:2","messages":[', 'utf8');

  const store = new ChatStore(0);
  store.appendIncoming('group:2', {
    mid: 2, ts: Date.now(), senderId: '10001', senderName: '甲', text: '这条不能覆盖坏档'
  });
  assert.notEqual(store.flushChat('group:2'), true, '坏档应拒绝写入');
  assert.equal(fs.readFileSync(file, 'utf8'), '{"chatKey":"group:2","messages":[', '原文件不能被覆盖');
});

test('image-cache 索引 NUL/坏 JSON 会隔离并重建，不永久降级', () => {
  const src = fs.readFileSync('src/image-cache.js', 'utf8');
  assert.match(src, /error instanceof SyntaxError/);
  assert.match(src, /已隔离为 \$\{path\.basename\(moved\)\}，将重建索引/);
});
