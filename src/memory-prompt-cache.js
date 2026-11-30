// 【记忆】段粘性缓存（2026-11-19）。
//
// 背景：prompt.js 只注入「本批发言者 + 当前窗口」的印象。窗口一滑、换几个人说话，
// 集合就变，【记忆】正文跟着变；而它排在【场景】【过去状态】之前，前缀缓存从它
// 开始整段失效。实测繁忙群 25–30% 的调用因此掉到 74–78%（断点后约 3.4k tok）。
//
// 做法：每个群维护一个「只增不减」的 sticky 集合。当前相关群友并进去；只有出现
// **新面孔**（或记忆内容本身变了）才重新渲染。上限仍是 15 人，与 memory.js 的
// cap 一致 —— 粘性不会让每轮 token 无限增长。
//
// 刷新判据：每次都用 sticky 集合渲染一遍，再与上次文本逐字节比较。这样：
//   · 只是窗口滑动 / 少人说话 → 集合不变 → 文本不变 → 不翻转；
//   · 新人第一次被注入 → 文本变一次；
//   · 记忆巩固写入新印象 / 备注改名 → 文本变一次。
// 渲染本身只是内存 Map 遍历，不做 IO；省下的是缓存击穿，不是渲染开销。

const MAX_CHATS = 64;
const DEFAULT_CAP = 15;

/** chatKey -> { ids:Set<string>, lastSeen:Map<string,number>, text:string } */
const state = new Map();
let seq = 0;

/**
 * 失效某个群的 sticky 快照（2026-11-27 BUGHUNT-V2 BUG-C4）。
 * 迁移/导入/回滚会改写磁盘成员文件，必须让下次渲染重读 —— 否则 sticky TTL
 * （默认 30 分钟）内 LLM 仍按旧记忆回答。只清目标群，不影响其它群。
 */
export function invalidateStickyMemory(chatKey) {
  return state.delete(String(chatKey || ''));
}

/** 全局失效（备注改名等影响所有群的操作）。 */
export function invalidateAllStickyMemory() {
  state.clear();
}

/**
 * 取（或更新）某个群粘住的【记忆】文本。
 *
 * @param {object} p
 * @param {string} p.chatKey
 * @param {Iterable<string>} [p.userIds] 本次真正相关的群友（触发批 + 本窗口）
 * @param {(ids:string[])=>string} p.render 用指定 id 顺序渲染记忆段
 * @param {number} [p.cap] 最多保留多少个群友（默认 15，与旧行为一致）
 * @param {number} [p.maxChars] 文本硬上限；0 = 不截断（默认）
 * @param {number} [p.ttlMs] 快照冻结时长；>0 时窗口内直接复用上次文本（默认 0）
 * @param {number} [p.now] 测试注入的当前时间
 * @returns {string}
 */
export function stickyMemoryText({ chatKey, userIds = [], render, cap = DEFAULT_CAP, maxChars = 0, ttlMs = 0, now = Date.now() } = {}) {
  const key = String(chatKey || '');
  if (!key || typeof render !== 'function') return '';
  const list = Array.isArray(userIds) ? userIds : [...(userIds || [])];
  const current = [...new Set(list.map(String).filter(Boolean))];
  let ent = state.get(key);
  if (!ent) {
    ent = { ids: new Set(), lastSeen: new Map(), text: '', at: 0 };
    state.set(key, ent);
  }

  const stamp = ++seq;
  for (const id of current) {
    ent.ids.add(id);
    ent.lastSeen.set(id, stamp);
  }

  // 超过上限：当前批次优先，其余按最近出现时间保留。
  if (ent.ids.size > cap) {
    const keep = new Set(current.slice(0, Math.max(0, cap)));
    const rest = [...ent.ids]
      .filter((id) => !keep.has(id))
      .sort((a, b) => (ent.lastSeen.get(b) || 0) - (ent.lastSeen.get(a) || 0));
    for (const id of rest) {
      if (keep.size >= cap) break;
      keep.add(id);
    }
    ent.ids = keep;
    for (const id of [...ent.lastSeen.keys()]) {
      if (!keep.has(id)) ent.lastSeen.delete(id);
    }
  }

  // 快照冻结：TTL 内直接复用上次文本。窗口滑动 / 新面孔 / 巩固更新都等
  // TTL 到点再合并，把翻转频率压到每群每 TTL 一次；sticky 集合仍在后台更新，
  // 所以 TTL 到点的那次会把期间积累的人一次性带进来。
  // 2026-11-26 修（P2）：原条件 `now - ent.at < ttlMs` 假设时间在前进。
  // 时钟回拨（NTP 大步校正 / 用户改系统时间 / 虚拟机快照恢复）时差值为负，
  // 条件恒真且下方不刷新 ent.at —— 记忆段会冻结「回拨幅度 + TTL」这么久，
  // 期间新人、新印象、改过的备注都进不了提示词，机器人像失忆且毫无提示。
  // 与 store.js:243 的尾随落盘退避同口径：先要求 now >= ent.at。
  // 不满足就走到下面重渲染，ent.at 会被重置为当前（回拨后的）now，自然自愈。
  if (ttlMs > 0 && ent.text && ent.at && now >= ent.at && now - ent.at < ttlMs) {
    state.delete(key);
    state.set(key, ent);
    return ent.text;
  }

  // 固定排序：QQ 号数字序。避免 memory.members() 按 updatedAt 排序时，
  // 某个人更新一条印象就把整段顺序抖一遍。
  const ordered = [...ent.ids].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  let text = '';
  try {
    text = String(render(ordered) || '');
  } catch {
    text = '';
  }
  if (maxChars > 0 && text.length > maxChars) {
    // 2026-11-29（SILENT-1 T1）：原来直接切掉、不留痕迹 —— 模型以为印象就这些，
    //   被挤掉的人/条目永远"不存在"。至少留一行说明，让模型知道自己看到的是节选。
    const marker = '\n（印象较多，以上为节选）';
    const budget = Math.max(0, maxChars - marker.length);
    const cut = text.lastIndexOf('\n', budget);
    text = (cut > 0 ? text.slice(0, cut) : text.slice(0, budget)) + marker;
  }
  if (text !== ent.text) ent.text = text;
  ent.at = now;

  // 触碰 LRU：群多时只保留最近用过的 64 个，防止 Map 无限增长。
  state.delete(key);
  state.set(key, ent);
  while (state.size > MAX_CHATS) {
    state.delete(state.keys().next().value);
  }
  return ent.text;
}

/** 测试用：清空粘性状态与序号。 */
export function resetStickyMemoryForTest() {
  state.clear();
  seq = 0;
}
