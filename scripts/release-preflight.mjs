#!/usr/bin/env node
// 发布前体检（只读，不写盘、不改任何文件）。
//
// 为什么需要它：这个软件是**打包成 zip 分发**的，而安装目录里同时住着两份东西 ——
//   ① 程序本体（exe / resources / 各 dll）
//   ② 运行时数据 data/（API Key、QQ 号、群白名单、聊天记录、日志、
//      render-config.json 的 sandbox:false、render-gpu-off.flag ……）
// 只要打包时手一抖把 ② 带进去：
//   · 收包人一开就是"关渲染沙箱"的降级状态（桌宠勉强能显示，但安全纵深没了）；
//   · 更糟的是 API Key / QQ 号 / 群白名单 / 聊天记录直接泄露给收到包的人。
// 这类事故不会报错、不会有日志，只能靠打包前跑一遍这个脚本。
//
// 用法（在任意目录）：
//   node resources/app/scripts/release-preflight.mjs
//   node resources/app/scripts/release-preflight.mjs --json    # 给 CI / 别的脚本吃
// 退出码：0 = 可以打包；1 = 有 FATAL 项，先处理再打。
//
// 2026-11-13 起，体检不再只看"静态摆设"，多了两道真门禁（都是 FATAL 级）：
//   门禁 A：真的 spawn 一遍 tests/*.test.mjs（约 10s），红了就不许发版；
//   门禁 B：独立扫一遍 electron/main.js 的静态求值图，禁入模块一条边都不许有。
//
// 2026-11-17：末尾输出的 --exclude 全部改成精确路径锚定（^./相对路径）。
// 裸 basename 会按任意层级匹配，曾误删 js-yaml/dist、src/data-dir.js、undici/data-url.js
// 导致「装完双击没反应」；而只锚顶层又会漏排 resources/app/data（API Key 真正的位置）。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(HERE, '..');               // resources/app
const ROOT = path.resolve(APP_DIR, '..', '..');         // 安装根（QQ Agent.exe 所在）

const findings = [];
const seen = new Set();
const rel = (target) => String(target).split(path.sep).join('/');
// 「打包时必须排除」的目标单独收一份，供末尾生成 tar 命令用。
// EXCLUDE 自动进；FATAL 里只有真正属于排除项的才显式 markExclude —— 门禁类 FATAL
// （例如缺 node_modules）绝不能被写进 --exclude，否则照抄命令会把运行时依赖排掉。
const excludeTargets = new Set();
const markExclude = (target) => excludeTargets.add(rel(target));
const add = (level, target, message, hint) => {
  const key = `${level}|${rel(target)}|${message}`;
  if (seen.has(key)) return;                    // 同一条被多条规则命中时只报一次
  seen.add(key);
  if (level === 'EXCLUDE') markExclude(target);
  findings.push({ level, target: rel(target), message, hint });
};

/**
 * 安装根下**绝对不能进包**的东西。
 * 判据一律用"存在即报"，因为这些东西本机存在是正常的（软件正在跑），
 * 它们的问题不在"存在"，而在"被一起压进 zip"。
 */
const ROOT_MUST_EXCLUDE = [
  // B6：data 由 EXCLUDE 升 FATAL —— 安装根残留 data/ 即判定禁止打包（exit≠0），
  // 杜绝 API Key / QQ 号 / 群白名单 / 聊天记录随包泄露给收包人。
  { name: 'data', level: 'FATAL', desc: '运行时数据（API Key / QQ 号 / 群白名单 / 聊天记录 / 日志 / 渲染配置）' },
  { name: 'dev-sandbox', desc: '开发期沙箱调试目录' },
  { name: '使用说明-排障.txt', desc: '排障笔记，非发布内容' },
  // 改代码前的整目录备份（含 QQ Agent.exe.orig 等）。2026-11-12 实测每个包
  // 白带 180MB —— 发布包里塞一份旧版 exe，既浪费体积又可能被当成可用程序。
  { name: 'backup', desc: '旧的整目录备份（含 .orig 旧 exe），不进发布包' },
  // 安装根的 dist/ 是已产出的发布包（每个上百 MB），压进新包会让体积翻倍。
  // 注意与 resources/app/dist（补丁产物）区分；也绝不能写成裸 --exclude=dist ——
  // 那样会连 node_modules/js-yaml/dist/* 一起删掉。精确锚定 `^./dist/` 只作用于顶层。
  { name: 'dist', desc: '已产出的发布包（zip / sha256），不进新包' },
  // 自更新（2026-11-12，P3-6）的残留物。它们**正好都在安装根**：用户机器上跑过一次
  // 应用内更新之后再来打包，就会把旧 exe（.update-old）或半套 147MB 的新包
  // （.update-staging / .update-download）静默压进发布包 —— 体积翻倍，而且
  // .update-old 里是上一版的 exe，收包人拿到手可能误以为那是可用的程序。
  { name: '.update-old', desc: '自更新替换时挪开的旧文件（含旧 exe），不是发布内容' },
  { name: '.update-staging', desc: '自更新解压出的新版本文件（可能半套），不是发布内容' },
  { name: '.update-download', desc: '自更新下载中的 zip（可能上百 MB），不是发布内容' },
  { name: '.update-pending', desc: '自更新待应用标记，发布包里绝不能带' },
  { name: '.update-result.json', desc: '自更新应用结果（含本机路径），发布包里绝不能带' },
  { name: '.update-helper.lock', desc: '自更新助手进程锁（本机 pid），发布包里绝不能带' }
];

/**
 * 固定排除模板：不依赖本机是否存在，打包命令里必须带上。
 * 只放前缀足够特殊的目录名 —— 绝不能出现 `data-*` 这种宽模板，裸 basename
 * 在 libarchive 里按任意层级匹配，会连带删掉 src/data-dir.js 与
 * node_modules/undici/lib/web/fetch/data-url.js（历史事故，装完双击没反应）。
 */
const ALWAYS_EXCLUDE_PATTERNS = [
  'data.removed-*'   // 手工挪走的历史数据备份（含 config.json / API Key），可能在任意层级
];

