// 自更新助手进程（2026-11-12，方案 A+B 的落地执行者）。
//
// ── 运行方式 ─────────────────────────────────────────────────────────────
// 由 src/self-update.js 在更新就绪后以 detached 方式拉起：
//   QQ Agent.exe（ELECTRON_RUN_AS_NODE=1）electron/self-update-apply.js --pid <应用pid>
// 也就是「exe 当 node 用」。它与应用不同进程，因此可以在应用退出之后、
// 没有任何文件锁的环境里完成替换 —— 这是 Windows 上唯一可靠的整包替换时机。
//
// ── 两种模式（读根目录 .update-pending 标记决定）──────────────────────────
//   patch：staging 里有 manifest.json + 相对 resources/app 的文件树。
//          逐文件备份到 .update-old/app/ 再覆盖；deletions 列表里的文件删除。
//          失败时用备份回滚已应用的文件。
//   full ：staging 是整包布局（QQ Agent.exe / resources / …）。
//          根目录里与 staging 冲突的条目先挪进 .update-old/，再把 staging 条目
//          移进根目录。用户数据目录（resources/app/data、plugin-data）若存在于
//          旧目录，会被合并回来（打包布局的数据在根目录 data/，本就不受影响，
//          这里是给开发/特殊布局兜底）。
//
// ── 成功收尾 ─────────────────────────────────────────────────────────────
// 写 .update-result.json → 清掉 .update-pending → 若标记声明 electron 则拉起
// 新 exe。旧的 .update-old 由新进程启动时的 janitor（runJanitor）清理 ——
// 助手自己不能删：full 模式下助手还跑在旧 exe 的镜像上，删不掉它。
//
// 本模块不 import electron，纯 node 可跑可单测；janitor 也从这里导出，
// 由 electron/main.js 在启动早期调用（清理上一次更新的残留）。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import {
  UPDATE_ARTIFACTS as A, isValidPending,
  isHelperLive, readHelperPid, refreshHelperLock, clearHelperLock, isPidAlive
} from '../src/self-update.js';
import { processImageName } from '../src/process-image.js';
// 2026-11-27 修（P2）：pending 标记 mtime 来自文件系统，必须用带时钟偏差容差的
// expiredSinceFile（Windows 上刚写的 mtime 常比 Date.now() 超前，严格版会误判）。
import { expiredSinceFile } from '../src/elapsed.js';

const PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;   // 超过 24h 的待应用标记视为残留
const PID_WAIT_TIMEOUT_MS = 30 * 60 * 1000;       // 应用迟迟不退出（用户改主意），助手最多等 30 分钟
const PID_WAIT_INTERVAL_MS = 500;
// 等 pending 标记落盘的上限。src/self-update.js 现在是「先拉起助手、成功后写标记」
// （B2：spawn 失败必须可感知），助手可能比标记早几毫秒启动 —— 这点窗口不能吃掉。
const PENDING_WAIT_MS = 10 * 1000;
const PENDING_WAIT_INTERVAL_MS = 200;
// 锁心跳周期。为什么要有心跳（2026-11-12 QA 第二轮 P1）：主进程判"助手是否还活着"
// 不能只看 pid —— 助手被强杀后 pid 会被系统复用给无关进程，只看存活就永久锁死更新。
// 心跳给出一条独立证据："这个 pid 的人还在按时打卡"。主进程侧阈值见
// HELPER_LOCK_STALE_MS（10 分钟 = 120 个周期，足够容忍 GC/磁盘卡顿）。
// 5 秒而不是 60 秒：助手可能只活十几秒（用户立刻退出），刷新太慢就白心跳了。
const HELPER_HEARTBEAT_MS = 5 * 1000;

/** 单调时钟（只用于 timeout/deadline，避免系统时钟回拨把 10s 等待变成数小时）。 */
function monotonicNow() {
  try {
    if (globalThis.performance && typeof globalThis.performance.now === 'function') {
      return globalThis.performance.now();
    }
  } catch { /* fall through */ }
  return Date.now();
}

const logLine = (message) => {
  try { console.log(`[self-update-apply] ${message}`); } catch { /* ignore */ }
};

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function rmRf(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); return true; } catch { return false; }
}

// 2026-11-29（LIFECYCLE BUG-1）：崩溃残留的 `.update-old` 归档前缀。
// 为什么不能直接 rmRf：助手在 full 替换中途被 SIGKILL/断电时，安装根半新半旧，
// `.update-old` 里是**唯一一份**旧版本文件。janitor 保留它待人工处理后，下一次
// 更新的 applyFullFromStaging 开头 `rmRf(backupDir)` 会把它删掉，再用半新半旧的
// 当前状态写新备份 —— 用户既退不回旧版，事故现场也被静默销毁。
// 解法：替换前把残留备份 rename 成带时间戳的兄弟目录（同卷 rename 瞬时完成），
// `rmRf(backupDir)` 只清自己认识的 `.update-old`，永远碰不到归档。
const CRASH_BACKUP_PREFIX = `${A.old}-crash-`;

/**
 * 把上一次更新残留的旧版本备份归档到带时间戳的兄弟目录。
 * @param {string} backupDir 本次要用的备份目录（通常是 rootDir/.update-old）
 * @param {(msg:string)=>void} log
 * @param {string} [archiveParent] 归档存放的父目录，默认 backupDir 的父目录。
 *   patch 路径的 backupDir 是 rootDir/.update-old/app，须显式传 rootDir，
 *   否则归档落在 .update-old 内部，会被下一轮 full 的 rmRf 连带删除。
 * @returns {string|null} 归档后的目录名；没有残留备份时返回 null
 */
function archiveStaleBackup(backupDir, log = logLine, archiveParent = null) {
  try {
    if (!fs.existsSync(backupDir)) return null;
    let entries = [];
    try { entries = fs.readdirSync(backupDir); } catch { return null; }
    if (!entries.length) return null;   // 空目录无需归档
    const parent = archiveParent || path.dirname(backupDir);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    let dest = path.join(parent, `${CRASH_BACKUP_PREFIX}${stamp}`);
    let n = 1;
    while (fs.existsSync(dest)) dest = path.join(parent, `${CRASH_BACKUP_PREFIX}${stamp}-${n++}`);
    fs.renameSync(backupDir, dest);   // 同卷 rename 瞬时完成；失败则抛，由调用方 fail-closed
    log(`上次更新残留的旧版本备份已归档到 ${path.basename(dest)}（唯一副本，确认新版本可用后可手动删除）`);
    return path.basename(dest);
  } catch (error) {
    // fail-closed：归档失败就中止本次更新，绝不继续 rmRf 销毁唯一备份。
    throw new Error(`归档旧版本备份失败（${backupDir}）：${error?.message ?? error}；已中止更新以保护唯一备份`);
  }
}

/** 读待应用标记；不存在/坏 JSON/缺字段都按 null 处理。判定口径与 src/self-update.js 的 isValidPending 一致。 */
export function readPending(rootDir) {
  const file = path.join(rootDir, A.pending);
  try {
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isValidPending(obj) ? obj : null;
  } catch { return null; }
}

/**
 * 等 pending 标记出现（最多 PENDING_WAIT_MS）。
 * 存在的理由：父进程改成「先拉起助手、成功后再写标记」之后，助手有极小概率
 * 比标记更早跑到这里。旧代码读到 null 就直接退出 —— 那等于把更新静默丢掉。
 * 真没有标记（正常情况下的误触发）也只是多等 10 秒后退出，不影响正确性。
 */
export async function waitForPendingMarker(rootDir, timeoutMs = PENDING_WAIT_MS) {
  const startedAt = monotonicNow();
  for (;;) {
    const pending = readPending(rootDir);
    if (pending) return pending;
    if (monotonicNow() - startedAt >= timeoutMs) return null;
    await new Promise((resolve) => setTimeout(resolve, PENDING_WAIT_INTERVAL_MS));
  }
}


export function clearPending(rootDir) {
  try { fs.rmSync(path.join(rootDir, A.pending), { force: true }); } catch { /* ignore */ }
}

/** 测试/工具用：直接写一份 pending 标记（生产链路是 src/self-update.js 的 writePending）。 */
export function writePendingForTest(rootDir, data) {
  fs.writeFileSync(path.join(rootDir, A.pending), JSON.stringify({ ...data, createdAt: Date.now() }), 'utf8');
}

