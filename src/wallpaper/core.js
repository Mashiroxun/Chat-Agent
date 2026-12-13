// 控制台壁纸库（内置模块 src/wallpaper/core.js —— 2026-10-23 由「壁纸套件交接包」
// 内置化，原 plugins/wallpaper 插件）：扫描 Wallpaper Engine 的壁纸
// （Steam 创意工坊 + 本地 myprojects），给控制台「壁纸」页提供壁纸列表与文件定位。
//
// 架构角色与 media-download / voice-module 一致：本模块只提供**能力**
// （wallpaper.library / wallpaper.file），HTTP 暴露在 src/routes.js 的
// /api/wallpaper/* 以能力中介方式完成 —— 本模块不碰 HTTP，路由只做能力中介。
//
// 安全边界：wallpaper.file 只按 id 返回**本次扫描登记过**的绝对路径，
// 请求方传来的任何路径字符串都被忽略 —— 浏览器端永远拿不到"任意文件读取"。
//
// 类型策略（决定每张壁纸在控制台里怎么用）：
//   video  → 浏览器能直接播，作为动态背景（kind='video'，返回媒体文件本身）
//   scene  → Wallpaper Engine 专有格式（scene.pkg），浏览器渲染不了 → 只给 preview 静态图
//   web    → 本质是任意网页代码，嵌进控制台等于执行第三方脚本，绝不加载 → 只给 preview 静态图
//   image  → 静态图壁纸：优先用 preview，没有预览时回退原图
//   以上都尽量带 preview.jpg 当缩略图（没有就用页面占位样式）。

import fs from 'node:fs';
import path from 'node:path';

// N6 修（原为本文件内的本地实现，2026-11-19 提为共享模块 lib/paths.js，
// 供 theme.js 的主题跟随共用同一道 containment 闸 —— 见 paths.js 头注释）。
import { withinWindow } from '../elapsed.js';
import { spawn } from 'node:child_process';
import { DATA_DIR } from '../config.js';
import { atomicWriteText } from '../atomic-write.js';
// 2026-11-19 修（第五轮 P3）：safeJoinInside 从本文件提为共享模块（lib/paths.js）
// —— theme.js 的主题跟随此前没有同款校验（成对实现缺口），见 paths.js 头注释。
import { safeJoinInside } from './lib/paths.js';

let config = () => ({});
let log = () => {};

export function setup(api) {
  config = api.config;
  log = api.log || (() => {});
}

// 数据目录：与全站同一口径（config.js：QQ_AGENT_DATA_DIR > PROFILE 后缀 > app/data）。
// 内置化改造说明：插件期这里按 import.meta.url 自己反推（plugins/wallpaper 上两级
// 正好是 app/）；搬到 src/wallpaper/ 后反推结果相同，但那样会有两份 DATA_DIR 逻辑、
// 且绕不过 QQ_AGENT_PROFILE 的多实例后缀 —— 直接复用 config.js 那一份。

// ── 动态壁纸管线（lib/，移植自 zcode-beautify MIT）───────────────────────
// 模块只动态 import 一次并缓存：sceneimport 的任务表在模块里，反复
// ?t= 重导会把跑着的任务表丢掉。改 lib/ 下的文件需要重启 QQ Agent。
let dynLib = null;
async function loadDynLib() {
  if (!dynLib) {
    dynLib = await import('./lib/sceneimport.js');
  }
  return dynLib;
}

// ffmpeg 相关工具（deps 检测 + exec）：给「GIF 预览冻结」用，与导入管线分离
let ffLib = null;
async function loadFfLib() {
  if (!ffLib) {
    ffLib = {
      deps: await import('./lib/deps.js'),
      exec: await import('./lib/exec.js')
    };
  }
  return ffLib;
}

