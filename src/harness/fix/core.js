// 自动修复的**行为层**：工单存储、暂存区、快照、落地、回滚、路径分级。
//
// ── 为什么单独一个插件，而不是塞进 self-doctor ──
//   self-doctor 的清单与文件头都写死「全程只读，不写任何被检对象」，
//   把写能力塞进去会直接违背它自己的身份契约（而"扩展契约自洽"正是 self-doctor 自己查的东西）。
//   本项目约定每个扩展自包含、不跨插件 import —— 所以修复能力独立成 self-fix，
//   通过软依赖 api.capability('doctor.report' / 'doctor.scan-project') 取诊断信息。
//
// ── 红线（与 forge-tools.js 同构，方向是"写"）──
//   1. 所有写盘只落在 <DATA_DIR>/plugin-data/self-fix/ 之下（暂存区 / 快照 / 工单 / 沙箱）。
//      绝不写 plugins/ 之外…… 更准确地说：**只有 fix.commit 这一个函数**才允许
//      把暂存区内容搬回真实路径，且搬运前必须先落快照 + fsync。
//   2. 路径解析四道闸：语法干净 → 无 `..` / 绝对路径 → realpath 后仍在允许根内 → 后缀白名单。
//   3. 分级：L0 元部件一票否决（连人工都不能一键放行）。
//
// ⚠️ 这里拦得住"路径逃逸"，拦不住"改动本身有问题" —— 后者靠 checks.js 的协议闸 + 人工闸。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
// 内置基线重算：fix.commit / fix.rollback 动到内置模块目录时，把指纹刷新回
// builtin-modules.json（不管的话，下轮热重扫会把改动过的内置模块当"占名顶替"拦下）。
// 细节见 plugin-loader.js 的 refreshBuiltinEntry 注释（2026-10-08 修的闭环缺口）。
import { refreshBuiltinEntry } from '../../plugin-loader.js';

// ── 允许写入的后缀 ────────────────────────────────────────────────────────
export const ALLOWED_EXT = /\.(js|mjs|cjs|json|md|txt|css|html|yml|yaml)$/i;

/**
 * L0「元部件」—— 一票否决，模型不得修改。
 *
 * 判据不是"重要"，而是**「模型若能改它，就等于改掉了约束本身」**：
 *   · 本模块自身（self-fix）：能改自己就能拆掉闸门与令牌校验；
 *   · 闸门（extension-forge/gate.js）与协议闸（checks.js）：规则本体；
 *   · 体检/取证（self-doctor）：能改它就能让"问题清单"失真；
 *   · 加载器沙箱与清单校验（plugin-loader.js）：能改它就能让写盘不受限；
 *   · 审计、备份、暂存目录：能改它们就能抹掉痕迹。
 */
export const L0_PREFIXES = [
  // 内置化之后本模块住在 src/harness/ 下（2026-10-21 迁移），旧 plugins/ 路径
  // 2026-10-28 已清理 —— 但两条都留着：老安装形态里可能还有残留副本，
  // 而"模型不许改闸门"这条不因目录搬家而失效。改这份清单本身也在禁区里。
  'src/harness/fix/',
  'src/harness/doctor/',
  'src/harness/forge/gate.js',
  // ⚠️ 2026-10-28 修（审计 H3）：原清单只到 gate.js，漏了**闸门的注册链与调用链**。
  //    · src/harness/index.js      —— 内置模块的注册入口（MODULES 表决定加载谁）；
  //                                   改它就能把 self-fix 换成自己的实现，闸门整体失效。
  //    · src/harness/forge/index.js —— 闸门的唯一调用方（落地/升级都从这里过）；
  //    · src/harness/forge/forge-tools.js —— 草稿路径四道闸与写盘限额的实现。
  //    · src/harness/dev/          —— 工单执行器（唯一 spawn 真实命令的通道），
  //                                   改它等于拿到不受闸门约束的任意命令执行。
  //    判据仍是同一条：**模型若能改它，就等于改掉了约束本身**。
  'src/harness/index.js',
  'src/harness/forge/index.js',
  'src/harness/forge/forge-tools.js',
  'src/harness/dev/',
  'plugins/self-fix/',
  'plugins/self-doctor/',
  'plugins/extension-forge/gate.js',
  'src/plugin-loader.js'
];

