// 匿名用量遥测：周期性把"调用次数 + token 用量"快照发到 kondius.cn，供官网做总览统计。
//
// 隐私红线：payload 只有 随机 installId + 版本号 + 四个计数器 + 匿名工具名计数。
//   不含 QQ 号、群号、昵称、聊天内容、机器信息、IP（IP 只在服务器内存里做限流，不落库）。
// 去重原理：服务器按 installId 覆盖式 upsert —— 同一客户端无论发多少次都只算一份，
//   彻底避免"一个用户的客户端发送多份"。覆盖安装/重装系统后 data 目录还在 → installId 不变。
//
// 2026-11-15（拟并入 0.4.9.5）：修「下载多、遥测少」的触发时机缺陷。
//   原先只有「启动 90 秒」+「之后每 6 小时」两次机会，而 telemetry-totals.json
//   要等首次会话结束才落盘（sessions.js #bumpTodayUsage）。新装用户在 90 秒时
//   几乎必然还没配好 API、没跑完首次对话 → 首报因 calls=0 直接 return，
//   数据就绪后却要再等 6 小时才发；期间退出当天根本不进遥测。
//   现在由 sessions.js 在首次写出 totals 后调用 reportOnFirstUsage() 立即补发一次，
//   并把每次上报的结果写进 telemetry-last.json，避免以后再靠「日志里没有失败记录」
//   去猜链路是否正常（成功时本来就不写日志）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, ROOT, getConfig } from './config.js';
import { atomicWriteJson } from './atomic-write.js';
import { logger } from './logger.js';

// 2026-11-29 修（NUM-1-2）：计数一律用安全整数钳制，不用 `Number(n) | 0`。
// 按位或会把数值强制转 int32：4294967297→1、[2^31,2^32)→负数被丢弃，
// 让匿名统计严重失真。这里夹到 [0, MAX_SAFE_INTEGER]，非数/NaN 归零。
export function safeCount(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), Number.MAX_SAFE_INTEGER);
}

const REPORT_URL = 'https://kondius.cn/qq-agent/api/telemetry';
const INTERVAL_MS = 6 * 3600 * 1000;   // 之后每 6 小时一次
const FIRST_DELAY_MS = 90 * 1000;      // 启动 90 秒后发第一次（避开启动高峰）
const RETRY_DELAY_MS = 15 * 1000;      // 上次上报失败：启动 15 秒后尽快补一次

const ID_FILE = path.join(DATA_DIR, 'telemetry.json');
const TOTALS_FILE = path.join(DATA_DIR, 'telemetry-totals.json');
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
const LAST_FILE = path.join(DATA_DIR, 'telemetry-last.json');

/**
 * 一个会话里的 LLM 调用次数（与用量页同口径：带 token 用量的 raw 条目数）。
 * 2026-11-25 修（P2）：旧实现只认 OpenAI 的 prompt_tokens/completion_tokens，
 * 漏掉 Anthropic / Responses 的 input_tokens/output_tokens 和 Gemini 的
 * usageMetadata.promptTokenCount —— 用量页 rawUsageOf 早已嗅探四种协议，
 * 这里自称"同口径"却只数出 OpenAI，重建路径上混合协议的 calls 少算。
 */
function countLlmCalls(s) {
  let n = 0;
  for (const m of (s?.messages || [])) {
    const raw = m?.raw;
    if (!raw || typeof raw !== 'object') continue;
    const u = (raw.usage && typeof raw.usage === 'object') ? raw.usage : {};
    const g = (raw.usageMetadata && typeof raw.usageMetadata === 'object') ? raw.usageMetadata : {};
    const prompt = (Number(u.prompt_tokens) || 0) || (Number(u.input_tokens) || 0) || (Number(g.promptTokenCount) || 0);
    const completion = (Number(u.completion_tokens) || 0) || (Number(u.output_tokens) || 0)
      || (Number(g.candidatesTokenCount) || 0) + (Number(g.thoughtsTokenCount) || 0);
    if (prompt + completion > 0) n += 1;
  }
  return n;
}