/** app 目录内不进包的东西（同样是"本机存在正常、但会污染分发"）。 */
const APP_MUST_EXCLUDE = [
  { name: '.workbuddy', desc: '本项目的智能体工作目录（含对话与记忆）' },
  // ⚠️ 数据实际位置：config.js 的 ROOT = resources/app，故 DATA_DIR = resources/app/data。
  // 这里必须把 resources/app/data 排除，否则打包会把本机 API Key / 会话 / 记忆 /
  // 聊天记录 / config.json 一起塞进分发包（既泄露又污染收包人的数据）。
  // （根级 data 的检查见 ROOT_MUST_EXCLUDE：仅当用 QQ_AGENT_DATA_DIR 把数据重定向
  //  到安装根时才命中；默认布局下数据在 resources/app/data，根级没有 data。）
  { name: 'data', desc: '运行时数据（API Key / 会话 / 记忆 / 聊天记录 / 配置）；实际位于 resources/app/data' },
  { name: 'plugin-data', desc: '插件运行时数据' },
  // docs/ 是版本历史 / 验证报告 / 架构分析这类内部资料（1.8MB）。
  // 不进包：既是体积浪费，里面的分析文档还带本机绝对路径。
  // 注意与 doc/（单数，面向插件开发者的接口文档）区分，后者仍随包分发。
  { name: 'docs', desc: '开发内部资料（历史/验证/分析），不对外分发' },
  // make-patch.mjs 的输出目录（patch zip / staging）：发布资产单独上传，不进全量包
  { name: 'dist', desc: '补丁包产物目录（scripts/make-patch.mjs 输出）' },
  // 源码仓库元数据与本地源码快照：backup/ 是未跟踪目录，既可能被一次
  // `git add -A` 推上公开仓库，也会随 tar 进分发包（内含本机路径与旧代码）。
  { name: '.git', desc: '源码仓库元数据（含全部历史提交），不进分发包' },
  { name: 'backup', desc: '未提交的源码快照（含本机路径），不进分发包' }
];

/** 打包必须保留的文件（缺了就是打不出能用的包）。 */
const REQUIRED = [
  'QQ Agent.exe',
  'resources/app/package.json',
  'resources/app/electron/main.js',
  'resources/app/electron/render-policy.js',
  'resources/app/electron/desktop-pet.js',
  'resources/app/ui/index.html',
  'resources/app/plugins/desktop-pet/index.js',
  'resources/app/src/app.js',
  'resources/app/builtin-modules.json',
  // 运行时依赖的第三方包（2026-11-12 补）：这三个是**分发包起不来的确定性根因** ——
  // 打包命令漏带 node_modules 里的任何一个，收包人双击就是 ENOENT / MODULE_NOT_FOUND，
  // 而这一层错误在主进程起来之前就发生，连日志都没有。
  //   js-yaml  → 配置/前端数据解析
  //   undici   → 运行时 HTTP（fetch 的 Node 实现）
  //   ws       → 控制台/协议端的 WebSocket
  'resources/app/node_modules/js-yaml',
  'resources/app/node_modules/undici',
  'resources/app/node_modules/ws'
];

// ── 1. 安装根残留 ──────────────────────────────────────────────────────────
for (const item of ROOT_MUST_EXCLUDE) {
  const level = item.level || 'EXCLUDE';
  if (fs.existsSync(path.join(ROOT, item.name))) {
    // FATAL 级的 data/ 也必须出现在示例 tar 命令里（原来按 level 过滤会漏掉它）。
    markExclude(item.name);
    add(level, item.name, item.desc, level === 'FATAL'
      ? '残留即禁止打包（exit≠0）。打包命令必须排除，并确认这不是本机真实数据'
      : '打包命令里必须排除；不要删（本机还在用）');
  }
}
// 通配型残留：*.flag / *.log / *.bak-* / *.lnk / 测试-*.bat / data-probe* / data.removed-*
for (const entry of fs.readdirSync(ROOT, { withFileTypes: true })) {
  const name = entry.name;
  const is = (re) => re.test(name);
  if (is(/\.flag$/i)) add('EXCLUDE', name, '运行时渲染/调试开关文件', '打包时排除');
  if (is(/\.log$/i) && entry.isFile()) add('EXCLUDE', name, '运行日志（含本机错误与路径），发布包里绝不能带', '打包时排除');
  if (is(/^HISTORY-REWRITE-BACKUP-/i)) add('EXCLUDE', name, '历史重写备份残留目录，不进发布包', '打包时排除');
  if (is(/\.bak-/i)) {
    add('FATAL', name, '备份文件（改代码时留下的）', '打包时排除，或确认无用后删除；残留即禁止打包');
    markExclude(name);
  }
  if (is(/\.orig$/i)) add('EXCLUDE', name, '备份文件（.orig：patch/替换前的原件）', '打包时排除，或确认无用后删除');
  if (is(/\.rej$/i)) add('EXCLUDE', name, 'patch 冲突残留（.rej）', '打包时排除');
  if (is(/\.lnk$/i)) add('EXCLUDE', name, '快捷方式，指向的是本机路径', '打包时排除');
  if (is(/^测试-.*\.bat$/i)) add('EXCLUDE', name, '排障脚本，收包人双击会关掉安全沙箱', '打包时排除');
  // 注释里一直写着「data.removed-* 已在打包排除清单」，实际此前从未被任何规则命中：
  // 它含 config.json（API Key），漏排等于把密钥塞进分发包。这里补上。
  if (is(/^data\.removed-/i)) add('EXCLUDE', name, '手工挪走的历史数据备份（含 config.json / API Key）', '打包时排除；绝不能进分发包');
  if (is(/^data[-_]?probe/i)) add('EXCLUDE', name, '排障用的临时数据目录', '打包时排除');
}