/**
 * 本助手是否仍持有 `rootDir/.update-helper.lock`（2026-12-06，P2）。
 *
 * 为什么在等待/替换前必须复核：锁的心跳只有 10 分钟陈腐阈值。机器休眠、
 * 磁盘/杀软卡顿超过阈值，或用户手工删了锁，主进程/另一个助手会认为本进程
 * 已死并接管。旧实现只在 runAsHelper 入口读一次锁 —— 醒来后两个助手会同时
 * 进入 apply（一个在等旧 pid 退出，另一个已抢到锁），共用 staging/backup，
 * 互相覆盖备份和 .update-result，正是"重复执行更新"的最坏形态。
 *
 * 返回 false 时调用方必须**只退出**：不能清 pending、不能写 result、更不能
 * 动 staging —— 那些现在可能归新锁主所有。
 */
export function helperLockOwnedBy(rootDir, pid = process.pid) {
  try {
    const lockedPid = Number(readHelperPid(rootDir));
    return Number.isFinite(lockedPid) && lockedPid > 0 && lockedPid === Number(pid);
  } catch {
    return false;
  }
}

/** 等 pid 退出（轮询 kill(pid,0)）；超时返回 false。 */
export async function waitForPidExit(pid, timeoutMs = PID_WAIT_TIMEOUT_MS, {
  intervalMs = PID_WAIT_INTERVAL_MS,
  probe = (target) => process.kill(target, 0)
} = {}) {
  const startedAt = monotonicNow();
  while (monotonicNow() - startedAt < timeoutMs) {
    try {
      probe(pid);
    } catch (error) {
      // 2026-11-27 BUGHUNT-W3 BUG-1：只有 ESRCH 才是"进程真的没了"。
      // EPERM（进程存在但无权发信号，如以不同权限运行）此前被 catch-all 当成
      // 已退出 → 助手会在应用仍在运行时替换其文件。与 isPidAlive 同口径。
      // 2026-12-04：EPERM 分支原来直接 continue，把下面的 sleep 也跳过了 ——
      // 进程一直活着时会以每秒几十万次的频率空转 kill(pid,0) 最长 30 分钟。
      // 统一走循环末尾的 sleep，探针频率才真的是 intervalMs。
      if (error?.code !== 'EPERM') return true;   // ESRCH
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

/**
 * 补丁相对路径的严格校验（助手进程是最后一道闸，不能只信主进程那边的校验）。
 * 拒绝：空串、绝对路径、盘符、反斜杠（Windows 上 \ 同样是分隔符，是经典逃逸手法）、
 * . / .. 段、NUL、以及解析后越出 appDir 的路径（symlink/怪异拼接也在这里兜住）。
 * 返回 { segs, src, dest }，全部用规范化后的分段参与后续拼接，杜绝二次解释。
 */
function safeRel(rel, appDirBase, stagingBase) {
  const s = String(rel ?? '');
  if (!s || s.includes('\0')) throw new Error(`补丁路径非法（空或含 NUL）：${JSON.stringify(rel)}`);
  if (s.includes('\\')) throw new Error(`补丁路径含反斜杠（疑似逃逸）：${s}`);
  if (path.isAbsolute(s)) throw new Error(`补丁路径为绝对路径：${s}`);
  if (/^[A-Za-z]:/.test(s)) throw new Error(`补丁路径含盘符：${s}`);
  const segs = s.split('/');
  if (segs.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new Error(`补丁路径含不可信段：${s}`);
  }
  // 2026-11-27 BUGHUNT-U2 BUG-1：与主进程 src/self-update.js:515-517 的
  // validatePatchManifest 对齐顶层目录黑名单。助手是"最后一道闸"，此前却比
  // 第一道弱 —— 清单在主进程校验后、助手应用前被改写时，data/config.json
  // （用户 API Key）和 node_modules/ 可被覆盖。两处必须同步，缺一则形同虚设。
  const top = segs[0];
  if (top === 'data' || top === 'plugin-data' || top === 'node_modules') {
    throw new Error(`补丁路径不允许触碰 ${top}/：${s}`);
  }
  const dest = path.resolve(appDirBase, ...segs);
  if (dest !== appDirBase && !dest.startsWith(appDirBase + path.sep)) {
    throw new Error(`补丁路径越出目标目录：${s}`);
  }
  const src = path.resolve(stagingBase, ...segs);
  if (src !== stagingBase && !src.startsWith(stagingBase + path.sep)) {
    throw new Error(`补丁路径越出暂存目录：${s}`);
  }
  return { segs, src, dest };
}

/**
 * patch 模式：把 staging 里的文件按 manifest 逐个覆盖到 appDir。
 * 覆盖前先备份原文件到 backupDir；出错时回滚本轮已覆盖的文件后抛出。
 *
 * fail-closed：所有路径 + 每条文件的 sha256 必须在**动任何文件之前**全部校验通过。
 * 缺 sha256 或摘要不匹配一律整批拒绝，绝不"先验前几个、边验边覆盖"。
 */
/**
 * 回滚一批已应用的补丁条目。抽成纯函数（文件操作可注入）是为了能在单测里
 * 构造"第二个文件还原失败"这种 Windows 上很常见、但本机很难稳定复现的场景。
 *
 * @param {Array<{dest:string, backedUpTo:string|null}>} applied
 * @returns {{restored:number, removed:number, failed:number, complete:boolean, failures:Array}}
 */
export function rollbackApplied(applied, { rename = fs.renameSync, rm = fs.rmSync, log = null } = {}) {
  let restored = 0;
  let removed = 0;
  let failed = 0;
  const failures = [];
  for (const record of [...(Array.isArray(applied) ? applied : [])].reverse()) {
    try {
      if (record?.backedUpTo) {
        rename(record.backedUpTo, record.dest);
        restored += 1;
      } else {
        rm(record.dest, { force: true });
        removed += 1;
      }
    } catch (error) {
      failed += 1;
      if (failures.length < 5) failures.push({ dest: record?.dest, error: String(error?.message ?? error) });
      try { log?.(`回滚失败（保留备份）：${record?.dest}：${error?.message ?? error}`); } catch { /* ignore */ }
    }
  }
  return { restored, removed, failed, complete: failed === 0, failures };
}

export async function applyPatchFromStaging({ staging, appDir, backupDir, applied: appliedOut = null }) {
  const manifest = JSON.parse(fs.readFileSync(path.join(staging, 'manifest.json'), 'utf8'));
  const appDirBase = path.resolve(appDir);
  const stagingBase = path.resolve(staging);

  // 预校验（只读，不落盘）：路径 + sha256 必须全部合法。
  const files = (Array.isArray(manifest.files) ? manifest.files : []).map((item) => {
    const safe = safeRel(item?.path, appDirBase, stagingBase);
    const expected = String(item?.sha256 ?? '').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expected)) {
      throw new Error(`补丁文件缺少合法 sha256（拒绝应用）：${item?.path}`);
    }
    let st;
    try { st = fs.lstatSync(safe.src); } catch { throw new Error(`补丁文件缺失：${item?.path}`); }
    if (!st.isFile()) throw new Error(`补丁来源不是普通文件：${item?.path}`);
    return { ...safe, rel: String(item.path), expected };
  });
  const deletions = (Array.isArray(manifest.deletions) ? manifest.deletions : [])
    .map((rel) => safeRel(rel, appDirBase, stagingBase));
  for (const file of files) {
    const actual = await sha256File(file.src);   // staging 内文件名已经过 safeRel，不会逃逸
    if (actual !== file.expected) throw new Error(`补丁文件校验失败：${file.rel}`);
  }

  // 2026-11-29（LIFECYCLE BUG-1）：全部校验通过后才归档上次崩溃残留的备份。
  // patch 的 backupDir 是 rootDir/.update-old/app，逐文件 rename 会覆盖已有备份；
  // 归档到安装根（path.dirname 两次），不落在 .update-old 内以免被下轮 full 删除。
  // 放在 sha256 校验之后：坏包直接被拒，不会白白触发归档（fail-safe 顺序）。
  archiveStaleBackup(backupDir, logLine, path.dirname(path.dirname(backupDir)));

  // 2026-12-07 修（BUG-01）：回滚账本必须由调用方持有 —— 版本校验在替换之后才做，
  // 若发现装进去的是旧包/标错版本，applyOnce 需要这份账本把已替换的文件还原。
  // 与 full 的 `moved` 出参同口径：中途抛错时 return 不执行，局部账本会丢失。
  const applied = Array.isArray(appliedOut) ? appliedOut : [];   // {dest, backedUpTo|null, deleted:true?}
  try {
    for (const { dest, segs } of deletions) {
      if (fs.existsSync(dest)) {
        const bak = path.join(backupDir, ...segs);
        fs.mkdirSync(path.dirname(bak), { recursive: true });
        fs.renameSync(dest, bak);
        applied.push({ dest, backedUpTo: bak });
      }
    }
    for (const { dest, segs, src } of files) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      let backedUpTo = null;
      if (fs.existsSync(dest)) {
        backedUpTo = path.join(backupDir, ...segs);
        fs.mkdirSync(path.dirname(backedUpTo), { recursive: true });
        fs.renameSync(dest, backedUpTo);
        // ⚠️ 2026-11-18 修（P0）：必须在**原文件离开安装目录之后、复制新文件之前**
        //   就登记回滚账本。原实现把 push 放在 copyFileSync 之后，一旦 copy 抛错
        //   （杀软锁文件 EBUSY / 磁盘满 ENOSPC），这个文件既不在安装目录、也不在
        //   applied 里 —— 回滚不会还原它，用户下次启动直接"关键文件缺失"。
        applied.push({ dest, backedUpTo });
      } else {
        applied.push({ dest, backedUpTo: null });
      }
      fs.copyFileSync(src, dest);
    }
  } catch (error) {
    // 回滚：有备份的还原备份，没有备份（新建文件）的删掉。
    // 2026-12-04：回滚失败不能再静默吞掉 —— 调用方要据此写 rolledBackPartial，
    // 否则界面会说"已自动还原"而实际有文件只留在 .update-old 里。
    const rb = rollbackApplied(applied, { log: logLine });
    error.rolledBack = rb.restored;
    error.rolledBackRemoved = rb.removed;
    error.rolledBackPartial = !rb.complete;
    error.rollbackFailed = rb.failed;
    error.rollbackFailures = rb.failures;
    throw error;
  }
  return { files: (manifest.files || []).length, deletions: (manifest.deletions || []).length, version: manifest.version };
}

