// 归档：按天/时段回读**原始**聊天记录（不是碎片摘要）。
//
// 这是"长时块可以放心压缩、放心淘汰"的前提：块文件删掉了也不丢信息，
// 真相源始终是 data/messages。所以遗忘只影响"自动想起来"的概率，
// 不影响"用户明确要查某天"的能力。
import fs from 'node:fs';
import path from 'node:path';
import { withinWindow } from '../../../src/elapsed.js';
import { loadMessages } from './consolidate.js';
import { dayKeyOf, hourKeyOf, formatWhen, safeName } from './util.js';

// 2026-11-25 修（历轮暂缓项复核）：#all 每次都整档 readFileSync + JSON.parse，
// 翻 N 页付 N 次（大群数百 ms~秒级同步卡顿）。这里只缓存**解析结果**：
// · 每次先用 statSync 的 size+mtimeMs 校验，文件一变即失效（归档是只读真相源，
//   追加消息必然改 size/mtime），不会读到旧内容；
// · LRU 最多 8 个档案 + 2 分钟 TTL，避免"20 万条对象常驻内存"的代价；
// · 缓存里的数组调用方一律 filter/slice/sort 生成新数组，不就地改，安全。
const ARCHIVE_CACHE_MAX = 8;
const ARCHIVE_CACHE_TTL_MS = 120000;
/** 缓存总消息条数上限；单个归档最多 batchMax 条，超限按 LRU 淘汰旧会话。 */
const ARCHIVE_CACHE_MAX_MESSAGES = 200000;

function archiveFile(messagesDir, chatKey) {
  return path.join(messagesDir, `${safeName(chatKey)}.json`);
}

function fmtLine(m) {
  const text = String(m.text || '').replace(/\s+/g, ' ').trim();
  const media = Array.isArray(m.media) && m.media.length ? `[媒体x${m.media.length}]` : '';
  return {
    ts: Number(m.ts) || 0,
    when: formatWhen(m.ts),
    mid: m.mid ?? null,
    localId: m.id ?? null,
    who: m.self ? '我' : (m.senderName || m.senderId || '?'),
    self: !!m.self,
    text: (text + (media && !text.includes(media) ? ` ${media}` : '')).slice(0, 300)
  };
}

export class ArchiveReader {
  // 2026-11-18 修（P2）：默认只读尾部 20000 条，长跑群的"完整归档"其实读不到更早的日期
  // （工具描述写的是"打开完整聊天存档"，memory.search 命中老日块后调它会得到"这一天没有"）。
  // 读文件本身是一次性的全量解析，把窗口放大到 20 万条不会增加 IO，只是保留更多对象。
  constructor({ messagesDir, batchMax = 200000 }) {
    this.messagesDir = messagesDir;
    this.batchMax = batchMax;
    // 2026-11-25：解析结果缓存，chatKey → { size, mtimeMs, msgs, at }
    this._cache = new Map();
    /** 当前缓存里的消息总条数（不是字节；用于给 8 个档案再加一道总量上限）。 */
    this._cacheMessages = 0;
  }

