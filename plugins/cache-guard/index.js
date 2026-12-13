// 前缀缓存哨兵（cache-guard）—— 纯观测，不改行为。
//
// 为什么存在：
//   前缀缓存（prompt caching）的命中取决于「请求体的 token 前缀是否逐字节稳定」。
//   系统提示里任何一段被插件改掉、配置热更、或动态片段顺序变化，都会把
//   从变更点开始的整段前缀打废 —— 表现是账单变大，而日志里毫无线索。
//   （本项目实测：单会话 promptTokens 中位 29,362、缓存命中率 93.36%，
//    剩下 6.6% ≈ 75 万 token/天 的"全新 token"值得有人盯着。）
//
// 三件事：
//   1. after-response：累计每群/每日的 prompt 与 cached token（核心已算好
//      session.lastCallCache，这里只做聚合，不重复计算）。
//   2. before-llm-messages：对系统提示做分段指纹（按 ▸ 小节标题切），
//      与上一次对比 —— 谁的段落变了，一目了然。
//   3. registerTool：一个 缓存报表 工具，模型被问"缓存命中率怎么样"时能自查。
//
// 红线（本项目踩过的坑）：
//   · 数据只写 QQ_AGENT_DATA_DIR/plugin-data/cache-guard/，
//     绝不写进 plugins/ 目录 —— fs.watch recursive 会把每次写盘变成全量重扫。
//   · 落盘走 节流 + tmp+rename 原子写，避免崩溃窗口写坏 JSON。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
// M5（2026-10-14）：数据目录以核心 DATA_DIR 为唯一真源。
// 原来写 `QQ_AGENT_DATA_DIR || '.'`，env 未设时回落**进程 cwd** ——
// 多实例 profile（data-2）/ 从别的目录启动时会把统计写进错误目录。
import { DATA_DIR } from '../../src/config.js';

const DEFAULTS = { saveIntervalSec: 30, driftKeep: 80, daysKeep: 14 };
let cfg = () => DEFAULTS;
let log = (..._a) => {};

/** 分桶上限：正常几十个群，留 128 足够；超出按"最久没更新"淘汰，防无界增长。 */
const MAX_SYSTEM_BUCKETS = 128;

const state = {
  days: {},        // 'YYYY-MM-DD' -> { calls, prompt, cached, minRate, maxRate, chats:{[chatKey]:{calls,prompt,cached}} }
  drift: [],       // 系统提示漂移事件（新的在前）
  lastSystem: null, // 最近一次全局采到的 { hash, sections:{标题:指纹}, at }（报表用）
  // ⚠️ 漂移判定必须**按群分桶**（2026-11-12 修）。
  //   原来只有一个全局 lastSystem：A 群跑完、B 群再跑，B 拿自己的系统提示去比
  //   A 的指纹 —— 每个群的第一条都被判成"漂移"。实测 14 天内 80 条漂移记录，
  //   而会话存档里真实相邻 systemPrompt 差异只有 3 次，假阳性率 96%。
  //   假漂移的代价不是记错数：doctor 每次体检都报"系统提示漂移 80 次"，
  //   真正的击穿反而被淹没，归因彻底失效。
  lastSystemByChat: {}, // chatKey -> { hash, sections:{标题:指纹}, at }
  lastUser: null    // { len, blocks:{引导,历史,唤醒,状态,时间}, at } —— 仅结构参考
};

let dataDir = null;
let saveTimer = null;

// ── 工具函数 ───────────────────────────────────────────────────────────

const sha1 = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 10);

