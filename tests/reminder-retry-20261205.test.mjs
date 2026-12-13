// 2026-12-05 回归测试：提醒重试收敛（行为级）
//
// 背景：#fireReminder 只要有一片分片命中去重就抛"被去重跳过"。多片提醒某片失败后，
// 下一轮补发成功时，上一轮已送达的分片必然命中去重 → 整条被误判成"被跳过"、永不
// markFired；各片去重窗口错开到期 → 每 2 分钟整条重发一遍，直到重启。
//
// 这里用真实的 Orchestrator（提醒调度）+ SendQueue（去重/记账）+ ReminderStore，
// 只把协议端换成假的；用虚拟时钟把"20 秒一轮"压缩成 1 毫秒。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-reminder-retry-'));
process.env.QQ_AGENT_DATA_DIR = tmpDir;

// ── 虚拟时钟：来自 orchestrator.js 的提醒 tick 一次推进 20 秒 ────────────
const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
const realNow = Date.now.bind(Date);
const realError = console.error;
const realWarn = console.warn;
let virt = 0;
let tick = 0;
Date.now = () => realNow() + virt;
globalThis.setTimeout = (fn, ms = 0, ...a) => {
  if (ms === 20000 || ms === 5000) {
    const caller = String(new Error().stack || '').split('\n')[2] || '';
    if (caller.includes('orchestrator.js')) {
      if (ms === 20000) virt += 20000;   // 一轮 tick = 20 秒
      tick += 1;
      const n = tick;
      return realSetTimeout(() => { tick = n; fn(...a); }, 1);
    }
  }
  return realSetTimeout(fn, ms, ...a);
};
console.error = () => {};
console.warn = () => {};