// ── 2. app 目录内不该带的东西 ──────────────────────────────────────────────
for (const item of APP_MUST_EXCLUDE) {
  if (fs.existsSync(path.join(APP_DIR, item.name))) {
    add('EXCLUDE', `resources/app/${item.name}`, item.desc, '打包时排除');
  }
}
// 数据也可能被挪到 app 目录旁边（DATA_DIR 默认就是 resources/app/data）。
for (const entry of fs.readdirSync(APP_DIR, { withFileTypes: true })) {
  if (/^data\.removed-/i.test(entry.name)) {
    add('EXCLUDE', `resources/app/${entry.name}`, '手工挪走的历史数据备份（含 config.json / API Key）', '打包时排除；绝不能进分发包');
  }
}
// 代码目录里的备份副本：plugins/ 与 skills/ 下混进 *.bak 会被指纹校验当成"占名顶替"
function walkForBackups(dir, depth = 0) {
  if (depth > 4) return;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { walkForBackups(full, depth + 1); continue; }
    if (/\.(bak|orig|rej)(-|$)/i.test(entry.name) || /~$/.test(entry.name)) {
      add('EXCLUDE', path.relative(ROOT, full), '代码备份副本', '打包时排除（会污染插件指纹校验）');
    }
  }
}
walkForBackups(path.join(APP_DIR, 'plugins'));
walkForBackups(path.join(APP_DIR, 'skills'));
walkForBackups(path.join(APP_DIR, 'electron'));
walkForBackups(path.join(APP_DIR, 'src'));
// ui 也是整目录进包的前端资源 —— 曾经漏扫，两个 580KB 的 style.css.bak-* 一直
// 躺在那里没人报，白占 1.16MB 分发包体积，还可能被误认为有效样式表。
walkForBackups(path.join(APP_DIR, 'ui'));
// B6：测试目录的备份副本（*.bak-*/ *.orig / *.rej）也要扫，堵住测试备份随包发布、
// 污染插件指纹校验的口子。
walkForBackups(path.join(APP_DIR, 'tests'));

// ── 3. 必需文件 ────────────────────────────────────────────────────────────
for (const rel of REQUIRED) {
  if (!fs.existsSync(path.join(ROOT, rel))) add('FATAL', rel, '缺少必需文件，打出来的包跑不起来', '确认打包源完整');
}