/**
 * 落盘「最近一次上报的结果」，供排障与 UI 自查。
 * 只记时间、成功与否、原因、HTTP 状态、截断后的错误摘要；
 * 不写 installId、不写路径、不写任何账号/聊天信息。
 * 状态文件本身不是关键数据：写失败绝不能反过来影响上报主流程。
 */
function writeLast(state) {
  atomicWriteJson(LAST_FILE, { at: new Date().toISOString(), ...state });
}

/** 读取最近一次上报结果；文件不存在/损坏时返回 null。 */
export function lastReportState() {
  try { return JSON.parse(fs.readFileSync(LAST_FILE, 'utf8')); } catch { return null; }
}

/**
 * 读累计总量；文件不存在（老用户升级后首次上报）就从历史会话文件重建一次。
 * 重建结果写回文件，之后的会话结束累加（sessions.js）会接着这个基数走。
 */
function loadTotals() {
  try { return JSON.parse(fs.readFileSync(TOTALS_FILE, 'utf8')); } catch { /* 需要重建 */ }
  const t = { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, toolCounts: {} };

  // 优先走会话索引缓存（2026-10-07 改）。
  //
  // 原实现是**全量重扫 sessions/**：readdirSync + 逐个 readFileSync + JSON.parse。
  // 实测当前 data/sessions 已是 185MB / 1963 个文件 —— sessions.js 自己的注释就写着
  // "2277 个文件 / 178MB 要 25 秒"。而 loadTotals() 是在 report() 的 setTimeout
  // 回调里跑的，也就是**同步阻塞主线程 20+ 秒**，期间界面完全无响应。
  //
  // session-index-cache.json（v3）里已经包含每条会话的 usage 与 toolCallCounts 摘要 ——
  // 这正是为此准备的，不需要读全文。它不可用时（老版本缓存 / 损坏）才回退到全量重扫。
  const fromIndex = loadTotalsFromIndex();
  if (fromIndex) {
    atomicWriteJson(TOTALS_FILE, fromIndex);
    return fromIndex;
  }

  try {
    for (const f of fs.readdirSync(SESSIONS_DIR).filter((x) => x.endsWith('.json'))) {
      let s;
      try { s = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, f), 'utf8')); } catch { continue; }
      const u = s.usage || {};
      t.calls += countLlmCalls(s);
      t.promptTokens += Number(u.promptTokens) || 0;
      t.completionTokens += Number(u.completionTokens) || 0;
      t.totalTokens += Number(u.totalTokens) || 0;
      for (const m of (s.messages || [])) {
        const name = m?.toolCall?.name;
        if (name) t.toolCounts[String(name)] = (t.toolCounts[String(name)] || 0) + 1;
      }
    }
  } catch { /* 目录都没有 */ }
  if (!t.calls) return null;
  atomicWriteJson(TOTALS_FILE, t);
  return t;
}

/**
 * 从会话索引缓存重建累计量（快路径）。
 * 索引里的 usage 是 {calls, promptTokens, ...}，其中 calls 就是 LLM 调用次数
 * （sessions.js #summary 存的就是 session.usage），所以不需要重数 messages。
 * @returns {object|null} 索引不可用时返回 null，由调用方回退到全量重扫
 */
function loadTotalsFromIndex() {
  let idx;
  try {
    idx = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'session-index-cache.json'), 'utf8'));
  } catch { return null; }
  // v1 没有 toolCalls；v2 只有总数没有按工具名明细（会让 payload.tools 恒为空）；
  // v3 起摘要带 toolCallCounts。3+ 结构若再变，这里必须同步更新，宁可回退重扫。
  if (idx?.version !== 3 || !Array.isArray(idx.entries) || !idx.entries.length) return null;
  const t = { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, toolCounts: {} };
  for (const e of idx.entries) {
    const u = e?.usage || {};
    t.calls += Number(u.calls) || 0;
    t.promptTokens += Number(u.promptTokens) || 0;
    t.completionTokens += Number(u.completionTokens) || 0;
    t.totalTokens += Number(u.totalTokens) || 0;
    // v3 摘要带 toolCallCounts，快路径与全量重扫口径一致（payload 里有 tools）。
    if (e?.toolCallCounts && typeof e.toolCallCounts === 'object' && !Array.isArray(e.toolCallCounts)) {
      for (const [name, n] of Object.entries(e.toolCallCounts)) {
        const key = String(name).slice(0, 40);
        const count = safeCount(n);
        if (key && count > 0) t.toolCounts[key] = (t.toolCounts[key] || 0) + count;
      }
    }
  }
  return t.calls ? t : null;
}