/**
 * 递归把 srcDir 里的文件补进 destDir（已存在的不动）。
 *
 * ⚠️ 2026-11-22 修（P0）：这里**不能再吞 copy 失败**。
 *   旧实现把 copy 失败直接吞掉（空 catch），会在磁盘配额/杀软占用时静默少拷一个文件；
 *   调用方随后写 `ok:true`，下次启动 janitor 就把 `.update-old` 唯一完整备份删掉。
 *   现在收集失败并在 preserveUserDir 里抛错 → 助手 catch 会 rollbackFull，
 *   下一次启动看到 `ok:false` 也会保留 `.update-old`。
 */
function mergeMissing(srcDir, destDir) {
  const result = { copied: 0, failed: [] };
  let entries = [];
  try { entries = fs.readdirSync(srcDir, { withFileTypes: true }); } catch (error) {
    throw new Error(`读取旧数据目录失败：${srcDir}：${error?.message ?? error}`);
  }
  for (const entry of entries) {
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(dest, { recursive: true });
      const sub = mergeMissing(src, dest);
      result.copied += sub.copied;
      result.failed.push(...sub.failed);
    } else if (!fs.existsSync(dest)) {
      try {
        fs.copyFileSync(src, dest);
        result.copied += 1;
      } catch (error) {
        result.failed.push({ src, dest, error: String(error?.message ?? error) });
      }
    }
  }
  return result;
}

/**
 * 纵深防御：无论打包是否失误，staging 里绝不可带用户数据目录（data / plugin-data）。
 * 这些目录在打包布局下位于 resources/app/data（与 release-preflight 的排除口径对齐），
 * 也可能被部署者用 QQ_AGENT_DATA_DIR 重定向到根级。先把它们从 staging 抹掉，
 * 后面 rename 整包时才不会用包的空/默认 data 覆盖用户的运行时数据。
 */
function stripUserDirs(dir, rootDir = '') {
  // 2026-12-06（P2）：staging 绝不能是安装根本身，否则下面第一行就会删掉
  // <root>/data、<root>/plugin-data；此判断放在任何 rmRf 之前。
  if (rootDir && path.resolve(String(dir || '')) === path.resolve(String(rootDir))) {
    throw new Error('更新暂存目录不能是安装根，已拒绝清理用户数据目录');
  }
  for (const name of ['data', 'plugin-data']) {
    rmRf(path.join(dir, name));
  }
  // 打包布局下数据在 resources/app/ 下；同样剔除，避免随整包 resources 替换进来。
  const appDir = path.join(dir, 'resources', 'app');
  if (fs.existsSync(appDir)) {
    for (const name of ['data', 'plugin-data']) rmRf(path.join(appDir, name));
  }
}

/** target 是否严格位于 root 内（等于 root 不算“内”）。 */
function isPathInsideRoot(root, target) {
  try {
    const rootAbs = path.resolve(String(root || ''));
    const targetAbs = path.resolve(String(target || ''));
    if (!rootAbs || rootAbs === targetAbs) return false;
    const rel = path.relative(rootAbs, targetAbs);
    return Boolean(rel) && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
  } catch { return false; }
}

/**
 * 2026-12-06（P2）：更新助手对 pending 的最后一道路径闸。
 *
 * 只信 `isValidPending` 不够：它只要求三个路径是字符串、不是系统目录，
 * 于是 `staging = 安装根` 也能通过。applyFullFromStaging 随后会先
 * stripUserDirs(staging)，把安装根下的 data/、plugin-data 删掉，回滚账本
 * 里却没有它们。这里在真正等待/替换之前做 fail-closed 检查：
 *   · pending.rootDir 必须就是 argv 的 --root；
 *   · staging 必须是安装根下的专用目录 `<root>/.update-staging`；
 *   · appDir 必须是当前布局的应用目录（打包 = root/resources/app，开发 = root）；
 *   · exe 必须在安装根内（开发态允许 helper 自己的 process.execPath）。
 *
 * @param {object} pending
 * @param {string} rootDir
 * @returns {boolean}
 */
export function isSafePendingForRoot(pending, rootDir) {
  try {
    const root = path.resolve(String(rootDir || ''));
    if (!root || !fs.statSync(root).isDirectory()) return false;
    const rootReal = fs.realpathSync(root);
    if (path.resolve(String(pending?.rootDir || '')) !== root) return false;
    const staging = path.resolve(String(pending?.staging || ''));
    if (staging !== path.join(root, A.staging)) return false;
    // realpath 必须仍指向同一个专用目录：挡住 `.update-staging` 被替换成
    // 指向 data/ 或安装根外的 junction/symlink。
    if (path.resolve(fs.realpathSync(staging)) !== path.join(rootReal, A.staging)) return false;
    const appDir = path.resolve(String(pending?.appDir || ''));
    const packagedApp = path.join(root, 'resources', 'app');
    const expectedApp = fs.existsSync(path.join(packagedApp, 'package.json')) ? packagedApp : root;
    if (appDir !== path.resolve(expectedApp)) return false;
    if (pending?.exe) {
      const exe = path.resolve(String(pending.exe));
      const ownExe = path.resolve(process.execPath);
      if (exe !== ownExe) {
        if (!isPathInsideRoot(root, exe)) return false;
        const exeReal = fs.realpathSync(exe);
        if (!isPathInsideRoot(rootReal, exeReal) || !fs.statSync(exeReal).isFile()) return false;
      }
    }
    return true;
  } catch { return false; }
}

/**
 * 直接调用 applyFullFromStaging 时的兜底：staging 不能等于/包住安装根，
 * 落在安装根内时只能是专用 `.update-staging`。外部临时目录仍允许（测试与
 * 旧调用方需要），但真实 helper 入口由 isSafePendingForRoot 强制专用目录。
 * @param {string} staging
 * @param {string} rootDir
 * @returns {string} resolve 后的 staging
 */
