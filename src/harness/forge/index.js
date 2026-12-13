// 扩展锻造台（extension-forge）—— 让模型自己写插件 / 技能。
//
// ── 为什么它是一个独立插件，而不是塞进 self-doctor ──
//   self-doctor 的自我声明是"**全程只读，不写任何被检对象**"，而且它的一部分价值
//   正来自这个承诺。往里加"往磁盘写可执行 JS"的能力会直接毁掉这个契约 ——
//   而它自己就有一条规则专抓"声明与行为不符"这类问题。
//
// ── 三段式：起草 → 过闸 → 落地 ──
//   1. **起草**：模型用 forge-tools.js 的写工具把草稿写进暂存区
//      （<DATA_DIR>/plugin-data/extension-forge/staging/<draftId>/）。
//      暂存区**不在** plugins/ 或 skills/ 下 —— 那两个目录被 fs.watch 监听，
//      写进去 500ms 就会被当正式扩展加载执行。这一步把"生成"与"生效"隔开。
//   2. **过闸**：gate.js 跑五道闸门（结构 / 语法 / 危险模式 / 声明-实现一致 / 环境适配）。
//   3. **落地**：本文件的 forge.install 把放行过的草稿搬进 skills/ 或 plugins/，
//      之后热重载自动装载（plugin-loader.js 的 watchPlugins，无需干预）。
//
// ── 安全立场（必须说清）──
//   **进程内 Node 模块无法被真正沙箱。** 落地后的代码拥有完整权限：能 import fs
//   读 account.json（内含 API Key）、能 child_process、能联网。项目现有的
//   permissions 白名单只拦住了 fetch 一项 —— 因为 fs 是扩展自己 import 的，
//   拦截层根本碰不到。
//
//   所以本插件**不是**在提供沙箱，而是在提供三道可检查的关口：
//     · 写盘 confinement（forge-tools.js：路径永远出不了暂存区）
//     · 静态危险扫描（gate.js：block 级一票否决，confirm 级需人工放行）
//     · **人工确认**（UI 上必须点"安装"；本插件从不自动落地任何东西）
//   最后一条是真正的防线 —— 前两条是为了让"确认"这个动作有足够信息可依据。
//
// 红线（本项目铁律）：本插件自己的落盘只写 data/plugin-data/extension-forge/。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  FORGE_TOOLS, stagingRoot, draftDir, newDraftId, sanitizeDraftId,
  draftStats, clearDraft, DEFAULT_LIMITS, extractZipToDraft, ALLOWED_EXT,
  MAX_DRAFT_DIR_DEPTH
} from './forge-tools.js';
import { runGates, GATE_MAX_FILES, draftDigest } from './gate.js';
// zip 解析复用核心那套（项目里"往磁盘写可执行 JS 的入口"的集中实现）。
// 插件 import src/ 下工具模块是本项目既有做法（media-download → safe-fetch、
// reply-safety → llm），不是特例。
import { parseZip } from '../../zip-install.js';
// M5（2026-10-14）：数据目录以核心的 DATA_DIR 为唯一真源（含 QQ_AGENT_PROFILE 推导），
// 不再各自用 `QQ_AGENT_DATA_DIR || '.'` 拼（那样会回落到进程 cwd）。
import { DATA_DIR } from '../../config.js';
// 内置基线重算：升级 / 回滚落地后，把该模块的指纹刷新回 builtin-modules.json。
// 不刷新的话，下一轮热重扫会把它当"占了内置目录名的第三方"拦下 —— 细节见
// plugin-loader.js 的 refreshBuiltinEntry 注释（2026-10-08 修的闭环缺口）。
import { refreshBuiltinEntry, isBuiltinModuleDir } from '../../plugin-loader.js';
import { getConfig } from '../../config.js';

const DEFAULTS = {
  maxFiles: 20,
  maxFileBytes: 262144,
  maxTotalBytes: 1048576,
  allowNetwork: false,
  keepStaging: true
};

let cfg = () => DEFAULTS;
let log = (..._a) => {};
let api_ = null;
let appRoot = null;
let dataBase = null;      // <DATA_DIR>（含 logs/ 与 plugin-data/）

/**
 * 升级目标是否还在。
 *
 * 草稿 meta 里的 upgradeOf 只是"当初从谁复制来的"记录；那个扩展后来被卸载了，
 * 这份草稿就不再是升级，而是一次全新安装。UI 必须用**同一把尺子**判断，
 * 否则会出现"暂存区列表说待安装、点开却说可覆盖更新"的自相矛盾。
 */
function upgradeTargetExists(up) {
  if (!up || !up.kind || !up.dir) return false;
  // 与 installedBase 同口径：中文/非 ASCII 目录名不能被 sanitizeDraftId 削成 'draft'
  const name = installedDirName(String(up.dir));
  if (!name) return false;
  try {
    const base = path.join(appRoot, up.kind === 'plugin' ? 'plugins' : 'skills', name);
    return fs.existsSync(base);
  } catch { return false; }
}

/**
 * 本地环境快照 —— 给"适配"用。
 *
 * 为什么需要它：第三方扩展是对着**别人的环境**写的，最常见的失败不是"不安全"，
 * 而是"水土不服"：requires 了一个本机没人提供的能力、调了一个本地不存在的 api 成员。
 * 模型要修这些，就必须先知道本地有什么。
 */
function envSnapshot() {
  const hasCapability = (name) => {
    try { return api_?.hasCapability?.(name) === true; } catch { return false; }
  };
  // 已装扩展的 id：直接看目录名。安装时是按 manifest.id 建目录的，
  // 所以"目录名有没有被占"就是"id 会不会撞"。
  const existingIds = new Set();
  for (const sub of ['skills', 'plugins']) {
    try {
      for (const e of fs.readdirSync(path.join(appRoot, sub), { withFileTypes: true })) {
        if (e.isDirectory()) existingIds.add(e.name);
      }
    } catch { /* 目录不存在就跳过 */ }
  }
  return { hasCapability, existingIds, envReady: true };
}

/** 给适配 prompt 用的一段人话描述（模型改代码前该知道的本地情况）。 */
function envBrief() {
  const snap = envSnapshot();
  return {
    // ⚠️ 与 gate.js 的 KNOWN_APIS、plugin-loader.js 的 createSkillApi 三处同步。
    //    storage 是扩展的持久化存储（plugin-loader 的 makeSkillStorage）——
    //    2026-10-10 收包人报告②：这里漏列 storage，模型适配时不敢用闸门推荐的写法。
    knownApis: ['registerTool', 'config', 'isSkillActive', 'capability', 'hasCapability',
      'storage.get / storage.set / storage.remove', 'log', 'warn', 'error',
      'fetch（需声明 web_fetch 权限）', 'utils.sleep', 'utils.safeJsonParse',
      // 2026-11-18：与 gate.js 的 KNOWN_APIS 同步（这几个 createSkillApi 早就提供了）
      'tools()', 'getTool(id)', 'callTool(id, args, ctx)', 'panel.url() / panel.dataUrl()',
      // 2026-11-26：qqCall 是真实成员（需声明 qq_sticker 权限）
      'qqCall(method, params)（需声明 qq_sticker 权限）'],
    knownPermissions: ['web_fetch', 'qq_sticker'],
    existingIds: [...snap.existingIds].sort()
  };
}

/** 当前生效的限额（合并配置）。 */
function limits() {
  const c = cfg();
  return {
    maxFiles: Number(c.maxFiles) || DEFAULT_LIMITS.maxFiles,
    maxFileBytes: Number(c.maxFileBytes) || DEFAULT_LIMITS.maxFileBytes,
    maxTotalBytes: Number(c.maxTotalBytes) || DEFAULT_LIMITS.maxTotalBytes
  };
}

/** 给工具层用的运行环境。 */
function toolCtx(draftId = null) {
  return { dataRoot: dataBase, appRoot, limits: limits(), draftId };
}

// ── 已装扩展的目录名 ─────────────────────────────────────────────────────
//
// ⚠️ 2026-10-28 修（审计 L3）：升级/回滚路径原来复用 `sanitizeDraftId(dir)` ——
//   那是给**草稿 id** 设计的白名单（只保留 [a-zA-Z0-9._-]，且空串兜底成 'draft'）。
//   拿它处理已装扩展的目录名，会把中文 / 非 ASCII 名字整个削掉：
//     "我的插件" → "" → "draft"
//   于是 upgrade-start 报"扩展目录不存在"（用户以为包坏了）；
//   更坏的是若 plugins/draft 恰好存在，升级会把改动落到**另一个扩展**上。
//   目标目录本来就来自 readdir（已存在的名字），只需保证它是单段、不含 `..`，
//   再用 realpath 确认它仍在该 kind 的根目录之内。

// 2026-11-29（P3-5）：Windows 保留设备名不能当目录名 —— con/nul/aux/prn/
// com1-9/lpt1-9（含扩展名，如 con.txt）。mkdir/copy 在这些名字上行为怪异：
// 要么失败，要么悄悄落到设备路径上。尾部点/空格同样会被 Windows 静默去掉，
// 造成"以为建了 A，实际建了 A "的目录错乱，一律拒绝。
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/** 校验一个"已装扩展目录名"：必须是安全单段目录名。非法返回空串。 */
function installedDirName(dir) {
  const s = String(dir || '').replace(/\\/g, '/');
  if (!s || s === '.' || s === '..' || s.includes('/') || s.includes('\0')) return '';
  if (/[. ]$/.test(s)) return '';
  if (WINDOWS_RESERVED_NAME.test(s)) return '';
  return s;
}

/**
 * 已装扩展的根目录（必须已存在）+ realpath containment。
 * @returns {{ok:true, base:string, name:string}|{ok:false, error:string}}
 */
