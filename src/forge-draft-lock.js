import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { withinWindow } from './elapsed.js';
// 草稿级写入互斥（2026-10-28 审计修）。
//
// 为什么需要它：前端有 forgeBusy / upgradeBusy 两道界面守卫，但那只是**界面层** ——
// 刷新页面、开两个窗口、直接打接口都能绕过去。草稿是磁盘上的一堆文件，两个请求
// 同时往里写就是"谁后落盘谁说了算"，结果是文件清单与闸门结论对不上，而闸门结论
// 正是用户点「安装」的依据。
//
// 设计取舍：
//   · **草稿 id** 是进程内锁（各实例 DATA_DIR 独立，草稿本就不共享），进程重启即清空，
//     不存在"上次崩溃留下的死锁"；
//   · **已装扩展目标**（forgeTargetLockKey 产生的 `plugin:<dir>` / `skill:<dir>`）
//     2026-11-29 起升级为**磁盘锁**：所有 profile 共用同一个 ROOT/plugins，跨进程必须
//     互斥（见 MULTI-4）。磁盘锁用 O_EXCL/硬链接原子创建 + pid/TTL 回收；
//   · 只锁会改草稿/会落地的动作，读、查、预览一律不锁（否则界面会被无故卡住）；
//   · 没有 draftId（新建草稿）时直接放行 —— 新 id 不可能与任何在跑的请求冲突；
//   · 释放由调用方挂在响应结束上（见 routes.js 的 lockForgeDraft），
//     这样 handler 里任何 return 路径都能解开，不依赖 finally 包裹整个函数体。
//
// 单独成文件而不是塞进 routes.js：这段逻辑没有网络副作用，可以在单测里直接
// 验证"二次获取被拒 / 释放后可再取 / 不同草稿互不影响"，不用起 HTTP。

const BUSY = new Map();   // draftId -> { kind, since, token, disk? }

// ── 跨进程目标锁（MULTI-4）──────────────────────────────────────────────────
// 目标锁文件落安装根下的固定目录 —— 与 DATA_DIR/PROFILE 无关，所有实例共享。
// 不 import config.js：本模块被 forge/bundle 路由在运行时引用，但保持零项目内
// 依赖更稳妥（也能被子进程直接 import 做跨进程测试）。ROOT 用模块路径推导。
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INSTALL_ROOT = path.resolve(__dirname, '..');

/** 目标锁目录；测试可通过 QQ_AGENT_FORGE_LOCK_DIR 指到临时目录，避免污染安装根。 */
function targetLockDir() {
  return process.env.QQ_AGENT_FORGE_LOCK_DIR
    || path.join(INSTALL_ROOT, '.forge-target-locks');
}

/** 目标锁键格式（与 forgeTargetLockKey 的输出一致）：plugin:<dir> / skill:<dir>。 */
function isTargetLockKey(key) {
  return /^(skill|plugin):[A-Za-z0-9_.-]+$/.test(key);
}