export function assertStagingForRoot(staging, rootDir) {
  const root = path.resolve(String(rootDir || ''));
  const st = path.resolve(String(staging || ''));
  if (!root || !st) throw new Error('更新暂存目录路径为空');
  if (st === root) throw new Error('更新暂存目录不能是安装根（拒绝先删 data/plugin-data）');
  if (!isPathInsideRoot(root, st) || st !== path.join(root, A.staging)) {
    throw new Error(`更新暂存目录必须是安装根下的 ${A.staging}，拒绝 ${st}`);
  }
  // realpath 再确认一次：`.update-staging` 被替换成 junction/symlink 时，
  // 路径字符串仍合格，但 stripUserDirs 会跑到目标目录里删 data/plugin-data。
  let realOk = true;
  try {
    const rootReal = fs.realpathSync(root);
    const stReal = fs.realpathSync(st);
    realOk = path.resolve(stReal) === path.join(rootReal, A.staging);
  } catch { /* 目录尚不存在：交给 applyFullFromStaging 的结构校验报错 */ }
  if (!realOk) throw new Error('更新暂存目录的 realpath 越界');
  // 反向嵌套（root 位于 staging 内）同样会破坏后续替换。
  if (isPathInsideRoot(st, root)) throw new Error('安装根不能位于更新暂存目录内');
  return st;
}

/** 把上一次安装里的用户数据目录整体覆盖回新安装（用户优先，绝不丢失）。 */
function preserveUserDir(backupDir, rootDir, rel) {
  const oldDir = path.join(backupDir, rel);
  if (!fs.existsSync(oldDir)) return;
  const newDir = path.join(rootDir, rel);
  if (!rmRf(newDir)) {
    throw new Error(`更新回灌用户数据失败：无法清理新安装的数据目录 ${rel}（可能有文件被占用）`);
  }
  fs.mkdirSync(newDir, { recursive: true });
  // 此刻 newDir 为空，等价于把用户数据整体复制回来。
  // mergeMissing 收集失败；任一失败都必须中止更新并回滚，绝不能带着残缺数据
  // 写 ok:true —— 否则 janitor 会把 .update-old 里的完整备份删掉。
  const result = mergeMissing(oldDir, newDir);
  if (result.failed.length) {
    const first = result.failed[0];
    throw new Error(`更新回灌用户数据失败：${result.failed.length} 个文件复制失败`
      + `（例如 ${path.relative(backupDir, first.src)}：${first.error}）；`
      + '已中止替换，旧数据保留在 .update-old');
  }
}

/** 读取新版随包分发的内置模块目录名（plugin / skill 分开）。读不到就按空集处理。 */
function readBuiltinModuleDirs(appDir) {
  const out = { plugin: new Set(), skill: new Set() };
  try {
    const j = JSON.parse(fs.readFileSync(path.join(appDir, 'builtin-modules.json'), 'utf8'));
    for (const m of (Array.isArray(j?.modules) ? j.modules : [])) {
      const kind = m?.kind === 'skill' ? 'skill' : 'plugin';
      const dir = String(m?.dir || m?.id || '').trim();
      if (dir) out[kind].add(dir);
    }
  } catch { /* 新包没有基线文件：全部按第三方处理（宁可多保留） */ }
  return out;
}

/**
 * 全量更新时保留用户**自己安装的**扩展。
 *
 * ⚠️ 2026-11-23 修（新发现的数据丢失）：full 模式会把整个 resources/ 换成新包，
 *   旧 resources/app/plugins、skills 随之进 .update-old，而 preserveUserDir 只回灌
 *   data / plugin-data / overrides / backup —— 用户从市场或本地导入的第三方插件、
 *   技能在更新后全部消失。这里按新版 builtin-modules.json 区分：
 *     · 内置目录：用新版（保证程序升级）；
 *     · 非内置目录且新包没有同名：从 .update-old 复制回来；
 *     · 新包已经有同名目录：不覆盖（避免把新版内置/新目录顶掉）。
 * 复制失败直接抛错 → 调用方回滚整次更新，旧文件仍完整留在 .update-old。
 */
function preserveUserModules(backupDir, rootDir) {
  const oldApp = path.join(backupDir, 'resources', 'app');
  const newApp = path.join(rootDir, 'resources', 'app');
  if (!fs.existsSync(oldApp) || !fs.existsSync(newApp)) return [];
  const builtin = readBuiltinModuleDirs(newApp);
  // 旧版内置目录名也要读：新版删掉的内置模块不能因为"旧目录还在 plugins/"就被
  // 当成第三方扩展又复制回来（否则升级后删掉的旧模块会永远复活）。
  const oldBuiltin = readBuiltinModuleDirs(oldApp);
  const copied = [];
  for (const kind of ['plugin', 'skill']) {
    const rel = kind === 'plugin' ? 'plugins' : 'skills';
    const oldBase = path.join(oldApp, rel);
    const newBase = path.join(newApp, rel);
    let ents = [];
    try { ents = fs.readdirSync(oldBase, { withFileTypes: true }); } catch { continue; }
    for (const ent of ents) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
      if (builtin[kind].has(ent.name) || oldBuiltin[kind].has(ent.name)) continue; // 内置：用新版
      if (fs.existsSync(path.join(newBase, ent.name))) continue; // 新包已有同名：不覆盖
      try {
        fs.mkdirSync(newBase, { recursive: true });
        fs.cpSync(path.join(oldBase, ent.name), path.join(newBase, ent.name), { recursive: true });
        copied.push(`${rel}/${ent.name}`);
      } catch (error) {
        throw new Error(`更新时保留用户扩展失败（${rel}/${ent.name}：${error?.message ?? error}）；`
          + '已中止更新，旧文件保留在 .update-old');
      }
    }
  }
  return copied;
}

/** full 包必须具备的条目（相对 staging 根）。缺一个就说明包结构不对。 */
export const REQUIRED_FULL_ENTRIES = [
  'QQ Agent.exe',
  'resources/app/package.json',
  'resources/app/electron/main.js'
];

/**
 * full 模式的包结构校验（B8，2026-11-12 审查）。
 *
 * 为什么必须在 rename 之前校验：full 替换是**逐条目挪走旧文件**，一旦开始就没有
 * "撤销"以外的退路。历史事故的形态是"多了/少了一层目录"（比如压缩工具把整包
 * 套进了 `QQ Agent/` 子目录，或者只压了 resources/）—— 那样替换完成后安装根
 * 里没有 exe，用户双击就是一个空文件夹。这里先看清结构，不合格就原地抛错，
 * 一个文件都不动（调用方只清理 staging 之外的东西，见 runAsHelper 的 catch）。
 *
 * @param {string} staging 解压后的整包目录
 * @throws {Error} 结构不完整 / package.json 坏 / 声明的 main 不存在
 */
export function assertFullPackageStructure(staging) {
  const missing = REQUIRED_FULL_ENTRIES.filter((rel) => !fs.existsSync(path.join(staging, ...rel.split('/'))));
  if (missing.length) {
    throw new Error(`更新包结构不完整（缺少 ${missing.join('、')}）：可能是压缩时多了或少了一层目录，`
      + '已中止替换，现有文件未做任何改动');
  }
  const pkgPath = path.join(staging, 'resources', 'app', 'package.json');
  let pkg = null;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (error) {
    throw new Error(`更新包里的 resources/app/package.json 无法解析（${String(error?.message ?? error)}），已中止替换`);
  }
  const main = String(pkg?.main || '').trim();
  if (!main) {
    throw new Error('更新包的 package.json 没有 main 字段（Electron 起不来），已中止替换');
  }
  if (!fs.existsSync(path.join(staging, 'resources', 'app', ...main.split('/')))) {
    throw new Error(`更新包的 package.json 声明的入口（${main}）在包里不存在，已中止替换`);
  }
  return { main };
}

/**
 * full 模式：staging 是整包布局，逐条目与安装根对位替换。
 * 冲突条目先挪进 .update-old/（rename 同卷即时完成），再移入 staging 条目。
 * 返回 { moved:number, entries:[{name, backedUp}] }；entries 是回滚必需的账本
 * （backedUp:false 的条目是"新版本独有"，回滚时必须删掉，见 rollbackFull）。
 * 出错时由调用方执行回滚。
 *
 * ⚠️（2026-11-17 修 A2 异常路径）entries 账本通过 `moved` 参数**由调用方持有**：
 *   原先 moved 是本函数内的局部数组，替换中途 fs.renameSync 抛错时
 *   `return { entries: moved }` 不执行，调用方拿到的 fullEntries 仍是 []，
 *   rollbackFull 就删不掉已经挪进安装根的"新版本独有"条目 → 半新半旧起不来。
 *   改成传入后，每挪一个条目就同步 push 进调用方的数组，异常时账本不丢。
 *
 * ── 用户数据保护（2026-11-12 复查修订）────────────────────────────────────
 * 数据目录（data / plugin-data）既可能在根级（QQ_AGENT_DATA_DIR 重定向时），
 * 也可能在 resources/app/ 下（默认 ROOT=resources/app）。full 是整包替换，
 * 必须先 stripUserDirs 把包里的数据目录剔掉，再用 preserveUserDir 把旧版本
 * 的用户数据整体覆盖回新安装 —— 否则新包自带的空/默认 data 会把用户数据覆盖掉。
 */
