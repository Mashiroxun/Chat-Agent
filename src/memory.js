// 群友印象记忆：每个会话一个文件夹，每个群友一个以 QQ 号命名的 JSON 文件。
// 目录结构：
//   data/memory/group_<群号>/<QQ>.json
//   data/memory/private_<QQ>/<QQ>.json
// 每个成员文件：{ userId, name, impressions: [{ content, createdAt }], updatedAt, lastConsolidatedAt }
// 旧版单文件 data/memory/group_<群号>.json 会在首次访问时自动迁移。
import fs from 'node:fs';
import path from 'node:path';
import { memberFileName, legacyMemberFileName, hashedMemberFileName } from './member-filename.js';
import { DATA_DIR, getConfig, updateConfig, getLastConfigPersist } from './config.js';
import { logger } from './logger.js';
import { atomicWriteJson } from './atomic-write.js';
import { invalidateStickyMemory } from './memory-prompt-cache.js';
import { expiredSince } from './elapsed.js';
import { safeSlice } from './util.js';

const MEMORY_DIR = path.join(DATA_DIR, 'memory');

function chatDirName(chatKey) {
  return String(chatKey).replace(/[^a-z0-9_]/gi, '_');
}

function legacyFile(chatKey) {
  return path.join(MEMORY_DIR, `${chatDirName(chatKey)}.json`);
}

function chatDir(chatKey) {
  return path.join(MEMORY_DIR, chatDirName(chatKey));
}

function metaFile(chatKey) {
  return path.join(chatDir(chatKey), '_meta.json');
}

/** 文件里记录的身份是否就是这次要写的人（用于判断旧文件能否继续复用）。 */
function ownsMemberFile(raw, userId, name = '') {
  if (!raw || typeof raw !== 'object') return false;
  const id = String(userId ?? '').trim();
  if (id) return String(raw.userId ?? '') === id;
  const stored = String(raw.name ?? '').trim();
  // 老文件可能没写 name：没有证据时按"可能是它"处理，避免升级后整份记忆消失。
  return !stored || stored === String(name ?? '').trim();
}

/**
 * 解析成员文件路径：优先新文件名；旧文件存在且身份匹配时继续用旧文件（不迁移、
 * 不丢历史）；新文件名已被别人占用时退回带哈希的备用名。
 */
function memberFile(chatKey, userId, name = '') {
  const dir = chatDir(chatKey);
  const id = String(userId ?? '').trim();
  // 数字 QQ 号本身唯一，文件名就是 `<QQ>.json`，不存在碰撞 —— 直接返回，
  // 不额外读文件（读失败守卫/测试的读次数都依赖这一点）。
  if (/^\d+$/.test(id)) return path.join(dir, `${id}.json`);
  const primary = path.join(dir, memberFileName(userId, name));
  const legacy = path.join(dir, legacyMemberFileName(userId, name));
  const hashed = path.join(dir, hashedMemberFileName(userId, name));
  // 'yes' 属于本人 / 'no' 属于别人（碰撞）/ 'unknown' 读取失败 / 'missing' 不存在。
  // 读取失败按"可能是本人"处理：宁可继续用旧文件，也不要因为一次 EBUSY 把同一个
  // 人拆成两份记忆。
  const ownership = (file) => {
    const r = readJsonStrict(file);
    if (r.missing) return 'missing';
    if (!r.ok) return 'unknown';
    return ownsMemberFile(r.value, userId, name) ? 'yes' : 'no';
  };
  const primaryState = ownership(primary);
  if (primaryState === 'yes' || primaryState === 'unknown') return primary;
  const legacyState = legacy === primary ? primaryState : ownership(legacy);
  if (primaryState === 'missing' && (legacyState === 'yes' || legacyState === 'unknown')) return legacy;
  const hashedState = (hashed === primary || hashed === legacy) ? primaryState : ownership(hashed);
  if (hashedState === 'yes' || hashedState === 'unknown') return hashed;
  if (primaryState === 'missing' && legacyState === 'missing' && hashedState === 'missing') return primary;
  return hashed;
}

function readJson(file, fallback) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

// 2026-11-18 修（P1）：读不出来 ≠ 没有。
//   readJson 的 `catch → fallback` 对"文件不存在"是正确语义，但对 EBUSY/EPERM/EACCES
//   和解析失败是错的：调用方会拿到 impressions: []，随后 #appendRaw 用这条新印象
//   整份覆盖 —— 该群友此前所有印象消失，无日志、无备份。
//   原先把读失败状态挂在成员对象的 Symbol 上，但任何浅拷贝/展开/序列化都会丢掉 Symbol，
//   保护可被绕过。改用「按规范化文件路径的 Set」记录读失败，writeJson 写前查路径，
//   与对象生命周期解耦，拷贝/重建都不会丢。
const MEMBER_READ_ERROR = Symbol('memberReadError'); // 仅用于错误信息展示，不再是保护依据
// 2026-11-29（SILENT-5 S2）：值改为 {reason, at}，用于 15 秒后探测自愈
const READ_FAILED_FILES = new Map(); // 规范化路径 -> { reason, at }
const normalizePath = (p) => String(path.resolve(p));

/** 读取并区分三种结果：ok / 文件不存在 / 读不出来。 */
function readJsonStrict(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const parsed = JSON.parse(text);
    return { ok: true, value: parsed && typeof parsed === 'object' ? parsed : null };
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, value: null, missing: true };
    return { ok: false, value: null, error: `${error?.code || error?.name || '读取失败'}：${error?.message ?? error}` };
  }
}

// 2026-11-27 修（P1）：加 force 参数。读失败自愈路径（append 的二次写）必须先
// 绕过这道闸、否则标记永不解除、该成员在本进程内永久只读（详见 append 处注释）。
// force 只在"已重读磁盘并把旧印象合并进来"之后使用，不会抹掉既有印象。
function writeJson(file, value, force = false) {
  // 读取失败的成员文件禁止回写：那正好会把已有印象抹成空。
  // 按路径判定而非对象上的 Symbol —— 对象被展开/序列化后 Symbol 会丢失，
  // 但目标文件路径不变，保护始终生效。
  const failedPath = normalizePath(file);
  const failedReason = READ_FAILED_FILES.get(failedPath);
  if (!force && failedReason !== undefined) {
    // 2026-11-29（SILENT-5 S2）：读到一半失败的标记此前只有 #appendRaw 的二次重读会解除，
    //   整理/合并/删除的写回被永久拒绝、界面又没有任何提示（该群友印象到重启前都不落盘）。
    //   改为 15 秒探测：过期后重读一次，读得出来就解除并放行；仍读不出才继续拒绝并续期。
    const at = Number(failedReason?.at) || 0;
    // 2026-11-29（时钟回拨）：裸减法在 at 落到未来（NTP 回校 / 用户改表）时恒为负，
    //   探测永远不会执行 —— 该群友的印象到重启前都写不进去。expiredSince 把未来
    //   时间戳判为已过期（fail-open），与 elapsed.js 的统一口径一致。
    if (expiredSince(at, 15000)) {
      const probe = readJsonStrict(file);
      if (probe.ok || probe.missing) {
        READ_FAILED_FILES.delete(failedPath);
      } else {
        READ_FAILED_FILES.set(failedPath, { reason: probe.error, at: Date.now() });
        logger.error('memory', `成员记忆 ${file} 仍读取失败（${probe.error}），已拒绝写入以避免覆盖既有印象。`);
        return false;
      }
    } else {
      logger.error('memory', `成员记忆 ${file} 此前读取失败（${failedReason?.reason ?? failedReason}），已拒绝写入以避免覆盖既有印象。`);
      return false;
    }
  }
  // 2026-11-23 修（P2）：这里原先是手写 tmp+rename，没有 Windows 上的
  //   EPERM/EBUSY 退避，失败直接抛异常；调用点 #mergeNameDuplicates 不在
  //   try 内，一次瞬时占用会让整条记忆读取/提示词构建链路失败。统一走
  //   atomicWriteJson（退避 + 失败清理 tmp + 返回 false 不抛）。
  return atomicWriteJson(file, value, 1) !== false;
}

/**
 * 2026-11-24：void 写入口的统一包装 —— writeJson 返回 false 时至少留痕，
 *   不再"写失败却一声不吭"（内存缓存与磁盘不一致、重启后改动消失）。
 *   有返回值的管理端入口不用它，而是直接返回 ok:false 给调用方。
 */
function writeJsonWarn(file, value, what = '记忆') {
  if (!writeJson(file, value)) {
    console.warn(`[memory] ${what}写入失败（文件不可写或未变更），磁盘未更新：${file}`);
    return false;
  }
  return true;
}

/**
 * 由「已读出的成员文件内容」构造内存成员对象。
 *
 * 2026-12-05（NEW-P2-001）：扫描循环原先用 loadMember() 二次解析路径取值，
 *   会把旧名文件的内容替换成 primary 的内容。这里直接用扫到的那份内容，
 *   保证"看到的就是这个文件的字节"。
 */