// ── 4. 敏感内容扫描（只看会被打进包的文本源码）──────────────────────────────
const TEXT_EXT = new Set(['.js', '.mjs', '.cjs', '.json', '.html', '.css', '.md', '.txt', '.yml', '.yaml']);
// 注意 'docs' 是复数：原先只写了 'doc'（插件开发文档），docs/ 那 1.8MB
// 历史与验证资料一直在被全量扫描，还报出一堆本机路径噪音。
const SCAN_SKIP_DIRS = new Set(['node_modules', 'data', '.workbuddy', 'plugin-data', '.git', 'doc', 'docs', 'backup', 'dist']);
// data.removed-* 是手工挪走的历史数据备份（含真实运行数据），已在打包排除清单，
// 扫描时跳过，避免体检把"本来就不进包的备份"报成 FATAL 噪音。
const skipDir = (name) => SCAN_SKIP_DIRS.has(name) || name.startsWith('data.removed') || name.startsWith('.');
const SECRET_RULES = [
  { re: /(sk-[A-Za-z0-9]{16,})/g, label: '疑似 API Key（sk- 开头）' },
  { re: /(?:api[_-]?key|apikey|token|secret|password)\s*[:=]\s*['"]([A-Za-z0-9_\-]{20,})['"]/gi, label: '疑似硬编码密钥' }
];

/**
 * 明显是占位符/测试假值就别报 FATAL 了。
 * 依据：单元测试里必须写"看起来像密钥"的字符串来验泄漏检测本身
 * （tests/reply-confirm.test.mjs 就有一条 `sk-abcdefghijklmnopqrstuvwx`），
 * 全按 FATAL 报会让体检失去可信度 —— 人会开始习惯性忽略它。
 */
function isPlaceholder(value) {
  const s = String(value || '');
  if (!s) return true;
  if (/^(?:abc|xyz|123|012|foo|bar|test|dummy|fake|sample|example|placeholder|your)/i.test(s)) return true;
  if (/^(?:a{4,}|x{4,}|0{4,}|1{4,})/i.test(s)) return true;
  // 纯占位数字串：全 0/全 1，或 1/2 后补 0 再跟少量递增数字。
  // 覆盖测试/预览里约定的虚构号段：1000000001、2000000001、100086 等。
  if (/^10{4,}$/.test(s)) return true;
  if (/^[12]0{3,}\d{0,3}$/.test(s)) return true;   // 1000000001 / 2000000004 / 100086
  if (/^1234567\d$/.test(s)) return true;          // 12345670 这类递增序列
  if (/^98765432\d$/.test(s)) return true;          // 987654321 这类递减序列（selftest/real-shapes fixture）
  // 本站测试/文档约定的"全零手机号"：13000000000 这类，能触发脱敏规则但不指向真人。
  if (/^1[3-9]0{9}$/.test(s)) return true;
  // 单调递增的字母表片段（abcdefghijklmnopqrstuvwxyz…）
  const alphabet = 'abcdefghijklmnopqrstuvwxyz';
  for (let i = 0; i + 8 < s.length; i += 1) {
    if (alphabet.includes(s.slice(i, i + 8).toLowerCase())) return true;
  }
  return false;
}
const LOCAL_PATH_RULES = [
  { re: /[A-Za-z]:[\\/]+QQagent/gi, label: '本机绝对路径（<盘符>:\\QQagent）' },
  // 负向前瞻排除文档里常见的占位用户名（xxx / yourname / username 等），
  // 否则 CHANGELOG 里 `C:\Users\xxx\...` 这类示例会被误报。
  { re: /[A-Za-z]:[\\/]+Users[\\/]+(?!(?:xxx|xxxx|name|yourname|username|user|示例|testuser)(?:[\\/]|$))[A-Za-z0-9._\- ]{2,}/gi, label: '用户目录绝对路径（<盘符>:\\Users\\<用户名>）' }
];
// 真实 QQ/群号、手机号、邮箱泄露拦截。结合项目实际使用的形态
// （group:xxx / userId:'xxx' / allow.groups:['xxx'] / selfId 等）精确匹配，
// 并复用 isPlaceholder 过滤测试/预览的虚构号段。
const ACCOUNT_RULES = [
  { re: /(?:QQ号?|群号|user_?id|sender_?id|self_?id|uin)[ \t]*[:：=是为]?[ \t]*['"]?(\d{5,12})['"]?/gi, label: '疑似真实 QQ/群号（带账号上下文）' },
  { re: /(?:group|private)[:：]['"]?(\d{8,12})['"]?/gi, label: '疑似真实群号（group:/private: 形态）' },
  { re: /(?:groups|blocklist|members)\s*[:：]\s*\[[^\]]*?['"](\d{8,12})['"]/gi, label: '疑似真实群号（列表形态）' }
];
// 2026-11-23 修（P1）：两条规则都带捕获组——下面扫描循环统一取 m[1]，
// 无捕获组会让这两条规则 100% 漏报。
const PII_RULES = [
  // 手机号左右都要排除十六进制字符：SHA-256 摘要里随机出现 11 位数字是常态，
  // 不能每次都当成真实手机号（config.js 的人设哈希已误报过一次）。
  { re: /(?<![0-9A-Fa-f])(1[3-9]\d{9})(?![0-9A-Fa-f])/g, label: '疑似手机号（1[3-9] 开头 11 位）' },
  { re: /([A-Za-z0-9._%+\-]+@(?:qq|163|126|gmail|outlook|foxmail)\.(?:com|cn))/gi, label: '疑似个人邮箱' }
];
let scannedFiles = 0;
const scannedHits = new Map();

function scanFile(file) {
  if (path.resolve(file) === path.resolve(fileURLToPath(import.meta.url))) return;   // 自身含匹配规则文本，跳过
  let text = '';
  try {
    const stat = fs.statSync(file);
    if (stat.size > 2 * 1024 * 1024) return;              // 超大文件跳过（多为数据）
    text = fs.readFileSync(file, 'utf8');
  } catch { return; }
  if (!text || text.includes('\u0000')) return;           // 二进制
  scannedFiles += 1;
  for (const rule of SECRET_RULES) {
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(text)) !== null) {
      if (isPlaceholder(m[1])) continue;
      const hit = `${rule.label}: ${m[1].slice(0, 8)}…`;
      if (!scannedHits.has(hit)) scannedHits.set(hit, path.relative(ROOT, file));
    }
  }
  for (const rule of PII_RULES) {
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(text)) !== null) {
      if (isPlaceholder(m[1])) continue;
      const hit = `${rule.label}: ${String(m[1]).slice(0, 4)}…`;
      if (!scannedHits.has(hit)) scannedHits.set(hit, path.relative(ROOT, file));
    }
  }
  for (const rule of LOCAL_PATH_RULES) {
    rule.re.lastIndex = 0;
    if (rule.re.test(text)) {
      const hit = `${rule.label}`;
      if (!scannedHits.has(hit)) scannedHits.set(hit, path.relative(ROOT, file));
    }
  }
  // 2026-11-23 修（P1）：账号规则不再豁免 tests/、preview、fixture。
  // 用户红线明确点名"测试 fixture、预览假数据"不得含真实信息 —— 这两处正是
  // 此前两起 P0 泄露的落点，豁免它们等于给泄露开绿灯。
  // 误报靠 isPlaceholder 白名单（1000000001 / 2000000004 / 100086 等虚构号段）过滤，
  // 非占位即 FATAL —— 这与用户红线一致。
  for (const rule of ACCOUNT_RULES) {
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(text)) !== null) {
      if (isPlaceholder(m[1])) continue;
      const hit = `${rule.label}: ${m[1].slice(0, 3)}…`;
      if (!scannedHits.has(hit)) scannedHits.set(hit, path.relative(ROOT, file));
    }
  }
}

function walkForScan(dir, depth = 0) {
  if (depth > 8) return;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (skipDir(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { walkForScan(full, depth + 1); continue; }
    if (TEXT_EXT.has(path.extname(entry.name).toLowerCase())) scanFile(full);
  }
}
walkForScan(APP_DIR);

for (const [hit, file] of scannedHits) {
  // 源码里写死的本机路径属于"能跑但不该发"，密钥属于"绝对不能发"
  const level = hit.startsWith('疑似') ? 'FATAL' : 'WARN';
  add(level, file, hit, level === 'FATAL' ? '把密钥挪到 data/config.json（不入包）后重扫' : '改成相对路径或从配置读');
}

// ── 5. 版本一致性（反馈第 11 条）────────────────────────────────────────────
// 症状：日志里反复出现"更新源版本落后于当前安装"，用户永远收不到新版本提示。
// 成因有两类，脚本只能查第一类；第二类必须靠发版动作保证（见文末提醒）：
//   ① 本地漏改：package.json 与 version.json 不一致 / notes 为空 / 更新日志没条目
//   ② 远程 CDN 缓存：更新源走 jsDelivr 的 @main，实测约 12 小时才刷新
function readJsonSafe(target) {
  try { return JSON.parse(fs.readFileSync(target, 'utf8')); }
  catch (error) {
    add('FATAL', target, `读不到或不是合法 JSON：${error?.message || error}`, '检查文件是否存在、编码是否为 UTF-8');
    return null;
  }
}

const pkgDoc = readJsonSafe(path.join(APP_DIR, 'package.json'));
const verDoc = readJsonSafe(path.join(APP_DIR, 'version.json'));
const pkgVer = String(pkgDoc?.version || '').trim();
const verVer = String(verDoc?.version || '').trim();
if (pkgDoc && !pkgVer) add('FATAL', 'resources/app/package.json', '缺少 version 字段', '更新检查靠它比对，必须有');
if (verDoc && !verVer) add('FATAL', 'resources/app/version.json', '缺少 version 字段', '更新检查靠它比对，必须有');
if (pkgVer && verVer && pkgVer !== verVer) {
  add('FATAL', 'resources/app/version.json',
    `版本号与 package.json 不一致（${verVer} ≠ ${pkgVer}）`,
    '两者必须同时改；否则客户端会一直以为自己比更新源新，不再提示升级');
}
if (verDoc && !String(verDoc.notes || '').trim()) {
  add('WARN', 'resources/app/version.json', 'notes 为空：更新弹窗里没有变更说明', '写上本版摘要（会直接展示给用户）');
}
if (pkgVer) {
  try {
    const chrome = fs.readFileSync(path.join(APP_DIR, 'ui/app/14-chrome.js'), 'utf8');
    if (!chrome.includes(`version: '${pkgVer}'`) && !chrome.includes(`version: "${pkgVer}"`)) {
      add('WARN', 'resources/app/ui/app/14-chrome.js',
        `首页更新日志里没有 ${pkgVer} 的条目`, '补一条 STAGE_CHANGELOG，否则用户看不到本版改了什么');
    }
  } catch { /* 文件缺失已由 REQUIRED 覆盖 */ }
  // 1c. 安装根随包的《使用说明.txt》：make-zip 会把它原样打进 zip，但它不在 git 仓库里，
  //     改版本号全靠手改 —— 0.4.9.5 发版时就漏过（包里说明还写着 0.4.9.4 的号）。
  //     这里只做 WARN：说明是文案，不该拦住能正常启动的包。
  try {
    const guide = path.join(ROOT, '使用说明.txt');
    if (fs.existsSync(guide)) {
      const text = fs.readFileSync(guide, 'utf8');
      if (!text.includes(pkgVer)) {
        add('WARN', '使用说明.txt',
          `没有出现当前版本号 ${pkgVer}：解压包里会带着旧版说明`,
          '把首行、文件夹名与末行的版本号 / 日期同步到本版（make-zip 会原样打包）');
      }
    }
  } catch { /* 安装根布局不固定，读不到就跳过 */ }
}

// ── 6. 门禁 A：真的把测试跑一遍 ─────────────────────────────────────────────
// 为什么体检里要跑测试：F19（启动链的静态 import 把 src/config.js 拖进求值期，
// 数据目录被劈成两份）当时**没有任何一条检查会变红** —— 版本号一致、必需文件齐全、
// 没有密钥，体检全绿，包照样打得出去。护栏其实早就写在 tests/ 里了，缺的是
// "打包前一定跑过它"这道强制。所以这里不再相信流程，自己 spawn 一次 node --test：
//   · 判据只看退出码（status === 0）。stderr 里的
//     "PROGRAM BLOCKED BY SECURITY POLICY … reg.exe" 是本机沙箱噪音，
//     不是测试失败，绝不能被它误判成红。
//   · 用例清单从 tests/ 目录**现读**（readdir + 过滤 .test.mjs），不写死 ——
//     写死的话新增测试文件会被悄悄漏掉，门禁就退化成摆设。
//   · 300s 超时；status === null（超时/被杀）同样算 FATAL，不能当成"没失败"。
const TESTS_DIR = path.join(APP_DIR, 'tests');
const GATE_NOTES = [];        // 门禁红时的现场片段，在下面的 FATAL 段里贴出来
let gateTestLine = '';        // 正常态输出的那行"测试 N 通过"
let gateGraphLine = '';       // 正常态输出的那行"求值图可达 N 个文件"

/**
 * 列出 tests/ 下所有 *.test.mjs 的路径（排序，便于复现）。
 * 2026-12-13（B3）：返回相对 APP_DIR 的路径，不再传 344 个绝对路径。
 * Windows 单条命令行上限约 32K；长目录副本里绝对路径合计可到 43K，
 * spawn 直接 ENAMETOOLONG（旧代码把 exit=null 误报成"测试超时"）。
 */
function listTestFiles() {
  let entries = [];
  try {
    entries = fs.readdirSync(TESTS_DIR, { withFileTypes: true });
  } catch (error) {
    add('FATAL', 'resources/app/tests', `读不到测试目录：${error?.message || error}`, '确认 tests/ 未被误删或改名');
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.mjs'))
    .map((entry) => path.join('tests', entry.name))
    .sort();
}

/** 从 TAP 输出里取最后一条 "# pass N" / "# fail N"（子测试也会打摘要，取末尾那条才是总计）。 */
function tapCount(text, label) {
  const re = new RegExp(`^#\\s*${label}\\s+(\\d+)\\s*$`, 'gm');
  let last = null;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) last = Number(m[1]);
  return last;
}

/** 取末尾若干行做现场：丢掉空行与沙箱安全策略噪音，超长行截断，避免刷屏。 */
function tailLines(text, limit) {
  const NOISE = /PROGRAM BLOCKED BY SECURITY POLICY/;
  const lines = String(text || '')
    .split(/\r?\n/)
    .filter((line) => line.trim() && !NOISE.test(line));
  return lines.slice(-limit).map((line) => (line.length > 220 ? `${line.slice(0, 220)}…` : line));
}

/**
 * 从 TAP 里挑出失败用例名（not ok）。
 * 为什么不能只贴末尾 40 行：node --test 多文件是并发跑的，TAP 流按完成顺序交错，
 * "红的那条"经常被后面正常文件的输出挤到 40 行以外 —— 光贴尾巴等于什么都没说。
 */
function tapFailures(text, limit = 10) {
  const re = /^\s*not ok\s+\d+\s+-\s+(.*?)\s*$/gm;
  const names = [];
  let m;
  while (names.length < limit && (m = re.exec(String(text || ''))) !== null) {
    const name = m[1].trim();
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

const testFiles = listTestFiles();
// 2026-11-17 修：tests/ 目录存在但被清空（*.test.mjs 全删）时，listTestFiles 返回 []，
// 若直接跳过门禁 A，就会「一个测试都没跑却报可以打包」—— 与目录读不到时的 fail-open
// 是同一类事故。这里显式兜底：零用例同样是 FATAL（空目录不比读不到更健康）。
// add() 自带 seen 去重（key=level|target|message），与目录读不到时那条不会重复报。
if (!testFiles.length) {
  add('FATAL', 'resources/app/tests',
    '未发现任何 tests/*.test.mjs，门禁 A 无用例可跑',
    '确认测试文件未被误删；若确实要清空测试，需显式改造门禁而不是让它静默失效');
}
if (testFiles.length) {
  const startedAt = Date.now();
  const run = spawnSync(process.execPath, ['--test', ...testFiles], {
    cwd: APP_DIR,               // 测试里大量用相对路径读源码，必须在 app 目录下跑
    timeout: 300000,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true
  });
  const stdout = String(run.stdout || '');
  const stderr = String(run.stderr || '');
  const passCount = tapCount(stdout, 'pass');
  const failCount = tapCount(stdout, 'fail');
  const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
  // 红的现场：先点名哪几条 not ok，再贴末尾 40 行做上下文。
  const collectScene = () => {
    const failing = tapFailures(stdout);
    if (failing.length) {
      GATE_NOTES.push(...failing.map((name) => `not ok - ${name}`));
      GATE_NOTES.push('—— 以下为合并输出末尾 40 行 ——');
    }
    GATE_NOTES.push(...tailLines(`${stdout}\n${stderr}`, 40));
  };
  if (run.status === 0) {
    gateTestLine = `${testFiles.length} 个文件 / ${passCount ?? '?'} 通过（${secs}s，退出码 0）`;
  } else if (run.error) {
    // 2026-12-13（B3）：spawn 自身失败（ENAMETOOLONG / ENOENT 等）不是超时，
    // 不能贴"300s 超时"的误导性说明。
    add('FATAL', 'tests/*.test.mjs',
      `测试进程启动失败：${run.error.code || ''} ${run.error.message || run.error}`,
      '检查测试文件路径长度、node 可执行文件与 cwd 是否有效；这不是用例失败');
    gateTestLine = `${testFiles.length} 个文件 / 启动失败（${secs}s）`;
    collectScene();
  } else if (run.status === null) {
    add('FATAL', 'tests/*.test.mjs',
      `测试运行未正常结束（${secs}s 被超时杀掉，exit=null${run.error ? `，${run.error.message}` : ''}）`,
      '先手工跑 npm run check 看卡在哪条用例；超时上限当前是 300s');
    gateTestLine = `${testFiles.length} 个文件 / 未跑完（${secs}s，exit=null）`;
    collectScene();
  } else {
    add('FATAL', 'tests/*.test.mjs',
      `测试不通过：${passCount ?? '?'} 通过 / ${failCount ?? '?'} 失败（exit=${run.status}，${secs}s）`,
      '修到 npm run check 全绿再打包；带着红的测试发出去，等于把 F19 那类启动回归直接寄给用户');
    gateTestLine = `${testFiles.length} 个文件 / ${passCount ?? '?'} 通过 / ${failCount ?? '?'} 失败`;
    collectScene();
  }
}

// ── 7. 门禁 B：静态求值图（只读源码，不执行任何被扫模块）──────────────────────
// 门禁 A 已经是硬保证了，为什么还要这一道？两层考虑：
//   ① 测试是"现在跑到的那一条路径"，静态图是"结构上有没有那条边"—— 后者不依赖
//      运行环境、不吃环境变量，跨平台稳定。
//   ② 更重要的反向约束：有人为了让门禁 A 变绿，会把 config.js 改成动态 import()
//      来"绕过"断言。动态加载在求值期不生效，确实不炸；但那属于换实现，不该由
//      悄悄改代码来决定。所以这里同时守两头：禁入模块**一条静态路径都不许有**，
//      而 boot-state.js / self-update.js 这些合法入口**必须在图里**。
// 下面这几个函数（stripComments / relativeStaticSpecifiers / collectGraph /
// countPaths，外加只用于报错的 findPath）是从 tests/self-update-module-graph.test.mjs
// 原样搬过来的（不 import 它 —— 体检脚本不能依赖被测物自己，否则护栏坏了门禁也一起瞎）。
const ENTRY_REL = 'electron/main.js';
const FORBIDDEN_MODULES = ['src/config.js', 'src/instance-lock.js', 'src/logger.js'];
const MUST_REACH = ['electron/boot-state.js', 'src/self-update.js'];

/**
 * 剥掉行注释与块注释，但完整保留字符串内容（含字符串里的 // 与引号）。
 * 保留换行，否则多行 import 语句会被拼坏。
 * @param {string} src
 * @returns {string}
 */
function stripComments(src) {
  let out = '';
  let state = 'code';   // code | line | block | ' | " | `
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1] ?? '';
    if (state === 'code') {
      if (c === '/' && n === '/') { state = 'line'; out += '  '; i += 2; continue; }
      if (c === '/' && n === '*') { state = 'block'; out += '  '; i += 2; continue; }
      if (c === "'" || c === '"' || c === '`') { state = c; out += c; i += 1; continue; }
      out += c; i += 1; continue;
    }
    if (state === 'line') {
      if (c === '\n') { state = 'code'; out += '\n'; } else { out += ' '; }
      i += 1; continue;
    }
    if (state === 'block') {
      if (c === '*' && n === '/') { state = 'code'; out += '  '; i += 2; continue; }
      out += c === '\n' ? '\n' : ' '; i += 1; continue;
    }
    // 字符串内部：原样保留，处理反斜杠转义，遇到配对引号才退出。
    if (c === '\\') { out += c + n; i += 2; continue; }
    out += c;
    if (c === state) state = 'code';
    i += 1;
  }
  return out;
}

/** 抽出源码里所有相对**静态** import / re-export 的 specifier（动态 import() 不属于求值期）。 */
function relativeStaticSpecifiers(src) {
  const specs = new Set();
  const FROM_RE = /\b(?:import|export)\s+[^;]*?\bfrom\s*['"](\.[^'"]+)['"]/g;
  const BARE_RE = /\bimport\s*['"](\.[^'"]+)['"]/g;
  for (const re of [FROM_RE, BARE_RE]) {
    let m;
    while ((m = re.exec(src)) !== null) specs.add(m[1]);
  }
  return [...specs];
}

/** 从 entry 出发递归解析相对静态 import，返回可达文件集合与边表（带环保护）。 */
function collectGraph(entryRel) {
  const visited = new Set();
  const edges = new Map();
  const stack = [entryRel];
  while (stack.length) {
    const nodeRel = stack.pop();
    if (visited.has(nodeRel)) continue;
    visited.add(nodeRel);
    const abs = path.join(APP_DIR, nodeRel);
    if (!fs.existsSync(abs)) continue;
    let src = '';
    try { src = stripComments(fs.readFileSync(abs, 'utf8')); } catch { continue; }
    const deps = [];
    for (const spec of relativeStaticSpecifiers(src)) {
      if (!/\.(?:m?js|cjs)$/.test(spec)) continue;
      const depAbs = path.resolve(path.dirname(abs), spec);
      if (!fs.existsSync(depAbs)) continue;
      const depRel = path.relative(APP_DIR, depAbs).split(path.sep).join('/');
      deps.push(depRel);
      if (!visited.has(depRel)) stack.push(depRel);
    }
    edges.set(nodeRel, deps);
  }
  return { visited, edges };
}

/** 统计 entry 到 target 的静态路径条数（带环保护）。 */
function countPaths(edges, entryRel, target) {
  let count = 0;
  const walk = (node, seen) => {
    if (node === target) { count += 1; return; }
    if (seen.has(node)) return;
    const next = new Set(seen);
    next.add(node);
    for (const dep of edges.get(node) ?? []) walk(dep, next);
  };
  walk(entryRel, new Set());
  return count;
}

/** 找一条 entry → target 的静态路径，用来在 FATAL 里把整条链打出来（找不到返回 null）。 */
function findPath(edges, entryRel, target) {
  const seen = new Set();
  const walk = (node, trail) => {
    if (node === target) return [...trail, node];
    if (seen.has(node)) return null;
    seen.add(node);
    for (const dep of edges.get(node) ?? []) {
      const hit = walk(dep, [...trail, node]);
      if (hit) return hit;
    }
    return null;
  };
  return walk(entryRel, []);
}

const graph = collectGraph(ENTRY_REL);
const graphPathCounts = FORBIDDEN_MODULES.map((target) => {
  const paths = countPaths(graph.edges, ENTRY_REL, target);
  if (paths > 0) {
    const chain = findPath(graph.edges, ENTRY_REL, target) ?? [ENTRY_REL, '…', target];
    add('FATAL', target,
      `${ENTRY_REL} 的静态求值图里有 ${paths} 条路走到它：${chain.join(' → ')}`,
      '改成运行时动态 import() 或把依赖挪到不参与求值期；静态链路会在 main.js 任何一行执行前固化 DATA_DIR');
  }
  return paths;
});
for (const mustRel of MUST_REACH) {
  if (!graph.visited.has(mustRel)) {
    add('FATAL', mustRel,
      `${ENTRY_REL} 的静态求值图里找不到它（是被改成动态加载了吗？）`,
      '这条链是启动期的合法入口，必须在图里；否则要么功能没了，要么有人为了绕开门禁改了加载方式');
  }
}
gateGraphLine = `${ENTRY_REL} 可达 ${graph.visited.size} 个文件；通往 ${FORBIDDEN_MODULES.join(' / ')} 的路径数 = ${graphPathCounts.join(' / ')}`;

// ── 8. 门禁 C：运行时依赖齐全（防「缺 node_modules」打出去的包）────────────
// 覆盖安装打不开的根因④：node_modules（js-yaml/ws/undici）没进包 → 收包人
// ERR_MODULE_NOT_FOUND 直接打不开。git 的 .gitignore 排除 node_modules 只管版本库，
// 不管 tar 打包清单；一旦打包步骤漏了它，这个 bug 在开发者机器上永远复现不出
// （本地 node_modules 是好的），只会流到用户端。门禁 C 在「包流出前」拦住。
// （version.json 一致性已在上面第 1-5 节查过，此处不重复；静态图文件存在性已被
// 门禁 B 的 collectGraph 隐式保证——读不到就不入图，不必再查一遍。）
function checkInstallIntegrity() {
  const pkgPath = path.join(APP_DIR, 'package.json');
  let pkg;
  try { pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')); }
  catch { add('FATAL', 'package.json', 'resources/app/package.json 读不出来', '包里丢了 package.json，应用无法启动'); return { depCount: 0, missing: [] }; }
  const deps = pkg.dependencies && typeof pkg.dependencies === 'object' ? Object.keys(pkg.dependencies) : [];
  const missing = deps.filter((dep) => !fs.existsSync(path.join(APP_DIR, 'node_modules', dep)));
  if (missing.length) {
    add('FATAL', 'node_modules', `缺少 ${missing.length} 个运行时依赖目录：${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ' …' : ''}`,
      '依赖没进包 → 收包人 ERR_MODULE_NOT_FOUND 直接打不开。确认打包清单没把 node_modules 排除（.gitignore 只管 git 不管 tar）；或打包前先 npm ci 再 tar');
  }
  return { depCount: deps.length, missing };
}
const integrity = checkInstallIntegrity();
let gateIntegrityLine = `依赖完整性：node_modules ${integrity.depCount ? (integrity.missing.length ? `缺 ${integrity.missing.length} 个` : '齐全') : '（无依赖）'}`;

// ── 9. 门禁 D：内置模块指纹基线（防「改了内置模块代码却漏刷基线」）──────────
// 2026-11-17 实测回归：连续几轮修 bug 改了 mem-layered / sticker / media-download 等
// 内置模块的代码，却没人重算 builtin-modules.json。结果启动时长记忆 / 表情 / 下载
// 这些默认开启的核心模块被信任闸判成"被篡改的高危模块"直接拒绝加载，功能全废。
// 这个状态打包时不会有任何静态报错（文件都在、语法都对），只有用户体验时才暴露。
// 复用 refresh-builtin-baseline.mjs 自己的 --check —— 一支脚本一份实现，永不漂移。
let gateBaselineLine = '';
try {
  const baselineScript = path.join(APP_DIR, 'scripts', 'refresh-builtin-baseline.mjs');
  const run = spawnSync(process.execPath, [baselineScript, '--check'], { cwd: APP_DIR, encoding: 'utf8' });
  const out = `${run.stdout || ''}${run.stderr || ''}`.trim();
  const mismatchLines = out.split(/\r?\n/).filter((l) => /^❌/.test(l));
  if (run.error || run.status !== 0 || mismatchLines.length) {
    add('FATAL', 'builtin-modules.json',
      `内置模块指纹基线失配（${mismatchLines.length || '校验脚本异常'}）—— 改过内置模块代码但没重算基线，启动会被信任闸拒绝加载`,
      '重算：node scripts/refresh-builtin-baseline.mjs <改过的模块目录名...>；再跑 --check 确认为全一致');
  }
  // 前缀统一由下方 console.log 的「门禁 D 」提供，这里不再重复拼，避免输出成「门禁 D 门禁 D」
  gateBaselineLine = mismatchLines.length
    ? `指纹基线：失配 ${mismatchLines.length} 个文件`
    : `指纹基线：${run.status === 0 ? '全部一致' : '校验异常'}`;
} catch (e) {
  add('FATAL', 'builtin-modules.json', `指纹基线校验无法执行：${e?.message || e}`, '确认 scripts/refresh-builtin-baseline.mjs 存在且可执行');
}

// ── 输出 ───────────────────────────────────────────────────────────────────
const FATAL = findings.filter((f) => f.level === 'FATAL');
const EXCLUDE = findings.filter((f) => f.level === 'EXCLUDE');
const WARN = findings.filter((f) => f.level === 'WARN');

/**
 * 把体检命中的目标转成 bsdtar/libarchive 可用的 --exclude 模式。
 *
 * libarchive 的 --exclude 不带 ^ 时按「任意层级 basename」匹配，历史事故就是这么来的：
 *   --exclude=dist     → 连 node_modules/js-yaml/dist/* 一起删（装完双击没反应）
 *   --exclude=data-*   → 删 src/data-dir.js、undici 的 data-url.js（同上）
 * 但只写 ^dist/ 这种顶层锚定也不行：会漏排 resources/app/data（真正存 API Key 的位置）
 * 和 resources/app/dist。本机实测（bsdtar 3.8.9）唯一稳妥的形态是
 * 「^./ + 精确相对路径（目录补 /）」，误删 0、漏排 0。
 * 固定模板（含 * ?）保留任意层级匹配，用来兜住可能出现在任意深度的历史备份目录。
 */
function toExcludePattern(target) {
  if (/[*?]/.test(target)) return target;
  let isDir = false;
  try { isDir = fs.statSync(path.join(ROOT, target)).isDirectory(); } catch { /* 命中后已被挪走 */ }
  return `^./${target}${isDir ? '/' : ''}`;
}
const excludePatterns = [...new Set([
  ...[...excludeTargets].map(toExcludePattern),
  ...ALWAYS_EXCLUDE_PATTERNS,
])].sort();

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ root: ROOT, scannedFiles, findings, excludePatterns, ok: FATAL.length === 0 }, null, 2));
  process.exit(FATAL.length === 0 ? 0 : 1);
}