export function applyFullFromStaging({ staging, rootDir, backupDir, moved: movedOut }) {
  // 2026-12-06（P2）：先验 staging 与安装根的关系，再碰任何文件。staging=root
  // 时 stripUserDirs(staging) 会先删除 data/plugin-data，而回滚账本不含这些。
  const safeStaging = assertStagingForRoot(staging, rootDir);
  // ⚠️ 结构校验必须在 rmRf(backupDir) **之前**：清掉 .update-old 之后再发现包不对，
  // 连上一次更新的备份都没了（B8）。
  assertFullPackageStructure(safeStaging);
  // 2026-11-29（LIFECYCLE BUG-1）：若 .update-old 非空，说明上次助手在替换中途
  // 被杀、janitor 保留下来的**唯一旧版本备份**。先归档再清，不能 rmRf 掉。
  // 归档失败会抛错中止更新（fail-closed），宁可不更新也不销毁唯一副本。
  archiveStaleBackup(backupDir);
  rmRf(backupDir);
  fs.mkdirSync(backupDir, { recursive: true });
  stripUserDirs(safeStaging, rootDir);
  // 账本调用方传入、原地 push：异常中断时调用方仍持有已完成的条目（见上方说明）。
  // 兼容旧调用（不传 movedOut）：退回函数内局部数组，返回值照旧带 entries。
  const moved = Array.isArray(movedOut) ? movedOut : [];
  const entries = fs.readdirSync(safeStaging, { withFileTypes: true });
  for (const entry of entries) {
    const src = path.join(safeStaging, entry.name);
    const dest = path.join(rootDir, entry.name);
    if (fs.existsSync(dest)) {
      fs.renameSync(dest, path.join(backupDir, entry.name));
      moved.push({ name: entry.name, backedUp: true });
    } else {
      moved.push({ name: entry.name, backedUp: false });
    }
    fs.renameSync(src, dest);
  }
  // 用户数据兜底：根级与 resources/app 级都护（位置取决于部署方式）。
  // 除 data/plugin-data 外，启动组合层、便携 QQ 副本/登录数据、代码备份
  // 也都是用户资产；旧版只回灌前两项，全量更新会把它们随 .update-old 一起删掉。
  for (const rel of [
    'data', 'plugin-data',
    'resources/app/data', 'resources/app/plugin-data',
    'resources/app/overrides',
    'resources/app/runtime/qq-portable',
    'resources/app/runtime/qq-portable-data',
    'resources/app/backup',
    'backup'
  ]) {
    preserveUserDir(backupDir, rootDir, rel);
  }
  // 用户从市场/本地安装的第三方插件、技能不在上面这张"数据目录"清单里，
  // 但同样是用户资产：按新版内置清单区分后复制回来（见函数注释）。
  const preservedModules = preserveUserModules(backupDir, rootDir);
  if (preservedModules.length) {
    console.log(`[update] 已保留 ${preservedModules.length} 个用户安装的扩展：${preservedModules.join('、')}`);
  }
  return { moved: moved.length, entries: moved, preservedModules };
}

/**
 * full 失败回滚：把 .update-old 里的条目挪回根目录，并删掉"新版本独有"的条目。
 *
 * ⚠️ 为什么必须回收新增条目（A2，2026-11-12 审查）：applyFullFromStaging 会记录
 * `backedUp:false`（旧安装里根本没有这个条目，比如新版本新增的 `locales/` 或
 * 改了名的 `resources/app.asar`）。回滚只还原备份的话，这些新条目会留在安装根里，
 * 和回滚后的旧 exe/resources 混在一起 —— 典型表现是"回滚了但还是起不来"。
 *
 * @param {{rootDir:string, backupDir:string, moved?:Array<{name:string,backedUp:boolean}>}} input
 * @returns {{restored:number, removed:number, complete:boolean}}
 *          complete=false 表示仍有条目没能回滚（要让人知道这是"部分回滚"）
 */
export function rollbackFull({ rootDir, backupDir, moved = [] }) {
  let entries = [];
  let readFailed = false;
  try { entries = fs.readdirSync(backupDir, { withFileTypes: true }); } catch { readFailed = true; }
  let restored = 0;
  let failed = 0;
  for (const entry of entries) {
    const bak = path.join(backupDir, entry.name);
    const dest = path.join(rootDir, entry.name);
    try {
      if (fs.existsSync(dest)) rmRf(dest);
      fs.renameSync(bak, dest);
      restored += 1;
    } catch { failed += 1; }
  }
  // 新增条目：旧安装里没有 → 回滚时必须删掉，否则新文件与旧目录混在一起。
  // "本来就不存在"的条目不算回收成功（P3-3）：旧写法直接把 rmRf 的 true 计进 removed，
  // 于是日志里的"回收 N 个"会虚高（rmRf 对不存在的路径也返回 true），排障时误判。
  let removed = 0;
  for (const record of Array.isArray(moved) ? moved : []) {
    if (!record || record.backedUp !== false || !record.name) continue;
    const target = path.join(rootDir, record.name);
    if (!fs.existsSync(target)) continue;
    if (rmRf(target)) removed += 1;
    else failed += 1;
  }
  return { restored, removed, complete: !readFailed && failed === 0 };
}


function writeResult(rootDir, data) {
  try {
    fs.writeFileSync(path.join(rootDir, A.result), JSON.stringify({ ...data, at: Date.now() }, null, 2), 'utf8');
  } catch { /* ignore */ }
}

/** 启动新应用（仅 electron 打包/开发模式下；headless 由用户手动启动）。 */
function relaunchApp(exe, rootDir) {
  try {
    // 2026-12-06（P2）：pending.exe 是跨进程输入，绝不能直接 spawn 任意路径。
    // 只允许安装根内的 exe；开发态 helper 自己就是 node_modules 里的 electron.exe，
    // 额外放行 process.execPath（不是用户可控的 pending 值）。
    const target = path.resolve(String(exe || ''));
    const ownExe = path.resolve(process.execPath);
    if (target !== ownExe && !isPathInsideRoot(rootDir, target)) {
      logLine(`拒绝拉起安装根之外的 exe：${target}`);
      return false;
    }
    // ⚠️ 助手进程自身是以 ELECTRON_RUN_AS_NODE=1 跑的（exe 当 node 用），spawn 的
    // 默认 env 会把这个变量原样继承下去 —— 新 exe 一启动就会以纯 node 模式运行，
    // GUI 应用根本起不来（2026-11-12 复查发现的致命 bug）。必须显式清掉再拉起。
    // 其余环境变量（QQ_AGENT_PROFILE / QQ_AGENT_DATA_DIR 等）原样保留：
    // 多实例场景下更新重启后必须还落在原来的 profile 上。
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(target, [], { detached: true, stdio: 'ignore', cwd: path.dirname(target), env, windowsHide: false });
    // 2026-11-24 修（P2）：spawn 失败（exe 被删/权限不足）走的是异步 'error'
    //   事件，不是同步 throw —— 原来的 try/catch 抓不到，relaunchApp 照样
    //   返回 true，用户以为重启成功，实际新版本永远起不来。
    child.on('error', (e) => {
      // 异步事件无法同步返回给调用方，但至少不再"静默失败"——
      //   日志会写明请手动启动，用户不会以为重启已经成功。
      logLine(`拉起新版本失败（${String(e?.message ?? e)}），请手动启动`);
    });
    child.unref();
    return true;
  } catch (error) {
    logLine(`拉起新版本失败（${String(error?.message ?? error)}），请手动启动`);
    return false;
  }
}

