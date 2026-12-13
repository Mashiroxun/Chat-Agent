// 数据移植：把**另一个 QQ Agent 实例**的 data 目录安全搬进当前实例。
//
// ⚠️ 2026-10-22：Harness 里的「数据移植」页已删除（被「打包 / 接收」取代）。
//    本文件不再是"一个页面的后端"，而是**数据落地的引擎**：
//      · bundle.inspectBundle 用 scanSource() 给出"源有几条 / 本机有几条 / 会多出多少"
//      · /api/bundle/import-data 用 applyImport() 真正写盘（合并/去重/备份/置已读）
//      · /api/migrate/backups|rollback 仍然对外，供「接收整包」页回滚
//    /api/migrate/scan 与 /api/migrate/apply 已随页面一起下线。
//    新增数据入口时请复用这里的 applyImport，不要另写一套写盘逻辑。
//
// ── 一期范围（价值/风险比最高的一批）─────────────────────────────────────
//   messages/    会话存档（真相源，不可再生）—— 合并 / 覆盖两种策略
//   memory/      群友印象（按成员文件合并，按内容去重）
//                旧版单文件 memory/<会话>.json 一并认（字段 memberImpression），
//                导入时按 memory.js 的同一套规则拆成每成员文件 —— 见
//                mergeLegacyMemoryFile 上方说明。
//   统计类       cost-guard.json（相加）、telemetry-totals.json（相加）、
//                usage-daily.json（仅补缺：目标没有的"天"才导入）
//
// ── 明确不搬的（搬了也是脏数据 / 风险太高）────────────────────────────────
//   memory-v2/   messages 的派生物（长时索引）。导入后按会话全量重建，
//                绝不直接复制 —— 两边水位/块 id 会打架。
//   config.json  含身份字段（selfId/apiKey/provider），整份覆盖等于换魂。
//                字段级合并放二期。
//   sessions/    运行档案（4M+，纯历史记录，可再生价值低）。
//   *-cache*.json / *.lock / window-state / telemetry.json / usage-today.json
//                缓存、运行态、本机状态。
//   semantic-cards/ cross-turn/ plugin-data/ stickers.json
//                资产类，二期再议。
//
// ── 安全机制 ─────────────────────────────────────────────────────────────
//   1. 导入前把每个将被改动/覆盖的文件备份到 data/import-backups/<ts>/，
//      附 manifest.json（来源 / 时间 / 逐条动作），支持一键回滚。
//   2. 所有写盘走 tmp+rename 原子写（与 store.js 同款）。
//   3. 热生效：写完 messages 后由调用方失效 ChatStore 内存并触发该会话的
//      force 巩固（conversation-memory 的官方重建路径）。本模块不 import
//      store / 插件 —— 通过 hooks 回调注入，保持可独立测试。
//   4. 导入的历史消息一律置 read:true，绝不让机器人在新实例上把几个月的
//      存档当成"未读轰炸"逐条回复。
//
// 已知边界：导入是几百毫秒的批量操作，期间若有新消息写入同一会话文件，
// 会以后写者为准。建议在群里安静时导入（一期不做写冻结）。

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DATA_DIR, getConfig } from './config.js';
import { logger } from './logger.js';
import { atomicWriteJson, atomicWriteText } from './atomic-write.js';
import { memberFileName } from './member-filename.js';
import { safeSlice } from './util.js';

const MESSAGES_DIR = path.join(DATA_DIR, 'messages');
const MEMORY_DIR = path.join(DATA_DIR, 'memory');
const BACKUP_ROOT = path.join(DATA_DIR, 'import-backups');

// ── 基础工具 ─────────────────────────────────────────────────────────────

function readJson(file, fallback = null) {
  try {
    let t = fs.readFileSync(file, 'utf8');
    if (t.charCodeAt(0) === 0xFEFF) t = t.slice(1);
    const j = JSON.parse(t);
    return j && typeof j === 'object' ? j : fallback;
  } catch {
    return fallback;
  }
}

/**
 * 读 JSON 并区分三种结果（数据导入专用）。
 *
 * 2026-11-23 修（P1）：`readJson(file, null)` 把「文件不存在」与「EBUSY/EPERM/
 * 内容损坏」混成同一个 null。导入合并时若把后者当"目标为空"，就会：
 *   · 用源印象整份覆盖目标成员文件（该群友原有印象全丢）；
 *   · 用源统计替换 telemetry/cost 的终身累计（还丢掉 _imports 幂等指纹）；
 *   · 记忆水位/索引读失败时仍报"重建成功"。
 * 现在只有 ENOENT 才算 missing，其它错误由调用方跳过并计入失败。
 */
function readJsonState(file) {
  try {
    let t = fs.readFileSync(file, 'utf8');
    if (t.charCodeAt(0) === 0xFEFF) t = t.slice(1);
    const j = JSON.parse(t);
    return { ok: true, value: (j && typeof j === 'object') ? j : null };
  } catch (e) {
    if (e?.code === 'ENOENT') return { ok: true, value: null, missing: true };
    return { ok: false, value: null, error: `${e?.code || e?.name || '读取失败'}：${e?.message ?? e}` };
  }
}

/** 测试用：直接验证三态读取（生产代码不要用）。 */
export function __readJsonStateForTest(file) {
  return readJsonState(file);
}

// 2026-10-16（外部审查 #13）：改走 src/atomic-write.js 的统一实现（原来是本文件
// 自己写的一份）。保持原口径不变：字符串入参**原样写**、对象按缩进 1 序列化
// （atomicWriteJson 会把字符串也 JSON 编码，那是另一种语义，所以这里分开走）。
function atomicWrite(file, data) {
  // 2026-11-17 修（H7）：原实现丢弃 atomicWrite* 的 boolean 返回值，导致
  // applyImport 在写入失败（磁盘满/文件占用）时仍往下清缓存、重建索引并报 ok:true。
  // 现在把结果透传，调用方据此决定是否继续。
  return typeof data === 'string' ? atomicWriteText(file, data) : atomicWriteJson(file, data, 1);
}

// 2026-11-29（BACKUP-2）：整包导出时文件名/内容里的群号会被 bundle.js 用
// stableAnonId 脱敏成 `anon_<10位hex>`（group_1000000001.json → group_anon_xxx.json，
// 内容 chatKey 同步为 group:anon_xxx）。接收端 scanSource 此前只认纯数字 ID，
// 于是脱敏包里会话/印象一条都识别不出、报 ok:true 却什么都导入不了。
// 统一 ID 模式：纯数字（本机直读）或 anon_<hex>（脱敏整包），两处共用。
const CHAT_ID_RE = '(?:\\d+|anon_[0-9a-f]+)';

function chatKeyFromFile(fileName) {
  const m = new RegExp(`^(group|private)_(${CHAT_ID_RE})\\.json$`).exec(fileName);
  return m ? `${m[1]}:${m[2]}` : null;
}

function chatFileOf(chatKey) {
  const safe = String(chatKey).replace(/[^a-z0-9_]/gi, '_');
  return path.join(MESSAGES_DIR, `${safe}.json`);
}

function normTs(v) {
  const n = Number(v) || 0;
  return n > 0 ? n : 0;
}

function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 解析真实路径（junction/symlink 跟随），失败返回 null。 */
function realPathOf(p) {
  try {
    const fn = fs.realpathSync.native || fs.realpathSync;
    return fn(p);
  } catch { return null; }
}