// ── GIF 预览冻结 ─────────────────────────────────────────────────────────
// WE 的动图预览（preview.gif）会同时出现在壁纸页网格缩略图、contain 模式
// 的整屏模糊背板、静态壁纸背景里 —— GIF 没有硬件解码，每帧都是 CPU 解码
// （模糊层还要整屏重栅格化），是滚动/切页卡顿的主源。扫描时用 ffmpeg 抽
// 首帧存成 JPG（按 gif mtime 失效，一次 ~75ms 永久缓存），之后所有「预览」
// 一律伺服静态帧；ffmpeg 缺失时静默退回动图。
const STATIC_ROOT = path.join(DATA_DIR, 'wallpaper-static');
async function staticPreviewOf(id, gifPath) {
  const out = path.join(STATIC_ROOT, `${id}.jpg`);
  try {
    const [g, o] = [fs.statSync(gifPath), fs.statSync(out)];
    if (o.isFile() && o.size > 0 && o.mtimeMs >= g.mtimeMs) return out;
  } catch { /* 还没生成 */ }
  try {
    const lib = await loadFfLib();
    const ff = await lib.deps.checkFfmpeg();
    if (!ff.ok) return '';
    fs.mkdirSync(STATIC_ROOT, { recursive: true });
    await lib.exec.execFileP(ff.path, ['-y', '-loglevel', 'error', '-i', gifPath, '-frames:v', '1', '-q:v', '3', out], { timeout: 30_000 });
    return fs.existsSync(out) && fs.statSync(out).size > 0 ? out : '';
  } catch { return ''; }
}

// 导入登记表：id → { hash, at }。扫描时据此把已动态化的壁纸当视频壁纸
// 伺服（media = 缓存里的无缝循环 mp4）。LRU 把缓存删了 = 登记失效回静态。
const IMPORTS_FILE = path.join(DATA_DIR, 'wallpaper-imports.json');
let importsReg = null;
// 内容寻址的 hash 本来就是 md5 hex（2026-11-19 修，第五轮 P3）：登记表是可手改
// 的本地 JSON，hash 写成 `..` 时 wallpaper.import.redo 的 rmSync(path.join(dynRoot, hash))
// 会折到 dynRoot 之外。在读取入口统一只保留合法形态的条目，"rm -rf 的路径来自
// 可手改 JSON"这一形态在所有消费点一次性堵死。
const DYN_HASH_RE = /^[a-f0-9]{32}$/;
function importsLoad() {
  if (importsReg) return importsReg;
  try {
    const parsed = JSON.parse(fs.readFileSync(IMPORTS_FILE, 'utf8')) || {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) {
        if (v && typeof v === 'object' && DYN_HASH_RE.test(String(v.hash || ''))) continue;
        delete parsed[k];   // 缺 hash / hash 形态非法的条目直接丢弃
      }
      importsReg = parsed;
    } else {
      importsReg = {};
    }
  } catch { importsReg = {}; }
  return importsReg;
}
function importsSave() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    // 2026-11-19 修（第五轮 P3）：改走 atomic-write 收敛入口 —— 裸 writeFileSync
    // 中途被杀会留下半截 JSON，importsLoad 退化成空表（所有动态壁纸登记丢失，
    // 需要重新导入）。
    if (!atomicWriteText(IMPORTS_FILE, JSON.stringify(importsReg, null, 2))) {
      log('动态壁纸登记表写入失败：磁盘写入未成功（详见日志）');
    }
  } catch (e) { log(`动态壁纸登记表写入失败：${e?.message ?? e}`); }
}