function installedBase(kind, dir) {
  const name = installedDirName(dir);
  if (!name) return { ok: false, error: `目录名不合法：${dir}` };
  const rootDir = path.join(appRoot, kind === 'plugin' ? 'plugins' : 'skills');
  const base = path.join(rootDir, name);
  let real, rootReal;
  try { real = fs.realpathSync(base); } catch { return { ok: false, error: `扩展目录不存在：${dir}` }; }
  try { rootReal = fs.realpathSync(rootDir); } catch { return { ok: false, error: '扩展目录不存在' }; }
  if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
    return { ok: false, error: `扩展目录解析到了 ${kind === 'plugin' ? 'plugins' : 'skills'}/ 之外：${dir}` };
  }
  // 用 realpath 的实际目录名（Windows 大小写不敏感时，调用方传 SHARED 也能
  // 与 upgradeOf/备份目录/加载器注册目录保持一致）。
  return { ok: true, base: real, name: path.basename(real) };
}

// ── 草稿元数据（_meta/<draftId>.json）──────────────────────────────────────
// 只有一处真源：需求文本、来源（市场口令 / 自创 / 升级目标）、确认票据都住在这里。
// 读写都走这两个函数 —— save-meta 原来各写各的，一次覆盖就把票据抹了。
function metaPath(ctx, id) {
  return path.join(stagingRoot(ctx), '_meta', `${id}.json`);
}