/** 本地日期（不要用 toISOString —— UTC+8 会把凌晨算成昨天，health-system 教训）。 */
function fmtDay(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function dataFile() {
  return path.join(dataDir, 'stats.json');
}

let stateReadFailed = false;

function loadState() {
  try {
    const raw = fs.readFileSync(dataFile(), 'utf8');
    const d = JSON.parse(raw);
    if (d && typeof d === 'object') {
      state.days = d.days || {};
      state.drift = Array.isArray(d.drift) ? d.drift : [];
      state.lastSystem = d.lastSystem || null;
      const buckets = d.lastSystemByChat;
      state.lastSystemByChat = (buckets && typeof buckets === 'object' && !Array.isArray(buckets)) ? buckets : {};
      // 旧存档只有全局单槽：迁进一个特殊桶，**绝不能**当成某个真实群的上一版
      // —— 那会让该群的首轮直接误报一次漂移，正是本次要消灭的现象。
      if (!Object.keys(state.lastSystemByChat).length && state.lastSystem) {
        state.lastSystemByChat['(旧版单槽)'] = state.lastSystem;
      }
    }
    stateReadFailed = false;
  } catch (error) {
    if (error?.code === 'ENOENT') { stateReadFailed = false; return; }
    // 2026-12-13（D1）：EBUSY/EPERM/坏 JSON 不能当成"首次运行"。
    // 旧实现会保留空的默认 state，dispose 时整份覆盖，把当天 prompt=128 抹成 0。
    stateReadFailed = true;
    log('读取统计失败，本次不落盘以免覆盖原统计：', error?.message || error);
  }
}

function flushNow() {
  if (!dataDir) return;
  // 2026-12-13（D1）：启动读取失败时，原文件内容未知；本次运行只记内存，
  // 不写盘。下次重启读取恢复后仍能看到原统计。
  if (stateReadFailed) return;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${dataFile()}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ savedAt: Date.now(), ...state }, null, 1), 'utf8');
    fs.renameSync(tmp, dataFile());
  } catch (e) {
    log('落盘失败：', e?.message || e);
  }
}

function scheduleSave() {
  if (saveTimer) return;
  const sec = Math.max(5, Number(cfg().saveIntervalSec) || 30);
  saveTimer = setTimeout(() => { saveTimer = null; flushNow(); }, sec * 1000);
  // 不让定时器挡住进程退出
  try { saveTimer.unref?.(); } catch { /* 老 Node 无 unref */ }
}

/** 系统提示指纹桶按"最久没更新"淘汰，防止群多/临时 chatKey 把 stats.json 撑大。 */
function pruneSystemBuckets() {
  const keys = Object.keys(state.lastSystemByChat);
  if (keys.length <= MAX_SYSTEM_BUCKETS) return;
  keys.sort((a, b) => (state.lastSystemByChat[a]?.at || 0) - (state.lastSystemByChat[b]?.at || 0));
  for (const k of keys.slice(0, keys.length - MAX_SYSTEM_BUCKETS)) delete state.lastSystemByChat[k];
}

function prune() {
  const daysKeep = Math.max(1, Number(cfg().daysKeep) || 14);
  const keys = Object.keys(state.days).sort();
  while (keys.length > daysKeep) delete state.days[keys.shift()];
  const keep = Math.max(10, Number(cfg().driftKeep) || 80);
  if (state.drift.length > keep) state.drift.length = keep;
}

// ── 系统提示分段指纹 ───────────────────────────────────────────────────
// prompt.js 把 Skill 提示词片段渲染成「▸ 标题」小节。按这个标记切段，
// 每段一个指纹 —— 漂移时能直接报出"是哪一段变了"。

function fingerprintSystem(text) {
  const sections = {};
  const marks = [];
  const re = /^▸\s*(.+)$/gm;
  let m;
  while ((m = re.exec(text))) marks.push({ title: m[1].trim(), idx: m.index });
  const headEnd = marks.length ? marks[0].idx : text.length;
  sections['(核心头部)'] = sha1(text.slice(0, headEnd));
  for (let i = 0; i < marks.length; i++) {
    const end = i + 1 < marks.length ? marks[i + 1].idx : text.length;
    sections[marks[i].title] = sha1(text.slice(marks[i].idx, end));
  }
  return { whole: sha1(text), sections };
}

/** userPrompt 各段长度（结构参考，不判漂移 —— 尾部时间戳属于预期易变）。 */
function userBlocks(text) {
  const blocks = {};
  // ⚠️ 必须按段分隔符 `\n\n【` 切，**不能**用 text.indexOf('【过去状态】')：
  // 【引导说明】正文里写着"扫一眼【过去状态】和【本次唤醒】"，indexOf 会命中
  // 那一处引用，把「过去状态」算成 7 字节、「本次唤醒」算成 4687 字节（实测），
  // 整张报表因此失真。口径与 llm.js 的 watchUserSegments 保持一致。
  String(text || '').split('\n\n【').forEach((part, i) => {
    let name;
    if (i === 0) {
      name = '(首段)';
    } else {
      const cut = part.indexOf('】');
      name = cut < 0 ? '(无段头)' : part.slice(0, cut);
    }
    // +2 补回被 split 吃掉的 \n\n，让长度与原文一致
    blocks[name] = (blocks[name] || 0) + part.length + (i === 0 ? 0 : 2);
  });
  return blocks;
}