/** pid 是否仍存活（signal 0 不杀进程；EPERM 也算活着）。 */
function pidAlive(pid) {
  const n = Number(pid);
  if (!n || !Number.isFinite(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

/** key → 锁文件名（hash 防路径穿越 / 非法字符）。 */
function targetLockFile(key) {
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 24);
  return path.join(targetLockDir(), `${digest}.lock`);
}

/**
 * 原子获取磁盘目标锁。
 * @returns {{ok:true, release:()=>void} | {ok:false, busy:{kind:string, since:number}}}
 */
function acquireDiskTargetLock(key, kind) {
  const file = targetLockFile(key);
  const token = createHash('sha256').update(`${key}|${process.pid}|${Date.now()}|${Math.random()}`).digest('hex');
  const payload = JSON.stringify({ pid: process.pid, since: Date.now(), kind, token });
  const mkTmp = () => `${file}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}.tmp`;

  const readDisk = () => {
    try {
      const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
      return {
        pid: Number(obj?.pid) || 0,
        since: Number(obj?.since) || 0,
        kind: String(obj?.kind || ''),
        token: String(obj?.token || '')
      };
    } catch { return null; }
  };
  // 无效锁（TTL 过期 / 持有者已死）尽力清理；竞态由下面的 linkSync EEXIST 兜底。
  const clearIfStale = () => {
    const cur = readDisk();
    if (!cur) return;
    if (withinWindow(cur.since, LOCK_TTL_MS) && pidAlive(cur.pid)) return;
    try { fs.unlinkSync(file); } catch { /* ignore */ }
  };

  let tmp = '';
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    clearIfStale();
    tmp = mkTmp();
    fs.writeFileSync(tmp, payload, 'utf8');
    try {
      fs.linkSync(tmp, file);                    // 原子独占创建
    } catch (error) {
      if (error?.code === 'EEXIST') {
        const cur = readDisk();
        return { ok: false, busy: { kind: cur?.kind || '其它操作', since: cur?.since || Date.now() } };
      }
      try { fs.writeFileSync(file, payload, { flag: 'wx' }); }   // FS 不支持硬链接：wx 回退
      catch (fallback) {
        if (fallback?.code === 'EEXIST') {
          const cur = readDisk();
          return { ok: false, busy: { kind: cur?.kind || '其它操作', since: cur?.since || Date.now() } };
        }
        throw fallback;
      }
    }
    return {
      ok: true,
      release: () => {
        const cur = readDisk();                  // 只删自己那一份（token 复核）
        if (cur && cur.token === token) { try { fs.unlinkSync(file); } catch { /* ignore */ } }
      }
    };
  } catch {
    // 落盘失败（磁盘满/目录不可写）：fail-closed —— 宁可拒绝这次落地，
    // 也不能在没有互斥保护的情况下允许覆盖插件目录。
    try { if (tmp) fs.unlinkSync(tmp); } catch { /* ignore */ }
    return { ok: false, busy: { kind: '无法写入目标锁', since: Date.now() } };
  } finally {
    try { if (tmp) fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

/**
 * 尝试获取草稿写锁。
 * @param {string} draftId
 * @param {string} kind 动作名（用于提示"正在被什么占用"）
 * @returns {{release: () => void} | {busy: {kind: string, since: number}}}
 */
// 2026-11-23 修（P2）：锁最长持有时间。forge 各路径自带 240s 级超时 abort，
// 正常都会在 finish 时释放；但若响应 socket 已销毁、finish 不触发，锁会挂到进程重启。
// 给锁一个 TTL，异常挂锁在 10 分钟后自动失效，既不因刷新立即释放（保留互斥），
// 也不会永久死锁。10 分钟远大于任何正常写循环（≤240s）。
const LOCK_TTL_MS = 10 * 60 * 1000;

export function acquireForgeDraftLock(draftId, kind) {
  const key = String(draftId || '').trim();
  if (!key) return { release: () => {} };
  const cur = BUSY.get(key);
  if (cur) {
    // 异常挂锁的兜底：超过 TTL 视为已失效，允许新请求接管。
    if (withinWindow(cur.since, LOCK_TTL_MS)) return { busy: cur };
    // 纯工具模块不引入 logger 依赖，用 console 记录异常挂锁便于诊断
    try { console.warn(`[forge-draft-lock] 草稿锁 ${key} 持有超过 ${LOCK_TTL_MS / 60000} 分钟，判定为异常挂锁并接管（原持有者 ${cur.kind}）`); } catch { /* ignore */ }
  }
  // 2026-11-23 修（P2）：每次获取生成唯一 token，release 只删"仍是自己"的那份。
  // 仅按 kind 判断会在 TTL 接管后出问题：旧持有者迟到的 release() 发现新锁 kind
  // 相同，就把新请求正持有的锁误删。token 保证只释放自己那一次获取。
  const token = Symbol('forgeLock');

  // MULTI-4：目标锁键（多个 profile 共用 ROOT/plugins）额外走磁盘 O_EXCL 锁，
  // 拿到磁盘锁才算真正持有；进程内 BUSY 保留为快速前置（拦同进程并发，省一次 IO）。
  let disk = null;
  if (isTargetLockKey(key)) {
    disk = acquireDiskTargetLock(key, kind);
    if (!disk.ok) return { busy: disk.busy };      // 别的实例已持有 → 跨进程互斥生效
  }

  BUSY.set(key, { kind, since: Date.now(), token, disk });
  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      const held = BUSY.get(key);
      if (held && held.token === token) {
        BUSY.delete(key);
        try { held.disk?.release(); } catch { /* ignore */ }
      }
    }
  };
}

/** 当前持有者（没有则 null）。给日志/测试用。 */
export function forgeDraftLockHolder(draftId) {
  const key = String(draftId || '').trim();
  return key ? (BUSY.get(key) || null) : null;
}

/** 仅测试用：清空全部锁，避免用例之间互相影响。 */
export function __resetForgeDraftLocks() {
  BUSY.clear();
}

/**
 * 「已装扩展目标」的锁键：<kind>:<dir>（2026-11-16 审计修）。
 *
 * 升级安装 / 回滚写的是同一个 plugins/<dir> 或 skills/<dir>，
 * 而它们的 draftId 各不相同（回滚甚至没有草稿）——按 draftId 上锁拦不住
 * 这两条路交叉覆盖。统一改成按**目标目录**上锁才能互斥。
 *
 * 校验与 harness/forge/index.js 的 installedDirName 同口径：单段目录名，
 * 不含 `..` / 分隔符 / NUL；kind 只认 skill / plugin。非法返回空串（调用方
 * 据此不上锁 —— 那种请求本来就会被 harness 的 realpath containment 拒绝，
 * 不会产生写入）。
 */
export function forgeTargetLockKey(kind, dir) {
  const k = String(kind || '');
  if (k !== 'skill' && k !== 'plugin') return '';
  const d = String(dir || '').replace(/\\/g, '/');
  if (!d || d === '.' || d === '..' || d.includes('/') || d.includes('\0')) return '';
  return `${k}:${d}`;
}
