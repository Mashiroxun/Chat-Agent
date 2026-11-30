// 2026-11-28：提示词/上下文深审回归。
//   · sticky 记忆超限保留“最新说话的人”，不是最早
//   · 记忆段有字符上限，单条印象过长要截断
//   · 唤醒批过大时按最新保留，不能把整个 prompt 撑爆
//   · capPromptToBudget 不能越裁越超
//   · 备注改名要立即失效 sticky 快照
//   · 整理合并后要用目标最新内容，不能再拿来源旧快照覆盖
//   · 全失败不要推进 6 小时冷却
//   · 跨轮“刚发过”指最近一条
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-prompt-ctx-'));
process.env.QQ_AGENT_DATA_DIR = TMP;
fs.writeFileSync(path.join(TMP, 'config.json'), JSON.stringify({ version: 1 }), 'utf8');

const {
  stickyMemoryText, resetStickyMemoryForTest
} = await import('../src/memory-prompt-cache.js');
const { updateConfig, getConfig } = await import('../src/config.js');
const { MemoryStore } = await import('../src/memory.js');
const { buildTriggerBlock, capPromptToBudget } = await import('../src/prompt.js');
const { CrossTurn } = await import('../plugins/mem-layered/lib/crossturn.js');

const orch = fs.readFileSync('src/orchestrator.js', 'utf8');
const promptSrc = fs.readFileSync('src/prompt.js', 'utf8');

after(() => {
  resetStickyMemoryForTest();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('sticky 记忆超限：保留传入顺序里的前 cap 个（调用方按最新在前）', () => {
  resetStickyMemoryForTest();
  let seen = null;
  const render = (ids) => { seen = ids; return ids.map((id) => `- ${id}`).join('\n'); };
  stickyMemoryText({ chatKey: 'group:cap', userIds: ['1003', '1002', '1001'], render, cap: 2, now: 1 });
  assert.deepEqual(seen, ['1002', '1003'], '只保留最新的两个（渲染时仍按号排序）');
});

test('记忆段：单条印象过长会截断，整段有字符上限', () => {
  const store = new MemoryStore();
  const chat = 'group:trim';
  store.append(chat, 'memberImpression', '长'.repeat(300), { userId: '10001' });
  const text = store.formatForPrompt(chat, {});
  const line = text.split('\n').find((l) => l.includes('长'));
  assert.ok(line.length < 140, `单条印象应截到 120 字左右，实际 ${line.length}`);
  assert.match(line, /…$/);
  assert.match(promptSrc, /maxChars: 2200/);
});

test('唤醒批过大时保留最新，并提示可以往前翻', () => {
  const entries = [];
  for (let i = 0; i < 120; i++) {
    entries.push({
      mid: i + 1, ts: 1000 + i, senderId: '10001', senderName: '甲',
      text: `第${i}条 ` + '内容'.repeat(200), self: false
    });
  }
  const block = buildTriggerBlock(entries, {});
  assert.ok(block.length <= 16500, `唤醒段应有硬上限，实际 ${block.length}`);
  assert.ok(block.includes('第119条'), '最新一条必须在');
  assert.ok(block.includes('更早的'), '被省略时要说明可翻历史');
});

test('capPromptToBudget：任何情况下都不超过预算', () => {
  const history = Array.from({ length: 30 }, (_, i) => `- 历史第${i}条`).join('\n');
  const text = `头部说明\n\n【过去状态】\n${history}\n\n【本次唤醒】\n最新一条`;
  for (const budget of [80, 103, 134, 200]) {
    const out = capPromptToBudget(text, budget);
    assert.ok(out.length <= budget, `budget=${budget} 裁剪后 ${out.length}`);
  }
});

test('备注改名立即失效 sticky 快照（不必等 30 分钟 TTL）', () => {
  resetStickyMemoryForTest();
  let n = 0;
  const render = () => `记忆版本 ${++n}`;
  const first = stickyMemoryText({ chatKey: 'group:notes', userIds: ['10001'], render, ttlMs: 1_800_000 });
  const second = stickyMemoryText({ chatKey: 'group:notes', userIds: ['10001'], render, ttlMs: 1_800_000 });
  assert.equal(second, first, 'TTL 内应命中缓存');
  updateConfig({ memberNotes: { __replace__: { 10001: '新名字' } } });
  assert.equal(getConfig().memberNotes['10001'], '新名字');
  const third = stickyMemoryText({ chatKey: 'group:notes', userIds: ['10001'], render, ttlMs: 1_800_000 });
  assert.notEqual(third, first, '改名后必须重新渲染');
});

test('整理合并后使用目标最新内容，且全失败不推进完整冷却（30 分钟后重试）', () => {
  assert.match(orch, /const fresh = this\.memory\.getMember\(chatKey, matched\)/);
  assert.match(orch, /if \(failed\.length === 0\) \{/);
  assert.match(orch, /retryMs = Math\.min\(30 \* 60 \* 1000/);
  assert.match(orch, /429\|rate limit\|tpm\|rpm/);
  assert.match(orch, /上游限流\/鉴权失败，本轮未尝试/);
});

test('跨轮“刚发过”指最近一条，不是最早一条', () => {
  const ct = new CrossTurn(path.join(TMP, 'memory-v3'), () => ({ crossTurnTtlMin: 90 }));
  ct.save('group:1', { sent: ['最早', '中间', '较新', '最新'] });
  assert.deepEqual(ct.load('group:1').sent, ['中间', '较新', '最新']);
  assert.match(ct.render('group:1'), /最新/);
});
