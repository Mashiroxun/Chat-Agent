// 2026-11-28：记忆写操作必须让 prompt 侧的 sticky 快照失效。
// TTL 升到 1800s 后，只在 import/invalidate 清快照不够：删印象/改备注/整理写回
// 之后，机器人最长还会引用 30 分钟的旧个人数据。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-sticky-mem-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

const { MemoryStore } = await import('../src/memory.js');
const { stickyMemoryText, resetStickyMemoryForTest } = await import('../src/memory-prompt-cache.js');

after(() => {
  resetStickyMemoryForTest();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('删印象后 sticky 快照立即失效，不再引用旧记忆', () => {
  resetStickyMemoryForTest();
  const store = new MemoryStore();
  const chat = 'group:sticky-invalidate';
  store.append(chat, 'memberImpression', '喜欢猫', { userId: '10001' });
  const render = (ids) => store.formatForPrompt(chat, { userIds: ids, ordered: true });
  const t0 = Date.now();
  const first = stickyMemoryText({ chatKey: chat, userIds: ['10001'], render, ttlMs: 1_800_000, now: t0 });
  assert.match(first, /喜欢猫/, '前置：快照里有旧印象');
  store.remove(chat, 'memberImpression', { userId: '10001' });
  const second = stickyMemoryText({ chatKey: chat, userIds: ['10001'], render, ttlMs: 1_800_000, now: t0 + 1000 });
  assert.equal(second, '', '删除后不能继续返回旧快照');
});

test('改印象后 sticky 快照立即看到新内容', () => {
  resetStickyMemoryForTest();
  const store = new MemoryStore();
  const chat = 'group:sticky-edit';
  store.append(chat, 'memberImpression', '喜欢猫', { userId: '10002' });
  const render = (ids) => store.formatForPrompt(chat, { userIds: ids, ordered: true });
  const t0 = Date.now();
  stickyMemoryText({ chatKey: chat, userIds: ['10002'], render, ttlMs: 1_800_000, now: t0 });
  store.editMemberImpression(chat, { userId: '10002', impressions: ['喜欢狗'] });
  const next = stickyMemoryText({ chatKey: chat, userIds: ['10002'], render, ttlMs: 1_800_000, now: t0 + 1000 });
  assert.match(next, /喜欢狗/);
  assert.doesNotMatch(next, /喜欢猫/);
});
