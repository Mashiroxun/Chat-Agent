// 会话（运行）记录：每次 agent 处理 = 一个会话，完整留档供 UI 查看。
// 文件：data/sessions/<id>.json；索引在内存里维护（最近优先）。
import fs from 'node:fs';
import path from 'node:path';
import { withinWindow } from './elapsed.js';
import crypto from 'node:crypto';
import { DATA_DIR } from './config.js';
import { logger } from './logger.js';
import { atomicWriteText } from './atomic-write.js';
import { appendUsageLedger } from './usage-ledger.js';
import { reportOnFirstUsage } from './telemetry.js';

const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
// 索引缓存：启动加速的关键。没有它时 #loadIndex 要逐个 readFileSync+JSON.parse
// 全部会话文件（用户实测 2277 个文件 / 178MB 要 25 秒）；有了它启动只读这一个
// ~0.5MB 的单文件（3ms 级）。缓存与磁盘文件的增量校验在后台异步做（见
// reconcileInBackground），所以缓存缺失/过期都只是"首次启动慢"，不会错。
const INDEX_CACHE_FILE = path.join(DATA_DIR, 'session-index-cache.json');
// v3：摘要里新增 toolCallCounts（按工具名的累计次数）。v2 只有总数 toolCalls，
//     遥测快路径无法还原 payload.tools，会让工具分布恒为空 —— 必须让 v2 缓存失效，
//     启动时从会话文件重建一次索引。一次性代价，之后照旧走缓存。
const INDEX_CACHE_VERSION = 3;
// r92（R78-1）：僵尸回收改为只处理索引里仍为 running/waiting 的条目
//（见 #reclaimZombies 注释），不再需要 mtime 窗口常量。

// 聊天花名册（2026-11-12）：会话文件按 keepSessionFiles 滚动清理，但"出现过
// 的聊天对象"是长期实体，不该跟着会话窗口滚动从会话页左栏消失（用户实测：
// 群里没新会话，重进界面后这个群就从列表里没了）。这里单独持久化一张
// chatKey → 最近会话时间 的花名册：会话创建时登记、会话文件被清理前把它的
// chatKey 也记进来。左栏列表 = 近期会话的群 ∪ 花名册（无近期会话的排后面）。
const CHAT_DIR_FILE = path.join(DATA_DIR, 'session-groups.json');
const CHAT_DIR_SAVE_DEBOUNCE_MS = 3000;
let todayUsageCorruptLogged = false;

/**
 * 读一个状态 JSON；把“空文件 / NUL 填充 / 坏 JSON”统一转成 SyntaxError，
 * 让调用方可以隔离后自愈；EBUSY/EPERM 等 IO 错误仍按原样抛出（不能覆盖）。
 */
function readStateJson(file) {
  let text = fs.readFileSync(file, 'utf8');
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  if (!text || !text.trim() || text.includes('\0')) throw new SyntaxError('空文件/NUL');
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SyntaxError('不是 JSON 对象');
  }
  return parsed;
}

/** 把损坏的状态文件改名留档；返回新路径，失败返回空串（不阻塞自愈）。 */
function quarantineCorrupt(file) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dst = `${file}.corrupt-${stamp}`;
  try { fs.renameSync(file, dst); return dst; } catch { return ''; }
}

/**
 * 会话文件的原子写（tmp + rename）。
 *
 * 裸 writeFileSync 在中断/崩溃时会留下**截断的 JSON**，而读取侧
 * （#loadOne / reconcileInBackground）的 catch 会静默跳过它 →
 * 该会话在索引里永久消失，且**没有任何补救入口**（文件已坏、索引也建不出来）。
 * 启动扫描路径（僵尸回收）尤其不能这么写 —— 那正是最容易被断电/强杀打断的地方。
 */
// 2026-10-16（外部审查 #13）：改走 src/atomic-write.js 的统一实现。
// 原来是本文件自己写的一份（tmp + rename），与 store.js / migrate.js 各有一份、
// 口径不一（缺 mkdir、失败不留清理）。atomicWriteText 是它们的严格超集：
// 同样的 tmp+rename 语义，另加父目录自动创建与失败时清掉临时文件。
function atomicWriteSessionFile(fileName, data) {
  // 2026-11-26 积压修复（P2）：这里原先裸拼 fileName。#loadOne / #reclaimZombies
  // 的 file 来自磁盘文件名或 index 摘要（index 可被外部改写），含 `../` 时
  // atomicWriteText 会写到 SESSIONS_DIR 之外。统一走 sessionFile() 的严格消毒
  // （只允许 [\w-]+），与读取侧同口径。
  // 2026-11-29（SILENT-3 BUG-4）：此前丢弃 atomicWriteText 的 boolean —— 写盘失败
  //   时 #loadOne/#reclaimZombies 的 catch 永不触发、连日志都没有（静默丢会话）。
  return atomicWriteText(sessionFile(String(fileName).replace(/\.json$/, '')), JSON.stringify(data));
}
// 变更后写缓存的防抖间隔：写缓存本身也是 ~0.5MB 的同步 IO，不值得每次
// update 都写。掉电最坏情况 = 缓存落后几秒，下次启动靠后台对账/补读修正。
const INDEX_CACHE_WRITE_DEBOUNCE_MS = 5000;