/**
 * 助手进程主入口：等应用退出 → 应用更新 → 重启 → 清标记 → 退出。
 * @param {string[]} [argv]      命令行参数（默认 process.argv；测试可传）
 * @param {{pendingWaitMs?:number, heartbeatMs?:number}} [opts] 只给测试用：
 *        pendingWaitMs 默认 10s（等 pending 落盘），heartbeatMs 默认 5s（锁心跳周期）。
 */
export async function runAsHelper(argv = process.argv, opts = {}) {
  const pidIdx = argv.indexOf('--pid');
  const pid = pidIdx >= 0 ? Number(argv[pidIdx + 1]) : null;
  // 安装根由调用方显式传入（self-update.js spawnHelper）。路径推断不可靠：
  // 打包布局 appDir=<root>/resources/app，脚本在 electron/ 下，倒推层数随布局漂移。
  const rootIdx = argv.indexOf('--root');
  const rootDir = rootIdx >= 0 ? argv[rootIdx + 1] : '';
  if (!rootDir || !fs.existsSync(rootDir)) {
    logLine('缺少有效的 --root 参数，退出');
    return 1;
  }

  // 防御性单实例检查（P2-1，2026-11-12 QA 回归）：锁里是**另一个仍存活**的助手 →
  // 立刻退出，绝不重复执行替换。正常情况下父进程已经拦住了，这里是"父进程被绕过 /
  // 手动重复拉起 / 锁文件被人为改写"时的最后一道闸。注意：这里不能动别人的锁。
  // "存活"必须用 isHelperLive（pid+心跳+镜像），与主进程同一口径 —— 两边各判各的
  // 正是上一轮事故的形态。
  const lockedPid = readHelperPid(rootDir);
  if (lockedPid && lockedPid !== process.pid && isHelperLive(rootDir)) {
    logLine(`已有另一个更新助手在运行（pid=${lockedPid}），本次退出以避免重复替换`);
    return 1;
  }

  // 锁心跳（2026-11-12 QA 第二轮 P1）：从进入等待到替换完成、直到进程退出，
  // 全程每 5 秒把锁里的 at 推进一次。三段时间（等 pending / 等应用退出 / 真正替换）
  // 都覆盖到，所以挂在 applyOnce 外层而不是里面某一段。
  // unref：这个定时器只是"给别的进程看的信号"，不该拖住退出流程。
  const heartbeat = setInterval(() => {
    refreshHelperLock(rootDir, process.pid);
  }, opts.heartbeatMs ?? HELPER_HEARTBEAT_MS);
  heartbeat.unref?.();

  try {
    return await applyOnce({ rootDir, pid, pendingWaitMs: opts.pendingWaitMs });
  } finally {
    // 三条出口（成功 / 失败 / 等 pid 超时）都必须停心跳并放锁，否则应用会永远被判
    // "助手还在"（直到 10 分钟心跳过期才自愈）。
    clearInterval(heartbeat);
    if (clearHelperLock(rootDir, process.pid)) logLine('已释放更新助手锁');
  }
}

// 旧 pid 退出后，用户可能在崩溃自愈/手动双击后立刻重新启动了应用。
// 更新助手若这时继续替换，会把正在运行的新实例的文件换掉（进程运行中替换
// 目录 = 未定义行为，轻则新实例功能错乱，重则下次启动直接坏）。
// 这里在真正替换前，用实例锁里的 pid + 镜像名确认"没有另一个活着的实例"。
const OTHER_INSTANCE_GRACE_MS = 2000;

/**
 * 2026-11-29 修（MULTI-5）：枚举所有可能放实例锁的数据目录。
 *
 * 原实现只扫 QQ_AGENT_DATA_DIR / root/data / root/resources/app/data 三处，
 * 漏掉 QQ_AGENT_PROFILE=N 推导出的 data-N/。助手进程环境里带着 PROFILE=2
 * 的兄弟实例，却没有显式 QQ_AGENT_DATA_DIR；profile-2 实例在旧 pid 退出后的
 * 宽限期内重开时，它的锁写在 data-2/qq-agent.lock —— 旧逻辑看不见，于是
 * 助手会把正在运行的 profile-2 进程的模块文件换掉。
 *
 * 不靠"枚举已知 profile id"猜，直接扫安装根下所有以 data 开头的子目录
 * （含 data-2、data-3 以及便携布局 root/resources/app 下的 data 系列），
 * 凡是含 qq-agent.lock 的都纳入；再加上显式 QQ_AGENT_DATA_DIR。
 * 只读列目录，失败时静默跳过。
 * @param {string} rootDir
 * @returns {string[]}
 */
function discoverInstanceDataDirs(rootDir) {
  const out = [];
  const seen = new Set();
  const push = (d) => {
    const abs = path.resolve(String(d || ''));
    if (!abs || seen.has(abs)) return;
    seen.add(abs);
    out.push(abs);
  };
  push(String(process.env.QQ_AGENT_DATA_DIR || '').trim());
  // 安装根本身与便携布局的资源根，都要扫 data*/
  const bases = [rootDir, path.join(rootDir, 'resources', 'app')];
  for (const base of bases) {
    let entries = [];
    try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (!ent.isDirectory() || !/^data(?:-\d+)?$/i.test(ent.name)) continue;
      const dir = path.join(base, ent.name);
      try {
        if (fs.existsSync(path.join(dir, 'qq-agent.lock'))) push(dir);
      } catch { /* 探测失败跳过 */ }
    }
  }
  return out;
}

/**
 * 等一小段时间，看是否有"别的新实例"已经起来。
 * @param {string} rootDir 安装根目录
 * @param {number|null} oldPid 刚退出的旧 pid（它自己的锁不算）
 * @param {{graceMs?:number, dataDirs?:string[]}} [opts] 测试注入
 * @returns {Promise<number>} 仍存活的新实例 pid；没有则 0
 */
async function findOtherInstance(rootDir, oldPid, { graceMs = OTHER_INSTANCE_GRACE_MS, dataDirs = null } = {}) {
  const dirs = (Array.isArray(dataDirs) && dataDirs.length)
    ? dataDirs
    : discoverInstanceDataDirs(rootDir);
  const startedAt = monotonicNow();
  const grace = Math.max(0, Number(graceMs) || 0);
  do {
    for (const dir of dirs) {
      let raw = null;
      try {
        const text = fs.readFileSync(path.join(dir, 'qq-agent.lock'), 'utf8').trim();
        raw = JSON.parse(text);
      } catch { continue; }
      const pid = Number(raw?.pid ?? raw);
      if (!Number.isFinite(pid) || pid <= 0) continue;
      if (pid === Number(oldPid) || pid === process.pid) continue;
      if (!isPidAlive(pid)) continue;
      // 锁里的镜像名与当前 pid 对得上才算"新实例"；对不上是 PID 被复用。
      const want = String(raw?.image || '').trim().toLowerCase();
      let img = '';
      try { img = String(processImageName(pid) || '').trim().toLowerCase(); } catch { /* 查不到则按存活处理 */ }
      if (want && img && want !== img) continue;
      return pid;
    }
    await new Promise((r) => setTimeout(r, 200));
  } while (monotonicNow() - startedAt < grace);
  return 0;
}

/** 测试用：直接验证"新实例检测"（生产代码不要用）。 */
export function __findOtherInstanceForTest(rootDir, oldPid, opts = {}) {
  return findOtherInstance(rootDir, oldPid, opts);
}

/**
 * 读取一次安装目录里的实际版本号（resources/app/package.json）。
 * 更新助手是最后一道闸：包"看起来应用成功"不等于装进去的真是目标版本。
 */
function readInstalledVersion(appDir) {
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
    return String(doc?.version || '').trim().replace(/^v/i, '');
  } catch {
    return '';
  }
}

/** 版本号统一去掉 v 前缀后比较（release tag 与 package.json 写法可能不同）。 */
function normalizeVersion(v) {
  return String(v || '').trim().replace(/^v/i, '');
}