/**
 * data scope 下的内部元数据/审计目录同样是 L0：
 *   · self-fix 的 fixes/staging/backups 是工单与回滚依据；
 *   · self-doctor 的 last-report/acked 是体检结论；
 *   · extension-forge 的 staging/backups 是扩展锻造的草稿与快照；
 *   · cache-guard 的 stats 是缓存事实源；
 *   · dev-orders 是命令工单。
 * 这些路径若只按 `plugin-data/` 判 L3，模型就能用一次 `scope:'data'` 的
 * 提案改写审计、批准/验证状态或体检结果，绕过 source 侧的 L0 语义。
 */
export const L0_DATA_PREFIXES = [
  'plugin-data/self-fix/',
  'plugin-data/self-doctor/',
  'plugin-data/extension-forge/',
  'plugin-data/cache-guard/',
  'plugin-data/dev-orders/',
  'plugin-data/account-pool/'
];

/** 凭据类路径：既不读也不写（P4）。 */
const CREDENTIAL_RE = /(^|\/)(account\.json|config\.json|\.env|credentials?\.json)$|\.env$/i;

/**
 * 给一个项目内相对路径定级。
 * L0 元部件 / L1 核心 / L2 扩展 / L3 配置 / L4 本模块数据。
 */
export function classify(rel) {
  let p = String(rel || '').replace(/\\/g, '/');
  // ⚠️ 归一化必须在比对之前（2026-10-28 审计实测）：原来直接拿原串 startsWith，
  //    于是 `./src/harness/fix/core.js`、`src//harness/fix/core.js`、
  //    `src/./harness/fix/core.js`、`SRC/HARNESS/FIX/core.js` 全部落到下面的 L1 兜底，
  //    而 resolveTarget 的 path.join 仍会解析到同一个真实文件 —— 等于给模型留了
  //    "换个写法就能改闸门本身"的一条路。posix.normalize 折叠 ./ // 与 . 段，
  //    toLowerCase 对齐 Windows 大小写不敏感的文件系统。
  try { p = path.posix.normalize(p); } catch { /* 归一化失败就按原串判定 */ }
  const lower = p.toLowerCase();
  if (L0_PREFIXES.some((x) => lower === x.toLowerCase() || lower.startsWith(x.toLowerCase()))) return 'L0';
  if (L0_DATA_PREFIXES.some((x) => lower === x.toLowerCase() || lower.startsWith(x.toLowerCase()))) return 'L0';
  if (/^plugin-data\//.test(p)) return 'L3';
  if (/^(config|prices|version)\b/.test(p)) return 'L3';
  if (/^plugins\//.test(p) || /^skills\//.test(p)) return 'L2';
  if (/^(src|ui|electron)\//.test(p)) return 'L1';
  return 'L1';   // 其余一律按核心对待（从严）
}

/**
 * 「运行态用户数据」禁区（P5）。
 * 判据：这是**用户的资产**，不是程序的逻辑 —— 改坏了不可逆，而且正确做法是走
 * 既有的迁移/导入通道（那些通道自带备份与回滚），不是让修复链路顺手改。
 */
export function isUserDataPath(rel) {
  const p = String(rel || '').replace(/\\/g, '/');
  // 2026-12-06（审计 P1）：黑名单曾漏 messages / memory-v3 / usage-* / telemetry-*
  // / stickers.json / session-groups.json / cache-warm-prefix.json。这些全部是
  // 用户资产或运行态索引，修复链路不应以“顺手改数据”为由覆盖。
  return /^(chats|messages|memory|memory-v3|sessions|archive|logs|import-backups|usage(?:-|\/|$)|usage-ledger|telemetry(?:-|\.|\/|$)|stickers(?:\.|\/|$)|session-groups(?:\.|\/|$)|cache-warm-prefix(?:\.|\/|$)|ui)(?:\/|\.|$)/i.test(p);
}

/**
 * data scope 的正向白名单：只允许写 plugin-data/<插件 id>/ 下的文件。
 * 这样 messages、memory-v3、usage-*、根目录 config/索引文件默认都不可写；
 * L0_DATA_PREFIXES 再对内部元数据目录做一票否决。
 */
function isSafeDataWritePath(rel) {
  const p = String(rel || '').replace(/\\/g, '/');
  if (!/^plugin-data\/[A-Za-z0-9][A-Za-z0-9._-]*\/.+$/.test(p)) return false;
  if (p.split('/').includes('..')) return false;
  return true;
}

// ── 路径与目录 ────────────────────────────────────────────────────────────
//
// 统一寻址：{ scope:'code'|'data', path:'...' }
//   code → appRoot 之内（src / ui / plugins / skills / electron）
//   data → 只允许 DATA_DIR/plugin-data/<插件 id>/**（见 isSafeDataWritePath）

export function ensureDir(d) {
  fs.mkdirSync(d, { recursive: true });
  return d;
}

export function fixesDir(root) { return path.join(root, 'fixes'); }
export function stagingDir(root, id) { return path.join(root, 'staging', id); }
export function sandboxDir(root, id) { return path.join(root, 'sandbox', id); }
export function backupDir(root, id) { return path.join(root, 'backups', id); }

export function recordFile(root, id) { return path.join(fixesDir(root), `${sanitizeId(id)}.json`); }
export function verifyFile(root, id) { return path.join(fixesDir(root), `${sanitizeId(id)}.json`).replace(/\.json$/, '.verify.json'); }

export function sanitizeId(id) {
  const s = String(id || '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!s || s.includes('..')) return 'fix';
  return s.slice(0, 64);
}

export function newFixId() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const ts = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `${ts}-${crypto.randomBytes(2).toString('hex')}`;
}

export function newApprovalToken() {
  return crypto.randomBytes(12).toString('hex');
}

/**
 * 把一个 { scope, path } 解析成绝对路径，并做四道闸。
 * 返回 { ok, abs, scope, rel } 或 { ok:false, error }。
 */
export function resolveTarget(root, appRoot, dataRoot, target) {
  const scope = target?.scope === 'data' ? 'data' : 'code';
  const raw = String(target?.path || '').trim().replace(/\\/g, '/');
  if (!raw) return { ok: false, error: '路径为空' };
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return { ok: false, error: '只接受相对路径' };
  if (raw.split('/').includes('..')) return { ok: false, error: '路径中不允许 ..' };
  if (/(^|\/)(node_modules|\.git)(\/|$)/.test(raw)) return { ok: false, error: '不允许触碰 node_modules / .git' };
  const abs0 = path.join(scope === 'code' ? appRoot : dataRoot, raw);

  // L0 一票否决发生在解析阶段：连暂存都不许，谈不上落地
  const level = classify(scope === 'code' ? raw : `plugin-data/${raw}`.replace(/^plugin-data\/plugin-data\//, 'plugin-data/'));
  if (level === 'L0') {
    return { ok: false, error: `L0 元部件禁止修改（${raw}）—— 模型若能改闸门/审计/加载器，等于约束失效`, level };
  }
  if (CREDENTIAL_RE.test(raw)) return { ok: false, error: `凭据类文件禁止读写（${raw}）`, level };
  if (scope === 'data' && !isSafeDataWritePath(raw)) {
    return { ok: false, error: `data scope 只允许写 plugin-data/<插件 id>/ 下的文件（${raw}）`, level };
  }
  if (scope === 'data' && isUserDataPath(raw.replace(/^plugin-data\//, ''))) {
    return { ok: false, error: `运行态用户数据禁止修改（${raw}）—— 请走既有的迁移/导入通道`, level };
  }
  if (!ALLOWED_EXT.test(raw)) return { ok: false, error: `后缀不允许（允许 ${ALLOWED_EXT}）`, level };

  // realpath：父目录可能被建成符号链接指向外面
  const probe = nearestExisting(abs0);
  if (probe) {
    let real, base;
    try { real = fs.realpathSync(probe); } catch { return { ok: false, error: '路径不存在' }; }
    try { base = fs.realpathSync(scope === 'code' ? appRoot : dataRoot); } catch { base = null; }
    if (base) {
      const r = path.relative(base, real);
      if (r.startsWith('..') || path.isAbsolute(r)) return { ok: false, error: '路径解析后越出允许根（疑似符号链接逃逸）' };
    }
  }
  return { ok: true, abs: abs0, scope, rel: raw, level };
}

function nearestExisting(abs) {
  let p = abs;
  for (let i = 0; i < 40; i++) {
    if (fs.existsSync(p)) return p;
    const up = path.dirname(p);
    if (up === p) return null;
    p = up;
  }
  return null;
}

/** 暂存区里一个目标文件的路径。 */
export function stagedPath(root, id, target) {
  const scope = target?.scope === 'data' ? 'data' : 'code';
  const raw = String(target?.path || '').replace(/\\/g, '/');
  return path.join(stagingDir(root, id), scope, ...raw.split('/').filter(Boolean));
}

/** 快照里一个原文件的路径。 */
export function backupPath(root, id, target) {
  const scope = target?.scope === 'data' ? 'data' : 'code';
  const raw = String(target?.path || '').replace(/\\/g, '/');
  return path.join(backupDir(root, id), scope, ...raw.split('/').filter(Boolean));
}

// ── 工单存储 ──────────────────────────────────────────────────────────────

export function readJsonSafe(f) {
  try {
    let t = fs.readFileSync(f, 'utf8');
    if (t.charCodeAt(0) === 0xFEFF) t = t.slice(1);
    return JSON.parse(t);
  } catch { return null; }
}

/** 原子写（tmp + rename），避免崩溃窗口写坏 JSON。 */
export function writeJsonAtomic(f, obj) {
  ensureDir(path.dirname(f));
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1), 'utf8');
  fs.renameSync(tmp, f);
}

export function readRecord(root, id) {
  return readJsonSafe(recordFile(root, id));
}

export function writeRecord(root, id, rec) {
  rec.updatedAt = Date.now();
  writeJsonAtomic(recordFile(root, sanitizeId(id)), rec);
  return rec;
}

export function readVerify(root, id) { return readJsonSafe(verifyFile(root, id)); }
export function writeVerify(root, id, data) { writeJsonAtomic(verifyFile(root, id), data); }

/** 列出全部工单（新的在前）。损坏的文件跳过但不隐藏 —— 计数里体现。 */
export function listRecords(root) {
  const dir = fixesDir(root);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return { records: [], corrupt: 0 }; }
  const records = [];
  let corrupt = 0;
  for (const n of names) {
    if (!n.endsWith('.json') || n.endsWith('.verify.json')) continue;
    const rec = readJsonSafe(path.join(dir, n));
    if (!rec || !rec.id) { corrupt++; continue; }
    records.push(rec);
  }
  records.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return { records, corrupt };
}

/** 删除一笔审计。**不连删快照** —— 快照是回滚的唯一依据，要删必须显式指定。 */
export function deleteRecord(root, id, { deleteBackup = false } = {}) {
  const rec = readRecord(root, id);
  if (!rec) return { ok: false, error: '工单不存在' };
  if (rec.status === 'committed' && !deleteBackup) {
    // 允许删审计、保留快照：只删 json，把"仍有快照"这件事写进删除账本
  }
  try { fs.rmSync(recordFile(root, id), { force: true }); } catch { /* ignore */ }
  try { fs.rmSync(verifyFile(root, id), { force: true }); } catch { /* ignore */ }
  try { fs.rmSync(stagingDir(root, id), { recursive: true, force: true }); } catch { /* ignore */ }
  try { fs.rmSync(sandboxDir(root, id), { recursive: true, force: true }); } catch { /* ignore */ }
  if (deleteBackup) {
    try { fs.rmSync(backupDir(root, id), { recursive: true, force: true }); } catch { /* ignore */ }
  }
  // 删除动作本身也要记账 —— 否则"审计被谁清了"无从追溯（审计系统的全部意义就是可追溯）
  try {
    ensureDir(fixesDir(root));
    fs.appendFileSync(path.join(root, 'fixes', '_deleted.log'),
      `${new Date().toISOString()}  delete  ${rec.id}  status=${rec.status}  snapshot=${deleteBackup ? 'removed' : 'kept'}  target=${rec?.target?.path || '?'}\n`,
      'utf8');
  } catch { /* ignore */ }
  return { ok: true, snapshotRemoved: !!deleteBackup };
}

/**
 * 按条件清理（dryRun 先给预览）。
 * 只自动清「未落地」的记录；committed 记录不自动删（快照还在，回滚能力要保住）。
 */
export function pruneRecords(root, { before = 0, status = '', maxRecords = 0, dryRun = false } = {}) {
  const { records } = listRecords(root);
  const doomed = [];
  // ① 按时间
  if (before > 0) {
    for (const r of records) {
      if (r.status === 'committed') continue;
      if ((r.createdAt || 0) < before) doomed.push(r);
    }
  }
  // ② 按状态
  if (status) {
    for (const r of records) {
      if (r.status === 'committed') continue;
      if (r.status === status && !doomed.includes(r)) doomed.push(r);
    }
  }
  // ③ 按条数（最旧的未落地记录优先）
  if (maxRecords > 0 && records.length > maxRecords) {
    const overflow = records.length - maxRecords;
    const pool = records.filter((r) => r.status !== 'committed' && !doomed.includes(r))
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    for (let i = 0; i < overflow && i < pool.length; i++) doomed.push(pool[i]);
  }
  if (dryRun) return { ok: true, dryRun: true, removed: doomed.length, ids: doomed.map((r) => r.id), kept: records.length - doomed.length };
  for (const r of doomed) deleteRecord(root, r.id, { deleteBackup: false });
  return { ok: true, dryRun: false, removed: doomed.length, ids: doomed.map((r) => r.id), kept: records.length - doomed.length };
}

// ── 文本比较（最小改动判定 / diff 展示）────────────────────────────────────

/** 多集差：返回 { added, removed } 行数（忽略纯空行差异的噪声）。 */
export function diffStat(oldText, newText) {
  const a = String(oldText ?? '').split('\n');
  const b = String(newText ?? '').split('\n');
  const count = (arr) => {
    const m = new Map();
    for (const l of arr) m.set(l, (m.get(l) || 0) + 1);
    return m;
  };
  const ma = count(a), mb = count(b);
  let added = 0, removed = 0;
  for (const [l, n] of mb) { const k = ma.get(l) || 0; if (n > k) added += n - k; }
  for (const [l, n] of ma) { const k = mb.get(l) || 0; if (n > k) removed += n - k; }
  return { added, removed, changed: added + removed, oldLines: a.length, newLines: b.length };
}

/** 生成可供 UI 展示的极简行级 diff（共同前后缀 + 中间块整体标注）。 */
export function simpleDiff(oldText, newText, ctx = 2) {
  const a = String(oldText ?? '').split('\n');
  const b = String(newText ?? '').split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head &&
         a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const out = [];
  const from = Math.max(0, head - ctx);
  for (let i = from; i < head; i++) out.push({ t: ' ', n: i + 1, s: a[i] });
  for (let i = head; i < a.length - tail; i++) out.push({ t: '-', n: i + 1, s: a[i] });
  for (let i = head; i < b.length - tail; i++) out.push({ t: '+', n: i + 1, s: b[i] });
  const toEnd = Math.min(a.length, a.length - tail + ctx);
  for (let i = a.length - tail; i < toEnd; i++) out.push({ t: ' ', n: i + 1, s: a[i] });
  return out;
}

export function sha1(s) {
  return crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 12);
}

/**
 * 把"本次落地 / 回滚触碰到的模块目录"里属于内置模块的那些，重算一遍基线指纹。
 * 只认 plugins/ 与 skills/ 下的一级目录（src/、ui/ 这些不在基线清单里，自然跳过）。
 * @returns {Array<{dir:string, files:number}>} —— 给上层记日志 / 测试断言用
 */
function refreshTouchedBuiltins(paths, appRoot) {
  const out = [];
  const dirs = new Set();
  for (const p of paths) {
    const m = /^(?:plugins|skills)\/([^/]+)\//.exec(String(p || '').replace(/\\/g, '/'));
    if (m) dirs.add(m[1]);
  }
  for (const d of dirs) {
    try {
      const r = refreshBuiltinEntry(d, { appRoot });
      if (r.ok && r.updated) out.push({ dir: d, files: r.files });
      // 2026-11-18 修（P2）：刷新失败原来完全静默。安装目录只读 / 文件被占用时，
      // 落地补丁的文件却没有对应基线 → 下一轮热重扫按"内容指纹失配"把它拦下，
      // 用户看到的只是"自动修复后插件没了"，提示还写成"触碰高危能力"。
      else if (!r.ok) {
        out.push({ dir: d, failed: true, reason: r.reason || '未知原因' });
        console.warn(`[fix] 内置基线刷新失败（${d}）：${r.reason || '未知原因'} —— 该模块下次热重扫可能被拒绝加载`);
      }
    } catch (e) {
      out.push({ dir: d, failed: true, reason: String(e?.message ?? e) });
      console.warn(`[fix] 内置基线刷新异常（${d}）：${e?.message ?? e}`);
    }
  }
  return out;
}

// ── 快照 / 落地 / 回滚 ───────────────────────────────────────────────────

/**
 * 原子落地单个文件：写 `<目标>.<pid>.tmp` → rename 覆盖，口径同 atomic-write.js。
 *
 * 2026-11-29（P3-7）：原来是 fs.copyFileSync(st, r.abs) 直接覆盖真实文件，
 * 崩溃/断电窗口内读者可能拿到半截源码（热重载会立刻加载它）。rename 在同一
 * 文件系统内是原子的，读者只会看到完整旧档或完整新档。保留 binary-safe
 * 的 copyFileSync 写临时文件（照搬字节，不改 BOM / 换行），失败清理临时文件。
 */
function atomicCopyFile(from, to) {
  const tmp = `${to}.${process.pid}.tmp`;
  const retryCodes = new Set(['EPERM', 'EBUSY', 'EEXIST']);
  const delays = [0, 10, 30, 60];
  try {
    fs.copyFileSync(from, tmp);
    try {
      const fd = fs.openSync(tmp, 'r');
      try { fs.fsyncSync(fd); } catch { /* 某些平台不支持，忽略 */ }
      fs.closeSync(fd);
    } catch { /* 备份/恢复仍以 rename 的原子性为主 */ }
    let last = null;
    for (let i = 0; i < delays.length; i += 1) {
      try {
        fs.renameSync(tmp, to);
        last = null;
        break;
      } catch (e) {
        last = e;
        if (!retryCodes.has(e?.code)) break;
        if (i < delays.length - 1 && delays[i]) {
          try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delays[i]); } catch { /* 平台不支持退避 */ }
        }
      }
    }
    if (last) throw last;
    return true;
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
}

/** 原子写快照/备份文件：临时文件 + fsync + rename，不能把“存在”当“完整”。 */
function atomicWriteBuffer(file, buf) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, buf);
    const fd = fs.openSync(tmp, 'r');
    try { fs.fsyncSync(fd); } catch { /* 某些平台不支持，忽略 */ }
    fs.closeSync(fd);
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
}

