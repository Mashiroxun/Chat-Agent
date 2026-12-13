// 每个会话（group:xxx / private:xxx）一个不断增长的 JSON 消息存储。
// 这是新架构的核心数据结构：模型不携带对话历史，每次运行都从这里拼接"过去状态"。
//
// 条目格式：
// {
//   id:        本地递增序号（自 1 起，同群唯一，用于 UI 定位）
//   mid:       QQ 消息 id（可为负数；自己主动发送的本地记录可能没有）
//   ts:        时间戳毫秒
//   senderId:  QQ 号（自己发送的为 selfId）
//   senderName:群名片/昵称（自己发送的为 botName）
//   text:      解析后的纯文本（[图片] 等占位符已内联）
//   self:      是否是机器人自己发的
//   read:      已读状态（运行开始时批量置 true）
//   reply:     可选 { sender, text }：该消息引用/回复的对象摘要
//   media:     可选 [{ kind, url, file, faceId, summary }] 原始媒体定位信息
// }
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { logger } from './logger.js';
import { atomicWriteJson } from './atomic-write.js';
import { withinWindow } from './elapsed.js';

const MESSAGES_DIR = path.join(DATA_DIR, 'messages');
// r92（R78-2）：内存缓存的会话数上限。120 个会话 × 单会话消息上限，是
// "常驻内存不失控"与"活跃会话不反复读盘"的平衡点；被淘汰的会话下次访问
// 重读磁盘（单文件毫秒级），行为无感。
const MAX_CACHED_CHATS = 120;

// 元信息里 lastText 的保留长度（见 getChatMeta 的注释）：它只用于列表预览，
// 消费方最多取前 30 字。定 200 是给 UI 一行留足余量，同时给 4000 条缓存封顶。
const CHAT_META_LAST_TEXT_MAX = 200;

// ── 存档落盘节流（报告3 M5，2026-10-17）────────────────────────────────────
//
// 问题：saveChat 是**同步全量重写**（writeFileSync + renameSync），而
// appendIncoming / appendSelf 在 ingest 热路径上**每条消息**都无条件调用它。
// 单群存档长到 1MB 时一次写约 5~15ms，全部记在主进程的 event loop 账上 ——
// 群里连续来消息时，排在后面的 SSE 广播 / HTTP 响应 / agent 轮次一起被拖慢。
//
// 对照：sessions.js 早就为**会话文件**做了 2 秒节流（#persistThrottled），
// 只有 store 的消息存档漏了 —— 属"修复覆盖不全面"，不是新问题。
//
// 语义：**节流（leading + trailing）而不是防抖**。
//   窗口内第一次调用立刻写；窗口内的后续调用只登记"这份状态待写"，由尾随定时器
//   在窗口结束时补写一次。若用防抖，一个持续来消息的群会把落盘无限推迟
//   （每条消息都重置计时器），那不是节流，是"永远不写"。
//
// 可靠性：崩溃/断电最多丢 SAVE_THROTTLE_MS 毫秒的消息。正常退出走
//   flushPendingSaves()（app.js 的 stop() 与两条强制退出兜底都会调），
//   所以"点退出后消息还在"这条不受影响。
//
// 2026-12-05：300ms → 1000ms。实测单群 2.2 万条 / 6MB 时，一次 stringify 约 19ms，
//   再加整份原子写；300ms 窗口意味着活跃群仍可能每秒重写 3 次。1s 明显降低主线程
//   占用，崩溃时最多多丢 0.7 秒消息（正常退出仍会 flush）。
const SAVE_THROTTLE_MS = 1000;
const saveLastAt = new Map();      // chatKey -> 上次真正落盘的时刻
const savePending = new Map();     // chatKey -> { state, timer }（待落盘）

/** 取消某会话的待落盘（数据移植前必须调，否则旧内容会盖上刚导入的新内容）。 */
function cancelPendingSave(key) {
  const pend = savePending.get(key);
  if (pend) {
    try { clearTimeout(pend.timer); } catch { /* ignore */ }
    savePending.delete(key);
  }
  saveLastAt.delete(key);
}

function chatFile(chatKey) {
  // chatKey 形如 group:123 / private:456
  const safe = String(chatKey).replace(/[^a-z0-9_]/gi, '_');
  return path.join(MESSAGES_DIR, `${safe}.json`);
}

// 读存档时可短退避重试的错误码（杀软实时扫描 / 备份软件 / 索引器会短暂独占文件）。
const RETRYABLE_READ_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENFILE']);

/** 同步短睡（Node 主线程实测可用；不支持时直接跳过退避）。 */
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* 不支持则跳过 */ }
}

