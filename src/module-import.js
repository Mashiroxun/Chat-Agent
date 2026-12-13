// 本地导入：把用户拖进来 / 选中的 zip 包或文件夹装进 skills/ 或 plugins/。
//
// 与市场安装（src/market.js）的区别：那个走网络下载，这个走本机路径或前端上传的
// 字节。**安全边界与市场安装同等严格** —— 两者最终都是"往会被 require() 的目录里
// 写可执行 JS"，所以路径穿越、可执行后缀、zip 炸弹这些检查一处都不能少。
//
// 目录名冲突一律递增（_1/_2）而不覆盖：正在运行的插件目录被覆盖写一半，
// 热重载会加载出半截代码；而且覆盖会静默吞掉用户自己改过的文件。
import fs from 'node:fs';
import path from 'node:path';
import { SKILLS_DIR, PLUGINS_DIR } from './plugin-loader.js';
import { unzipToModuleDir, parseZip } from './zip-install.js';

const BANNED_EXT = /\.(exe|dll|bat|cmd|com|msi|scr|ps1|vbs|sh|lnk)$/i;
const SKIP_DIR = new Set(['node_modules', '.git', '.svn', '__pycache__', '.DS_Store']);
const MAX_FILES = 300;
const MAX_TOTAL = 64 * 1024 * 1024;

/** 目录名合法化：只留 [a-zA-Z0-9._-]，空结果回退 fallback。 */
function safeDirName(name, fallback = 'module') {
  const base = String(name || '').replace(/\\/g, '/').split('/').filter(Boolean).pop() || '';
  const cleaned = base.replace(/\.(zip|ZIP)$/, '').replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^[.-]+/, '');
  if (!cleaned || !/^[a-zA-Z0-9]/.test(cleaned)) return fallback;
  return cleaned.slice(0, 64);
}

/** 目标目录未占用时才用原名，否则递增 _1/_2… */
// 2026-11-25 修（P2）：旧实现循环最后一次（n=100）把 finalName 写成 `${name}_100`
// 后直接退出、没再检查它是否已占用 —— 同名导入 101+ 次会覆盖已有目录（正是文件头
// 明令禁止的"覆盖正在运行的插件目录"）。改为：每次生成候选后都验证，耗尽时继续
// 往后找（不再有人为上限），保证永不返回已存在的目录名。
function allocateDir(baseDir, name) {
  let finalName = name;
  for (let n = 1; fs.existsSync(path.join(baseDir, finalName)); n++) {
    finalName = `${name}_${n}`;
  }
  return finalName;
}

/**
 * 按内容判断该装到哪一页：plugin.json → 插件，skill.json → 技能。
 * 认不出来才用 kindHint（用户当前所在页）。
 *
 * 为什么要"内容优先"：从市场/别人手里拿到的包，名字和放置位置都不保证对得上；
 * 装错页的代价是"条目在另一页出现、这一页刷新半天没有"，比按内容归档难排查得多。
 */
function detectKind(names, kindHint) {
  const has = (n) => names.some((x) => x === n || x.endsWith('/' + n));
  if (has('plugin.json')) return 'plugin';
  if (has('skill.json')) return 'skill';
  return kindHint === 'plugin' ? 'plugin' : 'skill';
}

const dirOf = (kind) => (kind === 'plugin' ? PLUGINS_DIR : SKILLS_DIR);

/**
 * 导入一个 zip 包。
 * @param {Buffer} buffer
 * @param {{ kind?: string, preferId?: string }} o
 * @returns {Promise<{ kind, id, dir, files }>}
 */
export async function importZip(buffer, { kind = 'skill', preferId = '' } = {}) {
  // 2026-10-07：这里原先调 parseZip（**不**做体积/数量校验），注释却写着
  // "内含路径穿越/后缀/数量/体积校验" —— 注释是错的：体积与数量上限当时只在
  // validateZipStructure 里，而本地导入路径不经过它 →任意体积的 zip
  // 会先被完整解压进内存。现在 parseZip 内部已下沉这些限制（边解析边限额），
  // 注释才成立。注意下面 unzipToModuleDir 会再解一次，这是既有行为，
  // 因为它要的是"落地"而不是"探测"。
  const limits = { maxFiles: MAX_FILES, maxTotal: MAX_TOTAL };
  const entries = parseZip(buffer, limits);
  const detected = detectKind(entries.map((e) => e.name), kind);
  const baseDir = dirOf(detected);
  fs.mkdirSync(baseDir, { recursive: true });
  const id = await unzipToModuleDir(buffer, { root: path.dirname(baseDir), type: detected, preferId, limits });
  return { kind: detected, id, dir: path.join(baseDir, id), files: entries.length };
}

