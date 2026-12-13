// 2026-12-06：旧 aggRule=3 的开始日快照在规则升级后不能被保留，
// 否则会与结束日的完整会话双计（迁移回归）。
import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-usage-old-snap-'));
process.env.QQ_AGENT_DATA_DIR = tmp;
const midday = new Date();
midday.setHours(12, 0, 0, 0);
mock.timers.enable({ apis: ['Date'], now: midday });

const { buildUsageStats } = await import('../src/usage-stats.js');
const pad = (n) => String(n).padStart(2, '0');
const dk = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

const t0 = new Date(midday);
t0.setHours(0, 0, 0, 0);
const start = t0.getTime() - 5 * 60 * 1000;
const end = t0.getTime() + 5 * 60 * 1000;
const today = dk(new Date(end));
const yesterday = dk(new Date(start));

fs.mkdirSync(path.join(tmp, 'sessions'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'usage-ledger'), { recursive: true });
fs.writeFileSync(path.join(tmp, 'sessions', 'old-cross.json'), JSON.stringify({
  id: 'old-cross', chatKey: 'g', model: 'deepseek-flash', vendor: '',
  startedAt: start, endedAt: end, webSearchCount: 5,
  usage: { promptTokens: 1000, completionTokens: 100, totalTokens: 1100, cachedTokens: 0, calls: 1 },
  messages: []
}));
fs.writeFileSync(path.join(tmp, 'usage-ledger', `${today}.ndjson`), JSON.stringify({
  id: 'old-cross', day: today, startedAt: start, endedAt: end,
  chatKey: 'g', model: 'deepseek-flash', vendor: '', calls: 1,
  promptTokens: 1000, completionTokens: 100, totalTokens: 1100, cachedTokens: 0,
  webSearchCount: 5, toolCounts: { web_search: 5 }
}) + '\n');
fs.writeFileSync(path.join(tmp, 'usage-today.json'), JSON.stringify({
  dayKey: today, promptTokens: 1000, completionTokens: 100, totalTokens: 1100,
  cachedTokens: 0, runs: 1, webSearchCount: 5
}));
// 旧版本把该会话算在开始日（昨天）的快照。
fs.writeFileSync(path.join(tmp, 'usage-daily.json'), JSON.stringify({
  version: 2,
  savedAt: Date.now(),
  days: {
    [yesterday]: {
      sig: 'old-sig', priceSig: 'old-price', aggRule: 3,
      aggregates: {
        totals: { totalTokens: 1100, promptTokens: 1000, completionTokens: 100, cachedTokens: 0, runs: 1, cost: 0.01 },
        chats: [], models: [], searchCount: 5, toolCounts: { web_search: 5 }
      }
    }
  }
}), 'utf8');

after(() => {
  mock.timers.reset();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('旧规则开始日快照不保留，避免与结束日双计', async () => {
  const stats = await buildUsageStats({ range: '7', force: true });
  assert.equal(stats.totals.totalTokens, 1100);
  assert.equal(stats.totals.promptTokens, 1000);
  assert.equal(stats.totals.runs, 1);
  assert.equal(stats.searchCount, 5);
  assert.equal(stats.toolCounts.web_search, 5);
});