function loadChat(chatKey) {
  const file = chatFile(chatKey);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    // 文件不存在 = 真的新会话，正常返回空状态。
    if (error?.code === 'ENOENT') return { chatKey, nextLocalId: 1, messages: [] };

    // ⚠️ 2026-11-18 修（P0）：其它读失败（EBUSY / EPERM / EACCES / EMFILE）**绝不能**
    //   当成"新会话"返回空状态。空状态会被 #state 缓存，下一条消息到达时 saveChat
    //   会拿它整份覆盖原存档 —— 该群全部历史不可恢复，而且只有一行日志。
    //   实测复现：3 条历史 → 注入一次 EBUSY → 写入后只剩 1 条，无 .corrupt 备份。
    //   处置与下面的 JSON 解析失败保持一致（拒绝写入、保留原文件），差别只在于
    //   这里连文件都读不出来，无法生成 .corrupt 备份。
    if (RETRYABLE_READ_CODES.has(error?.code)) {
      sleepSync(25);
      try { text = fs.readFileSync(file, 'utf8'); } catch { text = undefined; }
    }
    if (text === undefined) {
      logger.error('store', `读取 ${file} 失败（${error?.code || '?'}）：${error?.message ?? error}。已拒绝写入该会话，避免用空状态覆盖既有历史（重启或恢复文件访问后自动解除）。`);
      return { chatKey, nextLocalId: 1, messages: [], __corrupted: true, __readFailed: true, __corruptBackup: null };
    }
  }
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  // 2026-11-29 修（P1）：整份空/NUL 的存档没有任何可抢救内容，但旧实现只“复制”
  //   一份 .corrupt 备份、保留原文件并永久拒绝写入 —— 该群从此只能内存里攒消息，
  //   重启就清零，提示词历史一直重建，缓存也永远热不起来。
  //   空/NUL 文件直接**改名**隔离（不是复制），然后按新会话继续写；
  //   只有“非空但 JSON 坏了”的文件才继续走“保留原文件、拒绝写入”的保守路径。
  if (!text || !/[^\0\s]/.test(text)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = `${file}.corrupt-${stamp}`;
    try {
      fs.renameSync(file, backup);
      logger.warn('store', `${chatFile(chatKey)} 是空/NUL 文件（无可恢复内容），已隔离为 ${path.basename(backup)}，将新建会话存档`);
      return { chatKey, nextLocalId: 1, messages: [] };
    } catch (e) {
      logger.error('store', `${chatFile(chatKey)} 是空/NUL 文件且隔离失败（${e?.message ?? e}），本次会话拒绝写入以免覆盖原文件`);
      return { chatKey, nextLocalId: 1, messages: [], __corrupted: true, __corruptBackup: null };
    }
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed && Array.isArray(parsed.messages)) {
      // r92：合法 JSON 但缺 nextLocalId（或被手改坏）时不能原样返回，
      // 否则 `st.nextLocalId++` 产出 NaN，之后所有本地 id 都是 NaN。
      // ⚠️ 2026-11-25 修（审计 #14）：原兜底固定置 1，若存档里已有消息
      // （历史 id 1..N），下一条 appendIncoming/appendSelf 立刻产出重复 id ——
      // findByLocalId / markUnreadByIds / removeByLocalIds / 金句引用按 id 查找
      // 会命中错消息。兜底改为现有最大本地 id + 1（取 id，老数据可退 localId）。
      // 2026-11-25 复审补：Number(null)=0 / Number('')=0 也是 finite，原判据
      // 漏掉这两种"看似有值实则无效"的情况。只接受 ≥1 的有限数，其余一律重算。
      if (!Number.isFinite(Number(parsed.nextLocalId)) || Number(parsed.nextLocalId) < 1) {
        let maxId = 0;
        for (const m of parsed.messages) {
          const v = Number(m?.id ?? m?.localId);
          if (Number.isFinite(v) && v > maxId) maxId = v;
        }
        parsed.nextLocalId = Math.floor(maxId) + 1;
      }
      // ⚠️ 2026-11-18 修（P2）：写目标必须由调用方的 chatKey 决定。
      //   存档文件里的 chatKey 缺失/写错（旧数据、导入覆盖、手工搬文件）会让
      //   saveChatNow 写进另一个群的存档（串群）或 undefined.json。
      parsed.chatKey = chatKey;
      return parsed;
    }
    throw new Error('结构异常：缺少 messages 数组');
  } catch (error) {
    // ⚠️ 损坏必须显式处理，不能静默回落成"新会话"（2026-10-07 修）。
    //   原实现的 `catch { /* 新会话 */ }` 把「文件不存在」和「JSON 解析失败」
    //   当成同一件事：文件损坏时返回空状态，而**下一条消息到达就会用
    //   1 条内容覆盖写上去** —— 全部历史不可恢复、无日志、无备份。
    //   实测：预先写入截断的 JSON，再 append 一条 → 文件变成 1 条，
    //   损坏前的内容静默消失。
    //   store 是「真相源、不可再生」（migrate.js 原话），所以这里照 config.js:479-489
    //   已有现成范式做：先备份成 .corrupt-<ts>，再回落，并明确告知用户去抢救。
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = `${file}.corrupt-${stamp}`;
    try {
      fs.copyFileSync(file, backup);
      logger.error('store', `${chatFile(chatKey)} 已损坏（${error?.message ?? error}），原文件已备份到 ${backup}，请尽快人工抢救`);
    } catch (e) {
      logger.error('store', `${chatFile(chatKey)} 已损坏（${error?.message ?? error}），且备份失败：${e?.message ?? e}`);
    }
    // 回落：损坏文件**保留在磁盘上不删**，只在内存里当作空会话。
    // 绝不能在这里"顺手清理"，否则用户连抢救的原料都没有了。
    return { chatKey, nextLocalId: 1, messages: [], __corrupted: true, __corruptBackup: backup };
  }
}

/** 真正落盘一份存档（同步全量重写）。失败返回 false，不抛。 */
function saveChatNow(state) {
  // 2026-10-16（外部审查 #13）：改走 src/atomic-write.js 的统一实现（原来是本文件
  // 自己写的一份 tmp+rename）。atomicWriteText 语义是其严格超集：同样的原子 rename，
  // 另加失败时清掉临时文件 —— 写失败（磁盘满 / 权限）时不再往存档目录堆 .tmp 垃圾。
  if (!atomicWriteJson(chatFile(state.chatKey), state, 1)) return false;
  return true;
}

/**
 * 立即写失败后的**退避重试入队**（2026-11-19 修，第九轮 P3-1）。
 * 原实现：立即写失败挂 1s 重试，重试再失败只打日志不重新入队 —— 该会话脱离
 * savePending，flushPendingSaves 的退出兜底扫不到它，优雅退出丢消息（违背
 * 本文件声明的"退出前 flush 不丢窗口内消息"不变量）。现在按
 * 1s → 5s → 15s → 30s → 60s 退避共 5 次，每次都经 savePending 正式登记 ——
 * 期间任何新消息或退出兜底都能接管；5 次全失败才放弃（内容仍在内存缓存，
 * 下一条消息到达会再触发写入）。
 */
const SAVE_RETRY_DELAYS_MS = [1000, 5000, 15000, 30000, 60000];
function requeueFailedSave(key, state, attempt = 0) {
  if (attempt >= SAVE_RETRY_DELAYS_MS.length) {
    logger.error('store', `会话 ${key} 连续 ${SAVE_RETRY_DELAYS_MS.length} 次重试落盘失败，放弃自动重试`
      + '（内容仍在内存缓存：下一条消息到达会再试写；进程退出时 flushPendingSaves 仍会最后试一次）');
    // 2026-12-06（复核）：放弃自动重试时必须**继续留在 savePending 里**。
    //   上面那句日志承诺的两件事都靠这个集合：flushPendingSaves 只扫 savePending，
    //   #evictIfNeeded 也只跳过 savePending 中的会话。原来直接 return，于是
    //   "退出前最后试一次"永远扫不到、该会话还会被 LRU 淘汰后从磁盘重读旧内容，
    //   内存里那批消息凭空消失（磁盘满/被长期占用时确实会发生）。
    savePending.set(key, { state, timer: null });
    return;
  }
  const timer = setTimeout(() => {
    savePending.delete(key);
    saveLastAt.set(key, Date.now());
    if (!saveChatNow(state)) requeueFailedSave(key, state, attempt + 1);
  }, SAVE_RETRY_DELAYS_MS[attempt]);
  try { timer.unref?.(); } catch { /* 某些运行时不支持 */ }
  savePending.set(key, { state, timer });
}

