// 协议闸 + 自验验证器。
//
// ── 两个东西为什么放在一起 ──
//   它们回答的是同一个问题："这版改动能不能交给人工看一眼？"
//   协议闸判**合规**（是不是碰了禁区、是不是最小改动、声明齐不齐），
//   验证器判**可运行**（语法过不过、自检有没有新增问题、测试绿不绿）。
//   两者都只读暂存区 + 沙箱，谁都不写真实文件。
//
// ⚠️ 静态检查是启发式的，不是沙箱。它挡得住"模型顺手写出危险东西"，
//    挡不住精心构造的绕过 —— 所以它必须与人工闸②配合使用。
//
// ── 为什么不 import extension-forge/gate.js ──
//   本项目约定：每个扩展自包含，不跨插件 import（plugin-loader.js 把"逃出自包含模型"
//   列为要防的事）。所以**规则集合 / level / 文案**在这里有意自留一份，且尺度更严：
//   gate.js 管的是"生成的新扩展"，这里管的是"改现有代码"，后者风险更高。
//   但**正则**不再是手抄两份（2026-11-29 P2-1）：gate.js 与这里都从
//   src/harness/danger-rules.mjs import 同一份真源 —— 那是 src/ 内部模块，
//   与 comment-strip.js 同理，不违反自包含约定。规则条目仍各自持有自己的
//   level/title/why，只有会漂移的正则共享。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { stagedPath, resolveTarget, diffStat, sandboxDir, backupPath } from './core.js';
// 预检模式要用 hunks 在内存里套出"改后文本"（见 P2 段），与 previewAll 同一套逻辑
import { applyHunks } from './prompt.js';
// 2026-11-25 修（BUG-1）：P6 全文判定改为复用共享的**字符串感知**注释剥离。
// 这是 src/ 内部模块（forge/gate.js:23 已先行），不是"跨插件 import"，
// 不违反本文件头声明的自包含约定；自留的朴素版会把字符串里的 // 当注释。
import { scrubComments } from '../../comment-strip.js';
// 2026-11-29（P2-1）：与 forge/gate.js 共用危险正则真源，消灭手抄漂移。
import { DANGER_PATTERNS } from '../danger-rules.mjs';

