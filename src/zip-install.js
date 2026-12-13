// zip 解压安装：把市场下载的安装包安全地落到 skills/ 或 plugins/ 目录。
//
// 独立成模块的原因：这段是"往磁盘写可执行 JS"的入口，安全边界必须集中、可单测。
// 与 server/community_app.py 的 validate_zip 规则对齐（那里上传时校验一次，
// 这里安装前再校验一次 —— 不信任任何传输环节）。
import fs from 'node:fs';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { SKILL_API_VERSION } from './skills/manifest.js';
import { getConfig } from './config.js';

// r92：与 module-import.js 的黑名单对齐（原先漏 com/msi/scr/lnk 四种可执行
// 后缀 —— 不构成逃逸，落地层有 relCheck，但两条安装路径的口径应该一致）。
const BANNED_EXT = /\.(exe|dll|bat|cmd|com|msi|scr|ps1|vbs|sh|lnk)$/i;
const MAX_FILES = 100;
const MAX_TOTAL = 32 * 1024 * 1024;

/**
 * 结构校验（抛错 = 拒绝安装）：
 *   · zip 中央目录里的每个条目：禁绝对路径/..、禁可执行后缀
 *   · 文件数与解压总量上限（zip 炸弹防护）
 * 返回 [{ name, data }]（仅文件条目，目录跳过）。
 */
export function validateZipStructure(buffer, limits = {}) {
  const maxFiles = Number(limits.maxFiles) || MAX_FILES;
  const maxTotal = Number(limits.maxTotal) || MAX_TOTAL;
  const entries = parseZip(buffer, { maxFiles, maxTotal });
  if (entries.length > maxFiles) throw new Error(`文件数量过多（${entries.length} > ${maxFiles}）`);
  let total = 0;
  for (const e of entries) total += e.data.length;
  if (total > maxTotal) throw new Error(`解压后总大小超过 ${(maxTotal / 1048576).toFixed(0)}MB`);
  return entries;
}

/**
 * 兼容性预检（2026-10-19）：在落地**之前**把"装完才发现不能用"的三类高频问题拦下。
 *
 * 为什么做在这里：结构校验只保证"不炸机、不穿越"，用户视角的黑盒问题要等
 * 热重载加载失败后去模块页看红字才知道 —— 市场页那一刻还弹着"已安装"绿字。
 * 三类问题在市场包里最常见（都是作者侧的低级失误，却是用户侧的完整死局）：
 *   ① 清单 JSON 坏了（BOM / 少个逗号）—— loader 会报，但那时磁盘已经落下垃圾目录
 *   ② apiVersion 比本机新 —— 唯一的"真兼容性"硬伤，只能升级应用解决
 *   ③ 清单声明的入口文件不在包里 —— 作者漏打包，装 100 遍也不会好
 * 拦成抛错（market.js installByCode → toast；module-import → errors 数组），
 * 磁盘不留残骸，报错一眼能看懂。
 *
 * 口径与 plugin-loader 的 readManifest / normalizeManifest 同源：
 *   · BOM 容错：Windows 记事本/PowerShell 写出的清单常带 \uFEFF，JSON.parse 直接炸
 *   · apiVersion 缺失/非法按 SKILL_API_VERSION 兜底（normalizeManifest 同款宽容）
 *   · entry 缺省 = index.js
 * @param {Buffer} manifestData 清单文件的原始字节
 * @param {Set<string>} keptRel 模块根下的相对路径集合（'/' 分隔）
 * @returns {{ id: string }} 解析出的清单（id 供调用方日志用）
 */
