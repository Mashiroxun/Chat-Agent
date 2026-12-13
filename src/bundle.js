// 「打包带走 / 接收整包」——把一个实例的扩展 + 数据装进一个 zip，另一个实例拆开收下。
//
// ── 与 migrate.js 的分工 ──────────────────────────────────────────────────
//   migrate.js 面向"同一台机器上的另一个 data 目录"（路径直读）。
//   本模块面向"发给别人 / 换一台机器"：把同样的数据**装成包**，再加扩展。
//   数据落地仍然复用 migrate.applyImport —— 一套合并/去重/备份逻辑，不另起炉灶。
//
// ── 包里有什么（v1）────────────────────────────────────────────────────────
//   bundle.json                 来源、时间、逐项清单（人可读，脚本也可校验）
//   modules/skills/<dir>/**     勾选的技能
//   modules/plugins/<dir>/**    勾选的插件
//   data/messages/**            会话存档
//   data/memory/**              群友印象
//   data/*.json                 用量统计 / 提醒 / 表情配置
//
// ── 包里**永远没有**什么 ───────────────────────────────────────────────────
//   config.json（含 apiKey、QQ 号、网关 token、身份字段）
//   plugin-data/（插件私有存储 —— account-pool 这类里面就是账号凭据）
//   logs / 各类 cache / *.lock / window-state（运行态，搬过去只会制造脏状态）
//   这条边界写死在这里，不做成开关：一旦能"顺手带上密钥"，包就会被随手发出去。
//
// ── 安全立场 ─────────────────────────────────────────────────────────────
//   解包只解到 data/import-bundles/<id>/ 临时区，**不直接写 skills/ 或 plugins/**。
//   扩展必须由调用方（routes）逐个送进锻造台过闸 + 人工确认，才可能落地。
//   数据导入沿用 migrate 的备份 + 回滚。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, getConfig } from './config.js';
import { SKILLS_DIR, PLUGINS_DIR, isBuiltinModuleDir } from './plugin-loader.js';
import { buildZip } from './zip-build.js';
import { parseZip } from './zip-install.js';
import { logger } from './logger.js';
import { scanSource, getActiveImportSource } from './migrate.js';

export const BUNDLE_FORMAT = 'qq-agent-bundle';
export const BUNDLE_VERSION = 1;

const EXPORT_ROOT = path.join(DATA_DIR, 'exports');
const IMPORT_ROOT = path.join(DATA_DIR, 'import-bundles');

/**
 * 可读包文件必须落在「导出 / 导入」两个目录下（2026-11-16 审计修）。
 * 用 realpath 复核根目录本身，避免目录本身是软链时口径分叉。
 */
function realRootOf(dir) {
  try { return fs.realpathSync(dir); } catch { return path.resolve(dir); }
}
const READ_ROOTS = () => [realRootOf(EXPORT_ROOT), realRootOf(IMPORT_ROOT)];
function pathWithin(real, root) {
  return real === root || real.startsWith(root + path.sep);
}

// 整包要装的是"一个实例的存档"，尺度比单个扩展大一个数量级：
// 100 文件 / 32MB 那套是给插件包定的，直接套上来什么都装不下。
const BUNDLE_MAX_FILES = 20000;
const BUNDLE_MAX_TOTAL = 512 * 1024 * 1024;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_BUNDLE_ZIP_BYTES = 256 * 1024 * 1024;
const SKIP_DIR = new Set(['node_modules', '.git', '.svn', '__pycache__', '.cache', '.forge-tmp']);
// .forge-origin.json 记录的是「这台机器上它从哪来」——跟着包走会让接收端误以为
// 自己也是从那个草稿装出来的。系统垃圾同理，一律不带。
const SKIP_FILE = new Set(['.forge-origin.json', 'Thumbs.db', '.DS_Store']);

/**
 * 可打包的数据类别。
 * dirs 走目录递归；files 是 data 根下的单文件（不存在就跳过，不算错误）。
 */
const DATA_CATEGORIES = [
  {
    key: 'messages', label: '会话存档', dirs: ['messages'], files: [],
    desc: '聊天记录本体（真相源）。接收端按消息 id 合并去重，或整会话覆盖。'
  },
  {
    key: 'memory', label: '群友印象', dirs: ['memory'], files: [],
    desc: '按成员合并、按内容去重。派生索引（memory-v3）不打包，导入后自动重建。'
  },
  {
    key: 'usage', label: '用量统计', dirs: [], files: ['usage-daily.json', 'usage-archived-days.json', 'usage-today.json', 'cost-guard.json', 'telemetry-totals.json'],
    desc: '每日用量只补缺；归档/今日用量按天补齐；成本/调用累计在接收端相加。'
  },
  {
    key: 'reminders', label: '提醒（仅随包备份，接收端暂不自动导入）', dirs: [], files: ['reminders.json'],
    desc: '待触发的提醒事项。当前接收端导入只处理会话/印象/统计；提醒需解压后手动放回 data/。'
  },
  {
    key: 'stickers', label: '表情配置（仅随包备份，接收端暂不自动导入）', dirs: [], files: ['stickers.json'],
    desc: '表情包索引（素材本体在各插件自己的存储里，不随包走）。当前接收端导入暂不合并表情库；需解压后手动放回 data/。'
  }
];