// ── 危险模式（block 一票否决 / confirm 标红 / notice 提示）────────────────
//
// ⚠️ 规则条目（level/title/why）仍与 gate.js 各自持有 —— 场景语义不同：
//   2026-10-07 的凭据漏洞修复曾**只落到 gate.js**，这份漏了 —— 安全验证实测：
//   `import fs from 'node:fs'` + 读 `config.json` 的改动能通过本协议闸
//   （`passed: true, blocking: 0`），而协议闸正是 self-fix 落盘前唯一的自动防线。
//   2026-11-29（P2-1）根治：会漂移的**正则**已抽到 ../danger-rules.mjs 共享，
//   两处 import 同一份真源，不再靠人工同步；新增规则时才需要检查两边口径。
const DANGER_RULES = [
  { id: 'child-process', level: 'block', re: /\bchild_process\b|\bexecSync\b|\bspawnSync\b|\bexecFileSync\b/,
    title: 'shell 执行（child_process）', why: '修复不应引入系统命令调用 —— 这等于把整台机器交给改动的代码。' },
  // 点号前后允许空白/换行（与 gate.js 同步）：`process\n.exit(` 是合法 JS，字面点号会漏判。
  // 2026-11-29（P2-1）：方括号 / 解构 / 别名等价写法改从共享真源取（原来只认字面点号）。
  { id: 'process-exit', level: 'block', re: DANGER_PATTERNS.processExit,
    title: '终止进程（process.exit）', why: '会直接杀掉整个应用。要表达"这次调用失败"请 return { isError: true }。' },
  // 凭据：必须覆盖**真实存放凭据的文件名**。
  // 教训（与 gate.js:52 同源）：原规则只认 account.json，而 API Key 实际在
  // data/config.json 里 —— `JSON.parse(fs.readFileSync('data/config.json')).apiKey`
  // 完整地穿了过去。`apiKey\s*[:=]\s*['"]…` 只挡得住"硬编码字面量"。
  { id: 'credential-read', level: 'block',
    re: DANGER_PATTERNS.credentialRead,
    title: '读取凭据', why: '凭据泄露的一票否决项：API Key 在 config.json，网关 token 也在配置里。需要配置请走既有的配置 API。' },
  // 能力闸：字符串黑名单追不上 require('f'+'s') 这类等价写法，但**import 目标本身
  // 是无法等价改写的**（`export … from 'node:fs'` 与变量 import 是已知漏网，见
  // plugin-loader.js 的注释 —— 那需要 AST 解析才能根治，这里先守住常见形态）。
  { id: 'dangerous-import', level: 'block',
    // ⚠️ 2026-10-28 修（审计 H1，与 gate.js:77 同步）：锚点原为 `[^\w$.]`，把 `.` 排除
    //   在外，于是 module.require('fs') / globalThis.require('net') 这类**属性访问式取模块**
    //   完全匹配不到 —— 而它们正是最省事的绕过写法。现改为 `[^\w$]`（不排除 `.`），
    //   并把 require 分支放宽到 `require\s*\)?\s*\(\s*` 以覆盖 `(require)('fs')`。
    //   **改这张表必须同步 gate.js 的同名规则。**
    // ⚠️ 2026-11-25 修（BUG-3）：本表与 gate.js:95 漂移 —— 三种等价写法 self-fix 全漏、
    //   forge 全拦：`import{fs}from'node:fs'`（无空格，原为 `import\s` 强制空白）、
    //   `require(`node:fs`)`（反引号说明符，原只有 `['"]`）、
    //   `export * from 'node:fs'`（原 `\bexport\s[\s\S]{0,80}?` 形态不覆盖）。
    //   现改为与 gate.js 逐字同口径（`import\s*` / `['"\u0060]` / 不限长窗口）。
    // 2026-11-29（P2-1）：补 http/https/http2/dns/undici/ws —— 从共享真源取，
    // 与 gate.js 逐字同口径（同一份正则，不再手抄）。
    re: DANGER_PATTERNS.dangerousImport,
    title: '导入高危 Node 模块（fs / child_process / net / vm 等）',
    why: '修复不应直接读文件、起进程或开 socket —— 那会绕过整套权限体系，也正是凭据泄露与命令执行的入口。' },
  // 与 gate.js 同步：`process\n.env` 合法且确实访问 process.env，字面点号正则漏判；
  // 2026-11-18 再补解构与方括号两种最自然的写法（`const { env } = process`）。
  { id: 'env-read', level: 'block',
    re: DANGER_PATTERNS.envRead,
    title: '读取环境变量（process.env）', why: '环境变量里有 token / 密钥。与读 config.json 同等级。' },
  // 与 gate.js 的 builtin-module-bypass 同步（Node 22+ 的不经 import 取模块通道）。
  { id: 'builtin-module-bypass', level: 'block',
    // ⚠️ 2026-11-25 修（BUG-3）：与 gate.js:115 漂移 —— 缺末尾 `\bgetBuiltinModule\s*\(`，
    //   `const p = process; p.getBuiltinModule('fs')` 这类别名写法三种形态全接不住。
    // 2026-11-29（P2-1）：共享真源含 `\bprocess\s*\[` 兜底（任意方括号访问），
    // 这正是 `const e2 = process['exit'];` 在 forge 被拦、这里却放行的那条缺口。
    re: DANGER_PATTERNS.builtinModuleBypass,
    title: 'process.getBuiltinModule / process.binding', why: '不经 import 直接取内置模块，等于绕开模块检查。' },
  { id: 'path-escape', level: 'block', re: DANGER_PATTERNS.pathEscape,
    title: '向上穿越路径', why: '改动引入了越出自身目录的路径访问。' },
  { id: 'dynamic-eval', level: 'confirm', re: /\beval\s*\(|new\s+Function\s*\(|vm\.runIn/,
    title: '动态执行（eval / new Function）', why: '入参若可被外部影响，等于任意代码执行。' },
  { id: 'destructive-fs', level: 'confirm', re: /\brmSync\s*\(|\brmdirSync\s*\(|\brimraf\b|\btruncateSync\b/,
    title: '删除类文件操作', why: '修复不应删除文件。需要重置状态请覆盖写为初始值。' },
  { id: 'write-outside', level: 'confirm', re: /\bwriteFileSync\s*\(/,
    title: '写文件', why: '确认这个写操作的范围是否只在自己目录内。' },
  { id: 'console-log', level: 'notice', re: /\bconsole\.log\s*\(/,
    title: '残留调试输出', why: '生产代码请用 logger / api.log()。' }
];

// 2026-11-25 修（BUG-1）：原自留的 scrubComments 用朴素正则剥注释，
// 字符串里的 `//`（如 `const u='https://x'; import fs from 'node:fs';`）会被当成
// 行注释抹到行尾，连同后面的危险调用一起从脱敏文本里消失 —— P6 一票否决整段失明。
// 现直接复用 ../../comment-strip.js 导出的同名函数（字符串/模板插值感知、等长替换），
// 与 gate.js 同源，避免两份实现再次漂移。

/** 白名单验证器 —— 模型只能从这张表里选，不能提供任意命令。 */
export const VERIFIERS = [
  { id: 'syntax', label: '语法检查', hard: true, desc: 'node --check 解析每个改动的 JS 文件' },
  { id: 'protocol', label: '协议闸', hard: true, desc: 'P1-P9 合规检查 + 五道闸门' },
  { id: 'scan', label: '自检扫描', hard: false, desc: '对改动文件跑静态扫描，对比改动前基线' },
  { id: 'tests', label: '回归测试', hard: false, desc: '跑白名单测试脚本（cwd 指向沙箱）' },
  { id: 'load', label: '加载冒烟', hard: false, desc: '在子进程里 import 沙箱入口并跑一次 setup()' }
];

export const VERIFIER_IDS = VERIFIERS.map((v) => v.id);

// ── 协议闸 ────────────────────────────────────────────────────────────────

/**
 * 跑协议闸 P1-P9。P10（不得重试到通过）由 routes 的回炉循环控制，不在这里。
 *
 * @param {object} [opts]
 * @param {boolean} [opts.preview] 预检模式（fix.create 时调用）：此时**暂存区还没生成**
 *   （批准前一个字节都不写），P2 的"读暂存区"必然失败。开启后改用 hunks 在内存里
 *   套出改后文本，让预检给出真实结论，而不是恒报「P2 暂存区缺少文件」的假阻断。
 * @returns {{passed:boolean, blocking:number, violations:Array<{code,level,title,detail}>}}
 */
export function runProtocolGate(root, appRoot, dataRoot, rec, opts = {}) {
  const V = [];
  const push = (code, level, title, detail) => V.push({ code, level, title, detail: detail || '' });

  const prop = rec?.proposal || {};
  const changes = Array.isArray(prop.changes) ? prop.changes : [];

  // ── 空提案 = 「本次无需代码修复」（合法终态，**不是**违规）──────────────────
  // 为什么必须在这里早返回：prompt.js 明确允许这种产物 ——
  //   「若这个问题不该由代码修复（例如其实是配置问题、或用户操作问题），changes 给空数组，
  //     并在 expectedEffect 里说明应该怎么做。」
  // 但原来这里把空 changes 当 P1 阻断，于是形成**自相矛盾的死循环**（2026-10-08 用户报障）：
  //   诊断说"静态扫描无警告/严重，模型无需介入" → 模型照 prompt 给空 changes
  //   → P1/P8 阻断 → 界面提示"让模型按上面的阻断原因重提" → 模型还是给空 changes
  //   → 永远过不了闸门，也永远不落地任何改动；还堆了一屏"阻断 2 项"的工单。
  // 放行是否安全：空提案没有任何可落地内容 —— core.js 的 commit 对空 changes 直接拒绝
  //   （'没有改动可落地'），fix.apply 也只会 stage 0 个文件。所以放行只等于"无事可做"，不是放水。
  if (!changes.length) {
    const advice = String(prop.expectedEffect || '').trim();
    return {
      passed: true, blocking: 0, noChange: true,
      violations: [{
        code: 'N0', level: 'info',
        title: '本次无需代码修复（提案没有改动项）',
        detail: '提案的 changes 为空 —— 这是 prompt 允许的合法产物（问题不该由代码修复时如此）。'
          + '没有可落地、也没有可验证的内容，因此判定为「无事可做」，而不是协议违规。'
          + (advice ? `\n提案给出的建议：${advice.slice(0, 300)}` : '')
      }]
    };
  }

  // ── P1 声明义务 ──
  const need = [
    ['rootCause', String(prop.rootCause || '').trim(), '根因'],
    ['expectedEffect', String(prop.expectedEffect || '').trim(), '预期效果'],
    ['rollback', String(prop.rollback || '').trim(), '回滚方式']
  ];
  for (const [k, v, label] of need) {
    if (!v) push('P1', 'block', `P1 声明缺失：${label}`, `提案必须有「${label}」字段（k=${k}）。`);
  }
  // （原「changes 为空 → P1 block」已上移为上面的 noChange 早返回：空提案不再算违规。）
  for (const c of changes) {
    if (!String(c.intent || '').trim()) push('P1', 'block', `P1 声明缺失：${c.path} 没说意图`, '每个改动项都要写"为什么改这里"。');
  }

  // ── P8 单一目标 ──
  if (!rec?.target?.file && !prop.targetFile) {
    push('P8', 'block', 'P8 单一目标：没有指明目标问题', '一次修复必须绑定一个明确的目标问题（file/line/ruleId）。');
  }
  if (changes.length > 6) {
    push('P8', 'warn', `P8 单一目标：涉及 ${changes.length} 个文件`, '一次修复只解决一个问题。涉及文件过多时，很可能夹带了无关改动。');
  }

  // ── P3 自我指涉 / P4 凭据 / P5 用户数据 / 后缀 ──
  for (const c of changes) {
    const r = resolveTarget(root, appRoot, dataRoot, c);
    if (!r.ok) {
      // 走到这里就说明目标**不允许改**，无论 L0（自我指涉）还是超出白名单，
      // 结论都是 block —— 原来写成 `r.level === 'L0' ? 'block' : 'block'`，
      // 两个分支一样，读代码时会误以为存在"非 L0 可以放行"的语义。
      push(r.level === 'L0' ? 'P3' : 'P4/P5', 'block', `禁止的改动目标：${c.path}`, r.error);
      continue;
    }
    // L1 核心是否放行由配置决定；这里先记录级别，路由层按 allowCoreFiles 再加一条 block
    c.level = r.level;
  }

  // ── P2 最小改动 + P6 危险模式 ──
  for (const c of changes) {
    const st = stagedPath(root, idOf(rec), c);
    let after = null;
    try { after = fs.readFileSync(st, 'utf8'); } catch { after = null; }
    if (after === null && opts.preview === true) {
      // ⚠️ 2026-10-28 修（审计 M3）：预检（fix.create）时暂存区尚不存在，原实现必然
      //    报「P2 暂存区缺少文件」—— 一条永远成立的假阻断，会让人工判据变成噪声。
      //    这里用提案自带的 hunks 在内存里套一遍（与 previewAll 同源），
      //    让预检检查的是"用户将看到的那份内容"，而不是"文件在不在"。
      let before = '';
      try {
        const r0 = resolveTarget(root, appRoot, dataRoot, c);
        if (r0.ok) before = fs.readFileSync(r0.abs, 'utf8');
      } catch { before = ''; }
      try { after = applyHunks(before, c.hunks || []); } catch { after = null; }
    }
    if (after === null) {
      push('P2', 'block', `P2 暂存区缺少文件：${c.path}`, '提案声明要改，但暂存区里没有这个文件 —— 请重新 apply。');
      continue;
    }
    // 改动前的内容：优先快照，其次真实文件；都没有则视为新建
    let before = '';
    try { before = fs.readFileSync(backupPath(root, idOf(rec), c), 'utf8'); }
    catch {
      const r = resolveTarget(root, appRoot, dataRoot, c);
      try { before = r.ok ? fs.readFileSync(r.abs, 'utf8') : ''; } catch { before = ''; }
    }
    const stat = diffStat(before, after);
    const limit = Math.min(Math.max(40, Math.ceil(stat.oldLines * 0.3)), 200);
    if (stat.changed > limit) {
      push('P2', 'warn', `P2 大改动：${c.path}（${stat.changed} 行）`,
        `改动行数 ${stat.changed} 超过阈值 ${limit}（该文件 ${stat.oldLines} 行 × 30%，上限 200）。请确认没有夹带格式化/重命名/顺手重构。`);
    }
    // JSON 不走 DANGER_RULES（那是 JS 语法规则），但纯 JSON 改动同样可能
    // 把明文密钥写进配置：补一条保守的凭据字面检查（R12 P2）。
    if (/\.json$/i.test(c.path)) {
      const secretHit = /(?:apiKey|api_key|access[_-]?token|secret|password)\s*:\s*"(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|[A-Za-z0-9_-]{32,})"/i.test(after);
      if (secretHit) {
        push('P6', 'block', `P6 明文凭据写入 JSON（${c.path}）`,
          'JSON 里出现疑似真实密钥的明文值。请用占位符 + 设置页填写，不要把密钥写进代码补丁。');
      }
    }
    if (/\.(js|mjs|cjs)$/i.test(c.path)) {
      const lines = after.split('\n');
      for (const rule of DANGER_RULES) {
        // block 规则由**全文**判定（脱敏注释后 test），跨行写法不再从逐行缝隙里漏过；
        // 逐行仅用于定位行号展示。confirm/notice 保持原逐行语义不变。
        const useFullText = rule.level === 'block';
        const fullHit = useFullText ? rule.re.test(scrubComments(after)) : false;
        let lineNo = null;
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
          if (!rule.re.test(line.replace(/\/\/.*$/, ''))) continue;
          lineNo = i + 1;
          break;
        }
        if (useFullText ? !fullHit : lineNo === null) continue;
        push('P6', rule.level === 'block' ? 'block' : (rule.level === 'confirm' ? 'warn' : 'info'),
          lineNo !== null ? `${rule.title}（${c.path}:${lineNo}）` : `${rule.title}（${c.path}）`, rule.why);
      }
    }
  }

  // ── P9 自验诚实义务 ──
  const plan = Array.isArray(prop.verifyPlan) ? prop.verifyPlan : [];
  if (!plan.length) {
    push('P9', 'block', 'P9 验证计划为空', '模型必须给出验证计划（从白名单验证器里选）。没有计划就无法自验。');
  }
  for (const p of plan) {
    if (!VERIFIER_IDS.includes(String(p?.verifier || ''))) {
      push('P9', 'block', `P9 验证器不在白名单：${p?.verifier}`, `只允许：${VERIFIER_IDS.join(' / ')}。`);
    }
  }
  if (!plan.some((p) => p?.verifier === 'syntax') || !plan.some((p) => p?.verifier === 'protocol')) {
    // 由 warn 升 block：硬性项缺失时，runVerifyPlan 的 passed 不再可信 ——
    // 模型省略 syntax 即可让带 SyntaxError 的改动"通过自验"并落地（CHANGELOG:4142）。
    push('P9', 'block', 'P9 缺少硬性验证器', 'syntax 与 protocol 是硬性项，必须始终包含（缺一即阻断，不可用 warn 放行）。');
  }

  // ── P7 可回滚义务（预检：落地时还会再强制一次）──
  for (const c of changes) {
    const r = resolveTarget(root, appRoot, dataRoot, c);
    if (r.ok && fs.existsSync(r.abs)) {
      // 已存在的文件必须有快照 —— 但 apply 阶段还没快照，所以这里只是提醒
      continue;
    }
  }

  const blocking = V.filter((v) => v.level === 'block').length;
  return { passed: blocking === 0, blocking, violations: V };
}

/** 从 rec 上取 id（协议闸需要它定位暂存区）。 */
function idOf(rec) { return String(rec?.id || ''); }

// ── 验证器 ────────────────────────────────────────────────────────────────

function nodePathOf(ctx) {
  return String(ctx?.nodePath || process.execPath);
}

/** node --check，逐个改动文件。Electron 主进程里必须带 ELECTRON_RUN_AS_NODE。 */
function vSyntax(root, rec, ctx) {
  const items = [];
  for (const c of rec.proposal.changes || []) {
    if (!/\.(js|mjs|cjs)$/i.test(c.path)) continue;
    const st = stagedPath(root, rec.id, c);
    let code = '';
    try { code = fs.readFileSync(st, 'utf8'); } catch { items.push({ file: c.path, status: 'fail', detail: '暂存区缺少文件' }); continue; }
    if (!code.trim()) continue;
    if (code.charCodeAt(0) === 0xFEFF) code = code.slice(1);
    const inputType = /\.cjs$/i.test(c.path) ? 'commonjs' : 'module';
    const res = spawnSync(nodePathOf(ctx), ['--check', `--input-type=${inputType}`], {
      input: code, timeout: (ctx?.timeoutSec || 30) * 1000, encoding: 'utf8',
      windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    });
    if (res.error || res.status === null) {
      items.push({ file: c.path, status: 'skip', detail: res.error?.code === 'ETIMEDOUT' ? '检查器超时' : `检查器未启动（${res.error?.code || '未知'}）` });
      continue;
    }
    items.push(res.status === 0
      ? { file: c.path, status: 'pass', detail: '解析通过' }
      : { file: c.path, status: 'fail', detail: String(res.stderr || res.stdout || '').trim().split('\n').slice(0, 4).join('\n').slice(0, 600) });
  }
  return items;
}

/** 协议闸作为验证器的一项（与 propose 阶段的预检同一套规则，保证口径一致）。 */
function vProtocol(root, appRoot, dataRoot, rec) {
  const g = runProtocolGate(root, appRoot, dataRoot, rec);
  return [{ file: '(协议闸)', status: g.passed ? 'pass' : 'fail', detail: g.passed ? `通过（告警 ${g.violations.filter((v) => v.level === 'warn').length} 项）` : g.violations.filter((v) => v.level === 'block').map((v) => `${v.code} ${v.title}`).join('；') }];
}

/**
 * 静态扫描对比：只看**改动过的文件**有没有新增 finding。
 * 依赖 self-doctor 的 doctor.scan-project 能力（软依赖）；插件没开就 skip 并说明。
 */
function vScan(root, rec, ctx) {
  const scan = ctx?.scanProject;
  if (typeof scan !== 'function') {
    return [{ file: '(自检扫描)', status: 'skip', detail: 'self-doctor 插件未启用或版本过旧，跳过（不影响其它验证项）' }];
  }
  const changed = new Set((rec.proposal.changes || []).map((c) => c.path));
  let after;
  try { after = scan({}); } catch (e) { return [{ file: '(自检扫描)', status: 'skip', detail: `扫描失败：${e?.message || e}` }]; }
  const findings = after?.result?.findings || [];
  const hits = findings.filter((f) => changed.has(f.file) || changed.has(f.file?.replace(/\\/g, '/')));
  const critical = hits.filter((f) => f.severity === 'critical');
  return [{
    file: '(自检扫描)',
    status: critical.length ? 'fail' : 'pass',
    detail: hits.length
      ? `改动文件上有 ${hits.length} 处静态命中（critical ${critical.length}）：\n` + hits.slice(0, 12).map((f) => `  ${f.file}:${f.line} [${f.ruleId}] ${f.detail}`).join('\n')
      : '改动文件上没有静态命中',
    hits: hits.slice(0, 50)
  }];
}

/**
 * 白名单测试：只允许跑 <projectRoot>/.workbuddy/tools/ 下的 .mjs/.js。
 * ⚠️ 诚实声明：测试脚本本身不知道沙箱的存在，所以它**读的是真实副本**，
 *    不是沙箱里的改动版。这一点必须在结果里说明，不能让人误以为"沙箱验过了"。
 */
function vTests(root, rec, ctx, args) {
  const rel = String(args?.file || '').trim();
  if (!rel) return [{ file: '(回归测试)', status: 'skip', detail: '验证计划没有指定测试文件' }];
  const projectRoot = String(ctx?.projectRoot || '');
  const allowedRoot = path.join(projectRoot, '.workbuddy', 'tools');
  // ⚠️ 开发侧测试目录**只有开发机有**（安装版/用户机的项目根下没有 .workbuddy ——
  //   2026-10-10 用户反馈"没有 workbuddy 的就失效"）。目录不存在时 tests 验证
  //   **整体不可用**：必须诚实 skip 并说明替代手段，不能报 fail（模型会误以为
  //   代码有问题），也不能让整个修复流程卡死。
  if (!fs.existsSync(allowedRoot)) {
    return [{
      file: rel,
      status: 'skip',
      detail: '本环境没有开发侧测试目录（.workbuddy/tools，仅开发机存在）—— tests 验证不可用，已跳过。'
        + '请改用 load（加载冒烟）/ scan（静态扫描）验证本次改动。'
    }];
  }
  const abs = path.resolve(projectRoot, rel);
  const back = path.relative(allowedRoot, abs);
  if (!projectRoot || back.startsWith('..') || path.isAbsolute(back) || !/\.(mjs|js)$/i.test(abs)) {
    return [{ file: rel, status: 'fail', detail: `测试文件不在白名单目录（只允许 .workbuddy/tools/ 下的 .mjs/.js）` }];
  }
  if (!fs.existsSync(abs)) return [{ file: rel, status: 'fail', detail: '测试文件不存在' }];
  const res = spawnSync(nodePathOf(ctx), [abs], {
    cwd: String(ctx?.sandbox || projectRoot), timeout: (ctx?.timeoutSec || 30) * 1000,
    encoding: 'utf8', windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', QQ_AGENT_FIX_SANDBOX: String(ctx?.sandbox || '') }
  });
  if (res.error || res.status === null) {
    return [{ file: rel, status: 'skip', detail: res.error?.code === 'ETIMEDOUT' ? `超时（>${ctx?.timeoutSec || 30}s）` : `未启动（${res.error?.code || '未知'}）` }];
  }
  const out = String(res.stdout || '').slice(-8000);
  const err = String(res.stderr || '').slice(-4000);
  return [{
    file: rel, status: res.status === 0 ? 'pass' : 'fail',
    detail: `退出码 ${res.status}（⚠️ 测试脚本按真实路径运行，未隔离到沙箱改动版）`,
    stdout: out, stderr: err
  }];
}

/**
 * 把真实模块目录复制成一份"完整副本"，再用暂存区文件覆盖同相对路径。
 *
 * 2026-11-29（P2-3）：原 vLoad 直接 import 暂存区里的入口 —— 暂存区**只有本次
 * 改动的文件**。多文件模块的入口 `import './sibling.js'` 找不到未改动的兄弟文件，
 * 子进程报 ERR_MODULE_NOT_FOUND → SMOKE_FAIL → 整轮判死，且提案不变时
 * reissue→apply→verify 循环救不了（verifyPlan 固定在提案里）。
 * 修法：复制原目录 → 用暂存文件覆盖 → import 副本入口，兄弟文件自然齐全。
 *
 * 只读副本，不碰真实文件；符号链接（junction 循环）跳过，深度/数量设上限。
 * @param {string} srcDir 真实模块目录
 * @param {string} destDir 副本目录
 * @param {Array<[string,string]>} overlay [副本内相对路径, 暂存文件绝对路径]
 */
function stageModuleCopy(srcDir, destDir, overlay) {
  const MAX_DEPTH = 8;
  const MAX_FILES = 400;
  let copied = 0;
  const walk = (s, d, depth) => {
    if (depth > MAX_DEPTH) return;
    let ents;
    try { ents = fs.readdirSync(s, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.isSymbolicLink()) continue;   // junction 循环一律跳过
      const sp = path.join(s, e.name);
      const dp = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name === 'node_modules' || e.name === '.git') continue;
        walk(sp, dp, depth + 1);
      } else if (e.isFile()) {
        if (++copied > MAX_FILES) return;
        try {
          fs.mkdirSync(path.dirname(dp), { recursive: true });
          fs.copyFileSync(sp, dp);
        } catch { /* 读不了的文件不进副本（import 时自然报错，不会静默放行） */ }
      }
    }
  };
  walk(srcDir, destDir, 0);
  // 副本落在 DATA_DIR 下，拿不到 appRoot/package.json 的 "type":"module" 上下文：
  // 不补这一份的话，.js 入口会被 Node 当 CommonJS 解析，import 语句直接 SyntaxError。
  // 模块自带 package.json（walk 已复制，或暂存覆盖里有）时不覆盖。
  const pkg = path.join(destDir, 'package.json');
  if (!fs.existsSync(pkg)) {
    try { fs.writeFileSync(pkg, '{"type":"module"}\n', 'utf8'); } catch { /* ignore */ }
  }
  for (const [rel, staged] of overlay) {
    const dst = path.join(destDir, ...String(rel).split('/').filter(Boolean));
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(staged, dst);
    } catch { /* 同上 */ }
  }
}

/**
 * 加载冒烟：在**子进程**里 import "真实模块目录 + 暂存覆盖"合成的副本入口，
 * 跑一次 setup()。为什么必须进子进程：模型改的代码一旦 import 进主进程就有
 * 完整权限，崩了/挂死了会拖垮整个机器人。子进程 + 超时是最低成本的隔离。
 */
function vLoad(root, appRoot, rec, ctx) {
  const entries = (rec.proposal.changes || [])
    .filter((c) => /^plugins\/[^/]+\/index\.(js|mjs|cjs)$/.test(c.path) || /^skills\/[^/]+\/index\.(js|mjs|cjs)$/.test(c.path));
  if (!entries.length) return [{ file: '(加载冒烟)', status: 'skip', detail: '本次改动不涉及插件/技能入口，无需冒烟' }];
  const sb = sandboxDir(root, rec.id);
  try { fs.mkdirSync(sb, { recursive: true }); } catch { /* ignore */ }
  const boot = [
    'const path=require("node:path");',
    'const {pathToFileURL}=require("node:url");',
    'const entry=pathToFileURL(process.env.FIX_ENTRY).href;',
    'const mock={registerTool(){},config(){return{}},log(){},warn(){},error(){},',
    '  capability(){return undefined},hasCapability(){return false},fetch:globalThis.fetch,utils:{}};',
    '(async()=>{try{const m=await import(entry);',
    '  if(typeof m.setup==="function")await m.setup(mock);',
    '  else if(typeof m.register==="function")await m.register(mock);',
    '  console.log("SMOKE_OK");',
    '}catch(e){console.log("SMOKE_FAIL "+(e&&e.stack||e));process.exitCode=1;}})();'
  ].join('\n');
  const items = [];
  for (let i = 0; i < entries.length; i++) {
    const c = entries[i];
    const st = stagedPath(root, rec.id, c);
    if (!fs.existsSync(st)) { items.push({ file: c.path, status: 'fail', detail: '暂存区缺少入口文件' }); continue; }
    const rel = String(c.path).replace(/\\/g, '/');
    const moduleRel = path.posix.dirname(rel);                 // 例如 skills/foo
    const srcModule = path.join(appRoot, ...moduleRel.split('/').filter(Boolean));
    const copyRoot = path.join(sb, '__vload__', String(i));
    // 覆盖清单：本次改动里同属这个模块的文件（含入口本身）都盖到副本上。
    const overlay = (rec.proposal.changes || []).map((ch) => {
      const r = String(ch?.path || '').replace(/\\/g, '/');
      const inside = r === rel ? path.posix.basename(rel)
        : (r.startsWith(`${moduleRel}/`) ? r.slice(moduleRel.length + 1) : null);
      return inside ? [inside, stagedPath(root, rec.id, ch)] : null;
    }).filter(Boolean);
    try {
      fs.rmSync(copyRoot, { recursive: true, force: true });
      stageModuleCopy(srcModule, copyRoot, overlay);
    } catch (e) {
      items.push({ file: c.path, status: 'fail', detail: `合成模块副本失败：${e?.message || e}` });
      continue;
    }
    const entry = path.join(copyRoot, path.posix.basename(rel));
    if (!fs.existsSync(entry)) {
      items.push({ file: c.path, status: 'fail', detail: '合成副本中缺少入口文件' });
      continue;
    }
    const res = spawnSync(nodePathOf(ctx), ['--input-type=commonjs', '-e', boot], {
      cwd: sb, timeout: (ctx?.timeoutSec || 30) * 1000, encoding: 'utf8', windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', FIX_ENTRY: entry }
    });
    if (res.error || res.status === null) { items.push({ file: c.path, status: 'skip', detail: '冒烟未完成（超时或未启动）' }); continue; }
    const out = String(res.stdout || '');
    items.push({
      file: c.path,
      status: out.includes('SMOKE_OK') && res.status === 0 ? 'pass' : 'fail',
      detail: (out.includes('SMOKE_OK') ? 'setup() 正常返回' : `setup() 抛错${out.includes('ERR_MODULE_NOT_FOUND') ? '（模块副本仍缺兄弟文件）' : ''}`),
      stdout: out.slice(-4000), stderr: String(res.stderr || '').slice(-2000)
    });
  }
  return items;
}

/**
 * 跑一整套验证计划，返回逐项结果。
 * @returns {{ plan, items, passed, hardFailed, newProblems }}
 */
export function runVerifyPlan(root, appRoot, dataRoot, rec, ctx) {
  const plan = Array.isArray(rec?.proposal?.verifyPlan) ? rec.proposal.verifyPlan : [];
  const items = [];
  for (const p of plan) {
    const vid = String(p?.verifier || '');
    let rows = [];
    try {
      if (vid === 'syntax') rows = vSyntax(root, rec, ctx);
      else if (vid === 'protocol') rows = vProtocol(root, appRoot, dataRoot, rec);
      else if (vid === 'scan') rows = vScan(root, rec, ctx);
      else if (vid === 'tests') rows = vTests(root, rec, ctx, p);
      else if (vid === 'load') rows = vLoad(root, appRoot, rec, ctx);
      else rows = [{ file: vid || '(未知)', status: 'fail', detail: `不在白名单：${vid}` }];
    } catch (e) {
      rows = [{ file: vid || '(未知)', status: 'fail', detail: `验证器抛错：${e?.message || e}` }];
    }
    const meta = VERIFIERS.find((v) => v.id === vid) || { label: vid, hard: false };
    for (const r of rows) items.push({ verifier: vid, label: meta.label, hard: !!meta.hard, ...r });
  }
  const hardIds = new Set(VERIFIERS.filter((v) => v.hard).map((v) => v.id));
  const hardFailed = items.some((i) => i.status === 'fail' && hardIds.has(i.verifier));
  const anyFailed = items.some((i) => i.status === 'fail');
  // 「硬性验证项没跑成」必须和「通过」区分开：
  //   检查器起不来（环境问题）时我们**并不知道**代码是否合法，静默算通过是危险的。
  //   这里单独标出来，UI 上会显示"有硬性项未能运行"，让闸②的人工决断带上这层怀疑。
  const hardSkipped = items.some((i) => i.status === 'skip' && hardIds.has(i.verifier));
  // ⚠️ 硬性项必须"确实在计划里 + 没有 skip/fail"才算通过（CHANGELOG:4142）：
  //   缺失（模型在 verifyPlan 里省略 syntax）与 skip/fail 都算失败 —— 否则带 SyntaxError
  //   的 JS 会被判 passed → status='verified' → 落进 src/，下次启动整机崩。
  //   判"缺失"看 plan 而非 items：syntax 在没有 JS 改动时本就不产出 item，属合法空跑。
  const hardMissing = [...hardIds].filter((id) => !plan.some((p) => String(p?.verifier) === id));
  const hardBad = items.some((i) => hardIds.has(i.verifier) && i.status !== 'pass');
  const hardOk = hardMissing.length === 0 && !hardBad;
  const failures = items.filter((i) => i.status === 'fail');
  return {
    at: Date.now(),
    plan,
    items,
    passed: !anyFailed && hardOk,
    hardFailed,
    hardSkipped,
    hardMissing,
    // 收敛保护用：失败项指纹（集合没缩小就停）
    failureKey: failures.map((i) => `${i.verifier}:${i.file}`).sort().join('|'),
    failCount: failures.length,
    skipped: items.filter((i) => i.status === 'skip').length
  };
}