console.log(`发布前体检  根目录=${ROOT}`);
console.log(`已扫描源码文件 ${scannedFiles} 个（跳过 node_modules / data / 二进制）`);
if (gateTestLine) console.log(`门禁 A 测试：${gateTestLine}`);
if (gateGraphLine) console.log(`门禁 B 求值图：${gateGraphLine}`);
if (gateIntegrityLine) console.log(`门禁 C ${gateIntegrityLine}`);
if (gateBaselineLine) console.log(`门禁 D ${gateBaselineLine}`);
console.log('');

if (FATAL.length) {
  console.log(`✗ FATAL ${FATAL.length} 项 —— 先处理再打包：`);
  for (const f of FATAL) console.log(`   · ${f.target}  ${f.message}  → ${f.hint}`);
  if (GATE_NOTES.length) {
    // 测试红了却只说"红了"没用，必须让人一眼看到哪条 not ok。
    console.log('   门禁 A 现场（最后 40 行，已滤掉沙箱安全策略噪音）：');
    for (const line of GATE_NOTES) console.log(`   ${line}`);
  }
  console.log('');
}
if (EXCLUDE.length) {
  console.log(`! 必须排除 ${EXCLUDE.length} 项（本机存在是正常的，问题是别压进 zip）：`);
  for (const f of EXCLUDE) console.log(`   · ${f.target}  ${f.message}`);
  console.log('');
}
if (WARN.length) {
  console.log(`~ 建议检查 ${WARN.length} 项：`);
  for (const f of WARN) console.log(`   · ${f.target}  ${f.message}  → ${f.hint}`);
  console.log('');
}

