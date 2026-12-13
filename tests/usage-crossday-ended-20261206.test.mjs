// 2026-12-06：跨零点会话在按天快照 / 24h 实时路径重复计费。
//
// 回归目标：
//   · 无 message.raw 的会话归到 endedAt，不再在开始日留一份、结束日再由账本补一份；
//   · 有 raw.created 且调用横跨午夜的会话，按会话结束日只聚合一次；
//   · 7/30/all 快照与 24h 实时路径、today 都对同一会话只算一次；
//   · token、成本、runs、搜索、工具计数全部覆盖。
import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-usage-crossday-'));
process.env.QQ_AGENT_DATA_DIR = tmp;

// 固定到当天中午，保证 23:55 / 00:05 一定已经过去，且 24h 窗口能覆盖两端。
const realMidday = new Date();
realMidday.setHours(12, 0, 0, 0);
mock.timers.enable({ apis: ['Date'], now: realMidday });

const { buildUsageStats, resetUsageStatsCache } = await import('../src/usage-stats.js');

after(() => {
  mock.timers.reset();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
});

const pad = (n) => String(n).padStart(2, '0');
const dayKeyOf = (ts) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const t0 = new Date(realMidday);
t0.setHours(0, 0, 0, 0);
const crossStart = t0.getTime() - 5 * 60 * 1000;   // 昨天 23:55
const crossEnd = t0.getTime() + 5 * 60 * 1000;     // 今天 00:05
const todayKey = dayKeyOf(realMidday);
const yesterdayKey = dayKeyOf(crossStart);

fs.mkdirSync(path.join(tmp, 'sessions'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'usage-ledger'), { recursive: true });

function writeSession(id, { prompt, completion, calls, searches, tools = [], raws = [] }) {
  const messages = [];
  for (const name of tools) messages.push({ toolCall: { name } });
  for (const r of raws) {
    messages.push({
      raw: {
        model: 'deepseek-flash',
        created: Math.floor(r.at / 1000),
        usage: { prompt_tokens: r.prompt, completion_tokens: r.completion }
      }
    });
  }
  fs.writeFileSync(path.join(tmp, 'sessions', `${id}.json`), JSON.stringify({
    id, chatKey: 'group:cross', model: 'deepseek-flash', vendor: '',
    startedAt: crossStart, endedAt: crossEnd,
    usage: { promptTokens: prompt, completionTokens: completion, totalTokens: prompt + completion, cachedTokens: 0, calls },
    webSearchCount: searches,
    messages
  }), 'utf8');
}

// 无 raw：整段 usage 只能有一个“会话汇总行”，按 endedAt 归属。
writeSession('sess_no_raw', {
  prompt: 1000, completion: 100, calls: 1, searches: 5, tools: ['web_search', 'web_search', 'web_search', 'web_search', 'web_search']
});
// 有 raw：两次调用分别落在 23:55 / 00:05，按会话结束日只应聚合一次。
writeSession('sess_raw', {
  prompt: 200, completion: 20, calls: 2, searches: 3, tools: ['web_search', 'web_search', 'web_search'],
  raws: [
    { at: crossStart, prompt: 100, completion: 10 },
    { at: crossEnd, prompt: 100, completion: 10 }
  ]
});

const ledgerDay = todayKey;
fs.writeFileSync(path.join(tmp, 'usage-ledger', `${ledgerDay}.ndjson`), [
  {
    id: 'sess_no_raw', day: ledgerDay, startedAt: crossStart, endedAt: crossEnd,
    chatKey: 'group:cross', model: 'deepseek-flash', vendor: '',
    calls: 1, promptTokens: 1000, completionTokens: 100, totalTokens: 1100, cachedTokens: 0,
    webSearchCount: 5, toolCounts: { web_search: 5 }
  },
  {
    id: 'sess_raw', day: ledgerDay, startedAt: crossStart, endedAt: crossEnd,
    chatKey: 'group:cross', model: 'deepseek-flash', vendor: '',
    calls: 2, promptTokens: 200, completionTokens: 20, totalTokens: 220, cachedTokens: 0,
    webSearchCount: 3, toolCounts: { web_search: 3 }
  }
].map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

fs.writeFileSync(path.join(tmp, 'usage-today.json'), JSON.stringify({
  dayKey: todayKey,
  promptTokens: 1200,
  completionTokens: 120,
  totalTokens: 1320,
  cachedTokens: 0,
  runs: 2,
  webSearchCount: 8
}), 'utf8');

const EXPECT = {
  promptTokens: 1200,
  completionTokens: 120,
  totalTokens: 1320,
  runs: 3,
  cost: 0.00168,
  searchCount: 8,
  webSearch: 8
};

function assertOnce(stats, label) {
  assert.equal(stats.totals.promptTokens, EXPECT.promptTokens, `${label}: prompt 不能跨零点双计`);
  assert.equal(stats.totals.completionTokens, EXPECT.completionTokens, `${label}: completion 不能跨零点双计`);
  assert.equal(stats.totals.totalTokens, EXPECT.totalTokens, `${label}: total 不能跨零点双计`);
  assert.equal(stats.totals.runs, EXPECT.runs, `${label}: runs 不能跨零点双计`);
  assert.ok(Math.abs(stats.totals.cost - EXPECT.cost) < 1e-9, `${label}: 成本 ${stats.totals.cost} 应为 ${EXPECT.cost}`);
  assert.equal(stats.searchCount, EXPECT.searchCount, `${label}: 搜索数不能双计`);
  assert.equal(stats.toolCounts?.web_search, EXPECT.webSearch, `${label}: web_search 不能双计`);
  const daySum = (stats.days || []).reduce((n, d) => n + (Number(d.totalTokens) || 0), 0);
  if (stats.days?.length) {
    assert.equal(daySum, EXPECT.totalTokens, `${label}: 按天相加必须等于总量，实际 ${daySum}`);
  }
}

test('跨零点 23:55→00:05：7/30/all 快照只算一次', async () => {
  resetUsageStatsCache();
  for (const range of ['7', '30', 'all']) {
    const stats = await buildUsageStats({ range, force: true });
    assertOnce(stats, `range=${range}`);
    // 昨天没有该会话的数据日；如果出现，说明它被错误地记在开始日。
    assert.equal((stats.days || []).some((d) => (d.day || d.key) === yesterdayKey && (Number(d.totalTokens) || 0) > 0), false,
      `range=${range}: 跨零点会话不应在开始日 ${yesterdayKey} 再出现`);
  }
});

test('跨零点 23:55→00:05：24h 实时路径只算一次', async () => {
  resetUsageStatsCache();
  const stats = await buildUsageStats({ range: '24h', force: true });
  assertOnce(stats, 'range=24h');
});

test('跨零点 23:55→00:05：today 只算一次', async () => {
  resetUsageStatsCache();
  const stats = await buildUsageStats({ range: 'today', force: true });
  assertOnce(stats, 'range=today');
});
