// 回归 BUG-1（2026-11-17）：手动重试同一会话，用量不能被重复计入。
//
// 触发链：会话首次跑了几轮花了 token 但没发言 → finish('error') 结算一次 →
// 用户点重试，orchestrator #resetSessionForRetry 把已结算的 usage 归档进
// retriedUsage、清空 usage → 重试成功 finish('done') 再结算一次。
// 修复前：两次都按全量 eff 累加 → today/totals 虚高（多计首次那段）。
// 修复后：会话带 billedUsage 基线，只结算 delta，账本按总量增长更新。
//
// 用真实 SessionRegistry 走完整条链，不 mock 内部方法。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-retry-billing-'));
process.env.QQ_AGENT_DATA_DIR = TMP;
fs.mkdirSync(TMP, { recursive: true });

// 遥测首次上报会真发 fetch，拦掉避免网络噪音
const REAL_FETCH = globalThis.fetch;
globalThis.fetch = async () => ({ ok: true, status: 200 });

const { SessionRegistry } = await import('../src/sessions.js');

after(() => {
  globalThis.fetch = REAL_FETCH;
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

const todayFile = () => path.join(TMP, 'usage-today.json');
const totalsFile = () => path.join(TMP, 'telemetry-totals.json');
const ledgerDir = () => path.join(TMP, 'usage-ledger');
function read(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }

// 复刻 orchestrator.js #resetSessionForRetry 的 usage 归档动作（1383-1402）
function archiveForRetry(s) {
  if (s.usage && Number(s.usage.totalTokens) > 0) {
    const prev = s.retriedUsage || { promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, calls: 0 };
    s.retriedUsage = {
      promptTokens: (Number(prev.promptTokens) || 0) + (Number(s.usage.promptTokens) || 0),
      completionTokens: (Number(prev.completionTokens) || 0) + (Number(s.usage.completionTokens) || 0),
      cachedTokens: (Number(prev.cachedTokens) || 0) + (Number(s.usage.cachedTokens) || 0),
      totalTokens: (Number(prev.totalTokens) || 0) + (Number(s.usage.totalTokens) || 0),
      calls: (Number(prev.calls) || 0) + (Number(s.usage.calls) || 0)
    };
  }
  s.messages = [];
  s.usage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, calls: 0 };
}

test('手动重试：today/totals/账本都只结算各段真实增量，总量 = 44000+11000', () => {
  const reg = new SessionRegistry(0);

  // ① 首次运行：4 轮调用共 44000，没发言，最终 error
  const s = reg.create({ chatKey: 'g1', trigger: 'message', triggerSummary: 'hi' });
  s.usage = { promptTokens: 40000, completionTokens: 4000, cachedTokens: 0, totalTokens: 44000, calls: 4 };
  s.messages = [
    { raw: { usage: { prompt_tokens: 10000, completion_tokens: 1000 } }, toolCall: { name: 'web_search' } },
    { raw: { usage: { prompt_tokens: 10000, completion_tokens: 1000 } } },
    { raw: { usage: { prompt_tokens: 10000, completion_tokens: 1000 } } },
    { raw: { usage: { prompt_tokens: 10000, completion_tokens: 1000 } } }
  ];
  s.webSearchCount = 1;
  reg.finish(s.id, 'error', 'rate limit');

  const afterFirst = read(todayFile());
  assert.equal(afterFirst.totalTokens, 44000, '首次 error 应结算 44000');
  assert.equal(afterFirst.runs, 1, '首次计 1 个会话');
  assert.equal(afterFirst.webSearchCount, 1);
  assert.equal(read(totalsFile()).totalTokens, 44000);
  assert.equal(read(totalsFile()).calls, 4);

  // ② 手动重试：复活同一 id，归档已结算用量，清空 usage
  const live = reg.current.get(s.id) || reg.get(s.id);
  assert.ok(live, '已结束会话应能从磁盘/内存取回');
  archiveForRetry(live);
  live.status = 'running';
  live.endedAt = null;
  reg.current.set(live.id, live);

  // ③ 重试成功：新花 11000（1 次调用，1 次工具），finish('done')
  live.usage = { promptTokens: 10000, completionTokens: 1000, cachedTokens: 0, totalTokens: 11000, calls: 1 };
  live.messages = [{ raw: { usage: { prompt_tokens: 10000, completion_tokens: 1000 } }, toolCall: { name: 'web_fetch' } }];
  live.webSearchCount = 2;
  reg.finish(live.id, 'done');

  const afterRetry = read(todayFile());
  assert.equal(afterRetry.totalTokens, 55000, '重试后 today 总用量应为 44000+11000=55000，不得重复计首次');
  assert.equal(afterRetry.runs, 1, '同一会话重试不重复计 runs');
  assert.equal(afterRetry.webSearchCount, 2, '搜索次数只累加增量（1→2，不是 1+2=3）');

  const totals = read(totalsFile());
  assert.equal(totals.totalTokens, 55000, 'telemetry-totals 同样只结算增量');
  assert.equal(totals.calls, 5, 'LLM 调用次数 4+1=5，不得重复');
  assert.equal(totals.toolCounts.web_search, 1);
  assert.equal(totals.toolCounts.web_fetch, 1, '重试新增的工具调用要计入');

  // ④ 账本：按会话 id 幂等，但总量从 44000 更新到 55000
  const dayKey = new Date().toLocaleDateString('sv-SE');
  const ledgerRows = fs.readdirSync(ledgerDir())
    .filter((f) => f.endsWith('.ndjson'))
    .flatMap((f) => fs.readFileSync(path.join(ledgerDir(), f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));
  const mine = ledgerRows.filter((r) => r.id === s.id);
  assert.equal(mine.length, 1, '账本同一会话只留一行（幂等，不重复行）');
  assert.equal(mine[0].totalTokens, 55000, '账本总量应更新为重试后的 55000，不能停在 44000');
  assert.equal(mine[0].calls, 5);
});

test('连续两次重试：总量仍等于各段之和，不层层累加', () => {
  const reg = new SessionRegistry(0);
  const s = reg.create({ chatKey: 'g2', trigger: 'message', triggerSummary: 'hi' });
  s.usage = { promptTokens: 10000, completionTokens: 1000, cachedTokens: 0, totalTokens: 11000, calls: 1 };
  s.messages = [{ raw: { usage: { prompt_tokens: 10000, completion_tokens: 1000 } } }];
  reg.finish(s.id, 'error', 'e1');

  // 重试1：又 error，花 11000
  let live = reg.get(s.id);
  archiveForRetry(live);
  live.status = 'running'; live.endedAt = null; reg.current.set(live.id, live);
  live.usage = { promptTokens: 10000, completionTokens: 1000, cachedTokens: 0, totalTokens: 11000, calls: 1 };
  live.messages = [{ raw: { usage: { prompt_tokens: 10000, completion_tokens: 1000 } } }];
  reg.finish(live.id, 'error', 'e2');

  // 重试2：成功，花 11000
  live = reg.get(s.id);
  archiveForRetry(live);
  live.status = 'running'; live.endedAt = null; reg.current.set(live.id, live);
  live.usage = { promptTokens: 10000, completionTokens: 1000, cachedTokens: 0, totalTokens: 11000, calls: 1 };
  live.messages = [{ raw: { usage: { prompt_tokens: 10000, completion_tokens: 1000 } } }];
  reg.finish(live.id, 'done');

  // 三段各 11000 = 33000；累计 today 里含 g1 的 55000，故这里只看增量相对基线
  const totals = read(totalsFile());
  // g1=55000 + g2=33000 = 88000
  assert.equal(totals.totalTokens, 88000, '两段重试都不能重复累加');
  assert.equal(totals.calls, 8, 'g1 5 次 + g2 3 次 = 8 次');
  const after = read(todayFile());
  assert.equal(after.runs, 2, '两个会话各计 1 次 runs，重试不加');
});