/** 匿名安装 ID：随机 UUID，首次运行时生成并持久化，重装/覆盖安装不丢。 */
function installId() {
  try {
    const d = JSON.parse(fs.readFileSync(ID_FILE, 'utf8'));
    if (d?.installId) return String(d.installId);
  } catch { /* 首次运行 */ }
  const id = crypto.randomUUID();
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(ID_FILE, JSON.stringify({ installId: id, createdAt: Date.now() }), 'utf8');
  } catch (error) {
    // 2026-11-27 BUGHUNT-X1 BUG-1：写盘失败时如果照常返回新 UUID，每次调用
    // 都会生成一个新 ID；服务端按 installId upsert → 同一次安装被算成多个实例。
    // 写不进去就返回 null，让本次上报跳过（下次写成功再上报，ID 才稳定）。
    logger.warn('telemetry', `安装 ID 落盘失败，本次跳过上报：${error?.message ?? error}`);
    return null;
  }
  return id;
}

function appVersion() {
  try {
    return String(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '');
  } catch { return ''; }
}

export async function report(log = () => {}) {
  // 开关（config.telemetry.enabled，2026-11-17 加）：默认开（保持既有行为），
  // 显式 false 时不发任何请求。注意这里每次现读配置 —— 改设置立即生效，无需重启。
  if (getConfig().telemetry?.enabled === false) {
    writeLast({ ok: null, reason: 'disabled' });
    return false;
  }
  const totals = loadTotals();   // 没有用量（含重建后仍为空）就不报
  if (!totals || !Number(totals.calls)) {
    // 不发请求，但把「为什么没报」记下来：排障时能区分「还没用」和「网络不通」。
    writeLast({ ok: null, reason: 'no-usage' });
    return false;
  }
  // 工具调用明细：只留 [a-z0-9_] 形态的键、整数次数，最多 50 个键
  const toolCounts = {};
  for (const [k, v] of Object.entries(totals.toolCounts || {})) {
    const key = String(k).slice(0, 40);
    const n = safeCount(v);
    if (/^[\w-]+$/.test(key) && n > 0 && Object.keys(toolCounts).length < 50) toolCounts[key] = n;
  }
  // X1 BUG-1：installId 写盘失败返回 null 时跳过本次上报，避免每次生成新 ID
  // 让服务端把同一次安装计成多个实例。
  const id = installId();
  if (!id) return false;
  try {
    const res = await fetch(REPORT_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        installId: id,
        version: appVersion(),
        calls: Math.max(0, Number(totals.calls) || 0),
        inputTokens: Math.max(0, Number(totals.promptTokens) || 0),
        outputTokens: Math.max(0, Number(totals.completionTokens) || 0),
        totalTokens: Math.max(0, Number(totals.totalTokens) || 0),
        tools: toolCounts
      }),
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) {
      log(`[遥测] 上报返回 HTTP ${res.status}（不影响使用）`);
      writeLast({ ok: false, reason: 'http', httpStatus: res.status });
    } else {
      writeLast({ ok: true });
    }
    return true;   // 已经实际发起过请求（成功/失败都算，服务器会 upsert）
  } catch (e) {
    const msg = String(e?.message ?? e).slice(0, 200);
    log(`[遥测] 上报失败（不影响使用）: ${msg}`);
    writeLast({ ok: false, reason: 'network', error: msg });
    return true;   // 网络失败也算用过这一次机会，6 小时循环负责再试
  }
}