after(() => {
  globalThis.setTimeout = realSetTimeout;
  Date.now = realNow;
  console.error = realError;
  console.warn = realWarn;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const { updateConfig } = await import('../src/config.js');
const { logger } = await import('../src/logger.js');
const { Orchestrator } = await import('../src/orchestrator.js');
const { SendQueue } = await import('../src/sender.js');
const { ReminderStore } = await import('../src/reminders.js');

const KEY = 'group:6001';
const TIMEOUT_MSG = 'OneBot send_group_msg 超时（30 秒未完成）：TimeoutError: The operation was aborted due to timeout';

/** 截获 logger 里与提醒有关的日志行（调度循环的重试日志走 logger 落盘，不走 console）。 */
function spyReminderLogs() {
  const lines = [];
  const origInfo = logger.info;
  const origWarn = logger.warn;
  logger.info = (module, ...args) => { const t = args.map(String).join(' '); if (String(module) === 'orchestrator' && t.includes('[reminder]')) lines.push({ level: 'info', text: t }); return origInfo.call(logger, module, ...args); };
  logger.warn = (module, ...args) => { const t = args.map(String).join(' '); if (String(module) === 'orchestrator' && t.includes('[reminder]')) lines.push({ level: 'warn', text: t }); return origWarn.call(logger, module, ...args); };
  return { lines, restore: () => { logger.info = origInfo; logger.warn = origWarn; } };
}

/**
 * 跑一个提醒场景直到全部提醒 fired（或跑满 maxTicks）。
 * @returns {{delivered:Array, reminders:ReminderStore, ids:string[], ticks:number, countOf:(ch:string)=>number}}
 */
async function runScenario({ text, hardSplitAt = 4000, dedupeWindowMs = 30000, failPlan = null, twins = 1, maxTicks = 12, logs = null }) {
  updateConfig({ allow: { groups: ['6001'] }, allowAllWhenEmpty: false, send: { hardSplitAt, dedupeWindowMs } });
  const delivered = [];      // { tick, label } —— label 取分片末字符，便于分辨
  let calls = 0;
  let mid = 0;
  const onebot = {
    selfId: '100086',
    async sendText(_kind, _id, part) {
      calls += 1;
      const plan = failPlan ? failPlan(calls, String(part)) : null;
      if (plan) throw new Error(plan);
      delivered.push({ tick, label: String(part).at(-1) });
      return { message_id: ++mid };
    },
    async call() { return {}; }
  };
  const sender = new SendQueue({ onebot, store: { appendSelf() {} }, log: null });
  const reminders = new ReminderStore();
  // 隔离：ReminderStore 落盘在同一个数据目录 —— 上一个场景若没收敛（回归时），它未触发的提醒会被这里
  // 读到并抢先发送，把失败原因搅混（变异验证时实测：后面两个场景因此报出不相干的断言）。场景之间
  // 互不相干，先把遗留的清掉。
  for (const r of reminders.pending()) reminders.cancel(r.id);
  const ids = [];
  for (let n = 0; n < twins; n += 1) {
    ids.push(reminders.add({ chatKey: KEY, text, dueAt: Date.now() - 1000, createdBy: 'test' }).id);
  }
  const orch = new Orchestrator({
    store: { peekUnread: () => [], markAllRead: () => 0, getChatMeta: () => ({ unread: 0, lastTs: 0 }), appendSelf() {}, listChats: () => [] },
    memory: {},
    sender,
    sessions: { current: new Map(), get: () => null, update() {}, finish() {}, create: () => ({ id: 'stub' }) },
    onebot,
    emit: () => {},
    reminders,
    videoReader: null
  });
  const startTick = tick;
  orch.startReminderLoop();
  await new Promise((resolve) => {
    const poll = realSetInterval(() => {
      const allFired = ids.every((id) => reminders.reminders.find((x) => x.id === id)?.fired === true);
      if (allFired || tick - startTick >= maxTicks) { realClearInterval(poll); resolve(); }
    }, 30);
  });
  orch.stopReminderLoop();
  // 等在途的发送链落定，避免下一个场景的假协议端被上一轮的尾巴打到
  await new Promise((resolve) => realSetTimeout(resolve, 1500));
  const fired = Object.fromEntries(ids.map((id) => [id, reminders.reminders.find((x) => x.id === id)?.fired === true]));
  // tick 是跨场景累计的全局轮次，这里换算成"本场景的第几轮"
  const rel = delivered.map((d) => ({ ...d, tick: d.tick - startTick }));
  return { delivered: rel, fired, ids, ticks: tick - startTick, countOf: (ch) => rel.filter((d) => d.label === ch).length };
}

// 多片提醒："⏰ 提醒：" 前缀 + 这段文本在 hardSplitAt=10 下切成 3 片，末字符分别是 A / B / C
const LONG_TEXT = 'A'.repeat(10) + 'B'.repeat(10) + 'CCCCC';

test('多片提醒某片失败后重试成功：每片恰好送达一次，且立即标记已触发', async () => {
  // 全局第 3 次发送（第 1 轮的第 3 片）失败一次
  const r = await runScenario({ text: LONG_TEXT, hardSplitAt: 10, failPlan: (n) => (n === 3 ? '模拟：第 3 片发送失败' : null) });
  assert.equal(r.countOf('A'), 1, 'A 片只应送达一次');
  assert.equal(r.countOf('B'), 1, 'B 片只应送达一次');
  assert.equal(r.countOf('C'), 1, 'C 片只应送达一次');
  assert.ok(Object.values(r.fired).every(Boolean), `提醒应已标记触发（实际送达轮次 ${JSON.stringify(r.delivered.map((d) => [d.label, d.tick]))}）`);
  // 修复前：第 2 轮补发成功却被判成"被跳过"，随后第 7、8、13、14… 轮整条重发，永不收敛
  assert.deepEqual(r.delivered.map((d) => d.tick), [1, 1, 2], 'A、B 第 1 轮，C 第 2 轮补发，之后不再有任何真实发送');
});

test('多片提醒 + 全局去重关闭：提醒自己的 120 秒窗口仍然生效，不重复发片', async () => {
  const r = await runScenario({
    text: LONG_TEXT, hardSplitAt: 10, dedupeWindowMs: 0,
    failPlan: (n) => (n === 3 ? '模拟：第 3 片发送失败' : null)
  });
  assert.equal(r.countOf('A'), 1, '全局去重=0 时 A 片也不应重发');
  assert.equal(r.countOf('B'), 1, '全局去重=0 时 B 片也不应重发');
  assert.equal(r.countOf('C'), 1);
  assert.ok(Object.values(r.fired).every(Boolean), '提醒应已标记触发');
});

test('单片提醒首次发送"结果不确定"：窗口内不重复发，窗口后补发一次，日志说明原因', async () => {
  const spy = spyReminderLogs();
  try {
    const r = await runScenario({ text: '起来活动一下', failPlan: (n) => (n === 1 ? TIMEOUT_MSG : null) });
    assert.equal(r.countOf('下'), 1, '整条提醒只应真实送达一次');
    assert.ok(Object.values(r.fired).every(Boolean), '提醒应已标记触发');
    // 调度日志走 logger（落盘）：一条说明"结果不确定"的 warn，其余等待轮不重复刷屏
    const warns = spy.lines.filter((l) => l.level === 'warn');
    assert.equal(warns.length, 1, `失败日志应限频为 1 条（实际 ${warns.length}）`);
    assert.match(warns[0]?.text ?? '', /结果不确定/);
  } finally { spy.restore(); }
});

test('单片提醒 + 全局去重关闭：首次发送"结果不确定"同样等窗口过去再补发，不会 20 秒后原样重发', async () => {
  // 改前 #markSent 只看全局 send.dedupeWindowMs：全局 = 0 时连提醒自己要求的 120 秒窗口也被关掉，
  // 第 2 轮（20 秒后）就会把"可能其实已经送达"的那条再发一遍。
  const r = await runScenario({
    text: '起来活动一下', dedupeWindowMs: 0,
    failPlan: (n) => (n === 1 ? TIMEOUT_MSG : null)
  });
  assert.ok(Object.values(r.fired).every(Boolean), '提醒应已标记触发');
  assert.equal(r.delivered.length, 1, `只应真实送达一次（实际 ${JSON.stringify(r.delivered)}）`);
  assert.ok(r.delivered[0].tick >= 6, `补发应发生在去重窗口（120 秒 = 6 轮）之后（实际第 ${r.delivered[0].tick} 轮）`);
});

test('两条同文提醒同时到点：第二条等去重窗口过去后再发，各送达一次', async () => {
  const r = await runScenario({ text: '去倒垃圾', twins: 2 });
  assert.equal(r.countOf('圾'), 2, '两条提醒各真实送达一次');
  assert.ok(Object.values(r.fired).every(Boolean), '两条提醒都应已标记触发');
  const firstTicks = r.delivered.map((d) => d.tick);
  assert.equal(firstTicks[0], 1, '第一条在第 1 轮发出');
  assert.ok(firstTicks[1] >= 6, `第二条应等去重窗口（120 秒 = 6 轮）过去后再发（实际第 ${firstTicks[1]} 轮）`);
});

test('发送队列：超时类失败带 uncertain 标记，确定性失败不带', async () => {
  updateConfig({ allow: { groups: ['6001'] }, allowAllWhenEmpty: false, send: { hardSplitAt: 4000, dedupeWindowMs: 30000 } });
  const make = (behavior) => {
    let n = 0;
    const onebot = {
      selfId: '100086',
      async sendText() { n += 1; return behavior(n); },
      async call() { return {}; }
    };
    return new SendQueue({ onebot, store: { appendSelf() {} }, log: null });
  };
  // 全败 + 超时：抛出的错误带 uncertain
  const s1 = make(() => { throw new Error(TIMEOUT_MSG); });
  await assert.rejects(s1.sendTextBatch(KEY, ['hello']), (e) => e?.uncertain === true, '全败且结果不确定时应带 uncertain');
  // 全败 + 确定性失败：不带
  const s2 = make(() => { throw new Error('OneBot send_group_msg HTTP 400'); });
  await assert.rejects(s2.sendTextBatch(KEY, ['hello']), (e) => e?.uncertain === undefined, '确定性失败不应带 uncertain');
  // 部分失败：failed[] 里对应分片带 uncertain
  updateConfig({ send: { hardSplitAt: 10 } });
  const s3 = make((n) => { if (n === 3) throw new Error(TIMEOUT_MSG); return { message_id: n }; });
  const r3 = await s3.sendTextBatch(KEY, [LONG_TEXT], { dedupeWindowMs: 120000 });
  assert.equal(r3.failed.length, 1, '应只有第 3 片失败');
  assert.equal(r3.failed[0].index, 2);
  assert.equal(r3.failed[0].uncertain, true, '失败分片应带 uncertain');
  assert.equal(r3.sent.length, 2);
  assert.ok(r3.sent.every((s) => !s.deduped), '首次发送的分片不是去重命中');
});