/**
 * 落地：**先快照，再写真实文件**。
 * 顺序不能反 —— 反了的话崩溃窗口会留下"改了一半且无法回滚"的状态。
 * 返回 { ok, files:[{scope,path,backupRel,hash,hashAfter,isNew}], written, error? }。
 * written 只含真正 rename 成功的文件，回滚与重试基线都只认它。
 */
export function commit(root, id, appRoot, dataRoot, rec, opts = {}) {
  const changes = rec?.proposal?.changes || [];
  if (!changes.length) return { ok: false, error: '没有改动可落地' };
  const files = [];
  const written = [];
  // ① 全部快照先落盘
  for (const c of changes) {
    const r = resolveTarget(root, appRoot, dataRoot, c);
    if (!r.ok) return { ok: false, error: `快照前解析失败：${r.error}` };
    const st = stagedPath(root, id, c);
    if (!fs.existsSync(st)) return { ok: false, error: `暂存区缺少文件：${c.path}（请先 apply）` };
    const exists = fs.existsSync(r.abs);
    const backupRel = backupPath(root, id, c);
    // 2026-11-25 修（P2）：部分落地后重试时，"上次新建并写入了一半"的文件现在
    // 已存在，旧实现会把它当成已有文件重新快照 → 回滚时把"部分落地的内容"写回，
    // 而不是删除这个本应不存在的文件，原始状态永久丢失。从上次 partial 快照里
    // 认出 isNew 文件，保留其"原本不存在"的语义，不建备份。
    const prevPartial = rec?.snapshot?.partial ? (rec.snapshot.files || []) : [];
    const wasNew = prevPartial.some((f) => f.path === r.rel && f.isNew === true);
    try {
      if (exists && !wasNew) {
        ensureDir(path.dirname(backupRel));
        // ⚠️ 2026-11-18 修（P1-4）：备份已存在时**绝不覆盖**。
        //   部分落地后用户再点一次「通过并落地」时，已经写入新内容的文件会被
        //   重新快照 —— 那正好把"改动前"的原件覆盖成"改动后"，这批文件从此
        //   永远回不去（整个 fix 子系统的卖点就是先快照再写）。
        //   跳过已存在的备份同时让"再次 commit"天然变成"接着写剩余文件"。
        if (!fs.existsSync(backupRel)) {
          const buf = fs.readFileSync(r.abs);
          // 2026-12-06（审计 P2）：备份必须 temp+fsync+rename。直接 writeFileSync
          // 在崩溃/部分写后留下一个“存在但截断”的备份，下一次 commit 会跳过它，
          // rollback 再把半截内容写回真实文件。
          atomicWriteBuffer(backupRel, buf);
        }
      }
    } catch (e) {
      return { ok: false, error: `快照失败：${c.path} —— ${e.message}` };
    }
    files.push({
      scope: r.scope, path: r.rel, level: r.level,
      backupRel: (exists && !wasNew) ? path.relative(root, backupRel).replace(/\\/g, '/') : null,
      hash: exists ? sha1(fs.readFileSync(r.abs, 'utf8')) : null,
      // wasNew 的文件即使现在已存在（上次部分落地写的），仍标记为新建 ——
      // 回滚时应删除而不是写回半截内容。
      isNew: !exists || wasNew
    });
  }
  // ② 快照齐了才写真实文件。先把“计划清单”交给调用方落盘 —— 进程在第一次
  //    write 前崩溃时，工单至少知道这次 commit 准备动哪些文件/备份在哪里。
  if (typeof opts.onProgress === 'function') {
    try { opts.onProgress({ phase: 'prepared', files: files.map((f) => ({ ...f })), written: [] }); }
    catch (e) { return { ok: false, files, written, error: `commit 进度落盘失败：${e?.message || e}` }; }
  }
  for (let i = 0; i < changes.length; i++) {
    const r = resolveTarget(root, appRoot, dataRoot, changes[i]);
    if (!r.ok) return { ok: false, files, written, error: r.error };
    const st = stagedPath(root, id, changes[i]);
    try {
      ensureDir(path.dirname(r.abs));
      // 2026-12-13（F2）：先记 staged 摘要，再写真实文件。写入成功后立刻把
      // written 推入清单，最后才回读计算 hashAfter —— 回读一次 EBUSY 不能
      // 让这次写入从清单里消失，否则 rollback 认为"没写过"，文件永久留下。
      const hashStaged = sha1(fs.readFileSync(st, 'utf8'));
      // 2026-11-29（P3-7）：temp + rename 原子落地，杜绝半截源码被热重载读到。
      atomicCopyFile(st, r.abs);
      const entry = { ...files[i], hashAfter: null, hashStaged };
      written.push(entry);
      // 2026-12-06（审计 P2）：记录写后 hash。重试时只对未写文件做基线复核；
      // 回滚只处理真正写过的文件，并校验当前内容仍是本工单写的。
      entry.hashAfter = sha1(fs.readFileSync(r.abs, 'utf8'));
      if (typeof opts.onProgress === 'function') {
        opts.onProgress({ phase: 'writing', files: files.map((f) => ({ ...f })), written: written.map((f) => ({ ...f })) });
      }
    } catch (e) {
      // 部分文件已落地：把已落盘的快照清单带回去，调用方必须写进工单记录，
      // 否则「快照已留，可回滚」只是空话（R14 P2）。
      return { ok: false, files, written, partial: true, error: `写盘失败：${changes[i].path} —— ${e.message}（快照已留，可回滚）` };
    }
  }
  // ③ 改动落在内置模块目录里 → 即时重算基线指纹（见文件头 import 处的注释）。
  const baseline = refreshTouchedBuiltins(files.map((f) => f.path), appRoot);
  return { ok: true, files, written, baseline };
}