// ── 报表文本 ───────────────────────────────────────────────────────────

function pct(n) { return `${(n * 100).toFixed(1)}%`; }

function buildReport({ chatKey = '' } = {}) {
  const lines = ['📊 前缀缓存哨兵 · 报表', ''];
  const days = Object.keys(state.days).sort().slice(-3);
  if (!days.length) {
    lines.push('还没有统计到任何调用（刚启用，或当前模型端点不回传 cached_tokens）。');
  }
  for (const d of days) {
    const s = state.days[d];
    const rate = s.prompt ? s.cached / s.prompt : 0;
    // 2026-11-27（BUGHUNT-D1 BUG-3）：全是缺字段调用时 minRate=1/maxRate=0 从未
    // 被更新，显示成"最低 100% / 最高 0%"自相矛盾。只在真有调用参与极值时显示。
    const hasRate = (Number(s.rateCalls) || 0) > 0;
    lines.push(`${d}：${s.calls} 次调用 · prompt ${s.prompt.toLocaleString()} tok · 命中 ${pct(rate)}`
      + (hasRate ? `（单次最低 ${pct(s.minRate)} / 最高 ${pct(s.maxRate)}）` : '')
      + (s.noCacheFieldCalls ? ` · 上游缺缓存字段 ${s.noCacheFieldCalls} 次（未计入最低值）` : ''));
    // 2026-11-27（对标报告 X3）：群聊里只显示当前会话，不把别的群/私聊
    // 的 chatKey 与调用量列出来。总量仍保留，用于判断“今天是不是整体变差”。
    const chats = Object.entries(s.chats || {})
      .filter(([ck]) => !chatKey || String(ck) === String(chatKey))
      .sort((a, b) => b[1].prompt - a[1].prompt).slice(0, 5);
    for (const [ck, c] of chats) {
      lines.push(`   · ${ck}：${c.calls} 次 · 命中 ${c.prompt ? pct(c.cached / c.prompt) : '—'}`);
    }
  }
  const driftRows = chatKey
    ? state.drift.filter((d) => String(d.chatKey || '') === String(chatKey))
    : state.drift;
  if (driftRows.length) {
    lines.push('', `⚠️ 系统提示漂移记录（最近 ${driftRows.length} 条，每条都会击穿缓存前缀）：`);
    for (const d of driftRows.slice(0, 8)) {
      const t = new Date(d.at).toLocaleTimeString('zh-CN', { hour12: false });
      lines.push(`   · ${t} [${d.chatKey || '?'}] 变更段：${(d.sections || []).join('、') || '无'}`
        + `${d.added?.length ? ` 新增：${d.added.join('、')}` : ''}`
        + `${d.removed?.length ? ` 移除：${d.removed.join('、')}` : ''}`);
    }
  } else {
    lines.push('', '✅ 观测期内系统提示指纹稳定，未发现漂移。');
  }
  if (state.lastSystem) {
    const t = new Date(state.lastSystem.at).toLocaleString('zh-CN', { hour12: false });
    const n = Object.keys(state.lastSystem.sections || {}).length;
    const buckets = Object.keys(state.lastSystemByChat).length;
    lines.push('', `当前系统提示指纹 ${state.lastSystem.hash}（${n} 段，${t} 采得）`
      + (buckets ? `；按群分桶 ${buckets} 个（漂移只在同群内比较）` : ''));
  }
  if (state.lastUser) {
    const b = state.lastUser.blocks || {};
    const parts = Object.entries(b).map(([k, v]) => `${k} ${v}`).join(' / ');
    lines.push(`最近一次 userPrompt ${state.lastUser.len} 字（${parts}）`);
    lines.push('（userPrompt 每轮都会变属正常；要省 token 请看「刷屏话题锚点」插件）');
  }
  return lines.join('\n');
}

// ── Skill 接口 ─────────────────────────────────────────────────────────

export function setup(api) {
  cfg = () => ({ ...DEFAULTS, ...(api.config() || {}) });
  log = api.log;
  dataDir = path.join(DATA_DIR, 'plugin-data', 'cache-guard');
  loadState();
  // 自查工具：模型被问「缓存命中率怎么样 / 为什么账单变大了」时能直接查。
  api.registerTool({
    id: 'cache_report',
    name: '缓存命中率报表',
    description: '查看前缀缓存命中率统计与当前会话的命中情况。当用户问缓存/成本相关问题时调用。',
    parameters: { type: 'object', properties: {} },
    execute: async (ctx) => ({ content: buildReport({ chatKey: ctx?.chatKey || '' }) })
  });
  log(`已启动（数据目录：${dataDir}）`);
}

