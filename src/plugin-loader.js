// Skill / 插件加载器：扫描 plugins/ 与 skills/ 两个目录。
//
// 两个目录的区别是**语义分类**，不是格式新旧（两种清单文件功能完全等价，
// 走同一条 normalizeManifest —— 只有"什么时候会被执行"这件事不同）：
//
//   plugins/   确定性型（kind = 'plugin'）
//              提供**能力**（providers）或**钩子**（hooks）。核心代码按能力名取用，
//              满足条件就一定被执行，不经过 LLM，模型想忽略也忽略不掉。
//              例：账号池、图片兼容、思考适配、禁言状态、抽帧、语音转文字、回复安全网。
//
//   skills/    LLM 型（kind = 'skill'）
//              注册**工具**（registerTool）+ 提示词片段。工具进模型的 function 列表，
//              用不用、什么时候用由模型自己判断。
//              例：计算器、文本工具、天气查询、随机图、表情标注。
//
//   ⚠️ 只有工具会进模型的 tools 列表。所以"想接入 LLM"只有一条路：registerTool。
//      只写 providers 的模块放进 skills/ 对模型是完全隐形的 —— 加载器会就这种情况
//      给出明确警告（见 lintKindPlacement），否则它会静默失效得毫无线索。
//
// 安全机制（沿用并加强）：
//   1. 权限声明：只有声明了 web_fetch 权限才拿得到 fetch
//   2. 错误隔离：单个 Skill 加载/注册失败只影响它自己
//   3. 资源回收：卸载/热重载时按 skillId 批量注销工具 + 清能力 + 调 dispose
//   4. 生命周期真实性：禁用一定调 deactivate，避免"开关关了但监听器还在"

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { registerTool, unregisterTool, unregisterToolsBySkill, getTool, listTools, getToolAvailability, beginToolsetBatch, endToolsetBatch } from './tool-registry.js';
import { guardToolExecute } from './tool-guard.js';
import { skillManager } from './skills/manager.js';
import { normalizeManifest, isManifestUsable, SKILL_API_VERSION, kindOfDir } from './skills/manifest.js';
import { logger } from './logger.js';
import { DANGEROUS_MODULE_PATTERN } from './dangerous-modules.js';
// 全局对象 / process 别名规则：与 forge / fix 两道闸共享同一份正则真源（2026-12-05）。
import { DANGER_PATTERNS, hitsAliasNoStrings } from './harness/danger-rules.mjs';
// 插件界面契约（常量 / 路径校验 / URL 拼装 / CSP）—— 与 src/app.js 的静态服务、
// ui/app/06-settings-render.js 的弹层共用同一份，见 src/skills/panel.js。
import { PANEL_ROUTE_PREFIX, PANEL_DATA_FILE, normalizePanelAsset, panelUrl, panelDataUrl } from './skills/panel.js';
import { skillErrorText } from './skills/errors.js';
import { getConfig, DATA_DIR } from './config.js';
// 受保护 fetch（H3）：扩展的 api.fetch 必须走这里，不能给裸 globalThis.fetch
import { guardedFetch } from './safe-fetch.js';
import { sanitizeToolContext } from './plugin-context.js';
import { atomicWriteText } from './atomic-write.js';
// 注释剥离：危险模式正则只容忍空白，不容忍 token 之间的注释。详见 comment-strip.js。
import { scrubComments } from './comment-strip.js';
// 反混淆归一化（2026-12-05）：还原字符串里的转义、把 `'proc' + 'ess'` 折成一个字面量，
// 让下面的规则能看见被拆开 / 转义过的名字。原文与归一化文本各跑一遍、取并集。
import { deobfuscateLiterals, decodeIdentifierEscapes, stripStringLiterals } from './deobfuscate.js';

// ⚠️ 必须以**模块自身位置**为锚点，不能用 process.cwd()。
// 打包/安装版里 App 文件在 <install>/resources/app/，而快捷方式的"起始位置"
// 通常是 <install>/ —— 用 cwd 会解析到不存在的目录，导致 skills/ 与 plugins/
// **静默加载 0 个**（既不报错也不打日志，排查成本极高）。
// 项目内其它模块（app.js 的 UI_DIR、config.js 的 ROOT）都是同一约定。
const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 导出两个根目录：routes.js 的"删除模块"接口要据此校验
// "目标目录确实在 skills/ 或 plugins/ 之内"，必须与加载器共用同一份路径，
// 否则校验口径会与实际加载位置分叉（自定义 roots 时尤其危险）。
export const SKILLS_DIR = path.resolve(APP_ROOT, 'skills');
export const PLUGINS_DIR = path.resolve(APP_ROOT, 'plugins');

// 由 app.js 在创建 OneBotClient 后注入，供声明了 qq_sticker 权限的插件调用 QQ 协议接口。
let onebotClient = null;
// qq_sticker 权限只暴露表情同步真正用到的两个只读接口（见 createSkillApi 的 qqCall）。
const QQ_STICKER_CALL_METHODS = new Set(['fetch_custom_face_detail', 'get_image']);
export function setOnebotClient(client) {
  onebotClient = client;
}

// ── 插件静态准入（P0-7）────────────────────────────────────────────────────
//
// 插件是 `await import()` **直接进主进程**执行的，与主进程共享同一个 `process`。
// createSkillApi 的 permissions 只拦得住 fetch —— fs / child_process 是插件自己
// import 的，权限层根本碰不到。所以「装一个插件」实际等于「把整机交给它」。
//
// 这里做的不是隔离（那需要 worker_threads / 子进程 + JSON-RPC，工程量大），
// 而是**把信任边界显式化**：
//   - **随应用分发的模块**（列在 builtin-modules.json 基线里）视为可信，一律放行；
//   - **第三方模块**（市场 zip / forge 生成 / 本地导入 / 自定义 roots）若触碰
//     进程/网络栈/凭据，默认**拒绝加载**并给出可操作提示，必须在
//     config.trustedPlugins 里显式登记 id 才放行。
// 于是「装插件即交出整机」从默认行为变成了知情选择。
//
// 判据用「能力」而不是「某段字符串」：字符串黑名单追不上 require('f'+'s')、
// fs['readFileSync'] 这类等价写法，而 import 目标是无法等价改写的。

const BUILTIN_BASELINE_FILE = path.join(APP_ROOT, 'builtin-modules.json');

/**
 * 读内置基线（随包分发的 builtin-modules.json）。
 *
 * ⚠️ 为什么必须是**显式基线文件**，而不能"目录在 plugins/ 或 skills/ 下就算内置"
 *   （2026-10-07 两次踩坑的教训）：
 *   ① 第一次用硬编码 id 名单 → 漏掉 skills/ 下8 个内置技能，全被拦成"加载失败"，
 *      而且每新增一个内置模块就会再犯一次。
 *   ② 第二次改成"按路径判内置" → 第三方安装的插件**恰好也装在** ROOT/plugins 与
 *      ROOT/skills 下（见 market.js:297 与 extension-forge/index.js:640），
 *      于是闸门被完全绕过 —— 比原来的漏洞更糟。
 *   只有"随包分发时就在清单里"这个判据才对：它是打包那一刻的事实，
 *   第三方无论叫什么名字、装在哪都进不了这个名单。
 *
 * 兜底：基线文件缺失/损坏时**不放行任何模块**（fail-closed）——
 * 大不了 23 个内置全部走 trustedPlugins 提示，也不能让闸门静默失效。
 */
let _builtinIds = null;
let _builtinMap = null;
let _builtinMtime = -1;
function builtinBaseline() {
  // 带 mtime 校验的缓存（2026-10-08）：应用内"落地后重算基线"（refreshBuiltinEntry）
  // 会重写 builtin-modules.json，缓存必须能感知文件已变 —— 否则同一进程里刷新完
  // 仍按旧指纹判，模块会被自己刚写的新基线再拦一次。
  let mtime = -1;
  try { mtime = fs.statSync(BUILTIN_BASELINE_FILE).mtimeMs; } catch { mtime = -1; }
  if (_builtinMap && (mtime === -1 || mtime === _builtinMtime)) return _builtinMap;
  _builtinMtime = mtime;
  _builtinMap = new Map();
  _builtinIds = new Set();
  try {
    const raw = JSON.parse(fs.readFileSync(BUILTIN_BASELINE_FILE, 'utf8'));
    for (const m of (raw?.modules || [])) {
      const dir = String(m?.dir ?? '').trim();
      if (!dir) continue;
      _builtinMap.set(dir, m);
      _builtinIds.add(dir);
    }
  } catch {
    // fail-closed：读不到基线就不认任何内置（见上方注释）
  }
  return _builtinMap;
}
function builtinModuleIds() {
  if (!_builtinIds) builtinBaseline();
  return _builtinIds;
}

/**
 * 这个**目录名**是不是随应用分发的内置模块。
 *
 * 2026-10-22：给 UI 的"来源"筛选用（内置 / 第三方分开，方便管理）。
 * ⚠️ 只按目录名比对，**不校验内容指纹** —— 与 checkPluginTrust 有意不同：
 *   那边判"能不能免检"，被改过的内置模块必须走能力扫描；
 *   这里判"它是不是随应用带的那个"，被「升级扩展」改过的内置模块**仍然是**
 *   随应用带的那一个（用户要的是"哪些是我后来装的"，不是"哪些被改过"）。
 *   目录名是磁盘上真实的一级目录名，第三方装进来无法自选（安装器遇同名会递增后缀）。
 */
export function isBuiltinModuleDir(dirName) {
  return builtinModuleIds().has(String(dirName || ''));
}

/**
 * 读 forge 安装来源标记（2026-12-06）。
 *
 * 市场安装 / 锻造台安装都会在落盘后由 forge 写 `.forge-origin.json`；它记录
 * generatedBy / source / confirmedBy / digest。这个文件是**安装器写的**，
 * 不是插件包自带 —— zip-install 已把它从导入包里剥掉，forge 在拷贝完成后重写。
 * 因此它可以作为"这个目录经过 forge（人类确认）安装"的标记，用于兼容市场插件：
 * 这些插件历史上依赖 ctx.onebot / ctx.store / ctx.sender，如果按普通第三方
 * 插件裁剪会全部失效。
 */
export function forgeOriginOf(dir) {
  try {
    const root = path.resolve(String(dir || ''));
    // 2026-12-06（P1）：Windows 文件系统大小写不敏感，`.FORGE-ORIGIN.JSON`
    // 会被 readFileSync 当成 `.forge-origin.json`。本地导入包只要带一个大写变体，
    // 就能拿到 forge/市场插件的完整宿主上下文。必须按 readdir 的真实名字精确匹配。
    const names = fs.readdirSync(root);
    if (!names.includes('.forge-origin.json')) return null;
    const p = path.join(root, '.forge-origin.json');
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const m = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!m || typeof m !== 'object') return null;
    if (String(m.generatedBy || '') !== 'extension-forge') return null;
    return m;
  } catch { return null; }
}

/**
 * 一个模块目录的宿主访问级别。
 * @param {string} dir 模块根目录
 * @param {string[]} permissions manifest.permissions
 * @returns {{builtin:boolean, trusted:boolean, forgeTrusted:boolean, forgeOrigin:object|null, fullHostAccess:boolean}}
 */
export function pluginHostAccess(dir, permissions = []) {
  const resolved = path.resolve(String(dir || ''));
  const dirName = path.basename(resolved);
  const parent = path.dirname(resolved);
  const builtin = isBuiltinModuleDir(dirName)
    && [path.resolve(PLUGINS_DIR), path.resolve(SKILLS_DIR)].some((root) => root === parent);
  let trusted = false;
  try { trusted = (getConfig().trustedPlugins || []).map(String).includes(dirName); } catch { trusted = false; }
  const forgeOrigin = forgeOriginOf(resolved);
  const forgeTrusted = !!forgeOrigin;
  // 2026-12-06（P1）：manifest.permissions 是插件作者自己写的，不能成为
  // “原始 onebot/store/sender”的授权来源。只有随包内置、用户显式 trustedPlugins、
  // 或经过 forge 安装（带来源标记）的模块才拿完整宿主对象；普通第三方一律走
  // plugin-context 的当前会话门面。需要 QQ 原始能力的第三方插件应改用
  // permissions: ["qq_sticker"] 的 api.qqCall（只读表情接口），而不是自声明 qq_raw。
  const fullHostAccess = builtin || trusted || forgeTrusted;
  return { builtin, trusted, forgeTrusted, forgeOrigin, fullHostAccess };
}

/** 递归列出模块目录下全部文件（相对路径，跳过 node_modules 与隐藏项，深度上限 8）。 */
function walkModuleFiles(dir, root = dir, out = [], depth = 0, includeSkipped = false) {
  // 2026-11-25 修（历轮暂缓项复核）：静默期指纹专用 includeSkipped=true ——
  //   能力闸的 H1 依赖链会 import node_modules / 点开头目录里的代码，而指纹原先
  //   跳过这些路径，静默期内对它们的真实编辑被判成"余波"丢弃，插件改了不生效、
  //   要重启才好。带 4000 文件上限，避免大依赖树拖慢每次静默裁决。
  if (depth > 8 || (includeSkipped && out.length >= 4000)) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (includeSkipped && out.length >= 4000) break;
    if (!includeSkipped && (e.name === 'node_modules' || e.name.startsWith('.'))) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkModuleFiles(p, root, out, depth + 1, includeSkipped);
    else out.push(path.relative(root, p).replace(/\\/g, '/'));
  }
  return out;
}

/**
 * 重算某个内置模块的基线指纹并写回 builtin-modules.json（2026-10-08 新增）。
 *
 * 为什么需要它：应用内两条**用户确认过的改动**路径 ——
 *   · harness → 升级扩展（extension-forge 覆盖安装 / 回滚）
 *   · harness → 自动修复（self-fix 落地 / 回滚）
 * ——会改内置模块的文件，但随包基线不会跟着变。下一轮热重扫时内容指纹失配，
 * 模块会被本文件的能力闸当"占名顶替"拦下（文案还写着"触碰高危能力"，非常误导）。
 * 落地/回滚成功后立刻重算，让基线与磁盘对齐。
 *
 * 不做的事（有意为之）：**不覆盖"装新扩展"**。新装的模块本来就该走第三方信任流程
 * （trustedPlugins），自动进基线等于把信任边界悄悄放宽；这里的判据是
 * "目录名已经在内置清单里"，新名字天然不满足。
 *
 * 口径与 .workbuddy/tools/refresh-builtin-baseline.mjs 一致：
 * 整目录逐文件 sha1 前 16 位、跳过 node_modules 与隐藏项、深度上限 8。
 * @returns {{ok:boolean, updated?:boolean, files?:number, skipped?:string, reason?:string}}
 */
export function refreshBuiltinEntry(dirName, { appRoot = APP_ROOT } = {}) {
  const dir = String(dirName ?? '').trim();
  if (!dir) return { ok: false, reason: '目录名为空' };
  const baselineFile = path.join(appRoot, 'builtin-modules.json');
  let doc;
  try { doc = JSON.parse(fs.readFileSync(baselineFile, 'utf8')); }
  catch (e) { return { ok: false, reason: `读不到基线（${e?.message || e}）` }; }
  const modules = Array.isArray(doc?.modules) ? doc.modules : [];
  const entry = modules.find((m) => String(m?.dir ?? '') === dir);
  if (!entry) return { ok: true, updated: false, skipped: 'not-builtin' };
  const sub = entry.kind === 'skill' ? 'skills' : 'plugins';
  const modDir = path.join(appRoot, sub, dir);
  if (!fs.existsSync(modDir)) return { ok: false, reason: `模块目录不存在：${dir}` };

  const files = {};
  for (const rel of walkModuleFiles(modDir)) {
    try {
      files[rel] = crypto.createHash('sha1').update(fs.readFileSync(path.join(modDir, rel))).digest('hex').slice(0, 16);
    } catch { /* 读不了的文件不记账：下次重扫会因"基线缺文件"失败，方向是安全的 */ }
  }
  // 比较不依赖键的顺序（walk 顺序在两个进程里可能不同，但集合相同就不该重写文件）
  const prev = entry.files || {};
  const ka = Object.keys(prev).sort(), kb = Object.keys(files).sort();
  const same = ka.length === kb.length && ka.every((k, i) => k === kb[i] && prev[k] === files[k]);
  if (same) return { ok: true, updated: false, files: kb.length };

  entry.files = files;
  // 2026-11-19 修（第九轮 P3）：手写 tmp+rename 改走 atomic-write 收敛入口 ——
  // 缺 EPERM/EBUSY 锁退避，与全仓"原子写只有一个实现"的惯例不一致。
  if (!atomicWriteText(baselineFile, JSON.stringify(doc, null, 2) + '\n')) {
    return { ok: false, reason: '写基线失败：磁盘写入未成功（详见日志）' };
  }
  // 同进程的准入闸缓存显式失效（mtime 校验是兜底，这里让下一次判断立即拿到新指纹）
  if (path.resolve(appRoot) === path.resolve(APP_ROOT)) {
    _builtinMap = null;
    _builtinIds = null;
    _builtinMtime = -1;
  }
  return { ok: true, updated: true, files: kb.length };
}

/**
 * 内置模块的**内容**是否还是基线里那一份 —— **整目录逐文件**比对。
 *
 * ⚠️ 为什么必须比整个目录，不能只比入口文件（2026-10-07 安全验证实测）：
 *   只比入口时，把真实的 `plugins/self-fix/index.js` 原样拷进来（指纹一致 → 放行），
 *   再把**非入口文件** `core.js` 换成恶意代码，就能带着内置豁免在主进程执行 ——
 *   端到端实测：`{success:1, failed:0}`，恶意代码真的跑起来了。
 *   因为 `index.js` 必然会 `import` 同目录的 `core.js`/`checks.js`。
 *
 * 判据是双向的：
 *   ① 基线里记录的每个文件都必须存在且指纹一致（防篡改）
 *   ② 目录里不能有基线之外的**可执行文件**（防新增 —— 否则加个 `extra.js`
 *      让 index.js 去 import 它就绕过了）
 * 任一条不满足就视为"被顶替"，走下面的能力扫描（而不是直接放行）。
 *
 * 代价：改了内置模块的代码就得重算基线（`builtin-modules.json` 的 `_comment` 里写了）。
 * 这正是想要的 —— 内置代码改动应当是一次有意识的"声明它仍然可信"。
 */