/**
 * 导入本机的一个目录（整包）或单个文件（包一层目录）。
 * @param {string} src
 * @param {{ kind?: string }} o
 */
export function importPath(src, { kind = 'skill' } = {}) {
  if (!src || typeof src !== 'string') throw new Error('缺少路径');
  // 2026-11-28 修（P2）：HTTP 传入的路径不能是 UNC（\\attacker\share）或设备路径
  //   （\\.\、\\?\）—— Windows 上会发起 SMB 连接（NTLM 凭据泄露）并可能卡死主进程。
  //   盘符根（C:\）也不接受：目录遍历代价不可控。
  const rawPath = String(src).trim();
  if (/^[\\/]{2}/.test(rawPath) || /^[A-Za-z]:[\\/]?$/.test(rawPath)) {
    throw new Error('不支持网络共享、设备或盘符根路径，请选择具体的插件文件夹');
  }
  const abs = path.resolve(rawPath);
  if (path.parse(abs).root === abs) {
    throw new Error('不支持网络共享、设备或盘符根路径，请选择具体的插件文件夹');
  }
  const stat = fs.statSync(abs);            // 不存在/无权限 → 抛错，由路由转成 400

  if (stat.isFile() && /\.zip$/i.test(abs)) {
    if (stat.size > MAX_TOTAL) throw new Error(`zip 文件过大（${stat.size} > ${MAX_TOTAL}）`);
    return importZip(fs.readFileSync(abs), { kind, preferId: safeDirName(abs, '') });
  }

  // 单文件（skill.json / index.js …）：包一层以文件名命名的目录，
  // 否则装进去就是散落在 skills/ 根目录里的孤儿文件，永远不会被扫描到。
  if (stat.isFile()) {
    if (path.basename(abs).toLowerCase() === '.forge-origin.json') {
      throw new Error('不能单独导入 .forge-origin.json（安装来源标记只能由安装器写）');
    }
    if (BANNED_EXT.test(abs)) throw new Error(`不支持的文件类型：${path.basename(abs)}`);
    const detected = detectKind([path.basename(abs)], kind);
    const baseDir = dirOf(detected);
    fs.mkdirSync(baseDir, { recursive: true });
    const id = allocateDir(baseDir, safeDirName(abs, 'module'));
    const target = path.join(baseDir, id);
    fs.mkdirSync(target, { recursive: true });
    fs.copyFileSync(abs, path.join(target, path.basename(abs)));
    return { kind: detected, id, dir: target, files: 1 };
  }

  // 目录：先整棵扫一遍（順便校验），再复制
  const collected = [];
  // 2026-11-28 修（P2）：遍历本身也要有上限 —— 旧实现先把整棵树收完才检查
  //   MAX_FILES，指向一个巨大/缓慢的目录会先卡死/OOM 主进程。这里对“访问过的
  //   条目数”和“深度”同时设限，超了立刻中止。
  let visited = 0;
  const MAX_VISIT = 5000;
  const MAX_DEPTH = 16;
  const walk = (dir, rel, depth = 0) => {
    if (depth > MAX_DEPTH) throw new Error(`目录层级过深（>${MAX_DEPTH}），拒绝导入`);
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      visited += 1;
      if (visited > MAX_VISIT) throw new Error(`目录条目过多（>${MAX_VISIT}），拒绝导入`);
      if (SKIP_DIR.has(ent.name)) continue;
      // 来源标记只能由安装器写；本地目录导入不能把它带进来冒充 forge/市场安装。
      if (ent.name.toLowerCase() === '.forge-origin.json') continue;
      const relPath = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) { walk(path.join(dir, ent.name), relPath, depth + 1); continue; }
      if (BANNED_EXT.test(ent.name)) throw new Error(`包含禁止的文件类型：${relPath}`);
      const st = fs.statSync(path.join(dir, ent.name));
      collected.push({ abs: path.join(dir, ent.name), rel: relPath, size: st.size });
      // 文件数一旦超限就没必要继续扫了（也为超长目录树兜底）
      if (collected.length > MAX_FILES) throw new Error(`文件数量过多（>${MAX_FILES}）`);
    }
  };
  walk(abs, '');
  if (!collected.length) throw new Error('这个文件夹是空的');
  if (collected.length > MAX_FILES) throw new Error(`文件数量过多（${collected.length} > ${MAX_FILES}）`);
  const total = collected.reduce((s, f) => s + f.size, 0);
  if (total > MAX_TOTAL) throw new Error('文件总大小超过 64MB');

  // 2026-12-06（P3）：目录导入只接受带清单的模块，避免把任意本地目录
  // （例如 data/、用户配置目录）整棵复制进 skills/ 再被发布接口带走。
  // 单文件导入仍保留原有语义（调用方明确选中的文件）。
  const hasManifest = collected.some((f) => {
    const base = f.rel.split('/').pop().toLowerCase();
    return base === 'plugin.json' || base === 'skill.json';
  });
  if (!hasManifest) {
    throw new Error('文件夹导入只接受包含 plugin.json / skill.json 的模块目录');
  }

  const detected = detectKind(collected.map((f) => f.rel), kind);
  const baseDir = dirOf(detected);
  fs.mkdirSync(baseDir, { recursive: true });

  // ── 以清单为锚点定位模块根（与 zip-install.js 同口径，2026-10-16）──
  // 用户可能选的是**父文件夹**（里面才是一个或多个模块目录），整棵复制会把
  // 模块套进一层子目录 → loader 在模块根找不到 plugin.json/skill.json
  // → 报"缺少 skill.json / plugin.json"。这里取最浅的清单所在目录为模块根，
  // 剥掉它上面的层级、丢掉根外的杂物（README/LICENSE 之类）。
  const want = detected === 'plugin' ? 'plugin.json' : 'skill.json';
  let best = null;
  for (const f of collected) {
    const base = f.rel.split('/').pop();
    if (base !== want) continue;
    const depth = f.rel.split('/').length - 1;
    if (!best || depth < best.depth) best = { f, depth };
  }
  let prefix = '';
  let nameHint = '';
  if (best && best.depth > 0) {
    prefix = best.f.rel.split('/').slice(0, best.depth).join('/') + '/';
    nameHint = best.f.rel.split('/')[best.depth - 1] || '';
  }
  const keep = prefix ? collected.filter((f) => f.rel.startsWith(prefix)) : collected;
  if (!keep.length) throw new Error('这个文件夹里没有可安装的模块文件');

  const id = allocateDir(baseDir, safeDirName(nameHint || path.basename(abs), 'module'));
  const target = path.join(baseDir, id);
  for (const f of keep) {
    const rel = f.rel.slice(prefix.length);
    const dest = path.join(target, ...rel.split('/'));
    // 二次防线：解析后必须仍在 target 内（符号链接 / 奇怪文件名也挡在这）
    const relCheck = path.relative(target, dest);
    // 2026-12-11 修（DB-5）：与 zip-install.js:143-147 同口径 —— `startsWith('..')`
    // 把合法文件名 `..config.js` 也当成路径穿越（path.relative 返回 '..config.js'）。
    // 正确判据是恰好等于 '..' 或以 '../' / '..\\' 开头，再叠加绝对路径判定。
    if (relCheck === '..' || relCheck.startsWith('../') || relCheck.startsWith('..\\') || path.isAbsolute(relCheck)) {
      throw new Error(`包含非法路径：${f.rel}`);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(f.abs, dest);
  }
  return { kind: detected, id, dir: target, files: keep.length };
}

/**
 * 批量导入：一个失败不影响其它（返回 errors 逐个说明原因）。
 * @param {{ paths?: string[], zipBase64?: string, zipName?: string, kind?: string }} body
 * @returns {Promise<{ installed: Array, errors: Array }>}
 */
export async function importModules({ paths = [], zipBase64 = '', zipName = '', kind = 'skill' } = {}) {
  const installed = [];
  const errors = [];
  for (const p of paths) {
    try {
      const r = await importPath(p, { kind });
      installed.push(r);
    } catch (e) {
      errors.push({ source: path.basename(String(p)), error: String(e?.message ?? e) });
    }
  }
  if (zipBase64) {
    try {
      const buffer = Buffer.from(String(zipBase64), 'base64');
      if (!buffer.length) throw new Error('内容为空');
      const r = await importZip(buffer, { kind, preferId: safeDirName(zipName, '') });
      installed.push(r);
    } catch (e) {
      errors.push({ source: zipName || '上传的包', error: String(e?.message ?? e) });
    }
  }
  return { installed, errors };
}