/* ── PII 脱敏（2026-11-27 BUGHUNT-T1 BUG-1）─────────────────────────────
 * 整包导出的定位是"发给别人"，UI 也承诺不含 QQ 号。但 messages/memory/
 * reminders 里天然含群友 QQ 号、昵称、手机号、邮箱、真名 —— 此前原样进 zip。
 * 这里统一脱敏：数字身份换成稳定假 ID（保留可合并语义），昵称/正文里的
 * 可识别串掩码。只作用于导出副本，不动磁盘上的真实数据。
 * ───────────────────────────────────────────────────────────────────────── */
const PII_NAME_KEYS = new Set([
  'senderName', 'name', 'nickname', 'selfName', 'who', 'remark', 'title', 'ownerName',
  // 2026-12-06：提醒/表情/事件里常见但此前没枚举到的名字字段。
  'operatorName', 'uploader', 'authorName', 'fromName', 'toName', 'createdByName'
]);
// 身份类字段：值无论 string 还是 number 都整体哈希（QQ 号 / 群号 / 消息 id）。
// 注意不含本地自增 id、时间戳 ts —— 那些是结构元数据，脱敏会破坏会话排序与合并。
const PII_ID_KEYS = new Set([
  'mid', 'messageId', 'senderId', 'userId', 'user_id', 'groupId', 'group_id',
  'chatId', 'selfId', 'self_id', 'operatorId', 'targetId', 'atUserId', 'ownerId',
  // 2026-12-06：提醒条目的 createdBy 是机器人/创建者 QQ 号，不能因为不在旧名单就漏掉。
  'createdBy', 'createdById', 'uploaderId', 'authorId', 'fromId', 'toId'
]);
// URL/file/path 字段里的敏感 query：即使值里不含 5-12 位数字也要处理。
const SENSITIVE_QUERY_KEY = /^(?:rkey|sign|signature|sig|token|access_token|auth|key|expires?|expire|timestamp|ts)$/i;
// 自由文本字段：正文/印象/提醒内容，用文本正则掩码其中夹带的号码邮箱。
const PII_TEXT_KEYS = new Set([
  'text', 'content', 'note', 'body', 'message', 'desc', 'description', 'title',
  'impressions', 'summary', 'caption', 'detail', 'name',
  // 2026-11-27：表情配置里的“上次使用上下文”和本地备注也是自由文本，
  // 常带昵称/QQ 号/手机号。
  'lastContext', 'localNote'
]);

function stableAnonId(raw) {
  const h = crypto.createHash('sha1').update(String(raw)).digest('hex').slice(0, 10);
  return `anon_${h}`;
}

/**
 * 从 memory 文件与 config.memberNotes 收集已知成员名，供导出正文脱敏用。
 * 只在导出时跑一次；限制单文件大小，避免扫描异常大文件。
 */
const NAME_SCAN_MAX_BYTES = 2 * 1024 * 1024;
function collectKnownNames() {
  const names = new Set();
  const add = (v) => {
    const s = String(v ?? '').trim();
    if (s.length < 2 || s.length > 40) return;   // 单字名字替换会误伤大量正常文本
    if (/^\d+$/.test(s) || s === '[已脱敏]') return;
    names.add(s);
  };
  try {
    const notes = getConfig()?.memberNotes;
    if (notes && typeof notes === 'object') {
      for (const v of Object.values(notes)) {
        if (typeof v === 'string' || typeof v === 'number') add(v);
      }
    }
  } catch { /* 配置读不到不影响其余脱敏 */ }
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p, depth + 1); continue; }
      if (!e.isFile() || !/\.json$/i.test(e.name)) continue;
      try {
        if (fs.statSync(p).size > NAME_SCAN_MAX_BYTES) continue;
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (!parsed || typeof parsed !== 'object') continue;
        add(parsed.name);
        if (Array.isArray(parsed.aliases)) for (const a of parsed.aliases) add(a);
        if (Array.isArray(parsed.impressions)) for (const i of parsed.impressions) add(i?.target);
      } catch { /* 单个坏文件跳过 */ }
    }
  };
  walk(path.join(DATA_DIR, 'memory'), 0);
  return names;
}

/** 清掉 URL 中可能仍有效的签名 query / userinfo；无敏感项时原样返回。 */
function redactUrlLike(value) {
  const s = String(value ?? '');
  const looksLikeUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(s);
  if (!s.includes('?') && !looksLikeUrl) return s;
  try {
    const u = new URL(s);
    let changed = false;
    if (u.username || u.password) { u.username = ''; u.password = ''; changed = true; }
    for (const k of [...u.searchParams.keys()]) {
      if (!SENSITIVE_QUERY_KEY.test(k)) continue;
      u.searchParams.set(k, '***');
      changed = true;
    }
    return changed ? u.toString() : s;
  } catch {
    // 不是标准 URL（本地路径里出现 ? 等）：只保留问号前的部分。
    return s.includes('?') ? `${s.split('?')[0]}?[已脱敏]` : s;
  }
}

