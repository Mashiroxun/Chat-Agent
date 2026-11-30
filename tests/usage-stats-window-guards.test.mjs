// 回归测试：用量统计的窗口口径（2026-11-18）
//
// 锁三件事：
//   1. 工具调用计数 = 会话文件的 + 账本里「文件已不在」的，各算一次（不能双算）
//   2. '24h' 滚动窗口只认窗口内的量：窗口外的账本记录既不逐条补、也不进聚合补差
//   3. 跨零点会话的搜索数只算一次（文件按开始日归日、账本按结束日归日，
//      逐日对账会在两端各补一次 → 窗口总量翻倍）
//
// ⚠️ 时间边界：午夜后 45 分钟内运行时「现在 - 半小时」会落到昨天，期望值
//    不再确定 —— 这种情况跳过（t.skip），白天运行不受影响。
// 2026-11-26 更正：45 分钟这个守卫**标定错了**。24h 用例把 sess_b 放在「现在 - 2 小时」，
//    并要求它落在 24h 窗口内、且归到**今天**的账本日；而 24h 窗口起点总在昨天中途，
//    昨天属于「半天包含日」会被 isStartPartial 跳过。所以必须「今天已过 2 小时」才成立。
//    实测 00:51 跑：昨天整天被跳过，searchCount 只有 sess_a(2)+sess_cross(1)=3，
//    断言要 6 必然失败（与业务代码无关，纯时间边界）。守卫改为 3 小时。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-agent-usage-win-'));
process.env.QQ_AGENT_DATA_DIR = tmp;

const { collectUsageRows, resetUsageStatsCache, __testUsageDaily } = await import('../src/usage-stats.js');

after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

const fragile = (() => {
  const t0 = new Date(); t0.setHours(0, 0, 0, 0);
  // 3 小时 = 用例里最大的"今天内偏移"(2h) + 余量；小于这个值今天还不够长，
  // 「现在 - 2 小时」会落到昨天，而昨天是 24h 窗口的半天包含日（被跳过）。
  return Date.now() - t0.getTime() < 3 * 60 * 60 * 1000;
})();
const skipIfFragile = fragile ? '午夜后 45 分钟内时间边界不稳定，跳过' : false;

