// 发送队列：所有对 QQ 的出站消息都经过这里。
// - 每会话串行（sendChain），真人化间隔（随机区间 + 按字数附加）
// - 分钟/小时限频（超限直接拒绝，工具会把错误告诉模型）
// - Markdown → 纯文本、QQ 硬长度切分、CQ 转义
// - 发出的每一条记进 ChatStore（self=true，供下一次运行当"自己的发言"）
import fs from 'node:fs';
import { getConfig, DEFAULT_CONFIG, isChatAllowed } from './config.js';
import { sleep, randInt, createSendChain, formatClockTime } from './util.js';
import { mdToPlain, splitForQQ, unwrapStrayBrackets, humanizeChatText } from './md-to-plain.js';
import { logger } from './logger.js';
import { noteSendRejected } from './ban-state-client.js';
import { withinWindow } from './elapsed.js';

// 限频回退值统一取自 DEFAULT_CONFIG，杜绝"代码默认 80 / 回退值 8 / UI 回退 8"三处打架。
const DEFAULT_MAX_PER_MINUTE = DEFAULT_CONFIG.send.maxPerMinute;
const DEFAULT_MAX_PER_HOUR = DEFAULT_CONFIG.send.maxPerHour;
// 每会话表的空闲淘汰上限：这些表按 chatKey 只增不减，长期运行/群多时是慢性泄漏。
// 只在超过上限时清扫，正常聊天路径零额外遍历。
const SEND_CHAIN_MAX = 2000;
const SEND_CHAIN_IDLE_MS = 30 * 60 * 1000;
const RATE_TABLE_MAX = 2000;
const RECENT_SENT_MAX = 500;

/**
 * 发送结果是否“不确定”：响应超时/连接被掐断时，协议端可能已经收完并发出去了。
 * 这种情况绝不能在同一调用里再走一次 base64 回退 —— 否则群里会出现两份。
 * 文本路径一直是“标记后抛错”，图片/媒体/表情必须同口径。
 *
 * 2026-11-28 修（P3）：不含 ETIMEDOUT —— TCP connect 超时是"根本连不上"，
 * 不可能已经送达；把它算成"不确定"会让图片/表情被误标记为已发，8 秒内重试
 * 直接被去重拒绝，表现成"图丢了"。
 */
function isAmbiguousSendError(error) {
  // 2026-12-06：OneBot 层对 HTTP 200 + 非 JSON / 缺 status 已按失败抛出。
  // 这种响应同样可能发生在"动作已执行、只是响应体坏了"之后，必须与超时同口径
  // 占住去重窗口、不再走 base64/dataUrl 回退，否则一次发送会在群里出现两份。
  return /超时|timeout|timed out|ECONNRESET|socket hang up|EPIPE|响应不是合法 JSON|响应缺少 status\/retcode/i
    .test(String(error?.message ?? error));
}

/**
 * 长消息分片的去重指纹（2026-11-26 终审 P2）。
 * 为什么要指纹而不是直接拿原文：原文可能有几十万字，直接拼进 Map 的 key
 * 会长时间占住大块内存；这里用「长度 + FNV-1a 32 位」标识整条原文，
 * 再加上分片序号，保证同一条消息的不同分片互不判重、跨调用重试仍能判重。
 */