function normalizePathForCompare(p) {
  const s = String(p || '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

/** child 是否等于 parent 或位于 parent 之下（入参需已 path.resolve）。 */
function isSameOrInside(child, parent) {
  const rel = path.relative(parent, child);
  if (!rel) return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`)) return false;
  return !path.isAbsolute(rel);
}

/** 消息去重键：mid 是 QQ 服务器全局 id，跨实例可靠；无 mid 的老数据用内容指纹兜底。 */
function msgDedupeKey(m) {
  const mid = m?.mid;
  if (mid !== null && mid !== undefined && String(mid).trim() !== '') return `mid:${mid}`;
  return `fp:${normTs(m?.ts)}|${String(m?.senderId ?? '')}|${String(m?.text ?? '')}|${m?.self ? 1 : 0}`;
}

/** 把已读出的 JSON 规整成会话状态；不是会话存档（或缺 messages）返回 null。 */
function normalizeChatState(raw) {
  if (!raw || !Array.isArray(raw.messages)) return null;
  const msgs = raw.messages.filter((m) => m && typeof m === 'object');
  // 2026-11-26 终审（P2）：原来用 Math.min(...tsList) / Math.max(...tsList)。
  //   展开参数受 V8 实参上限约束（本机约 12.5 万条就 RangeError），大存档会让
  //   scanSource 的兜底 catch 把它当成“源没有 messages 目录”，静默返回 0 条。
  //   改成显式循环，顺带省掉一份中间数组。
  let firstTs = 0;
  let lastTs = 0;
  for (const m of msgs) {
    const ts = normTs(m.ts);
    if (!ts) continue;
    if (!firstTs || ts < firstTs) firstTs = ts;
    if (ts > lastTs) lastTs = ts;
  }
  return {
    nextLocalId: Number(raw.nextLocalId) || 0,
    count: msgs.length,
    firstTs,
    lastTs,
    raw
  };
}

/**
 * 会话存档加载与规整（scan 共用）。
 * 返回 null 表示文件不存在或结构无效（没有 messages 数组）。
 */
function loadChatFile(file) {
  return normalizeChatState(readJson(file, null));
}

/**
 * 导入专用：目标会话存档的三态读取。
 * ⚠️ 2026-11-25 修（审计 #13）：原来 applyImport 用 loadChatFile(dstFile) 读目标，
 *   而它内部的 readJson(file, null) 把 ENOENT 与 EBUSY/EPERM/JSON 损坏混成同一个 null；
 *   `!targetState` 于是被当成"新文件"走 overwrite，用源存档整份替换掉本机独有消息，
 *   报告还写 strategy:merge / ok:true。现在只有 ENOENT（missing:true）算新文件；
 *   读失败或"文件在但结构坏"都返回 ok:false，由调用方跳过该会话并计入失败，绝不覆盖。
 */
function loadChatFileState(file) {
  const st = readJsonState(file);
  if (!st.ok) return st;
  if (st.missing) return st;                       // 真·新文件
  const value = normalizeChatState(st.value);
  if (!value) return { ok: false, value: null, error: '会话存档结构无效（缺少 messages 数组）' };
  return { ...st, value };
}

// ── 扫描（只读）──────────────────────────────────────────────────────────

/**
 * 扫描源 data 目录，产出分类清单与差异预览。绝不写任何文件。
 * @param {string} sourceDir 另一实例的 data 目录
 */
export function scanSource(sourceDir) {
  const src = String(sourceDir || '').trim();
  if (!src) return { ok: false, error: '请填写源 data 目录路径' };
  const abs = path.resolve(src);
  let st = null;
  try { st = fs.statSync(abs); } catch { /* 不存在 */ }
  if (!st || !st.isDirectory()) {
    return { ok: false, error: `目录不存在或不是文件夹：${abs}` };
  }

  // ⚠️ 自我导入守卫（2026-10-06 加）：源 == 本机 data 时，messages 靠 mid 去重
  //    还算安全，但**统计类是"同键相加"**——cost-guard / telemetry-totals 会
  //    自己加自己，导入一次用量统计直接翻倍（且看不见、只能靠对比发现）。
  //    备份也会变成"把本机文件复制成本机文件的备份"，回滚等于没回滚。
  //    这个模块的语义是"两个实例之间搬家"，所以这里直接拒绝，不给侥幸空间。
  const selfDir = path.resolve(DATA_DIR);
  // 2026-12-06：path.resolve 既不跟随 junction/symlink，也不归一化盘符/目录大小写。
  // 源目录若是指向 DATA_DIR（或其父目录）的 junction，字符串比较会放行，
  // 然后 cost/telemetry 被自己加自己、备份也等于没备份。先解析两边真实路径。
  const sourceReal = realPathOf(abs);
  if (!sourceReal) {
    return { ok: false, error: `无法解析源目录真实路径：${abs}` };
  }
  const selfReal = realPathOf(selfDir) || selfDir;
  const cmpAbs = normalizePathForCompare(sourceReal);
  const cmpSelf = normalizePathForCompare(selfReal);
  if (cmpAbs === cmpSelf) {
    return { ok: false, error: `源目录就是当前实例的 data 目录（${selfDir}）。请选**另一个** QQ Agent 实例的 data —— 自我导入会让成本/调用统计翻倍。` };
  }
  if (isSameOrInside(cmpSelf, cmpAbs)) {
    return { ok: false, error: `源目录包含了当前实例的 data 目录（${selfDir}）。请直接指向另一个实例的 data 文件夹本身。` };
  }

  const result = {
    ok: true,
    sourceDir: abs,
    messages: [],   // 每 chat：{ chatKey, source, target, diff }
    memory: { available: false, chats: [] },
    stats: [],
    excluded: [
      { name: 'memory-v2/', reason: 'messages 的派生索引，导入后自动按会话重建，不直接复制' },
      { name: 'config.json', reason: '含身份字段（selfId/apiKey/provider），整份导入等于换魂；字段级合并放二期' },
      { name: 'sessions/', reason: '运行档案（纯历史记录），一期不搬' },
      { name: '各缓存与运行态', reason: 'cache-warm-prefix / session-index-cache / price-feed / window-state / *.lock / telemetry / usage-today' },
      { name: '资产类', reason: 'semantic-cards / cross-turn / plugin-data / stickers，二期再议' }
    ]
  };

  // ── 会话存档 ──
  try {
    // 2026-11-29（BACKUP-2）：兼容脱敏整包的 group_anon_<hash>.json 文件名。
    const msgFileRe = new RegExp(`^(group|private)_${CHAT_ID_RE}\\.json$`);
    const files = fs.readdirSync(path.join(abs, 'messages')).filter((f) => msgFileRe.test(f));
    for (const f of files) {
      const chatKey = chatKeyFromFile(f);
      if (!chatKey) continue;
      const s = loadChatFile(path.join(abs, 'messages', f));
      if (!s || !s.count) continue;
      const t = loadChatFile(chatFileOf(chatKey));
      result.messages.push({
        chatKey,
        source: { count: s.count, firstTs: s.firstTs, lastTs: s.lastTs },
        target: t
          ? { count: t.count, firstTs: t.firstTs, lastTs: t.lastTs }
          : null,                       // null = 目标没有这个会话（全新导入）
        extra: t ? Math.max(0, s.count - overlapEstimate(s, t)) : s.count
      });
    }
  } catch (error) {
    // 2026-11-26 终审（P2）：只有“源没有 messages 目录”可以静默跳过。
    //   其它错误（权限、IO、超大数组导致的意外异常）以前也被吞成“没有会话”，
    //   UI 会显示源里 0 条，用户以为没东西可导。现在按失败上报。
    if (error?.code !== 'ENOENT') {
      result.ok = false;
      result.error = `读取源 messages 目录失败：${error?.code || error?.name || ''} ${error?.message ?? error}`.trim();
    }
  }
  result.messages.sort((a, b) => (b.source?.lastTs || 0) - (a.source?.lastTs || 0));

  // ── 群友印象 ──
  // ⚠️ 两种形态都要认（2026-10-06 修）：新版是每成员一个文件
  //    （memory/<会话>/<QQ>.json），旧版是每会话一个单文件
  //    （memory/<会话>.json，字段 memberImpression）。
  //    以前只遍历目录 → 源实例若是旧版形态，界面显示"没有印象可导入"，
  //    用户以为源里没记忆，整块印象被静默丢弃。
  try {
    const memDir = path.join(abs, 'memory');
    const byChat = new Map();     // chatKey -> { chatKey, members, notes, legacy }
    const touch = (chatKey) => {
      if (!byChat.has(chatKey)) byChat.set(chatKey, { chatKey, members: 0, notes: 0, legacy: false });
      return byChat.get(chatKey);
    };
    for (const e of fs.readdirSync(memDir, { withFileTypes: true })) {
      if (e.isDirectory()) {
        const m = new RegExp(`^(group|private)_(${CHAT_ID_RE})$`).exec(e.name);
        if (!m) continue;
        const row = touch(`${m[1]}:${m[2]}`);
        let members = 0, notes = 0;
        try {
          for (const f of fs.readdirSync(path.join(memDir, e.name))) {
            if (!f.endsWith('.json') || f === '_meta.json') continue;
            const j = readJson(path.join(memDir, e.name, f), null);
            if (!j) continue;
            members += 1;
            notes += Array.isArray(j.impressions) ? j.impressions.length : 0;
          }
        } catch { /* ignore */ }
        row.members += members;
        row.notes += notes;
        continue;
      }
      const m = new RegExp(`^(group|private)_(${CHAT_ID_RE})\\.json$`).exec(e.name);
      if (!m) continue;
      const list = legacyImpressionEntries(path.join(memDir, e.name));
      if (!list.length) continue;
      const row = touch(`${m[1]}:${m[2]}`);
      row.legacy = true;
      row.notes += list.length;
      row.members += new Set(list.map((x) => x.userId || `_n_${x.name}`)).size;
    }
    result.memory.chats = [...byChat.values()].filter((c) => c.members > 0 || c.notes > 0);
    result.memory.available = result.memory.chats.length > 0;
  } catch (error) {
    // 2026-11-27：与 messages 同口径 —— 只有“源没有 memory 目录”可以静默。
    // 权限/IO 错误以前也被吞成“没有印象”，UI 显示 0 条，用户以为没东西可导。
    if (error?.code !== 'ENOENT') {
      result.ok = false;
      result.error = `读取源 memory 目录失败：${error?.code || error?.name || ''} ${error?.message ?? error}`.trim();
    }
  }

  // ── 统计类 ──
  const statDefs = [
    { id: 'costGuard', file: 'cost-guard.json', label: '成本守卫（按天按群）', mode: 'add' },
    { id: 'telemetryTotals', file: 'telemetry-totals.json', label: '调用与工具统计（累计）', mode: 'add' },
    { id: 'usageDaily', file: 'usage-daily.json', label: '每日用量（仅补缺：目标缺失的天才导入）', mode: 'fill' },
    { id: 'usageArchived', file: 'usage-archived-days.json', label: '归档用量（按天补缺，跨零点结算）', mode: 'fill' },
    { id: 'usageToday', file: 'usage-today.json', label: '今日用量（目标没有同日或更新数据时才导入）', mode: 'fill' }
  ];
  for (const def of statDefs) {
    const sp = path.join(abs, def.file);
    const tp = path.join(DATA_DIR, def.file);
    if (!fs.existsSync(sp)) continue;
    result.stats.push({
      ...def,
      sourceExists: true,
      targetExists: fs.existsSync(tp)
    });
  }

  return result;
}

/** 粗估两边重叠条数（按 mid 集合交集，无 mid 的忽略）。 */
function overlapEstimate(s, t) {
  if (!s?.raw || !t?.raw) return 0;
  const tMids = new Set();
  for (const m of t.raw.messages) {
    if (m?.mid !== null && m?.mid !== undefined && String(m.mid).trim() !== '') tMids.add(String(m.mid));
  }
  let n = 0;
  for (const m of s.raw.messages) {
    const mid = m?.mid;
    if (mid !== null && mid !== undefined && String(mid).trim() !== '' && tMids.has(String(mid))) n += 1;
  }
  return n;
}

// ── 备份 ─────────────────────────────────────────────────────────────────

/** 备份一个目标文件（存在才备份）。返回 { backup } 或 { absent: true }。 */
function backupFile(backupDir, absTarget) {
  if (!fs.existsSync(absTarget)) return { absent: true };
  const rel = path.relative(DATA_DIR, absTarget).replace(/\\/g, '/');
  const dst = path.join(backupDir, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(absTarget, dst);
  return { backup: rel };
}

// ⚠️ 必须是**命名导出**：routes.js 用的是
//   import { scanSource, applyImport, rollbackImport, listBackups } from './migrate.js'
// 少了 export 关键字时，ESM 在**模块实例化阶段**就抛
// "does not provide an export named 'listBackups'"，整个 app.js → routes.js
// 链路加载失败 —— 表现是 Electron 主进程启动即崩、窗口根本打不开（2026-09-30 实测）。
// 下面的 migrateAdmin 对象仍然引用这一个函数，两处共用同一份实现。
export function listBackups() {
  try {
    return fs.readdirSync(BACKUP_ROOT)
      .filter((f) => /^\d{4}-\d{2}-\d{2}_\d{6}-\d{3}$/.test(f))
      .sort()
      .reverse()
      .map((id) => {
        const manifest = readJson(path.join(BACKUP_ROOT, id, 'manifest.json'), null);
        return { id, manifest };
      });
  } catch {
    return [];
  }
}

/** 导入备份保留策略：只留最近 N 份，避免每次导入都多一份完整数据副本。 */
export function pruneImportBackups(keep = 10) {
  try {
    const ids = fs.readdirSync(BACKUP_ROOT)
      .filter((f) => /^\d{4}-\d{2}-\d{2}_\d{6}-\d{3}$/.test(f))
      .sort()
      .reverse();
    for (const id of ids.slice(Math.max(1, keep))) {
      try { fs.rmSync(path.join(BACKUP_ROOT, id), { recursive: true, force: true }); } catch { /* 删不掉不影响导入 */ }
    }
  } catch { /* 备份目录不存在/读不出：忽略 */ }
}

function newBackupDir(now = Date.now()) {
  const d = new Date(now);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const id = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
  const dir = path.join(BACKUP_ROOT, id);
  fs.mkdirSync(dir, { recursive: true });
  return { id, dir };
}

// ── 会话存档导入 ─────────────────────────────────────────────────────────

/**
 * 合并两个会话存档：目标消息原样保留（id 不变），源里目标没有的消息
 * 追加新 id；数组按 ts 重排（store 的"过去状态"按数组顺序拼接）。
 * 源引入的消息一律 read:true（历史存档，不许触发轰炸）。
 */
function mergeChatState(targetState, sourceState) {
  const tMsgs = Array.isArray(targetState?.raw?.messages) ? targetState.raw.messages : [];
  const sMsgs = Array.isArray(sourceState?.raw?.messages) ? sourceState.raw.messages : [];

  const seen = new Set(tMsgs.map(msgDedupeKey));
  // 新 id 从 max(现有消息 id, nextLocalId-1) 之后连续分配；
  // nextLocalId 的语义是"下一个可用的 id"，最终回落到最后分配 id + 1。
  // 目标已有消息的 id 一律不动（UI / 工具可能持有引用，空洞无碍）。
  // 2026-11-27 BUGHUNT-U1 BUG-4：同 normalizeChatState 的既有修法，绝不能用
  // Math.max(...arr) —— 13 万条存档会拋 RangeError: Maximum call stack size
  // exceeded，整会话导入失败。显式循环，无实参上限问题。
  let maxUsed = (Number(targetState?.nextLocalId) || 1) - 1;
  for (const m of tMsgs) {
    const id = Number(m?.id) || 0;
    if (id > maxUsed) maxUsed = id;
  }
  if (maxUsed < 0) maxUsed = 0;
  let nextId = maxUsed;

  const additions = [];
  for (const m of sMsgs) {
    const key = msgDedupeKey(m);
    if (seen.has(key)) continue;
    seen.add(key);
    nextId += 1;
    additions.push({
      ...m,
      id: nextId,
      read: true            // 导入的历史消息必须已读：防止触发轰炸
    });
  }

  const merged = [...tMsgs, ...additions].sort((a, b) => (normTs(a?.ts) - normTs(b?.ts)) || ((Number(a?.id) || 0) - (Number(b?.id) || 0)));
  return {
    chatKey: targetState?.raw?.chatKey || sourceState?.raw?.chatKey,
    nextLocalId: nextId + 1,
    messages: merged,
    added: additions.length
  };
}

/** 覆盖导入：整文件替换，全部置已读（保留 recalled 等标记）。 */
function overwriteChatState(sourceState) {
  const msgs = (sourceState.raw.messages || []).map((m) => ({ ...m, read: true }));
  // 2026-11-26 终审（P2）：显式循环求最大值，避免超大存档展开参数 RangeError。
  let maxId = 0;
  for (const m of msgs) {
    const id = Number(m?.id) || 0;
    if (id > maxId) maxId = id;
  }
  return {
    chatKey: sourceState.raw.chatKey,
    nextLocalId: Math.max(maxId + 1, Number(sourceState.nextLocalId) || 1),
    messages: msgs,
    added: msgs.length
  };
}

// ── 群友印象导入 ─────────────────────────────────────────────────────────

/** 按成员文件合并印象（按 content 去重，createdAt 取更早者）。返回 { members, added }。 */
function mergeMemoryChat(srcChatDir, dstChatDir) {
  let members = 0, added = 0, failed = 0;
  const addedContents = {};   // 文件名 -> 本次真正写入的印象正文（供回滚精准撤销）
  let files = [];
  try {
    files = fs.readdirSync(srcChatDir).filter((f) => f.endsWith('.json'));
  } catch {
    // 源这边只有旧版单文件（没有同名文件夹）——不是错误，交给 mergeLegacyMemoryFile
    return { members, added, failed, addedContents };
  }
  for (const f of files) {
    const srcMember = readJson(path.join(srcChatDir, f), null);
    if (!srcMember || f === '_meta.json') continue;
    const dstPath = path.join(dstChatDir, f);
    const dstState = readJsonState(dstPath);
    // 目标读不出来（占用/损坏）绝不能当“目标没有这个成员”去覆盖。
    if (!dstState.ok) {
      failed += 1;
      logger.warn('[migrate]', `成员记忆目标读取失败，已跳过（不覆盖）：${dstPath}（${dstState.error}）`);
      continue;
    }
    const dstMember = dstState.value;
    fs.mkdirSync(dstChatDir, { recursive: true });
    if (!dstMember || !Array.isArray(dstMember.impressions)) {
      // 目标没有这个成员：整份建出来。走原子写而不是 copyFileSync ——
      // 拷贝中途被杀会留下截断 JSON，之后 memory.js 会把它判为读失败并永久拒写。
      if (!atomicWrite(dstPath, srcMember)) {
        failed += 1;
        continue;
      }
      members += 1;
      const contents = (Array.isArray(srcMember.impressions) ? srcMember.impressions : [])
        .map((e) => String(e?.content ?? '')).filter(Boolean);
      added += contents.length;
      if (contents.length) addedContents[f] = contents;
      continue;
    }
    const seen = new Set(dstMember.impressions.map((e) => String(e?.content ?? '')));
    let n = 0;
    const newOnes = [];
    for (const e of Array.isArray(srcMember.impressions) ? srcMember.impressions : []) {
      const c = String(e?.content ?? '');
      if (!c || seen.has(c)) continue;
      seen.add(c);
      dstMember.impressions.push({ content: c, createdAt: Number(e?.createdAt) || Date.now() });
      newOnes.push(c);
      n += 1;
    }
    if (n) {
      dstMember.impressions.sort((a, b) => (Number(a?.createdAt) || 0) - (Number(b?.createdAt) || 0));
      dstMember.updatedAt = Math.max(Number(dstMember.updatedAt) || 0, Number(srcMember.updatedAt) || 0);
      // 2026-11-17 修：atomicWrite 失败（磁盘满/占用）返回 false，旧实现不检查就 added+=n
      // 并让报告报 ok:true —— 用户以为迁移成功，实际这个成员的印象全丢。改为失败计入 failed。
      if (atomicWrite(dstPath, dstMember)) { added += n; addedContents[f] = newOnes; }
      else failed += n;
    }
    members += 1;
  }
  return { members, added, failed, addedContents };
}

// ── 旧版单文件印象（memory/<会话>.json）───────────────────────────────────
// 字段映射**必须**与 src/memory.js 的 #migrateLegacy 逐条对齐：同一份旧数据，
// 走"首次访问自动迁移"和走"数据移植导入"如果落到不同文件名上，机器人的记忆里
// 就会出现同一个人两份文件（印象分裂、总数虚高），而且两边都自认为迁移完成。
// 2026-12-04：文件名规则统一从 member-filename.js 引入，不再各写一份。

/**
 * 解析旧版单文件里的 memberImpression。target 是纯数字（5~15 位）就当 QQ 号，
 * 否则落成"无 QQ 号"条目（_n_<名字>.json）—— 与 memory.js 完全同规则。
 * @returns {Array<{ userId: string, name: string, content: string, createdAt: number }>}
 */
function legacyImpressionEntries(file) {
  const raw = readJson(file, null);
  // 2026-11-27 BUGHUNT-U1 BUG-3：与 memory.js#migrateLegacy 对齐 —— 旧格式的
  // target 常是备注名/昵称，需用 memberNotes（QQ号→备注名）反查真实 QQ。
  // 漏掉这一步会让同一人的印象分裂成 `<qq>.json` 与 `_n_<名字>.json` 两份，
  // 且分裂后的新格式文件不会再被自动迁移，永不自愈。
  const nameToQq = new Map();
  try {
    const notes = getConfig()?.memberNotes || {};
    for (const [qq, note] of Object.entries(notes)) {
      if (note && qq) nameToQq.set(String(note), String(qq));
    }
  } catch { /* 配置不可读时按无映射处理 */ }
  const out = [];
  for (const e of Array.isArray(raw?.memberImpression) ? raw.memberImpression : []) {
    const content = String(e?.content ?? '').trim();
    if (!content) continue;
    const target = String(e?.target ?? '').trim();
    out.push({
      userId: /^\d{5,15}$/.test(target) ? target : (nameToQq.get(target) || ''),
      name: target,
      content: safeSlice(String(content ?? ''), 300),
      createdAt: Number(e?.createdAt) || Date.now()
    });
  }
  return out;
}

/** 把旧版单文件里的印象并入目标的每成员文件（按 content 去重）。返回 { members, added, failed }。 */
function mergeLegacyMemoryFile(srcFile, dstChatDir) {
  const entries = legacyImpressionEntries(srcFile);
  if (!entries.length) return { members: 0, added: 0, failed: 0, addedContents: {} };
  const groups = new Map();      // 成员文件名 -> { userId, name, entries }
  for (const e of entries) {
    const fileName = memberFileName(e.userId, e.name);
    if (!groups.has(fileName)) groups.set(fileName, { userId: e.userId, name: e.name, entries: [] });
    groups.get(fileName).entries.push({ content: e.content, createdAt: e.createdAt });
  }
  fs.mkdirSync(dstChatDir, { recursive: true });
  let added = 0, failed = 0;
  const addedContents = {};
  for (const [fileName, g] of groups) {
    const dstPath = path.join(dstChatDir, fileName);
    const dstState = readJsonState(dstPath);
    if (!dstState.ok) {
      failed += g.entries.length;
      logger.warn('[migrate]', `旧版印象目标读取失败，已跳过（不覆盖）：${dstPath}（${dstState.error}）`);
      continue;
    }
    const dstMember = dstState.value;
    if (!dstMember || !Array.isArray(dstMember.impressions)) {
      // 目标没有这个成员：整份建出来（与目录形态的"直接复制"等价）
      const ok = atomicWrite(dstPath, {
        userId: g.userId,
        name: g.name || g.userId,
        impressions: g.entries.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)),
        updatedAt: Date.now(),
        lastConsolidatedAt: 0
      });
      if (ok) {
        added += g.entries.length;
        addedContents[fileName] = g.entries.map((e) => e.content);
      } else failed += g.entries.length;
      continue;
    }
    const seen = new Set(dstMember.impressions.map((e) => String(e?.content ?? '')));
    let n = 0;
    const newOnes = [];
    for (const e of g.entries) {
      if (!e.content || seen.has(e.content)) continue;
      seen.add(e.content);
      dstMember.impressions.push({ content: e.content, createdAt: e.createdAt });
      newOnes.push(e.content);
      n += 1;
    }
    if (n) {
      dstMember.impressions.sort((a, b) => (Number(a?.createdAt) || 0) - (Number(b?.createdAt) || 0));
      dstMember.updatedAt = Math.max(Number(dstMember.updatedAt) || 0, Date.now());
      if (atomicWrite(dstPath, dstMember)) { added += n; addedContents[fileName] = newOnes; }
      else failed += n;
    }
  }
  return { members: groups.size, added, failed, addedContents };
}

// ── 统计合并 ─────────────────────────────────────────────────────────────

function addNumeric(a, b) {
  return (Number(a) || 0) + (Number(b) || 0);
}

function mergeCostGuard(srcObj, dstObj) {
  // 2026-11-19 修（第十二轮 P3）：srcObj 为 null（源文件损坏）且 dstObj 也为 null 时，
  //   原 srcObj.day 抛 TypeError；与下方 509/512 的可选链口径对齐改为 srcObj?.day。
  const out = { ...(dstObj || { day: srcObj?.day, chats: {}, totalPrompt: 0 }) };
  out.day = String(srcObj?.day || out.day || '');
  out.chats = { ...(out.chats || {}) };
  // 两个实例各自记录的消耗都真实发生过：同键相加（搬家场景目标通常为空，无冲突）
  for (const [k, v] of Object.entries(srcObj?.chats || {})) {
    out.chats[k] = addNumeric(out.chats[k], v);
  }
  let sum = 0;
  for (const v of Object.values(out.chats)) sum += Number(v) || 0;
  out.totalPrompt = sum;
  return out;
}

function mergeTelemetryTotals(srcObj, dstObj) {
  const out = { ...(dstObj || {}) };
  for (const [k, v] of Object.entries(srcObj || {})) {
    if (k === 'toolCounts') {
      const tc = { ...(out.toolCounts || {}) };
      for (const [tool, n] of Object.entries(v || {})) tc[tool] = addNumeric(tc[tool], n);
      out.toolCounts = tc;
    } else if (typeof v === 'number') {
      out[k] = addNumeric(out[k], v);
    }
  }
  return out;
}

/** usage-daily 只补缺：目标没有的"天"整块导入，冲突天原样保留目标数据。 */
function mergeUsageDaily(srcObj, dstObj) {
  const out = { ...(dstObj || { version: 1, savedAt: Date.now(), days: {} }) };
  out.days = { ...(out.days || {}) };
  let filled = 0, skipped = 0;
  for (const [day, block] of Object.entries(srcObj?.days || {})) {
    if (out.days[day]) { skipped += 1; continue; }
    out.days[day] = block;
    filled += 1;
  }
  out.savedAt = Date.now();
  return { out, filled, skipped };
}

// ── memory-v2 磁盘级重置（插件未启用时的兜底重建路径）───────────────────────
// 正常路径走记忆插件（mem-layered）的 memory.rebuild 能力（force 巩固）。
// 插件没开时直接清盘：删该会话的块文件 + 倒排摘除 + 水位归零；
// 插件下次启用时 boot 巩固会从 messages 全量重建（水位 0 = 全部重压）。

/**
 * 重置某个会话的长时记忆（插件未启用时的兜底重建路径）。
 * 2026-11-18 修（P1）：原来只操作 `memory-v2` 布局，而当前插件用的是 `memory-v3`
 * （`state.json` 的 `chats[ck].{lastIndexedId,blocks}` + `blocks/<safe>/` + `index/<safe>.json`）。
 * 于是这条"兜底重建"实际是空操作：导入历史后水位仍停在旧值，该群记忆永久停更且无报错。
 */
function resetMemoryV2ForChat(chatKey) {
  const v3 = resetMemoryV3ForChat(chatKey);
  const v2 = resetMemoryV2LegacyForChat(chatKey);
  return {
    chunksRemoved: v2.chunksRemoved, blocksRemoved: v3.blocksRemoved, indexRemoved: v3.indexRemoved,
    // 2026-11-19 修（第十二轮 P3）：把任一层的水位写失败上抛，供调用方计入 report.ok。
    writeFailed: !!(v3.writeFailed || v2.writeFailed)
  };
}

/** memory-v3（当前布局）：删该会话的块目录 + 索引文件 + 水位归零。 */
function resetMemoryV3ForChat(chatKey) {
  const root = path.join(DATA_DIR, 'memory-v3');
  const safe = String(chatKey).replace(/[^a-z0-9_]/gi, '_');
  const stateFile = path.join(root, 'state.json');
  // 2026-11-23 修（P2）：先读水位，读失败就**什么都不删**。
  //   旧顺序是先删块/索引再读 state —— 读失败时文件已经没了、水位却没归零，
  //   索引里留下指向不存在块文件的 postings，且该群记忆永久停更还报成功。
  const stateState = readJsonState(stateFile);
  if (!stateState.ok) {
    logger.warn('[migrate]', `memory-v3 水位读取失败，已跳过磁盘重置：${stateState.error}`);
    return { blocksRemoved: 0, indexRemoved: false, writeFailed: true, error: stateState.error };
  }
  let blocks = 0;
  let indexRemoved = false;
  try {
    const dir = path.join(root, 'blocks', safe);
    if (fs.existsSync(dir)) {
      try { blocks = fs.readdirSync(dir).length; } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch { /* 删不掉就留给插件自己处理 */ }
  try {
    const f = path.join(root, 'index', `${safe}.json`);
    if (fs.existsSync(f)) { fs.rmSync(f, { force: true }); indexRemoved = true; }
  } catch { /* ignore */ }
  const state = stateState.value;
  let writeFailed = false;
  if (state && state.chats) {
    state.chats[chatKey] = { lastIndexedId: 0, lastTs: 0, lastConsolidatedAt: 0, blocks: {} };
    // 2026-11-19 修（第十二轮 P3）：atomicWrite 失败返回 false 不抛；原丢弃返回值，
    //   写失败仍报"重建成功"，水位未归零 → 该会话记忆永久停更且用户无感知。
    if (atomicWrite(stateFile, state) === false) writeFailed = true;
  }
  return { blocksRemoved: blocks, indexRemoved, writeFailed };
}

/** memory-v2（历史布局）：旧安装升级上来的数据仍可能在这里，保留清理。 */
function resetMemoryV2LegacyForChat(chatKey) {
  const root = path.join(DATA_DIR, 'memory-v2');
  const safe = String(chatKey).replace(/[^a-z0-9_]/gi, '_');
  const prefixes = [`hour_${safe}_`, `day_${safe}_`, `ep_${safe}_`];
  const indexFile = path.join(root, 'index.json');
  const stateFile = path.join(root, 'state.json');
  // 2026-11-23 修（P2）：先读索引与水位，任一读失败就不动块文件。
  //   旧顺序先删块再读索引 —— 读失败时索引里留下指向已删块的 postings。
  const indexState = readJsonState(indexFile);
  const stateState = readJsonState(stateFile);
  if (!indexState.ok || !stateState.ok) {
    const err = !indexState.ok ? indexState.error : stateState.error;
    logger.warn('[migrate]', `memory-v2 索引/水位读取失败，已跳过磁盘重置：${err}`);
    return { chunksRemoved: 0, writeFailed: true, error: err };
  }
  let chunks = 0;

  // 1) 删块文件
  try {
    for (const f of fs.readdirSync(path.join(root, 'chunks'))) {
      if (prefixes.some((p) => f.startsWith(p))) {
        try { fs.unlinkSync(path.join(root, 'chunks', f)); chunks += 1; } catch { /* ignore */ }
      }
    }
  } catch { /* 目录不存在 */ }

  // 2) 倒排索引摘除该会话的所有块
  const index = indexState.value;
  let writeFailed = false;
  if (index && index.chunks && index.postings) {
    const dead = new Set(Object.keys(index.chunks).filter((id) => prefixes.some((p) => id.startsWith(p))));
    for (const id of dead) delete index.chunks[id];
    for (const t of Object.keys(index.postings)) {
      const next = index.postings[t].filter((p) => !dead.has(p.chunkId));
      if (next.length === 0) delete index.postings[t];
      else if (next.length !== index.postings[t].length) index.postings[t] = next;
    }
    // 2026-11-19 修（第十二轮 P3）：检查 atomicWrite 返回值（见 resetMemoryV3ForChat）。
    if (atomicWrite(indexFile, index) === false) writeFailed = true;
  }

  // 3) 水位归零
  const state = stateState.value;
  if (state && state.chats) {
    state.chats[chatKey] = { lastIndexedId: 0, lastTs: 0, dayKeys: {} };
    if (atomicWrite(stateFile, state) === false) writeFailed = true;
  }
  return { chunksRemoved: chunks, writeFailed };
}

// ── 执行导入 ─────────────────────────────────────────────────────────────

let importInFlight = false;
// 2026-11-29（BACKUP-4）：正在导入的源 data 目录（绝对路径）。
// bundle.js 的 inspectBundle 会在每次解包时跑 pruneImportRoot 清旧临时区；
// 导入跨 await rebuildChat（秒级）期间，源目录若被 prune 删掉，后续会话
// 「源文件读取失败」→ 部分导入。暴露给 prune 跳过正在用的源。
let activeImportSource = '';

/** 当前正在导入的源 data 目录（无导入时空串）。供 bundle.js 的清理避让。 */
export function getActiveImportSource() {
  return activeImportSource;
}

/**
 * 执行导入。
 * @param {string} sourceDir 源 data 目录
 * @param {object} selection 用户勾选：
 *   { messages: { chatKeys: string[], strategy: 'merge'|'overwrite' },
 *     memory: boolean, stats: { costGuard, telemetryTotals, usageDaily } }
 * @param {object} hooks 热生效回调（由 routes 层注入）：
 *   { storeInvalidate(chatKey), rebuildChat(chatKey) -> { mode, ... }|Promise }
 */
export async function applyImport(sourceDir, selection = {}, hooks = {}) {
  return withImportGate(async () => {
    activeImportSource = path.resolve(String(sourceDir || ''));
    try {
      return await applyImportInner(sourceDir, selection, hooks);
    } finally {
      activeImportSource = '';
    }
  });
}

/**
 * 导入类动作的统一重入闸（2026-11-18 修，P1-3）。
 * 导入与回滚都会在 DATA_DIR 下覆盖同一批文件并回填缓存：并发执行时两份备份
 * 互相交错、缓存回填互相踩。原来只堵了 applyImport 一边。
 */
async function withImportGate(fn) {
  if (importInFlight) return { ok: false, error: '已有导入 / 回滚正在进行，请等它完成' };
  importInFlight = true;
  try {
    return await fn();
  } finally {
    importInFlight = false;
  }
}

async function applyImportInner(sourceDir, selection = {}, hooks = {}) {
  const src = String(sourceDir || '').trim();
  const abs = path.resolve(src);
  if (!fs.statSync(abs, { throwIfNoEntry: false })?.isDirectory()) {
    return { ok: false, error: `目录不存在：${abs}` };
  }
  const scan = scanSource(abs);
  if (!scan.ok) return scan;

  const { id: backupId, dir: backupDir } = newBackupDir();
  const manifest = {
    id: backupId,
    at: Date.now(),
    sourceDir: abs,
    actions: [],
    version: 1
  };
  // 2026-11-18 修（P2）：**先把空清单落盘**，每一步再重写。
  //   原来只在全部做完后写一次，中途崩溃/写盘失败就没有 manifest，
  //   listBackups 显示"缺备份"，rollback 直接拒绝 —— 数据已被改写却退不回去。
  // 2026-11-23 修（P2）：记录任一写失败并计入 report.ok。否则 manifest 半途写不进去时，
  //   后续动作仍继续执行，回滚只能按残缺清单进行，却仍报“回滚可用/导入成功”。
  let manifestWriteFailed = false;
  const flushManifest = () => {
    let ok = false;
    try { ok = atomicWrite(path.join(backupDir, 'manifest.json'), manifest) !== false; } catch { ok = false; }
    if (!ok) manifestWriteFailed = true;
    return ok;
  };
  flushManifest();
  const report = {
    ok: true, backupId, backupDir: path.relative(DATA_DIR, backupDir).replace(/\\/g, '/'),
    messages: [], memory: null, stats: {}, rebuilt: []
  };

  // ── 1. 会话存档 ──
  const msgSel = selection.messages || {};
  const strategy = msgSel.strategy === 'overwrite' ? 'overwrite' : 'merge';
  const wanted = new Set(Array.isArray(msgSel.chatKeys) ? msgSel.chatKeys.map(String) : []);
  for (const item of scan.messages) {
    if (!wanted.has(item.chatKey)) continue;
    const srcFile = path.join(abs, 'messages', `${String(item.chatKey).replace(/[^a-z0-9_]/gi, '_')}.json`);
    const dstFile = chatFileOf(item.chatKey);
    const sourceState = loadChatFile(srcFile);
    if (!sourceState) {
      report.messages.push({ chatKey: item.chatKey, ok: false, error: '源文件读取失败' });
      continue;
    }
    try {
      // ⚠️ 2026-11-25 修（P1）：flush 必须在备份之前。原顺序是先 backup 再 flush，
      //   备份快照不含内存里待落盘的尾随消息 —— 导入后一点「回滚」，这些消息
      //   连同真实新消息被整份还原掉（动态复现 REAL-POST-IMPORT 消息丢失）。
      //   先把最后几百毫秒消息写下去，再备份，快照才是完整的回滚基线。
      // ⚠️ 2026-11-22 修（P1）：不 flush 的话目标存档读取看不见内存消息，
      //   导入完成后 invalidate 又取消唯一一次尾随写 —— 用户刚收到的消息被静默丢掉。
      // 2026-11-23 补：flush 明确失败（false）时不能继续覆盖该会话，否则等于把
      //   内存里那份新消息直接丢掉；如实报失败并保留旧文件。
      const flushed = hooks.storeFlush?.(item.chatKey);
      if (flushed === false) {
        report.messages.push({ chatKey: item.chatKey, ok: false, error: '导入前落盘失败（磁盘满或被占用），已跳过该会话' });
        continue;
      }
      // ⚠️ 2026-11-25 修（审计 #13）：目标改三态读取。EBUSY/EPERM/JSON 损坏时
      //   绝不能当"新文件"走 overwrite —— 那会用源存档整份抹掉本机独有消息，
      //   却仍报 merge ok:true。读不出来就跳过该会话并如实报失败。
      const targetRead = loadChatFileState(dstFile);
      if (!targetRead.ok) {
        report.messages.push({ chatKey: item.chatKey, ok: false, error: `目标会话读取失败，已跳过（不覆盖）：${targetRead.error}` });
        continue;
      }
      const targetState = targetRead.value;
      const bk = backupFile(backupDir, dstFile);
      let nextState;
      if (strategy === 'overwrite' || !targetState) {
        nextState = overwriteChatState(sourceState);
        // 2026-12-13（M1）：覆盖导入不能把目标的 nextLocalId 降回源存档的值。
        // 否则导入后新消息会复用目标备份里已占用的本地 id；回滚时同号冲突，
        // 删除一条会把另一条一起删掉。保留两者较大值，历史重复号另由回滚侧修补。
        nextState.nextLocalId = Math.max(
          Number(nextState.nextLocalId) || 1,
          Number(targetState?.nextLocalId) || 1
        );
      } else {
        nextState = mergeChatState(targetState, sourceState);
      }
      // 2026-11-25 修（P1）：记录本次导入带来的消息去重键（源存档的消息）。
      // 回滚无备份场景（目标原本不存在）时靠它精确剔除导入内容，只保留导入后
      // 真实产生的新消息，避免整文件删除把真实消息一起抹掉。
      const importedMids = (sourceState.raw.messages || [])
        .filter((m) => m && typeof m === 'object')
        .map(msgDedupeKey);
      manifest.actions.push({
        type: 'messages', chatKey: item.chatKey, strategy,
        target: 'messages/' + path.basename(dstFile),
        backup: bk.backup || null,
        importedMids
      });
      // 2026-12-13（M4）：恢复清单必须先持久化，再改目标文件。旧实现忽略
      // flushManifest 的返回值继续覆盖；manifest 连续写失败时导入看起来"完成"，
      // 实际没有任何可回滚记录，重启后只能保留被覆盖后的状态。
      if (!flushManifest()) {
        report.messages.push({
          chatKey: item.chatKey, ok: false,
          error: '回滚清单写入失败（磁盘满或被占用），已跳过该会话（目标未修改）'
        });
        continue;
      }
      // 2026-11-17 修（H7）：写盘失败必须如实报 ok:false，不能清缓存 + 重建 +
      // 报成功——否则用户以为导入成功，实际磁盘还是旧档，缓存还被清掉了。
      if (!atomicWrite(dstFile, nextState)) {
        report.messages.push({ chatKey: item.chatKey, ok: false, error: '落盘失败（磁盘满或文件被占用）' });
        continue;
      }

      // 热生效：内存失效 + 索引重建
      try { hooks.storeInvalidate?.(item.chatKey); } catch (e) { logger.warn('[migrate] 内存失效失败:', e?.message ?? e); }
      let rebuild = null;
      let rebuildError = '';
      const hasRebuildHook = typeof hooks.rebuildChat === 'function';
      try {
        rebuild = hasRebuildHook ? await hooks.rebuildChat(item.chatKey) : null;
      } catch (error) {
        // provider 抛错 ≠ 没有 provider。绝不能把异常吞掉后走磁盘重置：
        // 重建失败时 memory-v3 里的旧块/索引仍是用户唯一可用的数据。
        rebuildError = String(error?.message ?? error);
      }
      if (!rebuild) {
        if (!hasRebuildHook) {
          // 真正的“回调缺位”：磁盘级重置兜底（下次启用时 boot 巩固自动全量重建）。
          const r = resetMemoryV2ForChat(item.chatKey);
          rebuild = { mode: 'disk-reset', ...r };
        } else {
          // 有 hook 但返回 null / 抛错：按失败保留原 memory-v3，不做破坏性重置。
          rebuild = {
            mode: 'skipped', ok: false, preservedMemory: true,
            error: rebuildError || '记忆重建未返回成功结果；已保留 memory-v3，未执行磁盘重置'
          };
        }
      }
      report.rebuilt.push({ chatKey: item.chatKey, ...rebuild });

      report.messages.push({
        chatKey: item.chatKey,
        // 2026-11-19 修（第十二轮 P3）：磁盘兜底重建的水位写失败必须计入顶层 ok，
        //   否则用户看到"导入成功"但记忆永久停更。让现有 anyFailed 汇总自然捕获。
        ok: !rebuild?.writeFailed && rebuild?.ok !== false,
        ...(rebuild?.writeFailed
          ? { error: '记忆水位重置写盘失败（磁盘满或被占用），该会话记忆可能停更' }
          : rebuild?.ok === false
            ? { error: rebuild.error || '记忆重建失败，已保留原 memory-v3 数据' }
            : {}),
        strategy,
        sourceCount: sourceState.count,
        targetCount: targetState?.count || 0,
        added: nextState.added,
        total: nextState.messages.length
      });
    } catch (error) {
      report.messages.push({ chatKey: item.chatKey, ok: false, error: String(error?.message ?? error) });
    }
  }

  // ── 2. 群友印象 ──
  if (selection.memory && scan.memory.available) {
    const memSummary = { chats: 0, added: 0, failed: 0 };
    try {
      for (const c of scan.memory.chats) {
        // ⚠️ 逐会话 try：以前整个循环共用一个 try，任何一个会话出问题
        //    （比如源那边只有旧版单文件、没有同名文件夹）都会把后面所有
        //    会话的印象一起丢掉，而报告只留一句 error。
        try {
          const safeChat = String(c.chatKey).replace(/[^a-z0-9_]/gi, '_');
          const srcChatDir = path.join(abs, 'memory', safeChat);
          const srcLegacyFile = path.join(abs, 'memory', `${safeChat}.json`);
          const dstChatDir = path.join(MEMORY_DIR, safeChat);
          // 备份目标目录里将被触碰的文件（整目录备份，简单可靠）；
          // 目标原本没有的文件在合并后补记 backup:null 动作，回滚时可删除。
          const before = new Set();
          const pushedMemActions = [];
          // 2026-11-27 BUGHUNT-U1 BUG-1：备份失败此前被 catch{ignore} 吞掉，且
          // before.add(f) 在 backupFile 之前 —— 中途失败时后续原有文件既没备份、
          // 又被补记循环当成"新建"（backup:null），回滚时会把它们全部删掉。
          // 现在备份失败直接抛出，由逐会话 catch 捕获：跳过该会话的合并，
          // 绝不在没有完整备份的情况下写用户记忆。
          if (fs.existsSync(dstChatDir)) {
            for (const f of fs.readdirSync(dstChatDir)) {
              const bk = backupFile(backupDir, path.join(dstChatDir, f));
              if (!bk.backup && !bk.absent) throw new Error(`记忆文件备份失败：${f}`);
              before.add(f);
              if (bk.backup) {
                const act = {
                  type: 'memory', chatKey: c.chatKey,
                  target: `memory/${safeChat}/${f}`, backup: bk.backup,
                  created: false
                };
                manifest.actions.push(act);
                pushedMemActions.push(act);
              }
            }
          }
          // 2026-12-13（M4 同族）：恢复清单必须先落盘，再合并/写入记忆文件。
          if (pushedMemActions.length && !flushManifest()) {
            throw new Error('回滚清单写入失败，已跳过该会话记忆导入（目标未修改）');
          }
          const r = mergeMemoryChat(srcChatDir, dstChatDir);                 // 新版：每成员文件
          const l = fs.existsSync(srcLegacyFile)                              // 旧版：每会话单文件
            ? mergeLegacyMemoryFile(srcLegacyFile, dstChatDir)
            : { members: 0, added: 0 };
          try {
            for (const f of fs.readdirSync(dstChatDir)) {
              if (!before.has(f)) {
                const act = {
                  type: 'memory', chatKey: c.chatKey,
                  target: `memory/${safeChat}/${f}`, backup: null,
                  created: true   // 导入新建：回滚时不能把导入后新增的内容当“本次导入”删掉
                };
                manifest.actions.push(act);
                pushedMemActions.push(act);
                flushManifest();
              }
            }
          } catch { /* ignore */ }
          // 2026-11-28 修（P2）：记录本次真正写进每个成员文件的印象正文，
          //   回滚时只撤销这些、保留导入后用户/机器人新加的印象。
          //   即使本次一条都没写，也要显式记成 []，让回滚知道"这个文件没被导入动过"，
          //   不要再去整份还原（那会抹掉导入后用户新写的印象）。
          const addedByFile = { ...(r.addedContents || {}), ...(l.addedContents || {}) };
          for (const act of pushedMemActions) {
            const list = addedByFile[path.basename(act.target)];
            act.importedContents = Array.isArray(list) ? list : [];
          }
          if (pushedMemActions.length && !flushManifest()) {
            // 新文件已经写进磁盘，但清单没持久化。撤销本次可识别的记忆写入：
            // 新建的删掉，原有文件用备份还原，避免“改了数据却退不回去”。
            for (const act of pushedMemActions) {
              const target = path.join(DATA_DIR, act.target);
              try {
                if (act.created) fs.rmSync(target, { force: true });
                else if (act.backup) fs.copyFileSync(path.join(backupDir, act.backup), target);
              } catch { /* 单项撤销失败保留现场，下方继续报错 */ }
            }
            throw new Error('回滚清单写入失败，已撤销本次记忆写入');
          }
          memSummary.chats += 1;
          memSummary.added += r.added + l.added;
          // 2026-11-17 修：单个印象文件写盘失败（磁盘满/占用）此前被 staticWrite 丢弃返回值
          // 掩盖，报告仍 ok:true、added 虚高。现在把失败条数计入，让报告如实反映部分失败。
          memSummary.failed += (r.failed || 0) + (l.failed || 0);
          try { hooks.memoryInvalidate?.(c.chatKey); } catch { /* ignore */ }
        } catch (error) {
          memSummary.failed += 1;
          logger.warn('[migrate]', `群友印象导入失败（${c.chatKey}）：`, error?.message ?? error);
        }
      }
      // 2026-11-28 修（P2）：只要有任何一条/一个会话写入失败就报 ok:false。
      //   旧实现只在“一条都没成功”时报失败 —— 5 个群成功、1 个群全失败时仍回
      //   “导入成功”，用户不知道那个群的记忆没进来。
      const partial = (memSummary.failed || 0) > 0;
      const noSuccessAtAll = memSummary.added === 0 && memSummary.failed > 0;
      report.memory = { ok: !partial, ...memSummary,
        ...(partial ? {
          error: noSuccessAtAll
            ? '群友印象全部写入失败（磁盘满或文件被占用），请重试'
            : `有 ${memSummary.failed} 条群友印象写入失败（磁盘满或文件被占用），其余已导入`
        } : {}) };
    } catch (error) {
      report.memory = { ok: false, error: String(error?.message ?? error) };
    }
  }

  // ── 3. 统计合并 ──
  const statSel = selection.stats || {};
  const statTargets = {
    costGuard: 'cost-guard.json',
    telemetryTotals: 'telemetry-totals.json',
    usageDaily: 'usage-daily.json',
    usageArchived: 'usage-archived-days.json',
    usageToday: 'usage-today.json'
  };
  for (const [key, fileName] of Object.entries(statTargets)) {
    if (!statSel[key]) continue;
    const srcFile = path.join(abs, fileName);
    const dstFile = path.join(DATA_DIR, fileName);
    if (!fs.existsSync(srcFile)) continue;
    try {
      const srcState = readJsonState(srcFile);
      if (!srcState.ok) {
        report.stats[key] = { ok: false, error: `源统计文件读取失败：${srcState.error}` };
        continue;
      }
      const dstState = readJsonState(dstFile);
      if (!dstState.ok) {
        // 读失败 ≠ 目标为空：继续合并会用源值覆盖目标终身累计，且丢掉 _imports 指纹。
        report.stats[key] = { ok: false, error: `目标统计文件读取失败，已跳过以免覆盖：${dstState.error}` };
        continue;
      }
      const srcObj = srcState.value;
      const dstObj = dstState.value;
      if (!srcObj) {
        report.stats[key] = { ok: true, skipped: true, reason: '源文件为空或结构不是对象' };
        continue;
      }
      const bk = backupFile(backupDir, dstFile);
      const statAction = { type: 'stats', file: fileName, target: fileName, backup: bk.backup || null };
      manifest.actions.push(statAction);
      if (!flushManifest()) {
        report.stats[key] = { ok: false, error: '回滚清单写入失败，已跳过统计导入（目标未修改）' };
        continue;
      }
      let detail = {};
      let written = true;
      // 2026-11-26 白板审查（P2）：costGuard 与 telemetryTotals 同为「同键相加」的
      // 终身累计，但只有后者有 _imports 指纹去重。同一来源重复导入会让成本护栏
      // 各群计数与 totalPrompt 静默翻倍。这里抽出同源指纹判定，两条路径共用。
      // 2026-11-27 BUGHUNT-U1 BUG-2：指纹此前用本机解包临时路径 —— 同一 zip
      // 每次 inspect 会生成新 bundleId/新临时目录，指纹跟着变，重复导入 Statistics
      // 静默翻倍（|_imports 去重形同虚设）。改用包自身的稳定身份：bundle.json
      // 的 createdAt+appVersion+note（重新解包不变），读不到再回落路径（兼容旧测试）。
      const sourceFp = (() => {
        let identity = path.resolve(abs);
        try {
          // 2026-11-29（BACKUP-1）：路径此前错了一层 —— abs 是 dataDirOf(bundleId)
          // = <IMPORT_ROOT>/<bundleId>/data，bundle.json 解包在 <bundleId>/bundle.json，
          // 即 path.dirname(abs)/bundle.json。旧代码写 dirname(abs)/../bundle.json
          // = <IMPORT_ROOT>/bundle.json（永远不存在），指纹恒回落到随机临时路径 →
          // 同一 zip 每次 inspect 指纹都变 → 重复导入统计反复翻倍。
          const bundleJson = path.join(path.dirname(abs), 'bundle.json');
          if (fs.existsSync(bundleJson)) {
            const bj = JSON.parse(fs.readFileSync(bundleJson, 'utf8'));
            if (bj?.createdAt) {
              identity = `bundle:${bj.createdAt}|${bj.appVersion || ''}|${String(bj.note || '').slice(0, 200)}`;
            }
          }
        } catch { /* 读不到就用路径兜底（兼容直接调 applyImport 的老调用方） */ }
        return createHash('sha256').update(process.platform === 'win32' && !identity.startsWith('bundle:') ? identity.toLowerCase() : identity)
          .digest('hex').slice(0, 16);
      })();
      if (key === 'costGuard') {
        const fp = `src:${sourceFp}`;
        if (dstObj && dstObj._imports && dstObj._imports[fp]) {
          // 这条动作没有产生任何写入，从回滚清单里撤掉
          if (manifest.actions[manifest.actions.length - 1]?.target === fileName) manifest.actions.pop();
          report.stats[key] = { ok: true, skippedDuplicate: true };
          continue;
        }
        const merged = mergeCostGuard(srcObj, dstObj);
        merged._imports = { ...(dstObj?._imports || {}), [fp]: Date.now() };
        written = atomicWrite(dstFile, merged);
        detail = { dedupeKey: fp };
        // 2026-12-13（M5）：记录这次导入真正加进去的增量。回滚时从当前文件里
        // 减掉它（并去掉指纹），而不是整份还原备份 —— 否则导入后新增的用量丢失。
        statAction.addMode = 'add';
        statAction.dedupeKey = fp;
        statAction.imported = {
          chats: { ...(srcObj?.chats || {}) },
          totalPrompt: Object.values(srcObj?.chats || {}).reduce((n, v) => n + (Number(v) || 0), 0)
        };
      } else if (key === 'telemetryTotals') {
        // ⚠️ 2026-11-18 修（P1）：telemetry-totals 是"同键相加"的终身累计，同一个来源
        //   导入两次会永久翻倍（还会被匿名上报出去，且与真实值无法区分）。
        // ⚠️ 2026-11-25 修（审计 #15）：原指纹 `${basename}|calls|totalTokens` 把源快照
        //   的数值也算进身份；同一源实例跑一阵后数值变了，指纹就对不上，上次已并入的
        //   整份会再相加一次，统计虚高。现在指纹只记来源身份：完整源路径的 sha256
        //   （不同目录下同名 data 不会误判同源；同一路径反复导入则始终命中去重）。
        // 2026-11-25 复审补：Windows 文件系统大小写不敏感，同一路径不同大小写写法
        // 应视为同源（与 scanSource 的归一化口径一致）；Linux 保持大小写敏感。
        const fp = `src:${sourceFp}`;
        if (dstObj && dstObj._imports && dstObj._imports[fp]) {
          // 这条动作没有产生任何写入，从回滚清单里撤掉
          if (manifest.actions[manifest.actions.length - 1]?.target === fileName) manifest.actions.pop();
          report.stats[key] = { ok: true, skippedDuplicate: true };
          continue;
        }
        const merged = mergeTelemetryTotals(srcObj, dstObj);
        merged._imports = { ...(dstObj?._imports || {}), [fp]: Date.now() };
        written = atomicWrite(dstFile, merged);
        detail = { dedupeKey: fp };
        // 2026-12-13（M5）：记录本次导入的累计增量，回滚时只减这部分。
        const importedNumeric = {};
        for (const [k, v] of Object.entries(srcObj || {})) {
          if (k !== 'toolCounts' && typeof v === 'number') importedNumeric[k] = v;
        }
        statAction.addMode = 'add';
        statAction.dedupeKey = fp;
        statAction.imported = {
          numeric: importedNumeric,
          toolCounts: { ...(srcObj?.toolCounts && typeof srcObj.toolCounts === 'object' ? srcObj.toolCounts : {}) }
        };
      } else if (key === 'usageDaily') {
        const r = mergeUsageDaily(srcObj, dstObj);
        written = atomicWrite(dstFile, r.out);
        detail = { filled: r.filled, skipped: r.skipped };
      } else if (key === 'usageArchived') {
        // 归档用量（跨零点结算）：按天补缺，目标已有的天保持不动，避免同一天两台机器相加翻倍。
        const out = {
          version: 1,
          days: { ...(dstObj?.days && typeof dstObj.days === 'object' ? dstObj.days : {}) },
          lastFp: { ...(dstObj?.lastFp && typeof dstObj.lastFp === 'object' ? dstObj.lastFp : {}) }
        };
        let filled = 0;
        for (const [day, v] of Object.entries(srcObj?.days && typeof srcObj.days === 'object' ? srcObj.days : {})) {
          if (!out.days[day]) { out.days[day] = v; filled += 1; }
        }
        for (const [day, fp] of Object.entries(srcObj?.lastFp && typeof srcObj.lastFp === 'object' ? srcObj.lastFp : {})) {
          if (!out.lastFp[day]) out.lastFp[day] = fp;
        }
        written = atomicWrite(dstFile, out);
        detail = { filled };
      } else if (key === 'usageToday') {
        // 今日用量只补缺：目标已有同日或更新的数据就完全不碰（它是正在累计的活数据）。
        const srcDay = String(srcObj?.dayKey || '');
        const dstDay = String(dstObj?.dayKey || '');
        if (dstDay && dstDay >= srcDay) {
          if (manifest.actions[manifest.actions.length - 1]?.target === fileName) manifest.actions.pop();
          report.stats[key] = { ok: true, skipped: true, reason: `目标已有更新或同日的今日用量（${dstDay}）` };
          continue;
        }
        written = atomicWrite(dstFile, srcObj || {});
        detail = { dayKey: srcDay };
      }
      if (!written) {
        report.stats[key] = { ok: false, error: '落盘失败（磁盘满或文件被占用）', ...detail };
        continue;
      }
      report.stats[key] = { ok: true, ...detail };
    } catch (error) {
      report.stats[key] = { ok: false, error: String(error?.message ?? error) };
    }
  }

  // ── 4. 落 manifest ──
  flushManifest();
  // 2026-11-17 修：report.ok 原来初始化 true 后再不更新 —— 子项失败（存档落盘失败 /
  // 印象写盘失败 / 统计写失败）全被吞掉，顶层始终 200，前端照常显示"✅ 导入成功"，
  // 用户以为迁移完成，实际数据丢了。这里按所有子项汇总，任一明确失败即 ok:false，
  // 路由层据此回 HTTP 400（见 src/routes/bundle.js）。
  // 2026-11-23：manifest 写失败也必须计入 —— 否则回滚只能按残缺动作清单进行。
  const anyFailed =
    report.messages.some((m) => m.ok === false)
    || Object.values(report.stats).some((s) => s && s.ok === false)
    || (report.memory && report.memory.ok === false)
    || manifestWriteFailed;
  report.ok = !anyFailed;
  if (manifestWriteFailed) {
    report.error = '回滚清单写入失败（磁盘满或被占用）：数据可能已部分写入，但无法保证完整回滚';
  }
  logger.info('[migrate]', `导入完成：backup=${backupId}，messages=${report.messages.filter((m) => m.ok).length}，memory=${report.memory?.added ?? 0}，ok=${report.ok}`);
  // 2026-11-26 外部审查（P3）：导入备份只保留最近 10 份。
  pruneImportBackups(10);
  return report;
}

// ── 回滚 ─────────────────────────────────────────────────────────────────

/**
 * 回滚一次导入：按 manifest 把备份文件复制回原位。
 * 新增文件（backup=null）直接删除。回滚后同样触发失效与重建：
 * messages 走 ChatStore 失效 + memory-v2 重建；memory 走 MemoryStore 失效
 * （不失效的话，内存里的合并结果会在下次写记忆时把回滚内容覆盖回去）。
 */
export async function rollbackImport(backupId, hooks = {}) {
  return withImportGate(() => rollbackImportInner(backupId, hooks));
}

/**
 * 2026-11-25 修（P1）：回滚时"以备份为底，保留备份点之后真实产生的新消息"。
 * 直接把备份整份盖回去会抹掉导入后该会话继续收发的消息。
 * 关键：当前文件里"备份没有的消息"有两种——① 本次导入带进来的（importedMids，
 * 要剔除）、② 导入后真实新收到的（保留）。必须靠 importedMids 区分，
 * 否则会把导入内容当新消息留下（回滚后条数反而变多，实测 4≠1）。
 * @returns {{raw: object, keptPost: number}|null} 解析失败返回 null
 */
function mergePostBackupMessages(backupRaw, currentRaw, importedMids = []) {
  const base = backupRaw && Array.isArray(backupRaw.messages)
    ? backupRaw.messages.filter((m) => m && typeof m === 'object')
    : [];
  const current = currentRaw && Array.isArray(currentRaw.messages)
    ? currentRaw.messages.filter((m) => m && typeof m === 'object')
    : [];
  const imported = new Set(Array.isArray(importedMids) ? importedMids : []);
  const seen = new Set(base.map(msgDedupeKey));
  const kept = [];
  for (const m of current) {
    const k = msgDedupeKey(m);
    if (seen.has(k)) continue;
    seen.add(k);
    // 导入带进来的消息 → 回滚要剔除；其余才是导入后真实新消息 → 保留。
    // 老 manifest 无 importedMids 时 imported 为空，保守全留（不误删真实消息）。
    if (imported.has(k)) continue;
    kept.push(m);
  }
  const merged = base.concat(kept);
  merged.sort((a, b) => normTs(a.ts) - normTs(b.ts));
  const raw = { ...(backupRaw && typeof backupRaw === 'object' ? backupRaw : {}) };
  raw.messages = merged;
  // nextLocalId 取备份与当前的最大值 + 1 的候选，确保后续分配不与已有消息冲突。
  // ⚠️ 2026-11-26 终审（P3）：只能用本地自增字段（localId/id）推断。`mid` 是 QQ
  //   服务器消息 id（十位量级），当成本地 id 会把 nextLocalId 抬到十亿级，
  //   后续新消息的 id 从 mid+1 开始，前端/排序/统计都按“id 很大”处理。
  let maxId = Math.max(Number(raw.nextLocalId) || 0, Number(currentRaw?.nextLocalId) || 0);
  for (const m of merged) {
    for (const k of ['localId', 'id']) {
      const v = Number(m?.[k]);
      if (Number.isSafeInteger(v) && v > maxId && String(m?.[k]).length < 16) maxId = v;
    }
  }
  // 2026-12-13（M1）：旧版覆盖导入可能让"备份里已有的 id"被导入后新消息复用。
  // 回滚合并时给冲突的 kept 项重新分配 id，否则 UI 按 id 删除会一次删掉两条。
  const occupied = new Set(base.map((m) => Number(m.id ?? m.localId)));
  for (const m of kept) {
    const id = Number(m.id ?? m.localId);
    if (!Number.isSafeInteger(id) || id < 1 || occupied.has(id)) {
      if (!Number.isSafeInteger(maxId + 1)) throw new Error('本地消息编号超出范围');
      m.id = ++maxId;
      if (m.localId != null) m.localId = m.id;
    }
    occupied.add(Number(m.id ?? m.localId));
  }
  raw.nextLocalId = Number.isSafeInteger(maxId + 1) && maxId + 1 > 0 ? maxId + 1 : 1;
  return { raw, keptPost: kept.length };
}

async function rollbackImportInner(backupId, hooks = {}) {
  const id = String(backupId || '').trim();
  // ⚠️ 2026-11-18 修（P2）：备份 id 必须是 listBackups 认可的那种格式。
  //   原来直接 path.join(BACKUP_ROOT, id)，`../../x` 能逃出 import-backups，
  //   再按逃逸目录里的 manifest 去 copyFileSync / rmSync（以 DATA_DIR 为根）。
  if (!/^\d{4}-\d{2}-\d{2}_\d{6}-\d{3}$/.test(id)) {
    return { ok: false, error: `备份 id 格式非法：${id}` };
  }
  const dir = path.join(BACKUP_ROOT, id);
  const manifest = readJson(path.join(dir, 'manifest.json'), null);
  if (!manifest || !Array.isArray(manifest.actions)) {
    return { ok: false, error: `备份不存在或缺少 manifest：${id}` };
  }
  // ⚠️ 两类会话要分开失效（2026-10-06 修）：
  //   messages 改动 → ChatStore 内存 + memory-v2 长时索引（后者要重建）；
  //   群友印象改动 → MemoryStore 内存（与 memory-v2 无关，不需要重建）。
  //   以前只收 messages 类型：**只勾了"群友印象"的导入回滚后，MemoryStore 缓存
  //   还留着合并后的状态，下一次写记忆（append/整理）就把回滚内容原样写回磁盘**
  //   —— 回滚看起来成功、实际被内存缓存悄悄撤销。routes 早就把这个钩子传进来了，
  //   是这里一直没调用。
  const msgChats = new Set();
  const memChats = new Set();
  let restored = 0, removed = 0, failed = 0;

  for (const a of manifest.actions) {
    try {
      const target = path.join(DATA_DIR, a.target);
      // 2026-11-18 修（P2）：manifest 里的 target 也必须落在 DATA_DIR 内 ——
      // 否则一份被构造过的 manifest 能让回滚删掉数据目录之外的文件。
      const relTarget = path.relative(DATA_DIR, target);
      if (!relTarget || relTarget.startsWith('..') || path.isAbsolute(relTarget)) { failed += 1; continue; }
      // 2026-12-13（M5）：累计统计（costGuard / telemetryTotals）导入是"同键相加"。
      // 回滚只减掉这次导入的增量并去掉指纹，保留导入后新增的用量；不能整份还原
      // 备份，否则 10 + 导入 20 + 新增 5 → 回滚成 10（应为 15）。
      if (a.type === 'stats' && a.addMode === 'add' && a.imported) {
        if (!a.dedupeKey || !fs.existsSync(target)) continue;
        try {
          const cur = JSON.parse(fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, ''));
          if (!cur || typeof cur !== 'object' || Array.isArray(cur)) { failed += 1; continue; }
          // 指纹不在 = 已经回滚过或被外部改过，避免重复扣减。
          if (!cur._imports || !Object.prototype.hasOwnProperty.call(cur._imports, a.dedupeKey)) continue;
          if (a.file === 'cost-guard.json') {
            const chats = { ...(cur.chats || {}) };
            for (const [k, v] of Object.entries(a.imported.chats || {})) {
              const left = Math.max(0, (Number(chats[k]) || 0) - (Number(v) || 0));
              if (left > 0) chats[k] = left; else delete chats[k];
            }
            cur.chats = chats;
            cur.totalPrompt = Object.values(chats).reduce((n, v) => n + (Number(v) || 0), 0);
          } else {
            for (const [k, v] of Object.entries(a.imported.numeric || {})) {
              cur[k] = Math.max(0, (Number(cur[k]) || 0) - (Number(v) || 0));
            }
            const tc = { ...(cur.toolCounts || {}) };
            for (const [k, v] of Object.entries(a.imported.toolCounts || {})) {
              const left = Math.max(0, (Number(tc[k]) || 0) - (Number(v) || 0));
              if (left > 0) tc[k] = left; else delete tc[k];
            }
            cur.toolCounts = tc;
          }
          const imports = { ...(cur._imports || {}) };
          delete imports[a.dedupeKey];
          if (Object.keys(imports).length) cur._imports = imports; else delete cur._imports;
          if (!atomicWrite(target, cur)) { failed += 1; continue; }
          restored += 1;
        } catch {
          failed += 1;
        }
        continue;
      }
      if (a.backup) {
        const src = path.join(dir, a.backup);
        const relSrc = path.relative(dir, src);
        if (!relSrc || relSrc.startsWith('..') || path.isAbsolute(relSrc)) { failed += 1; continue; }
        if (!fs.existsSync(src)) { failed += 1; continue; }
        // 2026-11-25 修（P1）：回滚前先把在途尾随消息落盘，否则内存里刚收到的消息
        // 既不在备份快照、也会随 invalidate 丢失。flush 明确失败则中止该会话回滚。
        if (a.type === 'messages' && a.chatKey && hooks.storeFlush?.(a.chatKey) === false) {
          failed += 1;
          continue;
        }
        // 2026-11-25 修（P1）：new 格式 manifest（带 importedMids）的 messages 不能
        // 整份还原——按 mid 合并保留备份点之后真实产生的新消息。
        // ⚠️ 老 manifest（本轮之前创建，无 importedMids 字段）必须走原来的整份还原：
        //    否则会把导入消息全当"真实新消息"留下，回滚等于什么都没撤。
        // 其它类型（memory/stats 等）仍按原样整份还原。
        // 2026-11-28 修（P2）：记忆导入是"合并"而不是覆盖，回滚整份还原会把导入后
        //   用户/机器人新写的印象一起抹掉。带 importedContents 的新清单只剔除本次
        //   导入的那些正文，其余（历史 + 导入后新增）保留。老清单无该字段仍整份还原。
        //   importedContents 为空数组 = 这次导入没动这个文件，回滚也不该动它。
        const memUntouched = a.type === 'memory' && Array.isArray(a.importedContents) && a.importedContents.length === 0;
        let buf;
        if (!memUntouched && a.type === 'memory' && Array.isArray(a.importedContents)
            && fs.existsSync(target)) {
          try {
            const cur = JSON.parse(fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, ''));
            if (cur && Array.isArray(cur.impressions)) {
              const drop = new Set(a.importedContents.map(String));
              const kept = cur.impressions.filter((e) => !drop.has(String(e?.content ?? '')));
              buf = Buffer.from(JSON.stringify({ ...cur, impressions: kept }, null, 2), 'utf8');
            }
          } catch (error) {
            // 2026-12-13（M3）：当前文件暂时读不出来时，旧实现会退回整份备份，
            // 把导入后新写的印象一起覆盖掉。保留现场，报失败并允许重试。
            failed += 1;
            logger.warn('[migrate]', `回滚记忆 ${a.chatKey || ''} 读取失败，已保留原文件待重试：${error?.code || error?.message || error}`);
            continue;
          }
          if (!buf) {
            failed += 1;
            logger.warn('[migrate]', `回滚记忆 ${a.chatKey || ''} 未生成可写结果，已保留原文件待重试`);
            continue;
          }
        }
        if (!memUntouched && !buf && a.type === 'messages' && Array.isArray(a.importedMids) && fs.existsSync(target)) {
          let backupRaw = null, currentRaw = null;
          // 2026-12-13（M2）：备份/当前任一读取失败都不能退回"整份备份覆盖"——
          // 那会把导入后真实收到的新消息一起抹掉。保留现场、记 failed，允许重试。
          try {
            backupRaw = JSON.parse(fs.readFileSync(src, 'utf8').replace(/^\uFEFF/, ''));
          } catch (error) {
            failed += 1;
            logger.warn('[migrate]', `回滚消息 ${a.chatKey || ''} 备份读取失败，已保留原文件待重试：${error?.code || error?.message || error}`);
            continue;
          }
          try {
            currentRaw = JSON.parse(fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, ''));
          } catch (error) {
            failed += 1;
            logger.warn('[migrate]', `回滚消息 ${a.chatKey || ''} 当前文件读取失败，已保留原文件待重试：${error?.code || error?.message || error}`);
            continue;
          }
          if (!Array.isArray(backupRaw?.messages) || !Array.isArray(currentRaw?.messages)) {
            failed += 1;
            logger.warn('[migrate]', `回滚消息 ${a.chatKey || ''} 结构无效，已保留原文件待重试`);
            continue;
          }
          const merged = mergePostBackupMessages(backupRaw, currentRaw, a.importedMids);
          buf = Buffer.from(JSON.stringify(merged.raw, null, 2), 'utf8');
        } else if (!memUntouched && !buf) {
          buf = fs.readFileSync(src);
        }
        // 2026-11-18 修（P2）：回滚也走"临时文件 + rename"，与模块头"所有写盘都原子"一致。
        //   原来直接 copyFileSync 覆盖真实文件，断电/被杀会留下半截 JSON。
        if (!memUntouched) {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          {
            const tmp = `${target}.${process.pid}.tmp`;
            fs.writeFileSync(tmp, buf);
            fs.renameSync(tmp, target);
          }
          restored += 1;
        }
      } else {
        if (fs.existsSync(target)) {
          // 2026-11-25 修（P1）：目标原本不存在（import 新建）的会话，回滚时若导入后
          // 已产生真实消息，不能整文件删掉——保留仅含这些新消息的存档。
          // 2026-11-25 修（P1）：new 格式（带 importedMids）剔除导入消息、保留真实
          // 新消息；老 manifest 无该字段 → 走原行为直接删除（否则回滚什么都没撤）。
          if (a.type === 'messages' && a.chatKey && Array.isArray(a.importedMids)) {
            try {
              if (hooks.storeFlush?.(a.chatKey) === false) { failed += 1; continue; }
              const cur = JSON.parse(fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, ''));
              const all = Array.isArray(cur?.messages) ? cur.messages : [];
              // 导入时记录的消息键：这些是回滚要剔除的；其余是导入后真实产生的新消息。
              const imported = new Set(a.importedMids);
              const post = all.filter((m) => !imported.has(msgDedupeKey(m)));
              if (post.length > 0) {
                const tmp = `${target}.${process.pid}.tmp`;
                fs.writeFileSync(tmp, JSON.stringify({ ...cur, messages: post }, null, 2), 'utf8');
                fs.renameSync(tmp, target);
                // 不 removed++：文件保留，仍要失效重建
              } else {
                fs.rmSync(target, { force: true });
                removed += 1;
              }
            } catch (error) {
              // 2026-11-25 修（P1）：旧实现 catch 里直接 rmSync 删文件 —— 但 catch
              // 覆盖的是"读取+解析+过滤+写回"整段，瞬时文件占用（Windows EPERM/
              // EBUSY，杀软/网盘独占）或临时 JSON 损坏都会走到这里。此时删掉整个
              // 文件会抹掉导入后真实收到的新消息（不在 importedMids 里、本应保留），
              // 且回滚报告仍显示 ok。改为失败时保留文件、记 failed，让用户可重试。
              const detail = error?.code || error?.message || String(error);
              failed += 1;
              logger.warn('[migrate]', `回滚 ${a.type} ${a.chatKey || ''} 失败，已保留原文件待重试：${detail}`);
              continue;
            }
          } else if (a.type === 'memory' && a.created === true
              && Array.isArray(a.importedContents) && a.importedContents.length === 0) {
            // 导入新建、但本次没有写入任何印象正文：不能把整个文件删掉 ——
            // 导入后用户/机器人可能已经往里写了新印象，删文件会连它们一起丢。
            // 没有导入正文就没有可撤销的内容，保留原地即可。
          } else if (a.type === 'memory' && Array.isArray(a.importedContents) && a.importedContents.length) {
            // 2026-11-28 修（P2）：导入新建的成员文件也先剔除本次导入的正文，
            //   保留导入后新写的印象；全被剔空才删文件。
            try {
              const cur = JSON.parse(fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, ''));
              const drop = new Set(a.importedContents.map(String));
              const kept = (Array.isArray(cur?.impressions) ? cur.impressions : [])
                .filter((e) => !drop.has(String(e?.content ?? '')));
              if (kept.length > 0) {
                const tmp = `${target}.${process.pid}.tmp`;
                fs.writeFileSync(tmp, JSON.stringify({ ...cur, impressions: kept }, null, 2), 'utf8');
                fs.renameSync(tmp, target);
              } else {
                fs.rmSync(target, { force: true });
                removed += 1;
              }
            } catch (error) {
              const detail = error?.code || error?.message || String(error);
              failed += 1;
              logger.warn('[migrate]', `回滚 ${a.type} ${a.chatKey || ''} 失败，已保留原文件待重试：${detail}`);
              continue;
            }
          } else {
            fs.rmSync(target, { force: true });
            removed += 1;
          }
          // 群友印象按会话建目录：新建的成员文件被删空之后要把目录一起收掉，
          // 否则 MemoryStore.listChats() 会把空目录当成"这个会话有记忆"，
          // 记忆页里留下一串导入已撤回的幽灵会话（rmdir 对非空目录会失败，
          // 所以只会收掉真正空掉的那一个）。
          if (a.type === 'memory') {
            try {
              const dir = path.dirname(target);
              if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
            } catch { /* ignore */ }
          }
        }
      }
      if (a.type === 'messages' && a.chatKey) msgChats.add(a.chatKey);
      if (a.type === 'memory' && a.chatKey) memChats.add(a.chatKey);
    } catch {
      failed += 1;
    }
  }

  for (const chatKey of memChats) {
    try { hooks.memoryInvalidate?.(chatKey); } catch { /* ignore */ }
  }

  for (const chatKey of msgChats) {
    try { hooks.storeInvalidate?.(chatKey); } catch { /* ignore */ }
    let rebuild = null;
    let rebuildError = '';
    const hasRebuildHook = typeof hooks.rebuildChat === 'function';
    try {
      rebuild = hasRebuildHook ? await hooks.rebuildChat(chatKey) : null;
    } catch (error) {
      rebuildError = String(error?.message ?? error);
    }
    if (!rebuild) {
      if (!hasRebuildHook) {
        try { resetMemoryV2ForChat(chatKey); } catch { /* 无 hook 时的兜底仍尽力而为 */ }
      } else {
        // 与 applyImport 同口径：有 provider 但重建失败/未返回结果时保留 memory-v3，
        // 不用磁盘重置掩盖失败；回滚报告要体现 failed。
        failed += 1;
        logger.warn('[migrate]', `回滚后记忆重建未完成，已保留 memory-v3（${chatKey}）：${
          rebuildError || 'provider 未返回成功结果'}`);
      }
    }
  }

  const touchedChats = [...new Set([...msgChats, ...memChats])];
  logger.info('[migrate]', `回滚 ${id}：恢复 ${restored}，删除 ${removed}，失败 ${failed}`);
  return { ok: failed === 0, backupId: id, restored, removed, failed, touchedChats };
}

export const migrateAdmin = {
  scanSource,
  applyImport,
  rollbackImport,
  listBackups,
  resetMemoryV2ForChat
};