/** 本地时区 YYYY-MM-DD（与统计侧同口径）。 */
function dayKeyOf(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

const H = 60 * 60 * 1000;
const now = () => Date.now();

function dataDir() { return tmp; }

/** 清空数据目录（每个用例自建数据，避免互相污染）。 */
function clean() {
  for (const sub of ['sessions', 'usage-ledger']) {
    const d = path.join(tmp, sub);
    fs.rmSync(d, { recursive: true, force: true });
    fs.mkdirSync(d, { recursive: true });
  }
  for (const f of ['usage-daily.json', 'usage-archived-days.json', 'usage-today.json']) {
    fs.rmSync(path.join(tmp, f), { force: true });
  }
  resetUsageStatsCache();
}

/** 写一个会话文件（带逐次 raw 调用行 + 工具调用）。 */
function writeSession(id, { startedAt, searches = 0, tools = [], calls = [] }) {
  const messages = [];
  for (const name of tools) messages.push({ toolCall: { name } });
  for (const c of calls) {
    messages.push({ raw: { usage: { prompt_tokens: c.prompt, completion_tokens: c.completion }, created: Math.floor(c.at / 1000), model: 'test-model' } });
  }
  fs.writeFileSync(path.join(tmp, 'sessions', `${id}.json`), JSON.stringify({
    id, chatKey: 'group:700', model: 'test-model', vendor: '',
    startedAt,
    usage: {
      promptTokens: calls.reduce((n, c) => n + c.prompt, 0),
      completionTokens: calls.reduce((n, c) => n + c.completion, 0),
      totalTokens: calls.reduce((n, c) => n + c.prompt + c.completion, 0),
      cachedTokens: 0, calls: calls.length
    },
    webSearchCount: searches,
    messages
  }), 'utf8');
}

/** 追加一条账本记录（day 由 endedAt 决定）。 */
function appendLedger(rec) {
  const file = path.join(tmp, 'usage-ledger', `${rec.day}.ndjson`);
  fs.appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8');
}

function ledgerRec(id, { endedAt, prompt, completion, calls = 1, searches = 0, tools = {} }) {
  return {
    id, day: dayKeyOf(endedAt), startedAt: endedAt - 60_000, endedAt,
    chatKey: 'group:700', model: 'test-model', vendor: '',
    calls, promptTokens: prompt, completionTokens: completion,
    totalTokens: prompt + completion, cachedTokens: 0,
    webSearchCount: searches, toolCounts: tools
  };
}

/** 跨零点会话：昨天 23:55 开始、今天 00:05 结束。 */
function addCrossSession() {
  const t0 = new Date(); t0.setHours(0, 0, 0, 0);
  const crossStart = t0.getTime() - 5 * 60 * 1000;
  const crossEnd = t0.getTime() + 5 * 60 * 1000;
  writeSession('sess_cross', {
    startedAt: crossStart, searches: 1, tools: ['web_search'],
    calls: [{ at: crossEnd, prompt: 40, completion: 4 }]
  });
  appendLedger(ledgerRec('sess_cross', { endedAt: crossEnd, prompt: 40, completion: 4, calls: 1, searches: 1, tools: { web_search: 1 } }));
}

test('today：工具计数 = 文件 2 + 被裁 3，不能双算；搜索数 5；被裁会话的 token 补回', { skip: skipIfFragile }, async () => {
  clean();
  const t = now();
  writeSession('sess_a', {
    startedAt: t - 10 * 60 * 1000, searches: 2, tools: ['web_search', 'web_search'],
    calls: [{ at: t - 9 * 60 * 1000, prompt: 60, completion: 5 }, { at: t - 8 * 60 * 1000, prompt: 60, completion: 5 }]
  });
  appendLedger(ledgerRec('sess_a', { endedAt: t - 8 * 60 * 1000, prompt: 120, completion: 10, calls: 2, searches: 2, tools: { web_search: 2 } }));
  appendLedger(ledgerRec('sess_b', { endedAt: t - 30 * 60 * 1000, prompt: 50, completion: 10, calls: 4, searches: 3, tools: { web_search: 3, get_weather: 1 } }));

  const { rows, searchCount, toolCounts } = await collectUsageRows({ range: 'today' });
  assert.equal(toolCounts.web_search, 5, `web_search 应为 2+3=5，实际 ${JSON.stringify(toolCounts)}（双算会得 8）`);
  assert.equal(toolCounts.get_weather, 1, `get_weather 应为 1（双算会得 2）`);
  assert.equal(searchCount, 5, `搜索数应为 2+3=5，实际 ${searchCount}`);
  const bRow = rows.find((r) => r.sessionId === 'sess_b');
  assert.ok(bRow, '被裁会话 sess_b 应有一条补回行');
  assert.equal(bRow.promptTokens, 50);
  assert.equal(bRow.runs, 4, '补回行应带真实调用次数');
});

test('24h：窗口外的账本记录不逐条补、也不进聚合补差（半天包含的日子跳过对账）', { skip: skipIfFragile }, async () => {
  clean();
  const t = now();
  writeSession('sess_a', {
    startedAt: t - 10 * 60 * 1000, searches: 2, tools: ['web_search', 'web_search'],
    calls: [{ at: t - 9 * 60 * 1000, prompt: 60, completion: 5 }]
  });
  appendLedger(ledgerRec('sess_a', { endedAt: t - 9 * 60 * 1000, prompt: 60, completion: 5, calls: 1, searches: 2, tools: { web_search: 2 } }));
  appendLedger(ledgerRec('sess_b', { endedAt: t - 2 * H, prompt: 50, completion: 10, calls: 4, searches: 3, tools: { web_search: 3, get_weather: 1 } }));
  appendLedger(ledgerRec('sess_c', { endedAt: t - 25 * H, prompt: 777, completion: 11, calls: 1, searches: 2, tools: { web_search: 2 } }));
  appendLedger(ledgerRec('sess_d', { endedAt: t - 25 * H, prompt: 999, completion: 13, calls: 1, searches: 1, tools: { get_weather: 1 } }));
  addCrossSession();

  const { rows, searchCount, toolCounts } = await collectUsageRows({ range: '24h' });
  assert.ok(!rows.some((r) => r.sessionId === 'sess_c' || r.sessionId === 'sess_d'), '窗口外的 sess_c/sess_d 不应被逐条补回');
  const flat = rows.map((r) => `${r.sessionId || '(gap)'}:${r.promptTokens}`).join(' ');
  assert.ok(!rows.some((r) => Number(r.promptTokens) >= 700), `不应出现窗口外的聚合补差行（777/999），实际行：${flat}`);
  assert.ok(rows.some((r) => r.sessionId === 'sess_b'), '窗口内的 sess_b（2 小时前）仍应补回');
  // 搜索/工具：窗口内真值 = a2 + b3 + cross1 = 6（c/d 在窗口外，一概不进）
  assert.equal(searchCount, 6, `24h 搜索数应为 6，实际 ${searchCount}`);
  assert.equal(toolCounts.web_search, 6, `web_search 应为 6，实际 ${JSON.stringify(toolCounts)}`);
  assert.equal(toolCounts.get_weather, 1, `get_weather 应为 1，实际 ${toolCounts.get_weather}`);
});

test('24h：快照路径（按自然日聚合）对滚动窗口不适用，应回落实时路径', async () => {
  clean();
  const r = await __testUsageDaily().buildUsageStatsWithSnapshots({ range: '24h' });
  assert.equal(r.stats, null, '24h 不应走按日快照（会把窗口起点那天的全天都算进来）');
});

test('同一会话账本行跨天重复：token/工具计数只补一次', async () => {
  clean();
  const t = now();
  const rec = ledgerRec('sess_dup', { endedAt: t - H, prompt: 100, completion: 10, calls: 1, searches: 2, tools: { web_search: 2 } });
  appendLedger(rec);
  appendLedger({ ...rec, day: dayKeyOf(t - 25 * H) });   // 模拟旧行残留到前一天文件
  const { rows, toolCounts } = await collectUsageRows({ range: '24h' });
  const dup = rows.filter((r) => r.sessionId === 'sess_dup');
  assert.equal(dup.length, 1, '逐会话补行不能出现两行');
  assert.equal(toolCounts.web_search, 2, '工具计数不能翻倍');
});

test('跨零点会话：搜索数只算一次（窗口级预算封顶）', { skip: skipIfFragile }, async () => {
  clean();
  const t = now();
  writeSession('sess_a', {
    startedAt: t - 10 * 60 * 1000, searches: 2, tools: ['web_search', 'web_search'],
    calls: [{ at: t - 9 * 60 * 1000, prompt: 60, completion: 5 }]
  });
  appendLedger(ledgerRec('sess_a', { endedAt: t - 9 * 60 * 1000, prompt: 60, completion: 5, calls: 1, searches: 2, tools: { web_search: 2 } }));
  appendLedger(ledgerRec('sess_b', { endedAt: t - 2 * H, prompt: 50, completion: 10, calls: 4, searches: 3, tools: { web_search: 3, get_weather: 1 } }));
  appendLedger(ledgerRec('sess_c', { endedAt: t - 25 * H, prompt: 777, completion: 11, calls: 1, searches: 2, tools: { web_search: 2 } }));
  appendLedger(ledgerRec('sess_d', { endedAt: t - 25 * H, prompt: 999, completion: 13, calls: 1, searches: 1, tools: { get_weather: 1 } }));
  addCrossSession();

  const { searchCount, toolCounts } = await collectUsageRows({ range: '7' });
  // 窗口内（7 天）真实搜索总数 = a2 + b3 + c2 + d1 + cross1 = 9
  assert.equal(searchCount, 9, `跨零点会话的搜索数不能两头各补一次（双算会得 10），实际 ${searchCount}`);
  // 工具：文件（a2 + cross1）+ 被裁（b3 + c2 + d 的 get_weather1）
  assert.equal(toolCounts.web_search, 8, `web_search 应为 8，实际 ${JSON.stringify(toolCounts)}`);
  assert.equal(toolCounts.get_weather, 2, `get_weather 应为 2，实际 ${toolCounts.get_weather}`);
});