/** 对一段自由文本做 PII 掩码（QQ号/手机号/邮箱/长数字/@昵称/已知成员名）。 */
function redactPiiText(text, names = null) {
  let out = String(text ?? '')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[邮箱]')                 // 邮箱
    .replace(/1[3-9]\d{9}/g, '[手机号]')                            // 中国大陆手机号
    .replace(/\b[1-9]\d{4,11}\b/g, (m) => stableAnonId(m));         // QQ号/群号等长数字
  // 正文里夹带的 URL 同样可能带 rkey/sign/token；导出副本里先清 query/userinfo。
  out = out.replace(/https?:\/\/[^\s"'<>]+/gi, (u) => redactUrlLike(u));
  // @昵称：不依赖名单，先整体掩码，避免“@某个没进 memory 的人”继续带名字。
  out = out.replace(/@[^\s，,。！？!?；;:：、]{1,24}/g, '@[已脱敏]');
  if (names && names.size) {
    // 长名字优先，避免“张三丰”先被“张三”截断；用单次正则替代逐名字 split/join，
    // 防止大群（几千成员）导出时对整段正文做几千次字符串复制。
    const list = [...names]
      .filter((n) => n.length >= 2 && !/[\r\n]/.test(n))
      .sort((a, b) => b.length - a.length);
    if (list.length) {
      try {
        const escaped = list.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        out = out.replace(new RegExp(escaped.join('|'), 'g'), '[已脱敏]');
      } catch { /* 名单含异常字符时退回不替换，避免导出失败 */ }
    }
  }
  return out;
}

/**
 * 递归脱敏一个 JSON 值。按字段名分类处理（2026-11-27 自查修正）：
 *   · 身份字段 → 整体哈希（含数字类型 mid）；
 *   · 昵称字段 → [已脱敏]；
 *   · 文本字段 → 掩码其中夹带的号码/邮箱；
 *   · 其他字段（ts / 本地 id / 计数等）→ 原样保留，绝不破坏会话结构。
 */
export function redactPiiValue(value, key = '', names = null) {   // 2026-11-27：导出以便脱敏行为测试
  if (value == null) return value;
  // 2026-11-27 修（P1 隐私）：消息文件顶层是 { chatKey: 'group:1000000001', ... }，
  // chatKey 不在原 PII_ID_KEYS 里 —— 导出整包时群号会原样带出去，和 UI
  // “已脱敏”的承诺矛盾。只替换其中的数字段，保留 group:/private: 前缀，
  // 并与 redactBundlePath 的文件名替换用同一个 stableAnonId（同号同假 ID）。
  if (key === 'chatKey' || key === 'chat_key') {
    return typeof value === 'string'
      ? value.replace(/\d{5,12}/g, (m) => stableAnonId(m))
      : value;
  }
  // 2026-11-27 修（P1 隐私）：消息里的 media.url / media.file 常带发送者 QQ 号、
  // 群号（如 gchatpic_new/1000000002/1000000003-...）和带 rkey 的下载地址。
  // 这些数字无法像 chatKey 那样“换假 ID 后仍有意义”—— 改了 URL 就打不开，
  // 留着又泄漏身份。脱敏副本里直接清空，保留 kind 等结构字段。
  // 2026-12-06：不含 QQ/群号数字的 URL 仍可能带 rkey/sign/token，统一清掉 query。
  if (/(url|file|path)$/i.test(key) && typeof value === 'string') {
    return /\d{5,12}/.test(value) ? '' : redactUrlLike(value);
  }
  // 2026-11-27 修（P1 隐私）：表情配置（stickers.json）里的 id/resId 形如
  // `1000000005_0_0_...`，开头是添加者 QQ 号；url/localFile 还带本机用户目录。
  // 只换开头的数字段，保留后面的 md5/结构；路径类字段由上面统一清空。
  if ((key === 'id' || key === 'resId')
      && typeof value === 'string'
      && /^(?:\d{5,12}_|collected_-?\d{5,12})/.test(value)) {
    return value.replace(/\d{5,12}/g, (m) => stableAnonId(m));
  }
  // 2026-11-27 修（P1 隐私）：usage-daily.json 的 aggregates.chats[].key 是
  // "group:1000000004" 这种群号；用量文件此前被当作“不含个人信息”原样打包。
  // 只动形如 group:/private: 的 key，数值统计字段保持原样。
  if (key === 'key' && typeof value === 'string' && /^(group|private):\d+$/.test(value)) {
    return value.replace(/\d{5,12}/g, (m) => stableAnonId(m));
  }
  if (PII_NAME_KEYS.has(key)) {
    // 名字字段本身是数字（如 uploader: 10001）时按身份哈希，不能原样带出。
    return typeof value === 'string'
      ? '[已脱敏]'
      : (typeof value === 'number' ? stableAnonId(value) : value);
  }
  if (typeof value === 'string' || typeof value === 'number') {
    if (PII_ID_KEYS.has(key)) return stableAnonId(value);
    if (PII_TEXT_KEYS.has(key)) return redactPiiText(value, names);
    return value;
  }
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => redactPiiValue(v, key, names));
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = redactPiiValue(v, k, names);
  return out;
}

/** 把导出用的文件内容脱敏：JSON 文件解析后递归处理，非 JSON 退回文本掩码。 */
function redactBundleFile(abs, rel, names = null) {
  let raw;
  // 2026-11-29（静默失败专项）：读失败原来返回空 Buffer —— 导出包里多出一个 0 字节
  //   的同名文件，看起来"导出成功"，实际那份数据全丢。改为抛出，由调用方跳过并计数。
  try { raw = fs.readFileSync(abs, 'utf8'); }
  catch (e) { throw new Error(`读取失败：${rel}（${e?.code || e?.message || e}）`); }
  if (/\.json$/i.test(rel)) {
    try {
      const parsed = JSON.parse(raw);
      return Buffer.from(`${JSON.stringify(redactPiiValue(parsed, '', names), null, 2)}\n`, 'utf8');
    } catch { /* 落到文本掩码 */ }
  }
  return Buffer.from(redactPiiText(raw, names), 'utf8');
}

/** 文件名/路径里若含长数字（群号、QQ号文件名），也换成假 ID。 */
function redactBundlePath(rel) {
  return rel.replace(/\d{5,12}/g, (m) => stableAnonId(m));
}

/* ── 基础工具 ───────────────────────────────────────────────────────────── */

function readManifest(dir) {
  for (const name of ['skill.json', 'plugin.json']) {
    const fp = path.join(dir, name);
    if (!fs.existsSync(fp)) continue;
    try {
      let t = fs.readFileSync(fp, 'utf8');
      if (t.charCodeAt(0) === 0xFEFF) t = t.slice(1);
      const j = JSON.parse(t);
      if (j && typeof j === 'object') return { manifest: j, file: name };
    } catch { /* 清单坏了就当没有 —— 打包侧不做修复，那是锻造台的事 */ }
  }
  return null;
}

function walkFiles(root, { limit = BUNDLE_MAX_FILES, maxTotal = BUNDLE_MAX_TOTAL } = {}) {
  const out = [];
  let total = 0;
  // ⚠️ 2026-11-25 修（审计 #17）：原来触到 20000 文件 / 512MB / 单文件 64MB 上限时
  //   直接 return/continue 静默丢弃，包和 bundle.json 都不声明，接收端以为拿到了全量。
  //   现在把被截断的计数挂在返回数组上（普通调用方照常按数组用），由 exportBundle
  //   汇总写进 manifest 与返回值。
  const truncated = { byFileCount: 0, byTotalBytes: 0, byLargeFile: 0, byDepth: 0 };
  // 只数文件，不读内容：用于“文件数已满后剩余目录子树”的截断计数。
  const countFiles = (dir, depth) => {
    if (depth > 10) return 0;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
    let n = 0;
    for (const e of ents) {
      if (e.isDirectory()) {
        if (!SKIP_DIR.has(e.name)) n += countFiles(path.join(dir, e.name), depth + 1);
      } else if (e.isFile() && !SKIP_FILE.has(e.name)) n += 1;
    }
    return n;
  };
  const walk = (dir, depth) => {
    if (depth > 10) { truncated.byDepth += 1; return; }
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    // 确定性遍历：打包内容顺序稳定，也让"超限后仍收小文件"的行为可复现/可测。
    ents.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of ents) {
      if (out.length >= limit) {
        // 文件数已满：剩余候选文件逐个计入截断（目录本身不算文件，其内容不再递归）。
        if (e.isDirectory()) {
          if (!SKIP_DIR.has(e.name)) truncated.byFileCount += countFiles(path.join(dir, e.name), depth + 1);
        } else {
          truncated.byFileCount += 1;
        }
        continue;
      }
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIR.has(e.name)) continue;
        walk(abs, depth + 1);
        continue;
      }
      if (!e.isFile()) continue;
      if (SKIP_FILE.has(e.name)) continue;
      let st = null;
      try { st = fs.statSync(abs); } catch { continue; }
      if (st.size > MAX_FILE_BYTES) { truncated.byLargeFile += 1; continue; }
      // 2026-11-25 修（#17 回归）：先判再加。原实现 `total += st.size` 在超限
      //   跳过之前就把这份体积算进预算 → 一个超限文件会把后面所有更小的文件
      //   一起"毒死"（它们明明还能放进 512MB 预算）。跳过只应影响这一份。
      if (total + st.size > maxTotal) { truncated.byTotalBytes += 1; continue; }
      total += st.size;
      out.push({ rel: path.relative(root, abs).replace(/\\/g, '/'), abs, bytes: st.size });
    }
  };
  walk(root, 0);
  out.truncated = truncated;
  return out;
}