// 重新录制的原子回滚（2026-12-06）：redo 只把旧缓存目录改名到 wallpaper-redo/，
// 不删除登记表条目。扫描时旧 hash 的 cachePath 不存在 → 自动退回静态；新导入
// 成功才覆盖登记表并删除备份，失败/超时则把备份目录改名回原 hash。这样
// 「redo 已删缓存、start 又失败」不会再永久丢掉旧动态壁纸。
const REDO_ROOT = path.join(DATA_DIR, 'wallpaper-redo');
const redoBackups = new Map();   // key -> { hash, path, at }
function redoBackupPath(hash) { return path.join(REDO_ROOT, hash); }
function redoRestore(key) {
  const b = redoBackups.get(key);
  if (!b) return false;
  const target = path.join(DATA_DIR, 'wallpaper-dynamic', b.hash);
  try {
    if (fs.existsSync(b.path)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.rmSync(target, { recursive: true, force: true });
      fs.renameSync(b.path, target);
      cache = { at: 0, result: null };
      log(`重新录制失败，已恢复旧动态壁纸缓存：${key}`);
    }
    redoBackups.delete(key);
    return true;
  } catch (e) {
    // 保留备份和账目：下次导入开始/再次 redo 时还能再试，不能把唯一副本删了。
    log(`重新录制失败，恢复旧动态壁纸缓存也失败（备份保留在 ${b.path}）：${e?.message ?? e}`);
    return false;
  }
}
function redoDrop(key) {
  const b = redoBackups.get(key);
  if (!b) return;
  try { fs.rmSync(b.path, { recursive: true, force: true }); } catch { /* 备份删不掉不影响新缓存 */ }
  redoBackups.delete(key);
}
async function dynHashOf(id) {
  const reg = importsLoad()[id];
  if (!reg?.hash) return '';
  const lib = await loadDynLib();
  return lib.hasCache(DATA_DIR, reg.hash) ? reg.hash : '';
}

// ── 壁纸当前状态（控制台与机器人共享的镜像）─────────────────────────────
// 控制台每次保存会 POST /api/wallpaper/state 同步过来；QQ 聊天里的
// 「壁纸管家」技能改壁纸也走这里（能力中介），改完由调用方广播
// wallpaper-changed 让控制台实时跟随。文件只是镜像：删了/坏了 =
// 回到「从未同步」状态，不影响控制台本地 localStorage 的主状态。
function stateLoad() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'wallpaper-state.json'), 'utf8'));
    return j && typeof j === 'object' && j.id ? j : null;
  } catch { return null; }
}

// 「主动关闭」墓碑：扛 SSE 丢包。只删状态文件时，前端 wpPullState 分不清
// "机器人刚关掉" 与 "从未同步过"，会把自己刚被关掉的壁纸原样推回（R14 P2）。
const OFF_TOMBSTONE = path.join(DATA_DIR, 'wallpaper-state.off.json');
function stateOffAt() {
  try {
    const j = JSON.parse(fs.readFileSync(OFF_TOMBSTONE, 'utf8'));
    return j && j.at ? String(j.at) : '';
  } catch { return ''; }
}