/**
 * 落盘一份存档（**按会话节流**，见 SAVE_THROTTLE_MS 的注释）。
 *
 * @param {object} state
 * @param {{immediate?: boolean}} [opts] immediate=true 跳过节流立刻写（测试 / 关键路径用）
 */
function saveChat(state, { immediate = false } = {}) {
  // ⚠️ 损坏判定必须在**写 tmp 之前**（2026-10-07 修）。
  //   放在后面的话，损坏状态会在内存缓存里长期为真，于是**每条消息都会先写一个
  //   <file>.<pid>.tmp 再被拒绝** → 磁盘上持续堆积无用文件。
  //
  //   这里选择**拒绝写入并保留原文件**：宁可"这条消息暂时存不下"，
  //   也不能悄悄毁掉别人整段群聊历史（原实现会静默覆盖成 1 条）。
  //   注意这条判定**不参与节流**：它必须在每次调用时立刻生效。
  if (state.__corrupted) {
    if (state.__readFailed) {
      logger.error('store', `会话 ${state.chatKey} 的存档此前读取失败（可能是杀软/索引器短暂占用），为避免覆盖原始内容，本次写入已被拒绝。重启后会自动重试读取。`);
    } else {
      logger.error('store', `会话 ${state.chatKey} 的存档此前已损坏，为避免覆盖原始内容，本次写入已被拒绝。请先处理备份文件 ${state.__corruptBackup || '(无)'}。`);
    }
    return false;
  }

  const key = String(state.chatKey);
  const now = Date.now();
  const last = saveLastAt.get(key) || 0;

  // 立刻写：显式要求，或已出节流窗口
  if (immediate || now - last >= SAVE_THROTTLE_MS) {
    saveLastAt.set(key, now);
    const pend = savePending.get(key);
    if (pend) {                     // 有尾随定时器挂着 → 本次已是最新内容，取消它
      try { clearTimeout(pend.timer); } catch { /* ignore */ }
      savePending.delete(key);
    }
    return (() => {
      const ok = saveChatNow(state);
      // ⚠️ 2026-11-18 修（P2）：立即写失败（杀软瞬时独占 EPERM/EBUSY）后，原实现
      //   既不重试也不重新入队 —— 若此后一个节流窗口内没有新消息，这条内容就只活在内存里，
      //   直到进程退出。这里挂一次 1 秒后的重试（同一个活对象，不必重新入队）。
      if (!ok && !savePending.has(key)) requeueFailedSave(key, state, 0);
      return ok;
    })();
  }

  // 窗口内：登记待写。同一会话只挂一个定时器 —— state 是**活对象**（缓存里那一份），
  // 期间发生的后续改动会自动包含在这次写入里，不需要重新入队。
  const pend = savePending.get(key);
  if (pend) { pend.state = state; return true; }
  const timer = setTimeout(() => {
    savePending.delete(key);
    saveLastAt.set(key, Date.now());
    // 2026-11-19 修（第九轮 P3-1）：尾随写失败同样退避重入队 —— 原实现只 catch
    // 异常，saveChatNow 的 false 返回值被丢弃，会话脱离 savePending，退出兜底
    // 扫不到（与立即写失败路径同一缺口）。
    if (!saveChatNow(state)) requeueFailedSave(key, state, 0);
  // ⚠️ 2026-11-18 修（P2）：时钟回拨时 `now - last` 会变成负数，延时就成"回拨时长 + 节流窗口"，
  //   尾随落盘可能被推迟几小时（这期间断电就丢掉所有新消息）。上限压回节流窗口。
  }, Math.min(SAVE_THROTTLE_MS, Math.max(1, SAVE_THROTTLE_MS - (now - last))));
  // 不因"等落盘"把进程钉住：这个定时器不该阻止进程退出（退出前有显式 flush）。
  try { timer.unref?.(); } catch { /* 某些运行时不支持 */ }
  savePending.set(key, { state, timer });
  return true;
}

/**
 * 把所有待落盘的存档**立刻**写下去，返回写了几份。
 *
 * 必须在进程退出前调用（app.js 的 stop()、以及 main.js 两条强制退出兜底）。
 * 不调的话，退出前最后 SAVE_THROTTLE_MS 毫秒内收到的消息会丢 ——
 * 那正是用户"刚看到消息就关程序"的场景，丢得最容易被察觉。
 */
export function flushPendingSaves() {
  let n = 0;
  for (const [key, pend] of [...savePending]) {
    savePending.delete(key);
    try { clearTimeout(pend.timer); } catch { /* ignore */ }
    saveLastAt.set(key, Date.now());
    try {
      if (saveChatNow(pend.state)) n += 1;
    } catch (e) {
      logger.error('store', `退出落盘 ${key} 失败：${e?.message ?? e}`);
    }
  }
  return n;
}

export class ChatStore {
  constructor(maxPerChat = 0, maxCachedChats = MAX_CACHED_CHATS) {
    this.maxPerChat = Math.max(0, Number(maxPerChat) || 0);
    // r92（R78-2）：内存缓存上限。原实现只增不减，且 listChats() 把磁盘上**每个**
    // 会话文件都读进缓存（/api/chats 走这条路，UI 每 15 秒轮询一次）→ 群多/运行久
    // 时内存线性无界增长。最小 1，避免配成 0 后退化成"每次访问都读盘"。
    this.maxCachedChats = Math.max(1, Number(maxCachedChats) || MAX_CACHED_CHATS);
    this.chats = new Map(); // chatKey -> state（按最近使用排序，见 #state）
    // r93：会话**元信息**缓存（键 = chatKey，值 = { stamp, meta }）。
    // 见 getChatMeta() 的注释 —— 这是本轮"卡界面"的主修之一。
    this.chatMeta = new Map();
    // 元信息缓存的条数上限。
    //
    // ⚠️（2026-10-17 复核报告3 L4）报告说"4000 与相邻 MAX_CACHED_CHATS=120 差 33 倍，
    //   像是拍的、不是推导的" —— 这个推断不成立，两个缓存服务的对象不同：
    //     · chats（120）缓存**整个消息数组**，很贵；只让活跃会话留在内存。
    //     · chatMeta（本项）缓存的是"文件 (mtime,size) → 摘要"，它的唯一用途是让
    //       /api/chats 与 list-chats 不必对磁盘上**每个**会话 readFileSync + JSON.parse。
    //       而那个循环天然要遍历磁盘上的全部会话（本机实测 2277 个），上限若压到 120
    //       会让缓存每轮全部失配 → 退回每次轮询解析上千个文件，正是 r93 修掉的"界面卡死"。
    //   所以 4000 是有依据的：要盖住"磁盘上所有会话"并给历史增长留余量。
    //   单条目成本由 CHAT_META_LAST_TEXT_MAX 兜住（见 getChatMeta）。
    this.maxChatMeta = 4000;
  }