/**
 * 2026-12-05（NEW-P2-001 收尾）：canonical 写成功后，删掉同身份的旧名副本。
 *
 * 为什么必须做：扫描会把旧名文件的内容并进 canonical 成员（视图正确），但删除/整理
 *   只写回 canonical —— 旧名文件还留着那些印象，下次扫描又被并回来，表现为
 *   "删掉的印象重启后又出现"。
 *
 * 安全边界（宁可不删，也不能误删别人的文件）：只删**身份可确认**的副本 ——
 *   文件里没有 QQ 号、且 name 与本次名字逐字相同。
 *   `a b` 与 `a_b` 这类"清洗后同名"的不同人，旧名路径可能恰好相同，必须靠这条挡住。
 */
function dropLegacyCopy(chatKey, name, canonicalFile, { requireSupersetOf = null } = {}) {
  const nm = String(name || '').trim();
  if (!nm) return false;
  let legacy;
  try { legacy = path.join(chatDir(chatKey), legacyMemberFileName('', nm)); } catch { return false; }
  try {
    if (path.resolve(legacy) === path.resolve(canonicalFile)) return false;
    const raw = JSON.parse(fs.readFileSync(legacy, 'utf8').replace(/^\uFEFF/, ''));
    if (String(raw?.userId ?? '').trim()) return false;          // 有 QQ 号：不是这个人的无号副本
    if (String(raw?.name ?? '').trim() !== nm) return false;     // 同名不同人：绝不删
    // 追加路径额外要求"刚写的内容是旧名文件的超集"：若缓存是在旧名文件出现之前建立的
    // （外部写入且没走 invalidate），旧名里可能有本次没合并进来的印象 —— 那时删它等于丢数据。
    // 删除/整理路径不要求超集，因为"丢掉那些印象"本来就是本次的意图。
    if (requireSupersetOf) {
      const have = new Set((requireSupersetOf.impressions || []).map((e) => String(e?.content ?? '')));
      const missing = (Array.isArray(raw?.impressions) ? raw.impressions : [])
        .map((e) => String(e?.content ?? '')).filter((c) => c && !have.has(c));
      if (missing.length) {
        logger.warn('memory', `旧名文件里有 ${missing.length} 条本次未合并的印象，暂不删除：${path.basename(legacy)}`);
        return false;
      }
    }
    fs.rmSync(legacy, { force: true });
    logger.info('memory', `已清理旧名成员文件：${path.basename(legacy)}（内容已写入 ${path.basename(canonicalFile)}）`);
    return true;
  } catch { return false; }   // 不存在 / 读不出 / 删不掉：保持原样，下次再试
}

/**
 * 2026-12-05 修（第十三轮 D-2，P2）：删掉某个"无 QQ 号身份"（按名字）的**全部候选文件名**。
 *
 * 为什么需要它：内容合并进 canonical 之后，只删 `memberFile(chatKey,'',nm)` 是不够的 ——
 *   那个函数按"哪个文件存在"解析：旧名文件 `_n_xxx.json` 与哈希名
 *   `_n_xxx_<hash>.json` 并存时它返回哈希名，于是旧名文件留守，每次启动又被并回来
 *   （表现为"删掉的印象重启后复活"）。这里把三种候选名（legacy / 新版 / 哈希）逐个
 *   去重后都处理掉。
 *
 * 安全边界（宁可不删，也不能误删别人的文件）：
 *   · 解析后路径等于 keepFile（目标 canonical）的跳过；
 *   · 只删文件里**没有 QQ 号**、且 name 为空或与本次名字逐字相同的；
 *   · 给了 subsetOf 时还要求"这份文件里的印象都已存在于目标成员"（与 dropLegacyCopy
 *     的超集检查同口径）—— 否则说明有本次没合进来的内容，删了就是丢数据。
 *
 * @returns {number} 实际删掉的文件数
 */
function removeNameIdentityFiles(chatKey, name, { keepFile = null, subsetOf = null, note = '' } = {}) {
  const nm = String(name || '').trim();
  if (!nm) return 0;
  let dir;
  try { dir = chatDir(chatKey); } catch { return 0; }
  const candidates = [];
  for (const nameFn of [legacyMemberFileName, memberFileName, hashedMemberFileName]) {
    try { candidates.push(path.join(dir, nameFn('', nm))); } catch { /* 名字异常：跳过这一种 */ }
  }
  const keep = keepFile ? path.resolve(keepFile) : '';
  const seen = new Set();
  let deleted = 0;
  for (const file of candidates) {
    const resolved = path.resolve(file);
    if (seen.has(resolved)) continue;          // 安全名时三种候选完全同名 → 只处理一次
    seen.add(resolved);
    if (keep && resolved === keep) continue;   // 绝不误删目标 canonical
    const r = readJsonStrict(file);
    if (r.missing) continue;                   // 本来就没有这份副本
    const raw = r.ok ? r.value : null;
    if (!raw || typeof raw !== 'object') {
      logger.warn('memory', `旧名成员文件 ${path.basename(file)} 读不出来（${r.error || '内容为空'}），本次不删（无法确认身份）`);
      continue;
    }
    if (String(raw.userId ?? '').trim()) continue;   // 有 QQ 号：不是这个人的"无号副本"
    const stored = String(raw.name ?? '').trim();
    if (stored && stored !== nm) continue;           // `a b` 与 `a_b` 清洗后同路径但不是同一人 → 绝不删
    if (subsetOf) {
      const have = new Set((subsetOf.impressions || []).map((e) => String(e?.content ?? '')));
      const missing = (Array.isArray(raw.impressions) ? raw.impressions : [])
        .map((e) => String(e?.content ?? '')).filter((c) => c && !have.has(c));
      if (missing.length) {
        logger.warn('memory', `旧名成员文件 ${path.basename(file)} 里有 ${missing.length} 条未合入目标的印象，本次不删`);
        continue;
      }
    }
    try {
      fs.rmSync(file, { force: true });
      deleted += 1;
      logger.info('memory', `已清理旧名成员文件：${path.basename(file)}${note ? `（${note}）` : ''}`);
    } catch (error) {
      logger.warn('memory', `旧名成员文件 ${path.basename(file)} 删除失败，保留待下次：${error?.code || (error?.message ?? error)}`);
    }
  }
  return deleted;
}

function memberFromRaw(raw, userId = '', name = '') {
  // impressions 是外部可改的 JSON；null/字符串条目会让
  // `target.impressions.map(e => e.content)` / `flat(e.content)` 直接抛 TypeError。
  // 读取时统一规整成 {content, createdAt}，坏条目丢弃而不是拖垮整个会话。
  const impressions = Array.isArray(raw?.impressions)
    ? raw.impressions
      .filter((e) => e && typeof e === 'object')
      .map((e) => ({
        content: String(e.content ?? ''),
        createdAt: Number(e.createdAt) || 0
      }))
      .filter((e) => e.content)
    : [];
  return {
    userId: String(raw?.userId ?? userId ?? ''),
    name: String(raw?.name ?? name ?? ''),
    impressions,
    updatedAt: Number(raw?.updatedAt) || 0,
    lastConsolidatedAt: Number(raw?.lastConsolidatedAt) || 0
  };
}

function loadMember(chatKey, userId, name = '') {
  const file = memberFile(chatKey, userId, name);
  const r = readJsonStrict(file);
  const raw = r.ok ? r.value : null;
  const member = memberFromRaw(raw, userId, name);
  if (!r.ok) {
    logger.warn('memory', `成员记忆 ${file} 读取失败（${r.error}），本次运行对该成员只读`);
    member[MEMBER_READ_ERROR] = r.error; // 兼容旧的错误信息引用
    READ_FAILED_FILES.set(normalizePath(file), { reason: r.error, at: Date.now() });
  } else {
    // 文件恢复可读后解除只读：原先登记过、现在能读到内容，允许正常回写。
    READ_FAILED_FILES.delete(normalizePath(file));
  }
  return member;
}

function loadMeta(chatKey) {
  const raw = readJson(metaFile(chatKey), null);
  return { lastConsolidatedAt: Number(raw?.lastConsolidatedAt) || 0 };
}

export class MemoryStore {
  constructor() {
    this.cache = new Map(); // chatKey -> Map(userId|_n_xx, member)
    // 正在做旧版迁移的会话。#migrateLegacy 的调用链是
    //   #migrateLegacy → #appendRaw → #ensureChat → #migrateLegacy（回到自己）
    // 没有守卫时它会无限递归，只能靠 V8 栈溢出终止（实测 20 条印象 = 138 秒同步阻塞，
    // 且栈溢出被catch 吞掉 → 迁移"看起来成功了"）。见 #migrateLegacy。
    this.migrating = new Set();
    // 某会话扫描时遇到读不出的成员：缓存仍要可用（其它成员不能被一个坏文件
    // 拖成“整会话无缓存”），但 5 秒后重扫一次，读恢复后自动补齐。
    this.scanRetryAt = new Map(); // chatKey -> Date.now()
  }