/** 应用完成后核对版本；不一致直接抛错，让调用方走已有的回滚路径。 */
export function assertAppliedVersion(pending) {
  const want = normalizeVersion(pending?.targetVersion);
  if (!want) return;   // 老 pending 没有目标版本：不阻断
  const got = readInstalledVersion(pending.appDir);
  if (got !== want) {
    // 2026-12-07 修（BUG-01）：不再断言"已回滚" —— 回滚由调用方在 catch 中执行，
    // 且可能部分失败；真实结果以结果文件的 rolledBack / rolledBackPartial 为准。
    throw new Error(
      `更新后版本校验失败：目标是 ${want}，实际是 ${got || '(读不到 package.json)'}。` +
      '安装包可能是旧包 / 标错版本，正在回滚（结果以回滚记录为准）。'
    );
  }
  const base = normalizeVersion(pending.baseVersion);
  if (base && got === base) {
    throw new Error(`更新后版本仍停在 ${base}，本次更新没有生效，正在回滚。`);
  }
}

/**
 * 真正干活的这一段（从等 pending 到拉起新版本）。单独拆出来是为了让 runAsHelper
 * 能用 try/finally 统一放锁 —— 里面有 3 个 return 出口，逐个补 clearHelperLock 太容易漏。
 * @param {{rootDir:string, pid:number|null, pendingWaitMs?:number}} opts
 */
async function applyOnce({ rootDir, pid, pendingWaitMs }) {
  const pending = await waitForPendingMarker(rootDir, pendingWaitMs ?? PENDING_WAIT_MS);
  if (!pending) {
    logLine('没有有效的 .update-pending 标记，退出');
    return 1;
  }
  logLine(`待应用更新 type=${pending.type} → v${pending.targetVersion || '?'}`);

  // 2026-12-06（P2）：先验 pending 的路径安全，再等 pid / 动任何文件。
  // 不合法标记保持原样（不替攻击者清理证据），助手直接退出；下次需要人工处理。
  if (!isSafePendingForRoot(pending, rootDir)) {
    logLine('待应用更新标记的路径不合法（staging/appDir/exe 必须位于安装根内），已拒绝执行');
    return 1;
  }

  // 2026-11-24 修（P2）：--pid 缺失/非法时不能跳过等待直接替换 —— 那等于在
  //   应用还活着时覆盖它的文件，破坏运行中的实例。fail-open 改 fail-closed：
  //   拿不到可靠 pid 就放弃（标记保留，下次带正确参数再发起）。
  if (!pid || !Number.isFinite(pid) || pid <= 0) {
    logLine('缺少有效的 --pid 参数，放弃替换（应用可能仍在运行），标记已保留');
    return 1;
  }
  // 锁必须仍属于本进程。父进程是"先 claimHelperLock 再写 pending"，所以
  // pending 有效时锁要么已经存在，要么父进程/另一个助手已经接管 —— 后者
  // 绝不能再往下走（见 helperLockOwnedBy 的注释）。
  if (!helperLockOwnedBy(rootDir)) {
    logLine('更新助手锁已不属于本进程（可能已超时被接管/被清理），放弃本次替换且不碰 pending');
    return 1;
  }
  logLine(`等待应用进程（pid=${pid}）退出…`);
  const exited = await waitForPidExit(pid);
  if (!exited) {
    writeResult(rootDir, { ok: false, type: pending.type, version: pending.targetVersion, error: '应用进程 30 分钟未退出，助手放弃（标记已清理，可重新发起更新）' });
    clearPending(rootDir);
    return 1;
  }

  // 等待期间可能发生休眠/卡顿，锁被主进程按 10 分钟陈腐阈值清掉并被新助手
  // 接管。真正动文件前再确认一次；不是自己的锁就只退出，保留 pending/staging。
  if (!helperLockOwnedBy(rootDir)) {
    logLine('等待应用退出期间更新助手锁已被接管，放弃本次替换（不清 pending，避免破坏新锁主）');
    return 1;
  }

  // 2026-11-23 修（P2）：旧 pid 退出 ≠ 现在没有实例在跑。应用崩溃后用户
  //   可能已经重新打开，此时继续替换会破坏运行中的新实例。检测到就放弃。
  const other = await findOtherInstance(rootDir, pid);
  if (other) {
    logLine(`检测到应用已有新实例在运行（pid=${other}），放弃本次替换`);
    writeResult(rootDir, {
      ok: false, type: pending.type, version: pending.targetVersion,
      error: `检测到应用已有新实例在运行（pid=${other}），已放弃替换以免覆盖正在运行的进程。请关闭应用后重新发起更新。`
    });
    clearPending(rootDir);
    return 1;
  }

  // findOtherInstance 最多轮询 2 秒，同样可能跨过锁失效边界；这是最后一道
  // 动文件前的复核，失败只退出、不清理任何跨进程状态。
  if (!helperLockOwnedBy(rootDir)) {
    logLine('替换前复核发现更新助手锁已不属于本进程，放弃本次替换');
    return 1;
  }

  const backupDir = path.join(rootDir, A.old);
  // 回滚账本：full 替换过程中"新版本独有"的条目记在这里（backedUp:false），
  // 回滚时必须删掉它们（A2）。⚠️ 必须由本层创建并**传入** applyFullFromStaging，
  // 而不是等它 return：替换中途抛错时 return 不执行，局部账本会丢失（2026-11-17 修）。
  const fullEntries = [];
  // 2026-12-07 修（BUG-01）：patch 的回滚账本也必须在 try 外创建并传入 ——
  // 原实现账本是 applyPatchFromStaging 的局部变量，而 assertAppliedVersion 在其
  // 返回之后才校验版本；校验失败抛错时账本丢失，patch 分支又不回滚，导致
  // 旧包/标错版本的文件留在安装目录、错误文案却说"已回滚到原版本"。
  const patchEntries = [];
  try {
    if (pending.type === 'patch') {
      const summary = await applyPatchFromStaging({
        staging: pending.staging,
        appDir: pending.appDir,
        backupDir: path.join(backupDir, 'app'),
        applied: patchEntries
      });
      try {
        assertAppliedVersion(pending);
      } catch (verifyError) {
        // 版本不符：文件已替换，必须用账本还原，否则安装目录停留在错误版本。
        const rb = rollbackApplied(patchEntries, { log: logLine });
        verifyError.rolledBack = rb.restored;
        verifyError.rolledBackRemoved = rb.removed;
        verifyError.rolledBackPartial = !rb.complete;
        verifyError.rollbackFailed = rb.failed;
        throw verifyError;
      }
      writeResult(rootDir, { ok: true, type: 'patch', version: pending.targetVersion, ...summary, message: `补丁已应用（${summary.files} 个文件）` });
    } else {
      const summary = applyFullFromStaging({ staging: pending.staging, rootDir, backupDir, moved: fullEntries });
      assertAppliedVersion(pending);
      writeResult(rootDir, { ok: true, type: 'full', version: pending.targetVersion, moved: summary.moved, message: `全量替换完成（${summary.moved} 个条目）` });
    }
    logLine('更新应用完成');
  } catch (error) {
    logLine(`应用失败：${String(error?.message ?? error)}`);
    // full 失败尝试回滚；patch 的回滚在 applyPatchFromStaging 内部已完成
    if (pending.type === 'full') {
      const rb = rollbackFull({ rootDir, backupDir, moved: fullEntries });
      // rolledBackPartial=true：仍有条目没回滚成功，安装目录可能处在"半旧半新"。
      // janitor（A1）据此保留 .update-old 备份，绝不按"成功清理"处理。
      writeResult(rootDir, {
        ok: false,
        type: 'full',
        version: pending.targetVersion,
        error: String(error?.message ?? error),
        rolledBack: rb.restored,
        rolledBackRemoved: rb.removed,
        rolledBackPartial: !rb.complete
      });
      logLine(`已回滚 ${rb.restored} 个条目、回收 ${rb.removed} 个新增条目${rb.complete ? '' : '（部分回滚：仍有条目未能还原，备份保留在 .update-old）'}`);
    } else {
      writeResult(rootDir, {
        ok: false,
        type: 'patch',
        version: pending.targetVersion,
        error: String(error?.message ?? error),
        rolledBack: Number(error?.rolledBack) || 0,
        rolledBackRemoved: Number(error?.rolledBackRemoved) || 0,
        rolledBackPartial: error?.rolledBackPartial === true,
        rollbackFailed: Number(error?.rollbackFailed) || 0
      });
      if (error?.rolledBackPartial) {
        logLine('部分补丁文件未能自动还原，备份保留在 .update-old/app，请按提示手动恢复');
      }
    }
    rmRf(pending.staging);
    clearPending(rootDir);
    if (pending.electron && pending.exe && fs.existsSync(pending.exe)) relaunchApp(pending.exe, rootDir);
    return 1;
  }

  rmRf(pending.staging);
  clearPending(rootDir);
  if (pending.electron && pending.exe && fs.existsSync(pending.exe)) {
    relaunchApp(pending.exe, rootDir);
  } else {
    logLine('非 electron 环境：请手动启动应用完成更新');
  }
  return 0;
}