  /** 清掉 TTL 已过的条目；不仅“访问到的那一个”，而是整张缓存。 */
  #pruneCache(now = Date.now()) {
    for (const [key, hit] of this._cache) {
      if (!withinWindow(hit.at, ARCHIVE_CACHE_TTL_MS, now)) {
        this._cache.delete(key);
        this._cacheMessages -= Number(hit?.msgs?.length) || 0;
      }
    }
  }

  /** 按插入/LRU 顺序淘汰最旧的一条（调用方保证 cache 非空）。 */
  #evictOldest() {
    const key = this._cache.keys().next().value;
    if (key === undefined) return false;
    const hit = this._cache.get(key);
    this._cache.delete(key);
    this._cacheMessages -= Number(hit?.msgs?.length) || 0;
    return true;
  }

  #all(chatKey) {
    // 归档要的是"最近的记录"，所以走 tail 读法（取文件末尾一批）。
    // 巩固走的是另一条路（按 id 分页往前推），见 consolidate.js 的 loadMessages 注释。
    // 2026-11-25：整档解析结果加有界缓存，翻页不再重复读盘+parse（见文件头注释）。
    this.#pruneCache();
    let st = null;
    try { st = fs.statSync(archiveFile(this.messagesDir, chatKey)); } catch { /* 读不到交给 loadMessages 兜底 */ }
    if (st) {
      const hit = this._cache.get(chatKey);
      // 2026-11-27：TTL 用 withinWindow。未来时间戳（时钟回拨/备份恢复）判
      // 不在窗口内 → 重新解析，而不是让负差值恒小于 TTL、缓存一直“新鲜”。
      if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs
          && withinWindow(hit.at, ARCHIVE_CACHE_TTL_MS)) {
        this._cache.delete(chatKey);   // touch 到 LRU 末尾
        this._cache.set(chatKey, hit);
        return hit.msgs;
      }
    }
    const msgs = loadMessages(this.messagesDir, chatKey, { batchMax: this.batchMax, tail: true });
    if (st) {
      const old = this._cache.get(chatKey);
      if (old) this._cacheMessages -= Number(old?.msgs?.length) || 0;
      this._cache.delete(chatKey);
      this._cache.set(chatKey, { size: st.size, mtimeMs: st.mtimeMs, msgs, at: Date.now() });
      this._cacheMessages += Number(msgs.length) || 0;
      // 条目数 + 总消息数双上限；当前这条即使自己就超过总上限也保留（否则永远缓存不上）。
      while (this._cache.size > ARCHIVE_CACHE_MAX && this._cache.size > 1) this.#evictOldest();
      while (this._cacheMessages > ARCHIVE_CACHE_MAX_MESSAGES && this._cache.size > 1) this.#evictOldest();
    }
    return msgs;
  }

  /** 该会话有哪些天（从原始消息扫，比索引全）。 */
  listDays(chatKey, { limit = 40 } = {}) {
    const days = new Map();
    for (const m of this.#all(chatKey)) {
      const dk = dayKeyOf(m.ts);
      const cur = days.get(dk) || { dayKey: dk, count: 0, firstTs: m.ts, lastTs: m.ts };
      cur.count += 1;
      if (m.ts < cur.firstTs) cur.firstTs = m.ts;
      if (m.ts > cur.lastTs) cur.lastTs = m.ts;
      days.set(dk, cur);
    }
    return [...days.values()]
      .sort((a, b) => (a.dayKey < b.dayKey ? 1 : -1))
      .slice(0, Math.max(1, limit))
      .map((d) => ({ ...d, firstAt: formatWhen(d.firstTs), lastAt: formatWhen(d.lastTs) }));
  }

  /**
   * 按天 / 时段 / 区间翻原始记录。
   * @param {{chatKey:string, day?:string, hour?:string, dayFrom?:string, dayTo?:string, offset?:number, limit?:number, query?:string, direction?:'asc'|'desc'}} opts
   */
  load(opts = {}) {
    const chatKey = String(opts.chatKey || '');
    if (!chatKey) return { ok: false, error: '需要 chatKey' };
    const limit = Math.min(80, Math.max(1, Number(opts.limit) || 40));
    const offset = Math.max(0, Number(opts.offset) || 0);
    const direction = opts.direction === 'desc' ? 'desc' : 'asc';
    const day = opts.day ? String(opts.day) : null;
    const hour = opts.hour ? String(opts.hour).slice(0, 13) : null;
    const dayFrom = opts.dayFrom ? String(opts.dayFrom) : null;
    const dayTo = opts.dayTo ? String(opts.dayTo) : null;
    const q = String(opts.query || '').trim().toLowerCase();

    let msgs = this.#all(chatKey);
    if (hour) msgs = msgs.filter((m) => hourKeyOf(m.ts) === hour);
    else if (day) msgs = msgs.filter((m) => dayKeyOf(m.ts) === day);
    else if (dayFrom || dayTo) {
      msgs = msgs.filter((m) => {
        const dk = dayKeyOf(m.ts);
        if (dayFrom && dk < dayFrom) return false;
        if (dayTo && dk > dayTo) return false;
        return true;
      });
    }
    if (q) msgs = msgs.filter((m) => String(m.text || '').toLowerCase().includes(q));
    msgs = msgs.slice().sort((a, b) => Number(a.ts) - Number(b.ts));

    const total = msgs.length;
    if (direction === 'desc') {
      const end = Math.max(0, total - offset);
      const start = Math.max(0, end - limit);
      const page = msgs.slice(start, end).reverse().map(fmtLine);
      // 2026-11-23 修（P3）：desc 下 offset 语义是"已从末尾消费多少条"。
      // 原实现返回 nextOffset:end(=total-offset)，第二页传回后 end=total-(total)=0 →
      // 恒空。改为与 asc 一致的 offset+page.length。
      return {
        ok: true, chatKey, day: hour || day || null, total, offset, limit, direction,
        returned: page.length, nextOffset: offset + page.length, hasMore: start > 0,
        note: total === 0 ? '这一天/这段时间没有存档。' : '原始存档切片（不是摘要）；翻更早用 nextOffset。',
        lines: page
      };
    }
    const page = msgs.slice(offset, offset + limit).map(fmtLine);
    return {
      ok: true, chatKey, day: hour || day || null, total, offset, limit, direction,
      returned: page.length, nextOffset: offset + page.length, hasMore: offset + page.length < total,
      note: total === 0 ? '这一天/这段时间没有存档。' : '原始存档切片；接着往后翻用 nextOffset。',
      lines: page
    };
  }

  /** 围绕命中点取前后文（比整块回读更省）。 */
  contextAround({ chatKey, day, hour, anchor = '', before = 8, after = 8, maxChars = 1200 } = {}) {
    if (!chatKey) return { ok: false, error: '需要 chatKey' };
    let msgs = this.#all(chatKey);
    if (hour) msgs = msgs.filter((m) => hourKeyOf(m.ts) === hour);
    else if (day) msgs = msgs.filter((m) => dayKeyOf(m.ts) === day);
    msgs = msgs.slice().sort((a, b) => Number(a.ts) - Number(b.ts));
    if (!msgs.length) return { ok: true, lines: [], note: '该时段无原始存档' };

    let idx = Math.floor(msgs.length / 2);
    const a = String(anchor || '').trim();
    if (a) {
      let best = -1;
      let bestScore = 0;
      for (let i = 0; i < msgs.length; i += 1) {
        const t = String(msgs[i].text || '');
        if (!t) continue;
        let sc = 0;
        if (t.includes(a) || a.includes(t.slice(0, 20))) sc = 100;
        else {
          for (const w of a.match(/[\u4e00-\u9fff]{2}|[a-z0-9]{3,}/g) || []) {
            if (w.length >= 2 && t.includes(w)) sc += 2;
          }
        }
        if (sc > bestScore) { bestScore = sc; best = i; }
      }
      if (best >= 0 && bestScore >= 2) idx = best;
    }
    const start = Math.max(0, idx - Math.max(1, Number(before) || 8));
    const end = Math.min(msgs.length, idx + 1 + Math.max(1, Number(after) || 8));
    let chars = 0;
    const lines = [];
    // 2026-11-24 修（第五轮 P3）：预算原先从窗口头部起算、耗尽即 break —— 命中点前
    //   几条 ≈300 字长消息就能烧满 maxChars，返回结果里 ◄命中行自身被截掉，模型拿到
    //   的上下文缺了命中那句，答非所问且无提示。改为按命中行长度预留预算：
    //   before 段只许用「总预算 − 命中行」，只跳过更早的长消息不 break；命中行无条件保留。
    const fHit = fmtLine(msgs[idx]);
    // 2026-11-25 复核：hitLen 比下方入账的 line.length 多 4 字符（" ◄命中"标记），
    // 是刻意预留，实际输出含标记后总长不超 maxChars；口径差 4 属无害，说明留档。
    const hitLen = `${fHit.when.slice(5)} ${fHit.self ? '我' : fHit.who}: ${fHit.text} ◄命中`.length;
    const beforeBudget = Math.max(0, maxChars - hitLen);
    for (let i = start; i < end; i += 1) {
      const f = fmtLine(msgs[i]);
      const line = `${f.when.slice(5)} ${f.self ? '我' : f.who}: ${f.text}`;
      if (i < idx) {
        if (chars + line.length > beforeBudget) continue;
      } else if (i !== idx && chars + line.length > maxChars) {
        break;
      }
      chars += line.length;
      lines.push(i === idx ? `${line} ◄命中` : line);
    }
    return { ok: true, chatKey, anchorIndex: idx, totalInSlice: msgs.length, lines, note: '命中点附近的原始对话。' };
  }

  /** 某词在原始存档里出现多少条（按消息条数计）。 */
  count({ chatKey, query, day = null, dayFrom = null, dayTo = null, maxSamples = 8 } = {}) {
    const q0 = String(query || '').trim();
    if (!chatKey) return { ok: false, error: '需要 chatKey' };
    if (!q0) return { ok: false, error: 'query 不能为空' };
    const needle = q0.toLowerCase();
    let msgs = this.#all(chatKey);
    if (day) msgs = msgs.filter((m) => dayKeyOf(m.ts) === day);
    else if (dayFrom || dayTo) {
      msgs = msgs.filter((m) => {
        const dk = dayKeyOf(m.ts);
        if (dayFrom && dk < dayFrom) return false;
        if (dayTo && dk > dayTo) return false;
        return true;
      });
    }
    const byDay = new Map();
    const byWho = new Map();
    const samples = [];
    let hitMsgs = 0;
    let occurrences = 0;
    for (const m of msgs) {
      const hay = String(m.text || '').toLowerCase();
      if (!hay.includes(needle)) continue;
      hitMsgs += 1;
      occurrences += Math.max(1, hay.split(needle).length - 1);
      const dk = dayKeyOf(m.ts);
      byDay.set(dk, (byDay.get(dk) || 0) + 1);
      const who = m.self ? '我' : (m.senderName || m.senderId || '?');
      byWho.set(who, (byWho.get(who) || 0) + 1);
      if (samples.length < Math.max(1, maxSamples)) {
        const f = fmtLine(m);
        samples.push({ when: f.when, who: f.who, self: f.self, text: f.text, mid: f.mid, dayKey: dk });
      }
    }
    return {
      ok: true, chatKey, query: q0,
      note: '按「消息条数」计；occurrences 是条内出现总次数。',
      messages: hitMsgs, occurrences, daysTouched: byDay.size,
      byDay: [...byDay.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([d, n]) => ({ dayKey: d, messages: n })),
      byWho: [...byWho.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([w, n]) => ({ who: w, messages: n })),
      samples
    };
  }
}