function readMetaRaw(ctx, id) {
  try {
    const v = JSON.parse(fs.readFileSync(metaPath(ctx, id), 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

function writeMetaRaw(ctx, id, obj) {
  const dir = path.join(stagingRoot(ctx), '_meta');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(metaPath(ctx, id), JSON.stringify(obj, null, 2), 'utf8');
}

// ── 人工确认票据 ───────────────────────────────────────────────────────────
//
// 闸门回答的是「这份东西安全吗」，票据回答的是「**人**看过这份东西了吗」。
// 两者不能互相替代：
//   · 静态扫描是启发式的（见 gate.js 头注释），过闸不等于安全 —— 所以闸门
//     再严也不该自动换出"安装许可"；
//   · "看过"必须绑定到具体字节（digest），否则确认完再改内容就白确认了。
// 票据一次性、10 分钟过期、绑摘要，且**只能由人工在控制台签发**
// （routes.js 的 /api/forge/confirm 用 keyEndpointAllowed 挡掉外部网页与本机其它进程；
//  插件侧再要一个 human=true 的显式声明做兜底）。
const APPROVAL_TTL_MS = 10 * 60 * 1000;

/**
 * 校验票据。返回 { ok:true } 才允许落地；任何一条不满足都拒绝，并说清为什么。
 *
 * 2026-12-06（审计 P2-4）：票据除了内容摘要，还必须绑定**动作与目标**：
 *   · install  ：只能用于新装，target={kind,id}
 *   · upgrade  ：只能用于覆盖同一 {kind,dir,id}，旧票据（无 action）一律拒绝升级
 * 这样一张"批准安装新扩展"的票不能被改调 upgrade-install 去覆盖内置/已装扩展。
 */
function verifyApproval(ctx, id, gate, approvalToken, { action = 'install', target = null } = {}) {
  const meta = readMetaRaw(ctx, id);
  const ap = meta.approval || null;
  if (!ap?.token) {
    return {
      ok: false, needApproval: true,
      error: '缺少人工确认票据：安装必须由人在界面上确认（闸门通过 ≠ 可以安装）'
    };
  }
  if (String(approvalToken || '') !== String(ap.token)) {
    return { ok: false, needApproval: true, error: '确认票据不匹配（可能已被新一轮确认覆盖），请在界面上重新确认' };
  }
  if (ap.consumed) {
    return { ok: false, needApproval: true, error: '这张确认票据已经用过了 —— 每次安装都要一次单独的确认' };
  }
  if (!gate?.digest) {
    return { ok: false, needApproval: true, error: '闸门未提供内容摘要，拒绝落地' };
  }
  if (String(ap.digest || '') !== String(gate.digest)) {
    return {
      ok: false, needApproval: true, stale: true,
      error: '草稿在你确认之后又被改过（内容摘要对不上），票据已失效 —— 请重新核对闸门结论后再确认'
    };
  }
  const expectedAction = action === 'upgrade' ? 'upgrade' : 'install';
  // 兼容：旧票据没有 action，只能用于 install；升级必须重新签票。
  if (expectedAction === 'upgrade' && ap.action !== 'upgrade') {
    return {
      ok: false, needApproval: true,
      error: '这张确认票据是旧格式（未绑定升级动作），不能用于覆盖已装扩展 —— 请重新确认升级'
    };
  }
  if (ap.action !== undefined && String(ap.action) !== expectedAction) {
    return {
      ok: false, needApproval: true,
      error: `确认票据的动作不匹配（票=${ap.action || '旧格式'}，本次=${expectedAction}），请重新确认`
    };
  }
  if (expectedAction === 'upgrade') {
    if (!ap.target || !target) {
      return { ok: false, needApproval: true, error: '确认票据未绑定升级目标，拒绝覆盖已装扩展，请重新确认' };
    }
    if (!sameApprovalTarget(ap.target, target, true)) {
      return {
        ok: false, needApproval: true,
        error: '确认票据的目标与本次升级目标不一致（可能换了扩展/目录），请重新确认'
      };
    }
  } else if (ap.target && target && !sameApprovalTarget(ap.target, target, false)) {
    return {
      ok: false, needApproval: true,
      error: '确认票据的安装目标与当前草稿不一致，请重新确认'
    };
  }
  const age = Date.now() - Number(ap.at || 0);
  if (!(age >= 0) || age > APPROVAL_TTL_MS) {
    return {
      ok: false, needApproval: true,
      error: `确认票据已过期（超过 ${Math.round(APPROVAL_TTL_MS / 60000)} 分钟），请重新确认`
    };
  }
  return { ok: true };
}

/** 票据目标比较：upgrade 必须 kind/dir/id 全等；install 只比 kind/id（目录由安装器决定）。 */
function sameApprovalTarget(a, b, strictDir) {
  const s = (v) => String(v || '');
  if (s(a.kind) !== s(b.kind)) return false;
  if (s(a.id) !== s(b.id)) return false;
  if (strictDir && s(a.dir) !== s(b.dir)) return false;
  return true;
}

/** 标记票据已用 / 回滚标记（落地失败时要把票还回去，否则用户得再点一次确认）。 */
function markApprovalConsumed(ctx, id, consumed) {
  const meta = readMetaRaw(ctx, id);
  if (!meta.approval) return;
  meta.approval.consumed = consumed === true;
  meta.approval.consumedAt = consumed === true ? new Date().toISOString() : '';
  writeMetaRaw(ctx, id, meta);
}

/** 升级目标是否是加载器会豁免能力扫描的目录（内置 / trustedPlugins）。 */
function loaderExemptFor(meta) {
  const up = meta?.upgradeOf;
  if (!up || (up.kind !== 'skill' && up.kind !== 'plugin')) return false;
  // 导入包不能靠伪造 upgradeOf 拿到宽松档；升级副本才是正常来源。
  if (meta?.origin === 'import') return false;
  if (!upgradeTargetExists(up)) return false;
  const name = installedDirName(String(up.dir || ''));
  if (!name) return false;
  if (isBuiltinModuleDir(name)) return true;
  try {
    const trusted = getConfig()?.trustedPlugins;
    return Array.isArray(trusted) && trusted.map(String).includes(name);
  } catch { return false; }
}

/** 闸门选项（统一入口 —— 避免有的调用点忘了带 env，导致第 4 道检查静默跳过）。 */
function gateOpts(id = '') {
  // 档位（2026-10-22）：别人打的包（zip 导入 / 市场下载 / 升级副本）走 third-party 尺度，
  // 模型现写的走 generated（最严）。判据写在 _meta 里而不是草稿目录里 ——
  // 草稿内容会被原样复制进模块目录，标记文件混进去是污染；且那份内容第三方能改，当判据不可信。
  let meta = {};
  try { meta = id ? readMetaRaw(toolCtx(), sanitizeDraftId(id)) : {}; } catch { meta = {}; }
  // ⚠️ upgradeOf 还要看"目标是否还在"（2026-10-28 审计）：升级目标被卸载后，
  //    UI 已按「全新安装」处理（forge.list / 打开草稿 / install 三处统一），
  //    闸门却仍按 third-party 宽松档 —— 同一份草稿两套尺子。
  //    ⚠️ 必须**直接调函数**，不能读 meta.upgradeTargetExists：那个字段是
  //    load-meta 时现算出来塞进返回值的，readMetaRaw 读的 _meta 文件里根本没有它，
  //    写成 `meta.upgradeTargetExists !== false` 会恒真 —— 又是一次"改了不生效"。
  const thirdParty = meta.origin === 'import'
    || Boolean(meta.upgradeOf && upgradeTargetExists(meta.upgradeOf));
  return {
    allowNetwork: cfg().allowNetwork === true,
    env: envSnapshot(),
    profile: thirdParty ? 'third-party' : 'generated',
    // 供 gateDanger 判断：加载器是否会豁免这个目标的能力扫描。
    // false = 普通第三方/新装 draft，加载器会硬拒绝危险能力 → gate 也要 block。
    loaderExempt: loaderExemptFor(meta)
  };
}

// ── Plugin 接口 ────────────────────────────────────────────────────────────

export function setup(api) {
  api_ = api;
  cfg = () => ({ ...DEFAULTS, ...(api.config() || {}) });
  log = api.log;

  // 本插件自己的数据目录：<DATA_DIR>/plugin-data/extension-forge/
  // ⚠️（2026-10-14 修 M5）原来写 `QQ_AGENT_DATA_DIR || '.'` —— env 没设时**回落进程 cwd**，
  //   而核心的数据目录还有 QQ_AGENT_PROFILE 推导这一层（见 src/config.js）。
  //   后果：多实例 profile 启动（data-2）、或安装版从别的目录拉起时，草稿暂存区
  //   会落到错误目录 —— 正是 conversation-memory/lib/env.js 用整段注释警告的事故类别
  //   （"实例 #2 写进 #1 的目录，极难发现"）。统一改用核心导出的 DATA_DIR（同一真源）。
  const own = path.join(DATA_DIR, 'plugin-data', 'extension-forge');
  // toolCtx.dataRoot 要的是 <DATA_DIR> 本身（tools 层会再拼 plugin-data/extension-forge/staging）
  dataBase = path.dirname(path.dirname(own));
  // app 根：本文件位于 <appRoot>/plugins/extension-forge/index.js
  // ⚠️ 必须用 fileURLToPath —— new URL().pathname 在 Windows 上给出 /E:/... 带前导斜杠，
  //    且中文/空格路径不会自动解码。
  // 内置化后本文件位于 <appRoot>/src/harness/<mod>/index.js —— 层级比插件期深一层，
  // 优先用宿主注入的 appRoot（见 src/harness/index.js），算错会让自检/修复指向 src/。
  appRoot = api.appRoot || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

  try { fs.mkdirSync(stagingRoot(toolCtx()), { recursive: true }); } catch { /* 首次创建失败不致命，写的时候会再试 */ }

  log(`已启动（暂存区 ${stagingRoot(toolCtx())}）`);
}

export function deactivate() { /* 无定时器/句柄需要清理 */ }
export function dispose() { deactivate(); }

// ── 能力 ───────────────────────────────────────────────────────────────────

export const providers = {
  /**
   * 起草阶段的写工具集（**只交付定义，不执行**）。
   * 与 self-doctor 的 doctor.tools 同构：调用方（routes.js）拿去跑工具循环，
   * 具体由 src/tools.js 的 executeTool 触发。这样核心不必懂路径规则，
   * 本插件的 confinement 是唯一的路径解析入口。
   *
   * @param {{draftId?: string}} args
   * @returns {{defs: Array, ctx: object}}
   */
  'forge.draft': ({ draftId = null } = {}) => {
    const id = draftId ? sanitizeDraftId(draftId) : newDraftId();
    return { defs: FORGE_TOOLS, ctx: toolCtx(id), draftId: id };
  },

  /** 新建一个草稿 id（调用方想自己控制命名时用）。 */
  'forge.new-draft': () => ({ draftId: newDraftId() }),

  /**
   * 把"别人发来的 zip"读进暂存区（**不安装**）。
   *
   * 拿到的是一个普通草稿 —— 之后由模型适配、闸门检查、用户确认，
   * 全程与"自创"走同一条路。这样第三方包享受同一套安全边界，
   * 又不会出现"导入即执行"的旁路。
   *
   * @param {{zipBase64: string, zipName?: string, draftId?: string}} args
   */
  'forge.import-zip': ({ zipBase64 = '', zipName = '', draftId = null } = {}) => {
    const raw = String(zipBase64 || '').trim();
    if (!raw) return { ok: false, error: '没有收到 zip 内容' };
    let buf;
    try {
      buf = Buffer.from(raw, 'base64');
    } catch (e) {
      return { ok: false, error: `zip 内容不是合法的 base64：${e.message}` };
    }
    if (!buf.length) return { ok: false, error: 'zip 内容为空' };
    // 前端已经把上限设在 8MB，这里兜一层（防止绕过前端直接调接口）
    if (buf.length > 12 * 1024 * 1024) return { ok: false, error: `zip 超过 12MB（实际 ${(buf.length / 1024 / 1024).toFixed(1)}MB）` };

    const id = draftId ? sanitizeDraftId(draftId) : newDraftId();
    const out = extractZipToDraft(toolCtx(), id, buf, parseZip);
    if (!out.ok) {
      // 不清草稿：extractZipToDraft 已自行回滚——安全拒绝/空包/超限分支在写盘前返回，
      // 写盘失败分支也只删除本次写成功的文件。调用方可能透传了既有 draftId，
      // 这里再 clearDraft 会误删用户原有草稿内容（成功路径本就不清理旧文件）。
      // rejected 透给前端：区分"这个包有安全问题"和"这个包读不了"，提示语不同
      return { ok: false, rejected: out.rejected === true, error: out.error, draftId: id };
    }

    // 顺手把原始包留在草稿外的 _origin 子目录？不 —— 会污染草稿内容。
    // 原始 zip 的字节没必要留：文件已经在草稿里了，而"适配前长什么样"
    // 靠的是适配前的快照（见 forge.snapshot）。

    // 标记来源档位：导入的是「别人打的包」，过闸走 third-party 尺度
    // （见 gate.js 的 THIRD_PARTY_CONFIRM：fs / child_process / net 降为需确认）。
    // 写进 _meta 而不是草稿目录：草稿内容会被原样复制进模块目录，标记文件是污染；
    // 而且那份内容第三方能改，拿它当判据等于让被检对象自己决定检查尺度。
    try {
      writeMetaRaw(toolCtx(), id, { ...readMetaRaw(toolCtx(), id), origin: 'import' });
    } catch { /* 写失败就退化为最严档位 —— 只会更严，不会放宽 */ }

    log(`导入 zip：${zipName || '(未命名)'} → 草稿 ${id}（${out.files.length} 个文件，跳过 ${out.skipped.length}）`);
    return {
      ok: true,
      draftId: id,
      zipName: String(zipName || ''),
      kind: out.kind,
      files: out.files,
      skipped: out.skipped
    };
  },

  /**
   * 给草稿拍一张快照（存在 <草稿>/ 同级，不进草稿本体）。
   * 用途：适配前拍一次，之后就能算出"模型到底改了什么"并展示 diff。
   * 这是"第三方代码"场景下最重要的一道透明度保障。
   */
  'forge.snapshot': ({ draftId, label = 'pre' } = {}) => {
    if (!draftId) return { ok: false, error: '缺少 draftId' };
    const id = sanitizeDraftId(draftId);
    const src = draftDir(toolCtx(), id);
    if (!fs.existsSync(src)) return { ok: false, error: '草稿不存在' };
    const snapDir = path.join(stagingRoot(toolCtx()), '_snapshots', id, sanitizeDraftId(label));
    try {
      fs.rmSync(snapDir, { recursive: true, force: true });
      fs.mkdirSync(snapDir, { recursive: true });
      const files = {};
      const walk = (dir, depth) => {
        if (depth > MAX_DRAFT_DIR_DEPTH) return;
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const fp = path.join(dir, e.name);
          if (e.isDirectory()) { walk(fp, depth + 1); continue; }
          const rel = path.relative(src, fp).replace(/\\/g, '/');
          try { files[rel] = fs.readFileSync(fp, 'utf8'); } catch { /* 二进制读不了就跳过 */ }
        }
      };
      walk(src, 0);
      fs.writeFileSync(path.join(snapDir, 'files.json'), JSON.stringify(files), 'utf8');
      return { ok: true, label, count: Object.keys(files).length };
    } catch (e) {
      return { ok: false, error: `快照失败：${e.message}` };
    }
  },

  /**
   * 取快照，并与当前草稿对比，算出 diff。
   * 返回 { files: [{path, status:'added'|'changed'|'removed'|'same', before, after}] }
   */
  'forge.diff': ({ draftId, label = 'pre' } = {}) => {
    if (!draftId) return { ok: false, error: '缺少 draftId' };
    const id = sanitizeDraftId(draftId);
    const snapFile = path.join(stagingRoot(toolCtx()), '_snapshots', id, sanitizeDraftId(label), 'files.json');
    let before = {};
    try { before = JSON.parse(fs.readFileSync(snapFile, 'utf8')); }
    catch { return { ok: false, error: '没有找到适配前的快照' }; }

    const src = draftDir(toolCtx(), id);
    const after = {};
    const walk = (dir, depth) => {
      if (depth > MAX_DRAFT_DIR_DEPTH) return;
      let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const fp = path.join(dir, e.name);
        if (e.isDirectory()) { walk(fp, depth + 1); continue; }
        const rel = path.relative(src, fp).replace(/\\/g, '/');
        try { after[rel] = fs.readFileSync(fp, 'utf8'); } catch { /* skip */ }
      }
    };
    walk(src, 0);

    const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    const files = paths.map((p) => {
      const b = before[p], a = after[p];
      let status = 'same';
      if (b === undefined) status = 'added';
      else if (a === undefined) status = 'removed';
      else if (b !== a) status = 'changed';
      return { path: p, status, before: b ?? '', after: a ?? '' };
    });
    return {
      ok: true,
      files,
      changed: files.filter((f) => f.status !== 'same').length,
      summary: {
        added: files.filter((f) => f.status === 'added').length,
        changed: files.filter((f) => f.status === 'changed').length,
        removed: files.filter((f) => f.status === 'removed').length
      }
    };
  },

  /** 本地环境简报（适配时给模型看：本地有哪些 API / 权限 / 已装 id）。 */
  'forge.env': () => ({ ok: true, ...envBrief() }),

  /**
   * 存草稿元数据（原始需求 / 来源）。
   * 必须放草稿目录**外**（_meta/）—— 草稿目录里的文件会被闸门扫描、会被
   * install 原样复制进正式扩展，需求文本混进去就是污染。
   * 用途：修改轮 / 跨会话打开老草稿时，让模型知道"这个扩展当初是按什么需求写的"；
   * 「来源」让界面能说清"这是市场口令 XXX 下载来的"，而不是一视同仁的"某个草稿"。
   *
   * ⚠️ 合并写，不是覆盖写：同一份 meta 里还住着 approval（确认票据）。
   *    原实现整体覆盖，补存一次需求就会顺手把票据抹掉（用户点了确认却装不上）。
   */
  'forge.save-meta': ({ draftId, requirement = '', source = '', originName = '', originCode = '' } = {}) => {
    if (!draftId) return { ok: false, error: '缺少 draftId' };
    const id = sanitizeDraftId(draftId);
    try {
      const prev = readMetaRaw(toolCtx(), id);
      const next = { ...prev };
      if (requirement) next.requirement = String(requirement || '').slice(0, 2000);
      if (source) next.source = String(source).slice(0, 32);
      if (originName) next.originName = String(originName).slice(0, 200);
      if (originCode) next.originCode = String(originCode).slice(0, 32);
      next.at = new Date().toISOString();
      writeMetaRaw(toolCtx(), id, next);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: `保存元数据失败：${e.message}` };
    }
  },

  /** 读草稿元数据。不存在时**不算错误**（老草稿 / 导入包本来就没有），requirement 返回空串。 */
  'forge.load-meta': ({ draftId } = {}) => {
    if (!draftId) return { ok: false, error: '缺少 draftId' };
    const id = sanitizeDraftId(draftId);
    const meta = readMetaRaw(toolCtx(), id);
    const up = meta.upgradeOf || null;
    return {
      ok: true,
      requirement: String(meta.requirement || ''),
      upgradeOf: up,   // 「升级扩展」创建的草稿会带上升级目标
      // 目标是否还在：路由层与 UI 都靠它决定"这是升级还是新装"
      upgradeTargetExists: up ? upgradeTargetExists(up) : false,
      source: String(meta.source || ''),   // 'market' | ''（自创 / 导入 / 升级）
      originName: String(meta.originName || ''),
      originCode: String(meta.originCode || ''),
      confirmedAt: meta.approval?.at || ''
    };
  },

  // ── 升级已有扩展（harness → 升级扩展）────────────────────────────────────
  //
  // 核心立场：**升级永远不原地改**。已装扩展住在 fs.watch 监听的目录里，
  // 直接改 = 改到一半就被热重载执行，且没有闸门与人工确认。
  // 所以流程与"自创"同构：复制进暂存区当草稿 → 模型改 / zip 对比 → 闸门 →
  // 展示"更新了什么"→ 用户确认 → 备份原版 → 覆盖 →（出问题可回滚）。
  //
  // 与"安装新扩展"的安全差异：upgrade-install 用 **manifest.id 一致性** 当准入，
  // 而不是撞车加 _1 —— id 不同就拒绝覆盖，"升级"的定义就是同一个扩展的新版本。

  /** 列出可升级的已装扩展（读 plugins/ 与 skills/ 的清单）。 */
  'forge.installed': () => {
    const out = [];
    for (const kind of ['skill', 'plugin']) {
      const base = path.join(appRoot, kind === 'plugin' ? 'plugins' : 'skills');
      let ents = [];
      try { ents = fs.readdirSync(base, { withFileTypes: true }); } catch { continue; }
      for (const e of ents) {
        if (!e.isDirectory()) continue;
        const m = readManifestOf(path.join(base, e.name));
        if (!m?.manifest?.id) continue;   // 没清单的目录装载器也不认，跳过
        out.push({
          kind, dir: e.name,
          id: String(m.manifest.id),
          name: String(m.manifest.name || ''),
          version: String(m.manifest.version || ''),
          description: String(m.manifest.description || '').slice(0, 120),
          files: countFiles(path.join(base, e.name))
        });
      }
    }
    out.sort((a, b) => a.id.localeCompare(b.id));
    return { ok: true, installed: out };
  },

  /**
   * 把一个已装扩展复制进暂存区，作为"升级草稿"。
   * 复制**不受**模型写限额约束 —— 源文件本来就在本机执行，复制不新增风险；
   * 但白名单外的后缀仍跳过（闸门对它们一票否决，复制了也装不上）。
   */
  'forge.upgrade-start': ({ kind, dir } = {}) => {
    if (!kind || !dir) return { ok: false, error: '缺少 kind / dir' };
    if (kind !== 'skill' && kind !== 'plugin') return { ok: false, error: `kind 不合法：${kind}` };
    const loc = installedBase(kind, dir);
    if (!loc.ok) return loc;
    const srcBase = loc.base;
    const safeDir = loc.name;
    const tm = readManifestOf(srcBase);
    if (!tm?.manifest?.id) return { ok: false, error: '该目录没有合法清单（skill.json / plugin.json），不能作为升级源' };

    const id = newDraftId();
    const tctx = toolCtx();
    const skipped = [];
    try {
      copyDirFiltered(srcBase, draftDir(tctx, id), skipped);
    } catch (e) {
      // copyDirFiltered 会先建目标目录再递归；失败时清掉本次新建的 id，
      // 避免留下没有 meta、内容又残缺的"幽灵升级草稿"。
      try { clearDraft(tctx, id); } catch { /* ignore */ }
      return { ok: false, error: `复制升级草稿失败（未创建可用草稿）：${e.message}` };
    }
    // meta 带上升级目标 —— compare/回滚/upgrade-install 的强制准入都用它定位。
    // 2026-12-06（审计 P2-4）：upgrade-install 现在要求 meta.upgradeOf 存在且与
    // 传入目标一致；写 meta 失败必须让本次升级直接失败，否则草稿永远装不上。
    try {
      const mdir = path.join(stagingRoot(tctx), '_meta');
      fs.mkdirSync(mdir, { recursive: true });
      fs.writeFileSync(path.join(mdir, `${id}.json`), JSON.stringify({
        requirement: '', at: new Date().toISOString(),
        upgradeOf: { kind, dir: safeDir, id: String(tm.manifest.id), version: String(tm.manifest.version || '') }
      }, null, 2), 'utf8');
    } catch (e) {
      try { clearDraft(tctx, id); } catch { /* ignore */ }
      try { fs.rmSync(path.join(stagingRoot(tctx), '_meta', `${id}.json`), { force: true }); } catch { /* ignore */ }
      return { ok: false, error: `写入升级草稿元数据失败（未创建可用草稿）：${e.message}` };
    }
    log(`升级草稿已创建：${safeDir} → ${id}（跳过 ${skipped.length} 个白名单外文件）`);
    return {
      ok: true, draftId: id, kind, dir: safeDir,
      id: String(tm.manifest.id),
      name: String(tm.manifest.name || ''),
      version: String(tm.manifest.version || ''),
      skipped
    };
  },

  /** 草稿 vs 已装原版 的逐文件 diff（"这次升级到底更新了什么"）。 */
  'forge.compare-installed': ({ draftId } = {}) => {
    if (!draftId) return { ok: false, error: '缺少 draftId' };
    const id = sanitizeDraftId(draftId);
    const meta = providers['forge.load-meta']({ draftId: id });
    const up = meta?.upgradeOf;
    if (!up) return { ok: false, error: '这个草稿没有记录升级目标（只有「升级扩展」创建的草稿才有）' };
    const loc = installedBase(up.kind, up.dir);
    if (!loc.ok) return { ok: false, error: `升级目标已不存在：${up.dir}` };
    const targetBase = loc.base;
    const src = draftDir(toolCtx(), id);
    if (!fs.existsSync(src)) return { ok: false, error: '草稿不存在' };

    const before = readAllText(targetBase);
    const after = readAllText(src);
    const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    const files = paths.map((p) => {
      const b = before[p], a = after[p];
      let status = 'same';
      if (b === undefined) status = 'added';
      else if (a === undefined) status = 'removed';
      else if (b !== a) status = 'changed';
      return { path: p, status, before: b ?? '', after: a ?? '' };
    });
    return {
      ok: true, upgradeOf: up, files,
      changed: files.filter((f) => f.status !== 'same').length,
      summary: {
        added: files.filter((f) => f.status === 'added').length,
        changed: files.filter((f) => f.status === 'changed').length,
        removed: files.filter((f) => f.status === 'removed').length
      }
    };
  },

  /**
   * 升级落地：备份原版 → 覆盖安装。
   * 准入三关：目标存在、**双边 manifest.id 一致**、闸门通过（maxFiles 按草稿实际放宽）。
   * 备份放 plugin-data/extension-forge/backups/ 下 —— plugins/ 被 watcher 监听，备份不能住那。
   * 覆盖失败自动从备份恢复原版，绝不给热重载留半截扩展。
   */
  'forge.upgrade-install': ({ draftId, kind, dir, confirmIssues = false, approvalToken = '' } = {}) => {
    if (!draftId || !kind || !dir) return { ok: false, error: '缺少 draftId / kind / dir' };
    if (kind !== 'skill' && kind !== 'plugin') return { ok: false, error: `kind 不合法：${kind}` };
    const id = sanitizeDraftId(draftId);
    const tctx = toolCtx();
    const src = draftDir(tctx, id);
    if (!fs.existsSync(src)) return { ok: false, error: '草稿不存在' };
    const loc = installedBase(kind, dir);
    if (!loc.ok) return loc;
    const targetBase = loc.base;
    const safeDir = loc.name;

    // ① 双边清单 + id 一致性（这就是"升级"与"装新扩展"的分界线）
    const dm = readManifestOf(src), tm = readManifestOf(targetBase);
    if (!dm?.manifest?.id) return { ok: false, error: '草稿缺少合法清单（skill.json / plugin.json）' };
    if (!tm?.manifest?.id) return { ok: false, error: '升级目标缺少合法清单' };
    if (String(dm.manifest.id) !== String(tm.manifest.id)) {
      return {
        ok: false,
        error: `id 不一致：草稿是 ${dm.manifest.id}，目标是 ${tm.manifest.id}。`
          + `覆盖安装只允许同 id 升级；要装成新扩展请走普通安装（会自动避开重名）。`
      };
    }
    // 2026-12-06（审计 P2-4）：升级入口必须证明"草稿就是针对这个目标创建的"，
    // 不能拿一张 install 票/普通草稿改调 upgrade-install 覆盖别的同 id 扩展。
    const metaNow = readMetaRaw(tctx, id);
    const up = metaNow.upgradeOf;
    if (!up || (up.kind !== 'skill' && up.kind !== 'plugin')) {
      return { ok: false, error: '该草稿没有升级目标记录（upgradeOf），不能覆盖已装扩展；请先用「升级扩展」创建草稿' };
    }
    if (up.kind !== kind || installedDirName(String(up.dir || '')) !== safeDir) {
      return {
        ok: false,
        error: `升级目标不一致：草稿记录的是 ${up.kind}/${up.dir}，本次传入的是 ${kind}/${safeDir}`
      };
    }
    if (up.id && String(up.id) !== String(dm.manifest.id)) {
      return { ok: false, error: `升级目标记录 id=${up.id} 与草稿 id=${dm.manifest.id} 不一致` };
    }

    // ② 强制过闸。maxFiles 按草稿实际放宽：被升级对象本身就可能超过默认 20 文件，
    //    那个限制防的是"模型跑飞生成几百个文件"，对升级场景没有意义。
    const stats = draftStats(tctx, id);
    const gate = runGates(tctx, id, {
      ...gateOpts(id),          // 档位 / env 走统一入口，别在这里手写（会漏 profile）
      maxFiles: Math.max(GATE_MAX_FILES, stats.count + 10)
    });
    if (!gate.ok) return { ok: false, error: `闸门未通过（${gate.blocking} 项阻断）`, gate };
    if (gate.confirm > 0 && !confirmIssues) {
      return { ok: false, error: `有 ${gate.confirm} 项需要确认后才可升级（未传 confirmIssues）`, gate, needConfirm: true };
    }

    // ②' 人工确认票据。升级是**覆盖已装扩展**（比装新的更不可逆），
    //     更需要"人看过这次改动"的确切证据；票据绑的是草稿内容摘要。
    const ticket = verifyApproval(tctx, id, gate, approvalToken, {
      action: 'upgrade',
      target: { kind, dir: safeDir, id: String(dm.manifest.id) }
    });
    if (!ticket.ok) return { ...ticket, gate };
    markApprovalConsumed(tctx, id, true);

    // ③ 备份原版
    // ⚠️ 2026-11-18 修（P1-5）：先写到临时目录，**复制成功后再 rename 成正式名**。
    //   原来是直接 mkdir 正式目录再 copyDir：中途失败（独占文件 / 磁盘满）会留下
    //   一份"最新的残缺备份"，而 rollback 取时间序最后一个候选 —— 正好挑中它，
    //   把扩展恢复成缺文件的残缺包。
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    // 2026-12-06（审计 P2-3）：备份根包含 kind + 已装目录名（safeDir），
    // 不再只用 manifest.id。安装器允许同 id 存在 foo / foo_1 两个目录；
    // 旧布局 backups/<manifest.id>/ 会让两者共享备份，rollback 互相串台。
    const backupRoot = path.join(dataBase, 'plugin-data', 'extension-forge', 'backups', kind, safeDir);
    const backupDir = path.join(backupRoot, ts);
    const backupTmp = `${backupDir}.tmp-${process.pid}`;
    try {
      fs.mkdirSync(backupTmp, { recursive: true });
      copyDir(targetBase, backupTmp, []);
      fs.renameSync(backupTmp, backupDir);
    } catch (e) {
      try { fs.rmSync(backupTmp, { recursive: true, force: true }); } catch { /* ignore */ }
      markApprovalConsumed(tctx, id, false);
      return { ok: false, error: `备份原版失败（未做任何改动）：${e.message}` };
    }

    // ④ 覆盖。失败则从备份恢复 —— 热重载 500ms 就会加载，绝不能留半截目录
    try {
      fs.rmSync(targetBase, { recursive: true, force: true });
      fs.mkdirSync(targetBase, { recursive: true });
      copyDir(src, targetBase, []);
      fs.writeFileSync(path.join(targetBase, '.forge-origin.json'), JSON.stringify({
        generatedBy: 'extension-forge',
        upgradedFrom: id,
        at: new Date().toISOString(),
        versionBefore: String(tm.manifest.version || ''),
        versionAfter: String(dm.manifest.version || ''),
        confirmIssues: confirmIssues === true
      }, null, 2), 'utf8');
    } catch (e) {
      // copyDir 不建根目录：先 rmSync 再直接 copy 必然 ENOENT 被吞，
      // 结果是扩展整个消失却仍回复"已尽力恢复原版"（R14 P2，对照 :758 回滚路径）。
      try {
        fs.rmSync(targetBase, { recursive: true, force: true });
        fs.mkdirSync(targetBase, { recursive: true });
        copyDir(backupDir, targetBase, []);
      } catch { /* 恢复也失败时，备份目录仍在，可手工恢复 */ }
      markApprovalConsumed(tctx, id, false);
      return { ok: false, error: `覆盖失败（已尽力从备份恢复原版）：${e.message}`, backup: backupDir };
    }

    // ⑤ 内置模块被覆盖后，随包基线的指纹不再一致 —— 下一轮热重扫会被准入闸
    //    当"占名顶替"拦下（文案还写着"触碰高危能力"，非常误导）。
    //    这里当作落地的一部分，即时重算该模块的基线（目标不是内置目录时自动跳过）。
    try {
      const rb = refreshBuiltinEntry(safeDir, { appRoot });
      if (rb.ok && rb.updated) log(`已重算内置基线：${safeDir}（${rb.files} 个文件）`);
      else if (!rb.ok) log(`⚠️ 重算内置基线失败（${safeDir}）：${rb.reason}`);
    } catch (e) { log(`⚠️ 重算内置基线异常（${safeDir}）：${e?.message || e}`); }

    // ⑤' 备份保留策略：只留最近若干份（只清当前 kind/safeDir 自己的目录）。
    const pruned = pruneBackups(backupRoot, { keep: 5, keepReverted: 3 });
    if (pruned) log(`清理旧升级备份 ${pruned} 份（保留最近 5 份 + 回滚现场 3 份）`);

    if (!cfg().keepStaging) { clearDraft(tctx, id); clearSnapshots(id); clearDraftMeta(id); }
    log(`已升级 ${kind}：${tm.manifest.id}（${tm.manifest.version || '?'} → ${dm.manifest.version || '?'}，备份在 ${backupDir}）`);
    return {
      ok: true, kind, id: String(dm.manifest.id), dir: safeDir,
      versionBefore: String(tm.manifest.version || ''),
      versionAfter: String(dm.manifest.version || ''),
      backup: backupDir,
      gate: { blocking: gate.blocking, confirm: gate.confirm, notice: gate.notice }
    };
  },

  /**
   * 回滚：把某个扩展恢复到最近一次升级前的备份。
   * 2026-12-06（审计 P2-6）：先把当前版本完整复制到 reverted-<ts>，再把备份
   * 复制到目标同卷的隐藏临时目录；两份都完整后才替换目标。任何准备步骤失败
   * 都保留原版不动；失败恢复也只用完整副本。
   */
  'forge.rollback': ({ kind, dir } = {}) => {
    if (!kind || !dir) return { ok: false, error: '缺少 kind / dir' };
    if (kind !== 'skill' && kind !== 'plugin') return { ok: false, error: `kind 不合法：${kind}` };
    const loc = installedBase(kind, dir);
    if (!loc.ok) return loc;
    const targetBase = loc.base;
    const safeDir = loc.name;
    // 2026-12-06（审计 P2-3）：新备份布局是 backups/<kind>/<safeDir>/<ts>；
    // 旧布局 backups/<manifest.id>/ 只作为兼容候选读取，且必须校验备份里的
    // manifest.id 与目标一致 —— 同 id 的 foo / foo_1 不会再互相回滚。
    const rawManifestId = String(readManifestOf(targetBase)?.manifest?.id || '').trim();
    const targetManifestId = rawManifestId;
    if (!targetManifestId) return { ok: false, error: '目标扩展缺少 manifest.id，拒绝回滚' };
    const backupsRoot = path.join(dataBase, 'plugin-data', 'extension-forge', 'backups', kind, safeDir);
    // 不再读取旧的 backups/<manifest.id>/ 布局：同 manifest.id 的 foo / foo_1
    // 在旧布局里共享同一目录，单凭备份里的 id 无法区分归属；宁可让升级前的
    // 历史备份不再自动回滚，也不把 A 的代码恢复进 B。
    const candidateRoots = [backupsRoot];

    // reverted- 前缀排除：那是"回滚前的现场"，不是可恢复的备份。
    // 同时排除 .tmp-* / 点目录 —— 崩溃留下的半份备份不能被选中。
    const cands = [];
    for (const root of candidateRoots) {
      try {
        for (const e of fs.readdirSync(root, { withFileTypes: true })) {
          if (!e.isDirectory()) continue;
          if (e.name.startsWith('reverted-') || e.name.startsWith('.') || /\.tmp-/i.test(e.name)) continue;
          cands.push({ name: e.name, dir: path.join(root, e.name) });
        }
      } catch { /* 无备份目录 */ }
    }
    cands.sort((a, b) => a.name.localeCompare(b.name));
    if (!cands.length) return { ok: false, error: '没有可用的备份（这个扩展没被升级过）' };

    // 候选必须是一份**完整且属于本目标**的扩展目录：清单 id 对不上（典型：
    // 同 manifest.id 的另一个目录）直接排除；入口/清单缺失也排除。
    const intact = cands.filter(({ dir }) => {
      try {
        const m = readManifestOf(dir);
        if (!m?.manifest?.id || String(m.manifest.id) !== targetManifestId) return false;
        return fs.existsSync(path.join(dir, 'index.js'))
          || fs.existsSync(path.join(dir, 'plugin.json'))
          || fs.existsSync(path.join(dir, 'skill.json'));
      } catch { return false; }
    });
    if (!intact.length) return { ok: false, error: '备份目录里没有完整可用的备份（缺少入口文件 / 清单，或 manifest.id 不匹配）' };
    const latest = intact[intact.length - 1];
    const backupDir = latest.dir;
    const now = new Date().toISOString().replace(/[:.]/g, '-');

    // 回滚前现场：先生成**完整副本**，再做替换。替换前绝不删除原版；
    // 任何一步失败都保留 target 或可恢复的 revertedDir。
    let revertedDir = path.join(backupsRoot, `reverted-${now}`);
    for (let n = 1; fs.existsSync(revertedDir) && n <= 100; n++) {
      revertedDir = path.join(backupsRoot, `reverted-${now}-${n}`);
    }
    const stagedDir = path.join(
      path.dirname(targetBase),
      `.forge-rollback-${safeDir}-${process.pid}-${Date.now().toString(36)}`
    );
    let revertedReady = false;
    let stagedReady = false;
    let targetTouched = false;
    try {
      fs.mkdirSync(backupsRoot, { recursive: true });

      // ① 先完整保存"回滚前现场"；失败时 target 未动。
      try {
        fs.mkdirSync(revertedDir, { recursive: false });
        copyDir(targetBase, revertedDir, []);
        revertedReady = true;
      } catch (e) {
        try { fs.rmSync(revertedDir, { recursive: true, force: true }); } catch { /* ignore */ }
        throw new Error(`保存回滚前现场失败：${e.message}`);
      }

      // ② 把备份复制到 target 同卷的隐藏临时目录，复制完整后才动 target。
      try {
        fs.mkdirSync(stagedDir, { recursive: false });
        copyDir(backupDir, stagedDir, []);
        const sm = readManifestOf(stagedDir);
        if (!sm?.manifest?.id || String(sm.manifest.id) !== targetManifestId) {
          throw new Error('备份清单 id 与目标不一致');
        }
        stagedReady = true;
      } catch (e) {
        try { fs.rmSync(stagedDir, { recursive: true, force: true }); } catch { /* ignore */ }
        throw new Error(`准备回滚副本失败：${e.message}`);
      }

      // ③ 两份完整副本都在，才开始替换。先删 target，再用同卷 rename 原子落位。
      targetTouched = true;
      fs.rmSync(targetBase, { recursive: true, force: true });
      fs.renameSync(stagedDir, targetBase);
      stagedReady = false;
    } catch (e) {
      let restored = false;
      if (targetTouched && revertedReady) {
        try {
          fs.rmSync(targetBase, { recursive: true, force: true });
          fs.mkdirSync(targetBase, { recursive: true });
          copyDir(revertedDir, targetBase, []);
          restored = true;
        } catch { /* 下面如实报告 revertedDir */ }
      }
      if (stagedReady) {
        try { fs.rmSync(stagedDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      const detail = targetTouched
        ? (restored
          ? '目标已恢复为回滚前原版'
          : `目标可能不完整；回滚前现场完整保留在 ${revertedDir}，可手工恢复`)
        : '目标未做任何改动';
      return { ok: false, error: `回滚失败：${e.message}（${detail}）` };
    }
    // 回滚把文件换回了升级前的版本 —— 基线若在升级时重算过，这里也要重算回来，
    // 否则同一个陷阱会以反方向再踩一次（升级过的模块在回滚后反被拦）。
    try {
      const rb = refreshBuiltinEntry(safeDir, { appRoot });
      if (rb.ok && rb.updated) log(`已重算内置基线：${safeDir}（${rb.files} 个文件）`);
      else if (!rb.ok) log(`⚠️ 重算内置基线失败（${safeDir}）：${rb.reason}`);
    } catch (e) { log(`⚠️ 重算内置基线异常（${safeDir}）：${e?.message || e}`); }
    // 回滚现场也遵守保留策略（旧实现只在 upgrade 时清理，反复回滚会无限膨胀）。
    pruneBackups(backupsRoot, { keep: 5, keepReverted: 3 });
    log(`已回滚 ${kind}：${safeDir}（恢复到备份 ${latest.name}）`);
    return { ok: true, kind, dir: safeDir, restoredFrom: latest.name, revertedTo: revertedDir };
  },

  /**
   * 跑四道闸门。
   * @param {{draftId: string}} args
   */
  'forge.gate': ({ draftId } = {}) => {
    if (!draftId) return { ok: false, error: '缺少 draftId' };
    return runGates(toolCtx(), sanitizeDraftId(draftId), gateOpts(draftId));
  },

  /** 列出所有草稿（含是否已装、闸门结论摘要）。 */
  'forge.list': () => {
    const root = stagingRoot(toolCtx());
    let ents = [];
    try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch { return { drafts: [] }; }
    const drafts = [];
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      const id = e.name;
      // `_` 前缀是内部目录（_snapshots / _meta），不是草稿 —— 不排除的话，
      // 快照目录（里面是完整代码副本）会被当成一个"草稿"列进清单里。
      if (id.startsWith('_')) continue;
      const stats = draftStats(toolCtx(), id);
      let gate = null;
      try { gate = runGates(toolCtx(), id, gateOpts(id)); }
      catch (err) { gate = { ok: false, error: err.message }; }
      const meta = readMetaRaw(toolCtx(), id);
      // 升级目标（「升级扩展」创建的草稿会在 meta 里记 upgradeOf）。
      // UI 靠它把「待安装」改成「待更新」—— 对已装插件的升级草稿显示"待安装"，
      // 用户会以为点下去会装个新的。目标已被卸载时回落为 null：那时它确实就是新装。
      const upgradeOf = meta.upgradeOf && upgradeTargetExists(meta.upgradeOf) ? meta.upgradeOf : null;
      drafts.push({
        draftId: id,
        files: stats.count,
        bytes: stats.total,
        kind: gate?.kind || null,
        name: gate?.manifest?.name || null,
        ok: gate?.ok === true,
        blocking: gate?.blocking || 0,
        confirm: gate?.confirm || 0,
        // 来源：市场口令下载的包要能一眼认出来（不是"某个草稿"）
        source: String(meta.source || ''),
        originName: String(meta.originName || ''),
        originCode: String(meta.originCode || ''),
        digest: gate?.digest || '',
        confirmedAt: meta.approval?.at ? new Date(meta.approval.at).toISOString() : '',
        upgradeOf
      });
    }
    // 新的在前（id 前缀是时间序）
    drafts.sort((a, b) => b.draftId.localeCompare(a.draftId));
    return { drafts };
  },

  /**
   * 签发「人工确认票据」—— 落地的唯一凭据。
   *
   * 闸门通过 ≠ 可以装。这条链上"人"的动作不能被跳过：
   *   闸门跑完 → 人看界面上的结论与要改的代码 → 人点确认 → 签票 → install 验票落地。
   *
   * 票绑定：**草稿 id + 内容摘要 + 动作（install/upgrade）+ 目标**。
   * 摘要对不上（确认期间被改）就失效；动作/目标对不上也不能跨用（例如
   * install 票不能改调 upgrade-install 覆盖内置扩展）。票一次性、10 分钟过期。
   * 调用方必须显式传 human=true —— 插件侧不认任何"系统自动帮你确认"的说法，
   * 这条能力只服务界面。
   *
   * @param {{draftId:string, digest?:string, human?:boolean}} args
   *   digest 是界面上展示的那一刻算出的摘要：传了就要求与现状一致，
   *   不一致说明界面看到的是旧结论，直接让它重新核对（而不是把人没看过的内容放行）。
   */
  'forge.confirm-ticket': ({ draftId, digest = '', human = false } = {}) => {
    if (!draftId) return { ok: false, error: '缺少 draftId' };
    if (human !== true) {
      return { ok: false, error: '确认票据只能由人工在界面上签发（缺少 human 标记）' };
    }
    const id = sanitizeDraftId(draftId);
    const tctx = toolCtx();
    if (!fs.existsSync(draftDir(tctx, id))) return { ok: false, error: '草稿不存在（可能已被丢弃）' };

    // 票据动作/目标必须与闸门使用的尺度一致：upgrade 目标（内置/trusted）
    // 可以走宽松档；install 永远是普通第三方尺度。先推导，再跑闸门。
    const metaNow = readMetaRaw(tctx, id);
    const up = metaNow.upgradeOf;
    let action = 'install';
    let target = null;
    if (up && upgradeTargetExists(up)) {
      const loc = installedBase(up.kind, up.dir);
      if (!loc.ok) {
        return { ok: false, error: `升级目标已不可用：${loc.error}，请重新打开升级` };
      }
      const tm = readManifestOf(loc.base);
      const targetId = String(tm?.manifest?.id || up.id || '');
      if (!targetId) return { ok: false, error: '升级目标缺少合法 manifest.id，拒绝签票' };
      action = 'upgrade';
      target = { kind: up.kind, dir: loc.name, id: targetId };
    }

    // 以"现在"为准重跑一次：票据只对当前这份内容 + 当前这份结论有效
    // 2026-11-24 修（P2）：签票原先走默认 maxFiles=200，而升级落地入口为
    //   大扩展放宽到 count+10 —— 同一草稿两套尺子，>200 文件的升级永远
    //   签不出票据（票据是落地唯一凭据），流程卡死。这里对齐落地口径。
    const stats = draftStats(tctx, id);
    const baseOpts = gateOpts(id);
    const gate = runGates(tctx, id, {
      ...baseOpts,
      loaderExempt: action === 'upgrade' ? baseOpts.loaderExempt === true : false,
      maxFiles: Math.max(GATE_MAX_FILES, stats.count + 10)
    });
    if (!gate.ok) {
      return { ok: false, error: `闸门未通过（${gate.blocking} 项阻断），不能签发确认票据`, gate };
    }
    if (!gate.digest) return { ok: false, error: '草稿内容摘要计算失败，拒绝签发票据' };
    if (digest && String(digest) !== String(gate.digest)) {
      return {
        ok: false, stale: true, gate,
        error: '草稿在你确认之前又变了（内容摘要对不上）—— 请重新核对闸门结论再确认'
      };
    }
    if (action === 'install') target = { kind: gate.kind, id: String(gate.manifest?.id || '') };

    const token = crypto.randomBytes(16).toString('hex');
    const at = Date.now();    writeMetaRaw(tctx, id, {
      ...metaNow,
      approval: { token, digest: gate.digest, at, consumed: false, action, target }
    });
    log(`签发确认票据：草稿 ${id}（${action}${target?.dir ? ` → ${target.dir}` : ` → ${target?.id || '?'}`}，`
      + `摘要 ${gate.digest.slice(0, 12)}…，10 分钟内有效）`);
    return {
      ok: true,
      approvalToken: token,
      digest: gate.digest,
      action,
      target,
      expiresInSec: Math.round(APPROVAL_TTL_MS / 1000),
      gate
    };
  },

  /**
   * 落地：把放行过的草稿搬进 skills/ 或 plugins/。
   *
   * ⚠️ 这是本插件唯一的"写模块目录"通道。它**强制**先跑闸门 ——
   *    即使调用方忘了检查，这里也会拦。装之前再确认一次，
   *    是因为闸门结论与安装之间可能隔着人工确认（期间草稿可能被改）。
   *
   * ⚠️ 还必须有一张**人工确认票据**（forge.confirm-ticket 签发）。
   *    闸门通过只说明"静态检查没发现问题"，不说明"有人同意装它"。
   *    票据绑内容摘要 + 一次性 + 有有效期 —— 这三条一起才让"人确认过的
   *    就是即将落盘的那份字节"成立。
   *
   * @param {{draftId: string, confirmIssues?: boolean, approvalToken?: string}} args
   *   confirmIssues=true 表示用户已知悉 confirm 级问题仍要安装。
   *   approvalToken 由 /api/forge/confirm 在人工点击时签发。
   */
  'forge.install': ({ draftId, confirmIssues = false, approvalToken = '' } = {}) => {
    if (!draftId) return { ok: false, error: '缺少 draftId' };
    const id = sanitizeDraftId(draftId);
    const tctx = toolCtx();

    // ① 强制过闸（不信任调用方）
    // ⚠️ 必须用 gateOpts()，不能手写 `{ allowNetwork }`（2026-10-07 修）。
    //   落地是**最关键**的一次复核（文档称"不信任调用方"，因为草稿在人工确认期间
    //   可能已被改动），而它原先漏了 env → gate.js 的第 5 道「环境适配」闸门
    //   （opts.env 缺省时返回 {ok:true, skipped:true}）被静默跳过，
    //   于是"落地时的强制复核"反而比预检更弱，requires 缺失 / api.xxx 不存在都拦不住。
    //   gateOpts() 的存在理由正是这个，别绕过它。
    // 2026-11-29 修（审查 P2）：maxFiles 与 confirm-ticket / upgrade-install 同口径
    //   放宽 —— zip 导入允许 600 条目、签票闸也放宽了，唯独这里仍用默认 200：
    //   200+ 文件的包"签票成功 → 安装永远报闸门未通过"，流程卡死。
    const gate = runGates(tctx, id, {
      ...gateOpts(id),
      // install 永远是"新装"：即使草稿带 upgradeOf，也不能借用内置/trusted
      // 目标的豁免（它会落到 _1 目录，加载器按普通第三方扫描）。
      loaderExempt: false,
      maxFiles: Math.max(GATE_MAX_FILES, draftStats(tctx, id).count + 10)
    });
    if (!gate.ok) {
      return {
        ok: false,
        error: `闸门未通过（${gate.blocking} 项阻断）`,
        gate
      };
    }
    if (gate.confirm > 0 && !confirmIssues) {
      return {
        ok: false,
        error: `有 ${gate.confirm} 项需要确认后才可安装（未传 confirmIssues）`,
        gate,
        needConfirm: true
      };
    }

    // ①' 人工确认票据（闸门替代不了"有人同意"）
    const ticket = verifyApproval(tctx, id, gate, approvalToken, {
      action: 'install',
      target: { kind: gate.kind, id: String(gate.manifest?.id || '') }
    });
    if (!ticket.ok) return { ...ticket, gate };
    markApprovalConsumed(tctx, id, true);

    // ② 目标目录：skill.json → skills/，plugin.json → plugins/
    const kind = gate.kind;
    const baseDir = path.join(appRoot, kind === 'plugin' ? 'plugins' : 'skills');

    // ③ 目录名：用清单 id，冲突则递增（绝不覆盖 —— 覆盖写一半会让热重载加载出半截代码）
    //
    // 2026-12-05 修（NEW-P3-006）：旧实现是 existsSync 判空 → mkdirSync(recursive) → copyDir。
    //   两个**不同草稿**声明同一个 manifest id 并发安装时，两边 existsSync 都为空、
    //   都选中 <id>，recursive mkdir 不报错，copyDir 的 copyFileSync 静默互覆 →
    //   落盘目录是两份草稿的混合体，而两边都返回成功（闸门结论 ≠ 真正装进去的东西）。
    //   改为**原子占位**：mkdirSync 不带 recursive（目标已存在即 EEXIST），用它的
    //   排他性决定名字 —— 谁先建成谁拥有，另一个自动换 _1/_2，绝不交叉写。
    const wantName = sanitizeDraftId(String(gate.manifest?.id || id));
    try { fs.mkdirSync(baseDir, { recursive: true }); } catch { /* 权限问题留给下面的原子占位报错 */ }
    let finalName = wantName;
    let claimed = false;
    let lastClaimError = null;
    for (let n = 0; n <= 100; n++) {
      const cand = n === 0 ? wantName : `${wantName}_${n}`;
      try {
        fs.mkdirSync(path.join(baseDir, cand));      // 非 recursive：已存在则 EEXIST
        finalName = cand;
        claimed = true;
        break;
      } catch (error) {
        lastClaimError = error;
        if (error?.code !== 'EEXIST') break;         // 权限/磁盘等真错误，别继续试名字
      }
    }
    if (!claimed) {
      markApprovalConsumed(tctx, id, false);
      const detail = lastClaimError?.code === 'EEXIST'
        ? `同名目录过多（${wantName} / ${wantName}_1 … _100 都已存在），请先清理旧安装`
        : `无法创建安装目录（${lastClaimError?.code || lastClaimError?.message || '未知错误'}）`;
      return { ok: false, error: detail, gate };
    }
    const target = path.join(baseDir, finalName);

    // ④ 复制（不是移动：保留暂存副本便于回溯"当初怎么生成的"）
    // 目录已在 ③ 里原子建好且归本次所有 —— 拷贝失败时整个删掉即可，不会误删别人。
    const copied = [];
    try {
      const src = draftDir(tctx, id);
      copyDir(src, target, copied);
    } catch (e) {
      // 失败要清理半成品，否则会留下一个残缺目录被当成扩展加载
      try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* ignore */ }
      // 票还回去：内容没落地，人刚才的确认不该白白消耗掉
      markApprovalConsumed(tctx, id, false);
      return { ok: false, error: `落地失败：${e.message}` };
    }

    // ⑤ 记一笔来源（可追溯：这个扩展是模型生成的、来自哪个草稿）
    try {
      const m = readMetaRaw(tctx, id);
      fs.writeFileSync(path.join(target, '.forge-origin.json'), JSON.stringify({
        generatedBy: 'extension-forge',
        draftId: id,
        at: new Date().toISOString(),
        model: gate.manifest?.name || '',
        confirmIssues: confirmIssues === true,
        // 来源与确认留痕：事后查"这东西谁放行的"时，只有这里说得出话
        source: String(m.source || ''),
        originName: String(m.originName || ''),
        originCode: String(m.originCode || ''),
        confirmedBy: 'human',
        confirmedAt: m.approval?.at ? new Date(m.approval.at).toISOString() : '',
        digest: String(gate.digest || '')
      }, null, 2), 'utf8');
    } catch { /* 来源记录失败不影响安装 */ }

    if (!cfg().keepStaging) { clearDraft(tctx, id); clearSnapshots(id); clearDraftMeta(id); }

    log(`已落地 ${kind}：${finalName}（${copied.length} 个文件）`);
    return {
      ok: true,
      kind,
      // ⚠️ id 与 dir 是**两件事**，别混用：
      //    · dir   = 磁盘上的目录名，id 撞车时会变成 `xxx_1`
      //    · id    = 清单里的 id，也是**注册表/配置里的键** —— 扩展被装载后就是按它注册的
      //    要开关这个扩展（写 skills.<id>.enabled）必须用 id：用 dir 的话，
      //    一旦发生过撞车重命名，就会给一个不存在的 id 写配置，开关静默失效。
      id: String(gate.manifest?.id || finalName),
      dir: finalName,
      path: target,
      files: copied,
      gate: { blocking: gate.blocking, confirm: gate.confirm, notice: gate.notice }
    };
  },

  /** 丢弃一个草稿（连同它的快照一起删）。 */
  'forge.discard': ({ draftId } = {}) => {
    if (!draftId) return { ok: false, error: '缺少 draftId' };
    const id = sanitizeDraftId(draftId);
    const ok = clearDraft(toolCtx(), id);
    // ⚠️ 快照必须一起删。只删草稿的话 _snapshots/<id>/ 会永久累积 ——
    //    快照里是完整文件内容，攒久了就是一堆没人会看、也没人知道能删的垃圾。
    //    （这个坑是实测时发现暂存区里躺着一个孤儿快照才注意到的。）
    clearSnapshots(id);
    clearDraftMeta(id);
    return ok ? { ok: true } : { ok: false, error: '删除失败（草稿可能不存在）' };
  },

  /** 读一个草稿的全部文件内容（给 UI 展示生成的代码）。 */
  'forge.read-draft': ({ draftId } = {}) => {
    if (!draftId) return { ok: false, error: '缺少 draftId' };
    const id = sanitizeDraftId(draftId);
    const base = draftDir(toolCtx(), id);
    if (!fs.existsSync(base)) return { ok: false, error: '草稿不存在' };
    const files = [];
    const walk = (dir, depth) => {
      if (depth > MAX_DRAFT_DIR_DEPTH) return;
      let ents;
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const fp = path.join(dir, e.name);
        if (e.isDirectory()) { walk(fp, depth + 1); continue; }
        const rel = path.relative(base, fp).replace(/\\/g, '/');
        let content = '';
        try {
          const st = fs.statSync(fp);
          // 超大文件不整个回给前端（前端只做展示）
          content = st.size > 256 * 1024 ? `（文件 ${(st.size / 1024).toFixed(0)}KB，过大不展示）` : fs.readFileSync(fp, 'utf8');
        } catch { content = '（读取失败）'; }
        files.push({ path: rel, content });
      }
    };
    walk(base, 0);
    files.sort((a, b) => a.path.localeCompare(b.path));
    return { ok: true, draftId: id, files };
  }
};

/**
 * 删掉某个草稿的全部快照。
 * 为什么单独一个函数：草稿与快照在 staging 下的两棵子树里（<draftId>/ 与
 * _snapshots/<draftId>/），任何"清理草稿"的地方都必须同时管到两边 ——
 * 漏一处就是一批没人会看、也没人知道能删的残留（快照里是完整文件内容）。
 */
function clearSnapshots(draftId) {
  try {
    fs.rmSync(path.join(stagingRoot(toolCtx()), '_snapshots', sanitizeDraftId(draftId)), { recursive: true, force: true });
  } catch { /* 没有快照就算了 */ }
}

/**
 * 删掉草稿的元数据。与 clearSnapshots 同一个道理：草稿在 staging 下有三处痕迹
 * （<draftId>/、_snapshots/<draftId>/、_meta/<draftId>.json），
 * 任何"清理草稿"的地方都必须三处一起管，漏一处就是永久残留。
 */
function clearDraftMeta(draftId) {
  try {
    fs.rmSync(path.join(stagingRoot(toolCtx()), '_meta', `${sanitizeDraftId(draftId)}.json`), { force: true });
  } catch { /* 没有就算了 */ }
}

/**
 * 裁掉过旧的升级备份。
 *
 * 为什么需要（2026-10-28 审计 M7）：每次升级都会把原版整目录复制到
 * `plugin-data/extension-forge/backups/<id>/<ts>/`，而这里**从来没有清理** ——
 * 反复升级一个大扩展会让 data 目录无限膨胀（bundle 那边有 prune，forge 没有对等机制）。
 * 保留策略：普通备份留最近 5 份，`reverted-*`（回滚前的现场，可能是唯一的救命副本）
 * 留最近 3 份。只删备份根下的子目录，删失败不影响升级结果。
 */
function pruneBackups(backupsRoot, { keep = 5, keepReverted = 3 } = {}) {
  try {
    const names = fs.readdirSync(backupsRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory()).map((e) => e.name).sort();
    const plain = names.filter((n) => !n.startsWith('reverted-'));
    const reverted = names.filter((n) => n.startsWith('reverted-'));
    const drop = [
      ...plain.slice(0, Math.max(0, plain.length - keep)),
      ...reverted.slice(0, Math.max(0, reverted.length - keepReverted))
    ];
    let n = 0;
    for (const d of drop) {
      try { fs.rmSync(path.join(backupsRoot, d), { recursive: true, force: true }); n += 1; }
      catch { /* 单个删不掉就跳过，下次升级还会再试 */ }
    }
    return n;
  } catch { return 0; }
}

/** 递归复制目录（保留相对结构）。 */
function copyDir(from, to, acc, depth = 0) {
  // ⚠️ 2026-11-18 修（P2）：加深度上限 + 不跟随符号链接/目录联接。
  //   这条是 install / upgrade / rollback 的**唯一落地路径**，原来没有上限：
  //   插件目录里一个指向祖先的 junction（isDirectory() 对 junction 返回 true）
  //   就会无限递归，或把整盘内容拷进 backups/。其它遍历路径都有 depth>8 的闸。
  if (depth > MAX_DRAFT_DIR_DEPTH) throw new Error(`目录层级过深（>${MAX_DRAFT_DIR_DEPTH}）：${from}`);
  const ents = fs.readdirSync(from, { withFileTypes: true });
  for (const e of ents) {
    const fp = path.join(from, e.name);
    const tp = path.join(to, e.name);
    let link = false;
    try { link = fs.lstatSync(fp).isSymbolicLink(); } catch { /* 读不到按普通项处理 */ }
    if (link) continue;
    if (e.isDirectory()) { fs.mkdirSync(tp, { recursive: true }); copyDir(fp, tp, acc, depth + 1); continue; }
    fs.copyFileSync(fp, tp);
    acc.push(path.relative(from, fp).replace(/\\/g, '/'));
  }
}

/**
 * 读一个扩展目录的清单（skill.json 优先，plugin.json 兜底，与 plugin-loader 同序）。
 * 含 BOM 处理 —— 已装扩展也可能是 Windows 编辑器写的。
 */
function readManifestOf(base) {
  for (const name of ['skill.json', 'plugin.json']) {
    try {
      let text = fs.readFileSync(path.join(base, name), 'utf8');
      if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
      return { kind: name === 'skill.json' ? 'skill' : 'plugin', manifest: JSON.parse(text), file: name };
    } catch { /* 下一个 / 不存在 / 解析失败都按"没有"处理 */ }
  }
  return null;
}

/**
 * 递归复制目录，但白名单外的后缀跳过并记录（闸门对它们一票否决，复制了也装不上）。
 * 2026-11-29（P3-4）：与 copyDir 同口径补深度上限 + 符号链接/junction 跳过 ——
 * 原来这条 upgrade-start 落草稿路径没有闸，一个指向祖先的 junction 会递归到
 * 路径超长抛错，或把整盘内容拷进草稿。
 */
function copyDirFiltered(from, to, skipped, root = from, depth = 0) {
  if (depth > MAX_DRAFT_DIR_DEPTH) throw new Error(`目录层级过深（>${MAX_DRAFT_DIR_DEPTH}）：${from}`);
  // 目标根目录可能还不存在（upgrade-start 是这条路径的第一个调用者）
  fs.mkdirSync(to, { recursive: true });
  const ents = fs.readdirSync(from, { withFileTypes: true });
  for (const e of ents) {
    const fp = path.join(from, e.name);
    const tp = path.join(to, e.name);
    let link = false;
    try { link = fs.lstatSync(fp).isSymbolicLink(); } catch { /* 读不到按普通项处理 */ }
    if (link) continue;
    if (e.isDirectory()) {
      fs.mkdirSync(tp, { recursive: true });
      copyDirFiltered(fp, tp, skipped, root, depth + 1);
      continue;
    }
    if (!ALLOWED_EXT.test(e.name)) { skipped.push(path.relative(root, fp).replace(/\\/g, '/')); continue; }
    fs.copyFileSync(fp, tp);
  }
}

/** 统计一个目录下的文件总数（深度 8，与草稿 walk 上限一致）。 */
function countFiles(base) {
  let n = 0;
  const walk = (dir, depth) => {
    if (depth > MAX_DRAFT_DIR_DEPTH) return;
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const fp = path.join(dir, e.name);
      if (e.isDirectory()) { walk(fp, depth + 1); continue; }
      n++;
    }
  };
  walk(base, 0);
  return n;
}