console.log('打包时请显式排除（示例，Windows 自带 tar / libarchive 可用）：');
// 列出**全部**待排除项（含 FATAL 级的 data/ 与 *.bak-*）；每项都用精确路径锚定，
// 绝不能输出 --exclude dist 这种裸 basename，否则会误删运行时文件。
const excl = excludePatterns.map((p) => `--exclude "${p}"`).join(' ');
console.log(`   tar -a -c -f QQAgent-release.zip ${excl} -C "${ROOT}" .`);
console.log('\n打包后必须复检（排除规则误删运行时文件不报错，只表现为「装完双击没反应」）：');
console.log('   tar -x -f QQAgent-release.zip -C ./unpacked');
console.log('   node resources/app/scripts/check-package.mjs --dir ./unpacked --report check.json');
console.log('   退出码必须为 0 —— 检查器会全量核对包内每个静态相对 import/require 的目标文件。');

if (pkgVer) {
  // 这条不是代码能"检查"出来的：远程 version.json 真的落后，本地也看不出来。
  // 只能把动作写在发版流程里，否则用户端会一直读 CDN 上的旧文件（反馈第 11 条）。
  console.log(`\n提醒：更新源走 jsDelivr 的 @main，实测约 12 小时才刷新。发版（${pkgVer}）后请：`);
  console.log(`   curl "https://purge.jsdelivr.net/gh/<owner>/<repo>@main/version.json"`);
  console.log('   或把引用改成 @v' + pkgVer + ' 这类 tag —— 否则用户端仍会读到旧 version.json。');
}
console.log(FATAL.length ? '\n结论：✗ 不能打包' : '\n结论：✓ 可以打包（记得按上面的排除清单）');
process.exit(FATAL.length ? 1 : 0);