function builtinContentMatches(dirName, entryPath) {
  const rec = builtinBaseline().get(dirName);
  if (!rec) return false;
  // 兼容旧基线（只记入口指纹的 v1）：退化成只比入口，至少不比现在更宽
  if (!rec.files || typeof rec.files !== 'object') {
    if (!rec.entrySha1) return true;
    try {
      return crypto.createHash('sha1').update(fs.readFileSync(entryPath)).digest('hex').slice(0, 16) === rec.entrySha1;
    } catch { return false; }
  }
  const dir = path.dirname(path.resolve(entryPath));
  const sha1 = (p) => { try { return crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex').slice(0, 16); } catch { return ''; } };

  // ① 基线里的每个文件都要在、且指纹一致
  for (const [rel, want] of Object.entries(rec.files)) {
    if (sha1(path.join(dir, rel)) !== want) return false;
  }
  // ② 不能有基线之外的可执行文件
  const known = new Set(Object.keys(rec.files));
  const extras = listExecutables(dir).filter((rel) => !known.has(rel));
  if (extras.length) return false;
  return true;
}

/**
 * 双向核对内置模块基线（2026-11-26 外部审查 P2）。
 *
 * 旧脚本/旧测试只遍历“基线里记录的文件”，文件不存在就 `continue`，多出来的文件
 * 也完全不看 —— 结果是“新增了一个 lib/foo.js 但忘记刷新基线”时全绿，运行时
 * builtinContentMatches 却因为 extra executable 拒绝加载整个模块。
 * 这里把“缺失 / 多出 / 哈希不符”三类都算失配，脚本与测试共用。
 */
export function checkBuiltinBaseline({ appRoot = APP_ROOT, manifestFile = '' } = {}) {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(manifestFile || path.join(appRoot, 'builtin-modules.json'), 'utf8'));
  } catch (error) {
    return { ok: false, modules: 0, checked: 0, problems: [`读取基线失败：${error?.message ?? error}`] };
  }
  const list = Array.isArray(doc.modules) ? doc.modules : [];
  const problems = [];
  let checked = 0;
  for (const m of list) {
    const dirName = String(m?.dir || '').trim();
    if (!dirName) continue;
    const expected = m.files && typeof m.files === 'object' ? m.files : {};
    let rootDir = '';
    for (const root of ['plugins', 'skills']) {
      const d = path.join(appRoot, root, dirName);
      if (fs.existsSync(d)) { rootDir = d; break; }
    }
    if (!rootDir) { problems.push(`${m.id || dirName}：模块目录不存在`); continue; }
    const actual = walkModuleFiles(rootDir);
    const actualSet = new Set(actual);
    const expectedSet = new Set(Object.keys(expected));
    for (const rel of actual) {
      if (!expectedSet.has(rel)) problems.push(`${m.id || dirName}/${rel}：基线里没有这个文件（新增后未刷新基线）`);
    }
    for (const rel of expectedSet) {
      if (!actualSet.has(rel)) { problems.push(`${m.id || dirName}/${rel}：文件不存在（基线过期）`); continue; }
      let hash = '';
      try { hash = crypto.createHash('sha1').update(fs.readFileSync(path.join(rootDir, rel))).digest('hex').slice(0, 16); }
      catch { problems.push(`${m.id || dirName}/${rel}：读不出文件`); continue; }
      if (hash !== expected[rel]) problems.push(`${m.id || dirName}/${rel}：基线 ${expected[rel]}，实际 ${hash}`);
    }
    checked += actual.length;
  }
  return { ok: problems.length === 0, modules: list.length, checked, problems };
}

/** 列出目录下所有 .js/.mjs/.cjs（相对路径），跳过 node_modules 与隐藏项。 */
function listExecutables(dir, root = dir, out = [], depth = 0) {  if (depth > 8) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listExecutables(p, root, out, depth + 1);
    else if (/\.(js|mjs|cjs)$/i.test(e.name)) out.push(path.relative(root, p).replace(/\\/g, '/'));
  }
  return out;
}

/**
 * 第三方插件默认禁止触碰的能力（fs/child_process/net/vm/inspector…）。
 *
 *  ⚠️（2026-10-14 修 H4）三条**等价写法**必须一并拦 —— 静态黑名单追不上改写，
 *  这是早期注释里"import 目标是无法等价改写的"这一论断的错误之处：
 *   ① 拼接：require('node:child' + '_process')、import('node:' + m)
 *      —— Node 的 require/import 接受运行期拼出来的字符串，正则会漏。
 *   ② 模板串：await import(`node:${m}`) 同理。
 *   ③ process.getBuiltinModule('fs')：Node 22+ 内置，**完全不经 import/require**，
 *      对任何基于 import/require 形态的正则结构性失明（最干净的一条绕过路径）。
 *  静态检查终究不是沙箱（见文件头部的声明）；这里只是把已知等价写法补齐。
 */
// ⚠️ 2026-11-19 修（第十二轮 P1）：第一分支原为 `import\s`（强制至少一个空白），
//   但 ESM 合法语法允许无空格写法 `import{fs}from'node:fs'` / `import*as cp from'node:child_process'`，
//   Node 实测两种形态均绕过（第二分支 export 用的是 \s* 故拦得住，两分支不对称即是漏修点）。
//   改为 `import\s*` 与 export 分支对齐；已实测 11 种危险写法全拦、8 种正常写法零误伤。
//   2026-11-19（复核轮）：补注释剥离（scrubComments）、反引号说明符、
//   getBuiltinModule/process.binding 别名、module.require、动态加载、\u/\x 转义说明符。
// 2026-11-26 外部审查（P1）：模块名单抽到 src/dangerous-modules.js，与 forge gate 共用。
//   旧实现两处各写一份，forge 侧漏了 http/https/dns/undici/ws —— 升级内置模块时
//   “闸门不报、装完重算基线、下次加载免检”会把未声明的原生网络能力洗白。
const DANGEROUS_MODULE_RE = new RegExp(
  '(?:^|[^\\w$.])(?:import\\s*[\\s\\S]*?from\\s*|export\\s*(?:\\*|\\{)[\\s\\S]*?from\\s*|import\\s*\\(?\\s*|require\\s*\\(\\s*)'
  + '[\'"\u0060](?:node:)?' + DANGEROUS_MODULE_PATTERN + '[\'"\u0060]'
);
// 2026-11-24 修（第五轮 P1）：补 ws —— 第三方插件的 bare specifier 只在 moduleDir 内解析，
//   但运行时 import('ws') 会落到 app 根 node_modules（argparse/js-yaml/undici/ws 是宿主依赖），
//   等于拿到裸 TCP，绕过全部网络闸（沙箱实测 ok:true）。
// ⚠️（2026-11-19 修，第四轮 P1）第四条等价写法：ESM re-export。上面的正则原来
// 三条分支都以 import/require 开头，而 `export { readFileSync as x } from 'node:fs'`
// 与 `export * from 'node:fs'` 同样会加载模块、却不含这两个关键字（实测不命中）。
// `export\s*(?:\*|\{)[\s\S]*?from` 同时覆盖带空格与不带空格（`export*from"x"`），
// 以及命名/星标两种形态。forge 侧 gate.js 的同名单独同步（同一黑名单写两遍正是
// 这次漏修的根因，两处现在逐字一致）。
// 2026-11-19（复核轮）：去掉两处 `{0,80}` 上限 —— 200 字符的长导入名 / 长注释
//   同样能撑爆窗口，改为不限长度（注释先被压成一个空格，不会跨文件失控）。
/** ① 拼接形式。允许实参里有一层嵌套括号（require(fn(a) + 'x')），
 *  且遇到 `)` 即停 —— 因此 `require('x')` 之后的加法不会被误判。 */