/** 测试用：直接验证文件遍历/预算逻辑（生产代码不要用）。 */
export function __walkFilesForTest(root, opts = {}) {
  return walkFiles(root, opts);
}

function dirSize(files) {
  return files.reduce((n, f) => n + f.bytes, 0);
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function moduleKey(kind, dir) { return `${kind}:${dir}`; }

function kindBase(kind) { return kind === 'plugin' ? PLUGINS_DIR : SKILLS_DIR; }

function safeRel(rel) {
  const s = String(rel || '').replace(/\\/g, '/');
  if (!s || s.startsWith('/') || /^[a-zA-Z]:/.test(s) || s.split('/').includes('..')) return '';
  return s;
}

/* ── 导出 ───────────────────────────────────────────────────────────────── */

/** 列出可打包的扩展与数据类别（含体积，供界面显示"这个有多大"）。 */
export function listBundleOptions() {
  const modules = [];
  for (const kind of ['skill', 'plugin']) {
    const base = kindBase(kind);
    let ents = [];
    try { ents = fs.readdirSync(base, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const dir = path.join(base, e.name);
      const m = readManifest(dir);
      if (!m) continue;
      const files = walkFiles(dir);
      modules.push({
        key: moduleKey(kind, e.name),
        kind,
        dir: e.name,
        id: String(m.manifest.id || e.name),
        name: String(m.manifest.name || e.name),
        version: String(m.manifest.version || ''),
        description: String(m.manifest.description || '').slice(0, 140),
        builtin: isBuiltinModuleDir(e.name),
        files: files.length,
        bytes: dirSize(files)
      });
    }
  }
  modules.sort((a, b) => (Number(a.builtin) - Number(b.builtin)) || a.name.localeCompare(b.name));

  const data = DATA_CATEGORIES.map((c) => {
    let files = 0;
    let bytes = 0;
    // 2026-11-25 修（审计 #17）：把截断计数暴露给界面（bundle.js 内即可，不需改 UI 文件）。
    const truncated = { byFileCount: 0, byTotalBytes: 0, byLargeFile: 0, byDepth: 0 };
    for (const d of c.dirs) {
      const list = walkFiles(path.join(DATA_DIR, d));
      files += list.length;
      bytes += dirSize(list);
      if (list.truncated) for (const k of Object.keys(truncated)) truncated[k] += list.truncated[k] || 0;
    }
    for (const f of c.files) {
      try {
        const st = fs.statSync(path.join(DATA_DIR, f));
        if (st.isFile()) { files += 1; bytes += st.size; }
      } catch { /* 不存在 */ }
    }
    return { key: c.key, label: c.label, desc: c.desc, files, bytes, truncated };
  });

  return { ok: true, modules, data, exportsDir: EXPORT_ROOT, importDir: IMPORT_ROOT };
}

/**
 * 打包。
 * @param {{modules?: string[], data?: string[]|Record<string,boolean>, note?: string, appVersion?: string}} opts
 * @returns {{ok:true, file:string, name:string, bytes:number, modules:number, dataFiles:number}}
 */
export function exportBundle({ modules = [], data = [], note = '', appVersion = '' } = {}) {
  const picked = new Set((Array.isArray(modules) ? modules : []).map(String));
  const dataKeys = new Set(
    (Array.isArray(data) ? data : Object.keys(data || {}).filter((k) => data[k])).map(String)
  );
  if (!picked.size && !dataKeys.size) {
    return { ok: false, error: '没有勾选任何内容（至少选一个扩展或一类数据）' };
  }
  // 2026-12-06：只在确实导出含正文的数据时才收集成员名，避免无谓扫盘。
  const knownNames = (dataKeys.has('messages') || dataKeys.has('memory')
    || dataKeys.has('reminders') || dataKeys.has('stickers'))
    ? collectKnownNames()
    : null;

  const entries = [];
  const manifestModules = [];
  let dataFiles = 0;
  // 2026-11-25 修（审计 #17）：汇总各目录 walkFiles 的截断计数，写进 manifest 与返回值。
  const truncated = { byFileCount: 0, byTotalBytes: 0, byLargeFile: 0, byDepth: 0 };
  const noteTruncation = (list) => {
    if (!list?.truncated) return;
    for (const k of Object.keys(truncated)) truncated[k] += Number(list.truncated[k]) || 0;
  };

  for (const key of picked) {
    const [kind, dir] = String(key).split(':');
    if (kind !== 'skill' && kind !== 'plugin') continue;
    if (!dir || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(dir)) continue;
    const base = path.join(kindBase(kind), dir);
    if (!fs.existsSync(base)) continue;
    const m = readManifest(base);
    if (!m) continue;
    const files = walkFiles(base);
    noteTruncation(files);
    if (!files.length) continue;
    const prefix = `modules/${kind}s/${dir}/`;
    for (const f of files) {
      entries.push({ name: prefix + f.rel, data: fs.readFileSync(f.abs) });
    }
    manifestModules.push({
      key: moduleKey(kind, dir),
      kind,
      dir,
      id: String(m.manifest.id || dir),
      name: String(m.manifest.name || dir),
      version: String(m.manifest.version || ''),
      files: files.length,
      bytes: dirSize(files)
    });
  }

  const manifestData = [];
  for (const cat of DATA_CATEGORIES) {
    if (!dataKeys.has(cat.key)) continue;
    let n = 0;
    let bytes = 0;
    for (const d of cat.dirs) {
      const root = path.join(DATA_DIR, d);
      const files = walkFiles(root);
      noteTruncation(files);
      for (const f of files) {
        // BUGHUNT-T1 BUG-1：只对含 PII 的三类数据脱敏（会话/印象/提醒），
        // 用量统计等不含个人信息的文件保持原样，避免破坏数值精度。
        const needRedact = d === 'messages' || d === 'memory';
        try {
          entries.push({
            name: `data/${d}/${needRedact ? redactBundlePath(f.rel) : f.rel}`,
            data: needRedact ? redactBundleFile(f.abs, f.rel, knownNames) : fs.readFileSync(f.abs)
          });
          n += 1;
          bytes += f.bytes;
        } catch (e) {
          console.error(`[bundle] 跳过读取失败的数据文件 ${f.rel}：${String(e?.message ?? e)}`);
        }
      }
    }
    for (const f of cat.files) {
      const abs = path.join(DATA_DIR, f);
      try {
        const st = fs.statSync(abs);
        if (!st.isFile()) continue;
        // 提醒文本可能含真名/手机号/QQ 号；用量统计带群号 key；表情配置带
        // 添加者 QQ 号与本机用户目录 —— 三类都必须脱敏。
        const needRedact = ['reminders', 'usage', 'stickers'].includes(cat.key);
        try {
          entries.push({ name: `data/${f}`, data: needRedact ? redactBundleFile(abs, f, knownNames) : fs.readFileSync(abs) });
          n += 1;
          bytes += st.size;
        } catch (e) {
          console.error(`[bundle] 跳过读取失败的数据文件 ${f}：${String(e?.message ?? e)}`);
        }
      } catch { /* 不存在 */ }
    }
    if (n) {
      dataFiles += n;
      manifestData.push({ key: cat.key, label: cat.label, files: n, bytes });
    }
  }

  if (!entries.length) return { ok: false, error: '勾选的内容都是空的，没有可打包的文件' };

  const createdAt = new Date().toISOString();
  const manifest = {
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    createdAt,
    appVersion: String(appVersion || ''),
    note: String(note || '').slice(0, 500),
    modules: manifestModules,
    data: manifestData,
    // 2026-11-25 修（审计 #17）：被上限跳过的文件不再静默消失，接收端可据此提示不完整。
    truncated,
    // 写进包里的一行承诺：接收端可以据此告诉用户"里面没有凭据"
    excludes: ['config.json（含 API Key / QQ 号 / 网关 token）', 'plugin-data（插件私有存储，可能含账号凭据）',
      'logs / cache / *.lock（运行态）']
  };

  const zip = buildZip([
    { name: 'bundle.json', data: JSON.stringify(manifest, null, 2) },
    ...entries
  ]);
  if (zip.length > MAX_BUNDLE_ZIP_BYTES) {
    return { ok: false, error: `包体积 ${(zip.length / 1048576).toFixed(1)}MB 超过上限 ${Math.round(MAX_BUNDLE_ZIP_BYTES / 1048576)}MB，请减少勾选项` };
  }

  fs.mkdirSync(EXPORT_ROOT, { recursive: true });
  // ⚠️ 2026-11-25 修（审计 #16）：stamp() 只到分钟，同一分钟导出两次后一个会静默覆盖前一个。
  //   补上秒 + 随机段（与 import-bundles 的 manual-<ts>-<rand> 同口径），同分钟内多次导出互不覆盖。
  const name = `qqagent-bundle-${stamp()}-${String(new Date().getSeconds()).padStart(2, '0')}-${crypto.randomBytes(3).toString('hex')}.zip`;
  const file = path.join(EXPORT_ROOT, name);
  fs.writeFileSync(file, zip);
  logger.info('bundle', `导出整包：${name}（${manifestModules.length} 个扩展 / ${dataFiles} 个数据文件 / ${(zip.length / 1024).toFixed(0)}KB）`);
  return {
    ok: true,
    file,
    name,
    bytes: zip.length,
    modules: manifestModules.length,
    dataFiles,
    truncated,
    manifest
  };
}

/* ── 接收 ───────────────────────────────────────────────────────────────── */

function newBundleId() {
  const p = (n) => String(n).padStart(2, '0');
  const d = new Date();
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${crypto.randomBytes(2).toString('hex')}`;
}

/** 只保留最近 N 个解包临时区，避免 data 目录越堆越大。 */
function pruneImportRoot(keep = 5) {
  try {
    // 2026-11-29（BACKUP-4）：导入跨 await rebuildChat（秒级）期间，另一次
    // inspect 触发的 prune 会把正在读取的源解包目录删掉 —— 导入一半报
    // 「源文件读取失败」，用户处在"已备份+写了一半"的不完整状态。
    // 正在导入的源 data 目录是 <IMPORT_ROOT>/<bundleId>/data，其父目录名即
    // bundleId；清理时无条件保留它（连同 manual 副本），等导入结束后下次再清。
    const activeSrc = getActiveImportSource();
    const activeBundle = activeSrc ? path.basename(path.dirname(activeSrc)) : '';
    const ents = fs.readdirSync(IMPORT_ROOT, { withFileTypes: true })
      // 2026-11-25 修（P2）：旧实现只清理解包目录，漏掉了 inspectBundle 从
      // 外部路径导入时复制进来的 manual-*.zip（桌面端选文件/拖放是常态路径）。
      // 这些副本单包可达 256MB、永不删除，多次导入会占满磁盘。把文件也纳入
      // 按 mtime 保留最近 keep 个的清理范围（只认 manual-*.zip，不误删其它）。
      .filter((e) => e.isDirectory() || /^manual-[\w-]+\.zip$/i.test(e.name))
      // BACKUP-4：正在导入的 bundle 绝不清理；其余按 mtime 排序。
      .filter((e) => !(activeBundle && e.name === activeBundle))
      .map((e) => ({ name: e.name, at: fs.statSync(path.join(IMPORT_ROOT, e.name)).mtimeMs }))
      .sort((a, b) => b.at - a.at);
    for (const e of ents.slice(keep)) {
      fs.rmSync(path.join(IMPORT_ROOT, e.name), { recursive: true, force: true });
    }
  } catch { /* 清理失败不影响本次接收 */ }
}

/**
 * 检查一个包并解到临时区（不安装任何东西）。
 *
 * @param {{filePath?:string, buffer?:Buffer}} src 二选一；filePath 是主路径
 *   （存档包动辄几十 MB，走 HTTP upload 会撞 readBody 的上限，本机直接读盘更实在）。
 * @returns {{ok:true, bundleId:string, manifest:object, modules:Array, data:Array, scan:object}}
 */
export function inspectBundle({ filePath = '', buffer = null } = {}) {
  let p = String(filePath || '').trim();
  let buf = buffer;
  // 外部路径（桌面端选择/拖放）的包：先读入内存并完成全部校验，最后才复制到
  // import-bundles 留档。旧实现是“先 copyFileSync 再解析”，任何非 zip / 无
  // bundle.json 的误选都会在 data/import-bundles 留下一个最多 256MB 的副本，
  // 且失败路径永远不清理 —— 反复点错即可把磁盘填满。
  let externalSource = false;
  if (!Buffer.isBuffer(buf)) {
    if (!p) return { ok: false, error: '缺少包文件路径' };
    // 2026-11-28 修（P2）：不接受 UNC / 设备路径 —— Windows 上 realpath/stat 会
    //   发起 SMB 连接（NTLM 凭据泄露风险）并可能长时间卡住主进程。
    if (/^[\\/]{2}/.test(p) || /^[A-Za-z]:[\\/]?$/.test(p)) {
      return { ok: false, error: '不支持网络共享、设备或盘符根路径，请选择具体的 zip 文件' };
    }
    const abs = path.resolve(p);
    // 只允许读导出 / 导入目录里的包：这条接口此前直接 resolve + readFile，
    // 任意绝对路径都能读，错误还把绝对路径回给调用方（2026-11-16 审计修）。
    let real;
    try { real = fs.realpathSync(abs); }
    catch { return { ok: false, error: '文件不存在或不可读' }; }
    if (!READ_ROOTS().some((root) => pathWithin(real, root))) {
      // 2026-11-22 修（P1-23）：桌面端「选择 zip 文件」/拖放拿到的是用户
      //   任意目录下的真实路径。现在先只做大小/普通文件校验并读入内存，
      //   等 bundle.json / 格式全部验证通过后才落一份 manual-*.zip 留档。
      let st0 = null;
      try { st0 = fs.statSync(real); } catch { return { ok: false, error: '文件不存在或不可读' }; }
      if (!st0.isFile()) return { ok: false, error: '文件不存在或不是普通文件' };
      if (st0.size > MAX_BUNDLE_ZIP_BYTES) {
        return { ok: false, error: `包体积 ${(st0.size / 1048576).toFixed(1)}MB 超过上限 ${Math.round(MAX_BUNDLE_ZIP_BYTES / 1048576)}MB` };
      }
      externalSource = true;
    }
    let st = null;
    try { st = fs.statSync(real); } catch { /* 不存在 */ }
    if (!st || !st.isFile()) return { ok: false, error: '文件不存在或不是普通文件' };
    if (st.size > MAX_BUNDLE_ZIP_BYTES) {
      return { ok: false, error: `包体积 ${(st.size / 1048576).toFixed(1)}MB 超过上限 ${Math.round(MAX_BUNDLE_ZIP_BYTES / 1048576)}MB` };
    }
    buf = fs.readFileSync(real);
    p = real;
  }
  if (!buf.length) return { ok: false, error: '包是空的' };
  // stat 与 readFile 之间文件仍可能被替换/增长；以实际读到的字节再复核一次上限。
  if (buf.length > MAX_BUNDLE_ZIP_BYTES) {
    return { ok: false, error: `包体积 ${(buf.length / 1048576).toFixed(1)}MB 超过上限 ${Math.round(MAX_BUNDLE_ZIP_BYTES / 1048576)}MB` };
  }

  let entries = [];
  try {
    entries = parseZip(buf, { maxFiles: BUNDLE_MAX_FILES, maxTotal: BUNDLE_MAX_TOTAL });
  } catch (e) {
    return { ok: false, error: `不是有效的压缩包：${e.message}` };
  }

  const bj = entries.find((e) => e.name === 'bundle.json');
  if (!bj) {
    return {
      ok: false,
      error: '这个包里没有 bundle.json —— 它不是「整包」（可能是单个扩展包或普通 zip）。'
        + '单个扩展请用锻造台的「改别人的包」导入。'
    };
  }
  let manifest = null;
  try {
    manifest = JSON.parse(bj.data.toString('utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    return { ok: false, error: `bundle.json 不是合法 JSON：${e.message}` };
  }
  if (!manifest || manifest.format !== BUNDLE_FORMAT) {
    return { ok: false, error: `不是本程序的整包（format=${manifest?.format ?? '缺失'}）` };
  }
  if (Number(manifest.version) > BUNDLE_VERSION) {
    return { ok: false, error: `包格式版本 ${manifest.version} 比本机支持的 ${BUNDLE_VERSION} 新，请升级应用后再接收` };
  }

  const bundleId = newBundleId();
  const root = path.join(IMPORT_ROOT, bundleId);
  let files = 0;
  let bytes = 0;
  try {
    fs.mkdirSync(root, { recursive: true });
    for (const e of entries) {
      // 2026-11-29（BACKUP-1）：bundle.json 必须解包到 <root>/bundle.json。
      // migrate.js 用它的 createdAt|appVersion|note 当**稳定来源指纹**做整包重复导入
      // 去重。旧实现 continue 跳过它，导致指纹永远回落到随机临时目录 → 同一 zip
      // 每次 inspect 指纹都不同 → 重复导入时 costGuard / telemetryTotals 终身累计
      // 反复翻倍（42→84→126）。inspect 上方已校验过 manifest，这里落盘可靠。
      const rel = safeRel(e.name);
      if (!rel) continue;
      const dest = path.join(root, ...rel.split('/'));
      const relCheck = path.relative(root, dest);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, e.data);
      files += 1;
      bytes += e.data.length;
    }
  } catch (e) {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
    return { ok: false, error: `解包失败：${e.message}` };
  }

  // 以**磁盘上实际存在的目录**为准列模块（不照抄清单：清单可能被改过，
  // 而且用户要看到的是"这个包里真的有什么可以装"）。
  const modules = [];
  for (const kind of ['skill', 'plugin']) {
    const base = path.join(root, 'modules', `${kind}s`);
    let ents = [];
    try { ents = fs.readdirSync(base, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      const dir = path.join(base, e.name);
      const m = readManifest(dir);
      if (!m) continue;
      const list = walkFiles(dir);
      const declared = (manifest.modules || []).find((x) => x.dir === e.name && x.kind === kind) || null;
      modules.push({
        key: moduleKey(kind, e.name),
        kind,
        dir: e.name,
        id: String(m.manifest.id || e.name),
        name: String(m.manifest.name || e.name),
        version: String(m.manifest.version || ''),
        description: String(m.manifest.description || '').slice(0, 140),
        files: list.length,
        bytes: dirSize(list),
        declaredVersion: declared ? String(declared.version || '') : ''
      });
    }
  }

  // 数据侧复用 migrate 的扫描：能给出"源有几条 / 目标有几条 / 会多出多少"，
  // 接收端据此决定要不要导、导哪些会话。
  // 只有模块、没有数据的包是合法形态（有人只想送扩展）—— 不要把它报成"扫描失败"。
  const dataRoot = path.join(root, 'data');
  let scan = null;
  if (fs.existsSync(dataRoot)) {
    try {
      scan = scanSource(dataRoot);
    } catch (e) {
      scan = { ok: false, error: String(e?.message ?? e) };
    }
  } else {
    scan = { ok: true, messages: [], memory: { available: false, chats: [] }, stats: [], excluded: [] };
  }

  // 外部来源的包在全部校验、解包完成后再留档；校验失败时不会产生任何副本。
  // 复制失败不阻断接收（副本只是留档），但半截文件要删掉。
  if (externalSource) {
    let copied = '';
    try {
      fs.mkdirSync(IMPORT_ROOT, { recursive: true });
      copied = path.join(IMPORT_ROOT,
        `manual-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}.zip`);
      fs.writeFileSync(copied, buf);
      p = copied;
    } catch (error) {
      if (copied) { try { fs.rmSync(copied, { force: true }); } catch { /* ignore */ } }
      logger.warn('bundle', `外部包留档失败（不影响本次接收）：${String(error?.message ?? error)}`);
    }
  }
  pruneImportRoot();
  logger.info('bundle', `接收整包：${p || '(upload)'} → ${bundleId}（${modules.length} 个扩展 / ${files} 个文件 / ${(bytes / 1024).toFixed(0)}KB）`);
  return {
    ok: true,
    bundleId,
    manifest: {
      createdAt: manifest.createdAt || '',
      appVersion: manifest.appVersion || '',
      note: manifest.note || '',
      modules: manifest.modules || [],
      data: manifest.data || [],
      excludes: manifest.excludes || [],
      // 2026-11-29（BACKUP-3）：bundle.json 里如实写了导出时被上限截断的文件数，
      // 但这里此前只挑了几个字段，把 truncated 丢了 —— 接收端 UI 拿不到，
      // 无法提示"这个包不完整"。原样带回（老包没有该字段则用全零兜底）。
      truncated: manifest.truncated || { byFileCount: 0, byTotalBytes: 0, byLargeFile: 0, byDepth: 0 }
    },
    modules,
    data: (manifest.data || []).map((d) => ({
      ...d,
      // 2026-11-23 修（P2）：file-only 类别（用量/提醒/表情）原来只查 dirs，
      //   永远 present:false，检查结果与实际包内容矛盾。目录或文件任一存在即算有。
      present: fs.existsSync(path.join(root, 'data')) && (() => {
        const cat = DATA_CATEGORIES.find((c) => c.key === d.key);
        if (!cat) return false;
        const dirs = cat.dirs || [];
        const files = cat.files || [];
        return dirs.some((dir) => fs.existsSync(path.join(root, 'data', dir)))
          || files.some((f) => fs.existsSync(path.join(root, 'data', f)));
      })()
    })),
    files,
    bytes,
    scan
  };
}

/** 取某个模块的独立 zip（交给 forge.import-zip：它会剥层、校验、写暂存区）。 */
export function moduleZipOf(bundleId, key) {
  const id = String(bundleId || '').replace(/[^a-zA-Z0-9-]/g, '');
  const [kind, dir] = String(key || '').split(':');
  if (!id || (kind !== 'skill' && kind !== 'plugin') || !dir) return null;
  // 与 exportBundle:228 同口径：dir 必须是单段安全名字。
  // 原来零校验允许 `plugin:../../..` 逃出 IMPORT_ROOT 把任意目录打进草稿，
  // 锻造台面板可读 = 持控制台令牌即可读任意文件（R14 P2）。
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(dir)) return null;
  const modulesRoot = path.join(IMPORT_ROOT, id, 'modules', `${kind}s`);
  const base = path.join(modulesRoot, dir);
  const rel = path.relative(modulesRoot, base);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  if (!fs.existsSync(base)) return null;
  const files = walkFiles(base);
  if (!files.length) return null;
  return buildZip(files.map((f) => ({ name: f.rel, data: fs.readFileSync(f.abs) })));
}

/** 数据侧的"源目录"：结构上等同另一个实例的 data，可直接喂给 migrate。 */
export function dataDirOf(bundleId) {
  const id = String(bundleId || '').replace(/[^a-zA-Z0-9-]/g, '');
  return path.join(IMPORT_ROOT, id, 'data');
}

/** 丢弃解包临时区（用户取消 / 装完清理）。 */
export function discardBundle(bundleId) {
  const id = String(bundleId || '').replace(/[^a-zA-Z0-9-]/g, '');
  if (!id) return { ok: false, error: '缺少 bundleId' };
  try { fs.rmSync(path.join(IMPORT_ROOT, id), { recursive: true, force: true }); }
  catch (e) { return { ok: false, error: `清理失败：${e.message}` }; }
  return { ok: true };
}