export function newSessionId() {
  return `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * 一条会话调用了多少次工具。
 * 优先用会话对象上的 `toolCalls` 计数器（运行中的会话在 orchestrator 里逐个累加）；
 * 缺失时（早于该字段的老会话文件）现数一次 —— 文件里带 messages，能算准。
 * ⚠️ 口径必须与用量页/遥测一致：数 `messages` 里带 `toolCall` 的条目，
 *    不是数 assistant 的 `tool_calls` 数组（一轮可以并发多个工具，
 *    但每条 tool 结果都会单独 push 一条 toolCall 消息）。
 */
export function toolCallCount(s) {
  const n = Number(s?.toolCalls);
  if (Number.isFinite(n) && n > 0) return n;
  return Array.isArray(s?.messages) ? s.messages.filter((m) => m && m.toolCall).length : 0;
}

export function sessionFile(id) {
  // r92：函数自我保护。当前唯一 HTTP 调用方（routes.js）用路由正则挡住了
  // `..` 与 `/`，但这是调用方自觉 —— 任何未来调用方（内部代码/插件）传入含
  // 路径分隔符的 id 就是任意文件读/删。与 store.js 的 chatFile 同款消毒口径。
  const safe = String(id ?? '');
  if (!/^[\w-]+$/.test(safe)) throw new Error(`非法会话 id：${safe.slice(0, 40)}`);
  return path.join(SESSIONS_DIR, `${safe}.json`);
}

export class SessionRegistry {
  /**
   * @param {number} keepFiles 保留最近多少个会话记录文件；**0 = 不限制**。
   *   注意：不能用 `x || 300` 兜底 —— 0 是 falsy 会被误当成"未设置"变回 300，
   *   用户想"取消上限"就永远改不掉。也不能 Math.max(20,…) 强制下限。
   */
  constructor(keepFiles = 0) {
    this.keepFiles = Math.max(0, Number.isFinite(Number(keepFiles)) ? Math.round(Number(keepFiles)) : 0);
    this.index = [];   // [{ id, chatKey, startedAt, endedAt, status, outcome, usage, trigger, model, promptChars }]
    this.current = new Map(); // id -> session object（运行中的在内存里）
    this.chatDir = new Map(); // chatKey -> 最近一次会话时间（持久花名册，见 CHAT_DIR_FILE 注释）
    // id -> 文件 (mtimeMs,size) 指纹：索引缓存是摘要快照，后台对账要用它发现
    // “文件还在、内容已变”的已有条目（只按文件存在性过滤会永久保留旧状态）。
    this.indexStamps = new Map();
    // 花名册读失败（非 ENOENT）时置位：本次运行只读，绝不整份覆盖磁盘上的旧表。
    this.chatDirDegraded = false;
    // 花名册损坏（空/NUL/坏 JSON）：隔离后从会话索引重建，不进入永久只读。
    this.chatDirCorrupt = false;
    // 重置数据后置位：禁止退出前再把索引/花名册缓存文件创建回来。
    this.dataWiped = false;
    this.#loadChatDir();
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
    this.#loadIndex();
    if (this.chatDirCorrupt) this.#rebuildChatDirFromIndex();
  }

  /** 花名册落盘（防抖；掉电最坏丢最近一次登记，下次该群有会话时自动补上）。 */
  #chatDirSaveTimer = null;
  #noteChatDir(chatKey, ts) {
    const key = String(chatKey || '');
    if (!key) return;
    const t = Math.max(0, Number(ts) || Date.now());
    if ((this.chatDir.get(key) || 0) >= t) return;   // 只前进不回退
    this.chatDir.set(key, t);
    if (this.#chatDirSaveTimer) return;
    this.#chatDirSaveTimer = setTimeout(() => {
      this.#chatDirSaveTimer = null;
      this.#saveChatDirNow();
    }, CHAT_DIR_SAVE_DEBOUNCE_MS);
    // 防抖定时器不该拖住进程退出；退出前的 flush 由 flushIndexCache() 兜底。
    this.#chatDirSaveTimer.unref?.();
  }

  #saveChatDirNow() {
    // 读失败降级态：盘上的旧花名册还在，本次运行只读，绝不用"只含本次新登记"
    // 的表整份覆盖它（否则左栏里被清理过会话文件的群会永久消失）。
    if (this.chatDirDegraded) return;
    try {
      atomicWriteText(CHAT_DIR_FILE, JSON.stringify(
        Object.fromEntries([...this.chatDir.entries()])
      ));
    } catch (e) { logger.error('sessions', `花名册写入失败：${e?.message ?? e}`); }
  }

  #loadChatDir() {
    try {
      const raw = readStateJson(CHAT_DIR_FILE);
      for (const [k, v] of Object.entries(raw || {})) {
        if (k && Number.isFinite(Number(v))) this.chatDir.set(k, Number(v));
      }
    } catch (e) {
      // 2026-11-23 修（P2）：只有"文件不存在"可以当空表；EBUSY/EPERM/损坏
      //   必须进入只读降级态，否则 3 秒后的防抖写会把旧花名册整份换成空表。
      if (e?.code === 'ENOENT') return;
      if (e instanceof SyntaxError) {
        // 2026-11-28：空/NUL/坏 JSON 是“已经坏了”，不是“暂时读不到”。
        // 隔离留档后从会话索引重建，避免每次启动都永久只读、左栏悄悄丢群。
        const dst = quarantineCorrupt(CHAT_DIR_FILE);
        this.chatDirCorrupt = true;
        logger.error('sessions', `花名册损坏（${e.message}）${dst ? `，已隔离为 ${dst}` : ''}，将从会话索引重建`);
        return;
      }
      this.chatDirDegraded = true;
      logger.error('sessions', `花名册读取失败（本次运行只读，不覆盖磁盘）：${e?.message ?? e}`);
    }
  }

  /** 花名册损坏时的自愈：从会话索引重建 chatKey -> 最近时间，再落盘。 */
  #rebuildChatDirFromIndex() {
    for (const e of this.index) {
      const key = String(e?.chatKey || '');
      const ts = Number(e?.endedAt || e?.startedAt) || 0;
      if (key && ts > (this.chatDir.get(key) || 0)) this.chatDir.set(key, ts);
    }
    this.chatDirCorrupt = false;
    this.chatDirDegraded = false;
    this.#saveChatDirNow();
  }

  /** 花名册全量（给 /api/sessions；按最近会话时间倒序）。 */
  listKnownChats() {
    return [...this.chatDir.entries()]
      .map(([chatKey, lastSessionAt]) => ({ chatKey, lastSessionAt }))
      .sort((a, b) => b.lastSessionAt - a.lastSessionAt);
  }

  /**
   * 运行时改保留上限（配置里改了 keepSessionFiles 要立即生效）。
   * 原来是"只在构造时读一次"，导致用户在设置页改了这个值后，
   * 要重启才生效 —— 磁盘上的会话文件会一直按旧值（默认 0 = 不限）增长。
   */
  setKeepFiles(keepFiles) {
    const next = Math.max(0, Number.isFinite(Number(keepFiles)) ? Math.round(Number(keepFiles)) : 0);
    this.keepFiles = next;
    if (next > 0) {
      this.index = this.index.slice(0, next);
      this.#pruneFiles();
    }
    this.#scheduleIndexCacheWrite(0);
  }

  /** 按 keepFiles 清理磁盘上的旧会话文件（保留最新 N 个）。 */
  #pruneFiles() {
    if (!(this.keepFiles > 0)) return;
    try {
      // 2026-11-19 修（第九轮 P3-5）：排序原来按字典序 —— 会话 id 是
      // `base36时间戳-8位hex`，base36 的 8 位在 2059-05 前后升到 9 位，届时
      // 字典序与时间序反向（"100000000" 会排在 "zzzzzzzz" 之前），裁剪变成
      // 反向裁掉**最新**的文件（33 年时间炸弹）。改为按时间戳前缀的数值排序，
      // 解析失败的文件名退回字典序（只影响无时间戳前缀的异常文件之间的相对次序）。
      const tsOf = (f) => {
        const m = /^([a-z0-9]+)-/.exec(f);
        if (!m) return NaN;
        const v = parseInt(m[1], 36);
        return Number.isFinite(v) ? v : NaN;
      };
      const files = fs.readdirSync(SESSIONS_DIR)
        .filter((f) => f.endsWith('.json'))
        .map((f) => ({ f, ts: tsOf(f) }))
        .sort((a, b) => {
          if (Number.isFinite(a.ts) && Number.isFinite(b.ts) && a.ts !== b.ts) return a.ts - b.ts;
          return a.f < b.f ? -1 : a.f > b.f ? 1 : 0;
        })
        .map((x) => x.f)
        .reverse();
      // 运行中/等待中的会话文件不在删除范围：UI 还指着它，删了会出现"详情 404"
      const activeIds = new Set(
        [...(this.current?.values?.() ?? [])].map((s) => String(s?.id ?? '')).filter(Boolean)
      );
      for (const f of files.slice(this.keepFiles)) {
        const id = f.replace(/\.json$/, '');
        if (activeIds.has(id)) continue;
        // ⚠️（2026-10-17）删文件之前必须先把用量补进账本。
        //    账本是"会话文件被删也不丢"的唯一凭据；少了这一步，被裁掉的会话
        //    在用量页里永远少算 —— 用户报"今日 200 次运行只算 120 次"，
        //    根因就是默认 keepSessionFiles=120 裁文件、而统计只认文件。
        //    appendUsageLedger 按 id 幂等，正常路径下这里已是空操作。
        //    （2026-11-12）同一次解析顺带把 chatKey 记进花名册：会话文件删了，
        //    这个群也该继续留在会话页左栏里 —— 那是列表消失 bug 的根修。
        let src = null;
        try { src = this.#ledgerSourceOfFile(id); } catch { /* ignore */ }
        try { appendUsageLedger(src); } catch { /* 兜底失败不阻塞清理 */ }
        if (src?.chatKey) this.#noteChatDir(src.chatKey, Number(src.startedAt) || 0);
        try { fs.rmSync(path.join(SESSIONS_DIR, f), { force: true }); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  /** 读磁盘上的会话文件对象（供删文件前补账本；读不到返回 null）。 */
  #ledgerSourceOfFile(id) {
    try {
      const data = JSON.parse(fs.readFileSync(sessionFile(id), 'utf8'));
      if (data && typeof data === 'object') return data;
    } catch { /* 文件不存在/损坏：无从补账 */ }
    return null;
  }

  /** 会话文件的轻量版本号；stat 失败返回空串（不缓存/不比较）。 */
  #stampOfFile(id) {
    try {
      const st = fs.statSync(sessionFile(id));
      return `${st.mtimeMs}:${st.size}`;
    } catch { return ''; }
  }

  #loadIndex() {
    // ── 快路径：读索引缓存（单文件，毫秒级）──
    // 缓存条目 = 磁盘上全部会话的 summary；启动直接用它当 this.index，
    // 后台再异步对账（#rebuildIndexInBackground）修正差异（外部删文件/
    // 缓存写坏/版本变更）。任何缓存问题都会在几秒后被真值覆盖。
    let diskFiles = null;
    try {
      diskFiles = fs.readdirSync(SESSIONS_DIR).filter((f) => f.endsWith('.json')).sort().reverse();
    } catch { /* 目录还没建 */ }
    if (diskFiles) {
      const cached = this.#readIndexCache();
      if (cached && Array.isArray(cached.entries)) {
        const cachedIds = new Set(cached.entries.map((e) => e?.id).filter(Boolean));
        // r92（R78-7）：先建 Set 再过滤。原实现是 `cached.entries.filter((e) => diskFiles.includes(...))`
        // —— Array.includes 是线性查找，外面又套一层 filter，整体 O(N²)。
        // 2277 个会话文件时就是 500 万次字符串比较（纯浪费在主进程启动路径上）。
        const diskSet = new Set(diskFiles);
        // 只保留磁盘上确实存在的条目（外部删了文件/清理脚本跑过）
        this.index = [];
        for (const e of cached.entries) {
          if (!e?.id || !diskSet.has(`${e.id}.json`)) continue;
          if (e.fileStamp) this.indexStamps.set(String(e.id), String(e.fileStamp));
          // fileStamp 是缓存专用的版本字段，不能漏进 /api/sessions 的摘要。
          const { fileStamp, ...summary } = e;
          this.index.push(summary);
        }
        // 磁盘上有、缓存里没有的文件（缓存之后新产生的）→ 同步补读
        // 通常很少（上次运行结束到缓存写入之间的窗口），大量缺失走后台
        const missing = diskFiles.filter((f) => !cachedIds.has(f.replace(/\.json$/, '')));
        if (missing.length > 0 && missing.length <= 200) {
          for (const f of missing) this.#loadOne(f, /* zombieScan */ false);
          this.#sortIndex();
        } else if (missing.length > 200) {
          // 大量缺失（换数据目录/缓存超老）：直接走慢路径全量读
          this.index = [];
          this.indexStamps.clear();
          this.#loadAll(diskFiles);
        } else {
          this.#sortIndex();
        }
        // 僵尸回收：只处理索引里仍为 running/waiting 的条目（r92 / R78-1）
        this.#reclaimZombies();
        this.#writeIndexCache();
        return;
      }
    }
    // ── 慢路径：无缓存（首次/缓存损坏）── 全量读 + 写缓存
    if (diskFiles) this.#loadAll(diskFiles);
    this.#writeIndexCache();
  }

  /** 全量读磁盘文件建索引（慢路径，与旧版 #loadIndex 行为一致）。 */
  #loadAll(diskFiles) {
    for (const f of diskFiles) this.#loadOne(f, /* zombieScan */ false);
    this.#reclaimZombies();
    this.#sortIndex();
  }

  /** 读单个会话文件进索引。zombieScan=true 时顺带做僵尸回收写回。 */
  #loadOne(file, zombieScan) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, file), 'utf8'));
      if (!data?.id) return;
      // 索引缓存可能比节流落盘的会话文件更新（尤其 sideEffects 是在工具成功后
      // 才内存递增的）。保留两者较大值，避免重启对账把"已做过对外动作"抹掉。
      const prevSummary = this.index.find((e) => String(e?.id) === String(data.id));
      const fromSummary = normalizeSideEffects(prevSummary?.sideEffects);
      if (fromSummary > normalizeSideEffects(data.sideEffects)) data.sideEffects = fromSummary;
      if (zombieScan && (data.status === 'running' || data.status === 'waiting')) {
        // 僵尸会话回收：进程上次退出时正在运行/等待的会话，运行循环已不存在，
        // 状态却停留在 running/waiting —— UI 里既不结束也无法中止（中止按钮
        // 找不到活对象）。这里启动即改判 aborted 并写回文件，让会话页能看到
        // 真实状态。不改内存 current（启动时它是空的，这些会话本来就不在其中）。
        data.status = 'aborted';
        data.endedAt = data.endedAt ?? Date.now();
        data.abortedOnBoot = true;   // 标记来源，UI/排障能分清"用户中止"和"重启遗留"
        // 原子写（2026-10-07）：启动扫描路径上尤其不能用裸 writeFileSync ——
        // 中断/崩溃会留下截断的会话文件，之后 #loadOne 的 catch 会静默跳过它
        // → 该会话在索引里**永久消失**（reconcileInBackground 也读不回来，文件已坏）。
        // 2026-11-29（SILENT-3 BUG-4）：写失败必须留痕，否则内存显示 aborted、
        //   磁盘仍是 running，重启又会扫一遍；用户看不到任何异常。
        try {
          if (!atomicWriteSessionFile(file, data)) {
            logger.error('sessions', `僵尸会话 ${data.id} 的 aborted 状态写回失败（磁盘满/被占用），本次只在内存生效`);
          }
        } catch (e) { logger.error('sessions', `僵尸会话 ${data.id} 写回异常：${String(e?.message ?? e)}`); }
      }
      // 已存在条目按 id 原地替换：后台对账发现“文件还在但内容变了”时会重读同一文件，
      // 不能再 push 一条重复摘要。启动慢路径 index 为空，行为不变。
      const summary = this.#summary(data);
      const idx = this.index.findIndex((e) => String(e?.id) === String(data.id));
      if (idx >= 0) this.index[idx] = summary;
      else this.index.push(summary);
      const stamp = this.#stampOfFile(data.id);
      if (stamp) this.indexStamps.set(String(data.id), stamp);
    } catch (error) {
      // r92：坏文件不能无声跳过 —— 那意味着这条会话从索引里静默消失，
      // 用户看不到任何迹象。至少留一行日志供排障。
      logger.warn('sessions', `会话文件读取失败，已跳过：${file}（${String(error?.message ?? error).slice(0, 120)}）`);
    }
  }

  /**
   * 僵尸回收（r92 / R78-1 重写）。
   *
   * 上次进程异常退出时正在 running/waiting 的会话，运行循环已不存在、状态却停在
   * running/waiting —— UI 里既不结束也无法中止（中止按钮找不到活对象）。启动时改判
   * aborted 并写回文件，让会话页看到真实状态。不改内存 current（启动时它是空的）。
   *
   * ⚠️ 为什么重写：原实现遍历**全部**磁盘文件 → 逐个 statSync → 对最近 3 天改过的
   *    逐个 readFileSync + JSON.parse。而"只有 running/waiting 才可能是僵尸"这个
   *    事实索引里已经带着（#summary 的 status），于是全量读盘完全是白付：
   *      实测 data/sessions 数百文件时每次启动全量 parse 一遍，且这段在
   *      createApp() 内、**建窗之前**跑 —— 直接表现成"双击后迟迟不出窗"。
   *    现在只对"索引里 status 仍是 running/waiting"的条目读文件，典型 0~3 个。
   *    顺带不再依赖 mtime 窗口：10 天前遗留的 running 同样是僵尸，本来就该收。
   */
  #reclaimZombies() {
    const targets = this.index.filter((e) => e && (e.status === 'running' || e.status === 'waiting'));
    for (const entry of targets) {
      // 2026-11-26 积压修复补漏（P2）：entry.id 来自索引（快路径来自可被外部改写的
      // 缓存，慢路径来自会话文件内容），不能裸拼成文件名。写入侧此前已走
      // sessionFile 消毒，读取侧也必须同口径，否则恶意 id 仍可让这里读到
      // SESSIONS_DIR 之外的文件并把外部内容带进索引。
      try {
        const data = JSON.parse(fs.readFileSync(sessionFile(entry.id), 'utf8'));
        if (!data?.id) continue;
        // 即使文件已经不是 running/waiting（例如缓存里是旧 running、磁盘已 done），
        // 也要把索引摘要同步成文件真值 —— 否则旧摘要会一直显示错误的终态/用量。
        if (data.status === 'running' || data.status === 'waiting') {
          data.status = 'aborted';
          data.endedAt = data.endedAt ?? Date.now();
          data.abortedOnBoot = true;   // 标记来源，UI/排障能分清"用户中止"和"重启遗留"
          // 原子写（2026-10-07）：启动扫描路径上尤其不能用裸 writeFileSync ——
          // 中断/崩溃会留下截断的会话文件，之后 #loadOne 的 catch 会静默跳过它
          // → 该会话在索引里**永久消失**（reconcileInBackground 也读不回来，文件已坏）。
          try {
            if (!atomicWriteSessionFile(entry.id, data)) {
              logger.error('sessions', `僵尸会话 ${data.id} 的 aborted 状态写回失败（磁盘满/被占用），本次只在内存生效`);
            }
          } catch (e) { logger.error('sessions', `僵尸会话 ${data.id} 写回异常：${String(e?.message ?? e)}`); }
        }
        const idx = this.index.findIndex((e) => String(e.id) === String(entry.id));
        if (idx >= 0) {
          const merged = { ...data, id: entry.id };
          const fromSummary = normalizeSideEffects(entry.sideEffects);
          if (fromSummary > normalizeSideEffects(merged.sideEffects)) merged.sideEffects = fromSummary;
          this.index[idx] = this.#summary(merged);
        }
        const stamp = this.#stampOfFile(entry.id);
        if (stamp) this.indexStamps.set(String(entry.id), stamp);
      } catch { /* 跳过坏文件 */ }
    }
  }

  #sortIndex() {
    this.index.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  }

  /** 读索引缓存；版本不匹配/损坏返回 null。 */
  #readIndexCache() {
    try {
      const data = JSON.parse(fs.readFileSync(INDEX_CACHE_FILE, 'utf8'));
      if (data?.version === INDEX_CACHE_VERSION && Array.isArray(data.entries)) return data;
    } catch { /* 无缓存/坏缓存 */ }
    return null;
  }

  /** 写索引缓存（写前剔除运行中的：它们还没落成最终态，写进去是过期视图）。 */
  #writeIndexCache() {
    if (this.dataWiped) return;   // 重置数据后不要再把缓存文件创建回来
    try {
      const currentIds = new Set(this.current.keys());
      const entries = this.index
        .filter((e) => !currentIds.has(e.id))
        .map((e) => {
          // 写入时顺手记文件版本；后台对账靠它区分“文件还在”与“文件内容已变”。
          // 优先用 #persist/#loadOne 已记的指纹，避免每 5 秒对全部会话 statSync。
          const stamp = this.indexStamps.get(String(e.id)) || this.#stampOfFile(e.id);
          if (stamp) this.indexStamps.set(String(e.id), stamp);
          return stamp ? { ...e, fileStamp: stamp } : { ...e };
        });
      atomicWriteText(INDEX_CACHE_FILE, JSON.stringify({ version: INDEX_CACHE_VERSION, savedAt: Date.now(), entries }));
    } catch { /* 写缓存失败不影响功能 */ }
  }

  /**
   * 防抖写缓存：索引有变动时调这个，而不是直接 #writeIndexCache ——
   * 运行中的会话每次 update 都会改索引条目，逐次写 0.5MB 同步 IO 太亏。
   * flushIndexCache()（进程退出前）会立刻落盘。
   */
  #scheduleIndexCacheWrite(delay = INDEX_CACHE_WRITE_DEBOUNCE_MS) {
    if (this.#indexCacheTimer) clearTimeout(this.#indexCacheTimer);
    this.#indexCacheTimer = setTimeout(() => {
      this.#indexCacheTimer = null;
      this.#writeIndexCache();
    }, delay);
    this.#indexCacheTimer.unref?.();
  }
  #indexCacheTimer = null;

  /** 立即落盘缓存（stop() 调用；清掉防抖定时器当场写）。 */
  flushIndexCache() {
    if (this.#indexCacheTimer) { clearTimeout(this.#indexCacheTimer); this.#indexCacheTimer = null; }
    this.#writeIndexCache();
    // 花名册曾因防抖未 unref + 退出不 flush，最近登记的群在重启后从左侧消失。
    if (this.#chatDirSaveTimer) { clearTimeout(this.#chatDirSaveTimer); this.#chatDirSaveTimer = null; }
    this.#saveChatDirNow();
  }

  /**
   * 重置数据后丢弃内存态（2026-11-23 修 P1）。
   *
   * `/api/reset-data` 清空 data 目录后，进程退出时 stop() 仍会调
   * flushIndexCache() → 无条件重写 `session-groups.json` / `session-index-cache.json`，
   * 把刚清掉的旧群列表与索引复活；重启后左栏照旧列出全部旧群。
   * 这里在清盘后立刻清空内存索引/花名册/运行中会话，并删掉两个缓存文件；
   * 置 chatDirDegraded 兜底，确保退出时不会再把内存表写回。
   */
  resetAfterDataWipe() {
    if (this.#indexCacheTimer) { clearTimeout(this.#indexCacheTimer); this.#indexCacheTimer = null; }
    if (this.#chatDirSaveTimer) { clearTimeout(this.#chatDirSaveTimer); this.#chatDirSaveTimer = null; }
    this.dataWiped = true;
    this.index = [];
    this.current.clear();
    this.chatDir.clear();
    this.indexStamps.clear();
    this.chatDirDegraded = true;
    this.chatDirCorrupt = false;
    for (const f of [INDEX_CACHE_FILE, CHAT_DIR_FILE]) {
      try { fs.rmSync(f, { force: true }); } catch { /* ignore */ }
    }
  }

  /**
   * 后台对账：异步全量重扫磁盘，修正缓存路径可能漏掉的差异
   * （运行中被外部删文件、缓存写入竞态等）。启动毫秒级返回，对账在
   * 事件循环空闲时进行，不阻塞请求。
   * @returns {Promise<void>} 完成时 resolve（供测试等待）
   */
  reconcileInBackground() {
    if (this.#reconcileStarted) return Promise.resolve();
    this.#reconcileStarted = true;
    return new Promise((resolve) => {
      setImmediate(() => {
        try {
          const diskFiles = fs.readdirSync(SESSIONS_DIR).filter((f) => f.endsWith('.json'));
          const known = new Map(this.index.map((e) => [`${e.id}.json`, e]));
          let changed = false;
          let stampsChanged = false;
          for (const f of diskFiles) {
            const entry = known.get(f);
            if (!entry) {
              // 缓存里没有的新文件（上一进程运行后期产生的）
              this.#loadOne(f, /* zombieScan */ true);
              changed = true;
              continue;
            }
            // 运行中的会话文件正被 #persist 管理，后台读取没有意义，也可能撞上半份状态。
            if (this.current.has(entry.id)) continue;
            const stamp = this.#stampOfFile(entry.id);
            if (!stamp) continue;
            const prev = this.indexStamps.get(String(entry.id));
            if (!prev) {
              // 老缓存没有 fileStamp：先记基线；下一次缓存写入会把它持久化。
              this.indexStamps.set(String(entry.id), stamp);
              stampsChanged = true;
            } else if (prev !== stamp) {
              // 文件还在但内容变了（手动重试复用 id、外部导入、上次缓存写失败）：
              // 重新读文件并原地替换摘要，不能因为“文件存在”就继续相信缓存。
              this.#loadOne(f, /* zombieScan */ true);
              changed = true;
            }
          }
          // 缓存里有、磁盘上没有的（外部删除）→ 摘掉
          const diskSet = new Set(diskFiles);
          const filtered = this.index.filter((e) => diskSet.has(`${e.id}.json`));
          if (filtered.length !== this.index.length) { this.index = filtered; changed = true; }
          for (const id of [...this.indexStamps.keys()]) {
            if (!diskSet.has(`${id}.json`)) this.indexStamps.delete(id);
          }
          if (changed || stampsChanged) {
            if (changed) this.#sortIndex();
            this.#writeIndexCache();
          }
        } catch { /* 对账失败保持现状 */ }
        resolve();
      });
    });
  }
  #reconcileStarted = false;

  #summary(s) {
    return {
      id: s.id,
      chatKey: s.chatKey,
      startedAt: s.startedAt,
      endedAt: s.endedAt ?? null,
      status: s.status,                      // waiting | running | done | noreply | error | aborted
      waitUntil: s.waitUntil ?? null,
      activity: s.activity ?? '',
      webSearchCount: s.webSearchCount ?? 0,
      toolCalls: toolCallCount(s),            // 工具调用次数（列表行要显示，见 toolCallCount 的说明）
      toolCallCounts: (s.toolCallCounts && typeof s.toolCallCounts === 'object' && !Array.isArray(s.toolCallCounts))
        ? { ...s.toolCallCounts } : {},        // 按工具名累计（遥测快路径用，v3 新增）
      outcome: s.outcome ?? null,            // { sent: n, finishReason }
      // 2026-11-23 修（P2）：前端用 s.sent 判断"失败但已经发过话"（不显示重试），
      // 但摘要里只有 outcome.sent。刷新/从磁盘重建列表后 s.sent 消失 → 已发言的
      // 失败会话又出现「重试」、引导第 5 步永远不完成。列表只带计数，不带正文。
      sentCount: Array.isArray(s.sent)
        ? s.sent.length
        : (Number(s.outcome?.sent) || 0),
      // 2026-12-06：拍一拍/表情/撤回/转发/提醒等对外动作计数。它不写 session.sent，
      // 但失败会话重试会重复执行；必须进索引缓存，重启后（会话文件还停在工具调用
      // 前的旧快照时）retrySession 仍能拦住。
      sideEffects: normalizeSideEffects(s.sideEffects),
      usage: s.usage ?? null,
      model: s.model ?? '',
      trigger: s.triggerSummary ?? '',
      promptChars: s.promptChars ?? 0,
      rounds: s.rounds ?? 0,
      // 2026-10-18：错误连同本地化解释一起进摘要 —— 列表/索引从磁盘重建时
      // 也能显示中文错误摘要，而不是刷新后只剩一条没有原因的失败。
      error: s.error ?? null,
      errorHuman: s.errorHuman ?? null,
      errorRaw: s.errorRaw ?? null
    };
  }

  create({ chatKey, trigger, triggerSummary, status = 'running', waitUntil = null }) {
    const session = {
      id: newSessionId(),
      chatKey,
      startedAt: Date.now(),
      endedAt: null,
      status,
      waitUntil,
      trigger,                                 // 'message' | 'proactive'
      triggerSummary: String(triggerSummary ?? '').slice(0, 120),
      triggerText: String(triggerEntriesToText(trigger) ?? ''),
      systemPrompt: '',
      userPrompt: '',
      promptChars: 0,
      model: '',
      rounds: 0,
      toolCalls: 0,                            // 工具调用次数（每条 toolCall 消息 +1，见 orchestrator）
      toolCallCounts: Object.create(null),     // 按工具名的累计次数（跨重试不清，遥测增量用）
      messages: [],                            // OpenAI 消息序列（含工具调用与结果）
      sent: [],                                // 实际发出的每一条
      sideEffects: 0,                          // 不可撤销的对外动作数（拍一拍/提醒等，见 #summary）
      feedbacks: [],
      finishReason: null,
      error: null,
      // 本轮思考档分流结果（2026-11-12）。与 usage 同条存档才能按档位聚合
      // reasoning token，对比全开/灰度的实际收益；老存档没有该字段即为改前基线。
      thinkingRoute: null,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, calls: 0 }
    };
    this.current.set(session.id, session);
    this.#persist(session);
    this.#noteChatDir(chatKey, session.startedAt);
    this.index.unshift(this.#summary(session));
    if (this.keepFiles > 0) this.index = this.index.slice(0, this.keepFiles);
    this.#scheduleIndexCacheWrite();
    return session;
  }

  get(id) {
    if (this.current.has(id)) {
      const s = this.current.get(id);
      return structuredClone(s);
    }
    try {
      const data = JSON.parse(fs.readFileSync(sessionFile(id), 'utf8'));
      // 2026-12-06：sideEffects 只增不减。会话文件可能停在工具调用前的节流快照，
      // 而索引缓存里有更新值（update() 每次都刷新摘要）—— 重启后取二者的 max，
      // 否则 retrySession 会以为"什么都没做过"，把拍一拍/提醒再执行一遍。
      const idx = this.index.find((e) => String(e?.id) === String(id));
      const fromSummary = normalizeSideEffects(idx?.sideEffects);
      if (data && fromSummary > normalizeSideEffects(data.sideEffects)) data.sideEffects = fromSummary;
      return data;
    } catch {
      return null;
    }
  }

  /**
   * 不克隆的读取：**只用于"读出来马上序列化"的热路径**（如 SSE 广播）。
   * 运行中的会话每次 session-update 都要走一次，get() 的 structuredClone
   * 会把整个会话（含每轮 raw 响应）全量复制一遍 —— 纯序列化用不到这份拷贝。
   * ⚠️ 返回的是活对象，调用方绝对不能改它；要改请用 get()。
   */
  peek(id) {
    if (this.current.has(id)) return this.current.get(id);
    try {
      return JSON.parse(fs.readFileSync(sessionFile(id), 'utf8'));
    } catch {
      return null;
    }
  }

  update(id) {
    const s = this.current.get(id);
    if (s) {
      this.#persistThrottled(s);
      const idx = this.index.findIndex((e) => e.id === id);
      if (idx >= 0) this.index[idx] = this.#summary(s);
    }
    return s ?? null;
  }

  /**
   * 按 densify 的 id 映射重写某个会话的 trigger id（2026-12-04 NEW-07）。
   *
   * 原实现写在 routes/sessions.js 里，用 `Array.isArray(item.trigger)` 判断 ——
   * 但 listSummaries() 返回的是 #summary()，其中 trigger 字段是字符串
   * triggerSummary，条件恒假，整段是死代码；而且即便条件成立，update() 对
   * 已结束会话也是空操作（不在 current 里），根本不会落盘。
   * 所以收进这里：运行中的走 update()，已结束的直接读文件、改、写回。
   */
  remapTriggerIds(id, idMap) {
    const mapId = (m) => {
      const nid = idMap.get(Number(m?.id));
      return nid === undefined ? m : { ...m, id: nid };
    };
    const live = this.current.get(id);
    if (live) {
      if (!Array.isArray(live.trigger)) return false;
      live.trigger = live.trigger.map(mapId);
      this.update(id);
      return true;
    }
    const onDisk = this.get(id);
    if (!onDisk || !Array.isArray(onDisk.trigger)) return false;
    onDisk.trigger = onDisk.trigger.map(mapId);
    return atomicWriteSessionFile(id, onDisk);
  }

  /** 设置运行中的活动状态（思考/调用工具）并广播。 */
  setActivity(id, activity) {
    const s = this.current.get(id);
    if (!s) return null;
    s.activity = String(activity ?? '');
    this.update(id);
    return s;
  }

  finish(id, status, error) {
    const s = this.current.get(id);
    if (!s) return null;
    s.status = status;
    s.endedAt = Date.now();
    if (error != null) s.error = String(error);
    // 终态时把瞬时 activity（如「正在思考…」）替换成有意义的结尾，否则会话索引会永久残留该文案。
    // error 态优先用错误摘要，其它终态按 status 填中文。
    if (status !== 'running' && status !== 'waiting') {
      if (status === 'error' && s.error) {
        // 优先用本地化标题（errorHuman.title），没有才退回错误原文前 100 字 ——
        // 会话索引/列表行的简短摘要要能一眼看懂（2026-10-18）。
        s.activity = `⚠️ 出错：${s.errorHuman?.title || s.error.slice(0, 100)}`;
      } else if (!s.activity || s.activity === '正在思考…') {
        s.activity = ({ done: '已完成', noreply: '无回复', aborted: '已中止' })[status] || s.activity;
      }
    }
    this.current.delete(id);
    this._lastPersistAt?.delete(id);   // 节流时间戳随会话结束清理，防止 map 无限增长
    this.#persist(s);
    const idx = this.index.findIndex((e) => e.id === id);
    if (idx >= 0) this.index[idx] = this.#summary(s);
    this.#scheduleIndexCacheWrite();
    // 清理超出保留数的旧文件
    // ⚠️（2026-10-17）必须走 #pruneFiles()：它删文件前会先把用量补进账本
    //    （appendUsageLedger 按 id 幂等），并跳过运行中/等待中的会话。
    //    曾经这里内联了一份"只删不补账"的裁剪，被裁掉的会话用量直接消失，
    //    就是"今日 200 次运行只算 120 次"的直接原因。
    try { this.#pruneFiles(); } catch { /* ignore */ }
    return s;
  }

  /**
   * 彻底丢弃一个会话：从内存索引移除 + 删掉磁盘文件，**不留"中止"记录**。
   *
   * 用途：档位判定"这次不响应"时，连"等待中"会话都不该出现在会话页
   * （否则用户会看到一堆等半天最后变"中止"的条目，还以为出错了）。
   * 与 finish(id,'aborted') 的区别：finish 是"开始了但没成"，会留下痕迹；
   * 这个是"压根没开始"，干净消失。
   *
   * ⚠️ 只用于从未真正运行过的会话（status='waiting'）。
   *    已经跑过并消耗了 token 的会话要走 finish，别用这个抹掉用量记录。
   */
  discard(id) {
    if (!id) return false;
    const s = this.current.get(id);
    // 已运行过的不允许丢弃（会抹掉用量/成本记录，导致对不上账）
    if (s && s.status !== 'waiting') return false;
    this.current.delete(id);
    this._lastPersistAt?.delete(id);   // r92：节流时间戳随会话删除清理（finish 有，这里原先漏了）
    this.indexStamps.delete(String(id));
    const before = this.index.length;
    this.index = this.index.filter((e) => e.id !== id);
    try {
      const f = sessionFile(id);
      if (fs.existsSync(f)) {
        // ⚠️（2026-10-17）兜底补账本：discard 的既定用途是"从未真正运行"的
        //    会话（无用量，ledgerRecordOf 直接返回 null，这里是空操作）；
        //    但进程被杀留下的"僵尸 waiting 会话"可能带部分用量，补一行
        //    再删，避免这部分 token 凭空消失。
        try { appendUsageLedger(this.#ledgerSourceOfFile(id)); } catch { /* 兜底失败不阻塞删除 */ }
        fs.unlinkSync(f);
      }
    } catch (error) {
      // 2026-12-05 加固：原先这里是 `catch { /* ignore */ }`，删文件失败**连日志都没有**。
      //   QA 实测后果：索引里那一行已经消失、磁盘文件却残留，重启时被 #loadOne 的僵尸回收
      //   改判 aborted —— 用户看到一条"从没见过的幽灵会话"，且排障时日志里查不到任何线索。
      //   ⚠️ 只补日志，**不改行为**：照 N-1 那样"失败就保留索引项"在 discard 上更糟 ——
      //   丢弃的本意就是让这条 waiting 行立刻消失，留着会变成永远不清的僵尸行。
      logger.warn('sessions', `丢弃等待中会话 ${id} 时删除文件失败（${error?.code || (error?.message ?? error)}），重启后该条会被僵尸回收改判 aborted`);
    }
    this.#scheduleIndexCacheWrite();
    return this.index.length < before;
  }

  /**
   * 主动删除一条会话记录（含已结束的）。
   * 与 discard 的区别：discard 只允许删"等待中"的（保护用量记录）；
   * remove 是用户主动清理历史，允许删任何状态，但**不删正在运行的**（那会丢账）。
   * @returns {{ok: boolean, error?: string}}
   *   ok=false 时 error 说明原因（不存在/运行中/文件删不掉）。
   *   **文件系统层面失败**（sessionFile() 抛错，或 unlinkSync 抛错）时不动内存：
   *   索引、current、节流时间戳、索引缓存一个字段都不改 —— 界面那一行还在、可以重试，
   *   重启也会按磁盘文件回来，必须如实上报。
   *   ⚠️ 窄边界例外（与旧版一致，有意保留）：**文件本来就不存在**时按"已删除"处理，
   *   仍会摘索引/删 current —— 否则索引里会留下永远删不掉的幽灵行（磁盘没文件的条目
   *   本就该消失）。这类调用返回 ok:true（索引里有）或 ok:false（两处都没有=会话不存在）。
   *   ⚠️ 非法 id **不跳过**：sessionFile() 抛错会被统一失败分支接住并如实返回
   *   `{ok:false, error:'删除失败（文件被占用或只读）：非法会话 id'}`，因为调用方
   *   明确指名要删这一条，假装成功只会留下"删不掉又不报错"的条目。
   *   （"跳过非法 id"只发生在 clearFinished —— 那里是批量清理，一条脏数据不该
   *   让整次清空永远 409。）
   */
  remove(id) {
    if (!id) return { ok: false, error: '缺少会话 id' };
    const s = this.current.get(id);
    // 正在运行的会话不能删（usage 还在累加，删了账就乱了）；等待中的可以
    if (s && s.status === 'running') return { ok: false, error: '该会话正在运行，不能删除' };
    // 2026-12-05 修（第十三轮 N-1，P2「单条删除也先摘索引」）：**先把文件删掉，成功后才动索引**。
    //   旧实现一进方法就 current.delete / index.filter / _lastPersistAt.delete，然后才 unlink：
    //   文件删不掉时虽然如实回了 409，但界面上那一行**已经消失**，用户无从重试；
    //   重启后 #loadIndex 又按磁盘文件把它读回来 —— 与 D-1 完全同族（上轮只修了批量清空）。
    //   现在失败分支不碰 current / index / _lastPersistAt / 索引缓存中的任何一个。
    let deleted = false;
    let failReason = '';
    let file = null;
    try {
      file = sessionFile(id);
    } catch (error) {
      failReason = this.#deleteFailReason(error);   // 非法 id 也只记原因，不碰索引
    }
    if (!failReason) {
      try {
        if (fs.existsSync(file)) {
          // ⚠️（2026-10-17）与 #pruneFiles 同理：删之前先补账本。
          //    用户主动清历史，不该让"真花掉的 token"从用量统计里消失。
          //    appendUsageLedger 按 id 幂等，结束态落盘时通常已入账。
          try { appendUsageLedger(this.#ledgerSourceOfFile(id)); } catch { /* 兜底失败不阻塞删除 */ }
          fs.unlinkSync(file);
          deleted = true;
        }
      } catch (error) {
        failReason = this.#deleteFailReason(error);
      }
    }
    if (failReason) {
      logger.error('sessions', `删除会话 ${id} 的文件失败（${failReason}）—— 磁盘仍在，重启后会重新出现；请关闭占用该文件的程序后重试`);
      // 回给界面的只给错误码：完整 message 带本机绝对路径，按项目口径不越过 HTTP 边界。
      return { ok: false, error: `删除失败（文件被占用或只读）：${failReason.split('：')[0]}` };
    }
    // —— 走到这里说明文件已删除（或本来就没有文件），此时才摘索引 ——
    const existedInIndex = this.index.some((e) => e.id === id);
    // 2026-12-05 加固：unlink 成功后这几步目前不会抛，但一旦将来插进可抛操作（同步日志、
    //   事件广播…），就会留下"文件已删、索引还在"的半状态 —— 当前进程里那条幽灵行点删除
    //   才会消失，用户会以为删除失败。这里兜住：记日志，但**仍返回 ok:true**（文件确实
    //   删掉了，这是事实；回 409 会诱导用户反复重试一个已经不存在的东西）。
    try {
      this.current.delete(id);
      this._lastPersistAt?.delete(id);   // r92：节流时间戳随会话删除清理（finish 有，这里原先漏了）
      this.index = this.index.filter((e) => e.id !== id);
      this.indexStamps.delete(String(id));
    } catch (error) {
      logger.error('sessions', `会话 ${id} 的文件已删除，但索引更新失败（${error?.message ?? error}），重启后会按磁盘对账`);
    }
    this.#scheduleIndexCacheWrite();
    // id 不在索引但磁盘确实删掉了文件 → 也算成功；两样都没有 → 会话不存在。
    return { ok: existedInIndex || deleted };
  }

  /**
   * 把删除会话文件时的异常压成「短码：原因复述」。
   *
   * D-5 / N-4（2026-12-05）：`new Error()` 的 name 就是 'Error'，把它当短码等于给用户看
   *   「删除失败（文件被占用或只读）：Error」—— 既没信息量又误导（不一定是占用）。
   *   正则必须覆盖任意驼峰构造器名（MyCustomError / TypeError / RangeError …），
   *   只保留真正"像错误码"的 name（如 'AbortError' 之外的自定义短码）。
   *   对外文案只取冒号前这一段，完整 message 带本机绝对路径，不越过 HTTP 边界。
   */
  #deleteFailReason(error) {
    const errName = String(error?.name || '');
    const nameIsCode = errName && !/^[A-Za-z]*Error$/.test(errName);
    const code = error?.code
      || (String(error?.message || '').startsWith('非法会话 id') ? '非法会话 id' : (nameIsCode ? errName : '删除失败'));
    return `${code}：${error?.message ?? error}`;
  }

  /**
   * 清空全部已结束的会话记录（保留正在运行/等待的）。
   * @returns {{removed: number, failed: number, failedIds: string[], failedIdsTruncated: boolean}}
   *   failed>0 表示有会话文件没删掉（占用/只读），它们**仍留在索引里**且重启后会重新
   *   出现；removed 只统计真正删掉（或本来就没有文件）的条目，两者不重叠。
   *   failedIds 最多列 8 条（避免 409 body 无限大），超出时 failedIdsTruncated=true ——
   *   调用方**不能只按 failedIds 重试**（会漏掉后面的；这些条目本来就还在索引里，
   *   下一次"清空"会一起重试）。
   *   索引里 id 非法的脏条目：跳过 + warn、不计 failed、也不再保留（无法确定文件，留着只会每次清空都 warn）。
   */
  clearFinished() {
    const keepIds = new Set();
    for (const [id, s] of this.current) {
      if (s && (s.status === 'running' || s.status === 'waiting')) keepIds.add(id);
    }
    let removed = 0;
    let failed = 0;
    const failedIds = [];
    const failedSet = new Set();   // 删失败：留在索引里（保持原位置）
    const dropIds = new Set();     // id 非法、无法确定文件的脏条目：丢弃
    for (const e of this.index) {
      if (keepIds.has(e.id)) continue;
      // ⚠️（2026-10-17 N8）**删文件之前必须先补账本**。
      //    账本是会话文件之外唯一能给出"这天花了多少"的长期凭据，
      //    而 app.js 的 aggregateDayFromArchive / authoritativeGapForDay 会用它
      //    给历史日补差（否则这些用量只剩"已生成快照的那几天"还能查到）。
      //    正常路径下会话在结束态 #persist 时就已入过账，appendUsageLedger 按 id
      //    幂等 → 这里是空操作；只有"结束那次落盘失败"或"旧版本遗留的会话文件"
      //    才会真正补上一行。反过来看，这段代码让界面那句
      //    "不影响用量统计的历史数据"从**空话**变成了**事实**。
      try { appendUsageLedger(this.#usageSourceOf(e)); } catch { /* 兜底失败不阻塞清理 */ }
      // 2026-12-05 修（NEW-P2-003 / 第十三轮 D-1）：单条删除失败不能静默跳过 —— 否则界面报
      //   "已清空"，重启后这些会话又被 #loadIndex/reconcileInBackground 读回来。
      let file = null;
      try {
        file = sessionFile(e.id);
      } catch (error) {
        // 索引里的脏条目（id 非法，多半来自被外部改写的索引缓存）：没有对应文件可删，
        // 丢掉即可，不算"删除失败"—— 否则一条脏数据会让整个"清空"永远回 409。
        logger.warn('sessions', `清空时跳过一条 id 非法的索引项：${String(e?.id ?? '').slice(0, 40)}（${error?.message ?? error}）`);
        dropIds.add(e.id);
        continue;
      }
      // 2026-12-05 修（第十三轮 D-1，P2「二次清空假成功」）：**先删成功再摘索引**。
      //   旧实现一进循环就 `removed++` 并把条目排除在 remaining 之外，然后才 unlink；
      //   文件删不掉时该条目已经从 this.index 里消失 —— 用户照提示重试一次，这次循环
      //   根本看不到它，于是返回 {removed:0,failed:0} → 路由回 200 {ok:true}，
      //   而磁盘文件仍在、重启后会话复活（QA 实测：第 1 次 409 {removed:2,failed:1}，
      //   第 2 次 200 {ok:true,removed:0}）。
      //   现在：只有 unlink 成功（或本来就没有文件）才计入 removed 并摘除；
      //   抛错的条目 push 回 remaining，下次清空仍会看到它、仍会如实报 409。
      try {
        if (fs.existsSync(file)) fs.unlinkSync(file);
      } catch (error) {
        failed += 1;
        // 2026-12-05 加固：只列前 8 条（409 body 不能无上限），但必须把"还有更多"这个
        //   事实带出去（failedIdsTruncated）—— 否则前端/上层按 failedIds 重试会漏条目。
        if (failedIds.length < 8) failedIds.push(e.id);
        failedSet.add(e.id);   // 留在索引里，下次清空仍会重试并如实上报
        logger.error('sessions', `清空已结束会话时删除 ${e.id} 失败（${error?.code || (error?.message ?? error)}），该会话重启后会重新出现`);
        continue;
      }
      removed += 1;
      this._lastPersistAt?.delete(e.id);   // r92：节流时间戳随会话删除清理（仅删除成功时）
    }
    // 2026-12-05 加固（原本记作「第十三轮 N-2 修复」，**经 QA 复验为误报**）：
    //   旧写法（循环内 `remaining.push`）在幸存的条目之间**本来就保持原相对顺序** ——
    //   当时观察到的「运行中的会话被挤到末尾」，其实是拿"幸存者"跟"删除前的全量列表"
    //   比位置（aaa/eee 被删掉后，ddd 本来就在最后）。这里改成按原索引顺序 filter，
    //   行为等价，但把「保留项先收集、失败项后追加」这种将来容易写错的形状挡掉：
    //   那种写法下顺序会变成 [删不掉…, 运行中…]，运行中的会话被挤到末尾。
    //   语义不变：keepIds（运行中/等待中）与 failedSet（删不掉）保留，dropIds（脏 id）丢弃，
    //   其余（已成功删除）消失。
    this.index = this.index.filter((e) => !dropIds.has(e.id) && (keepIds.has(e.id) || failedSet.has(e.id)));
    this.#scheduleIndexCacheWrite();
    // failedIds 被截断时（10 条删不掉只列 8 个）必须让调用方知道"还有更多"，
    // 否则按 failedIds 逐条重试会漏掉后面那些。
    return { removed, failed, failedIds, failedIdsTruncated: failed > failedIds.length };
  }

  /**
   * 取一个会话的"账本源对象"（供 clearFinished 补账用）。
   *
   * 优先读磁盘上的会话文件：只有它带 `retriedUsage`（重试归档的 token 也算钱）
   * 与 `vendor`，用索引摘要会少算或字段缺失。
   * 文件缺失/损坏时退回索引摘要 —— 它至少有 id/chatKey/startedAt/endedAt/
   * usage/model/webSearchCount，足以构成一条可用的账本记录。
   */
  #usageSourceOf(entry) {
    try {
      const data = JSON.parse(fs.readFileSync(sessionFile(entry.id), 'utf8'));
      if (data && typeof data === 'object') return data;
    } catch { /* 退回索引摘要 */ }
    return entry;
  }

  listSummaries(limit = 100) {
    return this.index.slice(0, limit);
  }

  /** 今日 token 统计（含运行中的）。 */
  todayUsage(dayKey) {
    let promptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;
    let cachedTokens = 0;
    let runs = 0;
    let webSearchCount = 0;
    // 结束的会话记在汇总文件里
    try {
      const data = readStateJson(path.join(DATA_DIR, 'usage-today.json'));
      if (data?.dayKey === dayKey) {
        promptTokens = data.promptTokens || 0;
        completionTokens = data.completionTokens || 0;
        totalTokens = data.totalTokens || 0;
        cachedTokens = data.cachedTokens || 0;
        runs = data.runs || 0;
        webSearchCount = data.webSearchCount || 0;
      }
    } catch (e) {
      // 2026-11-28：UI 读到空/NUL/坏 JSON 时也隔离掉，别等下一次 finish；
      // 下一次结算会按新槽写入。其它 IO 错误保持“本次读不到”的零值。
      if (e instanceof SyntaxError) {
        const f = path.join(DATA_DIR, 'usage-today.json');
        const dst = quarantineCorrupt(f);
        if (!todayUsageCorruptLogged) {
          todayUsageCorruptLogged = true;
          logger.warn('sessions', `usage-today.json 损坏（${e.message}）${dst ? `，已隔离为 ${dst}` : ''}，用量页暂按零值显示，下一次结算重建`);
        }
      }
    }
    // 加上运行中的
    for (const s of this.current.values()) {
      promptTokens += s.usage.promptTokens;
      completionTokens += s.usage.completionTokens;
      totalTokens += s.usage.totalTokens;
      cachedTokens += Number(s.usage.cachedTokens) || 0;
      webSearchCount += Number(s.webSearchCount) || 0;
    }
    return { dayKey, promptTokens, completionTokens, totalTokens, cachedTokens, runs, webSearchCount };
  }

  /** 在会话结束时累加今日用量。 */
  #bumpTodayUsage(s) {
    // ── 把重试归档的用量并进来（2026-10-07）──
    // orchestrator 的 #resetSessionForRetry 会把"已消耗但本轮作废"的 token 归档到
    // retriedUsage（因为重试时 live.usage 被归零）。那笔钱是真花了，不并进来
    // → 成本看板**系统性偏低**，且偏低程度取决于重试次数（无法对账）。
    const archived = s.retriedUsage || null;
    const eff = {
      calls: (Number(s.usage?.calls) || 0) + (Number(archived?.calls) || 0),
      promptTokens: (Number(s.usage?.promptTokens) || 0) + (Number(archived?.promptTokens) || 0),
      completionTokens: (Number(s.usage?.completionTokens) || 0) + (Number(archived?.completionTokens) || 0),
      totalTokens: (Number(s.usage?.totalTokens) || 0) + (Number(archived?.totalTokens) || 0),
      cachedTokens: (Number(s.usage?.cachedTokens) || 0) + (Number(archived?.cachedTokens) || 0)
    };
    /* ⚠️ 只结算**尚未结算的增量**（2026-11-17 修 BUG-1）。
       背景：手动重试复用同一会话 id —— 首次 finish('error') 时 #persist 已经
       把 usage 结算过一次；重试成功后第二次 finish('done') 会把同一笔（此时在
       retriedUsage 里）再加一遍 → 遥测/today 虚高，与账本/用量页对不上。
       修法：会话对象上记 billedUsage（上次结算到的累计快照），本次只累加
       eff - billedUsage。这样任意次数重试都只结算各段真实增量，总和恒等于
       实际花费；runs 也只在首次（增量>0 且 billed 为空）计 1 次。 */
    const billed = s.billedUsage || null;
    const delta = {
      calls: Math.max(0, eff.calls - (Number(billed?.calls) || 0)),
      promptTokens: Math.max(0, eff.promptTokens - (Number(billed?.promptTokens) || 0)),
      completionTokens: Math.max(0, eff.completionTokens - (Number(billed?.completionTokens) || 0)),
      totalTokens: Math.max(0, eff.totalTokens - (Number(billed?.totalTokens) || 0)),
      cachedTokens: Math.max(0, eff.cachedTokens - (Number(billed?.cachedTokens) || 0))
    };
    /* 零消耗会话（aborted 的等待会话：从未调用模型、token 全 0）不计 runs，
       否则"今日运行次数"会被暂停/未命中等中止事件虚增，与 LLM 调用次数脱节。
       delta 全 0 表示该会话这次 finish 没有新增用量（如重试后归因重复），直接跳过。 */
    if (delta.calls === 0 && delta.totalTokens === 0) return;
    // ⚠️ dayKey 必须用**结束**时间，不是开始时间（2026-10-07 修）。
    //   usage-today.json 是单槽文件：跨零点的会话若最后才 finish，用 startedAt 会把
    //   dayKey 打回昨天，下面 `parsed?.dayKey === dayKey` 不匹配 → data 保持全零初始值
    //   → **整体覆盖写回，今天的用量凭空消失**。
    //   实测序列（A昨天/B今天/C昨天最后结束/D今天）：真实消耗 600，文件显示 100，
    //   runs 显示 1（真实 2）。方向取决于会话结束顺序，不可预测、无法通过对比发现。
    const dayKey = localDayKey(s.endedAt ?? Date.now());
    const todayFile = path.join(DATA_DIR, 'usage-today.json');
    let data = { dayKey, promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, runs: 0, webSearchCount: 0 };
    let stale = null;
    let todayUnreadable = false;
    try {
      const parsed = readStateJson(todayFile);
      if (parsed?.dayKey === dayKey) data = parsed;
      else stale = parsed;
    } catch (error) {
      // 2026-11-18 修（P1）：只有 ENOENT 才等于"新的一天"。
      //   其它读失败（EBUSY/EPERM/EACCES/解析失败）若也走"新的一天"，data 保持全零，
      //   下面的整份覆盖写会把当天已累积的用量清零，且 stale 为 null 连归档都没有。
      //   口径与 store.loadChat 一致：读不出来就不许覆盖，本次结算跳过。
      if (error?.code === 'ENOENT') {
        // 新的一天：data 保持默认
      } else if (error instanceof SyntaxError) {
        // 2026-11-28：空/NUL/坏 JSON 是已经坏了。隔离留档后按新槽重算，
        // 否则每一次 finish 都会“读取失败 → 跳过”，当天的用量永远结算不进去。
        // 历史用量仍在 usage-ledger / usage-archived-days，不受影响。
        const dst = quarantineCorrupt(todayFile);
        logger.warn('sessions', `usage-today.json 损坏（${error.message}）${dst ? `，已隔离为 ${dst}` : ''}，按新一天重算；账本 NDJSON 不受影响`);
      } else {
        todayUnreadable = true;
      }
    }
    if (todayUnreadable) {
      logger.warn('sessions', 'usage-today.json 读取失败，本次用量结算已跳过（避免用空账覆盖当天累计；账本 NDJSON 不受影响）');
      return;
    }
    // dayKey 不匹配时**不丢弃旧槽位**：先按天归档（usage-archived-days.json）再开新槽，
    // 否则跨零点那部分的用量就永久查不到了。
    // 2026-11-19 修（第九轮 P3-3）：归档写失败必须中止本次结算 —— 原实现忽略
    // 归档的 atomicWriteText 返回值，旧槽被下面的换槽覆盖后，该日用量在
    // archived-days 与 today 里同时消失。归档失败时保留旧槽位不动、下次 finish
    // 重试（与文件头的"宁可重复也不漏账"口径一致）。
    if (stale && (Number(stale.totalTokens) || 0) > 0) {
      let archived = false;
      try { archived = this.#archiveDayUsage(stale); } catch { archived = false; }
      if (!archived) {
        logger.warn('sessions', '跨零点归档写入失败，本次用量结算已跳过（旧槽位保留，下次 finish 重试；账本 NDJSON 不受影响）');
        return;
      }
    }
    // 两个账本要么都提交、要么都回退：先留一份旧快照，totals 写失败时把 today 还原，
    // 避免"today 已加 delta、基线没更新 → 下次 finish 再计一次"的部分提交状态。
    const prevData = JSON.parse(JSON.stringify(data));
    data.promptTokens += delta.promptTokens;
    data.completionTokens += delta.completionTokens;
    data.totalTokens += delta.totalTokens;
    data.cachedTokens = (data.cachedTokens || 0) + delta.cachedTokens;
    // runs = 会话数（用量页按 sessionId 去重），同一会话重试成功不重复计。
    // 首次结算（billed 为空）才 +1；后续重试只有 token 增量、没有 runs 增量。
    if (!billed) data.runs += 1;
    // 搜索次数是会话级累加字段，与 token 同理只结算增量，避免重试重复计入。
    data.webSearchCount = (data.webSearchCount || 0)
      + Math.max(0, (Number(s.webSearchCount) || 0) - (Number(billed?.webSearchCount) || 0));
    // r92（R78-6）：统一走 atomic-write（tmp 带 pid + 被锁目标短退避重试），
    // 不再在本文件里手写一份 rename —— 与 store / migrate / reminders 口径一致。
    // 2026-12-13（L3）：today 的写入挪到累计账本读取成功之后再执行（见下方）。
    // 旧顺序先写 today、再读 totals；totals 一次 EBUSY 会让本次结算半途而废，
    // today 已加 delta 但 billedUsage 没更新，重试时同一笔再算一遍（120 → 220）。

    // 累计总量（匿名遥测的唯一数据源：调用次数 + 三档 token 数，无任何身份信息）
    // 2026-11-15：本文件首次创建 = 该安装第一次产生真实用量。写成功后立刻上报一次，
    // 否则要等 6 小时定时器，新装用户常在这之前就退出了（见 telemetry.js 文件头）。
    let justCreatedTotals = false;
    try {
      const tPath = path.join(DATA_DIR, 'telemetry-totals.json');
      const totalsFirstWrite = !fs.existsSync(tPath);
      let t = { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, toolCounts: {} };
      // 2026-12-04（NEW-06）：文件**存在**但读不出来（EBUSY / EACCES / 内容损坏）
      //   不能当成"首次"—— 旧写法 catch 后沿用零骨架，随后把零骨架 + 本次增量
      //   写回，终身累计（calls/tokens/toolCounts）被永久清零，_imports 去重指纹
      //   也一起丢，之后重复导入会再加一遍。这里读失败就抛给外层跳过本次写入，
      //   保留原文件，下次 finish 再试（与 usage-today 的"读失败不覆盖"同口径）。
      if (!totalsFirstWrite) {
        try {
          t = { ...t, ...JSON.parse(fs.readFileSync(tPath, 'utf8')) };
        } catch (e) {
          throw new Error(`telemetry-totals 读取失败，本次跳过累计写入：${e?.message ?? e}`);
        }
      }
      // ⚠️ calls 的口径是「LLM 调用次数」（与用量页一致：带 token 用量的 raw 条目数），
      //    不是会话数；与 telemetry.js 的重建逻辑保持同一算法。
      //    重试归档的调用也要计入（那些 raw 已被 messages=[] 清掉，不数就少记）。
      //    eff.calls 已经包含 archived.calls + 当前 messages 里的调用数；这里改为
      //    结算未计费的 delta.calls，重试二次 finish 不会把首次的调用再数一遍。
      t.calls += delta.calls;
      t.promptTokens += delta.promptTokens;
      t.completionTokens += delta.completionTokens;
      t.totalTokens += delta.totalTokens;
      // 工具调用明细：必须用**累计明细**（s.toolCallCounts）而不是当前 messages。
      // 手动重试会清空 messages，同名工具重试前后各调一次时，只看 messages 会得到
      // 1 - 基线1 = 0，白丢一次调用（tests/retry-billing 同名工具回归）。
      if (!t.toolCounts || typeof t.toolCounts !== 'object') t.toolCounts = {};
      const billedTools = (billed && billed.toolCounts && typeof billed.toolCounts === 'object') ? billed.toolCounts : {};
      const curTools = Object.create(null);
      const cumulative = (s.toolCallCounts && typeof s.toolCallCounts === 'object' && !Array.isArray(s.toolCallCounts))
        ? s.toolCallCounts : null;
      if (cumulative && Object.keys(cumulative).length > 0) {
        for (const [name, n] of Object.entries(cumulative)) {
          if (name) curTools[name] = (Number(n) || 0);
        }
      } else {
        // 老会话 / 测试直接塞 messages 的兜底：累计字段为空时仍从 messages 数一次。
        // 真正的重试路径会在 #resetSessionForRetry 里把基线灌进 toolCallCounts，
        // 不会走这里，所以同名工具重试仍按累计口径。
        for (const m of (s.messages || [])) {
          const name = m?.toolCall?.name;
          if (name) curTools[String(name)] = (curTools[String(name)] || 0) + 1;
        }
      }
      for (const [name, n] of Object.entries(curTools)) {
        const inc = Math.max(0, n - (Number(billedTools[name]) || 0));
        if (inc > 0) t.toolCounts[name] = (t.toolCounts[name] || 0) + inc;
      }
      // 2026-12-13（L3）：两个账本都准备好再落盘。先写 today；若 totals 写失败，
      // 下面的补偿会把 today 还原到结算前。totals 读取失败则根本不会走到这里，
      // today 保持原样，下次 finish 重新结算同一笔，不会重复。
      if (!atomicWriteText(todayFile, JSON.stringify(data))) return;
      // 原子写（2026-10-07）：原先是裸 writeFileSync，中途被杀会留下截断文件。
      // 而 loadTotals() 对损坏的兜底是**全量重扫sessions/**（实测 185MB / 1963 文件
      // 要 20+ 秒同步阻塞），反复损坏会把启动拖垮；且重建只统计磁盘上还留着的会话，
      // 清理过的历史无法区分"被清理"与"未发生" → 累计量永久缺口。
      const totalsWritten = atomicWriteText(tPath, JSON.stringify(t));
      if (totalsWritten) {
        justCreatedTotals = totalsFirstWrite;
        // 两个账本都落盘成功后，把本次结算到的累计量记为新基线。
        // 保存在会话对象上随 #persist 写进会话文件，重试复活（get 读磁盘）后仍在。
        // 失败时不更新 → 下次 finish 会把这段重新结算，保证不漏账（宁可重复也不漏）。
        s.billedUsage = {
          ...eff,
          webSearchCount: Number(s.webSearchCount) || 0,
          toolCounts: { ...curTools }
        };
      } else {
        // 部分提交补偿：today 已写入但 totals 失败 → 把 today 还原到结算前，
        // 下次 finish 从头结算两个账本。回滚也失败时保留现场，至少不丢数据。
        console.error('[sessions] 遥测累计账本写入失败，已尝试回滚 usage-today.json');
        if (!atomicWriteText(todayFile, JSON.stringify(prevData))) {
          console.error('[sessions] usage-today.json 回滚也失败：本次 delta 可能在下次 finish 重算，请检查磁盘权限/空间');
        }
      }
    } catch (e) {
      // 遥测记账失败不影响主流程，但必须留痕 —— NEW-06 就是"读失败被当成首次、
      //   静默把终身累计清零"，没有日志时完全无法察觉。
      logger.warn('sessions', `遥测累计账本结算失败（本次跳过，原文件保留）：${e?.message ?? e}`);
    }
    // 只在 totals 确实首次写成功时触发：写失败时 loadTotals() 读不到数据，发了也白发。
    // reportOnFirstUsage 内部 fire-and-forget，绝不阻塞会话结束主流程。
    if (justCreatedTotals) void reportOnFirstUsage();
  }

  /**
   * 把 usage-today.json 的旧槽位按天归档到 usage-archived-days.json（2026-10-07 新增）。
   *
   * 背景：usage-today.json 是**单槽**文件（只存"今天"）。跨零点时若直接覆盖，
   * 昨天那部分用量就消失了（见 #bumpTodayUsage 里的说明）。所以 dayKey 不匹配时
   * 先把旧槽位按天归档再开新槽 —— 归档后历史仍可在用量页查到。
   *
   * ⚠️ 归档写到**独立文件** usage-archived-days.json，不写 usage-daily.json。
   *
   * 曾经两者共用 usage-daily.json，踩了大坑：app.js 的日快照层
   * （src/app.js 的 loadUsageDaily/saveUsageDaily）与本方法对同一个文件做
   * read-modify-write，两边写入的结构还不兼容 —— 本方法写的是扁平
   * {promptTokens, runs, webSearchCount, ...}，app.js 读的是嵌套的
   * { sig, aggregates: { totals, chats, models, searchCount, toolCounts } }。
   * 后果是 app.js 每次判定这些条目失效 → 从 sessions 档案重算该日 →
   * 用自己的结构**覆盖掉**本方法累加进去的 webSearchCount（重算路径里
   * 根本没有这个字段），于是跨零点的搜索次数被静默丢弃。
   * 分文件后：app.js 只管自己的快照，本方法只管本文件，互不干扰。
   *
   * 本文件是"结算流水"，不是统计快照 —— 统计口径以 app.js 的重算为准，
   * 本文件只在 sessions 原始文件被清理后仍留一份底。
   */
  #archiveDayUsage(stale) {
    // 返回 true = 归档已落盘（或确认是重复归档已跳过）；false = 写失败。
    // 2026-11-19 修（第九轮 P3-3）：返回值原来被调用方忽略 —— ① 归档写失败时
    // 旧槽仍被换槽覆盖，该日用量在 archived-days 与 today 里同时消失（凭空蒸发）；
    // ② 换槽写失败（:753 静默 return）会让下一次 finish 对同一份旧槽**再归档一次**，
    //    usage-archived-days 累计虚高。现在：写失败如实返回 false（调用方中止本次
    //    结算、保留旧槽位，下次 finish 重试）；幂等指纹（六项计量拼接）挡住重复归档。
    if (!stale?.dayKey) return true;   // 没有可归档的内容 = 无事可做
    const file = path.join(DATA_DIR, 'usage-archived-days.json');
    let doc = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') doc = parsed;
    } catch (e) {
      // 2026-11-23 修（P2）：只有文件不存在才能当空文档新建。EBUSY/EACCES/损坏
      //   时若继续用 `{}` 回写，会把所有已归档天的历史用量永久清零（同
      //   #bumpTodayUsage 的 todayUnreadable 保护）。写失败就返回 false，
      //   调用方保留旧槽位，下次 finish 重试。
      if (e?.code !== 'ENOENT') {
        logger.error('sessions', `用量归档读取失败，已中止本次归档（保留旧数据）：${e?.message ?? e}`);
        return false;
      }
    }
    const days = (doc.days && typeof doc.days === 'object') ? doc.days : {};
    const lastFp = (doc.lastFp && typeof doc.lastFp === 'object') ? doc.lastFp : {};
    const fp = ['promptTokens', 'completionTokens', 'totalTokens', 'cachedTokens', 'runs', 'webSearchCount']
      .map((k) => String(Number(stale[k]) || 0)).join('|');
    if (lastFp[stale.dayKey] === fp) return true;   // 这份旧槽上次已归档（换槽写失败后的重放）
    // 已存在则累加，不覆盖（跨零点那部分必须保住）
    const cur = days[stale.dayKey] || { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, runs: 0, webSearchCount: 0 };
    for (const k of ['promptTokens', 'completionTokens', 'totalTokens', 'cachedTokens', 'runs', 'webSearchCount']) {
      cur[k] = (Number(cur[k]) || 0) + (Number(stale[k]) || 0);
    }
    days[stale.dayKey] = cur;
    lastFp[stale.dayKey] = fp;
    return atomicWriteText(file, JSON.stringify({ version: 1, days, lastFp }));
  }

  /**
   * 运行中会话的落盘节流：每个会话 2 秒内最多写一次盘。
   *
   * 曾经 update() 每次都 #persist —— activity 翻转（每轮 2 次）、每个工具调用
   * 都会同步 writeFileSync 整个会话 JSON（含提示词与所有消息，越跑越大）。
   * 同步写盘阻塞 event loop，排在后面的 SSE 广播/HTTP 响应全被拖慢。
   *
   * 可靠性：finish() 仍走 #persist 直接落最终态，所以留档完整性不变；
   * 代价是进程崩溃时最多丢 2 秒的运行中进度（索引摘要不受影响，在内存里）。
   */
  #persistThrottled(s) {
    const now = Date.now();
    this._lastPersistAt ||= new Map();
    const last = this._lastPersistAt.get(s.id) || 0;
    if (withinWindow(last, 2000, now)) return;
    this._lastPersistAt.set(s.id, now);
    this.#persist(s);
  }

  #persist(s) {
    try {
      fs.mkdirSync(SESSIONS_DIR, { recursive: true });
      if (s.status !== 'running' && s.status !== 'waiting') {
        // ⚠️ 顺序要紧：账本必须在 #pruneFiles/finish 的删除之前写。
        //   会话文件一旦被 keepFiles 裁掉，它携带的用量就再也读不到了
        //   （这正是"用量估算不更新"的根因，见 src/usage-ledger.js）。
        //   账本是这里唯一的长期凭据，先写它才安全。
        appendUsageLedger(s);
        // ⚠️ 结算必须在写会话文件**之前**（2026-11-17 修 BUG-1）：
        //   #bumpTodayUsage 会在 s 上打 billedUsage 基线（已结算累计快照），
        //   它必须随本次终态一起写进会话文件 —— 否则手动重试从磁盘读回时
        //   基线丢失，二次 finish 会把首次的用量重复结算。原顺序是先写文件
        //   再结算，基线留在内存里没落盘，重试读磁盘副本就回到 0 了。
        this.#bumpTodayUsage(s);
      }
      // 2026-11-19 修（第九轮 P3-4）：返回值弃用 —— 磁盘满/被锁时写不进去也走
      // "成功"路径：终态会话静默不落盘、重启后从会话页消失；手动重试还会把
      // usage 二次结算（billedUsage 基线只在内存）。同文件 753 行与 store.js 都
      // 检查了返回值，唯独这里漏（回归型缺口）。
      const wrote = atomicWriteText(sessionFile(s.id), JSON.stringify(s, null, 1));
      if (!wrote) {
        console.error(`[sessions] 会话 ${s.id}（${s.chatKey}）落盘失败：磁盘写入未成功（详见 atomic-write 日志）。`
          + '内容仍在内存；若随后重启，该会话可能从会话页消失，其用量也可能被重复结算。');
        // 2026-11-29（S2-9）：把失败挂到索引项上，让前端能显示"本次记录未写入磁盘"，
        //   而不是让会话页全绿、重启后整条消失。
        try {
          const item = this.index.find((e) => e && e.id === s.id);
          if (item) item.persistError = '会话记录未能写入磁盘（磁盘满/被占用），重启后可能丢失';
        } catch { /* 索引不可写就只留日志 */ }
      } else {
        const stamp = this.#stampOfFile(s.id);
        if (stamp) this.indexStamps.set(String(s.id), stamp);
      }
    } catch (error) {
      console.error('[sessions] 持久化失败:', error?.message ?? error);
    }
  }
}

function localDayKey(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 非负整数；任何缺失/脏值都归 0（sideEffects 只增不减，读取时取 max）。 */
function normalizeSideEffects(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function triggerEntriesToText(trigger) {
  // trigger 在创建时是数组（触发条目），这里只做摘要展示用
  if (Array.isArray(trigger)) {
    return trigger.map((m) => `${m.senderName || m.senderId || '?'}: ${String(m.text ?? '').slice(0, 80)}`).join(' | ');
  }
  return '';
}