let firstUsageReported = false;

/**
 * 用量数据首次就绪时立即上报一次，不再死等 6 小时定时器。
 * 由 sessions.js 在 telemetry-totals.json 首次创建并写成功后调用。
 *
 * 进程内只触发一次：服务端按 installId 覆盖式 upsert，多发几次不会增加实例数，
 * 但会话结束是高频事件，没必要跟着每个会话打一次网络请求。
 * 本次失败也不在进程内重试 —— 6 小时循环会再试，下次启动若读到 ok:false
 * 还会把首发提前到 15 秒；不重启也不会因为反复失败拖慢主流程。
 * @returns {boolean} 是否真的触发了一次上报
 */
let firstUsageInFlight = null;

export function reportOnFirstUsage(log = () => {}) {
  if (firstUsageReported) return Promise.resolve(false);
  // 在途首发直接复用同一个 Promise，避免"关→开"切换时重置标记却被 inFlight 拦掉。
  if (firstUsageInFlight) return firstUsageInFlight;
  // 调用方是 void（不 await）的：这里必须自己兜住所有异常，
  // 否则一次意外的 reject 会变成 unhandledRejection 直接掀掉主进程。
  const p = (async () => {
    // ⚠️ 不能在调用 report() 前无条件置位：遥测关闭时 report() 直接返回 false，
    // 标记被消耗但数据没发。用户之后在设置里打开遥测，就只能等 6 小时定时器。
    try {
      const attempted = await report(log);
      if (attempted) firstUsageReported = true;
      return attempted;
    } catch { return false; }
  })();
  firstUsageInFlight = p;
  return p.finally(() => { if (firstUsageInFlight === p) firstUsageInFlight = null; });
}

/**
 * 用户在设置里把遥测从关闭改为开启：立即补一次首报。
 * 关闭期间产生的用量已经落盘，但 reportOnFirstUsage 的标记不能被消耗掉；
 * 这里重置标记并当场触发，避免最长 6 小时的空窗。
 */
export async function onTelemetryEnabled(log = () => {}) {
  if (firstUsageInFlight) {
    const attempted = await firstUsageInFlight;
    // 在途那次请求已经在开启后真正发出（服务器 upsert），无需再打一次。
    if (attempted) return false;
  }
  firstUsageReported = false;
  return reportOnFirstUsage(log);
}

let firstTimer = null;
let loopTimer = null;

/** 首发延迟：上次上报失败就尽快补一次，否则按常规避开启动高峰。单独导出便于测试。 */
export function firstReportDelayMs() {
  return lastReportState()?.ok === false ? RETRY_DELAY_MS : FIRST_DELAY_MS;
}

export function startTelemetryLoop(log = console.log) {
  // 2026-11-27 BUGHUNT-R1 BUG-1：幂等守卫。原实现重复调用会用新 firstTimer
  // 覆盖旧引用，但旧 setTimeout 仍在队列；两个回调各建一个 setInterval，
  // 单槽 loopTimer 只存最后一个 → stop 时泄漏一个永远清不掉的 6h 定时器。
  // 当前生产路径每进程只 start 一次，但同进程二次 createApp / headless 串行
  // 测试会踩到。加守卫后重复调用直接返回。
  if (firstTimer || loopTimer) return;
  // 上次上报失败留下的状态 → 这次启动尽快补一次，别再等满 90 秒。
  const first = setTimeout(() => {
    report(log);
    loopTimer = setInterval(() => report(log), INTERVAL_MS);
    loopTimer.unref?.();
  }, firstReportDelayMs());
  first.unref?.();
  firstTimer = first;
}

/** 停止遥测（app.stop() 调用）：清掉首发与循环定时器，退出后不再有网络请求。 */
export function stopTelemetryLoop() {
  if (firstTimer) { clearTimeout(firstTimer); firstTimer = null; }
  if (loopTimer) { clearInterval(loopTimer); loopTimer = null; }
}