// 壁纸 id 校验（2026-10-27 放宽为 Unicode 感知）：
// id 由本模块扫描生成 = "w/m" + WE 库目录名。工坊目录是数字 id 没问题；
// 本地导入（myprojects）的目录名**经常是中文** —— 旧正则 [a-zA-Z0-9._-]
// 直接拒绝，后果三连：预览图恒 404（选中了也铺不出来）、保存状态时
// canonicalize 失败 → stateSave 把后端镜像 wallpaper-state.json 删掉、
// 兜底恢复腿随之失效。id 只用作 fileMap 的 Map 键和 URL 查询参数，
// 从不参与拼路径（文件定位一律查登记表里的绝对路径），放宽到
// Unicode 字母/数字不引入路径穿越面；仍排除控制字符与路径分隔符。
// 2026-11-25 修（P1）：旧字符类漏了**空格**等合法文件名字符 —— WE 本地项目
// 目录名含空格极常见（"My Scene 2"、"初音 未来"），扫描时 id 正常生成，
// 但 file()/setWallpaper 的 ID_RE 校验恒失败 → 预览图 404、动态背景铺不出来、
// 导入也拒绝。补入空格与常见标点（& + , ' ( )），仍然不含 / \\ 与控制字符。
// 2026-11-26 修（白板第七轮）：仍漏了 Windows 目录名合法且常见的 [ ] { } # @ ! ~ = %。
// 例如 myprojects 下的 "My Scene [HD]" / "壁纸 #2" 扫描时 id 正常生成，
// 但 file()/import 的 ID_RE 校验失败 → 预览 404、动态导入直接拒绝。
// id 只作 Map 键与 encodeURIComponent 后的查询参数，不参与拼路径，放宽不引入穿越面。
// 仍然排除 / \\ : * ? " < > | 与控制字符（Windows 非法文件名字符）。
const ID_RE = /^[wm][\p{L}\p{N}._ ()&+,'\[\]{}#@!~=%$^;`-]{0,120}$/u;

function canonicalize(cfg) {
  if (!cfg || typeof cfg !== 'object') return null;
  const id = String(cfg.id || '');
  if (!ID_RE.test(id)) return null;
  return {
    id,
    title: String(cfg.title || id).slice(0, 200),
    kind: cfg.kind === 'video' ? 'video' : 'still',
    blur: Math.max(0, Math.min(40, Number(cfg.blur ?? 18) || 0)),
    dim: Math.max(0, Math.min(0.7, Number(cfg.dim ?? 0.25) || 0)),
    monet: cfg.monet !== false,
    fit: ['cover', 'contain', 'smart'].includes(cfg.fit) ? cfg.fit : 'smart',
    panel: Math.max(0.1, Math.min(1, Number(cfg.panel ?? 1) || 1)),
    text: ['theme', 'white', 'black', 'blue', 'yellow', 'green', 'pink', 'purple'].includes(cfg.text) ? cfg.text : 'theme',
    updatedAt: Date.now()
  };
}

function stateSave(cfg) {
  const c = canonicalize(cfg);
  let ok = true;
  try {
    const file = path.join(DATA_DIR, 'wallpaper-state.json');
    if (!c) {
      fs.rmSync(file, { force: true });
      // 2026-11-19 修（第五轮 P3）：状态镜像与墓碑改走 atomic-write（同 importsSave）
      if (!atomicWriteText(OFF_TOMBSTONE, JSON.stringify({ at: new Date().toISOString() }))) {
        ok = false;
        log('壁纸关闭墓碑写入失败：磁盘写入未成功（详见日志）');
      }
    } else {
      if (!atomicWriteText(file, JSON.stringify(c, null, 2))) {
        ok = false;
        log('壁纸状态镜像写入失败：磁盘写入未成功（详见日志）');
      }
      fs.rmSync(OFF_TOMBSTONE, { force: true });
    }
  } catch (e) {
    ok = false;
    log(`壁纸状态写入失败（不影响控制台本地使用）：${e?.message ?? e}`);
  }
  return { ok, cfg: c };
}

const VIDEO_EXT = new Set(['.mp4', '.webm', '.mov', '.m4v', '.mkv']);
// Chromium 控制台能直接 <video> 播放的容器（mkv 不认，只能当静态图用）
const BROWSER_VIDEO_EXT = new Set(['.mp4', '.webm', '.mov', '.m4v']);
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp']);
const MIME = {
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.m4v': 'video/mp4', '.mkv': 'video/x-matroska',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp'
};

function contentTypeOf(p) {
  return MIME[path.extname(p).toLowerCase()] || 'application/octet-stream';
}

// ── Wallpaper Engine 安装目录发现 ────────────────────────────────────────
// 顺序：设置里手填 > 注册表（HKCU\Software\WallpaperEngine\installPath，指向
// wallpaper64.exe）> 常见 Steam 库路径。自动检测结果缓存：目录还在就不再探测。
let cachedWeDir = '';

function commonWeDirs() {
  return [
    'C:\\Program Files (x86)\\Steam', 'D:\\Program Files (x86)\\Steam',
    'C:\\Program Files\\Steam', 'D:\\Program Files\\Steam',
    'C:\\Steam', 'D:\\Steam', 'E:\\Steam'
  ].map((root) => path.join(root, 'steamapps', 'common', 'wallpaper_engine'));
}

function readRegistryInstallPath() {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    let child;
    try {
      child = spawn('reg', ['query', 'HKCU\\Software\\WallpaperEngine', '/v', 'installPath'], { windowsHide: true });
    } catch { done(''); return; }
    child.stdout?.on('data', (d) => { out += String(d); });
    child.on('error', () => done(''));
    child.on('close', () => {
      // 输出形如："    installPath    REG_SZ    D:\...\wallpaper_engine\wallpaper64.exe"
      const m = /installPath\s+REG_SZ\s+(.+)/i.exec(out);
      done(m ? m[1].trim().replace(/^"|"$/g, '') : '');
    });
    // reg 偶发卡住时兜底超时；kill 后 close 事件仍会触发，done 保证只结算一次
    setTimeout(() => { try { child.kill(); } catch { /* 已退出 */ } done(''); }, 4000);
  });
}

