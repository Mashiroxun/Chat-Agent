// 2026-11-29 BUGHUNT-Z1~Z5 回归测试。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { splitForQQ } from '../src/md-to-plain.js';

const read = (p) => fs.readFileSync(p, 'utf8');

// ── Z1 发送管线 ────────────────────────────────────────────────────────
test('Z1-1：去重窗口默认 30 秒（覆盖重试节奏，防部分失败后整条重发）', () => {
  const s = read('src/sender.js');
  const seg = s.slice(s.indexOf('#dedupeWindow()'), s.indexOf('#dedupeWindow()') + 700);
  assert.ok(seg.includes('return 30000'), '默认应为 30000');
});

test('Z1-2：撤回后清去重记录，允许原样重发', () => {
  const s = read('src/sender.js');
  assert.ok(s.includes('#clearDedupe(chatKey)'), '须有清理方法');
  const seg = s.slice(s.indexOf('recall(chatKey, messageId)'), s.indexOf('recall(chatKey, messageId)') + 700);
  assert.ok(seg.includes('this.#clearDedupe(chatKey)'), 'recall 须调用');
});

test('Z1-3：发送失败回滚配额', () => {
  const s = read('src/sender.js');
  assert.ok(s.includes('#refundRate(chatKey, ts)'), '须有回滚方法');
  assert.ok(s.includes('this.#refundRate(chatKey, rateTs)'), '失败分支须回滚');
});

test('Z1-4：去重键包含 @/引用指纹', () => {
  const s = read('src/sender.js');
  assert.ok(s.includes('atReplyFp'), '须有 at/reply 指纹');
  assert.ok(s.includes('${cleaned}${atReplyFp}'), '短消息键须带指纹');
});

test('Z1-6：切分不破坏组合 emoji / 国旗 / ZWJ 序列', () => {
  const emoji = '👨‍👩‍👧'.repeat(50) + '🇨🇳'.repeat(50) + '👍🏻'.repeat(50);
  const parts = splitForQQ(emoji, 20);
  const joined = parts.join('');
  assert.equal(joined, emoji, '拼回后必须与原串完全一致');
  for (const p of parts) {
    assert.ok(!/^[\u200d\ufe0f]/.test(p), '分片不能以 ZWJ/变体选择符开头');
  }
});

// ── Z2 上下文与降级 ────────────────────────────────────────────────────
test('Z2-1：降级记忆存在，后续轮次跳过已失败候选', () => {
  const s = read('src/llm.js');
  assert.ok(s.includes('degradeMemoActive'), '须有降级记忆判定');
  assert.ok(s.includes('degradeMemoMark'), '失败须记忆');
  assert.ok(s.includes('degradeMemoClear'), '成功须清除');
});

test('Z2-2：上下文超长不再一刀切放弃备选', () => {
  const s = read('src/llm.js');
  assert.ok(s.includes('if (lastError?.noFallback) continue;'), '须改为 continue 试备选');
});

test('Z2-3/4：超大单条结果可裁 + 两轮自愈', () => {
  const s = read('src/orchestrator.js');
  assert.ok(s.includes('if (trimCount <= 0) trimCount = tools.length'), '单条也要可裁');
  assert.ok(s.includes('contextLengthRetries < 2'), '最多两轮自愈');
  assert.ok(s.includes('budgetScale'), '支持递减预算');
});

// ── Z3 记忆 ────────────────────────────────────────────────────────────
test('Z3-1：记忆裁剪权重并列时保留最新（不丢晚间对话）', () => {
  const s = read('plugins/mem-layered/lib/consolidate.js');
  const seg = s.slice(s.indexOf('function capSnippets'), s.indexOf('function capSnippets') + 700);
  assert.ok(seg.includes('Number(b.ts) - Number(a.ts)'), '并列时须按时间倒序优先留新');
});

test('Z3-2：无 target 时不把 QQ 号当名字覆盖', () => {
  const s = read('src/memory.js');
  assert.ok(s.includes('this.#appendRaw(chatKey, userId, target, content)'), '须传空而非 userId');
  assert.ok(!s.includes('this.#appendRaw(chatKey, userId, target || userId, content)'), '不得回落 userId');
});

test('Z3-3：同名对应多个 QQ 号时不合并', () => {
  const s = read('src/memory.js');
  assert.ok(s.includes('ids.size !== 1'), '同名多人须跳过合并');
});

test('Z3-5：编辑超 20 条如实告知截断', () => {
  const s = read('src/memory.js');
  assert.ok(s.includes('truncated: true, dropped'), '须返回截断信息');
});

// ── Z4 触发与档位 ──────────────────────────────────────────────────────
test('Z4-1：判定与取件上限一致（300）', () => {
  const s = read('src/orchestrator.js');
  assert.ok(s.includes('const TRIGGER_PEEK_MAX = 300'), '须定义常量 300');
  assert.ok(!s.includes('peekUnread(chatKey, 200)'), '不得再留 200');
});

test('Z4-3：keywords 传字符串不被拆成单字', async () => {
  const { hitKeyword } = await import('../src/prompt.js');
  assert.equal(hitKeyword('今天天气不错', '在吗'), false, '字符串不应被拆成单字关键词');
  assert.equal(hitKeyword('你在吗', '在吗'), true);
  assert.equal(hitKeyword('今天天气不错', ['在吗']), false);
});

// ── Z5 UI 状态 ─────────────────────────────────────────────────────────
test('Z5 F1：会话设置显示实际状态而非仅白名单成员态', () => {
  const s = read('ui/app/14-chrome.js');
  assert.ok(s.includes('当前实际状态'), '须显示实际状态');
  assert.ok(s.includes('allowAllWhenEmpty'), '须考虑 allowAllWhenEmpty');
});

test('Z5 F2：记忆整理超时不再直接解锁编辑', () => {
  const s = read('ui/app/05-memory-settings.js');
  assert.ok(s.includes('entry.stale = true'), '须标记 stale 而非删除');
  assert.ok(!s.includes('delete state.consolidating[k];\n        state.consolidateResult[k] = { note: \'整理超时或结果事件丢失'), '不得直接删状态');
});

test('Z5 P3：卡片 token 用"总"，存档底部文案不误导', () => {
  assert.ok(read('ui/app/15-chat-chrome.js').includes('>总 '), '卡片用总');
  assert.ok(read('ui/app/04-archive-usage.js').includes('已显示已载入的全部'), '底部文案明确');
});
