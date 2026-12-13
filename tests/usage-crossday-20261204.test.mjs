// 2026-12-04：跨天同 id 在「按天快照」里被重复计数（总量 300、按天加起来 400）。
// 根因：usageLedgerTotals 全局按 id max-wins 去重，但 aggregateDayFromArchive 只拿
// 当天的账本行、且补差也只看当天 —— 旧行在它自己那天又被算了一遍。
// 另外账本工具计数忽略 s.toolCallCounts，重试后会把重试前的工具调用丢掉。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-crossday-'));
process.env.QQ_AGENT_DATA_DIR = tmp;

const usageStats = await import('../src/usage-stats.js');
const ledger = await import('../src/usage-ledger.js');
const hook = usageStats.__testUsageDaily();

after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const dayKey = (d) => d.toISOString().slice(0, 10);
const D1 = (() => { const d = new Date(); d.setDate(d.getDate() - 2); return dayKey(d); })();
const D2 = (() => { const d = new Date(); d.setDate(d.getDate() - 1); return dayKey(d); })();
const LEDGER = path.join(tmp, 'usage-ledger');
fs.mkdirSync(LEDGER, { recursive: true });

function writeLedger(day, recs) {
  fs.writeFileSync(path.join(LEDGER, `${day}.ndjson`), recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

test('跨天同 id：总量按 max-wins 只算一次，按天相加也不重复', async () => {
  writeLedger(D1, [{
    id: 'dup', day: D1, endedAt: Date.now(), calls: 1,
    promptTokens: 100, completionTokens: 0, totalTokens: 100, cachedTokens: 0,
    webSearchCount: 0, toolCounts: {}
  }]);
  writeLedger(D2, [{
    id: 'dup', day: D2, endedAt: Date.now(), calls: 2,
    promptTokens: 300, completionTokens: 0, totalTokens: 300, cachedTokens: 0,
    webSearchCount: 0, toolCounts: {}
  }]);

  const winners = ledger.usageLedgerWinnerDayById();
  assert.equal(winners.get('dup'), D2, '胜出日必须是 totalTokens 最大的那天');
  const one = ledger.usageLedgerTotals((d) => d === D1, { winners });
  assert.equal(one.days.has(D1), false, '落败日的旧行不得进当天汇总');

  const r = await hook.buildUsageStatsWithSnapshots({ range: '7' });
  assert.equal(r.stats.totals.totalTokens, 300, '权威总量只能是 300（不能把旧行那 100 算两遍）');
  const byDay = new Map((r.stats.days || []).map((d) => [d.day ?? d.key, Number(d.totalTokens) || 0]));
  assert.equal(byDay.get(D2), 300);

  // 切到 30 天：快照可能被复用，但归属不能随范围变化而改，总量仍须 300。
  const r30 = await hook.buildUsageStatsWithSnapshots({ range: '30' });
  assert.equal(r30.stats.totals.totalTokens, 300, '切范围后不能把同一会话再算一遍');
});

test('账本工具计数用累计 s.toolCallCounts：重试不丢重试前的调用', () => {
  const base = {
    id: 'tools-retry', chatKey: 'group:1', endedAt: Date.now(),
    usage: { calls: 1, promptTokens: 100, completionTokens: 0, totalTokens: 100, cachedTokens: 0 },
    toolCallCounts: { web_search: 1 },
    messages: [{ toolCall: { name: 'web_search' } }]
  };
  ledger.appendUsageLedger(base);
  ledger.appendUsageLedger({
    ...base,
    usage: { calls: 1, promptTokens: 60, completionTokens: 5, totalTokens: 65, cachedTokens: 0 },
    retriedUsage: { calls: 1, promptTokens: 100, completionTokens: 0, totalTokens: 100, cachedTokens: 0 },
    toolCallCounts: { web_search: 1, get_weather: 1 },
    messages: [{ toolCall: { name: 'get_weather' } }]
  });
  const rows = ledger.readUsageLedgerDay(ledger.ledgerDayKey(Date.now())).filter((x) => x.id === 'tools-retry');
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].toolCounts, { web_search: 1, get_weather: 1 }, '重试前的 web_search 不能丢');
  assert.equal(rows[0].calls, 2);
});