/** 读一个目录下所有文本文件（utf8，读不了的跳过）—— compare-installed 的对比底料。 */
function readAllText(base) {
  const out = {};
  const walk = (dir, depth) => {
    if (depth > MAX_DRAFT_DIR_DEPTH) return;
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const fp = path.join(dir, e.name);
      if (e.isDirectory()) { walk(fp, depth + 1); continue; }
      const rel = path.relative(base, fp).replace(/\\/g, '/');
      try { out[rel] = fs.readFileSync(fp, 'utf8'); } catch { /* 二进制读不了就跳过 */ }
    }
  };
  walk(base, 0);
  return out;
}

/**
 * 给 prompt 用：有草稿待确认时提一句，平时不占 token。
 * （与 self-doctor 的 promptSections 同款做法。）
 *
 * ⚠️ priority 必须保持 0（排【可用技能】最末，缓存热区，2026-10-08 改）：
 *    这一段的内容随草稿生命周期变化（起草→过闸→确认/丢弃），排在中间时它一变，
 *    后面所有段落的字节位置全被推走 —— cache-guard 的 prompt-drift 记录里
 *    当场截到过它。放到最末（与 self-doctor-alert 同款）后，它变只作废自己这一段。
 */
/**
 * 待确认草稿的提示段（2026-11-18 优化）：
 *   原来每条消息都走 forge.list → 对每个草稿跑「全目录 stat + 全量读 JS + 逐规则正则 +
 *   draftDigest 全量 sha256 + 两次 readdir」。群聊高频时这是每消息几 MB 的同步 IO。
 *   现在按「草稿目录列表 + 目录 mtime」做 60 秒缓存：草稿一有增删就换 key，立刻重算；
 *   纯内容改动最多滞后一分钟，而这一段只是给模型的提示，不影响任何校验。
 */
let pendingMemo = { at: 0, key: '', value: [] };

function stagingSignature(root) {
  try {
    const ents = fs.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('_'));
    return ents.map((e) => {
      let m = 0;
      try { m = fs.statSync(path.join(root, e.name)).mtimeMs; } catch { /* ignore */ }
      return `${e.name}:${m}`;
    }).sort().join('|');
  } catch { return ''; }
}

export function promptSections() {
  try {
    const root = stagingRoot(toolCtx());
    const sig = stagingSignature(root);
    const now = Date.now();
    if (pendingMemo.key === sig && now - pendingMemo.at < 60000) return pendingMemo.value;
    const { drafts } = providers['forge.list']({});
    const pending = drafts.filter((d) => d.ok && d.files > 0);
    const value = pending.length ? [{
      id: 'forge-pending',
      title: '待确认的自创扩展',
      priority: 0,
      content: `有 ${pending.length} 个已通过闸门、等待用户确认安装的自创扩展：`
        + pending.map((d) => `${d.name || d.draftId}（${d.kind}）`).join('、')
        + '。可以提醒用户去 harness → 自创扩展 里确认安装。'
    }] : [];
    pendingMemo = { at: now, key: sig, value };
    return value;
  } catch {
    return [];
  }
}