function fragmentFingerprint(wholeText) {
  let h = 0x811c9dc5;
  for (let i = 0; i < wholeText.length; i++) {
    h ^= wholeText.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${wholeText.length}:${h.toString(16)}`;
}

/**
 * 本地路径 → OneBot 能识别的 file URI。
 *
 * 为什么要转换而不是直接传路径：裸 Windows 路径（反斜杠 + 盘符）在 OneBot
 * 各实现里支持不一致，而 `file:///C:/a/b.png` 是规范里明确的形式。
 * 空格/中文要编码（协议端会 decodeURIComponent），`#` `?` 在 URI 里是分隔符，
 * 必须手动转义 —— encodeURI 不处理它们。
 */
export function toFileUri(input) {
  // ⚠️ 本函数刻意不使用任何正则转义（用 String.fromCharCode(92) 取反斜杠、
  // 用 split/join 代替路径分隔符替换）。原因：这段代码最初是用脚本批量写入的，
  // 多层转义把 `\/` 吃成了 `/`，写出了一个非法的正则字面量，
  // 而 `node --check` 的结果被 shell 的 `&&` 链掩盖成"通过" ——
  // 结果整个 sender.js 加载即崩，比原本要修的 bug 严重得多。
  // 零反斜杠写法让"写错字符"这件事根本不可能发生。
  const BS = String.fromCharCode(92);                    // 反斜杠字符本身
  let s = String(input || '').trim().split(BS).join('/');
  if (!s) return '';
  if (s.slice(0, 7).toLowerCase() === 'file://') return s;   // 已是 URI → 幂等
  const unc = s.startsWith('//');                        // UNC：\\server\share
  // 去掉前导斜杠（逐个 split 掉，避免再用正则转义）
  const body = unc ? s.slice(2) : s.split('/').filter(Boolean).join('/');
  if (!body) return '';
  // encodeURI 会处理空格/中文，但不转义 `#` `?` —— 它们在 URI 里是分隔符，必须手动转
  const encoded = encodeURI(body).replace(/[?#]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return unc ? 'file://' + encoded : 'file:///' + encoded;
}

/** file:/// URI → 本机绝对路径（sendSticker 回退时要把字节读回来转 base64）。 */
function fileUriToPath(uri) {
  try {
    const u = new URL(uri);
    let p = decodeURIComponent(u.pathname);
    if (/^\/[A-Za-z]:[\\/]/.test(p)) p = p.slice(1);   // file:///C:/... → C:/...
    // 2026-11-25 修（P2）：UNC 路径生成的 file://server/share/a.png 里，
    // host 是 server、pathname 只有 /share/a.png。旧实现只看 pathname →
    // 返回 /share/a.png，base64 回退时 existsSync 为 false、静默失效。
    // 把主机名拼回成 \\server\share\a.png（Node 的 fs 认这个格式）。
    if (u.host && !/^[A-Za-z]:$/.test(u.host)) {
      return `\\\\${u.host}${p.replace(/\//g, '\\')}`;
    }
    return p;
  } catch {
    return '';
  }
}

export class SendQueue {
  constructor({ onebot, store, onSent = null, log = null, components = {} }) {
    this.onebot = onebot;
    this.store = store;
    this.onSent = onSent;
    // 回退/降级这类"行为变了但没报错"的事必须留痕，否则排查时看不到曾经降级过
    this.log = typeof log === 'function' ? log : null;
    // 文本处理策略注入（0.4.9.2）：键名对齐 0.5 组件表，缺省回落到原实现。
    this.plainTextFor = components['core.text.plain'] ?? mdToPlain;
    this.splitTextFor = components['core.text.split'] ?? splitForQQ;
    this.chains = new Map();      // chatKey -> { enqueue, active, lastUsed }（有上限，见 #trimChains）
    this.minuteTimes = new Map(); // chatKey -> [ts]
    this.hourTimes = new Map();   // chatKey -> [ts]
    this.recentSent = new Map();  // "chatKey::text" -> { at, until }（发送去重窗口）
  }

  #chain(chatKey) {
    let slot = this.chains.get(chatKey);
    const now = Date.now();
    if (!slot) {
      slot = { enqueue: createSendChain(), active: 0, lastUsed: now };
      this.chains.set(chatKey, slot);
      this.#trimChains(now);
    } else {
      slot.lastUsed = now;
    }
    const enqueue = slot.enqueue;
    return (task) => {
      slot.active += 1;
      const p = enqueue(task);
      const done = () => {
        slot.active -= 1;
        slot.lastUsed = Date.now();
        this.#trimChains();
      };
      // 用 then(, ) 而不是 finally：忽略 finally 返回的 rejected promise 会让
      // 发送失败变成未处理 rejection。
      p.then(done, done);
      return p;
    };
  }

  /** 超过上限时清掉长时间空闲且没有排队任务的会话链（不碰在途会话）。 */
  #trimChains(now = Date.now()) {
    if (this.chains.size <= SEND_CHAIN_MAX) return;
    for (const [key, slot] of this.chains) {
      if (this.chains.size <= SEND_CHAIN_MAX) break;
      if (!slot || slot.active > 0) continue;
      if (!withinWindow(slot.lastUsed || 0, SEND_CHAIN_IDLE_MS, now)) this.chains.delete(key);
    }
  }

  /** 限流表按会话累积；超上限时清掉两个窗口内都没有记录的会话键。 */
  #trimRateTables(now = Date.now()) {
    if (this.minuteTimes.size + this.hourTimes.size <= RATE_TABLE_MAX) return;
    const keys = new Set([...this.minuteTimes.keys(), ...this.hourTimes.keys()]);
    for (const key of keys) {
      if (this.minuteTimes.size + this.hourTimes.size <= RATE_TABLE_MAX) break;
      const minute = this.minuteTimes.get(key) || [];
      const hour = this.hourTimes.get(key) || [];
      const minuteLive = minute.some((t) => withinWindow(t, 60000, now));
      const hourLive = hour.some((t) => withinWindow(t, 3600000, now));
      if (!minuteLive) this.minuteTimes.delete(key);
      if (!hourLive) this.hourTimes.delete(key);
    }
  }

  #checkRate(chatKey) {
    const now = Date.now();
    const cfg = getConfig().send;
    // 裁到最近窗口内。时钟回拨时旧写法会把「未来时间戳」全留下来（负差值 < 窗口），
    // 限流表从此永远满的 —— 所有发送都被判超限。withinWindow 会把未来时间戳判为过期。
    const minute = (this.minuteTimes.get(chatKey) || []).filter((t) => withinWindow(t, 60000, now));
    const hour = (this.hourTimes.get(chatKey) || []).filter((t) => withinWindow(t, 3600000, now));
    // 回退值必须与 config.js 的默认值一致（80）。此前这里是 8，
    // 配置缺失/为 0 时限频突然收紧 10 倍，行为不可预测。
    if (minute.length >= Math.max(1, Number(cfg.maxPerMinute) || DEFAULT_MAX_PER_MINUTE)) {
      throw new Error(`发送频率超限（每分钟最多 ${cfg.maxPerMinute || DEFAULT_MAX_PER_MINUTE} 条），请等一会再发`);
    }
    if (hour.length >= Math.max(1, Number(cfg.maxPerHour) || DEFAULT_MAX_PER_HOUR)) {
      throw new Error(`发送频率超限（每小时最多 ${cfg.maxPerHour || DEFAULT_MAX_PER_HOUR} 条）`);
    }
    minute.push(now);
    hour.push(now);
    this.minuteTimes.set(chatKey, minute);
    this.hourTimes.set(chatKey, hour);
    this.#trimRateTables(now);
    return now;   // 供 #refundRate 在发送失败时精确回滚
  }

  /**
   * 2026-11-29 BUGHUNT-Z1 BUG-3（P2）：发送失败时回滚本次配额。
   * 原实现 #checkRate 在发送前扣配额、失败不回滚 —— 引用/at 畸形导致整批失败时，
   * 几次重试就把分钟配额打光，之后正常消息也被限流（会话"锁死"一分钟）。
   */
  #refundRate(chatKey, ts) {
    if (!Number.isFinite(ts)) return;
    const dropOne = (arr) => {
      const i = arr.lastIndexOf(ts);
      if (i >= 0) arr.splice(i, 1);
    };
    dropOne(this.minuteTimes.get(chatKey) || []);
    dropOne(this.hourTimes.get(chatKey) || []);
  }

  /**
   * 2026-12-04（P3）：所有出站动作统一"失败退配额"。
   * 文本路径早已在失败时 #refundRate，但图片/表情/媒体/段/拍一拍/表情回应/转发
   * 只扣不退 —— 一次图片发送失败就永久吃掉一分钟/一小时配额，后续正常文字
   * 反而被限流。这里包一层：成功保留，任何抛出都回滚本次配额。
   */
  async #rateSend(chatKey, fn) {
    const ts = this.#checkRate(chatKey);
    try {
      return await fn();
    } catch (error) {
      this.#refundRate(chatKey, ts);
      throw error;
    }
  }

  /**
   * 回退发送（file→base64、get_image→直链、base64→dataUrl）也要区分“结果不确定”：
   * 超时/连接中断可能其实已送达。命中就占住去重窗口并原样抛出，绝不再走下一层，
   * 否则同一次调用的回退链会把一张图/一个表情发两遍。
   */
  #rethrowIfAmbiguous(error, chatKey, dedupeKey) {
    if (!isAmbiguousSendError(error)) return;
    this.#markSent(chatKey, dedupeKey);
    throw error;
  }

  /**
   * 发送去重：同一会话短时间内完全相同的文本只发一次。
   *
   * 背景（重复消息的根因之一）：模型在一次会话里可能重复调用 send_message
   * 传入相同内容（尤其是内联工具调用解析 + 原生 tool_calls 并存时），
   * 或 OneBot 超时看似失败但实际已发出、上层重试再发一遍。
   * 这里在真正发出前做一道内容指纹去重：窗口期内 identical 文本直接跳过。
   */
  #dedupeWindow() {
    const raw = getConfig().send?.dedupeWindowMs;
    // 0 是明确的关闭值，不能用 `|| 8000` 把它误当默认值。
    // 2026-11-29 BUGHUNT-Z1 BUG-1（P2）：默认 8 秒短于"部分失败 → 模型稍后重试"的
    //   实际间隔（探针实测 10.5 秒），重发整条时已送达的分片全部重发 → 群里刷屏。
    //   放大到 30 秒覆盖典型重试节奏；仍可经 send.dedupeWindowMs 调整（0 关闭）。
    if (raw === null || raw === undefined || raw === '') return 30000;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.max(0, n) : 30000;
  }

  /**
   * 只读判断：窗口期内是否已发出过相同内容。
   * ⚠️ 绝不在发送前记账 —— 发送失败（OneBot 报错/限频）的消息必须允许重试，
   * 提前记账会把合法重试误判为重复、导致消息静默丢失。
   */
  #isDuplicate(chatKey, text, windowMs = null) {
    const win = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : this.#dedupeWindow();
    if (!win) return false;
    const entry = this.recentSent.get(`${chatKey}::${String(text)}`);
    if (!entry) return false;
    // 兼容旧格式（时间戳数字）：进程内热重载不会保留 Map，但防御一下。
    const at = typeof entry === 'number' ? entry : Number(entry.at);
    return Number.isFinite(at) && withinWindow(at, win);
  }

  /** 发送成功后记账（去重指纹）。 */
  #markSent(chatKey, text, winMs = null) {
    // 2026-12-05：调用方显式给了窗口（提醒重试的 120 秒）就用它的 —— 全局 dedupeWindowMs=0
    //   的含义是"普通聊天不去重"，不该把调用方自己要求的防重发保护也一并关掉。
    const win = Number.isFinite(winMs) && winMs > 0 ? winMs : this.#dedupeWindow();
    if (!win) return;
    const now = Date.now();
    // 每条记自己的过期时刻：清理时不能拿“本次调用”的短窗口去删提醒的 120 秒键，
    // 否则 30 秒后的普通发送会提前把提醒的防重发保护清掉（群里重复刷提醒）。
    this.recentSent.set(`${chatKey}::${String(text)}`, { at: now, until: now + win });
    // 顺手清理过期条目，避免 Map 无限增长
    if (this.recentSent.size > RECENT_SENT_MAX) {
      for (const [k, entry] of this.recentSent) {
        const at = typeof entry === 'number' ? entry : Number(entry?.at);
        const ownWin = typeof entry === 'number'
          ? win
          : Math.max(1, Number(entry?.until) - at);
        // withinWindow 把未来时间戳判为过期（时钟回拨安全）；这里用条目自己的窗口。
        if (!Number.isFinite(at) || !withinWindow(at, ownWin, now)) this.recentSent.delete(k);
      }
      // 2026-12-06：高流量下 500 条可能都还在各自窗口内（例如多群同时刷屏），
      // 只清过期项会让 Map 继续增长。仍超上限就按插入序丢最旧，保证有界。
      while (this.recentSent.size > RECENT_SENT_MAX) {
        const oldest = this.recentSent.keys().next().value;
        if (oldest === undefined) break;
        this.recentSent.delete(oldest);
      }
    }
  }

  /**
   * 把媒体段里"协议端可能读不到"的本地图片文件转成 base64 内联，绕开跨机/沙箱
   * 读不到本机路径的问题 —— 与 sendImage/sendSticker 的 file:/// → base64 兜底对称。
   *
   * 规则：
   *   · 只处理 image 类型（视频/音频/文件段内联 base64 会过大，可能上百 MB，撞发送
   *     超时，反而更糟），其余段原样保留；
   *   · 单段 ≤15MB（与 sendImage/sendSticker 一致的上限）；
   *   · 没有任何段可转换时返回 null（调用方据此判断"重发无意义"，直接抛原始错误）。
   *
   * @param {Array} segs OneBot 段数组
   * @returns {Array|null} 转换后的段数组（changed=true）或 null
   */
  #localSegmentsToBase64(segs) {
    let changed = false;
    const out = [];
    for (const s of segs) {
      const ref = s?.data?.file;
      let pushed = s;
      if (s?.type === 'image' && typeof ref === 'string' && ref) {
        let local = '';
        if (ref.startsWith('file://')) local = fileUriToPath(ref);
        else if (fs.existsSync(ref)) local = ref;
        if (local && fs.existsSync(local)) {
          try {
            const st = fs.statSync(local);
            if (st.size > 0 && st.size <= 15 * 1024 * 1024) {
              const b64 = fs.readFileSync(local).toString('base64');
              pushed = { type: 'image', data: { file: `base64://${b64}` } };
              changed = true;
            }
          } catch { /* 读不到就保持原段 */ }
        }
      }
      out.push(pushed);
    }
    return changed ? out : null;
  }

  #gap(text, isLast) {
    const cfg = getConfig().send;
    const min = Math.max(200, Number(cfg.minGapMs) || 1000);
    const max = Math.max(min, Number(cfg.maxGapMs) || 3000);
    // 2026-11-29 BUGHUNT-Z1 BUG-5（P3）：末片此前零间隔，与前一片几乎同毫秒到达，
    //   群里看起来像"一口气刷两条"。给末片也留一个较小的间隔（单片发送不受影响）。
    if (isLast) return Math.max(200, Math.floor(min * 0.4));
    const byLength = Math.min(8000, (String(text || '').length) * (Number(cfg.byLengthMs) || 20));
    return Math.min(15000, Math.max(min, randInt(min, max) * 0.5 + byLength * 0.5));
  }

  /**
   * 发送一批文本消息（一条或多条）。
   * options: { replyToMessageId, atUserId }
   * 返回 { sent: [{text, messageId}], failed: [{text, error}] }；全部失败时抛错。
   */
  /**
   * 白名单硬闸（2026-10-16 修「群聊移除白名单后机器人仍在该群发言」）。
   *
   * 消息入口早有闸（app.js ingestMessage 的 allowed()），但发送侧没有：
   * 之前在群里设的提醒/闹钟，群被移出白名单后到点照样发；会话运行中途被移出时
   * 回复/表情/媒体也照发。闸放在发送队列入口 —— 覆盖回复、表情、图片、媒体、
   * 拍一拍、提醒全部出站路径，作为"白名单外不发言"的最终不变量。
   * 判定统一走 config.js 的 isChatAllowed（全库唯一实现，勿在此处另写）。
   */
  #ensureAllowed(chatKey) {
    const [kind, id] = String(chatKey).split(':');
    if (!isChatAllowed(kind, id)) {
      throw new Error(`目标会话 ${chatKey} 不在白名单内，已拦截发送（移除白名单后不再发言）`);
    }
  }

  async sendTextBatch(chatKey, messages, options = {}) {
    const [kind, id] = String(chatKey).split(':');
    if (kind !== 'group' && kind !== 'private') throw new Error(`非法会话 key：${chatKey}`);
    this.#ensureAllowed(chatKey);   // 白名单硬闸（含提醒/闹钟等全部出站路径）
    const list = Array.isArray(messages) ? messages : [messages];
    if (!list.length) throw new Error('消息列表为空');
    const hardSplitAt = Number(getConfig().send?.hardSplitAt) || 0;
    const parts = [];
    // 2026-11-29 BUGHUNT-Z1 BUG-4（P3）：去重键此前只有正文，不含 @/引用 ——
    //   "发同样的话但 @ 不同人"会被判成重复、静默丢掉 @，回执却报成功。
    //   把 @ 对象与引用目标一并纳入指纹。
    // （审查员另提"同批同文只发一条"为 BUG-7，但现有语义与测试都要求批内相同文本
    //   只发一次 —— 模型重复传同样内容更可能是失误，保留去重，不采纳。）
    const atReplyFp = `@${options.atUserId ?? ''}|r${options.replyToMessageId ?? ''}`;
    for (const m of list) {
      const plain = humanizeChatText(this.plainTextFor(String(m ?? '')));
      if (!plain) continue;
      // 兜底剥壳（2026-10-20）：模型偶尔照着上下文里的 [图片]/[引用…] 媒体标记，
      // 把自己的整条回复包进一层方括号（实锤：send_message 参数 "[那不就是纯躺平了]"）。
      // unwrapStrayBrackets 只处理"整条 = 一个短方括号组"这一种形态，其它内容不动。
      const cleaned = unwrapStrayBrackets(plain);
      // 最后防线：任何上游畸形路径漏下来的 "[object Object]" 到这儿直接拦掉，
      // 用户永远不该在 QQ 里看到这串字符。全被拦 → 下方抛"消息内容为空"回给模型。
      if (/^\[object Object\]$/.test(cleaned)) continue;
      if (hardSplitAt > 0 && cleaned.length > hardSplitAt) {
        // 2026-11-26 终审（P2）：分片的去重键必须带“原消息 + 分片序号”。
        //   只按分片文本去重时，12000 个相同字符切成 3 段会互相判重，
        //   结果只发第 1 段却报告 3 段已发（静默丢内容）。原文用指纹代替，
        //   避免超长文本常驻去重 Map。
        const wholeFp = fragmentFingerprint(cleaned);
        this.splitTextFor(cleaned, hardSplitAt).forEach((text, partIndex) => {
          parts.push({ text, dedupeKey: `${wholeFp}${atReplyFp}#${partIndex}` });
        });
      } else {
        // 未切分的短消息沿用原文做键：与历史行为一致（同文窗口内只发一次）。
        parts.push({ text: cleaned, dedupeKey: `${cleaned}${atReplyFp}` });
      }
    }
    if (!parts.length) throw new Error('消息内容为空');

    const chain = this.#chain(chatKey);
    const promises = [];
    // 2026-11-28：允许调用方为这一批单独放大去重窗口（提醒重试用）。
    //   默认不传 → 仍按 send.dedupeWindowMs。
    const dedupeWindowMs = Number(options.dedupeWindowMs) > 0 ? Number(options.dedupeWindowMs) : null;
    // 2026-11-27 BUGHUNT-T2 BUG-3：@ / 引用只在"第一片实际发出"时挂，
    // 而不是固定挂在 i===0。原实现里若第 0 片被去重跳过，整批的 @ 与 reply
    // 就一起消失（后续片 i!==0 不带），机器人回复变成"自说自话"。
    let atReplyPending = Boolean(options.atUserId || options.replyToMessageId != null);
    // 2026-12-05：结果"不确定"的分片序号 —— 超时/连接中断时消息可能其实已送达
    //（见下方 catch），调用方（提醒调度）要知道这一点才能决定如何补发。
    const uncertainParts = new Set();
    for (let i = 0; i < parts.length; i++) {
      const { text, dedupeKey } = parts[i];
      const isLast = i === parts.length - 1;
      // 单片发送不引入额外延迟；多片时末片也留一个小间隔（Z1 BUG-5）
      const gap = parts.length === 1 ? 0 : this.#gap(text, isLast);
      promises.push(chain(async () => {
        // 2026-11-19 修（第九轮 P3-6）：白名单闸在链内**复查**。原实现只在入队前
        // 查一次（#ensureAllowed），链内闭包只调 #checkRate —— 多段发送的间隙里
        // 群被移出白名单，剩余段照发。其余 8 个出站方法全部在链内复查，唯此一处
        // 例外（回归型缺口）。失败按该段失败记录；**其余段仍会继续尝试**（各自
        // 独立记失败），不会因为一段失败就丢弃后面的内容。
        this.#ensureAllowed(chatKey);
        // 发送去重：窗口期内 identical 文本跳过（防模型重复调用/超时重试造成的重复发言）
        //
        // ⚠️ `options.dedupe === false` 可关掉（2026-10-08 加）：
        //   "进度提示"这类内容**天生就该重复**（开发模式的「正在连接 X…」每轮都发同一句），
        //   走默认去重会被 8 秒窗口静默吃掉 —— 表现就是"有时有提示、有时没有"。
        //   调用方（插件 notify）自己负责限流，所以这里放行是安全的。
        // 去重判定放在等待之前：命中重复就不该白等这一段 gap（长消息分段时最明显）。
        const dedupeOn = options.dedupe !== false;
        if (dedupeOn && this.#isDuplicate(chatKey, dedupeKey, dedupeWindowMs)) {
          console.warn(`[sender] 跳过重复消息（${dedupeWindowMs || this.#dedupeWindow()}ms 内已发过相同内容）：${String(text).slice(0, 30)}`);
          return { text, messageId: null, at: formatClockTime(Date.now()), deduped: true };
        }
        // BUGHUNT-T2 BUG-2：限流判定放在去重之后 —— 被去重跳过的消息不该消耗配额，
        // 否则配额耗尽时连"本应无害跳过"的重复消息都抛频率超限，诱发模型重试风暴。
        const rateTs = this.#checkRate(chatKey);
        if (gap > 0) await sleep(gap);
        let data;
        // BUGHUNT-T2 BUG-3：@/引用挂到"第一片真正发出的"分片上。
        // 这里在发之前读取 pending（此时前面若有被去重的片，pending 仍为 true）。
        const attachAtReply = atReplyPending;
        try {
          data = await this.onebot.sendText(kind, id, text, {
            replyToMessageId: attachAtReply ? options.replyToMessageId : null,
            atUserId: attachAtReply ? options.atUserId : null
          });
        } catch (error) {
          // Z1 BUG-3：失败的发送不该消耗配额（原实现回滚缺失 → 重试几次就打光配额、
          // 连累后续正常消息被限流）。
          this.#refundRate(chatKey, rateTs);
          // ⚠️ 2026-11-23 修（P2）：发送超时/连接中断时，消息**可能已经送达**
          //   （协议端收完 body、正在上传腾讯，只是响应没回来）。旧实现只在成功
          //   后记去重窗口，上层重试会再发一遍 → 群里两条一样的话。
          //   对"结果不确定"的失败先占住去重窗口；确定性失败（被拒/未连接）不占，
          //   避免把真正没发出去的补救也挡掉。
          const ambiguous = isAmbiguousSendError(error);
          if (dedupeOn && ambiguous) {
            this.#markSent(chatKey, dedupeKey, dedupeWindowMs);
            uncertainParts.add(i);
            console.warn(`[sender] 发送结果不确定（${String(error?.message ?? error).slice(0, 80)}），已记入去重窗口防止重试重复发送`);
          }
          throw error;
        }
        // 发送成功后才消费 @/引用标记；失败时留给下一片重试挂上
        if (attachAtReply) atReplyPending = false;
        // 只有 OneBot 成功返回后才记入去重窗口；关了去重的也不记账
        //（否则这一条会把后续同文的正常发送一起挡掉）
        if (dedupeOn) this.#markSent(chatKey, dedupeKey, dedupeWindowMs);
        const ts = Date.now();
        this.store.appendSelf(chatKey, { text, ts, mid: data?.message_id ?? null });
        this.onSent?.({ chatKey, text, messageId: data?.message_id ?? null });
        return { text, messageId: data?.message_id ?? null, at: formatClockTime(ts) };
      }));
    }

    const settled = await Promise.allSettled(promises);
    const sent = [];
    const failed = [];
    for (let i = 0; i < settled.length; i++) {
      const r = settled[i];
      if (r.status === 'fulfilled') sent.push(r.value);
      // 带上 index 和原文：调用方需要知道"哪一条"失败了（才能重发或告知模型）。
      // 原先 failed 里只有 error，没有任何定位信息。
      // raw：保留原始错误对象（带 retcode 等结构化字段），F4 禁言签名识别要用 ——
      // 聚合成字符串后 retcode 就丢了，只能靠 message 兜底匹配。
      else failed.push({ index: i, text: parts[i].text, error: String(r.reason?.message ?? r.reason), raw: r.reason ?? null, ...(uncertainParts.has(i) ? { uncertain: true } : {}) });
    }
    // 部分成功也要让调用方知道：原先只在"全败"时抛错，部分成功会静默丢消息
    if (failed.length > 0) {
      const detail = failed.map((f) => `第${f.index + 1}条「${String(f.text).slice(0, 20)}」：${f.error}`).join('；');
      // ── 禁言兜底（2026-10-22 F4）────────────────────────────────────────
      // 发送被拒且签名是"禁言"（result=120）时立即把该群标记禁言：下一个唤醒
      // 直接跳过，不再白跑一轮 token。2026-10-22 实测（v0488）：禁言后连跑
      // 4 个会话、净烧约 19.5 万 prompt token、5 次发送全被拒、0 条送达，
      // 而这一切只是因为"通知丢了 + 缓存还是旧的"。
      // 风控可能返回同码（模型自己的判断也是"可能是被禁言或风控"）——
      // 按禁言处理的代价是跳过若干轮回复（可恢复），好过继续烧 token；
      // 日志注明存疑，事后可区分。
      let banHit = null;
      for (const f of failed) {
        if (noteSendRejected(chatKey, f.raw ?? f.error).matched) {
          f.muteRejection = true;   // 供调用方（tools.js）识别：别再让模型重试
          if (!banHit) banHit = f;
        }
      }
      if (banHit) {
        const msg = `[sender] ${chatKey} 发送被拒且符合禁言签名（result=120），已标记为禁言（风控可能同码，存疑）：${detail}`;
        logger.warn('sender', msg);
        this.log?.(msg);
      }
      if (sent.length === 0) {
        const e = new Error(detail);
        // 全败且是禁言签名：给调用方（tools.js）一个结构化信号，
        // 让它把错误作为**终态**返回给模型 —— 停止重试风暴。
        if (banHit) { e.muteRejection = true; e.chatKey = chatKey; }
        if (uncertainParts.size) e.uncertain = true;   // 2026-12-05：至少一片"结果不确定"
        throw e;
      }
      console.warn(`[sender] 部分发送失败（${failed.length}/${parts.length}）：${detail}`);
      // 同时进应用日志：QQ 侧的拒发（如 result=241）原来只在协议端日志里出现，
      // 控制台「日志」页看不到，排障时容易误判为"发成功了"（体检 F8）。
      this.log?.(`[sender] 部分发送失败（${failed.length}/${parts.length}）：${detail}`);
    }
    return { sent, failed };
  }

  /** 发送一个收藏表情（独立气泡）。 */
  sendSticker(chatKey, sticker, options = {}) {
    const [kind, id] = String(chatKey).split(':');
    const chain = this.#chain(chatKey);
    return chain(async () => {
      this.#ensureAllowed(chatKey);   // 白名单硬闸
      // 2026-11-26 白板审查（P2）：sendImage / sendMedia 都有跨调用去重 + 超时占窗，
      // 唯独表情漏了 —— 弱模型在 8s 窗口内两次发同一张、或超时后重试，群里会出两张。
      // 与文件头「图片/媒体/表情必须同口径」的声明对齐：键用稳定的表情 id，
      // 没有 id 时退回图片地址（与 sendImage 的 dedupeKey 口径一致）。
      const primary = String(sticker.url || '').trim();
      const dedupeKey = String(sticker.id || primary || sticker.md5 || '');
      if (this.#isDuplicate(chatKey, `__sticker__${dedupeKey}`)) {
        throw new Error('这张表情刚刚发过，已跳过（避免重复刷屏）');
      }
      return this.#rateSend(chatKey, async () => {
      await sleep(randInt(600, 1500)); // 发表情前真人式的短暂停顿
      // ── 发送回退链（修"表情包经常发送失败"）────────────────────────────
      // 表情库里的 url 有三种形态，稳定性天差地别：
      //   1. file:/// 本地转存（收藏功能写入，永久有效）—— 最优先
      //   2. http(s) QQ 图床直链 —— rkey/时效大约 1 小时，过期后 403/404，
      //      这是"经常失败"的主力（老库存里 60/66 条都是这种）
      //   3. 空地址 —— 直接报错给模型
      // 失败自愈：http 直链失败时，用 OneBot get_image（拿协议端本地缓存）
      // 重发一次；再不行转成 base64 内联发（体积上限 15MB，超限明确报错）。
      const sendVia = (ref) => this.onebot.sendSticker(kind, id, ref, {
        replyToMessageId: options.replyToMessageId ?? null,
        atUserId: options.atUserId ?? null
      });
      let data;
      if (!primary) throw new Error(`表情 ${sticker.id} 没有可发送的图片地址`);
      // 2026-11-28 修（审查 P3）：只认 file:///（三斜杠）时，UNC 形态
      // file://server/share/... 被当成"http 直链"走 get_image/safeFetchBinary
      // 回退（对 file:// 必败），base64 兜底（fileUriToPath 已支持 UNC）没机会跑。
      const isFile = primary.toLowerCase().startsWith('file://');
      try {
        data = await sendVia(primary);
      } catch (firstError) {
        // 2026-11-26 外部审查（P2）：超时/连接中断可能已送达，直接抛，不再走
        //   get_image / base64 回退 —— 否则同一张表情会在本次调用里发两次。
        // 白板审查补：与 sendImage/sendMedia 同口径，抛出前先占住去重窗口，
        // 避免调用方重试时再发一张（结果不确定 = 可能已经送出去了）。
        if (isAmbiguousSendError(firstError)) {
          this.#markSent(chatKey, `__sticker__${dedupeKey}`);
          throw firstError;
        }
        if (isFile) {
          // 本地文件被协议端拒绝（跨机/沙箱读不到本机路径、权限不足）：我们手里
          // 就有字节，读回来走 base64 内联 —— 与 sendImage 一致，不该比 http 还脆弱。
          // 上限 15MB，防超大图拖垮发送。
          try {
            const p = fileUriToPath(primary);
            if (p && fs.existsSync(p)) {
              const buf = fs.readFileSync(p);
              if (buf.length && buf.length <= 15 * 1024 * 1024) {
                this.log?.(`[sender] 本地表情路径发送失败（${firstError?.message ?? firstError}），改 base64 发送`);
                data = await sendVia(`base64://${buf.toString('base64')}`);
              }
            }
          } catch (error) {
            // 回退的 base64 请求超时也可能已经送达，不能再落回 firstError 让上层重试。
            this.#rethrowIfAmbiguous(error, chatKey, `__sticker__${dedupeKey}`);
            /* 确定性失败：落到下面的 firstError */
          }
          if (!data) throw firstError;
        } else {
          // 回退 1：get_image 拿协议端本地缓存（仅对"消息里的图片"有效；收藏列表条目
          // 多半无效，但留着无害）。注意 fileKey 用的是 md5/resId/id，不是消息缓存文件 id，
          // 所以收藏表情走这条基本必败 —— 真正能救的是回退 2 的直链下载，而直链过期时
          // 也救不回来，所以确保 send 前的 ensureSendable 已把直链转成本地 file:///。
          let cached = '';
          try {
            const fileKey = sticker.md5 || sticker.resId || sticker.id || '';
            const ret = await this.onebot.call('get_image', { file: fileKey });
            cached = ret?.file || ret?.filename || '';
          } catch { /* 继续走回退 2 */ }
          if (cached) {
            this.log?.(`[sender] 表情直链发送失败（${firstError?.message ?? firstError}），改用协议端缓存重试`);
            try {
              data = await sendVia(cached);
            } catch (error) {
              // 只把“发送”的超时算不确定；get_image 查询失败本身没有送达语义。
              this.#rethrowIfAmbiguous(error, chatKey, `__sticker__${dedupeKey}`);
            }
          }
          // 回退 2：下载直链转 base64 内联（此刻直链可能恰好还有效）。上限 15MB。
          if (!data) {
            const { safeFetchBinary } = await import('./safe-fetch.js');
            const { buffer } = await safeFetchBinary(primary, 15 * 1024 * 1024);
            if (!buffer?.length) throw firstError;
            this.log?.(`[sender] 表情直链发送失败，已下载 ${Math.round(buffer.length / 1024)}KB 转 base64 发送`);
            try {
              data = await sendVia(`base64://${buffer.toString('base64')}`);
            } catch (error) {
              this.#rethrowIfAmbiguous(error, chatKey, `__sticker__${dedupeKey}`);
              throw error;
            }
          }
        }
      }
      const ts = Date.now();
      this.#markSent(chatKey, `__sticker__${dedupeKey}`);   // 成功才记账（与发图/媒体同口径）
      this.store.appendSelf(chatKey, { text: `[表情包:${sticker.desc || sticker.localNote || sticker.id}]`, ts, mid: data?.message_id ?? null });
      this.onSent?.({ chatKey, text: `[表情包]`, messageId: data?.message_id ?? null, sticker: sticker.id });
      return { message_id: data?.message_id ?? null };
      });
    });
  }

  /**
   * 发一张图片（独立气泡）。
   *
   * 和 sendSticker 一样走完整发送管道：限频 → 去重 → 发送 → 留档。
   * 这三步一个都不能省：
   *   · 限频：图比文字更容易刷屏，必须和文字共享同一套配额
   *   · 去重：模型可能对同一个 URL 连发两次（实测过），按 URL 指纹挡掉
   *   · 留档：不留档的话，下一次运行不知道自己发过图，可能重复发
   *
   * @param {object} img { url } 或 { dataUrl }（二选一）
   * @param {object} options { note, replyToMessageId, atUserId }
   */
  sendImage(chatKey, img, options = {}) {
    const [kind, id] = String(chatKey).split(':');
    const chain = this.#chain(chatKey);
    const url = String(img?.url ?? '').trim();
    const dataUrl = String(img?.dataUrl ?? '').trim();
    // ── 本地文件路径优先（修过一个真实故障）──────────────────────────────
    // 原来只会传 `url` 或 `dataUrl`。而 `dataUrl` 是 base64 内联进 HTTP body 的：
    // 一张 1.9MB 的图 → base64 后 2.5MB 要 POST 给协议端，协议端再解码、再上传腾讯，
    // 15 秒超时窗口经常走不完 → 表现为「图画出来了但发不出去」。
    //
    // 图本来就已经落盘了（生成/下载后都有本地路径），所以传路径让**协议端自己读磁盘**：
    // body 从 2.5MB 降到约 100 字节，等于把传输量去掉三个数量级。
    // 前端不因此变小：协议端读的是同一个文件系统的同一个文件。
    //
    // ⚠️ 前提是协议端与本进程同机（本项目默认 127.0.0.1）。不同机时协议端读不到该
    // 路径 —— 所以下面保留 dataUrl 作回退，file 失败后自动改用 base64 再试一次。
    const file = String(img?.file ?? '').trim();
    if (!url && !dataUrl && !file) return Promise.reject(new Error('图片地址为空'));

    const ref = file ? toFileUri(file) : (url || dataUrl);
    // 去重键优先用 URL；dataUrl 太长不适合当键，用长度 + 前 64 字符做指纹
    const dedupeKey = url || file || `data:${dataUrl.length}:${dataUrl.slice(0, 64)}`;
    return chain(async () => {
      this.#ensureAllowed(chatKey);   // 白名单硬闸
      if (this.#isDuplicate(chatKey, `__img__${dedupeKey}`)) {
        throw new Error('这张图刚刚发过，已跳过（避免重复刷屏）');
      }
      return this.#rateSend(chatKey, async () => {
      await sleep(randInt(500, 1300));   // 发图前真人式的短暂停顿

      let data;
      try {
        data = await this.onebot.sendImage(kind, id, ref, {
          replyToMessageId: options.replyToMessageId ?? null,
          atUserId: options.atUserId ?? null,
          caption: options.caption ?? ''
        });
      } catch (error) {
        // 2026-11-26 外部审查（P2）：超时/连接中断是“结果不确定”（可能已送达）。
        //   旧实现先标记去重、**仍继续**走 base64 回退，本次调用就会再发一张；
        //   去重窗口挡不住内部的第二次发送。这里与文本路径对齐：标记后直接抛。
        if (isAmbiguousSendError(error)) {
          this.#markSent(chatKey, `__img__${dedupeKey}`);
          throw error;
        }
        // 本地路径被协议端拒绝（跨机 / 沙箱读不到本机路径 / 权限不足）：分级兜底 ——
        // 1) 手里就有字节，读回来转 base64 内联（与 sendSticker 对称，上限 15MB）；
        // 2) 否则若调用方还给了 dataUrl 备份，用 base64 内联（原行为，不能丢）；
        // 3) 都没有则抛原始错误。
        if (file) {
          try {
            const localPath = fileUriToPath(ref);
            const st = localPath && fs.existsSync(localPath) ? fs.statSync(localPath) : null;
            if (st && st.size > 0 && st.size <= 15 * 1024 * 1024) {
              const buf = fs.readFileSync(localPath);
              this.log?.(`[sender] 本地图片路径发送失败（${error?.message ?? error}），改 base64 发送`);
              data = await this.onebot.sendImage(kind, id, `base64://${buf.toString('base64')}`, {
                replyToMessageId: options.replyToMessageId ?? null,
                atUserId: options.atUserId ?? null,
                caption: options.caption ?? ''
              });
            }
          } catch (error) {
            // base64 回退本身也可能超时（消息其实已送达）：命中即占去重窗口并上抛，
            // 不能再落到 dataUrl 回退，否则同一次调用会发两张。
            this.#rethrowIfAmbiguous(error, chatKey, `__img__${dedupeKey}`);
            /* 确定性失败：落到下面的 dataUrl/原始错误 */
          }
          if (!data && dataUrl) {
            this.log?.(`本地路径发送失败（${error?.message ?? error}），回退 base64 重试一次`);
            try {
              data = await this.onebot.sendImage(kind, id, dataUrl, {
                replyToMessageId: options.replyToMessageId ?? null,
                atUserId: options.atUserId ?? null,
                caption: options.caption ?? ''
              });
            } catch (fallbackError) {
              this.#rethrowIfAmbiguous(fallbackError, chatKey, `__img__${dedupeKey}`);
              throw fallbackError;
            }
          }
          if (!data) throw error;
        } else {
          // 无本地文件：只有 dataUrl 备份可用，回退一次
          if (!dataUrl) throw error;
          this.log?.(`本地路径发送失败（${error?.message ?? error}），回退 base64 重试一次`);
          try {
            data = await this.onebot.sendImage(kind, id, dataUrl, {
              replyToMessageId: options.replyToMessageId ?? null,
              atUserId: options.atUserId ?? null,
              caption: options.caption ?? ''
            });
          } catch (fallbackError) {
            this.#rethrowIfAmbiguous(fallbackError, chatKey, `__img__${dedupeKey}`);
            throw fallbackError;
          }
        }
      }
      this.#markSent(chatKey, `__img__${dedupeKey}`);   // 发图同样：成功后才记账
      const ts = Date.now();
      const note = options.note ? `:${String(options.note).slice(0, 40)}` : '';
      this.store.appendSelf(chatKey, { text: `[图片${note}]`, ts, mid: data?.message_id ?? null });
      this.onSent?.({ chatKey, text: `[图片${note}]`, messageId: data?.message_id ?? null, kind: 'image' });
      return { message_id: data?.message_id ?? null };
      });
    });
  }

  /**
   * 发送一批媒体段（视频 / 一次多图）—— 走完整发送管道：串行 → 限频 → 去重 → 留档。
   *
   * 为什么需要它：`sendImage` 一次只能发一张（一图一气泡），而"抖音图文帖一次 9 张"
   * 或"转发一段视频"没法用单图 API 表达。media-download 这类插件下载完拿到的是
   * 本地路径数组，必须能一次性成段发出去。
   *
   * ⚠️ 插件**不得**绕过本方法直接调 `onebot.sendSegments` —— 那样会跳过限频与留档，
   * 表现为"媒体把文字配额吃光后突然发不出话"和"下一次运行忘了自己发过，重复发"。
   * 所以 provider 拿到的依赖里应该带 `sender`，用 ctx 传进来的这个对象发送。
   *
   * @param {Array} segments OneBot 段数组，如 [{type:'video',data:{file:'/x.mp4'}}]
   * @param {object} options { label, dedupeKey, replyToMessageId, atUserId }
   */
  sendMedia(chatKey, segments, options = {}) {
    const [kind, id] = String(chatKey).split(':');
    if (kind !== 'group' && kind !== 'private') return Promise.reject(new Error(`非法会话 key：${chatKey}`));
    const segs = (Array.isArray(segments) ? segments : []).filter((s) => s && s.type);
    if (!segs.length) return Promise.reject(new Error('媒体段为空'));
    const label = String(options.label || '[媒体]');
    // 去重键优先用本地文件路径（同一份文件重复发说明是重试/重复触发）
    const dedupeKey = String(options.dedupeKey
      || segs.map((s) => s?.data?.file).filter(Boolean).join('|')
      || label);
    const chain = this.#chain(chatKey);
    return chain(async () => {
      this.#ensureAllowed(chatKey);   // 白名单硬闸
      if (this.#isDuplicate(chatKey, `__media__${dedupeKey}`)) {
        throw new Error('这份媒体刚刚发过，已跳过（避免重复刷屏）');
      }
      return this.#rateSend(chatKey, async () => {
      await sleep(randInt(800, 1800));   // 视频/多图体积大，停顿比文字长一点
      let data;
      try {
        data = await this.onebot.sendSegments(kind, id, segs);
      } catch (error) {
        // 2026-11-26 外部审查（P2）：同 sendImage —— 超时可能已送达，标记后直接抛，
        //   不能在本调用里再走 base64 重发（否则同一段媒体发两份）。
        if (isAmbiguousSendError(error)) {
          this.#markSent(chatKey, `__media__${dedupeKey}`);
          throw error;
        }
        // 本地文件段被协议端拒绝（跨机 / 沙箱读不到本机路径）：把其中的图片段读回字节
        // 转 base64 内联重发一次 —— 与 sendImage/sendSticker 对称。视频/音频/文件段内联
        // base64 会过大（可能上百 MB，撞发送超时），不做内联、保持原段；若整体仍失败则
        // 抛原始错误。
        const retrySegs = this.#localSegmentsToBase64(segs);
        if (retrySegs) {
          this.log?.(`[sender] 媒体本地路径发送失败（${error?.message ?? error}），图片段改 base64 重发`);
          data = await this.onebot.sendSegments(kind, id, retrySegs);
        } else {
          throw error;
        }
      }
      this.#markSent(chatKey, `__media__${dedupeKey}`);   // 成功后才记账
      const ts = Date.now();
      this.store.appendSelf(chatKey, { text: label, ts, mid: data?.message_id ?? null });
      this.onSent?.({ chatKey, text: label, messageId: data?.message_id ?? null, kind: 'media' });
      return { message_id: data?.message_id ?? null };
      });
    });
  }

  /**
   * 发送任意消息段（钩子契约 sendSegments 的统一出口）。
   *
   * ⚠️ 曾经把 onebot.sendSegments 原样递给 onMessage / onRecall 钩子 ——
   * 绕过白名单闸与限频，和本文件"所有出站都过队列"的不变量矛盾
   * （app.js 的 ingest / recall 两处都是）。现在钩子拿到的就是本方法：
   * 白名单硬闸 → 发送配额 → 随机延迟 → onebot.sendSegments → 留档。
   * 段内容原样透传（协议端语义，构造责任在调用方）；不做媒体去重 ——
   * 通用段（reply/at/text 组合）没有稳定的文本指纹，幂等性由调用方保证。
   *
   * @param {string} chatKey  "group:群号" / "private:QQ号"
   * @param {Array} segments  OneBot 段数组
   * @param {object} options { label }（留档文案）
   */
  sendSegments(chatKey, segments, options = {}) {
    const [kind, id] = String(chatKey).split(':');
    if (kind !== 'group' && kind !== 'private') return Promise.reject(new Error(`非法会话 key：${chatKey}`));
    const segs = (Array.isArray(segments) ? segments : []).filter((s) => s && s.type);
    if (!segs.length) return Promise.reject(new Error('消息段为空'));
    const label = String(options.label || '[消息段]');
    const chain = this.#chain(chatKey);
    return chain(async () => {
      this.#ensureAllowed(chatKey);   // 白名单硬闸（与其它出站路径同闸）
      return this.#rateSend(chatKey, async () => {
        await sleep(randInt(300, 900));
        const data = await this.onebot.sendSegments(kind, id, segs);
        const ts = Date.now();
        this.store.appendSelf(chatKey, { text: label, ts, mid: data?.message_id ?? null });
        this.onSent?.({ chatKey, text: label, messageId: data?.message_id ?? null, kind: 'segments' });
        return data;
      });
    });
  }

  /** 拍一拍。发送成功后留档（self 记录），否则下一次运行不知道自己拍过。 */  poke(chatKey, targetUserId) {
    const [kind, id] = String(chatKey).split(':');
    const chain = this.#chain(chatKey);
    return chain(async () => {
      this.#ensureAllowed(chatKey);   // 白名单硬闸
      // 拍一拍同样占发送配额 —— 曾经不调 #checkRate，模型连发 poke
      // 可以绕过 maxPerMinute/maxPerHour 刷屏；失败时由 #rateSend 退回。
      return this.#rateSend(chatKey, async () => {
        await sleep(randInt(300, 900));
        const data = await this.onebot.sendPoke(kind, id, targetUserId);
        const ts = Date.now();
        const target = kind === 'group' && targetUserId != null ? ` ${targetUserId}` : '对方';
        // 2026-11-26：自己的拍一拍记录必须用第一人称。旧文案「你拍了拍X」在
        // 【过去状态】里会渲染成「我：[拍一拍] 你拍了拍 X」—— 视角自相矛盾，
        // 模型会以为是别人拍的/自己没拍成，进而重复拍。与收到的
        // 「[拍一拍] X 拍了拍 我」保持同一视角。
        this.store.appendSelf(chatKey, { text: `[拍一拍] 我拍了拍${target}`, ts, mid: data?.message_id ?? null });
        this.onSent?.({ chatKey, text: `[拍一拍]${target}`, messageId: null });
        return data;
      });
    });
  }

  /**
   * 给一条消息点表情回应（0.4.9.3）。
   *
   * 与 poke 走同一条闸门链：白名单 → 发送配额 → 随机延迟 → 留档。
   * 点表情比发言轻，但同样是对外动作，配额照占（否则连点能刷屏）。
   *
   * 留档文案必须写清"这是点表情、不是发言"—— 下一轮模型读到自己的历史时，
   * 才不会把"点了个赞"记成"我说了句什么"。
   */
  react(chatKey, messageId, emojiId, set = true) {
    const [kind, id] = String(chatKey).split(':');
    const chain = this.#chain(chatKey);
    return chain(async () => {
      this.#ensureAllowed(chatKey);
      return this.#rateSend(chatKey, async () => {
        await sleep(randInt(120, 400));
        const data = await this.onebot.setMsgEmojiLike(messageId, emojiId, set);
        const ts = Date.now();
        const action = set ? '点了表情' : '取消了表情';
        // 2026-11-26 修（P3）：这是机器人**自己**做的动作，appendSelf 后下一轮
        // 会渲染成「我：[表情回应] 你给 …」—— 第一/二人称冲突，模型会把自身行为
        // 误读成他人行为。与 :672 的 poke（「我拍了拍」）以及 prompt.js 的
        // `m.self ? '我' : …` 统一口径。
        this.store.appendSelf(chatKey, { text: `[表情回应] 我给 #${messageId} ${action} ${emojiId}`, ts, mid: null });
        this.onSent?.({ chatKey, text: `[表情回应] #${messageId}`, messageId: null });
        return data;
      });
    });
  }

  /**
   * 撤回一条自己发的消息（0.4.9.3）。
   *
   * 与其它对外动作的两点不同：
   *   ① **不占发送配额**（不调 #checkRate）。撤回是纠错动作，发错话要立刻能收回；
   *      被配额卡住反而会逼它"将错就错"，那比多发一条更糟。
   *   ② 归属校验不在这里做。协议端只认 message_id、不管是谁的，所以"只能撤自己的"
   *      必须由调用方（recall_message 工具）用 store 里的 self 标记先挡一道。
   */
  /** 清掉某会话的全部去重记录（撤回后允许原样重发同一句）。 */
  #clearDedupe(chatKey) {
    const prefix = `${chatKey}::`;
    for (const k of this.recentSent.keys()) {
      if (k.startsWith(prefix)) this.recentSent.delete(k);
    }
  }

  recall(chatKey, messageId) {
    const chain = this.#chain(chatKey);
    return chain(async () => {
      this.#ensureAllowed(chatKey);
      await sleep(randInt(120, 400));
      const data = await this.onebot.deleteMsg(messageId);
      const ts = Date.now();
      // 2026-11-29 BUGHUNT-Z1 BUG-2（P2）：撤回后不清去重窗口 —— 用户/模型紧接着
      //   重发同一句时，#isDuplicate 命中、回执写 deduped:true 并提示"不要重试"，
      //   消息永久消失（一字节不达）。撤回意味着"这条不算了"，必须允许重发。
      this.#clearDedupe(chatKey);
      // 主动在本地标记撤回，**不依赖协议端回推 recall 事件**：
      // 自己撤自己的消息，服务端未必推 group_recall，等不到事件的话那条消息
      // 会一直留在存档里喂给模型，它下一轮还在引用一句群里已经看不见的话。
      try { this.store.markRecalled(chatKey, messageId); } catch { /* 不在存档里就算了 */ }
      // 留档：不写这条的话，下一轮读历史会以为那条消息还在群里
      this.store.appendSelf(chatKey, { text: `[撤回] 我撤回了 #${messageId}`, ts, mid: null });
      this.onSent?.({ chatKey, text: `[撤回] #${messageId}`, messageId: null });
      return data;
    });
  }

  /**
   * 发一张合并转发的「聊天记录」卡片（0.4.9.3）。
   *
   * 与其它发送同一条闸门链：白名单 → 配额 → 随机延迟 → 留档。
   * 留档刻意写成「[合并转发] N 条」而不是把内容摊平 —— 读历史时要能一眼分清
   * "我打包转了一段对话"和"我自己说了一大段"，否则模型会把自己转发的内容
   * 当成自己的发言继续引用。
   */
  sendForward(chatKey, nodes, opts = {}) {
    const [kind, id] = String(chatKey).split(':');
    const chain = this.#chain(chatKey);
    return chain(async () => {
      this.#ensureAllowed(chatKey);
      return this.#rateSend(chatKey, async () => {
        await sleep(randInt(300, 900));
        const data = await this.onebot.sendForwardMsg(kind, id, nodes, opts);
        const ts = Date.now();
        const n = Array.isArray(nodes) ? nodes.length : 0;
        this.store.appendSelf(chatKey, {
          text: `[合并转发] ${opts.summary || `${n} 条聊天记录`}`,
          ts,
          mid: data?.message_id ?? null
        });
        this.onSent?.({ chatKey, text: `[合并转发] ${n} 条`, messageId: data?.message_id ?? null });
        return data;
      });
    });
  }
}
