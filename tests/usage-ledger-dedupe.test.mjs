// 回归测试：用量账本的两处修复（2026-11-18，P2）
//   ① 同 id 重试后总量不变但 calls / 工具计数变多 → 必须更新那一行
//   ② 崩溃留下无换行的半行 → 追加前先补换行，不能把新记录一起吞掉
//   ③ 跨天同 id 两行（T1 与 T1+T2）→ 汇总只取最大值，不重复累加
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-agent-ledger-'));
process.env.QQ_AGENT_DATA_DIR = tmp;

const {
  appendUsageLedger, readUsageLedgerDay, usageLedgerTotals, ledgerDayKey
} = await import('../src/usage-ledger.js');

after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const LEDGER = path.join(tmp, 'usage-ledger');
const day = ledgerDayKey(Date.now());
const file = path.join(LEDGER, `${day}.ndjson`);

function sess(id, { calls = 1, total = 15, tools = ['a'] } = {}) {
  return {
    id,
    chatKey: 'group:1',
    endedAt: Date.now(),
    usage: { calls, promptTokens: total - 5, completionTokens: 5, totalTokens: total, cachedTokens: 0 },
    messages: tools.map((name) => ({ toolCall: { name } }))
  };
}

test('同 id 重试：总量不变但调用次数/工具计数变大时要更新', () => {
  appendUsageLedger(sess('s1'));
  let rows = readUsageLedgerDay(day);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].calls, 1);

  appendUsageLedger(sess('s1', { calls: 2, tools: ['a', 'a'] }));
  rows = readUsageLedgerDay(day);
  assert.equal(rows.length, 1, '同一 id 仍然只有一行');
  assert.equal(rows[0].calls, 2, 'calls 应更新为更大值');
  assert.equal(rows[0].toolCounts.a, 2, '工具计数应更新');
});

test('半行修复：追加前补换行，新记录不会被一起吞掉', () => {
  // 模拟崩溃：去掉文件末尾换行
  const raw = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, raw.replace(/\n$/, ''));
  appendUsageLedger(sess('s2'));
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 2);
  for (const l of lines) assert.doesNotThrow(() => JSON.parse(l), '两行都必须可解析');
});

test('跨天同 id：汇总只取最大值，不重复累加', () => {
  const d1 = '2000-01-01';
  const d2 = '2000-01-02';
  fs.mkdirSync(LEDGER, { recursive: true });
  fs.writeFileSync(path.join(LEDGER, `${d1}.ndjson`), JSON.stringify({
    id: 'cross', day: d1, calls: 1, promptTokens: 100, completionTokens: 0, totalTokens: 100, toolCounts: {}
  }) + '\n');
  fs.writeFileSync(path.join(LEDGER, `${d2}.ndjson`), JSON.stringify({
    id: 'cross', day: d2, calls: 2, promptTokens: 300, completionTokens: 0, totalTokens: 300, toolCounts: {}
  }) + '\n');
  const { days, byId } = usageLedgerTotals();
  // 只看这两天（同文件里前面的用例往"今天"写过账，不能整表比长度）
  const keys = [...days.keys()].filter((k) => k.startsWith('2000-01-'));
  assert.deepEqual(keys, [d2], '同 id 只能落在 totalTokens 最大的那一天');
  assert.equal(days.get(d2).totalTokens, 300);
  assert.equal(days.get(d2).calls, 2);
  assert.equal(byId.has('cross'), true);
});