  setMaxPerChat(cap) {
    this.maxPerChat = Math.max(0, Number(cap) || 0);
  }

  /**
   * 重置数据后丢弃全部内存缓存与待落盘（2026-11-23 修 P1）。
   *
   * `/api/reset-data` 清空 data 目录后，stop() 里的 flushPendingSaves() 会把
   * 内存中还在节流窗口 / 退避重试队列里的旧消息重新写回（还会顺带
   * mkdir 出 messages/），于是"重置后重启聊天记录又回来了"。
   * 这里连定时器一起取消，并清空消息/元信息缓存。
   */
  dropAllCaches() {
    for (const [, pend] of [...savePending]) {
      try { clearTimeout(pend.timer); } catch { /* ignore */ }
    }
    savePending.clear();
    saveLastAt.clear();
    this.chats.clear();
    this.chatMeta.clear();
  }

  /**
   * 失效某个会话的内存缓存（数据移植用）。
   * 磁盘上的 messages/<会话>.json 被外部改写后，内存里的旧状态会在下次
   * saveChat 时**反向覆盖**导入内容 —— 必须先丢掉缓存，下次访问重读磁盘。
   * @returns {boolean} 该会话此前是否在内存中
   */
  invalidate(chatKey) {
    // r93：元信息缓存必须一起失效 —— 数据移植/外部改写后它记的是旧条数与旧末条。
    this.chatMeta.delete(String(chatKey));
    // ⚠️（M5）待落盘的存档也必须取消：否则那个尾随定时器会在导入完成后
    //   把**导入前的旧内容**写回去，把刚移植进来的数据当场盖掉。
    cancelPendingSave(String(chatKey));
    return this.chats.delete(String(chatKey));
  }

  /**
   * 把某个会话待落盘的存档**立刻**写下去（数据导入前调用）。
   *
   * ⚠️ 2026-11-22 修（P1）：导入流程先用 loadChatFile(dstFile) 读磁盘、再合并写回，
   *   完全看不见内存里还没落盘的最后几百毫秒消息。旧实现只在导入完成后
   *   invalidate() 里取消待写定时器 —— 于是用户刚发的新消息/表情回执被静默丢弃，
   *   存档里只剩导入那一刻的磁盘内容。导入前先 flush，合并/去重才能看到它们。
   * @returns {true|false|null} true=写成功；false=有内容但写失败；null=本来就没有待写
   */
  flushChat(chatKey) {
    const key = String(chatKey);
    const pend = savePending.get(key);
    if (!pend) return null;
    savePending.delete(key);
    try { clearTimeout(pend.timer); } catch { /* ignore */ }
    saveLastAt.set(key, Date.now());
    try {
      const ok = saveChatNow(pend.state) === true;
      // 写失败：重新入队，别让这条消息只在内存里等到进程退出。
      if (!ok) requeueFailedSave(key, pend.state, 0);
      return ok;
    } catch (e) {
      logger.error('store', `导入前落盘 ${key} 失败：${e?.message ?? e}`);
      requeueFailedSave(key, pend.state, 0);
      return false;
    }
  }

  /** 立刻落盘所有待写存档（进程退出前调用）。见 saveChat 的节流注释。 */
  flushPendingSaves() {
    return flushPendingSaves();
  }