  /** 扫描所有有记忆的会话（文件夹或旧版单文件）。 */
  listChats() {
    const out = new Set();
    try {
      for (const f of fs.readdirSync(MEMORY_DIR, { withFileTypes: true })) {
        // f 是 Dirent，不是字符串；正则必须对 f.name 跑，否则永远是
        // `[object Object]`，listChats() 恒为空（记忆页所有计数为 0）。
        const name = String(f.name ?? '');
        if (f.isDirectory()) {
          const m = /^(group|private)_(\d+)$/.exec(name);
          if (m) out.add(`${m[1]}:${m[2]}`);
        } else {
          const m = /^(group|private)_(\d+)\.json$/.exec(name);
          if (m) out.add(`${m[1]}:${m[2]}`);
        }
      }
    } catch { /* 目录不存在 */ }
    return [...out];
  }

  /**
   * 失效某个会话的内存缓存（数据移植用）。
   * 磁盘上的成员文件被外部合并写入后，内存里的旧 Map 会在下次写回时
   * 反向覆盖导入内容 —— 必须先丢弃，下次访问重读磁盘。
   */
  invalidate(chatKey) {
    const k = String(chatKey);
    // BUGHUNT-V2 BUG-C4：连同 prompt 侧的 sticky 快照一起清，否则导入/回滚后
    // LLM 在 sticky TTL 内仍看到旧记忆（生产链路只调本方法，从不碰 prompt 缓存）。
    invalidateStickyMemory(k);
    this.scanRetryAt.delete(k);
    return this.cache.delete(k);
  }