async function resolveWeDir() {
  const custom = String(config()?.wallpaperEngineDir || '').trim();
  if (custom) {
    if (fs.existsSync(custom)) return custom;
    log(`设置里配置的 Wallpaper Engine 目录不存在：${custom}，改用自动检测`);
  }
  if (cachedWeDir && fs.existsSync(cachedWeDir)) return cachedWeDir;
  const regPath = await readRegistryInstallPath();
  if (regPath) {
    // installPath 指向 wallpaper64.exe，上一级就是 wallpaper_engine 根目录
    const dir = path.dirname(regPath);
    if (fs.existsSync(dir)) { cachedWeDir = dir; return dir; }
  }
  for (const dir of commonWeDirs()) {
    if (fs.existsSync(dir)) { cachedWeDir = dir; return dir; }
  }
  return '';
}

// ── 壁纸库扫描 ───────────────────────────────────────────────────────────
// 结果缓存（60 秒 TTL）：列表页反复刷新不重复扫盘；新装的壁纸最多延迟 1 分钟
// 可见（file() 命中失败会立即重扫，选新装壁纸不受 TTL 影响）。
let cache = { at: 0, result: null };

function parseJsonFile(p) {
  try {
    let text = fs.readFileSync(p, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch { return null; }
}

async function scan() {
  const weDir = await resolveWeDir();
  if (!weDir) {
    return {
      ok: false,
      // 2026-10-24：文案跟着界面走。壁纸页已收进「设置 → 外观与数据 → 界面背景」，
      // 而且空状态页上就摆着目录输入框 —— 不再让用户去猜"控制台「壁纸」页"在哪。
      error: '没有找到 Wallpaper Engine。安装目录留空时，会自动按注册表和常见 Steam 路径探测；都没探到，就在下面手动填一次安装根目录（里面有 wallpaper64.exe）。',
      items: []
    };
  }
  // weDir = <Steam库>\steamapps\common\wallpaper_engine → 上两级就是 steamapps
  const steamApps = path.resolve(weDir, '..', '..');
  const roots = [
    { source: 'workshop', dir: path.join(steamApps, 'workshop', 'content', '431960') },
    { source: 'myprojects', dir: path.join(weDir, 'projects', 'myprojects') }
  ];
  const items = [];
  const fileMap = new Map();
  for (const root of roots) {
    let names = [];
    try {
      names = fs.readdirSync(root.dir, { withFileTypes: true })
        .filter((e) => e.isDirectory()).map((e) => e.name);
    } catch { continue; }   // 没装创意工坊壁纸/myprojects 为空时跳过，不算失败
    for (const name of names) {
      const dir = path.join(root.dir, name);
      const proj = parseJsonFile(path.join(dir, 'project.json'));
      if (!proj || !proj.title && !proj.type && !proj.file) continue;
      const title = String(proj.title || name).trim() || name;
      const type = String(proj.type || '').toLowerCase();
      const previewAbs = proj.preview ? safeJoinInside(dir, proj.preview) : '';
      const hasPreview = !!(previewAbs
        && fs.existsSync(previewAbs)
        && IMAGE_EXT.has(path.extname(previewAbs).toLowerCase()));
      const mediaRel = String(proj.file || '').trim();
      const mediaAbs = mediaRel ? safeJoinInside(dir, mediaRel) : '';
      const mediaExt = mediaAbs ? path.extname(mediaAbs).toLowerCase() : '';
      const mediaExists = !!(mediaAbs && fs.existsSync(mediaAbs));
      // kind 只有两种：video（返回媒体文件做动态背景）/ still（返回预览图做静态背景）
      const kind = (mediaExists && BROWSER_VIDEO_EXT.has(mediaExt)) ? 'video' : 'still';
      const id = `${root.source === 'workshop' ? 'w' : 'm'}${name}`;
      // GIF 预览冻结为静态首帧：网格缩略图/模糊背板/静态背景从此不再
      // 逐帧 CPU 解码动图（滚动与切页卡顿的主源之一）；失败退回动图原样。
      const effPreview = hasPreview && previewAbs.toLowerCase().endsWith('.gif')
        ? ((await staticPreviewOf(id, previewAbs)) || previewAbs)
        : previewAbs;
      // 登记绝对路径：wallpaper.file 之后只认这张表里的路径
      const entry = {
        dir,
        mediaAbs: kind === 'video' ? mediaAbs : '',
        previewAbs: hasPreview ? effPreview : (kind === 'still' && mediaExists && IMAGE_EXT.has(mediaExt) ? mediaAbs : ''),
        // 动态化导入的源：视频用原视频文件，场景用 project.json 指的主文件（scene.pkg）
        origMediaAbs: mediaExists ? mediaAbs : '',
        scenePkg: mediaExists ? mediaAbs : path.join(dir, 'scene.pkg')
      };
      // 已动态化（导入过且缓存还在）→ 当视频壁纸伺服：media = 无缝循环 mp4
      const dynHash = await dynHashOf(id);
      if (dynHash) {
        const lib = await loadDynLib();
        entry.mediaAbs = lib.cachePathOf(DATA_DIR, dynHash);
        if (!entry.previewAbs) entry.previewAbs = lib.posterPathOf(DATA_DIR, dynHash);   // poster 兜底
        items.push({
          id, title, kind: 'video', type: type || 'unknown', source: root.source,
          playable: true, hasPreview: hasPreview || fs.existsSync(entry.previewAbs), dyn: true
        });
      } else {
        items.push({
          id, title, kind, type: type || 'unknown', source: root.source,
          playable: kind === 'video', hasPreview
        });
      }
      fileMap.set(id, entry);
    }
  }
  items.sort((a, b) => a.source.localeCompare(b.source) || a.title.localeCompare(b.title, 'zh-CN'));
  return { ok: true, weDir, workshopDir: roots[0].dir, count: items.length, items, fileMap };
}

async function ensureScan() {
  const now = Date.now();
  if (cache.result && withinWindow(cache.at, 60000, now)) return cache.result;
  const result = await scan();
  cache = { at: now, result };
  return result;
}

async function file({ id, kind = 'media' } = {}) {
  const key = String(id || '').trim();
  // id 一律是本模块自己生成的 "w<工坊目录名>" / "m<myprojects目录名>"
  if (!ID_RE.test(key)) return { ok: false, error: '非法的壁纸 id' };
  let result = await ensureScan();
  let entry = result.fileMap instanceof Map ? result.fileMap.get(key) : null;
  if (!entry) {
    // 缓存窗口内刚装的新壁纸：立即重扫一次再找
    cache = { at: 0, result: null };
    result = await ensureScan();
    entry = result.fileMap instanceof Map ? result.fileMap.get(key) : null;
  }
  if (!entry) return { ok: false, error: '壁纸不存在或已卸载' };
  const field = kind === 'preview' ? 'previewAbs' : 'mediaAbs';
  const p = entry[field];
  if (!p || !fs.existsSync(p)) {
    return { ok: false, error: field === 'previewAbs' ? '该壁纸没有可用的预览图' : '该壁纸没有可播放的媒体文件' };
  }
  return { ok: true, path: p, contentType: contentTypeOf(p) };
}

export const providers = {
  // 控制台「壁纸」页的列表（/api/wallpaper/list 能力中介）
  'wallpaper.library': async () => {
    const r = await ensureScan();
    if (!r.ok) return { ok: false, error: r.error, items: [] };
    // fileMap 是内部登记表，不外泄
    const { fileMap, ...rest } = r;
    return rest;
  },
  // 文件定位（/api/wallpaper/file 能力中介）；只按 id 查登记过的路径
  'wallpaper.file': ({ id, kind } = {}) => file({ id, kind }),
  // 当前壁纸状态读写（/api/wallpaper/state 路由 + wallpaper-chat 技能共用）
  'wallpaper.state.get': () => ({ ok: true, cfg: stateLoad(), offAt: stateOffAt() }),
  'wallpaper.state.set': async ({ cfg } = {}) => {
    // 2026-12-04（NEW-08）：区分"显式关闭"（cfg === null）与"非法输入"。
    //   原来任何 canonicalize 失败都走 stateSave(null) —— 空 body（bodyOf 给 {}）
    //   或非法 id 会直接删掉壁纸状态文件并写"已关闭"墓碑，把非法请求当成
    //   用户主动关壁纸。现在非法输入直接拒绝，不触碰持久状态。
    if (cfg !== null && !canonicalize(cfg)) {
      return { ok: false, error: '壁纸配置无效（缺少或非法的 id）；关闭壁纸请显式传 null' };
    }
    const saved = stateSave(cfg);
    if (!saved.ok) return { ok: false, error: '壁纸状态写入失败（磁盘不可写）' };
    return { ok: true, cfg: saved.cfg };
  },
  // 动态壁纸导入（场景 → WE 渲染窗录制；视频 → 截段 + 无缝循环）
  'wallpaper.import.start': async ({ id } = {}) => {
    const key = String(id || '').trim();
    if (!ID_RE.test(key)) return { ok: false, error: '非法的壁纸 id' };
    // 重新录制失败的各条早退路径都要恢复旧缓存（没有 pending 时是空操作）。
    const fail = (error) => { redoRestore(key); return { ok: false, error }; };
    let lib;
    try { lib = await loadDynLib(); }
    catch (e) { redoRestore(key); throw e; }
    let result;
    try { result = await ensureScan(); }
    catch (e) { redoRestore(key); throw e; }
    const entry = result.fileMap instanceof Map ? result.fileMap.get(key) : null;
    if (!entry) return fail('壁纸不存在或已卸载');
    // 只有场景和视频值得/能动态化；图片与 web 型直接拒绝
    const t = String(result.items.find((it) => it.id === key)?.type || '').toLowerCase();
    if (t === 'web' || (t !== 'scene' && entry.origMediaAbs && IMAGE_EXT.has(path.extname(entry.origMediaAbs).toLowerCase()))) {
      return fail('这个壁纸是图片/网页类型，没有可动的内容');
    }
    const source = t === 'scene' ? (fs.existsSync(entry.scenePkg) ? entry.scenePkg : entry.dir) : entry.origMediaAbs;
    if (!source || !fs.existsSync(source)) return fail('找不到可导入的源文件');
    const weDir = await resolveWeDir();
    const weExe = weDir ? path.join(weDir, 'wallpaper64.exe') : '';
    let r;
    try {
      r = lib.startImport(
        { kind: t === 'scene' ? 'scene' : 'video', mediaAbs: source, scenePkg: source },
        weExe,
        DATA_DIR
      );
    } catch (e) {
      redoRestore(key);
      throw e;
    }
    if (!r.ok) return fail(r.error);
    // 任务结束后落登记表 + 扫描缓存失效（新列表里它就是动态的了）
    // 2026-11-19 修（第六轮 P3）：async 回调包 catch —— 这是全仓唯一一处
    // setInterval(async …)。当前函数体实际抛不出来（jobOf 纯查表、importsSave
    // 自带 try），但 Node 15+ 的 unhandledRejection 默认杀进程，不能靠"现在
    // 抛不出来"赌将来。
    const watchStartedAt = Date.now();
    const watch = setInterval(() => {
      void (async () => {
        const job = lib.jobOf(r.job);
        // 2026-11-27 修（P3）：job 被清掉（重启/失败/超过 20 条被裁）时旧实现
        // 直接 return，500ms 定时器永远不 clear —— 每次失败的导入都留下一个
        // 永久空转的 interval。job 消失或超过 30 分钟都按“结束”处理。
        // 2026-11-29：时钟回拨时裸减法为负、超时永不触发，interval 会空转到时间追平。
        // withinWindow 对未来时间戳返回 false（视为已超时），正常时间下与减法等价。
        const expired = !withinWindow(watchStartedAt, 30 * 60 * 1000);
        // 先恢复 redo 的旧缓存，再走原来的清定时器分支（保持幂等）。
        if (!job || expired) redoRestore(key);
        if (!job || expired) { clearInterval(watch); return; }
        if (!job.done) return;
        clearInterval(watch);
        if (job.hash) {
          importsLoad()[key] = { hash: job.hash, at: Date.now() };
          importsSave();
          cache = { at: 0, result: null };
          redoDrop(key);
        } else {
          // 导入失败：把 redo 改名走的旧缓存和登记恢复回来，不能让一次失败
          // 永久丢掉用户原来能用的动态壁纸。
          redoRestore(key);
        }
      })().catch(() => { /* 异常不冒泡成 unhandledRejection */ });
    }, 500);
    watch.unref?.();
    return { ok: true, job: r.job };
  },
  'wallpaper.import.status': async ({ job } = {}) => {
    const lib = await loadDynLib();
    const j = lib.jobOf(String(job || ''));
    if (!j) return { ok: false, error: '没有这个导入任务（可能重启过，重新导入即可——缓存命中是秒级的）' };
    return {
      ok: true, job: j.id, stage: j.stage, detail: j.detail,
      done: j.done, error: j.error, fromCache: !!j.fromCache
    };
  },
  // 重新录制：把该壁纸的旧缓存移进回滚备份，让下一次导入真正重录而不是
  // 秒回缓存命中 —— 这是"只能转一次"现象的解药（坏成品被内容哈希缓存永久
  // 命中）。旧登记暂时保留，失败/超时会由 import.start 的监听器恢复。
  'wallpaper.import.redo': async ({ id } = {}) => {
    const key = String(id || '').trim();
    if (!ID_RE.test(key)) return { ok: false, error: '非法的壁纸 id' };
    const lib = await loadDynLib();
    if (redoBackups.has(key)) {
      return { ok: false, error: '上一次重新录制还没有结束，等它完成再试' };
    }
    const reg = importsLoad()[key];
    // 双保险：importsLoad 已按 DYN_HASH_RE 过滤，这里再校验一次 —— 内存中被
    // 动态写入的条目不经过读取入口（防 hash 逃出 dynRoot 的 rmSync）。
    if (!reg?.hash || !DYN_HASH_RE.test(String(reg.hash))) {
      cache = { at: 0, result: null };
      return { ok: true, removed: false };
    }
    const hash = String(reg.hash);
    const oldDir = path.join(lib.dynRoot(DATA_DIR), hash);
    const backupDir = redoBackupPath(hash);
    // 上一次进程在 redo 中途退出：备份目录还在、正式目录已不在。保留它作为
    // 本次 pending 回滚源，不要重新删一遍（否则唯一副本没了）。
    if (!fs.existsSync(oldDir) && fs.existsSync(backupDir)) {
      redoBackups.set(key, { hash, path: backupDir, at: Date.now() });
      cache = { at: 0, result: null };
      log(`重新录制：${key} 继续使用上次残留的旧缓存备份`);
      return { ok: true, removed: false };
    }
    if (!fs.existsSync(oldDir)) {
      cache = { at: 0, result: null };
      return { ok: true, removed: false };
    }
    try {
      fs.mkdirSync(REDO_ROOT, { recursive: true });
      // 同一 hash 的历史备份只可能是上次崩溃留下的；正式目录还在时以正式目录为准。
      fs.rmSync(backupDir, { recursive: true, force: true });
      // 只改名不删除：新导入失败/超时由 import.start 的监听器改名回来。
      fs.renameSync(oldDir, backupDir);
    } catch (e) {
      // Windows 上被占用（这张壁纸正在当视频播）改不动 —— 前端会先切回
      // 静态图释放句柄再重试，这里如实报错。
      return { ok: false, error: `缓存文件被占用（这张壁纸可能正在播放，前端会先切静态再试）：${e?.message ?? e}` };
    }
    redoBackups.set(key, { hash, path: backupDir, at: Date.now() });
    cache = { at: 0, result: null };   // 列表立即回到"未动态化"
    log(`重新录制：${key} 的旧缓存已移入回滚备份（hash=${hash}）`);
    return { ok: true, removed: true };
  }
};

export function available() { return { ok: true }; }