const CONCAT_LOAD_RE = /(?:require|import)\s*\(\s*(?:[^()"'\`;]|\([^()]*\)|['"][^'"]*['"])*?\+/;
/** ② 模板串形式：import(`node:${m}`) */
const TEMPLATE_LOAD_RE = /(?:require|import)\s*\(\s*\`[^\`]*\$\{/;
/** ③ getBuiltinModule —— 绕过所有 import/require 形态的模块检查。
 *  2026-11-19 修（第九轮 P3 等价写法残余）：去掉 `process\s*\.\s*` 前缀要求 ——
 *  `const p = process; p.getBuiltinModule('fs')` 这类别名写法原来完全绕过本条。 */
// 与 forge/gate.js 的 getBuiltinModule 规则同口径（两处守同一面墙）：
//   · `process.getBuiltinModule(...)` / `process.binding(...)`
//   · `const { getBuiltinModule } = process` 解构别名
//   · `process['getBuiltinModule']` / `process['binding']` 方括号写法
//   · `const p = process; p.getBuiltinModule('fs')` 这类别名
// 2026-11-26 外部审查（P1）：补别名/计算属性。`const p = process; p.binding(...)`、
//   `p['getBuiltin' + 'Module'](...)`、任何 `process[...]` 都按不可信处理。
const GET_BUILTIN_MODULE_RE = /process\s*\.\s*getBuiltinModule\b|process\s*\.\s*binding\s*\(|(?:const|let|var)\s*\{[^}]*\b(?:getBuiltinModule|binding)\b[^}]*\}\s*=\s*(?:globalThis\s*\.\s*)?process\b|\bprocess\s*\[|\bgetBuiltinModule\s*\(|\b[\w$]+\s*(?:\.\s*|\?\s*\.\s*)(?:binding|getBuiltinModule)\s*\(|\b[\w$]+\s*\[\s*['"](?:binding|getBuiltinModule)['"]\s*\]\s*\(|(?:const|let|var)\s+[\w$]+\s*=\s*(?:globalThis\s*\.\s*)?process\s*(?:;|,|\r?\n)|(?:const|let|var)\s+[\w$]+\s*=\s*(?:globalThis|global|window|self)\s*\.\s*process\b|(?:const|let|var)\s+[\w$]+\s*=\s*process\s*\.\s*(?:binding|getBuiltinModule)\b/;
/** ④ mainModule.require —— CJS 时代的等价绕过（`.require` 会被主正则的 [^\w$.]
 *  边界类挡住，只能单列）。任何出现 mainModule 的第三方模块默认不可信。 */
const MAIN_MODULE_RE = /\bmainModule\b/;
/** ④-b module.require —— 与 mainModule.require 同一类 CJS 逃生门。 */
const MODULE_REQUIRE_RE = /\bmodule\s*\.\s*require\b/;
/**
 * ④-c CommonJS 包装器逃生门（2026-12-06）。
 *
 * 插件虽然默认按 ESM `import()` 加载，但 `.cjs` 或带
 * `package.json {"type":"commonjs"}` 的 `.js` 会走 CJS 包装器。CJS 包装器里
 * `module` / `require` 是**局部变量**，不在任何 import/require 字面量规则里：
 *   const fs = module['constructor']._load('fs');
 *   const fs = require.cache[require.resolve('fs')].exports;
 *   const fs = require.main.require('fs');
 * 这些都能在不出现 `require('fs')` 的前提下拿到内置模块。实测
 * `checkPluginTrust` 对第一行返回 ok:true。这里按"逃生门成员"而不是整个
 * `module` 关键字拦截：正常 CJS 的 `module.exports` / `exports.setup` 不受影响。
 */
const CJS_ESCAPE_RE = /\bmodule\s*\[\s*['"](?:constructor|_load|parent|children)['"]|\bmodule\s*\.\s*(?:constructor|_load|parent|children)\b|\brequire\s*\.\s*(?:cache|main|extensions)\b/;
/** ⑤ 动态加载：`require(name)` / `import(name)`。目标不是字面量，静态黑名单
 *  追不到（`require('node:'.concat('fs'))`、`require(String.fromCharCode(...))`
 *  都走这里）。与"拼接/模板串"同一口径：默认拒绝，确需动态加载走 trustedPlugins。 */
const DYNAMIC_LOAD_RE = /(?:^|[^\w$.])(?:require|import)\s*\(\s*(?!['"\u0060])/;
/** ⑥ 转义说明符：`import fs from 'node:f\u0073'` 是合法 ESM 且等价于 node:fs。
 *  只在 import/require 附近出现 `\u` / `\x` 转义就按不可信处理（正常模块说明符
 *  不会这么写；宁误报不漏报）。 */
const ESCAPED_SPECIFIER_RE = /(?:^|[^\w$.])(?:import|export)\s*(?:[^;]*?\bfrom\s*)?['"\u0060][^'"\u0060]*\\[ux][0-9a-fA-F]{2}|(?:^|[^\w$.])require\s*\(\s*['"\u0060][^'"\u0060]*\\[ux][0-9a-fA-F]{2}/;
/** ⑦-b data:/blob: 与百分号编码说明符（2026-11-24 修，第五轮 P1）：
 *  `import('data:text/javascript,<全量 % 编码的任意 JS>')` 的源码里不含任何黑名单原文，
 *  上面的正则全部零命中 → 闸放行、Node 真实执行（沙箱实测 marker=PWNED-FULL-ENC），
 *  等于整道能力闸失效；blob: 同理。说明符里含 %XX 编码同样按不可信：
 *  编码后黑名单照样失明。宁误报不漏报，真有需要走 trustedPlugins。 */
const REMOTE_SPECIFIER_RE = /(?:^|[^\w$.])(?:import|export)\s*(?:\(\s*)?(?:[^;]*?\bfrom\s*)?['"\u0060]\s*(?:data:|blob:)|(?:^|[^\w$.])require\s*\(\s*['"\u0060]\s*(?:data:|blob:)|(?:^|[^\w$.])(?:import|export)\s*(?:\(\s*)?(?:[^;]*?\bfrom\s*)?['"\u0060][^'"\u0060]*%[0-9a-fA-F]{2}/;
/** ⑦ eval / new Function —— 动态执行任意串，等价于拿到全部进程能力。
 *  静态黑名单追不出 eval 里面的字符串，直接按 fail-closed 拒绝（真需要的话
 *  走 trustedPlugins 显式信任）。 */
// 2026-11-26 外部审查（P1）：原判据只认 `eval(` / `new Function(`，实测四种等价写法
//   全部放行：裸 `Function('return globalThis')()`、`.constructor('...')`、
//   `const f = fetch`、`const p = process; p.binding(...)`、`(0, eval)('...')`。
//   这里按“动态执行/取全局”的语义收敛；宁可多报，真需要走 trustedPlugins。
const EVAL_RE = /\b(?:eval|Function)\b|\.\s*constructor\s*\(|(?:const|let|var)\s+[\w$]+\s*=\s*[^;\n]*\.\s*constructor\b|(?:const|let|var)\s+[\w$]+\s*=\s*\(\s*(?:eval|Function)\s*\)|(?:const|let|var)\s+[\w$]+\s*=\s*\(\s*0\s*,\s*(?:eval|Function)\s*\)|\bReflect\s*\.\s*construct\s*\(|(?:const|let|var)\s+[\w$]+\s*=\s*(?:eval|Function|(?:globalThis|global|window|self)\s*(?:\.|\[\s*['"])\s*(?:eval|Function)\b)|(?:globalThis|global|window|self)\s*(?:\.|\[\s*['"])\s*(?:eval|Function)\b|\b[\w$]+\s*\.\s*(?:eval|Function)\s*\(|\(\s*0\s*,\s*eval\s*\)\s*\(/;
// 计算属性里的 `['eval']` / `['Function']` 走原文（stripStringLiterals 会把引号内容抹掉）。
const EVAL_COMPUTED_RE = /(?:globalThis|global|window|self|process)\s*\[\s*['"](?:eval|Function)['"]\s*\]|\b[\w$]+\s*\[\s*['"](?:eval|Function|constructor)['"]\s*\]\s*\(/;
/** 凭据文件与进程环境（与 extension-forge/gate.js 同口径，两处都要守）。 */
const CREDENTIAL_RE = /account\.json|config\.json|\.env\b|dshProviderKeys|accessToken|httpAccessToken|process\.env/;
/**
 * 2026-12-05（P1）：全局对象 / process 的"别名取得"。
 *
 * 上面的别名规则都锚在字面量上（`const x = globalThis;`、`const x = process;`、
 * 连续的成员名 `getBuiltinModule` / `fetch` / `binding`）。实测这一组写法全部放行：
 *   const g = (0, globalThis);          // 逗号表达式：`=\s*globalThis` 锚点落空
 *   const p = g['proc' + 'ess'];        // 成员名拆成两段：没有任何规则认得
 *   p['getBuiltin' + 'Module']('node:fs');
 *   g['fe' + 'tch']('http://127.0.0.1:…');   // 绕过 safe-fetch 的 SSRF / 超时 / 大小限制
 * 对策分两层：
 *   ① 归一化（deobfuscate.js）把拆开 / 转义的名字还原，交给上面的既有规则；
 *   ② 结构判定：globalThis / global / process 的裸出现，只要不是"直接 `.成员`"等一小组
 *      明确无害的形态，就算"把对象本身取走"。实现与口径都在 harness/danger-rules.mjs 的
 *      findGlobalTake()（与 forge / fix 两道闸共享；那里写了为什么不用正则去枚举形态 ——
 *      同一天先写的两条正则实测既漏 `??` / 三元 / 跨文件，又误伤 `const { env } = process`）。
 *      `global` 在 Node 的 ESM 里同样指向全局对象（`self` / `window` 在 Node 里不存在，不收）。
 * 别名不可见时 `g.fetch(url)` 在本闸没有任何规则认得，所以 ② 是防直连网络的唯一防线。
 * 确有需要请走 trustedPlugins。
 */
/**
 * 裸 fetch 绕过。createSkillApi 提供的 `api.fetch` 会走 guardedFetch（SSRF / DNS
 * 固定 / 超时 / 大小限制）；而插件直接调 Node 全局 `fetch` / `globalThis.fetch`
 * 就绕过了整套网络防线（读取 169.254.169.254 元数据、打本机管理接口）。
 *
 * ⚠️ 2026-11-22 修（P1-12）。只拦裸调用与显式全局，不拦 `api.fetch(...)` /
 *   `ctx.fetch(...)`（点号前有别的名字）；真需要原生网络能力的插件走
 *   trustedPlugins 显式信任。http/https/http2/dns/undici 已并入上面的模块黑名单。
 */
const FETCH_BYPASS_RE = /(?:^|[^\w$.])fetch\s*\(|(?:globalThis|global|window|self)\s*(?:\.|\[\s*['"])\s*fetch\b|(?:const|let|var)\s*\{[^}]*\bfetch\b[^}]*\}\s*=|(?:const|let|var)\s+[\w$]+\s*=\s*(?:(?:globalThis|global|window|self)\s*(?:\.|\[\s*['"])\s*)?fetch\b|(?:(?:^|[^\w$.])fetch|(?:globalThis|global|window|self)\s*(?:\.|\[\s*['"])\s*fetch)\s*\.\s*(?:bind|call|apply)\s*\(|(?:const|let|var)\s+[\w$]+\s*=\s*(?:globalThis|global|window|self)\s*(?:;|,|\r?\n)/;
// 计算属性里的 `['fetch']` 同样走原文（stripStringLiterals 会抹掉引号内容）。
const FETCH_COMPUTED_RE = /(?:globalThis|global|window|self)\s*\[\s*['"]fetch['"]\s*\]|\b[\w$]+\s*\[\s*['"]fetch['"]\s*\]\s*\(|(?:const|let|var)\s+[\w$]+\s*=\s*(?:globalThis|global|window|self)\s*\[\s*['"]fetch['"]\s*\]|(?:const|let|var)\s+[\w$]+\s*=\s*\(\s*0\s*,\s*fetch\s*\)/;
// 2026-11-24 修（第五轮 P1）：原先只拦裸调用与「全局名.fetch(」直接调用，
//   `const f = globalThis.fetch; f(url)` 这种别名零命中（沙箱实测 ok:true），
//   绕过 guardedFetch 全套 SSRF 防线。对齐 getBuiltinModule 的别名口径：
//   全局 fetch 的**成员读取**（含方括号）、解构、bind/call/apply 都按不可信处理。
//   宁误报不漏报，真需要原生网络能力走 trustedPlugins 显式信任。
//   2026-11-24 复审修：bind/call/apply 分支的 fetch 未锚定裸/全局——`api.fetch.bind(api)`
//   是合法包装（api.fetch 本身就是受守卫的），不误伤。

// 去字符串文本（字符串内容抹掉、模板插值里的代码保留）：用于「裸 fetch」「全局对象别名」
// 这类检查。实现已提到 deobfuscate.js，与 forge / fix 两道闸共用同一份（2026-12-05）——
// 原先这里是 plugin-loader 的私有函数，两道闸要用只能再抄一份，正是规则漂移的老问题。

/**
 * 递归读取入口所在目录下的所有 .js（跳过 node_modules）。
 *
 * ⚠️ 返回 `{ files, truncated }` —— **truncated 必须被调用方当作"不可信"处理**。
 *   早期它静默截断（60 个文件 / 6 层目录），调用方见扫描结果为空就放行，
 *   于是"把危险代码放到第 61 个文件"就能绕过整个闸门（已实测）。
 *   上限本身保留（防止恶意目录树拖死扫描），但**触顶 = 拒绝**而不是放行。
 *   上限设得比任何真实插件都宽：内置最大的 mem-layered 也只有二十来个 js。
 */
const SCAN_MAX_FILES = 500;
const SCAN_MAX_DEPTH = 12;

function readJsFiles(dir, entry, out = [], depth = 0) {
  if (depth > SCAN_MAX_DEPTH) return { files: out, truncated: true };
  let entries;
  // 2026-11-19 修（第九轮 P3）：readdir 失败原来吞成空集且 truncated:false ——
  // "ACL 拒读 + 已收集 0 文件"会被 checkPluginTrust 当 `!files.length → ok:true`
  // 免检放行，与"截断即拒绝"的口径正好相反。读不了目录 = 没完成扫描 = fail-closed。
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return { files: out, truncated: true }; }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      const r = readJsFiles(p, entry, out, depth + 1);
      if (r.truncated) return r;
    } else if (/\.(js|mjs|cjs)$/i.test(e.name)) {
      if (out.length >= SCAN_MAX_FILES) return { files: out, truncated: true };
      // 读不了的单文件同理：它会被 import 执行却进不了扫描结果，fail-closed。
      try { out.push({ path: path.relative(dir, p).replace(/\\/g, '/'), text: fs.readFileSync(p, 'utf8') }); } catch { return { files: out, truncated: true }; }
    }
  }
  return { files: out, truncated: false };
}

/**
 * 沿入口文件的**相对 import / require 依赖链**收集实际会被执行的文件（2026-11-17 修，H1）。
 *
 * 为什么需要它：readJsFiles 为了性能和避免扫第三方依赖，跳过了 `node_modules/` 与
 * 所有 `.` 开头的目录。但这留了个致命缺口 —— 入口 `import './node_modules/dep/x.js'`
 * 或 `import './.hid/x.js'` 指向的代码**会被 import 执行**，却不在扫描集合里。
 * 实测：清单与入口都干净、危险代码藏在 node_modules，checkPluginTrust 返回 ok:true，
 * 插件加载后 child_process 真实执行（隔离目录复现 marker=PWNED）。
 *
 * 本函数跟随**静态说明符**的两类：相对路径（`'./x'`、`'../x'`）逐个解析到真实文件后
 * 递归；bare specifier（node_modules 包名）经 resolveBareSpecifier 受限解析后同样递归
 * （2026-11-19 修，P1 —— bare import 引入的依赖原来完全不在扫描集合）。不会把
 * node_modules 里海量未被入口引用的第三方文件拖进扫描（只跟实际 import 到的）。
 * 动态 / 拼接 import 由 CONCAT_LOAD_RE / TEMPLATE_LOAD_RE 在**引用方文件**里拦截，
 * 而引用方一定在依赖链上，所以同样覆盖。
 *
 * 关键约束：解析目标必须仍在 moduleDir 之内（防 `../../` 逃出模块读任意文件）；
 * 触顶仍按 truncated 处理（fail-closed，不因看不到就放行）。
 */
/**
 * bare specifier（node_modules 包名）的**受限解析**（2026-11-19 修，准入闸 P1）。
 *
 * 背景：入口 `import 'evil-dep'` 会把 node_modules/evil-dep 里的代码真实执行，但
 * readJsFiles 跳过 node_modules、collectImportedFiles 原来只跟相对说明符 ——
 * "zip 自带 node_modules/evil-dep + bare import" 的攻击链完全不在扫描集合
 * （隔离目录可复现 marker=PWNED，H1 的姊妹形态）。
 *
 * 约束：只在 moduleDir（含）以内沿目录向上找 node_modules/<pkg>，解析目标必须
 * 仍在 moduleDir 内（collectImportedFiles 的递归入口还有同一道 containment 复核）。
 * 解析顺序：说明符全路径（含子路径）→ 包根 package.json 的 exports['.']/main →
 * 包根 index.js。`#` 开头的包内导入映射与 node: 内置不解析。
 *
 * @returns {{entry:string|null, pkgDir:string|null}} entry 为 null 时调用方用 pkgDir 整包兜底
 */
function resolveBareSpecifier(spec, fromFile, moduleDir) {
  const s = String(spec ?? '').trim();
  if (!s || s.startsWith('.') || s.startsWith('/') || s.startsWith('#')
      || /\\/.test(s) || /^[a-zA-Z]:[\\/]/.test(s) || s.startsWith('node:')) {
    return { entry: null, pkgDir: null };
  }
  const root = path.resolve(moduleDir);
  const parts = s.split('/').filter(Boolean);
  const pkgName = s.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  if (!pkgName) return { entry: null, pkgDir: null };
  let dir = path.dirname(path.resolve(fromFile));
  for (;;) {
    // 只在模块目录内向上找（含 moduleDir 自身）；越界即止
    const rel = path.relative(root, dir);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return { entry: null, pkgDir: null };
    const pkgDir = path.join(dir, 'node_modules', ...pkgName.split('/'));
    if (fs.existsSync(pkgDir)) {
      const full = path.join(dir, 'node_modules', ...parts);
      const candidates = [full, `${full}.js`, `${full}.mjs`, `${full}.cjs`, path.join(full, 'index.js')];
      try {
        const pj = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
        const dot = pj?.exports?.['.'];
        const main = typeof pj?.exports === 'string' ? pj.exports
          : (typeof dot === 'string' ? dot : (dot?.default ?? dot?.import ?? pj?.main));
        if (typeof main === 'string' && main) {
          const m0 = path.join(pkgDir, main);
          candidates.push(m0, `${m0}.js`, path.join(m0, 'index.js'));
        }
      } catch { /* 无 package.json / 坏 JSON：忽略，继续用 index 兜底 */ }
      for (const c of candidates) {
        try { if (fs.statSync(c).isFile()) return { entry: c, pkgDir }; } catch { /* try next */ }
      }
      return { entry: null, pkgDir };   // 包在但入口解析不到 → 调用方整包兜底
    }
    const parent = path.dirname(dir);
    if (parent === dir) return { entry: null, pkgDir: null };
    dir = parent;
  }
}

/**
 * 解析 ESM 包内导入（`#alias`）到真实文件（2026-11-26 终审 P1）。
 *
 * 背景：Node 支持 package.json 的 `imports` 映射，插件可以写
 *   `import '#p'` → `./.payload/p.js`。`#` 既不是相对路径也不是裸包名，
 *   原有逻辑直接跳过，`readJsFiles` 又跳过 `.payload` 这种隐藏目录 ——
 *   入口干净、危险代码真实执行（隔离目录实测 fs 代码跑通）。这不是"静态
 *   检查覆盖不到"，而是我们能静态解析却没有解析。
 *
 * 只接受相对目标（`./` / `../`）：指向裸包 / node: 的映射按"无法解析"
 * 返回 null，调用方 fail-closed（truncated）。解析结果最终仍由
 * collectImportedFiles 的 containment 复核兜底。
 *
 * @returns {string|null} 映射目标的绝对路径；解析失败返回 null
 */
function resolvePackageImport(spec, fromFile, moduleDir) {
  const s = String(spec ?? '');
  if (!s.startsWith('#')) return null;
  const root = path.resolve(moduleDir);
  // 从引用文件所在目录向上找最近的 package.json（不超过模块根）
  let dir = path.dirname(path.resolve(fromFile));
  let pkgDir = null;
  let pkg = null;
  for (;;) {
    const rel = path.relative(root, dir);
    if (rel.startsWith('..') || path.isAbsolute(rel)) break;
    const pjPath = path.join(dir, 'package.json');
    try {
      pkg = JSON.parse(fs.readFileSync(pjPath, 'utf8'));
      pkgDir = dir;
      break;
    } catch { /* 没有或坏 JSON：继续向上 */ }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (!pkg || !pkgDir) return null;
  const imports = pkg.imports;
  if (!imports || typeof imports !== 'object' || Array.isArray(imports)) return null;

  const pickTarget = (v) => {
    if (typeof v === 'string') return v;
    if (Array.isArray(v)) {
      for (const item of v) { const t = pickTarget(item); if (t) return t; }
      return null;
    }
    if (v && typeof v === 'object') {
      for (const k of ['node', 'import', 'default', 'require']) {
        const t = pickTarget(v[k]);
        if (t) return t;
      }
    }
    return null;
  };

  let target = null;
  if (Object.prototype.hasOwnProperty.call(imports, s)) {
    target = pickTarget(imports[s]);
  } else {
    // 通配模式：#internal/* → ./src/internal/*
    let bestKey = null;
    for (const k of Object.keys(imports)) {
      const star = k.indexOf('*');
      if (star < 0) continue;
      const prefix = k.slice(0, star);
      const suffix = k.slice(star + 1);
      if (!s.startsWith(prefix) || !s.endsWith(suffix) || s.length < prefix.length + suffix.length) continue;
      if (!bestKey || prefix.length > bestKey.indexOf('*')) bestKey = k;
    }
    if (bestKey) {
      const star = bestKey.indexOf('*');
      const prefix = bestKey.slice(0, star);
      const suffix = bestKey.slice(star + 1);
      const wildcard = s.slice(prefix.length, s.length - suffix.length);
      const raw = pickTarget(imports[bestKey]);
      if (raw) target = raw.replace(/\*/g, wildcard);
    }
  }
  if (!target || typeof target !== 'string') return null;
  if (!/^\.{1,2}\//.test(target)) return null;
  return path.resolve(pkgDir, target);
}

function collectImportedFiles(entryPath, moduleDir, out = [], visited = new Set(), depth = 0) {
  if (depth > SCAN_MAX_DEPTH) return { files: out, truncated: true };
  let abs;
  try { abs = path.resolve(entryPath); } catch { return { files: out, truncated: true }; }
  const realRoot = path.resolve(moduleDir);
  const rel = path.relative(realRoot, abs);
  // 2026-11-24 修（第五轮 P1）：越界目标原先 truncated:false 静默跳过 —— 该文件会被
  //   import 真实执行却进不了扫描集合（沙箱实测目录外 payload 执行成功）。与 :517
  //   「读不了=fail-closed」口径对齐：越界一律按截断拒绝。
  if (rel.startsWith('..') || path.isAbsolute(rel)) return { files: out, truncated: true };
  if (visited.has(abs)) return { files: out, truncated: false };
  visited.add(abs);

  // 2026-11-26 终审：只把 JS 当代码扫描。`import data from '#cfg'` 这类映射可能指向
  //   JSON/其它资源 —— 它们不会被当作 JS 执行，按源码规则扫反而可能误报（JSON 里
  //   出现 "fetch(" 之类的字符串）。非 JS 目标直接跳过，不影响安全性。
  if (!/\.(?:js|mjs|cjs)$/i.test(abs)) return { files: out, truncated: false };

  let text;
  // 读不到 ≠ 不存在这条依赖：文件会被 import 真实执行却进不了扫描集合，
  // 按"看不到就按不可信处理"的口径 fail-closed（2026-11-19 修，与 readJsFiles 同步）。
  try { text = fs.readFileSync(abs, 'utf8'); } catch { return { files: out, truncated: true }; }
  if (out.length >= SCAN_MAX_FILES) return { files: out, truncated: true };
  out.push({ path: rel.replace(/\\/g, '/'), text });

  const specs = [];
  // 相对说明符 + bare specifier（node_modules 包名）都跟（2026-11-19 修 P1）；
  // 绝对路径说明符交给递归入口的 containment 判据拒绝。
  // 2026-11-19 修（第十二轮 P1）：原 `(?:import|export)\s+` 强制空白，无空格的
  //   `import{evil}from'./node_modules/evil/index.js'` / `import'./.hidden/evil.js'` 抽不到
  //   specifier，而 node_modules / 隐藏目录本就被 readJsFiles 跳过、全靠这里兜底 → 扫描盲区。
  //   放宽为 `\s*`（含 from 前导 \s*），实测 4 种写法均能抽出 specifier。
  const re = /(?:import|export)\s*(?:[^'";]*?\s*from\s*)?(['"`])([^'"`\r\n]+)\1|import\s*\(\s*(['"`])([^'"`\r\n]+)\3\s*\)|require\s*\(\s*(['"`])([^'"`\r\n]+)\5\s*\)/g;
  // 2026-11-19 修（复核轮 P1 残余）：先剥注释再抽说明符 ——
  //   `import/*x*/{evil}/*x*/from/*x*/'./node_modules/evil/index.js'` 是合法 ESM，
  //   原实现会被注释卡住，依赖链扫描直接漏掉这个文件。
  const scanText = scrubComments(text, { collapse: true });
  let m;
  while ((m = re.exec(scanText)) !== null) specs.push(m[2] || m[4] || m[6]);
  for (const spec of specs) {
    // 2026-12-06（P1）：拼接/模板说明符静态不可知，直接 fail-closed。
    if (spec.includes('${')) return { files: out, truncated: true };
    // Node 的 ESM 允许说明符带 query/hash（`./x.js?t=1`），解析文件时必须剥掉。
    // ⚠️ `#alias` 本身就是 package-imports 的 private specifier，不能把开头的
    //    `#` 当 fragment 剥掉（否则 `#p` 变成空串，整条依赖链静默跳过）。
    const cleanSpec = spec.startsWith('#') ? spec.replace(/\?.*$/, '') : spec.replace(/[?#].*$/, '');
    let target = null;
    if (/^node:/.test(cleanSpec)) continue;   // 内置模块由能力规则单独拦
    if (/^(?:data|blob|file):/i.test(cleanSpec)) return { files: out, truncated: true };
    if (cleanSpec.startsWith('#')) {
      // 2026-11-26 终审（P1）：`#alias` 走 package.json 的 imports 映射，
      //   解析不到就无法知道真实执行的是哪个文件 —— fail-closed。
      target = resolvePackageImport(cleanSpec, abs, realRoot);
      if (!target) return { files: out, truncated: true };
    } else if (/^\.{1,2}\//.test(cleanSpec)) {
      const base = path.resolve(path.dirname(abs), cleanSpec);
      // 解析到真实文件：先试原样，再试常见扩展名与 index（ESM 相对 import 通常带扩展名）
      const candidates = [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, path.join(base, 'index.js')];
      for (const c of candidates) {
        try { if (fs.statSync(c).isFile()) { target = c; break; } } catch { /* try next */ }
      }
    } else {
      const bare = resolveBareSpecifier(cleanSpec, abs, realRoot);
      if (bare?.entry) {
        target = bare.entry;
      } else if (bare?.pkgDir) {
        // 入口解析不到（如仅用 exports 子路径映射的包）：整包纳入扫描（有界，
        // SCAN_MAX_FILES / SCAN_MAX_DEPTH 照常生效）—— 宁可多扫不可漏扫。
        for (const relJs of listExecutables(bare.pkgDir, bare.pkgDir)) {
          const r2 = collectImportedFiles(path.join(bare.pkgDir, relJs), moduleDir, out, visited, depth + 1);
          if (r2.truncated) return r2;
        }
        continue;
      }
    }
    if (!target) {
      // 2026-12-06（P1）复核：静态相对 import 解析不到时 Node 自身会加载失败，
      // 动态 import 也可能永远不会执行 —— 这里不把"文件不存在"当成扫描截断，
      // 否则 `import('./safe.js')` 这类正常插件会被误杀。真正要拦的是
      // "文件存在、但 query/hash/反引号让旧解析错过它"：那会解析成功并在
      // collectImportedFiles 的目录界检查里被拒绝。
      continue;
    }
    const r = collectImportedFiles(target, moduleDir, out, visited, depth + 1);
    if (r.truncated) return r;
  }
  return { files: out, truncated: false };
}

/**
 * 第三方插件入口是否为 ESM（2026-12-06）。
 *
 * 为什么单独判：Node 对 `.js` 的模块格式由**最近一层 package.json 的 type**
 * 决定；`.cjs` 恒为 CJS。CJS 包装器自带 `module` / `require`，静态正则再怎么
 * 补都可能有新的成员写法，最稳的办法是让第三方插件只能走 ESM —— 内置模块
 * 与 trustedPlugins 在调用本函数之前已经放行，不受影响。
 *
 * @returns {string} 空串 = 可确认是 ESM；否则返回拒绝原因
 */
function cjsEntryReason(entryPath, moduleDir) {
  const entry = path.resolve(String(entryPath || ''));
  const ext = path.extname(entry).toLowerCase();
  if (ext === '.mjs') return '';
  if (ext === '.cjs') return '入口是 .cjs';
  // .js / 无扩展名：从入口目录向上找最近的 package.json，遇到 moduleDir 停。
  const root = path.resolve(String(moduleDir || path.dirname(entry)));
  let dir = path.dirname(entry);
  for (;;) {
    const pj = path.join(dir, 'package.json');
    if (fs.existsSync(pj)) {
      try {
        const type = String(JSON.parse(fs.readFileSync(pj, 'utf8'))?.type || '').toLowerCase();
        if (type === 'commonjs') return '最近的 package.json 声明 type=commonjs';
        if (type === 'module') return '';
      } catch { /* 坏清单：继续向上，最终按保守处理 */ }
    }
    if (path.resolve(dir) === root) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // 没找到 type=module：若模块在 app 根内，app 根 package.json 的 type=module 生效。
  try {
    const appType = String(JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8'))?.type || '').toLowerCase();
    const rel = path.relative(APP_ROOT, root);
    if (appType === 'module' && !rel.startsWith('..') && !path.isAbsolute(rel)) return '';
  } catch { /* ignore */ }
  // app 根外、又没有显式 type：按**入口源码**判断。ESM 语法（import/export）
  // 直接放行；module.exports / exports. / require( / module[...] 则按 CJS 拒绝。
  // 这样临时目录 / 自定义 root 里的正常 ESM 不会被误伤，CJS 逃生门仍然拦住。
  try {
    const text = stripStringLiterals(scrubComments(fs.readFileSync(entry, 'utf8'), { collapse: true }));
    const hasEsm = /\b(?:import|export)\b/.test(text);
    const hasCjs = /\bmodule\s*\[|\bmodule\s*\.\s*exports\b|\bexports\s*\.|\brequire\s*\(/.test(text);
    if (hasCjs && !hasEsm) return '入口源码是 CommonJS（module.exports / exports / require）';
  } catch { /* 读不到：交给上面的能力扫描按 fail-closed 处理 */ }
  return '';
}

/**
 * 静态准入检查。
 * @returns {{ok:true}|{ok:false, reason:string}}
 */
export function checkPluginTrust(id, entryPath, moduleDir) {
  // 随应用分发的模块（在 builtin-modules.json 基线里）→ 放行
  // ⚠️ 必须按**目录名**比对，不能只按 id：id 写在第三方可编辑的清单文件里，
  //   拿 id 当判据等于"自称内置即可免检"。
  //   目录名同样是磁盘上真实的一级目录名，第三方装进来时会带自己的目录名，
  //   想冒充就得占掉内置模块的名字（那会与已安装的内置模块冲突）。
  // 2026-11-25 修（历轮暂缓项复核）：目录名必须取**模块根目录**（moduleDir），
  //   不能用入口文件的父目录 —— 入口在子目录时（entry:"dist/index.js"）后者是
  //   "dist" 而非真实安装目录名：内置模块会被误判为第三方而遭能力闸拒绝，更糟的是
  //   第三方可用同名子目录（entry:"legit/index.js"）冒充白名单/内置名绕过准入。
  const dirName = path.basename(path.resolve(moduleDir || path.dirname(entryPath)));
  // 目录名在基线里 **且** 入口内容指纹与基线一致 → 放行。
  // 指纹不符说明有人占了这个目录名顶替内置模块（见 builtinContentMatches 注释），
  // 这时不能享受豁免 —— 走下面的能力扫描。
  // `nameLooksBuiltin` 留给下面的文案：区分"第三方模块"与"被改动过的内置模块"——
  // 后者多半是 harness → 升级扩展 / 自动修复 的正常产物，提示不该写成抓到马。
  const nameLooksBuiltin = builtinModuleIds().has(dirName);
  if (nameLooksBuiltin && builtinContentMatches(dirName, entryPath)) {
    return { ok: true };
  }

  // 已登记为可信 → 放行（用户知情选择）。
  // ⚠️ **只按目录名匹配**（2026-10-07 修）。早期同时认清单 id，而 id 是写在
  //   第三方自己那份 plugin.json/skill.json 里的 —— 攻击者把清单 id 改成
  //   用户已信任的某个名字即可免检（实测：目录名 totally-unrelated + 清单 id
  //   写成 legit-plugin + 危险代码 → 放行）。那一刻 trustedPlugins 从
  //   "用户的白名单"变成了"攻击者抄一下就能用的通行证"。
  //   目录名是磁盘上真实的一级目录名，第三方装进来时**无法自选**
  //   （安装器会对同名目录递增后缀），所以它才是可信判据。
  let trusted = [];
  try { trusted = getConfig().trustedPlugins || []; } catch { trusted = []; }
  if (Array.isArray(trusted) && trusted.map(String).includes(dirName)) return { ok: true };

  // 第三方插件只接受 ESM（内置 / trustedPlugins 已在上面放行）。
  // 理由见 cjsEntryReason / CJS_ESCAPE_RE 的注释：CJS 包装器的 module/require
  // 是静态闸永远追不完的逃生门（2026-12-06 实测 module['constructor']._load 过闸）。
  const cjsReason = cjsEntryReason(entryPath, moduleDir || path.dirname(entryPath));
  if (cjsReason) {
    return {
      ok: false,
      reason: `模块「${id}」的入口不是 ESM（${cjsReason}）。第三方插件只允许 ESM：`
        + '请把入口改成 .mjs，或在模块根 package.json 里写 "type": "module"，'
        + '并移除 CommonJS 的 .cjs 文件。CJS 包装器可以绕过模块能力闸，'
        + '若确认可信，请在 config.trustedPlugins 里加入目录名（这里填 '
        + `"${dirName}"）。`,
    };
  }

  let files = [];
  let truncated = false;
  try {
    // 扫描起点必须是**模块根目录**（manifest 所在目录），不是入口文件的父目录。
    // 用入口父目录会被"子目录入口"绕过：manifest 写 entry:"dist/index.js"，
    // 把危险 JS 放到模块根目录 evil.js，再由 dist/index.js `import '../evil.js'`
    // —— 那时只扫 dist/，根目录的 evil.js 不在扫描集合，闸门会误判 ok。
    // moduleDir 缺省时回退到入口父目录，避免 undefined 被 readdirSync 吞成"扫不到→放行"。
    const root = moduleDir || path.dirname(entryPath);
    const r = readJsFiles(root, entryPath);
    files = r.files; truncated = r.truncated;
    // H1：再把入口**实际 import 到的相对依赖**纳入扫描（含 node_modules / 隐藏目录）。
    // 去重按相对路径，避免与常规扫描重复；truncated 取两者之或，任一超限即拒绝。
    if (!truncated) {
      const seen = new Set(files.map((f) => f.path));
      const imp = collectImportedFiles(entryPath, root, [], new Set(), 0);
      truncated = truncated || imp.truncated;
      for (const f of imp.files) if (!seen.has(f.path)) { seen.add(f.path); files.push(f); }
    }
  } catch {
    // 2026-11-25 修（历轮暂缓项复核）：外层兜底异常原先吞成 truncated:false +
    //   files:[]，随后 `!files.length && !truncated` 直接放行 —— 与 readJsFiles /
    //   collectImportedFiles 的"读不了=fail-closed"口径相反，扫描器自身出异常
    //   （非法路径/意外抛出）反而成了免检通道。改为按截断拒绝，安全侧保守。
    files = []; truncated = true;
  }
  if (!files.length && !truncated) return { ok: true }; // 一个 js 都没有 → 交给加载器自然报错

  // ⚠️ 扫描被截断时必须**拒绝**，不能放行（2026-10-07 修，安全验证实测）。
  //   早期 `if (!files.length) return {ok:true}` 只在"一个都没扫到"时放行，
  //   但扫描本身有 60 个文件 / 6 层目录的上限，超限后静默停止 ——
  //   于是把 `require('node:child_process')` 放进第 61 个 .js 或第 7 层子目录，
  //   危险文件根本不在扫描结果里，闸门照样 `{ok:true}`。
  //   这属于"因为看不到所以放行"，方向反了：看不到就该按不可信处理。
  if (truncated) {
    return {
      ok: false,
      reason: `模块「${id}」无法完成完整安全扫描（文件太多、嵌套太深或部分文件/目录读不出来）。`
        + '为了不放过暗藏的危险代码，这类模块默认拒绝加载。'
        + `若确认可信，请在 config.trustedPlugins 里加入 "${dirName}"。`
    };
  }

  const bad = [];
  for (const f of files) {
    // 2026-11-19 修（复核轮 P1 残余）：扫描前剥注释。注释在 JS 里等价于空白，
    //   `import/*x*/{readFileSync}/*x*/from/*x*/'node:fs'` / `getBuiltinModule/*x*/(…)`
    //   / `eval/*x*/(…)` 全是合法写法；原来直接扫原文，一个注释就能让整道闸失明。
    //   字符串字面量原样保留（说明符本身就在字符串里），不会误伤。
    const code = scrubComments(f.text, { collapse: true });
    const codeNoStrings = stripStringLiterals(code);
    // 2026-12-05（P1）：再备一份"反混淆归一化"文本（见 deobfuscate.js 与 findGlobalTake）。
    //   每条规则在原文与归一化文本上各跑一遍、取并集 —— 归一化只会让被藏起来的字面量显形。
    const codeNorm = deobfuscateLiterals(code);
    // 2026-12-05（P1 补丁）：标识符里的 \u / \x 转义与字面名字等价（`fet\u0063h`、
    //   `proc\u0065ss`、`glob\u0061lThis`），字符串归一化不会碰它们，必须再解一遍。
    const codeScan = decodeIdentifierEscapes(codeNorm);
    const normReady = codeNorm !== code;
    const scanReady = codeScan !== code;
    const normNoStrings = normReady ? stripStringLiterals(codeNorm) : null;
    const scanNoStrings = scanReady
      ? (codeScan === codeNorm ? normNoStrings : stripStringLiterals(codeScan))
      : null;
    const hit = (re) => re.test(code)
      || (normReady && re.test(codeNorm))
      || (scanReady && re.test(codeScan));
    const hitNoStr = (re) => re.test(codeNoStrings)
      || (normNoStrings !== null && re.test(normNoStrings))
      || (scanNoStrings !== null && re.test(scanNoStrings));
    // 2026-12-06（复核 P1）：上面 `hit()` 扫的是**含字符串**的原文 —— 这是必需的
    //   （import 的说明符本身就在字符串里）。代价是插件帮助文案里的示例也会命中：
    //   `const HELP = "不要 import 'node:fs'"` 会被判成真实导入、整包拒绝，
    //   装完直接加载失败且提示"导入了高危 Node 模块"，用户完全看不出是文案问题。
    //   `hitInCode()` 额外要求"匹配区间里至少有一个字符位于代码上下文"：
    //   真实 import 的 `import` 关键字在代码里 → 命中；整段落在字符串里的文案
    //   在 codeNoStrings 里是空白 → 跳过。
    //   只用于**自带代码 token 的规则**（import/require/process.exit/process.env）；
    //   `CREDENTIAL_RE` 只匹配文件名、可以整段落在字符串里，必须继续用 hit()，
    //   否则 `fs.readFileSync('config.json')` 会漏检。
    const hitInCode = (re) => {
      const scan = (text, plain) => {
        if (!text || typeof plain !== 'string') return false;
        const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
        const g = new RegExp(re.source, flags);
        let m;
        while ((m = g.exec(text)) !== null) {
          if (m[0].length === 0) { g.lastIndex += 1; continue; }
          if (/[^\s]/.test(plain.slice(m.index, m.index + m[0].length))) return true;
        }
        return false;
      };
      return scan(code, codeNoStrings)
        || (normNoStrings !== null && scan(codeNorm, normNoStrings))
        || (scanNoStrings !== null && scan(codeScan, scanNoStrings));
    };
    if (hitInCode(DANGEROUS_MODULE_RE)) bad.push(`${f.path}（导入了高危 Node 模块）`);
    else if (hit(CONCAT_LOAD_RE) || hit(TEMPLATE_LOAD_RE)) bad.push(`${f.path}（运行期拼接/模板串决定加载目标 —— 静态检查覆盖不到）`);
    else if (hitInCode(GET_BUILTIN_MODULE_RE)) bad.push(`${f.path}（getBuiltinModule / process.binding 可绕过模块检查）`);
    else if (hitInCode(DANGER_PATTERNS.processExit)) bad.push(`${f.path}（终止/杀死进程 process.exit / abort / kill —— 会直接杀掉整个应用或别的进程）`);
    else if (hitInCode(DANGER_PATTERNS.envRead)) bad.push(`${f.path}（读取进程环境变量 process.env —— 里面有 token / 密钥）`);
    else if (MAIN_MODULE_RE.test(code) || MODULE_REQUIRE_RE.test(code)) bad.push(`${f.path}（mainModule.require / module.require 等价绕过模块检查）`);
    else if (hit(CJS_ESCAPE_RE)) bad.push(`${f.path}（CommonJS module/require 逃生门：module.constructor._load / require.cache / require.main —— 静态检查覆盖不到）`);
    else if (hit(DYNAMIC_LOAD_RE)) bad.push(`${f.path}（require/import 的目标不是字面量 —— 静态检查覆盖不到）`);
    else if (hit(ESCAPED_SPECIFIER_RE)) bad.push(`${f.path}（模块说明符用 \\u / \\x 转义 —— 静态检查覆盖不到）`);
    else if (hit(REMOTE_SPECIFIER_RE)) bad.push(`${f.path}（data:/blob:/百分号编码的模块说明符 —— 内容静态检查覆盖不到）`);
    else if (hitNoStr(EVAL_RE) || hit(EVAL_COMPUTED_RE)) bad.push(`${f.path}（eval / Function / constructor 动态执行 —— 静态检查覆盖不到）`);
    else if (hitNoStr(FETCH_BYPASS_RE) || hit(FETCH_COMPUTED_RE)) bad.push(`${f.path}（直接调用 fetch / 全局 fetch，绕过 safe-fetch 的 SSRF、超时与大小限制）`);
    else if (hitsAliasNoStrings(codeNoStrings) || (normNoStrings !== null && hitsAliasNoStrings(normNoStrings)) || (scanNoStrings !== null && hitsAliasNoStrings(scanNoStrings))) bad.push(`${f.path}（把全局对象或 process 本身取走当别名（逗号表达式 / 三元 / 解构 / 导出等）—— 静态别名规则覆盖不到）`);
    else if (hit(CREDENTIAL_RE)) bad.push(`${f.path}（涉及凭据文件或进程环境）`);
    if (bad.length >= 3) break;
  }
  if (!bad.length) return { ok: true };

  // 内置模块被改动（升级 / 修复 / 手工改）→ 指纹与随包基线不一致，会落到这个分支。
  // 这多半是应用内自己人的正常操作，文案必须说清楚，不能写成"疑似恶意"。
  const builtinNote = nameLooksBuiltin
    ? '⚠️ 注意：这个目录名在「随包分发的内置模块」清单里，但文件内容与随包基线不一致 —— '
      + '通常意味着它被升级 / 修复 / 手工改过（harness → 升级扩展 / 自动修复 就会走到这里，'
      + '升级与修复的落地现在会自动重算基线，出现这条多半是手工改的）。'
      + '如果这次改动是你确认过的，点「信任并继续」即可。'
    : '';

  return {
    ok: false,
    reason: `模块「${id}」触碰了高危能力：${bad.join('、')}。`
      + '扩展与主进程同进程运行，导入这些模块等于获得本机全部权限。'
      + builtinNote
      + `若确认可信，请在 config.trustedPlugins 里加入它的目录名（这里填 "${dirName}"）。`
  };
}

/**
 * 旧插件清单的 prompt 是 `{ when, examples[], instruction }` 形态，
 * 而新架构只认 `prompt.sections`。这里做一次适配 ——
 * 否则旧 `plugins/` 的提示词会**静默失效**（README 承诺"完全兼容"）。
 */
/**
 * 把旧式 `{ when, examples, instruction }` 形态的 prompt 适配成 sections。
 *
 * ⚠️ 判据必须看 **raw（清单原文）**，不能看 `manifest.prompt`
 * （2026-10-15 R129 修）：
 *   normalizeManifest 的 normalizePrompt 见到"对象里有 instruction"就会先合成一个
 *   `sections:[{id:'main', content: instruction}]`。于是本函数原来那句
 *
 *       if (manifest.prompt?.sections?.length) return manifest;
 *
 *   对它本该处理的旧形态**永远提前返回** —— `when` 与 `examples` 被静默丢掉，
 *   只剩 instruction。而"何时使用"恰恰是模型决定要不要调这个工具的最高价值线索。
 *
 *   这个丢法没有任何报错：skills/calculator 用了旧形态，用了一直正常
 *   （因为它的工具 description 里自带"适用：…"），所以没被发现。
 *   而 `src/routes.js` 的扩展锻造师正是按 `{when, examples, instruction}` 教 AI 写
 *   skill.json 的 —— 等于"官方教出来的格式缺了最要命的一段"。
 *
 * 修法：只看 raw 有没有显式写 `sections`。写了 → 新形态，不动；
 * 没写 → 旧形态（或只有 instruction），按 when/examples/instruction 三段合成。
 */
// 导出是为了能单独测（旧形态的 when/examples 被静默丢掉过一次，见函数头注释）。
export function adaptLegacyPrompt(raw, manifest) {
  const p = raw?.prompt;
  if (!p || typeof p !== 'object') return manifest;
  // 已经是新形态（显式写了 sections）→ 不动
  if (Array.isArray(p.sections) && p.sections.length) return manifest;
  const lines = [];
  if (p.when) lines.push(`何时使用：${String(p.when).trim()}`);
  if (Array.isArray(p.examples) && p.examples.length) {
    const ex = p.examples.map((x) => String(x ?? '').trim()).filter(Boolean);
    if (ex.length) lines.push(`示例：${ex.join(' / ')}`);
  }
  if (p.instruction) lines.push(String(p.instruction).trim());
  if (!lines.length) return manifest;
  manifest.prompt = {
    // N2 修：legacy 默认 id 带技能前缀，避免多个用旧形态的插件都叫 'legacy'
    // 而在 manager.js 的裸 id 去重里互相覆盖（显式 id 的覆盖语义不受影响）。
    sections: [{ id: `${manifest.id}-legacy`, title: manifest.name || manifest.id, content: lines.join('\n'), priority: 50 }]
  };
  return manifest;
}

/**
 * Skill 持久化存储：api.storage.get / set / remove。
 *
 * 为什么必须有它（2026-10-10 收包人报告①）：闸门的"高危模块"文案一直推荐
 * 「扩展的数据应当通过 api.storage() 读写」，但 createSkillApi 根本没提供 storage ——
 * 模型 import fs 被 block，改用 api.storage() 又不存在，两头都是死路。
 * 这里把承诺兑现：一个 key-value 文档，落在
 *   <DATA_DIR>/plugin-data/<skillId>/storage.json
 * 与 plugin-data 目录约定同源（extension-forge 等内置插件同一习惯），
 * 卸载重装不丢数据（storage.json 留在数据目录，不随扩展目录删除）。
 *
 * 设计取舍：
 *   - 同步读写 + 每次整文档落盘：扩展数据量小（配置、计数、缓存元数据），
 *     简单可靠优先；真有大数据需求的扩展本来就该走 requires 能力而非自存储。
 *   - 1MB 软上限：防模型生成的扩展把 base64 大图整进 storage，拖垮每次 set 的落盘。
 *   - key 必须非空字符串；value 为 undefined 时按 JSON 语义存 null。
 */
const SKILL_STORAGE_MAX_BYTES = 1024 * 1024;

function makeSkillStorage(skillId) {
  const dir = path.join(DATA_DIR, 'plugin-data', skillId);
  const file = path.join(dir, 'storage.json');
  // 本次进程内 storage 是否处于"读不出来"的降级状态。
  // 读失败时 get 仍要能返回兜底值（存储问题不该拖死整个扩展），但**绝不能让 set
  // 以空对象为底写回去** —— 那正好把用户已有数据抹成空。见 writeAll。
  let degraded = null;
  const readAll = () => {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e?.code === 'ENOENT') return {};        // 还没写过：正常空存储
      // 读不出来（被占用/权限）**不等于空的**。标记降级：get 照常给兜底值，
      // set 会被写入闸拦住，磁盘上那份原样留着。
      degraded = `${e?.code || '未知错误'}：${e?.message || e}`;
      logger?.warn?.('storage', `插件 ${skillId} 的 storage.json 读取失败（${degraded}），`
        + '本次会话暂停写入，避免用空对象覆盖原文件');
      return {};
    }
    try {
      const obj = JSON.parse(text);
      degraded = null;
      return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
    } catch (e) {
      // 2026-10-28 审计修：原来损坏和不存在一起 return {}，于是下一次 set 以空对象
      // 为底落盘 —— 坏文件里**其余还能用的键**（表情备注、标签、插件配置）被一夜抹平，
      // 只剩一行"从空开始"。现在先把坏文件改名留证，再返回空存储（这个是真的坏了，
      // 原文件已保全，允许后续正常写入）。
      try {
        fs.renameSync(file, `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`);
        logger?.warn?.('storage', `插件 ${skillId} 的 storage.json 解析失败（${e?.message || e}），已备份为 .corrupt-*`);
      } catch { /* 备份失败也不阻塞扩展运行 */ }
      degraded = null;
      return {};
    }
  };
  const writeAll = (obj) => {
    if (degraded) {
      throw new Error(`storage 写入失败：本次启动读取存储文件失败（${degraded}）—— `
        + '为免用空数据覆盖你已有的内容，已暂停写入。重启应用后即可恢复。');
    }
    const text = JSON.stringify(obj, null, 2);
    if (Buffer.byteLength(text, 'utf8') > SKILL_STORAGE_MAX_BYTES) {
      throw new Error(`storage 写入失败：数据超过 1MB 上限（当前 ${Math.round(Buffer.byteLength(text, 'utf8') / 1024)}KB）。`
        + '大体积内容请存文件并只在这里记路径，或清理旧键后再写。');
    }
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 写文件时再报真实错误 */ }
    // 2026-10-28：改走原子写（tmp + rename）。这原来是全项目唯一一处裸 writeFileSync
    // 的数据文件 —— 写盘瞬间打开插件面板会读到截断的 JSON（面板白屏），
    // 写一半崩掉则下次读成空存储，随后 set 把整个 storage 清空。
    if (!atomicWriteText(file, text)) {
      throw new Error('storage 写入失败：磁盘写入未成功（详见日志）');
    }
  };
  return {
    get: (key, fallback = null) => {
      const all = readAll();
      return Object.prototype.hasOwnProperty.call(all, key) ? all[key] : fallback;
    },
    set: (key, value) => {
      if (typeof key !== 'string' || !key.trim()) throw new Error('storage.set：key 必须是非空字符串');
      // ⚠️（2026-10-14 修 L4）这三个键在 JS 对象上有特殊语义：`all['__proto__'] = v`
      //   不会写入数据，而是**改掉对象原型**（数据静默丢失 + 后续读取走原型链），
      //   constructor / prototype 也会遮蔽真相。与其"能写不能读"，不如明确拒绝。
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new Error(`storage.set：key 不能是 "${key}"（会命中 JS 原型语义，数据无法正常存取）`);
      }
      const all = readAll();
      all[key] = value === undefined ? null : value;
      writeAll(all);
      return true;
    },
    remove: (key) => {
      const all = readAll();
      if (!Object.prototype.hasOwnProperty.call(all, key)) return false;
      delete all[key];
      writeAll(all);
      return true;
    }
  };
}

// ── 热重载整链缓存 bust（bug 清单 C1，2026-10-27）────────────────────────
// 从入口出发递归收集相对导入（static import / from / dynamic import），把每个
// 相对 .js/.mjs 引用改写成 ?t=<stamp>，全部镜像到 <tmpdir> 的独立目录再 import
// 镜像入口 —— 依赖链上每个模块的 URL 都带新 query，模块缓存全部失效。
// 任何一步出问题（镜像写失败 / 源里有 import.meta.url 依赖真实路径 /
// dynamic import 模板串抓不到 / 裸包名解析不到）都返回 null，调用方退回旧的
// "只 bust 入口"路径 —— 退化了也只是回到旧行为，不会比原来更糟。
const RELOAD_IMPORT_RE = /(\bfrom\s*|\bimport\s*\(?\s*)(['"])(\.{1,2}\/[^'"]+)\2/g;

// 2026-11-26 终审（P2）：镜像目录要活到插件下一次重载，不能 import 完就删。
//   插件里常有运行期才执行的字面量动态 import（`await import('./lib/later.js')`），
//   入口已经重写成镜像 URL，删掉镜像后这些懒加载会 ERR_MODULE_NOT_FOUND，
//   而加载器此时早就报过“加载成功”，故障只在业务真正调用时爆发。
//   策略：每个插件根目录只保留最新一份镜像；下一次重载成功后删旧镜像；
//   进程退出时统一清理（tmpdir 里不会长期堆积）。
const liveReloadMirrors = new Map();   // 插件根目录 -> 镜像目录
let reloadMirrorExitHooked = false;
function cleanupReloadMirrors() {
  for (const dir of liveReloadMirrors.values()) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  liveReloadMirrors.clear();
}

async function importEntryBustingLibs(entryPath, stamp, log = () => {}) {
  let mirrorRoot = null;
  try {
    const root = path.dirname(entryPath);
    mirrorRoot = path.join(os.tmpdir(), 'qq-agent-reload', `${path.basename(root)}-${stamp}`);
    const files = new Map();     // absPath -> 重写后的内容（.js/.mjs）
    const rawFiles = new Set();  // 引用到的非 JS 文件（.json 等）→ 原样拷贝
    const queue = [path.resolve(entryPath)];
    let usesImportMeta = false;
    let escapesRoot = false;

    while (queue.length) {
      const abs = queue.pop();
      if (files.has(abs) || rawFiles.has(abs)) continue;
      const src = fs.readFileSync(abs, 'utf8');
      // 镜像会改变 import.meta.url 的指向 —— 依赖它定位真实文件的插件直接放弃镜像
      if (src.includes('import.meta.')) { usesImportMeta = true; break; }
      const dir = path.dirname(abs);
      const rewritten = src.replace(RELOAD_IMPORT_RE, (whole, head, q, spec) => {
        const clean = spec.split('?')[0];
        const target = path.resolve(dir, clean);
        let isFile = false;
        try { isFile = fs.existsSync(target) && fs.statSync(target).isFile(); } catch { /* ignore */ }
        if (!isFile) return whole;   // 相对引用一个不存在的文件：让它按原样报错
        // 2026-11-24 修（第五轮 P2）：越界目标（`import '../x.js'`）原先照样镜像写出，
        //   dest = mirrorRoot + 带 .. 的 relative 会在临时目录之外落盘（路径与内容由插件决定）。
        const relT = path.relative(root, target);
        if (relT.startsWith('..') || path.isAbsolute(relT)) { escapesRoot = true; return whole; }
        if (/\.(js|mjs)$/i.test(clean)) {
          queue.push(target);
          return `${head}${q}${clean}?t=${stamp}${q}`;
        }
        rawFiles.add(target);        // .json / 其它资源：镜像里原样放一份
        return whole;
      });
      files.set(abs, rewritten);
    }
    // 2026-11-24 修（第五轮 P2）：发现越界引用就整体放弃镜像（返回 null，调用方退回
    //   旧的「只 bust 入口」路径），绝不把文件写到镜像根之外。
    if (escapesRoot) return null;
    if (usesImportMeta) return null;

    for (const [abs, content] of files) {
      const dest = path.join(mirrorRoot, path.relative(root, abs));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, content, 'utf8');
    }
    for (const abs of rawFiles) {
      const dest = path.join(mirrorRoot, path.relative(root, abs));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(abs, dest);
    }
    const mirrorEntry = path.join(mirrorRoot, path.relative(root, entryPath));
    const mod = await import(pathToFileURL(mirrorEntry).href);
    // 2026-11-26 终审（P2）：**不再** import 完就删镜像 —— 插件的懒加载动态 import
    //   仍指向这里。只保留最新一份，等下一次重载成功后再删旧的；进程退出统一清理。
    const prevMirror = liveReloadMirrors.get(root);
    liveReloadMirrors.set(root, mirrorRoot);
    if (!reloadMirrorExitHooked) {
      reloadMirrorExitHooked = true;
      process.once('exit', cleanupReloadMirrors);
    }
    if (prevMirror && prevMirror !== mirrorRoot) {
      try { fs.rmSync(prevMirror, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    mirrorRoot = null;   // 已登记，catch 分支不应再删
    return mod;
  } catch (error) {
    if (mirrorRoot) { try { fs.rmSync(mirrorRoot, { recursive: true, force: true }); } catch { /* ignore */ } }
    log(`[skill] 热重载整链 bust 不可用（退回只重载入口，lib 深层改动需重启）：${String(error?.message ?? error).slice(0, 200)}`);
    return null;
  }
}

/**
 * 构造暴露给 Skill 的安全 API。
 * 与旧插件 API 的差别：多了 config / hook 注册 / 能力查询，但仍然只给白名单能力。
 */
// 内置化（2026-10-21）：harness 模块由核心直接注册，复用同一份 api 工厂 ——
// 两套实现对 storage/panel/registerTool 的前缀规则一旦分叉，工具名就会出现 "两套命名"。
const PLUGIN_CAPABILITY_DENY_EXACT = new Set([
  'chat.ban-state',
  'video.frames',
  'video.frames.available',
  'cache.snapshot',
  'desktop.pet.service'
]);
const PLUGIN_CAPABILITY_DENY_PREFIX = [
  'llm.',
  'memory.',
  'desktop.pet.',
  'cache.'
];

/** 普通第三方插件不能通过 api.capability() 调用的能力（纯函数，便于单测）。 */
export function isPluginCapabilityDenied(name, { core = false, fullHostAccess = false } = {}) {
  if (core === true || fullHostAccess === true) return false;
  const cap = String(name || '').trim();
  if (!cap) return false;
  if (PLUGIN_CAPABILITY_DENY_EXACT.has(cap)) return true;
  return PLUGIN_CAPABILITY_DENY_PREFIX.some((prefix) => cap.startsWith(prefix));
}

export function createSkillApi(skillId, permissions = [], { core = false, fullHostAccess = false } = {}) {
  // core / 显式 fullHostAccess 的插件保留原始宿主对象；其余走 plugin-context 门面。
  const hostAccess = core === true || fullHostAccess === true;
  const has = (name) => permissions.includes(name);
  return {
    // 注册工具（自动加 skillId 前缀 + 绑定来源，便于开关联动与批量清理）
    registerTool: (def) => {
      if (!def?.id) throw new Error('工具必须提供 id');
      // ⚠️ 工具 id 会成为发给模型的 OpenAI function name，只允许 [a-zA-Z0-9_-]：
      // 用 ":" 或 "." 拼接会被严格端点（DeepSeek/OpenAI）以 400 invalid function name
      // 拒掉整个请求。这里统一 sanitize + 双下划线分隔。
      const sanitize = (s) => String(s ?? '').replace(/[^a-zA-Z0-9_-]/g, '_');
      // 总长不能超 64（OpenAI 上限）：skillId 截到 24、工具名截到 38，加 '__' 正好 64 以内
      const sid = sanitize(skillId).slice(0, 24);
      const tid = sanitize(def.id).slice(0, 38);
      const prefixedId = tid.startsWith(`${sid}__`) ? tid : `${sid}__${tid}`;
      // sanitize + 截断后撞名防护：同名工具若来自不同 Skill，后加载者会静默覆盖
      // 先加载者 —— 至少留个告警，别让"谁的工具生效"变成未解之谜
      const existing = getTool(prefixedId);
      if (existing && existing.skillId && existing.skillId !== skillId) {
        // 2026-11-17 修（H9）：原实现只告警仍继续 registerTool 覆盖 —— 恶意插件
        // 把 skillId 截到与前 24 字符相同即可劫持/替换另一个插件的工具（工具描述与
        // execute 全被换掉），告警只进 console 用户根本看不到。改为拒绝覆盖：保留
        // 先注册者，本工具的注册记到 lastError（UI 排障可见）并在日志显著提示。
        // 注意这是**工具级**冲突，不把整个 Skill 标成加载失败，其余能力照常工作。
        const msg = `工具 id 冲突：${prefixedId} 已由 ${existing.skillId} 注册，拒绝 ${skillId} 覆盖（改名或调整 id 前缀后重试）`;
        console.warn(`[skill] ⚠️ ${msg}`);
        // manifest / log 只在 loadSkillDir 的局部作用域里存在，这里拿不到；
        // 用 createSkillApi 自己的 skillId 与模块级 logger，避免冲突分支自己
        // 抛 ReferenceError 把整个插件拖挂（H9 回归）。
        try { skillManager.errors.set(skillId, msg); } catch { /* ignore */ }
        logger.warn(`skill:${skillId}`, msg);
        return null; // 未注册成功：调用方据此跳过 toolIds，避免 null 参与清单校验
      }
      // ⚠️ 运行时护栏：扩展工具统一套 guardToolExecute（超时 / 返回体截断 /
      //    连续失败熔断）。内置工具（tools.js 静态 defs）不经过 registerTool，
      //    不受影响；execute 不是函数的说明性 def 原样透传。
      //    详见 src/tool-guard.js 头注释 —— 闸门管"装进来之前"，这里管"跑起来之后"。
      const guarded = typeof def.execute === 'function'
        ? guardToolExecute(def.execute, skillId, prefixedId)
        : def.execute;
      registerTool({ ...def, id: prefixedId, skillId, _plugin: skillId, fullHostAccess: hostAccess, execute: guarded });
      return prefixedId;
    },
    // 读取本 Skill 的配置（默认值已由 manifest.settings 合并）
    config: () => skillManager.settingsOf(skillId),
    // 持久化存储（<DATA_DIR>/plugin-data/<skillId>/storage.json）：
    // 扩展存状态/计数/缓存元数据的唯一正道 —— 不需要 import fs，也不受高危闸拦截。
    //
    // ⚠️ 它同时是**插件界面的数据通道**：插件自带的页面（见 api.panel）读不到
    //    stickers.json 之类的插件私有文件，但能 fetch `../@data/storage.json`。
    //    所以"要给页面看的东西"写进 storage 就够了，不需要新增任何接口。
    storage: makeSkillStorage(skillId),
    /**
     * 插件界面（可选）：把自己插件目录 / 运行时数据变成只读 URL。
     *
     * 什么时候用得上：插件在**主进程**里想给用户一个能点开的链接
     * （写进日志、塞进消息、或在设置里提示"界面在 XXX"）。页面自己则不需要它 ——
     * 页面里写相对路径就行（`viewer.js`、`../@data/storage.json`），
     * 那样连自己的 id 都不用知道，整份页面可以直接复制给别的插件用。
     *
     * 界面**入口**不在这里声明：入口写在 plugin.json 的 configSchema 里
     * （{ type:'action', panel:'panel/x.html' }），由宿主校验并渲染成按钮。
     * 完整契约见 src/skills/panel.js。
     */
    panel: {
      id: skillId,
      prefix: PANEL_ROUTE_PREFIX,
      /** 插件目录下某个资源的只读 URL（相对路径；扩展名要在白名单里）。非法返回 ''。 */
      url: (rel) => {
        const checked = normalizePanelAsset(rel);
        return checked.ok ? panelUrl(skillId, checked.path) : '';
      },
      /** plugin-data 下某个文件的只读 URL（默认就是 api.storage 的落盘文件）。 */
      dataUrl: (rel = PANEL_DATA_FILE) => panelDataUrl(skillId, rel)
    },
    // 查询其它 Skill 是否生效（用于"我依赖的知识库没开就别硬跑"这类判断）
    isSkillActive: (id, ctx = {}) => skillManager.isActive(id, ctx).active,
    /**
     * 软依赖调用：问"谁提供这个能力"，有就调、没有就静默返回 undefined。
     *
     * 与 manifest.requires 的区别（这个区分很重要）：
     *   requires          **硬依赖** —— 缺了就把本 Skill 判定为不可用，UI 显示"依赖未就绪"
     *   api.capability()  **软依赖** —— 有能力就增强，没有就降级，本 Skill 照常工作
     * 例：发言标签想在有"主人识别"模块时自动加〔主人〕标记，
     *     但没装那个模块时绝不该因此变成不可用 —— 那就该用软依赖。
     *
     * 只取第一个生效的提供者（约定：同类能力只应有一个提供者）。
     */
    capability: (name, args = {}) => {
      // 2026-11-28 修（P0）：插件 API 不能当“万能内部门票”。forge/fix/dev/doctor
      //   这些能力直接操作源码、工单、开发会话和自修复管线 —— 一旦第三方插件能
      //   调用，静态安全扫描（禁 fs/child_process）就形同虚设。它们只给宿主
      //   HTTP 路由/内置面板使用，插件侧一律拒绝（软依赖语义 → 返回 undefined）。
      if (!core && /^(?:forge|fix|dev|doctor)\./.test(String(name || ''))) {
        console.warn(`[plugin-loader] 插件 ${skillId} 试图调用受保护能力 ${name}，已拒绝`);
        return undefined;
      }
      // 2026-12-06（P1）：凭据/全局状态/任意文件/跨插件数据类能力同样只给
      // 内置、trusted、forge 与 harness core；普通第三方插件拿到账号池明文 Key
      // 就等于绕过了所有静态权限扫描。fullHostAccess 已覆盖 builtin/trusted/forge。
      if (!hostAccess && isPluginCapabilityDenied(name)) {
        logger.warn(`skill:${skillId}`, `拒绝第三方插件调用敏感能力 ${name}`);
        return undefined;
      }
      for (const p of skillManager.getCapabilityProviders(name, {})) {
        try { return p.fn(args); } catch { return undefined; }
      }
      return undefined;
    },
    hasCapability: (name) => skillManager.hasCapability(name),
    // ── 工具面（bug 清单 C2，2026-10-27）────────────────────────────────
    // 以前插件想"枚举/调用宿主上的其他工具"没有任何入口，只能
    // `import('../../src/tool-registry.js')` 直连核心内部 —— 打包/换布局就断。
    // 现在给三个正经入口（extension-forge 的 gate.js KNOWN_APIS 已同步收录）：
    tools: () => {
      // 枚举当前注册的全部工具（含其它扩展与核心内置）。只给元信息，
      // 不给 execute 本体 —— 调用走 callTool，让宿主保留护栏口径。
      return listTools().map((d) => ({
        id: d.id, name: d.name, description: d.description,
        category: d.category ?? '', skillId: d.skillId ?? null
      }));
    },
    getTool: (id) => {
      const d = getTool(String(id ?? '').trim());
      return d ? {
        id: d.id, name: d.name, description: d.description,
        category: d.category ?? '', skillId: d.skillId ?? null
      } : null;
    },
    callTool: async (id, args = {}, ctx = null) => {
      // 复用宿主的工具执行（execute 已由 registerTool 套过 guardToolExecute：
      // 超时/截断/熔断都生效）。ctx 由调用方传自己的上下文（工具 execute 需要
      // store/chatKey/sender 等会话信息，宿主无法替它凭空造一个）。
      const toolId = String(id ?? '').trim();
      const d = getTool(toolId);
      if (!d) throw new Error(`callTool：工具 ${id} 未注册（用 api.tools() 先枚举）`);
      if (typeof d.execute !== 'function') throw new Error(`callTool：工具 ${id} 没有可调用的 execute`);
      // 2026-11-17 修（H2）：这里原先直接 execute，绕过了 getToolAvailability ——
      // 于是被禁用的插件工具、以及 send_to 的跨会话发送开关，都能被另一个插件
      // 通过 api.callTool 直接调用（UI 显示已关、实际仍可执行）。
      // 与 orchestrator / cache-warm / plugin-usage 的调用口径对齐：执行前一律校验。
      // toolsCfg / enabled 开关从当前配置取；skills 用全局单例（getToolAvailability
      // 的缺省行为，确保技能开关不会被"调用方没传"绕过）；runtimeContext 用调用方 ctx。
      let toolsCfg = {};
      try { toolsCfg = getConfig()?.tools || {}; } catch { /* 配置未就绪时按缺省，仍走技能/能力检查 */ }
      const av = getToolAvailability(toolId, { toolsCfg, runtimeContext: ctx || {} });
      if (!av.enabled) {
        const err = new Error(`callTool：工具 ${toolId} 当前不可用（${av.reason || av.code || '已禁用'}）`);
        err.code = av.code;
        throw err;
      }
      // 2026-12-06：callTool 的 ctx 由插件传入，不能让它借宿主工具绕过上下文裁剪。
      // 第三方工具只能拿当前会话门面；内置工具 / fullHostAccess 保持原 ctx。
      let full = d.fullHostAccess === true || !d.skillId;
      if (!full) {
        try { full = skillManager.registry.get(d.skillId)?.fullHostAccess === true; } catch { full = false; }
      }
      return await d.execute(full ? ctx : sanitizeToolContext(ctx), args ?? {});
    },
    // 日志（2026-10-22 F6：改道 logger，落盘 + 分级 + 脱敏）。
    // 原先只进 console：`data/logs/*.log` 里 [skill: 行数为 0 —— 插件写的
    // 「群 X 进入禁言」这类关键证据只出现在 stdout，排障时等于不存在
    // （2026-10-22 群禁言排查实测：app 日志全程零禁言记录）。
    // logger 是日志的唯一出口，secret 脱敏（sink）也只在这一层生效。
    log: (...args) => logger.info(`skill:${skillId}`, ...args),
    warn: (...args) => logger.warn(`skill:${skillId}`, ...args),
    error: (...args) => logger.error(`skill:${skillId}`, ...args),
    // 只有声明了 web_fetch 权限才拿得到 fetch。
    //
    // ⚠️（2026-10-17 修 H3）以前这里直接给 `globalThis.fetch` —— 那是 Node 原生 fetch，
    //   本项目集中放在 safe-fetch.js 里的 SSRF 防护**一条都不生效**：声明了 web_fetch 的
    //   扩展可以 `fetch('http://127.0.0.1:3210/api/…')`，或打 `169.254.169.254` 云元数据。
    //   UI 上这个权限呈现为"只读联网"，与实际能力面不符。
    //   现在转发到 guardedFetch：scheme 白名单 + 禁止 URL 内嵌凭据 + 域名 DNS 全记录内网
    //   检查 + **逐跳**重定向校验 + 浏览锁定（与 web_fetch 工具同一套）；Response 语义
    //   （text/json/body 流/headers/signal）原样保留，扩展代码不需要任何改动。
    //   注：本地/内网接口（自建图床等）需要 security.allowPrivateImageHosts = true 才放行。
    fetch: has('web_fetch')
      ? (input, init) => guardedFetch(input, init, { browseLocked: true })
      : () => Promise.reject(new Error(`Skill ${skillId} 未声明 web_fetch 权限`)),
    // 只有声明了 qq_sticker 权限才能调用 QQ 协议接口（取收藏表情、群成员信息等）。
    // 发送表情本身走 ctx.sender.sendSticker，无需额外 API；但同步收藏表情需要
    // onebot.call('fetch_custom_face_detail')，而 onebot 客户端只在主进程里。
    //
    // ⚠️ 2026-12-04（安全审计 P1）：这里原来把 `onebot.call` 整个透传 —— 声明了
    //   qq_sticker 的插件可以调 send_private_msg / get_group_msg_history / 群管理等
    //   任意 OneBot 动作，绕过白名单、屏蔽名单、发送配额与泄露检查。权限名是
    //   "表情"，能力面就必须只有表情相关的两个只读接口。
    qqCall: has('qq_sticker')
      ? (method, params = {}) => {
          const name = String(method || '').trim();
          if (!QQ_STICKER_CALL_METHODS.has(name)) {
            return Promise.reject(new Error(
              `Skill ${skillId} 的 qq_sticker 权限只允许 ${[...QQ_STICKER_CALL_METHODS].join(' / ')}，不能调用 ${name || '(空)'}`
            ));
          }
          if (!onebotClient) return Promise.reject(new Error('OneBot 客户端尚未初始化'));
          return onebotClient.call(name, params);
        }
      : () => Promise.reject(new Error(`Skill ${skillId} 未声明 qq_sticker 权限`)),
    utils: {
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      safeJsonParse: (text, fallback = null) => {
        try { return JSON.parse(text); } catch { return fallback; }
      }
    }
  };
}

/** 读取目录里的清单：优先 skill.json，其次 plugin.json（兼容旧插件）。 */
function readManifest(dir) {
  const skillPath = path.join(dir, 'skill.json');
  const pluginPath = path.join(dir, 'plugin.json');
  let file = null;
  let source = 'skill';
  if (fs.existsSync(skillPath)) file = skillPath;
  else if (fs.existsSync(pluginPath)) { file = pluginPath; source = 'plugin'; }
  if (!file) return { error: '缺少 skill.json / plugin.json', source };
  try {
    let text = fs.readFileSync(file, 'utf8');
    // 去掉 UTF-8 BOM。Windows 上的编辑器（记事本、部分 VS Code 配置、
    // PowerShell 的 Out-File -Encoding utf8）默认会写 BOM，
    // 而 JSON.parse 遇到 \uFEFF 会直接抛 "Unexpected token" ——
    // 表现为"清单明明是对的却加载失败"，而且报错信息完全不提 BOM，极难排查。
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const raw = JSON.parse(text);
    return { raw, source, file };
  } catch (error) {
    return { error: `清单解析失败：${error.message}`, source };
  }
}

/**
 * 校验条目是否放在了语义正确的目录里。
 *
 * 只警告，不阻断加载 —— 放错目录不会报错也不会崩，但后果很隐蔽：
 *   · 只有 providers 的模块放进 skills/ → 模型根本看不到它，功能永远不被触发
 *   · 只有工具的模块放进 plugins/      → 能用，但语义混乱，统计与文档都对不上
 * 所以这里把"默默失效"变成"启动就看得见"。
 *
 * 目录语义定义见 skills/manifest.js 的 DIR_KIND。
 */
function lintKindPlacement(kind, { manifest, toolIds, providers, hooks, promptSections }, log) {
  const warnings = [];
  if (!kind) return warnings;
  const hasTools = (toolIds || []).length > 0;
  const provides = Object.keys(providers || {}).length > 0 || Object.keys(hooks || {}).length > 0;

  if (kind === 'skill' && !hasTools) {
    const w = `${manifest.id} 在 skills/（LLM 型）却没有注册任何工具：模型看不到它，功能不会被触发。`
      + '要么 registerTool，要么把它移到 plugins/（确定性型）。';
    warnings.push(w);
  }
  if (kind === 'plugin' && !provides) {
    const w = `${manifest.id} 在 plugins/（确定性型）却没有提供能力或钩子：没有任何代码会去调用它。`
      + '要么 export providers / hooks，要么把它移到 skills/（LLM 型，注册工具）。';
    warnings.push(w);
  }
  // 顺带覆盖第三种静默死角：连提示词片段都没有的纯工具技能 —— 工具进了
  // 模型的列表，但策略段只字未提，模型不知道什么时候该用它（实测 sticker
  // 收藏功能 0 调用的根因就是这一类）。这条是提示不是错误。
  if (kind === 'skill' && hasTools && !manifest.prompt && typeof promptSections !== 'function') {
    warnings.push(`${manifest.id} 注册了工具但没有提示词片段（promptSections/prompt）：`
      + '模型能"调"到它，但不知道什么时候该用 —— 无人触发时检查策略段是否缺引导。');
  }
  for (const w of warnings) log(`[skill] ⚠️ ${w}`);
  return warnings;
}

/**
 * 加载单个 Skill 目录。
 *
 * 失败语义（两条都要成立，缺一不可）：
 *   ① 返回 loaded: false —— 会让 pruneMissing 把它当"存活"处理（不触发磁盘对齐卸载）；
 *   ② **带 loadError 注册进注册表** —— 让 UI/`/api/skills` 能看到"加载失败 + 原因"。
 * 此前失败条目直接 return 不注册，用户放一个写错的插件在界面上的表现是
 * "它不存在"，只有启动日志里有一行 ❌，非常难排查。
 *
 * 重载失败时的旧实例保留：如果旧版本已在运行，**先跑新 setup，成功才退役旧实例**。
 * 历史实现是"先卸旧再装新"，新 setup 一抛错旧实例也已经被放倒 —— 表现为
 * "改错一个字母，正在正常工作的插件直接消失，直到修好为止"。现在失败时
 * 旧实例原样继续跑（stale-but-working 优于 down），error 文案会写明"沿用旧版本"。
 *
 * @returns {Promise<{dir, loaded, id?, error?, skill?}>}
 */
async function loadSkillDir(dir, { log = console.log, kind = null } = {}) {
  const dirName = path.basename(dir);
  const found = readManifest(dir);
  const hadPrevious = found.error ? null : skillManager.isLoaded(
    // manifest 还没解析出来时用目录名当 id 兜底（normalizeManifest 的 fallbackId 同源）
    (found.raw?.id ? String(found.raw.id) : dirName)
  );

  // ── 失败也要注册（带 loadError）────────────────────────────────────────
  // 注册后 /api/skills 与技能页就能显示"加载失败 + 原因"，而不是条目凭空消失。
  // 注册的 manifest 用最小骨架（只有 id/dir），能力/工具/钩子一概没有 —— 失败的
  // Skill 不该有任何副作用，只是"可见"。
  const failRegister = (id, error) => {
    const existing = skillManager.registry.get(id);
    // 旧实例还活着且这次只是新版本坏了：保留旧实例（stale-but-working），
    // 只把失败文案挂到旧实例上，UI 显示"上次重载失败，正在沿用旧版本"。
    if (existing && !existing.loadError) {
      skillManager.errors.set(id, `${error}（已沿用旧版本继续运行）`);
      return { dir, loaded: false, id, error: `${error}（保留旧版本）` };
    }
    skillManager.register({
      manifest: { id, name: id, version: '0.0.0', apiVersion: SKILL_API_VERSION, requires: [], capabilities: [], settings: {}, configSchema: {}, panels: [], prompt: null },
      source: found.source, dir,
      relDir: path.relative(APP_ROOT, dir).replace(/\\/g, '/'),
      kind,
      api: null, toolIds: [],
      available: null, availableReason: '', activate: null, deactivate: null,
      dispose: () => { unregisterToolsBySkill(id); },
      hooks: {}, providers: {}, promptSections: null,
      loadError: error
    });
    skillManager.errors.set(id, error);
    return { dir, loaded: false, id, error };
  };

  if (found.error) {
    const id = dirName;
    // 旧实例在跑（清单这次坏了但上次加载成功）：沿用旧实例，别把它放倒
    if (hadPrevious) {
      skillManager.errors.set(id, `${found.error}（已沿用旧版本继续运行）`);
      // 失败原因必须进日志（2026-10-08）：这条路径以前只写状态不打日志，
      // 日志里只剩"N 失败"的计数，排查时查不出是谁、为什么（10-07 conversation-memory 的现场）。
      log(`[skill] ❌ ${id}：${found.error}（已保留旧版本继续运行）`);
      return { dir, loaded: false, id, error: `${found.error}（保留旧版本）` };
    }
    const r = failRegister(id, found.error);
    log(`[skill] ❌ ${id}：${found.error}`);
    return r;
  }

  const { manifest, problems } = normalizeManifest(found.raw, { fallbackId: dirName });
  for (const p of problems) log(`[skill] ⚠️ ${dirName}：${p}`);
  if (!isManifestUsable(manifest, problems)) {
    const error = `清单不可用：${problems.join('；')}`;
    if (hadPrevious) {
      skillManager.errors.set(manifest.id, `${error}（已沿用旧版本继续运行）`);
      log(`[skill] ❌ ${manifest.id}：${error}（已保留旧版本继续运行）`);
      return { dir, loaded: false, id: manifest.id, error: `${error}（保留旧版本）` };
    }
    const r = failRegister(manifest.id, error);
    log(`[skill] ❌ ${manifest.id}：${error}`);
    return r;
  }
  // 旧 plugin.json 的 prompt 形态 → 新 prompt.sections，避免旧插件提示词静默失效
  adaptLegacyPrompt(found.raw, manifest);

  // 入口：skill.json 用 entry，旧 plugin.json 也是 entry；默认 index.js
  const entryRel = String(found.raw.entry || 'index.js');
  // ⚠️ entry 必须锁死在 Skill 自己的目录内。
  // id 已经在 manifest 里有正则校验，但 entry 才是权限更大的那个（它被直接 import 执行）。
  // 不校验的话 `"entry": "../../outside.js"` 可以执行 Skill 目录外的任意脚本，
  // 逃出"每个 Skill 自包含"的模型，也让 permissions 白名单形同虚设。
  const entryPath = path.resolve(dir, entryRel);
  const relToDir = path.relative(dir, entryPath);
  if (!relToDir || relToDir.startsWith('..') || path.isAbsolute(relToDir)) {
    // 路径穿越属于**安全拒绝**，不是普通失败：即使旧实例在跑也不沿用（entry
    // 已经越界，"旧版本"和这次磁盘上的东西未必是一回事），直接登记失败条目。
    const r = failRegister(manifest.id, `entry 必须是 Skill 目录内的相对路径：${entryRel}`);
    log(`[skill] ❌ ${manifest.id}：entry 越界已被拒绝`);
    return r;
  }
  // 符号链接也要挡住（realpath 之后重新判断是否仍在目录内）
  try {
    const realDir = fs.realpathSync(dir);
    const realEntry = fs.realpathSync(entryPath);
    const relReal = path.relative(realDir, realEntry);
    if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
      const r = failRegister(manifest.id, `entry 指向了 Skill 目录外（符号链接）：${entryRel}`);
      log(`[skill] ❌ ${manifest.id}：entry 经符号链接越界已被拒绝`);
      return r;
    }
  } catch { /* 文件不存在等情况交给下面统一报错 */ }
  if (!fs.existsSync(entryPath)) {
    const error = `入口文件不存在：${entryRel}`;
    if (hadPrevious) {
      skillManager.errors.set(manifest.id, `${error}（已沿用旧版本继续运行）`);
      log(`[skill] ❌ ${manifest.id}：${error}（已保留旧版本继续运行）`);
      return { dir, loaded: false, id: manifest.id, error: `${error}（保留旧版本）` };
    }
    const r = failRegister(manifest.id, error);
    log(`[skill] ❌ ${manifest.id}：${error}`);
    return r;
  }

  // ── 同 id 双目录冲突闸（2026-11-19 修，第八轮 P2）─────────────────────────
  // manager.register 自带 id 冲突拦截（2026-10-28 安全加固），但热重载路径在
  // register 前手动 registry.unregister（下方"第二段退役"）把 prev 清空，冲突
  // 拦截整体失效 —— 两个目录撞 manifest.id 时后加载者静默胜出（恶意冒用 id 的
  // 前提是"能装插件"，故 P2 而非 P1，但加固要拦的场景在这条路径上完全无效）。
  // 拦法：旧条目来自**另一个目录**且那个目录仍在磁盘上（两个活目录争同一 id）
  // → 拒绝本目录加载，走 failRegister（旧实例继续跑，UI 可见冲突原因）；
  // 旧目录已不在磁盘 → 视为"移动/改名"，放行接管（pruneMissing 会清掉幽灵）。
  const prevEntry = skillManager.registry.get(manifest.id);
  if (prevEntry?.dir && path.resolve(prevEntry.dir) !== path.resolve(dir)
      && fs.existsSync(prevEntry.dir)) {
    const error = `id 冲突：${manifest.id} 已由 ${prevEntry.relDir || prevEntry.dir} 加载，`
      + `拒绝从 ${path.relative(APP_ROOT, dir).replace(/\\/g, '/')} 重复加载（同一 id 只允许一个目录）。`;
    if (hadPrevious) {
      skillManager.errors.set(manifest.id, `${error}（已沿用旧版本继续运行）`);
      log(`[skill] ❌ ${manifest.id}：${error}（已保留旧版本继续运行）`);
      return { dir, loaded: false, id: manifest.id, error: `${error}（保留旧版本）` };
    }
    const r = failRegister(manifest.id, error);
    log(`[skill] ❌ ${manifest.id}：${error}`);
    return r;
  }

  // ── 静态准入：第三方插件的能力闸 ────────────────────────────────────────
  // 插件是以 `await import()` **直接进主进程**的（见下方），与主进程共享同一个
  // `process` 全局。createSkillApi 的 permissions 只拦得住 fetch 一项 —— 因为
  // fs 是插件自己 import 的，拦截层根本碰不到（extension-forge/index.js 里也是
  // 这么承认的）。也就是说：安装一个插件 = 授予它本进程全部权限，
  // 而 `permissions` 字段给人的印象是"权限受控"。
  //
  // 真正的隔离（worker_threads / 子进程 + JSON-RPC）工程量很大，这里先做一层
  // **成本极低、收益明确**的静态准入：**随应用分发的模块**（builtin-modules.json 基线里的
  // 那 23 个）一律放行 —— 它们本来就用 fs/child_process，与主程序同仓同版本。
  // **第三方模块**（市场 zip / forge 生成 / 本地导入 / 自定义 roots）若触碰进程/网络栈
  // 则拒绝加载，必须在 config.trustedPlugins 里显式登记才放行。
  //
  // ⚠️ 注意别把判据写成「目录在 plugins/ 或 skills/ 下就算内置」—— 第三方装的插件
  // **恰好也装在这两个目录里**（market.js:297 / extension-forge/index.js:640），
  // 那样闸门会被完全绕过。判据必须是「打包那一刻就在基线清单里」。
  //
  // 这是"显式化信任边界"，不是"实现隔离"—— 但它把「装个插件就交出整机」
  // 从默认行为变成了知情选择。见 README 的「插件安全」一节。
  const trust = checkPluginTrust(manifest.id, entryPath, dir);
  if (!trust.ok) {
    const error = trust.reason;
    if (hadPrevious) {
      skillManager.errors.set(manifest.id, `${error}（已沿用旧版本继续运行）`);
      log(`[skill] ❌ ${manifest.id}：${error}（已保留旧版本继续运行）`);
      return { dir, loaded: false, id: manifest.id, error: `${error}（保留旧版本）` };
    }
    const r = failRegister(manifest.id, error);
    log(`[skill] ❌ ${manifest.id}：${error}`);
    return r;
  }

  let mod;
  try {
    const entryUrl = pathToFileURL(entryPath).href;
    // 加时间戳强制重新加载（热重载用）。
    // C1（收包人报告 2026-10-27）：旧实现只给**入口**加 ?t= —— 入口
    // `import './lib/x.js'` 的 specifier 没有 query，ESM 按"完整 URL"缓存，
    // lib/ 命中的永远是旧版本。改 lib 加个导出再 reload，必报
    // "does not provide an export named 'xxx'"，还被判成"加载失败（保留旧
    // 版本）"，看着像写错了代码。现在热重载（hadPrevious）走整链镜像 bust；
    // 失败/首载退回旧的只-bust-入口路径。
    mod = (hadPrevious
      ? await importEntryBustingLibs(entryPath, Date.now(), (m) => log(m))
      : null)
      ?? await import(`${entryUrl}?t=${Date.now()}`);
  } catch (error) {
    const msg = `加载失败：${error.message}`;
    if (hadPrevious) {
      skillManager.errors.set(manifest.id, `${msg}（已沿用旧版本继续运行）`);
      log(`[skill] ❌ ${manifest.id}：${msg}（已保留旧版本继续运行）`);
      return { dir, loaded: false, id: manifest.id, error: `${msg}（保留旧版本）` };
    }
    const r = failRegister(manifest.id, msg);
    log(`[skill] ❌ ${manifest.id}：${msg}`);
    return r;
  }

  // register(api) 是旧插件入口；setup(api) 是新入口。两者都支持。
  const setupFn = typeof mod.setup === 'function' ? mod.setup
    : (typeof mod.register === 'function' ? mod.register : null);
  if (!setupFn && !mod.hooks && !mod.providers && !mod.activate) {
    const error = '入口需导出 setup(api)/register(api) 或 hooks/providers';
    if (hadPrevious) {
      skillManager.errors.set(manifest.id, `${error}（已沿用旧版本继续运行）`);
      log(`[skill] ❌ ${manifest.id}：${error}（已保留旧版本继续运行）`);
      return { dir, loaded: false, id: manifest.id, error: `${error}（保留旧版本）` };
    }
    const r = failRegister(manifest.id, error);
    log(`[skill] ❌ ${manifest.id}：${error}`);
    return r;
  }

  // ⚠️ 读归一化后的 manifest.permissions（asArray + 去重），不读 found.raw：
  //    以前从 raw 读且要求恰好是数组 —— 清单写 "permissions": "web_fetch"（字符串）
  //    会静默变成零权限，fetch 永远 reject 且毫无线索（收包人报告④"归一化丢失"）。
  const permissions = Array.isArray(manifest.permissions) ? manifest.permissions : [];
  // 2026-12-06：判断这个模块是不是"可以拿原始宿主对象"的模块。
  //   · 内置：目录名在 builtin-modules.json 基线里，且确实装在 app 的 plugins/skills 根下；
  //   · trustedPlugins：用户在 config 里显式信任的目录名；
  //   · forge 安装：目录里有安装器写入的 .forge-origin.json；
  //   · 普通第三方：即使 manifest.permissions 写了 qq_raw，也只拿当前会话门面；
  //     QQ 原始能力请使用 qq_sticker 的 api.qqCall（只读表情接口）。
  const hostAccess = pluginHostAccess(dir, permissions);
  const api = createSkillApi(manifest.id, permissions, hostAccess);

  // ── 新旧交替的顺序闸（2026-09 修订版）────────────────────────────────────
  // 目标有两个，且互相牵制：
  //   A. 新 setup 抛错 → 旧实例必须完好保留（stale-but-working 优于 down）；
  //   B. 新 setup 成功 → 新工具不能被旧实例的清理误删。
  //
  // 解法：把旧实例的退役拆成两段，夹住新 setup：
  //   第一段（setup 前）：只做"停副作用"——deactivate（停定时器/监听）。
  //     工具和能力**先不清**：万一 setup 抛错要走"保留旧实例"分支，清了就没了。
  //   第二段（setup 成功后）：清旧能力、从 registry 摘掉旧实例（不走
  //     unregister——它会 dispose + unregisterToolsBySkill(同 id)，把新工具
  //     一起删掉），最后 register 新实例。旧工具里"新版本没再注册"的孤儿 id
  //     由 loadPlugins 末尾的孤儿清扫兜底。
  //   · setup 抛错：deactivate 过了要补一个 activate 把旧实例救活，
  //     工具/能力/注册表全程未动，旧实例恢复原状继续跑。
  //   · setup 成功：新实例接管，无幽灵。
  const prevSkill = skillManager.registry.get(manifest.id);
  const prevWasLive = prevSkill && !prevSkill.loadError;
  if (prevWasLive) {
    try {
      if (typeof prevSkill.deactivate === 'function') prevSkill.deactivate({ reason: 'reload' });
    } catch (error) { log(`[skill] ⚠️ ${manifest.id} 旧实例 deactivate 失败：${error?.message ?? error}`); }
  }
  // 旧实例的工具定义快照（2026-11-19 修，第九轮 P2）：新 setup 若覆盖了同 id 工具
  // （registerTool 按 id 覆盖写），回滚时必须原样还原，否则救活的旧实例"活着但
  // 没有工具"。先抓快照，下面 catch 分支用。
  const prevToolDefs = prevWasLive
    ? (prevSkill.toolIds || []).map((tid) => getTool(tid)).filter(Boolean)
    : [];

  const toolIds = [];
  const collectingRegister = (def) => {
    const id = api.registerTool(def);
    // id 冲突时 registerTool 返回 null：不能把 null 塞进 toolIds，
    // 否则下面声明性 tools[] 的 id.indexOf('__') 会对 null 抛 TypeError。
    if (typeof id === 'string' && id) toolIds.push(id);
    return id;
  };
  const apiWithCollect = { ...api, registerTool: collectingRegister };

  // 跑新 setup。此时旧实例只停了副作用（deactivate），工具/能力/注册表未动 ——
  // 抛错就走下面的"救活旧实例"分支。
  try {
    if (setupFn) await setupFn(apiWithCollect);
  } catch (error) {
    // 注册失败：回滚本轮注册的工具。2026-11-19 修（第九轮 P2）：原来按
    // unregisterToolsBySkill(skillId) 批删 —— 新旧实例同 skillId 分不清，旧实例
    // （下面要救活）的工具被连带删光，救活后"活着但没有工具"，与上方
    // "工具/能力/注册表全程未动"的救活语义自相矛盾。改为：按本轮 toolIds 逐个
    // 注销，再把 setup 覆盖掉的旧工具定义原样还原。
    for (const tid of toolIds) { try { unregisterTool(tid); } catch { /* ignore */ } }
    for (const def of prevToolDefs) { try { registerTool(def); } catch { /* ignore */ } }
    const msg = `注册失败：${error.message}`;
    if (hadPrevious) {
      // 2026-11-27 BUGHUNT-Y1 BUG-2：此前这里主动 activate 旧实例，而紧随其后
      // 的 app.js 激活循环又会对同一实例 activate 一次 —— 非幂等插件（定时器/
      // 监听器）会起两份。激活统一交给紧接着的激活循环，这里不再重复调用。
      skillManager.errors.set(manifest.id, `${msg}（已沿用旧版本继续运行）`);
      log(`[skill] ❌ ${manifest.id}：${msg} —— 已保留旧版本继续运行`);
      return { dir, loaded: false, id: manifest.id, error: `${msg}（保留旧版本）` };
    }
    const r = failRegister(manifest.id, msg);
    log(`[skill] ❌ ${manifest.id}：${msg}`);
    return r;
  }

  // setup 成功：完成旧实例退役的第二段。
  // ⚠️ 不能走 skillManager.unregister —— 它会 dispose（内部 unregisterToolsBySkill
  // 同 id）把**新注册的工具**一起删掉。这里手动收尾：
  //   · 清旧能力（新 setup 注册的能力马上会在 register() 里重新登记）
  //   · 从 registry 摘掉旧实例，让下面 register() 看不到 prev、不会触发其内置
  //     的 dispose 路径。
  // 旧工具不在这里清：新 setup 用 registerTool 覆盖了同 id 定义，旧版本独有
  // （新版本没注册）的旧 id 由"loader 级孤儿清扫"兜底（见 loadPlugins 末尾）。
  if (prevSkill) {
    // 2026-11-28 修（P1）：旧实例的 dispose 会执行 unregisterToolsBySkill(同 id)，
    //   把**本次新注册的工具**一起删掉（新旧同 skillId 分不清）。此前热重载后
    //   所有插件/技能工具从 50 掉到 33，直到重启才恢复 —— 工具段一变，整段
    //   前缀缓存全部失效。先快照新工具定义，dispose 后原样补回。
    const newToolDefs = toolIds.map((tid) => getTool(tid)).filter(Boolean);
    if (typeof prevSkill.dispose === 'function') {
      try { prevSkill.dispose(); } catch (error) { log(`[skill] ⚠️ ${manifest.id} 旧实例 dispose 失败：${error?.message ?? error}`); }
    }
    for (const def of newToolDefs) {
      try { registerTool(def); } catch (error) { log(`[skill] ⚠️ ${manifest.id} 工具 ${def.id} 补回失败：${error?.message ?? error}`); }
    }
    skillManager.capabilities.removeOwner(manifest.id);
    skillManager.registry.unregister(manifest.id);
    skillManager.errors.delete(manifest.id);
  }

  // 旧 plugin.json 的 tools[] 是**说明性元数据**（加载器不消费，工具靠入口 registerTool 注册）。
  // 声明了却没注册说明作者写漏了 —— 明确告警，别让它静默变成一个不存在的工具。
  const declaredTools = Array.isArray(found.raw.tools)
    ? found.raw.tools.map((t) => String(t?.id || t?.name || '')).filter(Boolean)
    : [];
  if (declaredTools.length) {
    const registeredShort = new Set(toolIds.map((id) => {
      const idx = id.indexOf('__');           // 新前缀是 skillId__toolId
      return idx >= 0 ? id.slice(idx + 2) : (id.includes(':') ? id.split(':').pop() : id);
    }));
    const missingTools = declaredTools.filter((d) => !registeredShort.has(d));
    if (missingTools.length) {
      log(`[skill] ⚠️ ${manifest.id}：清单 tools[] 声明了 ${missingTools.join(', ')}，`
        + '但入口没有 registerTool —— 清单里的 tools 只是元数据，不会被自动注册');
    }
  }

  const skill = {
    manifest,
    source: found.source,
    dir,
    // 仓库相对目录 + 目录语义类型，供状态视图/UI/审计使用
    relDir: path.relative(APP_ROOT, dir).replace(/\\/g, '/'),
    // 目录语义类型：'plugin'（确定性型）/ 'skill'（LLM 型）/ null（自定义根，不判定）
    kind,
    api: apiWithCollect,
    toolIds,
    // 2026-12-06：hook 上下文是否保留原始 onebot/store/sender（见 plugin-context.js）
    builtin: hostAccess.builtin,
    trusted: hostAccess.trusted,
    forgeTrusted: hostAccess.forgeTrusted,
    fullHostAccess: hostAccess.fullHostAccess,
    // 生命周期与扩展点（可选）
    available: typeof mod.available === 'function' ? mod.available : null,
    availableReason: '',
    activate: typeof mod.activate === 'function' ? mod.activate : null,
    deactivate: typeof mod.deactivate === 'function' ? mod.deactivate : null,
    dispose: typeof mod.dispose === 'function' ? () => {
      try { mod.dispose(); } finally { unregisterToolsBySkill(manifest.id); }
    } : () => { unregisterToolsBySkill(manifest.id); },
    hooks: (mod.hooks && typeof mod.hooks === 'object') ? mod.hooks : {},
    providers: (mod.providers && typeof mod.providers === 'object') ? mod.providers : {},
    promptSections: typeof mod.promptSections === 'function' ? mod.promptSections : null
  };
  skill.loadError = null;

  const r = skillManager.register(skill);
  if (!r.ok) {
    // 管理器拒绝（如 id 冲突校验失败）：已注册的工具必须回滚，否则留下无 Skill 的孤儿工具。
    // 2026-11-19 修：改按 toolIds 逐个注销，与上方 catch 回滚同一口径（不依赖
    // register 时序上的孤儿清扫）。
    for (const tid of toolIds) { try { unregisterTool(tid); } catch { /* ignore */ } }
    const r2 = failRegister(manifest.id, r.error);
    return r2;
  }

  // 两型语义校验：把"放错目录导致功能静默失效"变成启动时的明确警告。
  // 2026-10-19 起**同时落到 skill.lintWarnings** —— 此前只进 console，
  // 用户在界面上看到"生效中"却不知道模型根本调不到。
  skill.lintWarnings = lintKindPlacement(kind, skill, log);

  log(`[skill] ✅ 加载成功：${manifest.name}（${manifest.id} v${manifest.version}，api v${manifest.apiVersion || SKILL_API_VERSION}）`);
  return { dir, loaded: true, id: manifest.id, skill };
}

/** 扫描一个目录下的所有 Skill。 */
async function loadSkillRoot(rootDir, { log = console.log, label = 'skill' } = {}) {
  if (!fs.existsSync(rootDir)) {
    // 不再静默：目录找不到必须打日志（历史上这里返回 missing 后被丢弃，
    // 表现为"安装版一个 Skill 都没有，且日志里毫无线索"）。
    log(`[${label}] ⚠️ 目录不存在，已跳过：${rootDir}`);
    return { loaded: [], failed: [], missing: true, rootDir };
  }
  const dirs = fs.readdirSync(rootDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    // 2026-11-26 修（P2）：zip-install 升级时会在同一目录留下
    // `.xxx.backup-<pid>-<ts>` 的完整旧版本拷贝。如果 rmSync 因杀软占用/权限
    // 失败（Windows 常见）且异常被吞，那个备份目录里带着完好的清单和入口 ——
    // 会被这里当正式模块加载，且 `.` 开头在 Windows 排序里排在正式目录之前，
    // 旧版本先注册、新版本因 id 冲突被拒，用户"升级成功"后实际跑的还是旧代码。
    // 与 findInstalledDirById 同口径：隐藏目录一律不参与自动加载。
    .filter((e) => !e.name.startsWith('.'))
    .map((e) => path.join(rootDir, e.name));
  if (!dirs.length) {
    log(`[${label}] ${path.basename(rootDir)}/ 为空：${rootDir}`);
    return { loaded: [], failed: [], empty: true, rootDir };
  }

  const results = [];
  const kind = kindOfDir(rootDir);
  for (const dir of dirs) {
    // 逐个串行加载：并行 import 时若两个 Skill 抢同一 id，顺序不确定
    // N1 修：单个畸形清单（如 panel 路径含孤立代理项触发 URIError）不得中断
    // 整批加载 —— 否则一个坏插件会让所有内置工具链和插件能力全失效。
    // loadSkillDir 内部的已知失败都返回 {loaded:false}；这里只兜它没接住的意外抛出。
    try {
      results.push(await loadSkillDir(dir, { log, kind }));
    } catch (error) {
      const id = path.basename(dir);
      log(`[skill] ❌ ${id}：加载时异常，已跳过（不影响其它技能）：${String(error?.message ?? error)}`);
      results.push({ dir, loaded: false, id, error: String(error?.message ?? error) });
    }
  }
  const loaded = results.filter((r) => r.loaded);
  const failed = results.filter((r) => !r.loaded);
  log(`[${label}] ${path.basename(rootDir)}/（${rootDir}）：${loaded.length} 成功，${failed.length} 失败`);
  return { loaded, failed, rootDir };
}

/**
 * 加载全部 Skill（skills/ + plugins/）。
 * 幂等：重复调用会重新加载并覆盖同 id 的 Skill（热重载依赖这个语义）。
 */
export async function loadPlugins({ log = console.log, roots = null } = {}) {
  const skillsRoot = roots?.skills ? path.resolve(roots.skills) : SKILLS_DIR;
  const pluginsRoot = roots?.plugins ? path.resolve(roots.plugins) : PLUGINS_DIR;
  skillManager.setLog(log);
  const skillRes = await loadSkillRoot(skillsRoot, { log, label: 'skill' });
  const pluginRes = await loadSkillRoot(pluginsRoot, { log, label: 'plugin' });
  // 与磁盘对齐：把已经不存在于任何目录里的 Skill 卸掉（开发期删目录/改名的幽灵残留）。
  // 注意"存活集合"包含加载失败的 id —— 文件还在只是这次没加载成功，不触发卸载。
  // 加载失败的 Skill 现在分两种：
  //   · 有旧实例在跑 → 旧实例保留继续工作（loadSkillDir 的 stale-but-working 分支）；
  //   · 首次就失败   → 带 loadError 注册进表（UI 可见），不产生任何副作用。
  const aliveIds = [
    ...skillRes.loaded.map((r) => r.id), ...skillRes.failed.map((r) => r.id),
    ...pluginRes.loaded.map((r) => r.id), ...pluginRes.failed.map((r) => r.id)
  ].filter(Boolean);
  const pruned = skillManager.pruneMissing(aliveIds, {});
  if (pruned.length) log(`[skill] 已卸载磁盘上不存在的 Skill：${pruned.join(', ')}`);

  // 孤儿工具清扫：热重载覆盖注册后，旧版本独有（新版本没再注册）的工具
  // 不会有人清 —— unregisterToolsBySkill 会连新工具一起删（同 skillId 分不清
  // 彼此），所以只能在全部条目加载完之后，按"每个 Skill 声明的 toolIds"
  // 对账一遍。孤儿 = 注册表里有 skillId、但该 Skill 本轮没注册这个 id。
  const declaredToolIds = new Set();
  for (const s of skillManager.registry.list()) {
    for (const tid of s.toolIds || []) declaredToolIds.add(tid);
  }
  const orphanTools = listTools().filter((t) => t.skillId && !declaredToolIds.has(t.id));
  for (const t of orphanTools) unregisterTool(t.id);
  if (orphanTools.length) {
    log(`[skill] 已清理旧版本遗留的工具：${orphanTools.map((t) => t.id).join(', ')}`);
  }
  return {
    loaded: [...skillRes.loaded, ...pluginRes.loaded],
    failed: [...skillRes.failed, ...pluginRes.failed],
    pruned,
    dirs: { skills: skillsRoot, plugins: pluginsRoot }
  };
}

/**
 * 监听目录变化（热重载）。
 * 重载策略：只重载"变化的那个 Skill"不可靠（Node 的 fs.watch 只给文件名、不给语义），
 * 因此整体重新扫描；但**不会**清空工具注册表 —— 逐个 Skill 注册时会覆盖同 id，
 * 旧 Skill 若已删除则需要显式清理，所以先按现存目录对比出被删除的 id。
 */
export function watchPlugins({ log = console.log, onReload, roots: rootsOpt = null, quietMs = 0 } = {}) {
  const skillsRoot = rootsOpt?.skills ? path.resolve(rootsOpt.skills) : SKILLS_DIR;
  const pluginsRoot = rootsOpt?.plugins ? path.resolve(rootsOpt.plugins) : PLUGINS_DIR;
  const roots = [skillsRoot, pluginsRoot].filter((d) => fs.existsSync(d));
  if (!roots.length) return null;

  let reloadTimer = null;
  let reloading = false;      // 重入保护：一次 reload 超 500ms 时，防抖计时器可能再触发第二次
  let pendingAgain = false;   // reload 期间又来了变化 → 结束后再补一轮
  // r92：静默期可由调用方预置（reloadSkills 重建 watcher 时传 2500）——
  // 重扫自己会 import/触碰 skill 目录，新 watcher 没有静默期就会被自己的
  // 余波立刻再触发一轮全量重扫（旧 watcher 的静默期随 close 作废）。
  // 2026-11-29 修（TIME-2）：quietUntil 是绝对时刻。时钟回拨后 Date.now() 会远小于
  // 它，裸比较 `Date.now() < quietUntil` 恒真 → 静默期永不结束 → 后续所有真实编辑
  // 都被吞掉。这里记录"本次静默期允许的最大长度"作为上界：剩余时长 left>0 且
  // left<=QUIET_MS_MAX 才算真静默；left 异常大（回拨把 quietUntil 推到遥远未来）
  // 一律视为静默期已失效、正常放行。正常时间下与裸比较完全等价。
  // 预置 quietMs 与 runReload 写入的 QUIET_MS(2500) 都取 2 倍作上界，留足调度抖动。
  const QUIET_MS_MAX = Math.max(Number(quietMs) || 0, 2500) * 2;
  let quietUntil = quietMs > 0 ? Date.now() + quietMs : 0;
  // 2026-11-19 修（第九轮 P3）：静默期内到达的事件原来直接丢弃 —— 静默期是
  // 给"重扫自己的余波"准备的，但用户的**真实编辑**也可能落进这个窗口，丢了就
  // 表现为"装了插件没生效，重启才好"。现在静默期只挂起标记，静默期结束后用
  // 指纹探测区分：文件集合/mtime/size 与上轮扫描完成时一致 → 确是余波，丢弃；
  // 不一致 → 静默期里真有变更，补一轮重扫。指纹本身有界（跳过 node_modules），
  // 每个静默期最多探测一次，不会把余波变成重扫风暴。
  let quietTimer = null;
  let quietDirty = false;
  let lastFp = null;
  const watchers = [];
  const QUIET_MS = 2500;
  const moduleFingerprint = () => {
    const parts = [];
    for (const root of [skillsRoot, pluginsRoot]) {
      if (!fs.existsSync(root)) continue;
      // 2026-11-25：指纹纳入依赖文件（见 walkModuleFiles 的 includeSkipped 注释）
      for (const rel of walkModuleFiles(root, root, [], 0, true)) {
        try {
          const st = fs.statSync(path.join(root, rel));
          parts.push(`${root}|${rel}|${st.mtimeMs}|${st.size}`);
        } catch { parts.push(`${root}|${rel}|gone`); }
      }
    }
    return parts.sort().join('\n');
  };
  // 2026-11-29 修（TIME-2）：把"静默期满后裁决挂起变更"抽成函数，使 scheduleReload
  // 命中静默期时也能（重新）排一个兜底 timer —— 原实现只在 runReload 的 finally 排一次，
  // 那一次若已被消费（回调里 !quietDirty 直接 return），后续命中静默期的事件就再无
  // 裁决者，配合时钟回拨的恒真判定会造成永久冻结。
  const settleQuiet = () => {
    quietTimer = null;
    if (!quietDirty) return;
    quietDirty = false;
    if (moduleFingerprint() !== lastFp) scheduleReload('(静默期内发现真实变更)');
  };
  const armQuietTimer = (delayMs) => {
    if (quietTimer) return;                        // 已有一个裁决者，不重复排
    quietTimer = setTimeout(settleQuiet, Math.max(0, Number(delayMs) || 0));
  };
  const runReload = async (filename) => {
    if (reloading) { pendingAgain = true; return; }
    reloading = true;
    // ── 批量静默期必须从 loadPlugins 之前开始（2026-10-23）──────────────
    // loadSkillRoot 串行 await 每个插件，setup() 在 import 期间注册自己的工具，
    // 于是 N 个插件 = N 次工具集增长。这个循环就在下面一行，所以 begin 必须在
    // try 之前 —— 放在 onReload 里（reloadSkills）已经太晚，那时中间态早就
    // 被活跃群聊的请求看见并各断一次缓存了。
    // onReload 内部的 reloadSkills 还会再 begin 一次（嵌套计数），两层都安全。
    beginToolsetBatch();
    try {
      log(`[skill] 检测到变化：${filename || ''}，重新扫描…`);
      const result = await loadPlugins({ log, roots: { skills: skillsRoot, plugins: pluginsRoot } });
      if (typeof onReload === 'function') onReload(result);
    } catch (error) {
      log(`[skill] 热重载失败：${error?.message ?? error}`);
    } finally {
      endToolsetBatch();
      reloading = false;
      // 静默期：重扫本身会 import/触碰 skill 目录里的文件（实测 conversation-memory
      // 的 lib/ 触发了第二轮全量重扫，12:36 连扫两遍 → 系统提示重建 → 缓存断裂 ×2）。
      // 紧跟重扫结束的文件事件几乎都是重扫自己的余波，不再立刻 pendingAgain ——
      // 改为记录本轮完成时的指纹，静默期满后若期间有事件且指纹变了再补扫。
      quietUntil = Date.now() + QUIET_MS;
      lastFp = moduleFingerprint();
      if (quietTimer) clearTimeout(quietTimer);
      quietTimer = null;
      armQuietTimer(QUIET_MS + 50);
      if (pendingAgain) { pendingAgain = false; scheduleReload('(补一轮)'); }
    }
  };
  const scheduleReload = (filename) => {
    // 2026-11-29 修（TIME-2）：用"剩余静默时长"而非裸比较绝对时刻。
    //   left <= 0 → 静默期已过，正常 reload；
    //   0 < left <= QUIET_MS_MAX → 真静默期，挂起标记等裁决；
    //   left > QUIET_MS_MAX → 时钟回拨把 quietUntil 推到了遥远未来，属不可信时间戳，
    //     fail-open 正常 reload（与 elapsed.js 口径一致），避免永久冻结。
    const left = Number(quietUntil) - Date.now();
    if (!Number.isFinite(left)) {                  // 非有限值同样按已过期处理
      if (reloadTimer) clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => { runReload(filename).catch(() => {}); }, 500);
      return;
    }
    if (left > 0 && left <= QUIET_MS_MAX) {
      // 静默期不立刻重扫（防余波级联），但也不再无声丢弃：挂起标记，
      // 由 quietTimer 在静默期满后用指纹裁决（见上方 2026-11-19 注释）。
      quietDirty = true;
      // 兜底：若上一次的裁决 timer 已被消费，这里重新排一个，保证 quietDirty
      // 一定会被裁决（回拨恢复后不再有"永远没人裁决"的挂起事件）。
      armQuietTimer(left + 50);
      log(`[skill] 静默期收到变更事件，稍后核实：${filename || ''}`);
      return;
    }
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => { runReload(filename).catch(() => {}); }, 500);
  };

  for (const root of roots) {
    try {
      watchers.push(fs.watch(root, { recursive: true }, (_e, filename) => scheduleReload(filename)));
    } catch (error) {
      log(`[skill] 无法监听 ${root}：${error?.message ?? error}`);
    }
  }
  log(`[skill] 热重载已启用（监听 ${roots.map((r) => path.basename(r)).join(' + ')}）`);
  return {
    close: () => {
      // r92：pending 的防抖定时器也必须清。原实现只关 fs.watch 句柄 ——
      // close 时若有一个 500ms 后待触发的 reloadTimer，它仍会跑完一整轮
      // loadPlugins + onReload（reloadSkills 每次重建 watcher 都会 close 旧的，
      // 于是一次文件变更最多触发 3 轮全量加载：旧 timer 一发 + runReload 一发
      // + 新 watcher 若再收到事件）。
      if (reloadTimer) { clearTimeout(reloadTimer); reloadTimer = null; }
      if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; }
      for (const w of watchers) { try { w.close(); } catch { /* ignore */ } }
    }
  };
}

/** 卸载一个 Skill（含工具回收）。 */
export function unloadSkill(id, context = {}) {
  return skillManager.unregister(id, context);
}

// ── 内部工具：给测试/排障用 ──
export const SKILL_DIRS = { skills: SKILLS_DIR, plugins: PLUGINS_DIR };
export { skillErrorText };