  /**
   * 任何写操作后都要让 prompt 侧的 sticky 快照失效。
   * 2026-11-28 修（P2）：TTL 升到 1800s 后，只在 import/invalidate 清快照不够 ——
   * 用户删印象 / 改备注 / 记忆整理写回后，机器人最长还会引用 30 分钟的旧记忆。
   */
  #touchPromptCache(chatKey) {
    try { invalidateStickyMemory(String(chatKey)); } catch { /* 缓存失效失败不影响写入 */ }
  }

  /**
   * 旧版单文件 → 新版每成员文件。迁移后旧文件移到 backups/。
   *
   * ⚠️ 这里曾经有两个 P0（2026-10-07 审查实测复现）：
   *
   * 1) **无界递归**。调用链是本方法 → #appendRaw → #ensureChat → 本方法，
   *    且 #ensureChat 里的 `cache.has()` 根本来不及生效——递归发生在填缓存**之前**。
   *    实测 20 条印象 = 138 秒同步阻塞 + 74 次 "Maximum call stack size exceeded"。
   *    修法：`migrating` 守卫（重入直接返回，交给外层帧继续）。
   *
   * 2) **唯一备份被外层帧删掉**。原代码是
   *      if (existsSync(backup)) rmSync(backup);   // :139
   *      renameSync(legacy, backup);               // :140
   *    最深层帧先完成 rename，回溯时 1272 个外层帧各自重新进入 :139 —— backup 已存在，
   *    于是把**唯一一份备份** rmSync 掉，紧接着 :140 抛 ENOENT 被 catch 吞掉。
   *    实测终态：旧文件消失、backups/ 为空、零备份（不可逆数据丢失）。
   *    修法：备份路径带时间戳，永不复用同一路径，因此不再有"删除已有备份"这个动作。
   */
  #migrateLegacy(chatKey) {
    // 守卫：已在迁移中 → 直接返回。这一个 if 同时消灭上面两个 P0。
    if (this.migrating.has(chatKey)) return;
    const legacy = legacyFile(chatKey);
    if (!fs.existsSync(legacy)) return;
    this.migrating.add(chatKey);
    try {
      if (fs.statSync(legacy).isDirectory()) return;
      const old = readJson(legacy, null);
      if (!old) return;
      const notes = getConfig().memberNotes || {};
      const nameToQq = {};
      for (const [qq, name] of Object.entries(notes)) {
        if (name) nameToQq[String(name)] = String(qq);
      }
      const migrated = [];
      for (const e of Array.isArray(old.memberImpression) ? old.memberImpression : []) {
        if (!e?.content) continue;
        const target = String(e.target || '').trim();
        let userId = /^\d{5,15}$/.test(target) ? target : (nameToQq[target] || '');
        migrated.push({
          userId,
          name: target,
          content: safeSlice(String(e.content), 300),
          createdAt: Number(e.createdAt) || Date.now()
        });
      }
      // 旧的 activeTopic/pendingThought 直接丢弃（本版只保留群友印象）
      // 注意顺序：先全部落盘（#appendRaw），成功后才把旧文件移走。
      // 递归已由migrating 守卫掐断，所以这里的 #appendRaw 不会回头再触发迁移。
      for (const m of migrated) this.#appendRaw(chatKey, m.userId, m.name, m.content, m.createdAt);
      const backupDir = path.join(MEMORY_DIR, 'backups');
      fs.mkdirSync(backupDir, { recursive: true });
      // 备份路径带时间戳：永不复用同一路径 → 不再需要（也绝不能）先删已有备份。
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backup = path.join(backupDir, `${path.basename(legacy, '.json')}.${stamp}.json`);
      fs.renameSync(legacy, backup);
    } catch (error) {
      console.error('[memory] 旧记忆迁移失败:', error?.message ?? error);
    } finally {
      this.migrating.delete(chatKey);
    }
  }

  #ensureChat(chatKey) {
    this.#migrateLegacy(chatKey);
    if (this.cache.has(chatKey)) {
      const retryAt = this.scanRetryAt.get(chatKey);
      // 正常缓存直接复用；扫描时遇到坏成员则最多每 5 秒重扫一次（读恢复后补齐），
      // 而不是把一个坏文件变成“整个会话永远无缓存”。
      if (!retryAt || !expiredSince(retryAt, 5000)) return this.cache.get(chatKey);
      this.cache.delete(chatKey);
    }
    {
      const map = new Map();
      let scanFailed = false;
      // 2026-12-05 修（NEW-P2-001）：同一身份同时存在旧名与哈希名两份文件时，
      //   旧实现「用扫描到的文件名当键、却用 loadMember() 重新解析路径取值」——
      //   loadMember 在 primary（哈希名）存在时只读 primary，于是
      //   ① 同一人出现两条完全相同的记录；② 旧文件里的印象既不上界面也不进提示词。
      //   现在：键仍按文件（同名不同人不能合并），但**读自己扫到的这份内容**；
      //   若该文件不是该身份的 canonical（即它是旧名副本），把内容并进 canonical 条目。
      const upsert = (k, m) => {
        const prev = map.get(k);
        if (!prev) { map.set(k, m); return; }
        const seen = new Set((prev.impressions || []).map((e) => String(e?.content ?? '')));
        for (const e of (m.impressions || [])) {
          const c = String(e?.content ?? '');
          if (!c || seen.has(c)) continue;
          seen.add(c);
          prev.impressions.push(e);
        }
        prev.updatedAt = Math.max(Number(prev.updatedAt) || 0, Number(m.updatedAt) || 0);
        prev.lastConsolidatedAt = Math.max(Number(prev.lastConsolidatedAt) || 0, Number(m.lastConsolidatedAt) || 0);
        // 合并后必须按 createdAt 升序：提示词用 impressions.slice(-3) 取"最近三条"，
        // 两份文件拼接（canonical 在前、旧名在后）会让"较老的旧名印象"排在末尾，
        // 结果注入的是最老的几条、把较新的挤掉，还标成"另有 N 条较早印象未列出"。
        if (prev.impressions.length > 1) {
          prev.impressions.sort((a, b) => (Number(a?.createdAt) || 0) - (Number(b?.createdAt) || 0));
        }
      };
      try {
        for (const f of fs.readdirSync(chatDir(chatKey))) {
          if (!f.endsWith('.json') || f === '_meta.json') continue;
          // 2026-12-04（V-02）：必须区分"文件为空"与"读失败"。
          //   原实现用 readJson(..., null)，EBUSY / EACCES / 内容损坏一律返回 null，
          //   随后 `if (!raw) continue` 静默跳过 —— 该成员的印象在本进程内从提示词
          //   与记忆页一起消失，且这份"缺人"的快照被 cache.set 长期缓存，
          //   只有重启或 invalidate 才恢复。
          const scanned = path.join(chatDir(chatKey), f);
          // 用三态读取（与 loadMember/readJson 同口径：剥 BOM、区分 ENOENT）。
          // 一个坏成员只跳过自己，不再把整个会话打成“无缓存”。
          const readState = readJsonStrict(scanned);
          if (!readState.ok) {
            scanFailed = true;
            logger.warn('memory', `成员记忆 ${f} 读取失败，本次跳过该成员（其它成员继续可用，5 秒后重试）：${readState.error}`);
            continue;
          }
          if (readState.missing) continue;
          const raw = readState.value;
          if (!raw) continue;
          const uid = String(raw.userId ?? '').trim();
          if (uid) { map.set(uid, loadMember(chatKey, uid, raw.name)); continue; }
          // 无 QQ 号：先判断这份文件是不是该身份的 canonical（primary/legacy 解析结果）。
          const nm = String(raw.name ?? '').trim();
          // 读到内容了 → 此前的读失败登记必须解除（原先只有 loadMember 会清）。
          try { READ_FAILED_FILES.delete(normalizePath(scanned)); } catch { /* ignore */ }
          let canonical = scanned;
          try { canonical = memberFile(chatKey, '', nm); } catch { /* 解析失败按自身处理 */ }
          const isCanonical = path.resolve(canonical) === path.resolve(scanned);
          // 只有「名字可用 + canonical 真实存在」才按旧名副本合并：
          //   · 名字为空的老文件无法确定身份 —— 按自身文件名落键，绝不能并到
          //     `_n_unknown.json`（那会把两个人的印象合成一个）。
          //   · canonical 不存在时按自身落键，避免与 #appendRaw 的键分叉。
          //   · 合并前必须经 loadMember 读一次 canonical：它在读失败时登记只读保护。
          //     直接用旧名内容建条目会绕过这层保护 —— canonical 暂时读不出来时，
          //     后续 append 就会在没有保护的情况下把那份文件覆盖掉（印象全丢）。
          if (nm && !isCanonical && fs.existsSync(canonical)) {
            const key = `_n_${path.basename(canonical)}`;
            upsert(key, loadMember(chatKey, '', nm));
            upsert(key, memberFromRaw(raw, '', nm));
            continue;
          }
          upsert(`_n_${f}`, memberFromRaw(raw, '', nm));
        }
      } catch { /* 尚无文件夹 */ }
      this.#mergeNameDuplicates(chatKey, map);
      // 扫描成功（或只有坏成员）都缓存其它成员；坏成员用 5 秒重试窗口自愈。
      this.cache.set(chatKey, map);
      if (scanFailed) this.scanRetryAt.set(chatKey, Date.now());
      else this.scanRetryAt.delete(chatKey);
    }
    return this.cache.get(chatKey) || new Map();
  }

  /**
   * 合并"同一个人被存成两份"的历史数据。
   *
   * 背景：早期没有 QQ 号时会按名字落文件（_n_xxx.json）。后来拿到 QQ 号再次写入时，
   * 会新建 <QQ>.json，但旧的 _n_ 文件不会被清理 → 同一个人在记忆里出现两次，
   * 印象重复、整理时互相干扰，也让"印象总数"虚高。
   *
   * 规则：无 QQ 号的条目，只要有同名（且该名字对应的条目有 QQ 号），
   * 就把它的印象并入该 QQ 号条目，然后删除 _n_ 文件。
   */
  #mergeNameDuplicates(chatKey, map) {
    // 2026-11-29 BUGHUNT-Z3 BUG-3（P2）：原来同名直接取"最后写入的那个 uid"合并，
    // 群里两个"小明"时会把无号条目的印象并入错误的人（"欠我200块"记到别人头上），
    // 且删源文件无备份。改为：同名必须唯一对应一个 QQ 号才合并；对应多个就跳过。
    const nameToIds = new Map();          // 名字 → Set(uid)
    for (const m of map.values()) {
      const uid = String(m.userId || '').trim();
      const nm = String(m.name || '').trim();
      if (!uid || !nm) continue;
      if (!nameToIds.has(nm)) nameToIds.set(nm, new Set());
      nameToIds.get(nm).add(uid);
    }
    const toDelete = [];
    for (const [key, m] of map.entries()) {
      const uid = String(m.userId || '').trim();
      if (uid) continue;                       // 已有 QQ 号，不是兜底条目
      const nm = String(m.name || '').trim();
      const ids = nameToIds.get(nm);
      if (!ids || ids.size !== 1) continue;    // 无同名 / 同名多人 → 不合并
      const targetId = [...ids][0];
      const target = map.get(targetId);
      if (!target) continue;

      const seen = new Set(target.impressions.map((e) => e.content));
      let added = 0;
      for (const e of m.impressions) {
        if (seen.has(e.content)) continue;
        seen.add(e.content);
        target.impressions.push({ ...e });
        added += 1;
      }
      // 目标 canonical 路径先算出来：下面清副本时要保证绝不碰它。
      const targetFile = memberFile(chatKey, targetId, target.name);
      if (added) {
        target.impressions.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        target.updatedAt = Math.max(Number(target.updatedAt) || 0, Number(m.updatedAt) || 0);
        // 2026-11-19 修（第十二轮 P2）：writeJson 返回 false 表示目标成员正处
        //   MEMBER_READ_ERROR 读失败态、拒绝写入以防整份覆盖。原代码丢弃返回值后
        //   照删来源文件 → 来源印象永久丢失，恰好绕过该保护。写失败就保留来源文件，
        //   不删、不入 toDelete，下次重启可重试（与 #appendRaw:290 口径一致）。
        if (!writeJson(targetFile, target)) {
          logger.warn('memory', `合并重复记忆写失败，保留来源文件待重试：${nm} → ${targetId}`);
          continue;
        }
      }
      // 2026-12-05 修（第十三轮 D-2）：删除已被并入的兜底文件 —— 必须删**全部候选文件名**。
      //   旧实现只删 memberFile(chatKey,'',nm)，而它的返回值取决于"哪个文件存在"：
      //   旧名 `_n_xxx.json` 与哈希名 `_n_xxx_<hash>.json` 并存时它返回哈希名，于是
      //   旧名文件长期留存，每次启动又被并回 QQ 成员 —— 删掉的印象重启后复活
      //   （QA 复现：12345.json 里 Y 复活）。这里按 legacy/新版/哈希 三个候选名去重后
      //   全部清掉，并跳过 targetFile、要求来源内容已全部合入（added===0 时天然满足，
      //   因此"来源全是重复"也能删）。写失败已 continue，走不到这里 → 不会删任何文件。
      removeNameIdentityFiles(chatKey, nm, { keepFile: targetFile, subsetOf: target, note: `已并入 ${targetId}` });
      toDelete.push(key);
      logger.info('memory', `合并重复记忆：${nm}（无 QQ 号）→ ${targetId}，并入 ${added} 条`);
    }
    for (const k of toDelete) map.delete(k);
  }

  #appendRaw(chatKey, userId, name, content, createdAt = Date.now()) {
    const map = this.#ensureChat(chatKey);
    // 键必须跟**实际落盘文件**一致：旧文件可能仍沿用旧名（memberFile 的兼容分支），
    // 用 memberFileName() 直接拼键会在"升级后第一次写入"时与 #ensureChat 的键分叉。
    const file = memberFile(chatKey, userId, name);
    const key = userId ? String(userId) : `_n_${path.basename(file)}`;
    const member = map.get(key) || loadMember(chatKey, userId, name);
    const entry = {
      content: safeSlice(String(content ?? ''), 300),
      createdAt: Number(createdAt) || Date.now()
    };
    if (!member.impressions.some((e) => e.content === entry.content)) {
      member.impressions.push(entry);
    }
    member.userId = String(userId ?? member.userId ?? '');
    member.name = String(name || member.name || '');
    member.updatedAt = Date.now();
    if (!writeJson(file, member)) {
      // 2026-11-25 修（P2）：成员进 cache 后 append 走 map.get 分支、不再调
      // loadMember，所以"文件恢复可读后解除只读"永远到不了 —— 一次瞬时 EBUSY
      // 就让该成员此后所有新印象全丢，直到重启。写失败时重读磁盘：若已恢复，
      // 把磁盘上的旧印象与新印象合并后再写（不能直接用内存 member 覆盖，那会
      // 丢掉磁盘旧印象），成功即解除只读并更新缓存；仍读不出才如实抛错。
      const retry = readJsonStrict(file);
      if (retry.ok) {
        const disk = retry.value || {};
        // 以内存 member 为底（它可能比磁盘新：本轮刚更新过 lastConsolidatedAt 等字段），
        // 只从磁盘补回内存里没有的旧印象 —— 反过来以 disk 为底会把内存较新字段回退。
        const merged = {
          ...member,
          impressions: Array.isArray(member.impressions) ? [...member.impressions] : [],
          updatedAt: Date.now()
        };
        delete merged[MEMBER_READ_ERROR];
        for (const e of (Array.isArray(disk.impressions) ? disk.impressions : [])) {
          if (!merged.impressions.some((x) => x.content === e.content)) merged.impressions.push(e);
        }
        // 2026-11-26 复审（P1）：只读标记必须在**二次写成功后**才解除。
        // 旧位置在 writeJson 之前 —— 若第二次仍遇 EBUSY，标记已被删但没写成，
        // 下次 append 就会用内存旧 member 直接覆盖磁盘，正是本修复要防的事故。
        // 2026-11-27 修（P1 死锁）：这里必须 force=true 绕过读失败闸。merged 已
        // 从磁盘补回旧印象，不再有"抹空"风险；但不 force 的话 writeJson 会在
        // READ_FAILED_FILES 还置位时直接 return false，上面那句解除永远到不了。
        if (writeJson(file, merged, true)) {
          READ_FAILED_FILES.delete(normalizePath(file));
          delete merged[MEMBER_READ_ERROR];
          map.set(key, merged);
          if (!merged.userId) dropLegacyCopy(chatKey, merged.name, file, { requireSupersetOf: merged });
          logger.info('memory', `成员记忆 ${file} 已恢复可读并补写成功`);
          this.#touchPromptCache(chatKey);
          return entry;
        }
      }
      throw new Error(`成员记忆暂时不可写（原文件读取失败，已保留原内容）：${member[MEMBER_READ_ERROR] || '未知原因'}`);
    }
    map.set(key, member);
    if (!member.userId) dropLegacyCopy(chatKey, member.name, file, { requireSupersetOf: member });
    this.#touchPromptCache(chatKey);
    return entry;
  }

  /** 记一条对群友的印象。extra: { userId, target } */
  append(chatKey, category, content, extra = {}) {
    if (category !== 'memberImpression') return null;
    const userId = String(extra.userId ?? '').trim();
    const target = String(extra.target ?? '').trim().slice(0, 60);
    if (!userId && !target) return null;
    // 2026-11-29 BUGHUNT-Z3 BUG-2（P2）：此前没传 target 时把 userId 当名字传下去，
    // #appendRaw 里 `member.name = name || member.name` 会用 QQ 号覆盖真名，且落盘
    // 固化、之后一直保留。没有 target 就传空 —— 已有 name 保持不动，新成员显示时
    // 由调用方用 userId 兜底。
    return this.#appendRaw(chatKey, userId, target, content);
  }

  /** 所有成员的印象（扁平列表，兼容旧消费方）。 */
  query(chatKey, category = '') {
    if (category && category !== 'memberImpression') return { [category]: [] };
    const map = this.#ensureChat(chatKey);
    const memberImpression = [];
    for (const m of map.values()) {
      for (const e of m.impressions) {
        memberImpression.push({
          userId: String(m.userId || ''),
          target: String(m.name || m.userId || '某人'),
          content: e.content,
          createdAt: e.createdAt
        });
      }
    }
    memberImpression.sort((a, b) => b.createdAt - a.createdAt);
    return { memberImpression };
  }

  /** 成员级视图（记忆页签用）。 */
  members(chatKey) {
    const map = this.#ensureChat(chatKey);
    const list = [];
    for (const m of map.values()) {
      if (!m.impressions.length) continue;
      list.push({
        userId: String(m.userId || ''),
        name: String(m.name || m.userId || '某人'),
        impressions: m.impressions.map((e) => ({ ...e })),
        updatedAt: m.updatedAt,
        lastConsolidatedAt: m.lastConsolidatedAt
      });
    }
    list.sort((a, b) => b.updatedAt - a.updatedAt);
    return list;
  }

  /** 单个成员的印象（含空成员）。 */
  getMember(chatKey, userId) {
    const map = this.#ensureChat(chatKey);
    const m = map.get(String(userId)) || loadMember(chatKey, String(userId));
    return {
      userId: String(m.userId || userId || ''),
      name: String(m.name || ''),
      impressions: (m.impressions || []).map((e) => ({ ...e })),
      updatedAt: Number(m.updatedAt) || 0
    };
  }

  /** 编辑群友印象（管理端）：QQ 号由调用方提供，自动回填名字，保存备注到配置。 */
  editMemberImpression(chatKey, { userId, name = '', note = '', impressions = [] }) {
    const uid = String(userId ?? '').trim();
    if (!/^\d{1,15}$/.test(uid)) throw new Error('userId 必须是数字 QQ 号');
    const map = this.#ensureChat(chatKey);
    const old = map.get(uid) || loadMember(chatKey, uid, name);
    const finalName = String(name ?? '').trim().slice(0, 60) || String(old.name || '').trim() || uid;
    const list = Array.isArray(impressions) ? impressions : [impressions];
    const now = Date.now();
    // 2026-10-23 修复：保留每条印象原有的 createdAt。
    //   旧实现整表重建、一律写 now —— 用户改一个字保存，这个群友**所有**印象的
    //   时间戳都变成"刚刚"，而 UI 是按条显示时间的（05-memory-settings.js:351），
    //   整条时间线从此失真。现在按正文匹配沿用旧时间，只有新增的才盖 now。
    const prevAt = new Map();
    for (const e of (old.impressions || [])) {
      const c = String(e?.content ?? '');
      if (c && !prevAt.has(c)) prevAt.set(c, Number(e?.createdAt) || 0);
    }
    const allEntries = list
      .map((s) => String(s ?? '').trim())
      .filter(Boolean);
    // 2026-11-29 BUGHUNT-Z3 BUG-5（P3）：超过 20 条此前静默截断（25→20）却仍报 ok，
    // 用户以为全保存了。记录截断事实，由返回值如实告知。
    const truncated = allEntries.length > 20;
    const entries = allEntries
      .slice(0, 20)
      .map((content) => {
        const c = safeSlice(String(content ?? ''), 300);
        return { content: c, createdAt: prevAt.get(c) || now };
      });
    const member = {
      userId: uid,
      name: finalName,
      impressions: entries,
      updatedAt: now,
      lastConsolidatedAt: old.lastConsolidatedAt || 0
    };
    // 2026-11-24 修（P2）：写盘失败（只读保护态/EPERM）时不更新内存也不报成功，
    //   否则接口显示"保存成功"、重启后改动全丢。
    if (!writeJson(memberFile(chatKey, uid, finalName), member)) {
      return { ok: false, error: '印象写入失败（成员文件不可写），改动未保存' };
    }
    map.set(uid, member);
    this.#touchPromptCache(chatKey);
    // 备注写入配置 memberNotes
    if (note !== undefined && note !== null) {
      const notes = { ...(getConfig().memberNotes || {}) };
      const n = String(note ?? '').trim();
      if (n) notes[uid] = n;
      else delete notes[uid];
      // ⚠️ deepMerge 对普通对象只补不删：删掉备注必须走 __replace__ 整体替换，
      //   否则旧的 memberNotes 键会被基底原样保留（R13 P1）。
      updateConfig({ memberNotes: { __replace__: notes } });
      // 2026-11-28 修（P2）：updateConfig 在只读保护/落盘失败时只改内存、不抛错，
      //   旧实现照样回 ok，用户看到“已保存”，重启后备注消失。如实告知。
      const persist = getLastConfigPersist();
      if (persist?.ok === false) {
        return {
          ok: false,
          error: `印象已保存，但备注没写进配置：${persist.reason || '磁盘写入失败'}；重启后会丢`,
          userId: member.userId,
          name: member.name,
          impressions: member.impressions.map((e) => ({ ...e })),
          updatedAt: member.updatedAt,
          note: String(note ?? '').trim(),
          noteSaved: false
        };
      }
    }
    return {
      userId: member.userId,
      name: member.name,
      impressions: member.impressions.map((e) => ({ ...e })),
      updatedAt: member.updatedAt,
      note: String(note ?? '').trim(),
      // Z3-5：如实告知被截断的条数（最多保留 20 条）
      ...(truncated ? { truncated: true, dropped: allEntries.length - 20 } : {})
    };
  }

  /**
   * 手动替换某成员的全部印象（管理端编辑用）。返回更新后的成员。
   * ⚠️ 2026-10-16 起整理链路不再使用本方法（它要求数字 QQ 号、整体覆盖）：
   *    - 整理写回 → replaceConsolidatedMember（支持无 QQ 号条目）
   *    - 名字反查合并 → mergeMemberInto（合并去重 + 即时删旧）
   * 本方法保留"必须数字 QQ 号"的严格语义，供管理端编辑类调用使用。
   */
  replaceMember(chatKey, userId, name, contents) {
    const uid = String(userId ?? '').trim();
    if (!/^\d{1,15}$/.test(uid)) throw new Error('userId 必须是数字 QQ 号');
    const map = this.#ensureChat(chatKey);
    const old = map.get(uid) || loadMember(chatKey, uid, name);
    const finalName = String(name ?? '').trim().slice(0, 60) || String(old.name || '').trim() || uid;
    const list = Array.isArray(contents) ? contents : [contents];
    const now = Date.now();
    const impressions = list
      .map((s) => String(s ?? '').trim())
      .filter(Boolean)
      .slice(0, 20)
      .map((content) => ({ content: safeSlice(content, 300), createdAt: now }));
    const member = {
      userId: uid,
      name: finalName,
      impressions,
      updatedAt: now,
      lastConsolidatedAt: old.lastConsolidatedAt || 0
    };
    // 单个成员替换也备份原文件（保留最近一次）
    try {
      const backupDir = path.join(MEMORY_DIR, 'backups', chatDirName(chatKey));
      fs.mkdirSync(backupDir, { recursive: true });
      const src = memberFile(chatKey, uid, finalName);
      if (fs.existsSync(src)) {
        const dst = path.join(backupDir, path.basename(src));
        if (fs.existsSync(dst)) fs.rmSync(dst, { force: true });
        fs.copyFileSync(src, dst);
      }
    } catch { /* 备份失败不阻塞 */ }
    if (!writeJson(memberFile(chatKey, uid, finalName), member)) {
      return { ok: false, error: '成员替换失败（文件不可写），改动未保存' };
    }
    map.set(uid, member);
    this.#touchPromptCache(chatKey);
    return {
      userId: member.userId,
      name: member.name,
      impressions: member.impressions.map((e) => ({ ...e })),
      updatedAt: member.updatedAt
    };
  }

  /**
   * 整理路径写回（2026-10-16 新增，orchestrator 整理专用）：**允许"无 QQ 号"成员**。
   *
   * 背景：整理对历史遗留的 `_n_<名字>` 条目（userId 为空）写回时，旧实现直接走
   * replaceMember —— 其"userId 必须是数字 QQ 号"校验对这类条目必抛错，表现为
   * "N 位失败（已保留原印象）"：用户的旧印象永远无法被整理（实测 9 条印象 3 位
   * 成员全部失败）。这是"整理无法更新"的直接根因。
   *
   * 规则：
   *   - userId 是数字 → 与 replaceMember 完全同构（写 <QQ>.json，键为 QQ 号）。
   *   - userId 为空 → 按名字写回 `_n_<名字>.json`（保持"无 QQ 号"状态，绝不
   *     伪造 QQ 号），内存键与 #ensureChat / #appendRaw 的 `_n_<文件名>` 约定一致。
   *
   * 2026-11-29（RACE BUG-1）：opts.baseImpressions 传整理开始喂给模型的那份快照。
   *   整理跨 LLM await（秒级），期间正常聊天/手动编辑会写同一成员文件。旧实现无条件
   *   整份覆盖 → 期间新增/编辑的印象被静默抹掉。这里写回前 re-read 磁盘真值做乐观并发
   *   校验：期间有删改则以用户操作优先、放弃本次整理；期间纯新增则保留其 createdAt
   *   并入整理结果；磁盘读不出来时一律放弃写回（绝不覆盖读不出来的文件）。
   */
  replaceConsolidatedMember(chatKey, member = {}, contents = [], opts = {}) {
    const uid = String(member.userId ?? '').trim();
    const nm = String(member.name ?? '').trim().slice(0, 60);
    if (uid && !/^\d{1,15}$/.test(uid)) throw new Error('userId 必须是数字 QQ 号');
    if (!uid && !nm) throw new Error('该成员缺 QQ 号且没有名字，无法定位印象文件');
    const map = this.#ensureChat(chatKey);
    const file = memberFile(chatKey, uid, nm);
    const key = uid || `_n_${path.basename(file)}`;
    const old = map.get(key) || loadMember(chatKey, uid, nm);
    const finalName = nm || String(old.name || '').trim() || uid || '某人';
    let list = Array.isArray(contents) ? contents : [contents];
    const now = Date.now();

    // ── 乐观并发校验（RACE BUG-1）──
    if (Array.isArray(opts?.baseImpressions)) {
      const diskPath = memberFile(chatKey, uid, finalName);
      const strict = readJsonStrict(diskPath);
      if (!strict.ok) {
        return { ok: false, conflict: true, error: '整理期间成员记忆文件读取失败，已放弃写回以保护最新印象' };
      }
      const baseSet = new Set(
        opts.baseImpressions.map((e) => String(e?.content ?? '')).filter(Boolean)
      );
      const diskImps = Array.isArray(strict.value?.impressions) ? strict.value.impressions : [];
      const diskSet = new Set(diskImps.map((e) => String(e?.content ?? '')).filter(Boolean));
      // 期间被删除/改写：用户操作优先，放弃整份覆盖（宁可不整理，也不抹用户数据）。
      const removed = [...baseSet].filter((c) => !diskSet.has(c));
      if (removed.length) {
        return { ok: false, conflict: true, reason: 'changed', error: '整理期间印象被删除或修改，已放弃本次整理以保护最新印象' };
      }
      // 期间纯新增：保留其 createdAt，并入整理结果（去重、整理结果在前）。
      const added = diskImps.filter((e) => {
        const c = String(e?.content ?? '');
        return c && !baseSet.has(c);
      });
      if (added.length) {
        const seen = new Set();
        const merged = [];
        for (const item of list) {
          const c = (typeof item === 'string' ? item : String(item?.content ?? '')).trim();
          if (!c || seen.has(c)) continue;
          seen.add(c);
          merged.push(c);
        }
        for (const e of added) {
          const c = String(e?.content ?? '').trim();
          if (!c || seen.has(c)) continue;
          seen.add(c);
          merged.push({ content: c, createdAt: Number(e?.createdAt) || now });
        }
        list = merged;
      }
    }

    const impressions = list
      .map((s) => {
        if (typeof s === 'string') return { content: s.trim(), createdAt: now };
        return { content: String(s?.content ?? '').trim(), createdAt: Number(s?.createdAt) || now };
      })
      .filter((e) => e.content)
      .slice(0, 20)
      .map((e) => ({ content: safeSlice(String(e.content ?? ''), 300), createdAt: e.createdAt }));
    const next = {
      userId: uid,
      name: finalName,
      impressions,
      updatedAt: now,
      lastConsolidatedAt: old.lastConsolidatedAt || 0
    };
    // 写前备份原文件（保留最近一次）——与 replaceMember 同款
    try {
      const backupDir = path.join(MEMORY_DIR, 'backups', chatDirName(chatKey));
      fs.mkdirSync(backupDir, { recursive: true });
      const src = memberFile(chatKey, uid, finalName);
      if (fs.existsSync(src)) {
        const dst = path.join(backupDir, path.basename(src));
        if (fs.existsSync(dst)) fs.rmSync(dst, { force: true });
        fs.copyFileSync(src, dst);
      }
    } catch { /* 备份失败不阻塞 */ }
    if (!writeJson(memberFile(chatKey, uid, finalName), next)) {
      return { ok: false, error: '巩固结果替换失败（文件不可写），改动未保存' };
    }
    map.set(key, next);
    if (!next.userId) dropLegacyCopy(chatKey, next.name, memberFile(chatKey, uid, finalName));
    this.#touchPromptCache(chatKey);
    return {
      userId: next.userId,
      name: next.name,
      impressions: next.impressions.map((e) => ({ ...e })),
      updatedAt: next.updatedAt
    };
  }

  /**
   * 把一条记忆并入指定的 QQ 号（2026-10-16 新增，整理"名字反查"专用）。
   *
   * 用途：Orchestrator.#resolveIdentity 用名字反查到目标 QQ 号后，把原条目并过去。
   * 旧实现是 `replaceMember` **整体覆盖**目标文件：目标已有内容会被冲掉；且旧
   * `_n_` 文件留在磁盘上，同一个人在列表里出现两份（要重启应用才由
   * #mergeNameDuplicates 合并）。本方法：
   *   - 合并去重（目标原有内容保留，绝不覆盖）；
   *   - 即时删除旧文件与内存条目（不用等重启）；
   *   - 安全阀：目标已有名字且与来源名字不一致时**不合并**（疑似同名不同人），
   *     调用方保持原身份继续处理 —— 宁可晚一步，绝不混数据。
   *
   * @param {string} chatKey
   * @param {{userId?: string, name?: string}} from 来源条目身份（userId 可为空 = 无 QQ 号条目）
   * @param {string} targetUserId 目标 QQ 号
   * @returns {{merged: boolean, added: number, skipped?: boolean}}
   */
  mergeMemberInto(chatKey, from = {}, targetUserId = '') {
    const to = String(targetUserId ?? '').trim();
    if (!/^\d{1,15}$/.test(to)) return { merged: false, added: 0 };
    const fromUid = String(from.userId ?? '').trim();
    const fromName = String(from.name ?? '').trim();
    const map = this.#ensureChat(chatKey);
    // 按身份找来源条目：有 QQ 号按号找；**fromUid 存在时绝不按名字兜底** ——
    //   前者（缓存陈旧/并发文件变更）与后者（同名无号条目）不是同一份数据，
    //   后续若按 fromUid 删文件，会删掉从未读取/合并的文件。
    let srcKey = null;
    let src = null;
    if (fromUid) {
      src = map.get(fromUid) || null;
      srcKey = src ? fromUid : null;
      if (!src) {
        // 缓存可能刚被 import/回滚 invalidate，而磁盘上仍有该 uid；重新读一次。
        const freshFile = memberFile(chatKey, fromUid, fromName);
        if (fs.existsSync(freshFile)) {
          src = loadMember(chatKey, fromUid, fromName);
          srcKey = fromUid;
        }
      }
    } else if (fromName) {
      for (const [k, m] of map.entries()) {
        if (String(m.userId || '').trim()) continue;
        if (String(m.name || '').trim() !== fromName) continue;
        srcKey = k;
        src = m;
        break;
      }
    }
    if (!src || srcKey === to) return { merged: false, added: 0 };

    // 来源文件与目标文件必须先算出来，删除时只允许删这一个文件，且绝不碰 target。
    const targetFile = memberFile(chatKey, to, fromName || String(src.name || '').trim());
    const srcFile = (() => {
      if (fromUid) return memberFile(chatKey, fromUid, src.name || fromName);
      const key = String(srcKey || '');
      if (key.startsWith('_n_')) return path.join(chatDir(chatKey), key.slice(3));
      return memberFile(chatKey, '', src.name || fromName);
    })();
    // 读失败的文件绝不能被 mergeMemberInto 当“无内容来源”删掉。
    if (src[MEMBER_READ_ERROR] || READ_FAILED_FILES.has(normalizePath(srcFile))) {
      logger.warn('memory', `整理反查来源读取失败，保留原文件待重试：${srcFile}`);
      return { merged: false, added: 0, readFailed: true };
    }
    if (path.resolve(srcFile) === path.resolve(targetFile)) {
      return { merged: false, added: 0, skipped: true };
    }

    const target = map.get(to) || loadMember(chatKey, to, fromName);
    const targetName = String(target.name || '').trim();
    // 安全阀：目标已有名字且与来源不一致 → 疑似不同人，不合并
    if (targetName && fromName && targetName !== fromName) {
      return { merged: false, added: 0, skipped: true };
    }
    if (!targetName && fromName) target.name = fromName;
    const seen = new Set((target.impressions || []).map((e) => e.content));
    let added = 0;
    for (const e of src.impressions || []) {
      if (!e?.content || seen.has(e.content)) continue;
      seen.add(e.content);
      target.impressions.push({ ...e });
      added += 1;
    }
    target.impressions.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    target.updatedAt = Math.max(Number(target.updatedAt) || 0, Number(src.updatedAt) || 0, Date.now());
    // 2026-11-19 修（第十二轮 P2）：writeJson 返回 false = 目标读失败态拒写。
    //   原代码丢弃返回值后照删来源文件与内存条目 → 来源印象永久丢失。写失败则
    //   整体放弃本次合并：来源文件、内存条目都保留（下次重启从磁盘重载会恢复
    //   target），不删任何来源。target 内存里已 push 的几条留着无害 —— 来源在、
    //   重启会重载；若在这里 splice 回滚，因上面已 sort 重排，反而可能误删原有条目。
    if (!writeJson(targetFile, target)) {
      logger.warn('memory', `整理反查写失败，保留来源条目待重试：${src.name || fromName || fromUid} → ${to}`);
      return { merged: false, added: 0, writeFailed: true };
    }
    map.set(to, target);
    // 删除旧条目（文件 + 内存）——即时生效，不再等重启时的 #mergeNameDuplicates。
    // 无号来源可能有 legacy/新版/哈希多个候选名，交给带身份+超集校验的
    // removeNameIdentityFiles；有号来源只删它自己的 canonical 文件。
    if (!fromUid) {
      const nm = String(src.name || fromName || '').trim();
      if (nm) {
        removeNameIdentityFiles(chatKey, nm, { keepFile: targetFile, subsetOf: target, note: '整理反查' });
      } else {
        try { fs.rmSync(srcFile, { force: true }); } catch { /* ignore */ }
      }
    } else {
      try { fs.rmSync(srcFile, { force: true }); } catch { /* ignore */ }
    }
    map.delete(srcKey);
    this.#touchPromptCache(chatKey);
    logger.info('memory', `整理反查：条目「${src.name || fromName || fromUid}」${fromUid ? `（${fromUid}）` : '（无 QQ 号）'} 并入 ${to}，新增 ${added} 条`);
    return { merged: true, added };
  }

  /** 删除某成员的印象文件。返回 {ok, error}：删不掉不能报成功。 */
  removeMember(chatKey, userId) {
    const uid = String(userId ?? '').trim();
    if (!/^\d{1,15}$/.test(uid)) return { ok: false, error: 'userId 必须是数字 QQ 号' };
    const map = this.#ensureChat(chatKey);
    const m = map.get(uid) || loadMember(chatKey, uid);
    // 2026-12-04（P2）：先删文件、成功后才删内存。旧实现先 map.delete 再吞掉
    // rm 失败并返回 true —— 文件被 AV/编辑器占用时界面显示已删、重启又回来。
    try {
      fs.rmSync(memberFile(chatKey, uid, m.name), { force: true });
    } catch (error) {
      return { ok: false, error: `删除成员记忆失败（文件被占用或只读）：${error?.message ?? error}` };
    }
    map.delete(uid);
    this.#touchPromptCache(chatKey);
    return { ok: true };
  }

  /**
   * 删除一个会话的**全部**记忆（记忆页「删除本会话记忆」按钮）。
   * 成员文件、_meta.json、旧版单文件与备份一并清掉；目录本身保留
   * （可能是挂载点/被占用，删不掉也无妨——里面已空）。
   * @returns {{ok:boolean, removed:boolean, error?:string}}
   */
  removeChat(chatKey) {
    const dir = chatDir(chatKey);
    let removed = false;
    let failed = false;
    try {
      for (const f of fs.readdirSync(dir)) {
        try {
          fs.rmSync(path.join(dir, f), { recursive: true, force: true });
          removed = true;
        } catch { failed = true; }   // 不能因为一个文件被占用就静默停下
      }
    } catch { /* 目录不存在 = 没有记忆可删 */ }
    // 旧版单文件（迁移前的形态）
    try { fs.rmSync(legacyFile(chatKey), { force: true }); removed = true; } catch { failed = true; }
    // 备份：注释承诺"一并清掉"，之前只删当前目录，备份里的群友印象仍在。
    // backups/ 下有两种形态：① 整理时的 backups/<会话>/ 目录；
    // ② 旧版单文件迁移时的 backups/<会话>.<时间戳>.json 散文件。两种都要删。
    try {
      const backupRoot = path.join(MEMORY_DIR, 'backups');
      const name = chatDirName(chatKey);
      const backupDir = path.join(backupRoot, name);
      if (fs.existsSync(backupDir)) {
        try { fs.rmSync(backupDir, { recursive: true, force: true }); removed = true; } catch { failed = true; }
      }
      for (const f of fs.readdirSync(backupRoot)) {
        if (f.startsWith(`${name}.`) && f.endsWith('.json')) {
          try { fs.rmSync(path.join(backupRoot, f), { force: true }); removed = true; } catch { failed = true; }
        }
      }
    } catch { /* ignore */ }
    // 只有全部删成功才清内存缓存；部分失败就保留，用户还能看到并重试。
    if (!failed) {
      this.#ensureChat(chatKey).clear();
      this.#touchPromptCache(chatKey);
    }
    return failed
      ? { ok: false, removed, error: '部分记忆文件未能删除（被占用或只读），请关闭占用程序后重试' }
      : { ok: true, removed };
  }

  remove(chatKey, category, { userId = '', target = '', content = '' } = {}) {
    if (category !== 'memberImpression') return { ok: false, removed: false, error: 'category 不匹配' };
    const map = this.#ensureChat(chatKey);
    let removed = false;
    // 2026-11-29（SILENT-3 BUG-3）：删除曾经"报成功、重启复活" —— writeJsonWarn 与
    //   fs.rmSync 失败只 warn/ignore，返回值照样 true。这里记录失败并在返回结构里
    //   如实告知（ok:false + error），让工具能把真因回给模型。
    let persistFailed = false;
    let affectedMembers = 0;
    const touchedNames = new Set();   // 本次真正改动过的"无 QQ 号"成员名（用于清理旧名副本）
    for (const [key, m] of [...map.entries()]) {
      if (userId) {
        if (String(m.userId) === String(userId)) {
          const current = Array.isArray(m.impressions) ? m.impressions : [];
          const nextImpressions = content
            ? current.filter((e) => e.content !== content)
            : [];
          const changed = content ? nextImpressions.length !== current.length : true;
          if (changed) {
            removed = true;
            const file = memberFile(chatKey, m.userId, m.name);
            if (!nextImpressions.length) {
              try { fs.rmSync(file, { force: true }); map.delete(key); }
              catch { persistFailed = true; }   // 文件删不掉：内存保持原样
            } else {
              const next = { ...m, impressions: nextImpressions, updatedAt: Date.now() };
              if (writeJsonWarn(file, next, '印象删除')) {
                m.impressions = next.impressions;
                m.updatedAt = next.updatedAt;
              } else {
                persistFailed = true;
              }
            }
          }
        }
      } else if (target) {
        const matchName = String(target).trim();
        if (String(m.name || m.userId) === matchName) {
          const current = Array.isArray(m.impressions) ? m.impressions : [];
          const nextImpressions = content
            ? current.filter((e) => e.content !== content)
            : [];
          const changed = content ? nextImpressions.length !== current.length : true;
          if (changed) {
            removed = true;
            const file = memberFile(chatKey, m.userId, m.name);
            if (!nextImpressions.length) {
              try {
                fs.rmSync(file, { force: true });
                map.delete(key);
                if (!m.userId) touchedNames.add(String(m.name || '').trim());
              } catch { persistFailed = true; }
            } else {
              const next = { ...m, impressions: nextImpressions, updatedAt: Date.now() };
              if (writeJsonWarn(file, next, '印象删除')) {
                m.impressions = next.impressions;
                m.updatedAt = next.updatedAt;
                if (!m.userId) touchedNames.add(String(m.name || '').trim());
              } else {
                persistFailed = true;
              }
            }
          }
        }
      } else if (content) {
        // 2026-11-24 复审修（第五轮）：全删分支不看 content —— 工具参数描述「只删这条内容」
        //   会诱导模型只传 content，原先此调用返回 removed=false，补全删分支后若不看
        //   content 会把整群印象清空且不可逆。改为跨成员按内容删，删空一个成员就移除其文件。
        const current = Array.isArray(m.impressions) ? m.impressions : [];
        const nextImpressions = current.filter((e) => e.content !== content);
        if (nextImpressions.length !== current.length) {
          removed = true;
          affectedMembers += 1;   // 统计"按内容跨成员删除"影响面
          const file = memberFile(chatKey, m.userId, m.name);
          if (!nextImpressions.length) {
            try {
              fs.rmSync(file, { force: true });
              map.delete(key);
              if (!m.userId) touchedNames.add(String(m.name || '').trim());
            } catch { persistFailed = true; }
          } else {
            const next = { ...m, impressions: nextImpressions, updatedAt: Date.now() };
            if (writeJsonWarn(file, next, '印象删除')) {
              m.impressions = next.impressions;
              m.updatedAt = next.updatedAt;
              if (!m.userId) touchedNames.add(String(m.name || '').trim());
            } else {
              persistFailed = true;
            }
          }
        }
      } else {
        // 2026-11-24 修（第五轮 P3）：memory_remove 工具描述承诺「userId/target 都不传
        //   则删全部印象」，原先两参数皆空时循环体不执行、恒返回 removed=false，
        //   模型会向用户谎报「已删完」。唯一调用方就是该工具本身，补全删分支对齐描述；
        //   仅 content 为空时才走这里（有 content 走上面的按内容删）。
        removed = true;
        let goneAll = false;
        try { fs.rmSync(memberFile(chatKey, m.userId, m.name), { force: true }); goneAll = true; } catch { goneAll = false; }
        if (goneAll) { map.delete(key); if (!m.userId) touchedNames.add(String(m.name || '').trim()); }
        else persistFailed = true;
      }
    }
    // 写回只落 canonical；旧名副本还留着被删掉的印象，下次扫描会并回来 —— 一并清掉。
    if (!persistFailed && touchedNames.size) {
      for (const nm of touchedNames) {
        if (!nm) continue;
        try { dropLegacyCopy(chatKey, nm, memberFile(chatKey, '', nm)); } catch { /* ignore */ }
      }
    }
    if (removed) this.#touchPromptCache(chatKey);
    if (affectedMembers > 1) {
      try { logger.warn('memory', `按内容跨成员删除印象：${affectedMembers} 个成员都含「${String(content).slice(0, 40)}」，已一并删除`); } catch { /* ignore */ }
    }
    if (persistFailed) {
      try { logger.error('memory', `印象删除有改动未能写入磁盘（文件被占用/只读）：${chatKey}`); } catch { /* ignore */ }
      return { ok: false, removed, error: '部分印象改动未能写入磁盘（文件被占用或只读），重启后可能恢复' };
    }
    return { ok: true, removed, error: '' };
  }

  clear(chatKey) {
    const map = this.#ensureChat(chatKey);
    for (const m of map.values()) {
      try { fs.rmSync(memberFile(chatKey, m.userId, m.name), { force: true }); } catch { /* ignore */ }
      // 2026-12-05 修（D-2 收尾）：canonical 删掉后旧名/哈希名副本还留着，下次启动扫描会把
      //   它们并回来，"清空"等于没做。按同一套候选名去重后一并清掉（QQ 号成员的 canonical
      //   是 `<id>.json`，候选名全是 `_n_*`，不会互撞）。
      try { removeNameIdentityFiles(chatKey, m.name, { note: '清空记忆' }); } catch { /* ignore */ }
    }
    map.clear();
    this.#touchPromptCache(chatKey);
    writeJsonWarn(metaFile(chatKey), { lastConsolidatedAt: Date.now() }, '清空后元数据');
  }

  /**
   * 生成提示词里的【对群友的印象】摘要。
   * opts.userIds 提供时只包含这些成员（相关成员注入，控制 token）。
   */
  formatForPrompt(chatKey, { userIds = null, ordered = false, limit = 15 } = {}) {
    const notes = getConfig().memberNotes || {};
    const all = this.members(chatKey);
    if (!all.length) return '';
    const filter = userIds ? new Set([...userIds].map(String)) : null;
    // 15 条上限对过滤分支同样生效：大群 + 相关成员注入时不过滤的话，
    // 提示词会被几十上百条印象撑爆（token 白烧）。无 QQ 号的旧数据照旧始终带上。
    let picked = filter
      ? all.filter((m) => !m.userId || filter.has(String(m.userId)))  // 无 QQ 号的旧数据始终带上
      : all;
    // ordered=true（2026-11-19，供记忆段粘性缓存用）：按调用方给的顺序渲染。
    // 默认 false 保持原行为（members() 的 updatedAt 倒序）—— 现有调用方只有
    // prompt.js，但接口留给以后；顺序不稳定会让同一份集合渲染出不同字节。
    if (filter && ordered) {
      const rank = new Map([...userIds].map((id, i) => [String(id), i]));
      picked = [...picked].sort((a, b) =>
        (rank.get(String(a.userId)) ?? Number.MAX_SAFE_INTEGER)
        - (rank.get(String(b.userId)) ?? Number.MAX_SAFE_INTEGER));
    }
    picked = picked.slice(0, Math.max(1, Number(limit) || 15));
    if (!picked.length) return '';
    const lines = ['【对群友的印象】'];
    for (const m of picked) {
      const who = notes[String(m.userId)] || m.name || String(m.userId || '') || '某人';
      // 2026-11-28：单条印象最长可到 300 字，15 人 × 3 条会把记忆段撑到 1.6 万字符
      // （注释里原以为只有 1.3k）。提示词里只保留能用于接话的部分，长文截到 120 字。
      // 2026-11-28 修（审查 P3）：印象内容是模型写的（可被群友话术诱导），content
      // 里的 "\n- 李四：xxx" 会在列表里渲染成**别人的独立印象行**（伪造记忆）；
      // who（群名片来源）同理。渲染层统一单行化：换行压成 " / "。
      const flat = (v) => String(v ?? '').replace(/\s*\r?\n\s*/g, ' / ');
      const name = safeSlice(flat(who), 60);
      // 2026-11-29（SILENT-1 T1）：每人只注入最近 3 条，第 4 条起永远看不到 ——
      //   模型会以为这个群友就这些特征。明确告知还剩多少条。
      const shown = (m.impressions || []).slice(-3);
      for (const e of shown) {
        const content = flat(e?.content ?? '');
        lines.push(`- ${name}：${content.length > 120 ? safeSlice(content, 120) + '…' : content}`);
      }
      const hidden = (m.impressions ? m.impressions.length : 0) - shown.length;
      if (hidden > 0) lines.push(`- ${name}：（另有 ${hidden} 条较早印象未列出）`);
    }
    return lines.join('\n');
  }

  // ── 自动整理（consolidation）──

  consolidationState(chatKey) {
    const map = this.#ensureChat(chatKey);
    let total = 0;
    let lastConsolidatedAt = 0;
    const members = [];
    for (const m of map.values()) {
      total += m.impressions.length;
      lastConsolidatedAt = Math.max(lastConsolidatedAt, m.lastConsolidatedAt || 0);
      members.push({
        userId: String(m.userId || ''),
        name: String(m.name || m.userId || ''),
        count: m.impressions.length,
        lastConsolidatedAt: m.lastConsolidatedAt || 0
      });
    }
    return {
      lastConsolidatedAt: loadMeta(chatKey).lastConsolidatedAt || lastConsolidatedAt,
      counts: { memberImpression: total },
      members
    };
  }

  /**
   * 记录一次整理完成的时间。
   * 同时写会话级 _meta.json（供冷却判断）与各成员文件的 lastConsolidatedAt。
   * userIds 为空时只更新会话级时间。
   */
  markConsolidated(chatKey, at = Date.now(), userIds = []) {
    try {
      fs.mkdirSync(chatDir(chatKey), { recursive: true });
      const prev = readJson(metaFile(chatKey), {}) || {};
      writeJsonWarn(metaFile(chatKey), { ...prev, lastConsolidatedAt: Number(at) || Date.now() }, '整理时间');
    } catch (error) {
      console.warn('[memory] 写整理时间失败:', error?.message ?? error);
    }
    const map = this.#ensureChat(chatKey);
    for (const uid of userIds || []) {
      const key = String(uid ?? '').trim();
      if (!key) continue;
      const m = map.get(key);
      if (!m) continue;
      m.lastConsolidatedAt = Number(at) || Date.now();
      writeJsonWarn(memberFile(chatKey, m.userId, m.name), m, '成员整理时间');
    }
  }

  // 2026-11-28 删（审查 P3）：replaceConsolidated()（全量删建式替换）全库已无
  // 调用方（整理写回统一走 replaceConsolidatedMember）。它"先删光全部成员文件
  // 再重建"的模式有备份兜底，但一旦被未来代码误用就是数据丢失面 —— 直接移除。
}