/**
 * 判定结果文件里的「部分回滚」标记。
 *
 * 为什么不能只写 `=== true`（P3-3，2026-11-12 QA 回归）：结果文件是**跨版本契约**，
 * 可能被手改、也可能由别的程序写入 `"true"` / `1`。旧写法只认布尔 true，于是
 * `rolledBackPartial: "true"` 会被当成"上次更新成功"→ janitor 把 .update-old 删掉，
 * 而实际处于半回滚状态 —— 这是"删掉唯一能救回安装目录的东西"，方向必须反过来：
 * 认出任何"看起来是 true"的写法都按部分回滚处理。
 *
 * @param {*} value
 * @returns {boolean}
 */
export function isRolledBackPartial(value) {
  if (value === true || value === 1) return true;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    return s === 'true' || s === '1';
  }
  return false;
}

/**
 * janitor：应用启动早期调用（electron/main.js）。清理上一次更新留下的残骸，
 * 并把上次的应用结果回给调用方（main.js 落日志）。
 * 只做同步、尽力而为的操作，绝不让它阻塞或搞崩启动链。
 */
export function runJanitor(rootDir, log = logLine) {
  const summary = { result: null, cleanedOld: false, clearedStalePending: false, keptOld: false, clearedHelperLock: false };
  // 1) 上次更新的结果：先读出来，**暂时不删**。等确认 .update-old 清理成功后
  // 再删结果文件；否则一次 rmRf 被占用就会让下次启动误判“更新失败”，
  // 永久保留几百 MB 的旧备份。
  const resultFile = path.join(rootDir, A.result);
  let resultReadable = false;
  try {
    if (fs.existsSync(resultFile)) {
      summary.result = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
      resultReadable = true;
    }
  } catch { /* 坏文件直接删 */ try { fs.rmSync(resultFile, { force: true }); } catch { /* ignore */ } }
  // 2) 旧版本备份（助手跑在旧镜像上删不掉，只能由新进程收尾）
  //
  // ⚠️ 只有**确认上次更新成功**才删（A1，2026-11-12 审查）。旧实现无条件 rmRf：
  //    更新失败 → 回滚了一部分 / 助手还没写完结果文件就崩了 → 新进程一启动
  //    就把唯一的一份旧文件备份删掉，事故现场直接销毁，用户再也回不去。
  //    读不出结果（没有文件/坏 JSON）同样按"未成功"处理 —— 保留成本只是占盘，
  //    删错的成本是安装目录再也修不回来。
  const oldDir = path.join(rootDir, A.old);
  // 部分回滚（任何"看起来是 true"的写法）一律按未成功处理（P3-3）。
  const partial = isRolledBackPartial(summary.result?.rolledBackPartial);
  const updateSucceeded = summary.result?.ok === true && !partial;
  try {
    if (fs.existsSync(oldDir)) {
      if (updateSucceeded) {
        summary.cleanedOld = rmRf(oldDir);
      } else {
        summary.keptOld = true;
        log('上次更新未成功（或没有可信的结果记录），保留 .update-old 备份待人工处理；'
          + '确认新版本可用后可手动删除该目录');
      }
    }
  } catch { /* ignore */ }
  // 结果文件只在“已成功且备份已清掉（或本来就没有备份）”时删除。
  // 清理失败则保留，下次启动继续尝试，避免把一次清理失败误报成更新失败。
  try {
    const oldStillThere = fs.existsSync(oldDir);
    // 更新失败：结果文件照旧删掉（备份保留，下次启动按“没有可信结果”继续保留）；
    // 更新成功但备份清理失败：保留结果文件，下次启动重试清理，不能误报成失败。
    if (resultReadable && (!updateSucceeded || !oldStillThere || summary.cleanedOld)) {
      fs.rmSync(resultFile, { force: true });
    }
  } catch { /* ignore */ }
  // 3) 超龄的待应用标记（助手挂了/超时放弃以外的残留）：清掉，避免永远挡住新更新
  try {
    const pendingFile = path.join(rootDir, A.pending);
    if (fs.existsSync(pendingFile)) {
      const stat = fs.statSync(pendingFile);
      if (expiredSinceFile(stat.mtimeMs, PENDING_MAX_AGE_MS)) {
        rmRf(path.join(rootDir, A.staging));
        fs.rmSync(pendingFile, { force: true });
        summary.clearedStalePending = true;
      }
    }
  } catch { /* ignore */ }
  // 3b) 孤儿 staging / 下载中间档（2026-11-28 修，审查 P3）：下载到一半进程被杀/
  //     断电时 pending 标记还没写（链路是"先下载校验、成功后才写标记"）—— 上面
  //     第 3 步"超龄标记连带清理"永远够不到它们，最多 ~150MB 残留。助手只在有
  //     pending 时工作：**无 pending 时存在的 staging/download 按定义是孤儿**，清掉。
  //     ⚠️ 2026-12-04：多开（QQ_AGENT_PROFILE）时多个实例共用一个安装目录，另一个
  //     实例可能正在下载/解压、pending 还没写。只按"无 pending"删会把它的在途文件
  //     删掉。改成：只有 staging / download 都超过 24 小时没动过才清理；刚写入的
  //     目录/文件一定保留。
  try {
    const pendingFile = path.join(rootDir, A.pending);
    if (!fs.existsSync(pendingFile)) {
      const FRESH_MS = 24 * 60 * 60 * 1000;
      const fresh = (target) => {
        try {
          const st = fs.statSync(target);
          if (!expiredSinceFile(st.mtimeMs, FRESH_MS)) return true;
          if (st.isDirectory()) {
            for (const entry of fs.readdirSync(target, { withFileTypes: true }).slice(0, 100)) {
              try {
                if (!expiredSinceFile(fs.statSync(path.join(target, entry.name)).mtimeMs, FRESH_MS)) return true;
              } catch { /* 子项在扫描时消失：继续 */ }
            }
          }
        } catch { /* 不存在 / 无权限：按不新鲜处理 */ }
        return false;
      };
      const staging = path.join(rootDir, A.staging);
      const download = path.join(rootDir, A.download);
      if (!fresh(staging) && !fresh(download)) {
        rmRf(staging);
        fs.rmSync(download, { force: true, recursive: true });
      }
    }
  } catch { /* ignore */ }
  // 4) 陈旧助手锁（配合 P2-1）：锁不再代表一个活着的助手 → 清掉。
  //    这里必须用 isHelperLive（pid + 心跳 + 镜像名），**不是** isPidAlive：助手被强杀后
  //    pid 会被系统复用给无关进程，只看存活就永远清不掉（2026-11-12 QA 第二轮 P1）。
  //    活着的助手绝不动（上一个助手可能还在等旧 pid 退出）。
  try {
    const lockPid = readHelperPid(rootDir);
    if (lockPid && !isHelperLive(rootDir)) {
      summary.clearedHelperLock = clearHelperLock(rootDir, lockPid);
    }
  } catch { /* ignore */ }
  if (summary.result) {
    const r = summary.result;
    // P3-2：ok:true 且 rolledBackPartial:true 时，上面已经打过「保留 .update-old 备份」，
    // 这里不能再打「上次更新成功」—— 两句话自相矛盾，排障的人会以为是两个不同事件。
    const success = r.ok === true && !partial;
    const line = success
      ? `上次更新成功：${r.type} → v${r.version || r.message || ''}（${r.message || ''}）`
      : `上次更新失败：${r.error || '未知原因'}${r.version ? `（目标 v${r.version}）` : ''}${r.rolledBack ? `（已回滚 ${r.rolledBack} 项）` : ''}`
        + `${partial ? '（部分回滚：仍有条目未还原，.update-old 已保留）' : ''}`;
    log(line);
  }
  return summary;
}

// 直接被当作脚本运行（ELECTRON_RUN_AS_NODE=1 exe self-update-apply.js --pid N）时执行。
const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  runAsHelper().then((code) => process.exit(code)).catch((error) => {
    logLine(`助手异常退出：${String(error?.stack || error)}`);
    process.exit(1);
  });
}