function precheckManifest(manifestData, keptRel) {
  let text = manifestData.toString('utf8');
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`安装包的清单（plugin.json / skill.json）不是有效 JSON：${e.message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('安装包的清单内容异常（顶层必须是 JSON 对象）');
  }
  const apiVer = Number(raw.apiVersion) || SKILL_API_VERSION;
  if (apiVer > SKILL_API_VERSION) {
    throw new Error(`版本不兼容：该扩展要求 API v${apiVer}，本机支持到 v${SKILL_API_VERSION}`
      + '（需要升级 QQ Agent 后才能安装这个包）');
  }
  const id = String(raw.id ?? '').trim();
  if (id && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id)) {
    throw new Error(`清单 id 非法："${id.slice(0, 64)}"（只允许字母数字与 . _ -，以字母或数字开头）`);
  }
  // entry 路径校验：与 loader 同口径（相对路径、锁死在模块目录内），
  // 但这里是"落包前"，能在解压前就告诉作者"你漏打包了入口文件"。
  const entryRel = String(raw.entry || 'index.js').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!entryRel || entryRel.startsWith('/') || entryRel.split('/').includes('..') || /^[a-zA-Z]:/.test(entryRel)) {
    throw new Error(`清单 entry 路径非法：${String(raw.entry).slice(0, 80)}`);
  }
  if (!keptRel.has(entryRel)) {
    throw new Error(`不完整的安装包：清单声明入口为 ${entryRel}，但包里没有这个文件`
      + '（作者漏打包了入口 —— 这个包装多少遍都不会好，建议联系作者重新发布）');
  }
  return { id };
}

/** 读取随包内置模块的目录名集合（用于阻止导入包覆盖内置模块）。 */
function readBuiltinDirs(root) {
  const out = new Set();
  try {
    const j = JSON.parse(fs.readFileSync(path.join(root, 'builtin-modules.json'), 'utf8'));
    for (const m of (Array.isArray(j?.modules) ? j.modules : [])) {
      const dir = String(m?.dir || m?.id || '').trim();
      if (dir) out.add(dir);
    }
  } catch { /* 没有基线文件：不做额外限制 */ }
  return out;
}

/**
 * 读一个已安装模块目录的清单 id（找不到/坏 JSON 返回空串）。
 * 用于"重装同一插件 = 升级覆盖"的判定：清单 id 比目录名可靠（市场包和
 * 用户手工改过的目录名经常不一致）。
 */
function readInstalledModuleId(dir) {
  for (const name of ['plugin.json', 'skill.json']) {
    try {
      let text = fs.readFileSync(path.join(dir, name), 'utf8');
      if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
      const raw = JSON.parse(text);
      const id = String(raw?.id ?? '').trim();
      if (id) return id;
    } catch { /* 换下一个清单名 */ }
  }
  return '';
}

/** 在 baseDir 下按清单 id 找已安装目录（返回绝对路径或空串）。 */
function findInstalledDirById(baseDir, id) {
  const want = String(id || '').trim();
  if (!want) return '';
  let ents;
  try { ents = fs.readdirSync(baseDir, { withFileTypes: true }); } catch { return ''; }
  for (const ent of ents) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
    const full = path.join(baseDir, ent.name);
    if (readInstalledModuleId(full) === want) return full;
  }
  return '';
}

/** 把 kept 里的条目写进 target（含路径穿越二次校验）。 */
function writeEntries(target, kept) {
  for (const item of kept) {
    // 2026-12-06： forge 来源标记必须由安装器落盘后写，不能从导入包里带进来。
    // 否则本地 zip 伪造 .forge-origin.json 就能拿到"市场插件"的完整宿主上下文。
    if (path.basename(item.rel).toLowerCase() === '.forge-origin.json') continue;
    // 二次防线：拼接结果必须仍在 target 内（解析后 path.relative 检查）
    const dest = path.join(target, ...item.rel.split('/'));
    const relCheck = path.relative(target, dest);
    // 2026-11-25 修（P3）：`startsWith('..')` 把合法文件名 `..foo.js`、`..config`
    // 也当成路径穿越（path.relative 返回 '..foo.js'，以 '..' 开头）。正确判据是
    // 恰好等于 '..' 或以 '../' 开头（Windows 上分隔符也会被 path.relative 规范化）。
    if (relCheck === '..' || relCheck.startsWith('../') || relCheck.startsWith('..\\') || path.isAbsolute(relCheck)) {
      throw new Error(`安装包包含非法路径：${item.rel}`);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, item.data);
  }
}

/** 清空目录内容但保留目录本身（Windows 上避免改名被 watch 句柄挡住）。 */
function clearDirContents(dir) {
  for (const ent of fs.readdirSync(dir)) {
    fs.rmSync(path.join(dir, ent), { recursive: true, force: true });
  }
}

/**
 * 解压安装到 <root>/skills/ 或 <root>/plugins/ 下的一个目录。
 *
 * 目录名规则：
 *   · 以**清单文件为锚点**定位模块根：zip 里找到 plugin.json/skill.json 的
 *     那条路径，其所在目录才是真正的模块根 —— 它上面的所有层级
 *     （发布者多套的文件夹、GitHub 的 repo-main/ 包装层）全部剥掉
 *   · 找不到清单时回退：所有条目共享同一个第一段则剥掉它，否则用 preferId
 *   · 与本地已有目录冲突 → 自动 _1/_2（重装场景：同 id 覆盖会丢用户改动，
 *     而且插件热重载正在 watch 旧目录，覆盖写一半会加载出半截代码）
 *
 * ⚠️ 2026-10-16 修「下载的插件嵌套文件夹导致缺少文件」：旧实现只剥**一层**
 *    统一根目录。双层包装（如 GitHub 下载的 `repo-main/插件名/index.js`、
 *    发布者把整个项目文件夹又套了一层）解压后清单落在
 *    `<模块目录>/<内层文件夹>/plugin.json`，而 loader 的 readManifest 只在
 *    模块根找 plugin.json/skill.json → 报"缺少 skill.json / plugin.json"。
 *    改为按清单深度剥层：嵌套多深剥多深，模块根永远等于清单所在目录。
 *
 * @returns {Promise<string>} 实际落地的目录名
 */
export async function unzipToModuleDir(buffer, { root, type, preferId = '', limits = {} }) {
  const entries = validateZipStructure(buffer, limits);
  if (!entries.length) throw new Error('安装包是空的');
  const baseDir = path.join(root, type === 'plugin' ? 'plugins' : 'skills');

  // ── 定位模块根：清单文件（plugin.json / skill.json）所在目录 ──
  // 优先当前 type 对应的清单，找不到再认另一种（装错页的包也能正确归位）。
  // 取**最浅**的那个：包内子目录（示例/demo）里的同名清单不配当模块根。
  const manifestNames = type === 'plugin'
    ? ['plugin.json', 'skill.json']
    : ['skill.json', 'plugin.json'];
  let manifestDepth = -1;      // 清单所在目录的路径段数（0 = 就在包根）
  let manifestDirName = '';    // 清单所在目录名（模块根名）
  for (const want of manifestNames) {
    let best = null;
    for (const e of entries) {
      if (e.name !== want && !e.name.endsWith('/' + want)) continue;
      const depth = e.name.split('/').length - 1;
      if (!best || depth < best.depth) best = { e, depth };
    }
    if (best) {
      const segs = best.e.name.split('/');
      manifestDepth = best.depth;
      manifestDirName = segs.length >= 2 ? segs[segs.length - 2] : '';
      break;
    }
  }

  // ── 组装要落地的条目（模块根前缀剥离 + 根外条目过滤）──
  // 模块根前缀：清单所在目录的路径前缀（清单深度 0 时为空串 = 就在包根）。
  // 不在模块根下的条目（仓库根的 README/LICENSE/.gitignore 这类包装层杂物）
  // 直接丢弃 —— 留着反而会在模块目录里堆一层没有的嵌套。
  let dirName = manifestDirName || '';   // 有清单时用清单所在目录名（嵌套多深都是它）
  let manifestId = '';                   // 清单 id：重装/升级时用它找回同一模块的旧目录
  let kept = [];   // [{ rel, data }]
  if (manifestDepth >= 0) {
    // 2026-11-26 修（P2）：原来用 `entries.find(…)` 按 **zip 条目顺序** 挑清单，
    // 而上面定 manifestDepth 时是按 manifestNames 的**优先级**挑的 —— 同一函数
    // 两跳口径不一致。双清单包（同时带 plugin.json 与 skill.json）里，预检校验的
    // 可能不是实际当模块根的那一份。改为与上面同一优先级：先按 manifestNames
    // 外层循环，再在该清单名下找最浅的那个。
    let hit = null;
    for (const want of manifestNames) {
      hit = entries.find((e) => {
        if (e.name !== want && !e.name.endsWith('/' + want)) return false;
        return e.name.split('/').length - 1 === manifestDepth;
      });
      if (hit) break;
    }
    const segs = hit ? hit.name.split('/') : [];
    const prefix = manifestDepth > 0 ? segs.slice(0, manifestDepth).join('/') + '/' : '';
    for (const e of entries) {
      if (prefix && !e.name.startsWith(prefix)) continue;      // 模块根之外 → 丢
      const rel = e.name.slice(prefix.length);
      if (rel) kept.push({ rel, data: e.data });
    }
    if (!kept.length) throw new Error('安装包结构异常（模块根目录下没有文件）');
    // ── 兼容性预检（落地前拦，见 precheckManifest 头注释）──
    manifestId = precheckManifest(hit.data, new Set(kept.map((k) => k.rel))).id;
  } else {
    // 没有清单 = 不是完整的可安装扩展（2026-10-19 起直接拒绝，不再落地）。
    // 旧行为是"剥统一根目录照装"，落地后 loader 报"缺少 skill.json / plugin.json"
    // —— 报错没错，但磁盘已落下垃圾目录，而市场页/导入页此刻只显示成功。
    // fail-fast 让用户在安装动作当场拿到明确原因。
    throw new Error('安装包里没有 plugin.json / skill.json —— 不是完整的可安装扩展'
      + '（请确认下载的是模块包，而不是整个仓库或文档压缩包）');
  }
  if (!dirName) dirName = preferId || 'module';
  // r92：不合法时一律回退 'module'。原实现回退 preferId —— 而 !strip 时
  // dirName 本来就是 preferId（刚被判定不合法），等于没回退；strip 时也会
  // 把未校验的 preferId 放进路径拼接。market.js 的 installByCode 现在也校验
  // id，这里是第二道防线。
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(dirName)) dirName = 'module';
  // ── 重装即升级：清单 id 与已安装目录相同 → 原地替换，不再堆 foo_1 ──
  // ⚠️ 2026-11-22 修（P1-19）：旧实现只看目录名是否已存在，然后一路 `_1/_2`。
  //   用户装过 foo 再装 foo（市场更新/重新导入），旧目录永远不会被替换，
  //   加载器又按 id 冲突保留旧版本 —— "装成功了但版本没变"就是这条造成的。
  // 用清单 id 找回旧目录；替换前先整目录备份，失败恢复，避免半截安装。
  //
  // 2026-11-23 补：**内置模块绝不走这条覆盖路径**。导入包若自称 id=sticker，
  //   旧逻辑会原地替换内置表情插件，随后基线指纹不匹配、信任闸拒绝加载，
  //   用户看到"装完插件坏了"。内置模块升级只能用模块页的「升级扩展」。
  const builtinDirs = readBuiltinDirs(root);
  if ((manifestId && builtinDirs.has(manifestId)) || builtinDirs.has(dirName)) {
    throw new Error(`「${manifestId || dirName}」是随包内置模块，导入包不能覆盖它；`
      + '如需升级内置模块，请到模块页使用「升级扩展」。');
  }
  // 2026-11-28 修（P1）：已信任的扩展也不能被导入包原地覆盖 —— 信任是按目录名
  //   记录的，覆盖内容后会跳过高危代码扫描（trustedPlugins 直接 ok），等于让
  //   攻击者借一个已信任目录执行任意代码。要更新请先取消信任或换 id 新装。
  const trustedDirs = new Set((getConfig().trustedPlugins || []).map(String));
  const existingTrusted = manifestId ? findInstalledDirById(baseDir, manifestId) : '';
  if (existingTrusted && trustedDirs.has(path.basename(existingTrusted))) {
    throw new Error(`「${path.basename(existingTrusted)}」是已信任的扩展，导入包不能原地覆盖；`
      + '请先在扩展列表取消信任，或用不同的插件 id 新装。');
  }
  const upgradeTarget = manifestId ? findInstalledDirById(baseDir, manifestId) : '';
  if (upgradeTarget) {
    const backup = path.join(baseDir, `.${path.basename(upgradeTarget)}.backup-${process.pid}-${Date.now().toString(36)}`);
    try {
      fs.cpSync(upgradeTarget, backup, { recursive: true });
    } catch (error) {
      throw new Error(`升级前备份旧版本失败，已中止安装（旧版本未改动）：${error?.message ?? error}`);
    }
    try {
      clearDirContents(upgradeTarget);
      writeEntries(upgradeTarget, kept);
      try {
        fs.rmSync(backup, { recursive: true, force: true });
      } catch (cleanupError) {
        // 2026-11-26 修（P2）：旧实现完全吞掉这里的失败。备份是旧版本的完整
        // 拷贝（含清单和入口），留在模块根下会被 plugin-loader 当正式模块加载 ——
        // 加载侧现在已跳过 '.' 开头的目录，但残留不能静默：至少让用户知道有
        // 一份旧代码留在磁盘上，且可能在下次重启前继续占着空间/触发文件监听。
        console.warn(`[zip-install] 升级已完成，但旧版本备份目录清理失败（${cleanupError?.message ?? cleanupError}）：`
          + `${backup}。它不会被自动加载，可在关闭应用后手动删除。`);
      }
      return path.basename(upgradeTarget);
    } catch (error) {
      // 恢复旧版本：先清掉半截新内容，再把备份拷回去。
      try { clearDirContents(upgradeTarget); } catch { /* ignore */ }
      try { fs.cpSync(backup, upgradeTarget, { recursive: true }); } catch { /* 恢复失败时保留备份目录供手工处理 */ }
      throw new Error(`升级安装失败，已恢复旧版本：${error?.message ?? error}`);
    }
  }

  // 冲突递增
  let finalName = dirName;
  for (let n = 1; n <= 100; n++) {
    if (!fs.existsSync(path.join(baseDir, finalName))) break;
    finalName = `${dirName}_${n}`;
  }
  // 2026-11-24 修（第五轮 P3）：递增耗尽后原先不再检测存在性，第 101 次安装直接写进
  //   已存在的 dirName_100 —— writeEntries 只写不清，新旧插件文件混合，热重载加载
  //   出错版/半截代码。改为明确拒装。
  if (fs.existsSync(path.join(baseDir, finalName))) {
    throw new Error(`目录名冲突过多：${dirName} 与 ${dirName}_1.._100 均已存在，拒绝安装（请手动清理插件目录下的同名目录后重试）`);
  }
  const target = path.join(baseDir, finalName);
  fs.mkdirSync(target, { recursive: true });

  // 2026-11-17 修（H12）：落地中途失败（畸形包里同一路径既作文件又作目录 →
  // EISDIR，或磁盘满）原先直接抛出，留下半截插件目录，被 watchPlugins 扫到变成
  // 误导性的加载错误。与 bundle.js 的 inspectBundle 失败回滚口径一致：整体清理。
  try {
    writeEntries(target, kept);
  } catch (error) {
    try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* ignore */ }
    throw error;
  }
  return finalName;
}

/** 极简 zip 读取器：中央目录定位 + 解压全部文件条目。不支持的特性直接抛错。
 *  导出给本地导入（src/module-import.js）复用 —— 那里要在解压**之前**先看一眼
 *  包里有没有 plugin.json/skill.json，才能决定装进哪一页。 */
export function parseZip(buffer, limits = {}) {
  // 2026-10-22：限额可覆盖。默认值仍是"单个扩展包"的尺度（100 文件 / 32MB）；
  // 「打包带走」那种整包（模块 + 存档，上千文件）要传更大的值。
  // 调用方不给就还是既有行为 —— 不能因为加了参数就把安装链的防线放松。
  const maxFiles = Number(limits.maxFiles) || MAX_FILES;
  const maxTotal = Number(limits.maxTotal) || MAX_TOTAL;
  const sig = (off) => buffer.readUInt32LE(off);
  // 定位 EOCD（22 字节，从尾部向前扫，允许有注释）
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 65536); i--) {
    if (sig(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 zip 文件');
  const count = buffer.readUInt16LE(eocd + 10);
  let ptr = buffer.readUInt32LE(eocd + 16);

  const out = [];
  // ⚠️ 边解析边限额（2026-10-07 修）。原实现是"先把全部条目解压进内存，
  //   之后才在 validateZipStructure 里检查总量" —— 那时峰值内存已经等于
  //   声明的解压后体积，正是 zip bomb 想达到的效果（实测 150×1MB 的包
  //   parseZip 成功返回、150MB 全部驻留，之后才被拒绝）。
  //   更严重的是 module-import.js 调的是 parseZip 而非 validateZipStructure，
  //   那条路径**完全绕过**上限。现在限制下沉进 parseZip，所有调用方自动受约束。
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (out.length >= maxFiles) throw new Error(`文件数量过多（超过 ${maxFiles}）`);
    if (sig(ptr) !== 0x02014b50) throw new Error('zip 中央目录损坏');
    const method = buffer.readUInt16LE(ptr + 10);
    const compSize = buffer.readUInt32LE(ptr + 20);
    const uncompSize = buffer.readUInt32LE(ptr + 24);   // 声明的解压后大小
    const nameLen = buffer.readUInt16LE(ptr + 28);
    const extraLen = buffer.readUInt16LE(ptr + 30);
    const commentLen = buffer.readUInt16LE(ptr + 32);
    const localOff = buffer.readUInt32LE(ptr + 42);
    // 2026-11-26 积压修复（P3）：通用标志位 bit 11（0x800）表示文件名是 UTF-8。
    // 原实现无条件按 UTF-8 解 —— Windows 上用系统工具/旧版打包器生成的中文名
    // zip 通常不带这个标志，名字是 GBK，解出来乱码，manifest 里的引用就对不上。
    // 与 check-package.mjs 的 GBK 名还原口径保持一致。
    const flags = buffer.readUInt16LE(ptr + 8);
    const nameBytes = buffer.subarray(ptr + 46, ptr + 46 + nameLen);
    let name;
    if (flags & 0x800) {
      name = nameBytes.toString('utf8');
    } else {
      try { name = new TextDecoder('gbk').decode(nameBytes); }
      catch { name = nameBytes.toString('utf8'); }   // 运行时不支持 gbk 时退回原行为
    }

    // 目录条目（以 / 结尾）跳过
    if (!name.endsWith('/')) {
      // 先按**声明值**预检：不用 inflate 就能拒绝超限条目，避免"先解压再拒绝"
      if (uncompSize > maxTotal) {
        throw new Error(`安装包体积异常：单个文件声明解压后 ${(uncompSize / 1048576).toFixed(1)}MB，超过 ${(maxTotal / 1048576).toFixed(0)}MB 上限（${name}）`);
      }
      // 本地头：定位到实际数据
      if (sig(localOff) !== 0x04034b50) throw new Error('zip 本地头损坏');
      const lNameLen = buffer.readUInt16LE(localOff + 26);
      const lExtraLen = buffer.readUInt16LE(localOff + 28);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      const raw = buffer.subarray(dataStart, dataStart + compSize);
      let data;
      if (method === 0) data = Buffer.from(raw);
      // ⚠️ maxOutputLength 必须给（2026-10-07 补）：单条目声明的 uncompSize 是
      //   压缩包里自报的、可造假。实测：声明 1 字节、deflate 流实际膨胀到 1GB 时，
      //   不带此参数的 inflateRawSync 会先完整解压（峰值内存 = 实际膨胀体积），
      //   之后才在下面被 total 检查拒绝 —— 经典单文件 zip bomb。
      //   加了之后超出即抛，不会先吃满内存。
      else if (method === 8) data = inflateRawSync(raw, { maxOutputLength: maxTotal });
      else throw new Error(`不支持的压缩方式（method=${method}）：${name}`);
      total += data.length;
      if (total > maxTotal) {
        throw new Error(`解压后总大小超过 ${(maxTotal / 1048576).toFixed(0)}MB（已读到 ${(total / 1048576).toFixed(1)}MB）`);
      }
      out.push({ name: name.replace(/\\/g, '/'), data });
    }
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  // 安全规则（与后端一致）
  for (const e of out) {
    const parts = e.name.split('/');
    // ⚠️ 补上盘符/UNC 形式（2026-10-07）：原先只拦 startsWith('/') 与 '..'，
    //   `C:/evil.js` 能通过解析层（实测确实返回了该条目）。
    //   落地层的 path.relative 二次防线能拦住它，所以不是真实逃逸，
    //   但第一层漏形态属于防御纵深不足 —— 与后端 validate_zip 规则对齐。
    if (e.name.startsWith('/') || /^[a-zA-Z]:/.test(e.name) || parts.includes('..')) {
      throw new Error(`安装包包含非法路径：${e.name}`);
    }
    if (BANNED_EXT.test(e.name)) throw new Error(`安装包包含禁止的文件类型：${e.name}`);
  }
  return out;
}