  /**
   * 取（必要时读盘并缓存）某会话的状态。
   *
   * r92（R78-2）：LRU 淘汰 + 键归一化。
   *   · Map 的迭代顺序 = 插入顺序，所以"删掉再插回"即把该项移到最新端；
   *     需要淘汰时从**头部**（最久未用）开始删。
   *   · 键统一 String(chatKey)：invalidate() 本来就按 String 删，两处口径原本不一致
   *     （非字符串键会漏删，留下一个永远不会被访问到的幽灵条目）。
   *   · 损坏态（__corrupted）**不淘汰**：loadChat 每次读到坏文件都会再写一份
   *     .corrupt-<ts> 备份，若把它反复淘汰/重读，就会不断产生备份文件。
   */
  #state(chatKey) {
    const key = String(chatKey);
    const cached = this.chats.get(key);
    if (cached === undefined) {
      const st = loadChat(key);
      this.chats.set(key, st);
      this.#evictIfNeeded(key);
      return st;
    }
    // LRU 触碰：移到最新端
    this.chats.delete(key);
    this.chats.set(key, cached);
    // 2026-11-19 修（第九轮 P3-2）：读失败锁定态的**自动解除**。原实现把
    // __readFailed 状态常驻缓存直到进程重启（日志却宣称"重启或恢复文件访问后
    // 自动解除"—— 后半句其实不成立），期间该群新消息只活在内存、退出即丢。
    // 现在命中锁定态时做限频探测（≥15s 一次），磁盘恢复可读就切回磁盘真相。
    if (cached && cached.__readFailed) return this.#recoverReadFailed(key, cached);
    return cached;
  }

  /**
   * 读失败锁定态的恢复探测（2026-11-19 修，第九轮 P3-2）。
   * 磁盘重新可读时：
   *   ① 先撤掉 savePending 里挂着的锁定期 state 重试 —— 否则它稍后把孤儿态
   *      整份写回主文件，覆盖刚恢复的磁盘历史（正是 2026-11-18 P0 的形态）；
   *   ② 锁定期内在内存积累的消息与磁盘历史**无法安全合并**（两套本地 id 序列
   *      从 1 起各数各的），整份隔离到 <file>.orphaned-<ts>.json 留证并大声
   *      记日志，绝不写回主文件；
   *   ③ 用磁盘真相重建缓存，此后写入恢复正常。
   * @returns 恢复后的新状态，或仍在锁定时返回原缓存
   */
  #readFailedProbedAt = new Map();
  #recoverReadFailed(key, cached) {
    const now = Date.now();
    const last = this.#readFailedProbedAt.get(key) || 0;
    // 2026-11-27 修（P2）：裸减法在时钟回拨（last 落到现在之后）时差值为负、
    //   `< 15000` 恒真，15 秒节流变成永久锁死——磁盘已恢复也不再探测。
    //   withinWindow 把未来时间戳视为已过期，fail-open 放行探测；正常时间下等价。
    if (withinWindow(last, 15000, now)) return cached;
    this.#readFailedProbedAt.set(key, now);
    let fresh = null;
    try { fresh = loadChat(key); } catch { return cached; }
    if (!fresh || fresh.__corrupted || fresh.__readFailed) return cached;   // 仍未恢复
    const pend = savePending.get(key);
    if (pend) { try { clearTimeout(pend.timer); } catch { /* ignore */ } savePending.delete(key); }
    const orphanCount = Array.isArray(cached?.messages) ? cached.messages.length : 0;
    if (orphanCount > 0) {
      try {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const orphanFile = `${chatFile(key)}.orphaned-${stamp}.json`;
        fs.writeFileSync(orphanFile, JSON.stringify({
          chatKey: key,
          quarantinedAt: new Date(now).toISOString(),
          reason: '存档读取失败锁定期间积累在内存的消息（无法与磁盘历史安全合并，请人工比对）',
          messages: cached.messages
        }, null, 2), { mode: 0o600 });
        logger.error('store', `会话 ${key} 存档读取已恢复。锁定期内在内存积累的 ${orphanCount} 条消息`
          + `已整份隔离到 ${orphanFile}，请人工比对合并；此后消息恢复正常落盘。`);
      } catch (e) {
        logger.error('store', `会话 ${key} 存档读取已恢复，但锁定期消息隔离失败：${e?.message ?? e}`
          + `（这 ${orphanCount} 条只存在于内存，退出即丢）`);
      }
    } else {
      logger.warn('store', `会话 ${key} 存档读取已恢复（无孤儿消息），缓存已切回磁盘真相。`);
    }
    this.chats.set(key, fresh);
    return fresh;
  }

  /** 超出上限时从最久未用的开始淘汰（跳过刚加入的与损坏态）。 */
  #evictIfNeeded(justAdded) {
    if (this.chats.size <= this.maxCachedChats) return;
    for (const [key, st] of this.chats) {
      if (this.chats.size <= this.maxCachedChats) return;
      if (key === justAdded) continue;
      if (st && st.__corrupted) continue;   // 见 #state 注释：损坏态必须常驻
      // ⚠️（M5）有待落盘内容的会话不能淘汰：尾随定时器还持着这份 state 引用，
      //   淘汰后它下次访问会从磁盘（还没含本次改动）重读，然后被延迟写入覆盖 ——
      //   表现为"某条消息写了又没了"。等落盘完成后自然可淘汰。
      if (savePending.has(key)) continue;
      this.chats.delete(key);
    }
  }

  /**
   * 列出**磁盘上**的全部会话（而不是"内存缓存里幸存的那些"）。
   *
   * ⚠️ r92：与 R78-2 的 LRU 上限成对落地。本方法若走"逐个 #state() 再返回
   *    缓存 keys"，加上 120 的缓存上限后返回值会**悄悄**从"磁盘上全部会话"
   *    变成"缓存里幸存的 ≤120 个"（这正是旧分支 R78→R86 踩过的回归：淘汰从
   *    Map 头部开始、磁盘列目录是字典序，活下来的就成了字典序最大的 120 个，
   *    与活跃度完全无关）。正确语义本就是"磁盘上的会话清单"，直接从文件名
   *    还原即可：不读文件内容，也**不该借道缓存** —— 顺手还避免了"为了列个
   *    清单把所有会话都灌进缓存再淘汰掉"。调用方拿到 key 后按需走 #state()。
   */
  listChats() {
    try {
      const out = [];
      for (const f of fs.readdirSync(MESSAGES_DIR)) {
        const m = /^(group|private)_(\d+)\.json$/.exec(f);
        if (m) out.push(`${m[1]}:${m[2]}`);
      }
      return out;
    } catch (error) {
      // 目录还不存在（一条消息都没收到过）→ 退回"缓存里已知的"，至少不是空。
      // 其它失败（EACCES/EMFILE/占用）不能静默吞掉 —— 那会返回不完整的会话
      // 列表且无任何日志。与 loadChat 的处理范式对齐。
      if (error?.code !== 'ENOENT') {
        logger.error('store', `列举会话目录失败：${error?.message ?? error}`);
      }
      return [...this.chats.keys()];
    }
  }

  /**
   * 会话摘要（条数 / 未读数 / 最后一条）。
   *
   * ⚠️ r93：本方法原来是"纯读盘"—— `#state()` 对**不在 LRU 缓存里**的会话一律
   * readFileSync + JSON.parse 一整份。而 /api/chats 与 list-chats 工具都是
   * **对磁盘上每个会话**循环调用它（routes.js:3288 / tools.js:552），UI 又每
   * 15 秒轮询一次 /api/chats。于是历史会话一多（实测有 2277 个文件的实例，
   * 单群存档可达 1MB），主进程每 15 秒就同步读+解析上千个文件 —— 事件循环被
   * 占满，窗口/HTTP/agent 一起卡住，用户看到的就是"界面卡死不动"。
   *
   * 修法：摘要只依赖文件内容，所以拿 **(mtimeMs, size)** 当版本号做缓存 ——
   * 文件没变就直接返回（一次 statSync，比 read+parse 便宜两三个数量级）；
   * 文件变了（新消息落盘 / 数据移植）自然失效重算。stat 本身失败（文件还没
   * 写过）时不缓存，走原来的实读路径，行为与 r92 一致。
   */
  getChatMeta(chatKey) {
    const key = String(chatKey);
    let stamp = null;
    try {
      const st = fs.statSync(chatFile(key));
      stamp = `${st.mtimeMs}:${st.size}`;
      const hit = this.chatMeta.get(key);
      if (hit && hit.stamp === stamp) {
        // 返回浅拷贝：调用方（routes/tools）会做 { ...meta } 展开，
        // 但别让任何一处意外改到缓存里的那份。
        return { ...hit.meta };
      }
    } catch { /* 文件不存在/读不到 stat → 不缓存，走下面的实读 */ }

    const st = this.#state(key);
    const unread = st.messages.filter((m) => !m.read).length;
    // 列表预览不能展示已撤回消息的正文（用户撤回后内容不该再被看到）。
    let last = null;
    for (let i = st.messages.length - 1; i >= 0; i -= 1) {
      if (!st.messages[i].recalled) { last = st.messages[i]; break; }
    }
    // lastText 是**每条**元信息里唯一不定长的字段，而条目上限 4000 —— 一条长消息
    // （转发的合并聊天记录、长文）就是几千字符，乘 4000 是实打实的内存。
    // 它的用途只有两处：列表页的一行预览（CSS 本来就会截断）与 list-chats 工具的
    // 前 30 字摘要，没有任何消费者需要全文。所以在**构建时**统一截断 ——
    // 缓存命中与未命中两条路径走同一个 meta，不会出现"有时截有时不截"。
    const meta = {
      chatKey: key,
      total: st.messages.length,
      unread,
      lastTs: last?.ts ?? 0,
      lastText: String(last?.text ?? '').slice(0, CHAT_META_LAST_TEXT_MAX)
    };
    // 2026-11-23 修（P2）：读失败/损坏态不能进元信息缓存。
    //   旧实现只要 stat 成功就缓存，而读失败锁定态的 messages 是空的；磁盘恢复后
    //   stat 的 mtime/size 没变 → 缓存永远命中，会话列表一直显示 0 条，直到重启
    //   或来了一条新消息。清掉缓存让下一次 getChatMeta 重新走 #state 的恢复探测。
    const cacheable = Boolean(stamp) && !st.__readFailed && !st.__corrupted;
    if (!cacheable) {
      this.chatMeta.delete(key);
      return meta;
    }
    this.chatMeta.set(key, { stamp, meta });
    // 超上限：按插入顺序淘汰最旧的（与 #evictIfNeeded 同一思路，但这里
    // 没有"损坏态必须常驻"的例外 —— 元信息随时可重算，淘汰零风险）。
    while (this.chatMeta.size > this.maxChatMeta) {
      const oldest = this.chatMeta.keys().next().value;
      if (oldest === undefined || oldest === key) break;
      this.chatMeta.delete(oldest);
    }
    return meta;
  }

  /** 追加一条收到的消息（未读）。返回写入的条目。 */
  appendIncoming(chatKey, { mid, ts, senderId, senderName, text, reply = null, media = [], isPoke = false, pokeSelf = null, atSelf = null }) {
    const st = this.#state(chatKey);
    const entry = {
      id: st.nextLocalId++,
      mid: mid ?? null,
      ts: ts || Date.now(),
      senderId: String(senderId ?? ''),
      senderName: String(senderName ?? ''),
      text: String(text ?? ''),
      self: false,
      read: false,
      reply: reply || null,
      media: Array.isArray(media) ? media : [],
      // 拍一拍事件：可作触发批（resolveContextTier 按 1 档响应），但不进【过去状态】
      isPoke: Boolean(isPoke),
      // 2026-10-16：拍一拍**是不是拍机器人自己**（入库时的身份判定真值）。
      // 档位判定用它而不是正则猜文本 —— 被拍者名字以"我"开头时
      // （如"我还能哈气喵"）正则 /拍了拍\s*我/ 会误判成"拍我"。
      // null = 老存档（没有该字段），下游按正则兜底。
      ...(pokeSelf === null || pokeSelf === undefined ? {} : { pokeSelf: Boolean(pokeSelf) }),
      // 2026-10-29：**本条消息自己**有没有艾特机器人（入库时按 at 段判定）。
      // 为什么不能只靠 text：合并转发的正文会被展开并拍平进 text，
      // 里面别人的 "@机器人" 会一并进来 → 禁言期被误判成"被艾特"而开口说话。
      // null = 老存档 / 无法判定（CQ 字符串入站），下游退回 isAtMe(text) 兜底。
      ...(atSelf === null || atSelf === undefined ? {} : { atSelf: Boolean(atSelf) })
    };
    st.messages.push(entry);
    this.#trim(st);
    saveChat(st);
    return entry;
  }

  /** 记录机器人自己发出的消息（已读）。 */
  appendSelf(chatKey, { text, ts, mid = null }) {
    const st = this.#state(chatKey);
    const entry = {
      id: st.nextLocalId++,
      mid: mid ?? null,
      ts: ts || Date.now(),
      senderId: 'self',
      senderName: '我',
      text: String(text ?? ''),
      self: true,
      read: true,
      reply: null,
      media: []
    };
    st.messages.push(entry);
    this.#trim(st);
    saveChat(st);
    return entry;
  }

  /** 快照当前未读并全部置为已读（运行开始时调用）。 */
  drainUnread(chatKey) {
    const st = this.#state(chatKey);
    const unread = st.messages.filter((m) => !m.read && !m.self);
    for (const m of st.messages) m.read = true;
    // 2026-11-26：这里必须立即落盘。只要模型跑到一半进程崩了/重启，已读标记若还挂在
    // 1s 的写节流里，重启后同一批消息会重新变成未读 → 机器人对同一句话再回一遍。
    // 一次唤醒只写一次，代价可以忽略。
    saveChat(st, { immediate: true });
    return unread;
  }

  /**
   * 把当前所有未读标记为已读，**但不取走它们**。
   *
   * 这是"档位控制是否响应"的关键：机器人判断"这次不回应"时调用它，
   * 消息就沉入历史（已读），不会产生会话、不消耗 token；
   * 但内容仍留在存档里，日后被艾特时还能作为"已读上下文"带进提示词。
   * 与 drainUnread 的区别：drainUnread 取走并作为触发批，这个只标记。
   *
   * @returns {number} 被标记为已读的条数
   */
  markAllRead(chatKey) {
    const st = this.#state(chatKey);
    let n = 0;
    for (const m of st.messages) {
      if (!m.read && !m.self) { m.read = true; n++; }
    }
    // 2026-11-29（静默失败专项）：与 drainUnread 同理，已读标记必须立即落盘。
    //   原来走 1s 写节流，用户点「标记已读」或「屏蔽」后立刻退出/强杀，
    //   标记丢失 → 重启后这批消息又是未读 → 机器人对同一句话再回一遍。
    if (n) saveChat(st, { immediate: true });
    return n;
  }

  /**
   * 把时间窗内的**已读**消息重新标记为未读（手动重试失败会话用）。
   *
   * 触发批当初被 drainUnread 置了已读；重试时按会话起止时间把它们翻回未读，
   * 唤醒流程就能重新取走它们。窗口向前放宽 5 分钟（容纳防抖聚批期），
   * 向后到会话结束 —— 窗口外的不动，避免误翻后来真正已读的历史。
   * @returns {number} 恢复为未读的条数
   */
  markUnreadInWindow(chatKey, startedAt, endedAt) {
    const st = this.#state(chatKey);
    const winStart = Number(startedAt) - 5 * 60 * 1000;
    const winEnd = Number(endedAt || startedAt) + 1000;
    let n = 0;
    for (const m of st.messages) {
      if (m.self) continue;
      if (m.recalled) continue;   // 撤回消息不再翻回未读，避免重试把撤回内容再喂给模型
      if (m.read && m.ts >= winStart && m.ts <= winEnd) { m.read = false; n++; }
    }
    // 2026-11-29（静默失败专项）：与 drainUnread 同口径 —— "是否该回复"的状态
    // 翻转必须立即落盘，否则重试期间崩溃会让这批消息永久留在已读、重试后不回。
    if (n) saveChat(st, { immediate: true });
    return n;
  }

  /**
   * 按本地 id 精确翻回未读（2026-11-18 新增，配合重试）。
   *
   * 为什么要它：`markUnreadInWindow` 按时间窗恢复，会把"会话运行期间到达、
   * 并且已经被后续 drain 会话正常回复过"的消息一起翻回未读 —— 重试那一轮
   * 再把它们当触发批回一遍，群里就看到两条意思相同、对象相同的回复。
   * 会话创建时记下了 `trigger` 里那批消息的 id，重试时按 id 精确恢复即可。
   * @returns {number} 恢复为未读的条数
   */
  markUnreadByIds(chatKey, localIds = []) {
    const st = this.#state(chatKey);
    const ids = new Set((Array.isArray(localIds) ? localIds : [localIds]).map(Number).filter(Number.isFinite));
    if (!ids.size) return 0;
    let n = 0;
    for (const m of st.messages) {
      if (m.self) continue;
      if (m.recalled) continue;   // 同上：撤回内容不参与重试
      if (ids.has(Number(m.id)) && m.read) { m.read = false; n++; }
    }
    if (n) saveChat(st, { immediate: true });   // 同上：重试翻回未读必须立即落盘
    return n;
  }

  unreadCount(chatKey) {
    const st = this.#state(chatKey);
    return st.messages.filter((m) => !m.read && !m.self).length;
  }

  /** 查看当前未读消息（不置已读），用于“等待中”会话的触发摘要/档位预判。
   *  ⚠️ 2026-11-23 修（P1）：必须取**最新**的 N 条，不能取最旧的 N 条。
   *  档位预判/被 @ 判定只看这一批；积压 >200 条时，最旧 200 条里没有 @，
   *  最新的 @ 会被判成“未命中触发条件”，整批被 markAllRead 静默归档。 */
  peekUnread(chatKey, limit = 3) {
    const st = this.#state(chatKey);
    const unread = st.messages.filter((m) => !m.read && !m.self);
    return unread.slice(-Math.max(1, Number(limit) || 3));
  }

  recent(chatKey, { limit = 80, offset = 0, includeSelf = true } = {}) {
    const st = this.#state(chatKey);
    const all = includeSelf ? st.messages : st.messages.filter((m) => !m.self);
    // offset = 跳过最近 N 条（用于工具翻页）。只读，绝不能修改 st.messages！
    const start = Math.max(0, all.length - Math.max(0, Number(offset) || 0));
    return all.slice(0, start).slice(-Math.max(1, Number(limit) || 1));
  }

  findByMid(chatKey, mid) {
    const st = this.#state(chatKey);
    // 工具描述与提示词都要求「#消息id」；这里统一剥掉前导 #。
    // 之前只有 react/recall 走了 parseMessageId，get_message_detail /
    // get_message_images / read_forward / read_video 用 #123 永远查不到。
    const target = String(mid ?? '').trim().replace(/^#/, '');
    return st.messages.find((m) => String(m.mid) === target) || null;
  }

  /**
   * 标记一条消息已被用户撤回（按 QQ 消息 id）。
   * 撤回的消息后续不再发给大模型（buildPastState 会过滤 recalled）。
   * @returns {boolean} 是否找到并标记了
   */
  markRecalled(chatKey, mid) {
    const st = this.#state(chatKey);
    const target = String(mid ?? '').trim().replace(/^#/, '');
    const m = st.messages.find((x) => String(x.mid) === target);
    if (!m) return false;
    m.recalled = true;
    m.read = true;   // 撤回的消息也算"已读"，不再触发回复
    // 2026-11-29（静默失败专项）：撤回状态必须立即落盘 —— 走节流时，
    // 撤回后立刻退出/强杀会让标记丢失，重启后模型继续引用一句群里已看不见的话。
    saveChat(st, { immediate: true });
    return true;
  }

  /**
   * 按 QQ 消息 id 更新一条已存档消息（文本/补媒体），并落盘。
   * 用途：read_forward 工具把"合并转发占位符"永久升级成展开后的文本
   * —— 一次展开，以后谁（模型/存档页/金句）都直接读到内容。
   */
  updateByMid(chatKey, mid, { text, appendMedia = [] } = {}) {
    const st = this.#state(chatKey);
    const target = String(mid);
    const m = st.messages.find((x) => String(x.mid) === target);
    if (!m) return false;
    if (text != null) m.text = String(text);
    if (appendMedia.length) {
      m.media = Array.isArray(m.media) ? m.media : [];
      const seen = new Set(m.media.map((x) => x && x.url));
      for (const x of appendMedia) {
        if (x && x.url && !seen.has(x.url)) { m.media.push(x); seen.add(x.url); }
      }
    }
    saveChat(st);
    return true;
  }

  findByLocalId(chatKey, localId) {
    const st = this.#state(chatKey);
    return st.messages.find((m) => m.id === Number(localId)) || null;
  }

  /**
   * 删除指定本地 id 的消息（部分清除）。返回删掉的条数。
   * @param {string} chatKey
   * @param {number[]} localIds 本地递增 id 数组
   */
  removeByLocalIds(chatKey, localIds = []) {
    const st = this.#state(chatKey);
    const ids = new Set((Array.isArray(localIds) ? localIds : [localIds]).map(Number));
    if (!ids.size) return 0;
    const before = st.messages.length;
    st.messages = st.messages.filter((m) => !ids.has(m.id));
    const removed = before - st.messages.length;
    // 2026-11-29（静默失败专项）：删除消息是破坏性操作，必须立即落盘，
    // 否则节流窗口内退出/强杀会让"已删除"的消息在重启后重新出现。
    // NEW-P2-003 同族：破坏性操作落盘失败要留痕（saveChat 失败会退避重试，但界面已显示"已删除"）。
    if (removed && !saveChat(st, { immediate: true })) {
      logger.error('store', `会话 ${chatKey} 删除消息已生效但落盘失败（磁盘满/被占用）—— 重启后这些消息可能重新出现`);
    }
    return removed;
  }

  /**
   * 把某会话的本地 id 重排成 1..n（消除 removeByLocalIds 留下的空洞）。
   *
   * 用途：buildPastState 的窗口锚定把窗口起点对齐到本地 id 的整倍数上，
   * 前提是 id 稠密。删除消息打出空洞后，锚定退化成滑动窗口 —— 历史块
   * 第一行每轮都在变，整个历史块无法命中前缀缓存（每轮多付 2~3K token）。
   * densify 一次即可让锚定恢复。
   *
   * 安全性：模型引用的 #id 每轮随提示词重新渲染，重排后立即一致；
   * reply 只存 {sender,text} 摘要不存 id；唯一受影响的是 UI 已打开的
   * 消息列表里的旧 id（刷新即愈）。
   * @returns {{before:number, after:number, holes:number}}
   */
  densify(chatKey) {
    const st = this.#state(chatKey);
    const before = st.nextLocalId;
    // 2026-11-29（SILENT-4 BUG-5）：记录 oldId -> newId 映射 —— 会话快照 s.trigger
    //   里存的是旧 id，重排后原地重试会按旧 id 恢复不到消息（该回的沉默、已回的
    //   再回一遍）。路由层拿这个映射同步会话快照。
    const idMap = new Map();
    let n = 0;   // 2026-11-29：重写 id 映射时漏掉声明，densify 会抛 ReferenceError
    // 2026-12-06（复核）：**不要原地改 id**。`session.trigger` 持有的是这批消息
    //   对象的引用（drainUnread / peekUnread / filterVisibleTriggerEntries 全是
    //   filter，不拷贝），原地改会让活会话的 trigger 悄悄变成新 id；随后
    //   remapTriggerIds 再按"旧→新"表映射一遍，在 id 有空洞时把**新** id 当成
    //   旧 id 再前移（旧 [1,3,5] → 新 [1,2,3] 时，新 id=3 会被映射成 2），
    //   与别的消息撞车，重试时翻错消息。
    //   改为逐项替换成新对象：旧引用保持旧 id，由 remapTriggerIds 统一映射一次。
    for (let i = 0; i < st.messages.length; i += 1) {
      const m = st.messages[i];
      const oldId = Number(m.id);
      const newId = i + 1;
      if (Number.isFinite(oldId)) idMap.set(oldId, newId);
      st.messages[i] = { ...m, id: newId };
    }
    n = st.messages.length;
    st.nextLocalId = n + 1;
    // 2026-12-05 修（NEW-P2-003 同族）：结构性重排必须立刻落盘；失败要留痕，
    //   否则界面已按新 id 显示、重启后又回到旧 id（消息引用/重试全部错位）。
    if (!saveChat(st, { immediate: true })) {
      logger.error('store', `会话 ${chatKey} 的 id 重排已生效但落盘失败（磁盘满/被占用）—— 重启后 id 会回到重排前的状态`);
    }
    return { before, after: n + 1, holes: before - (n + 1), idMap };
  }

  /**
   * 清空某会话的全部消息（整体清除）。返回删掉的条数。
   * 会话文件保留（空 messages），下次来消息继续往里写。
   */
  clearChat(chatKey) {
    const st = this.#state(chatKey);
    const removed = st.messages.length;
    if (removed) {
      st.messages = [];
      // 2026-11-29（静默失败专项）：清空是破坏性操作，必须立即落盘 ——
      //   走节流写入时，用户点「清空」后立刻退出/强杀，磁盘上的消息还在，
      //   重启后"清空过的记录又回来了"。
      // 2026-12-05 修（NEW-P2-003 同族）：落盘失败必须留痕（否则只有内存变了）。
      if (!saveChat(st, { immediate: true })) {
        logger.error('store', `会话 ${chatKey} 已清空但落盘失败（磁盘满/被占用）—— 重启后这些消息可能重新出现`);
      }
    }
    return removed;
  }

  /**
   * 仅屏蔽（不删除）：把某会话的全部未读标记为已读。
   * 与 markAllRead 相同语义，这里显式命名供"仅屏蔽、不再发送"场景调用。
   * 返回标记的条数。
   */
  muteUnread(chatKey) {
    return this.markAllRead(chatKey);
  }

  /** 最近 senderId 出现过的活跃成员（带最后发言时间）。 */
  activeMembers(chatKey, limit = 10) {
    const st = this.#state(chatKey);
    const map = new Map();
    for (const m of st.messages) {
      if (m.self) continue;
      const prev = map.get(m.senderId);
      if (!prev || prev.lastTs < m.ts) {
        map.set(m.senderId, { userId: m.senderId, name: m.senderName, lastTs: m.ts, count: (prev?.count || 0) + 1 });
      } else {
        prev.count += 1;
      }
    }
    return [...map.values()].sort((a, b) => b.lastTs - a.lastTs).slice(0, Math.max(1, limit));
  }

  #trim(st) {
    if (this.maxPerChat > 0 && st.messages.length > this.maxPerChat) {
      const over = st.messages.length - this.maxPerChat;
      // 2026-12-06（复核）：不能无脑从头部裁。未读消息一旦被裁掉就永远不会被回复，
      //   也不在存档里（重试会报"触发消息已无法定位"）—— 等于静默丢消息。
      //   先裁已读 / 自己发的旧消息，未读优先保留。
      let removed = 0;
      for (let i = 0; i < st.messages.length && removed < over; i += 1) {
        const m = st.messages[i];
        if (m && (m.read || m.self)) {
          st.messages.splice(i, 1);
          i -= 1;
          removed += 1;
        }
      }
      // 未读本身就超过上限（暂停/长时间积压）时仍按最旧裁剪，否则内存无上限。
      if (st.messages.length > this.maxPerChat) {
        st.messages.splice(0, st.messages.length - this.maxPerChat);
      }
    }
  }
}