/** 回滚：把快照写回；快照里没有的（新增文件）就删掉。 */
export function rollback(root, id, appRoot, dataRoot, rec) {
  const allFiles = rec?.snapshot?.files || [];
  // 2026-12-06（审计 P2）：新工单记录 written（真正写成功的文件）；旧记录没有
  // 该字段时退回 files，保持历史工单可回滚。不能把“计划中的新文件”当成已写。
  const snap = Array.isArray(rec?.snapshot?.written) ? rec.snapshot.written : allFiles;
  if (!snap.length) {
    // 只有 pending 计划、没有任何文件真正写成功：回滚是空操作，不应报“快照缺失”。
    if (rec?.snapshot?.pending === true) return { ok: true, restored: [], removed: [], baseline: [] };
    return { ok: false, error: '这个工单没有快照，无法回滚' };
  }
  const actions = [];
  // 2026-12-06（复核）：落地后被用户再次修改的文件**只跳过它自己**，不再整笔拒绝。
  //   旧实现遇到第一个 hash 冲突就 return，导致"部分落地"的工单既回不去冲突文件、
  //   也回不去其余已经写成功的文件，磁盘永久停在半状态。现在跳过冲突项、照常回滚
  //   其余，并把跳过清单带回去让界面提示。
  const skipped = [];
  // 先做完整预检：任何冲突/快照缺失都在改动前返回，避免回滚到一半才失败。
  for (const f of snap) {
    const t = { scope: f.scope, path: f.path };
    const r = resolveTarget(root, appRoot, dataRoot, t);
    if (!r.ok) return { ok: false, error: r.error };
    if (f.hashAfter || f.hashStaged) {
      let current = null;
      try {
        current = sha1(fs.readFileSync(r.abs, 'utf8'));
      } catch (e) {
        // 2026-12-13（F1）：读失败（EBUSY/EPERM）不等于"没被手改"。旧实现把
        // current 置 null 后继续 restore，用旧备份覆盖了用户落地后的手改。
        // 内容无法核实就保留现场，报告跳过原因，允许重试。
        skipped.push({
          path: f.path,
          reason: `读取失败，无法确认是否被再次修改（${e?.code || e?.message || e}）`
        });
        continue;
      }
      // 正常记录用 hashAfter；F2 这种"写入成功但回读失败"的记录只有 staged
      // 摘要，用它确认当前内容仍是本工单写进去的那份，才允许回滚。
      const expected = f.hashAfter || f.hashStaged;
      if (current !== expected) {
        skipped.push({ path: f.path, reason: '落地后已被再次修改（hash 不符）' });
        continue;
      }
    }
    if (f.isNew || !f.backupRel) {
      actions.push({ f, r, action: 'remove' });
      continue;
    }
    const b = path.join(root, f.backupRel);
    if (!fs.existsSync(b)) return { ok: false, error: `快照缺失：${f.backupRel}` };
    actions.push({ f, r, action: 'restore', backup: b });
  }
  // 全部被跳过 = 什么都没回滚，不能报成功（否则界面会说"已还原"而文件仍是新版本）。
  if (!actions.length && skipped.length) {
    return {
      ok: false,
      skipped,
      error: `回滚未执行：${skipped.length} 个文件在落地后都被再次修改过（hash 不符），为避免覆盖你的改动已全部跳过`
    };
  }
  const restored = [], removed = [];
  for (const { f, r, action, backup } of actions) {
    if (action === 'remove') {
      try { fs.rmSync(r.abs, { force: true }); removed.push(f.path); } catch (e) {
        return { ok: false, error: `回滚失败：删除 ${f.path} —— ${e.message}` };
      }
      continue;
    }
    try {
      ensureDir(path.dirname(r.abs));
      // 恢复也走 temp+rename，避免回滚过程中崩溃留下半截文件。
      atomicCopyFile(backup, r.abs);
      restored.push(f.path);
    } catch (e) {
      return { ok: false, error: `回滚失败：${f.path} —— ${e.message}` };
    }
  }
  // 回滚把文件换回旧版本 —— 基线若在落地时重算过，这里要同步重算回来。
  const baseline = refreshTouchedBuiltins(actions.map((x) => x.f.path), appRoot);
  return { ok: true, restored, removed, baseline, skipped };
}

/** 单文件预览：改动前 / 改动后（从快照与暂存区读）。 */
export function previewChange(root, id, change, appRoot, dataRoot) {
  const r = resolveTarget(root, appRoot, dataRoot, change);
  const st = stagedPath(root, id, change);
  const b = backupPath(root, id, change);
  const readMaybe = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
  const after = readMaybe(st);
  const before = readMaybe(b) ?? (r.ok ? readMaybe(r.abs) : null);
  return { before, after, stat: diffStat(before ?? '', after ?? '') };
}