export function deactivate() { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; } flushNow(); }
export function dispose() { deactivate(); }

export const hooks = {
  'before-llm-messages'(ctx) {
    try {
      const msgs = ctx.messages || [];
      const sys = msgs.find((m) => m.role === 'system');
      const user = msgs.find((m) => m.role === 'user');
      const now = Date.now();

      if (sys && typeof sys.content === 'string' && sys.content.length > 40) {
        const fp = fingerprintSystem(sys.content);
        // 按群取上一版：换群不是漂移。老存档 / 首次见到的群没有基线 → 只登记不判。
        const ck = String(ctx.chatKey || '?');
        const prev = state.lastSystemByChat[ck] || null;
        if (prev && prev.hash !== fp.whole) {
          const changed = Object.keys(fp.sections).filter((k) => prev.sections[k] !== fp.sections[k]);
          const added = Object.keys(fp.sections).filter((k) => !(k in prev.sections));
          const removed = Object.keys(prev.sections).filter((k) => !(k in fp.sections));
          if (changed.length || added.length || removed.length) {
            state.drift.unshift({
              at: now, chatKey: ctx.chatKey || '?',
              sections: changed.slice(0, 6), added: added.slice(0, 4), removed: removed.slice(0, 4)
            });
            prune();
            log(`⚠️ 系统提示漂移（缓存前缀已击穿）：变更 [${changed.join(', ') || '无'}]`
              + ` 新增 [${added.join(', ')}] 移除 [${removed.join(', ')}]`);
          }
        }
        const record = { hash: fp.whole, sections: fp.sections, at: now };
        state.lastSystemByChat[ck] = record;
        state.lastSystem = record;   // 报表「最近一次采得」仍显示全局最新
        pruneSystemBuckets();
      }

      if (user && typeof user.content === 'string') {
        state.lastUser = { len: user.content.length, blocks: userBlocks(user.content), at: now };
      }
    } catch (e) {
      log('before-llm-messages 处理失败：', e?.message || e);
    }
  },

  'after-response'(ctx) {
    try {
      const c = ctx.session?.lastCallCache;
      if (!c || !c.prompt) return;
      const day = fmtDay();
      const d = state.days[day] || (state.days[day] = {
        calls: 0, prompt: 0, cached: 0, minRate: 1, maxRate: 0, chats: {}
      });
      d.calls += 1;
      d.prompt += c.prompt;
      d.cached += c.cached;
      // 2026-11-27：上游没返 cached_tokens 字段时 cached=0 是"没给这个数"，
      // 不是真的整段击穿。仍计入总量（保守，不虚报命中），但不让它污染 minRate——
      // 否则 doctor 天天报"单次最低 0%"，把真实的记忆段翻转告警淹掉。
      if (c.cacheFieldMissing) {
        d.noCacheFieldCalls = (Number(d.noCacheFieldCalls) || 0) + 1;
      } else {
        const r = c.prompt ? c.cached / c.prompt : 1;
        d.rateCalls = (Number(d.rateCalls) || 0) + 1;   // 参与极值的调用数
        if (r < d.minRate) d.minRate = r;
        if (r > d.maxRate) d.maxRate = r;
      }
      const ck = ctx.chatKey || '?';
      const cd = d.chats[ck] || (d.chats[ck] = { calls: 0, prompt: 0, cached: 0 });
      cd.calls += 1; cd.prompt += c.prompt; cd.cached += c.cached;
      prune();
      scheduleSave();
    } catch (e) {
      log('after-response 统计失败：', e?.message || e);
    }
  }
};

export const providers = {
  /** 供其它插件/工具取快照（软依赖，不装我就没有）。 */
  'cache.snapshot': () => JSON.parse(JSON.stringify({
    days: state.days,
    drift: state.drift,
    lastSystem: state.lastSystem,
    // lastSystemByChat 不是给 doctor 判问题的，而是排障时想确认"某个群到底有没有
    // 稳定前缀"时能直接看，不必再翻 stats.json。
    lastSystemByChat: state.lastSystemByChat
  }))
};
