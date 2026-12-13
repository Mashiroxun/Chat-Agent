// 危险规则**正则的唯一真源**（2026-11-29 · BugFix 快捷路径 P2-1）。
//
// ── 为什么有这个文件 ────────────────────────────────────────────────────
// forge 闸（forge/gate.js）与 fix 协议闸（fix/checks.js）原来各手抄了一份
// DANGER_RULES。两份表的**规则集合 / level / 文案**本来就该不同（一个管"生成
// 全新扩展"，一个管"改现有代码"），但**正则必须同源** —— 否则同一段危险代码
// 在两边结论不一致。历史上这个漂移反复出 P1/P2：2026-11-29 实测
//   import x from 'node:https'; const e2 = process['exit'];
// 在 forge 被拦、在 fix 却放行（危险网络栈 + 进程终止能力无声进入补丁）。
//
// 这里只收拢"两边都有、且历史上漂移过"的 block 级正则。`child-process` 刻意
// **不**进本表：gate.js 的版本含 `\bexec\s*\(`，在 fix 侧会把极常见的
// `re.exec(...)` 全部误判成 shell 调用；那条按各自场景保留。
// 其余规则（network / dynamic-eval / write-protected / timer-leak 等）
// 语义按场景不同，也继续留在各自文件里，不强行合并。
//
// ⚠️ 改这里的任何一条正则 = 同时改两道闸。不要再在 gate.js / checks.js 里
//    内联这些正则（那正是漂移的根源）。
//
// 2026-12-05：新增「取走全局对象 / process 本身」的判定（block 级）—— 插件准入闸实测被
// `const g = (0, globalThis); g['proc' + 'ess']['getBuiltin' + 'Module']('node:fs')` 整组绕过：
// 旧的别名锚点 `const x = globalThis;` 被逗号表达式让开；成员名拆成两段字符串后，上面几条
// 规则全都认不出。这一条**不是正则**，是按结构判定的扫描器 `findGlobalTake()`（见其注释：
// 同一天先按"出现形态"枚举了两条正则，实测既漏又误伤，当天改成结构判定）。三道闸共用：
// plugin-loader.js（准入）、forge/gate.js、fix/checks.js。

import { scrubComments } from '../comment-strip.js';
import { stripStringLiterals, decodeIdentifierEscapes } from '../deobfuscate.js';
//
// 版本基准：gate.js 2026-11-25 / 11-19 的"最完整"口径（含 http/https/http2/
// dns/undici/ws、process-exit 的方括号/解构/别名、builtin-bypass 的别名链）。

export const DANGER_PATTERNS = Object.freeze({
  /** 凭据读取：必须覆盖真实存放凭据的文件名与字段。 */
  credentialRead:
    /account\.json|config\.json|\.env\b|apiKey\s*[:=]\s*['"][^'"]{8,}|dshProviderKeys|accessToken|httpAccessToken|\bcookie\b/i,

  /**
   * 终止进程：点号前后允许空白/换行；方括号、解构、别名四种等价写法全覆盖。
   * 2026-12-05：补 `kill` —— `process.kill(pid, 'SIGTERM')` 与 exit/abort 同属
   *   拒绝服务/杀别的进程，插件与自动生成代码都没有正当理由调用。
   * 注意 `process['exit']` 这类**无调用**形态由 builtinModuleBypass 的
   * `\bprocess\s*\[` 兜底（gate.js 历来如此，两边口径一致）。
   */
  processExit:
    /\bprocess\s*\.\s*(?:exit|abort|kill)\s*\(|\bprocess\s*\[\s*['"`](?:exit|abort|kill)['"`]\s*\]\s*\(|(?:const|let|var)\s*\{[^}]*\b(?:exit|abort|kill)\b[^}]*\}\s*=\s*(?:globalThis\s*\.\s*)?process\b|\b(?:const|let|var)\s+([a-zA-Z_$][\w$]*)\s*=\s*(?:globalThis\s*\.\s*)?process\b[\s\S]{0,200}?\b\1\s*\.\s*(?:exit|abort|kill)\s*\(/,

  /**
   * 高危模块导入：含 fs/child_process/net 全家桶 + http/https/http2/dns/undici/ws。
   * 锚点 `[^\w$]` 不排除 `.`（覆盖 module.require / globalThis.require）；
   * 反引号说明符与无空格 ESM/re-export 均已覆盖。
   */
  dangerousImport:
    /(?:^|[^\w$])(?:import\s*[\s\S]*?from\s*|export\s*(?:\*|\{)[\s\S]*?from\s*|import\s*\(?\s*|require\s*\)?\s*\(\s*|import\s+)['"\u0060](?:node:)?(?:fs(?:\/promises)?|original-fs|child_process|cluster|dgram|net|tls|http2|https?|dns|undici|ws|worker_threads|inspector|v8|vm|module|process|electron(?:\/.*)?|@electron\/remote(?:\/.*)?)['"\u0060]/,

  /**
   * 不经 import 取内置模块：getBuiltinModule / binding 的点号、方括号、解构、
   * 别名与链调用形态。末尾的 `\bprocess\s*\[` 是任意方括号访问的兜底。
   * 2026-12-05：补「别名的方括号访问」`p['getBuiltinModule']` —— plugin-loader 的同名规则
   * 一直有这一支，这份真源漏了（又一处漂移）；归一化把 `p['getBuiltin' + 'Module']`
   * 折回完整名字后，正是靠这一支重新命中。
   */
  builtinModuleBypass:
    /process\s*\.\s*getBuiltinModule\b|process\s*\.\s*binding\s*\(|(?:const|let|var)\s*\{[^}]*\b(?:getBuiltinModule|binding)\b[^}]*\}\s*=\s*(?:globalThis\s*\.\s*)?process\b|\bprocess\s*\[|\bgetBuiltinModule\s*\(|\b[\w$]+\s*(?:\.\s*|\?\s*\.\s*)(?:binding|getBuiltinModule)\s*\(|\b[\w$]+\s*\[\s*['"](?:binding|getBuiltinModule)['"]\s*\]|(?:const|let|var)\s+[\w$]+\s*=\s*(?:globalThis\s*\.\s*)?process\s*(?:;|,|\r?\n)|(?:const|let|var)\s+[\w$]+\s*=\s*(?:globalThis|global|window|self)\s*\.\s*process\b|(?:const|let|var)\s+[\w$]+\s*=\s*process\s*\.\s*(?:binding|getBuiltinModule)\b/,

  /** 向上穿越路径：相对 ../ 与 path.join(..., process.cwd(), '..') 两种形态。 */
  pathEscape:
    /\.\.\s*[\\/]|path\.join\([^)]*process\.cwd\(\)\s*,\s*['"]\.\./,

  /** 读取环境变量：点号（含拆行）、解构、方括号三种形态。 */
  envRead:
    /\bprocess\s*\.\s*env\b|(?:const|let|var)\s*\{[^}]*\benv\b[^}]*\}\s*=\s*(?:globalThis\s*\.\s*)?process\b|\bprocess\s*\[\s*['"]env['"]\s*\]/,
});

// ── 取走全局对象 / process 本身：按结构判定（2026-12-05）────────────────────
//
// 为什么不用正则去枚举"出现形态"：形态枚举既漏又误伤。同一天先写了两条按形态枚举的正则，
// 拿真实世界的正常代码（Node 自带 npm 及其 118 个依赖、undici / ws 等，共 1804 个 JS 文件）
// 与新构造的变体实测，结论如下 ——
//   · 漏：`process ?? null`、`true ? process : null`、`export default process`（另一个文件
//     import 进来用）整组过闸；`cond ? globalThis : x` 也因为要豁免对象键（`(?!\s*:)`）而放行。
//     而别名不可见时，`g.fetch(url)` 在准入闸没有任何规则认得（FETCH 规则只认裸 fetch 与
//     `全局名.fetch`）—— 所以"取走 globalThis / global"这一步是防直连网络的唯一防线。
//   · 误伤：`const { env } = process;`、`const { depth, global, prefix } = options`、
//     `get global() {}`、`async global => {}` 这类正常写法被拦（62 个文件）—— 已装的第三方
//     插件只要含这些写法，升级后就会被准入闸拒绝加载。
//
// 口径：对 `globalThis` / `global` / `process` 的每个**裸出现**，先排除一小组"明确不是取走"
// 的形态，其余一律算取走。
//   不算取走：`typeof X`；声明名（`const/let/var/function/class X`，含声明列表 `var a, X, b`）；
//   `X.成员`（交给各条成员规则分别判）；`X(`（名为 X 的方法 / 函数）；`X = …` / `X => …`
//   （给同名变量赋值 / 单参数箭头函数）；对象键与解构改名 `{ X: p }`；解构简写
//   `const { a, X, b } = o`；箭头形参 `(X, y) => …`；独立语句 / 类字段 `X;`；`x in X`。
//   **只对 process** 另有两条豁免：`{ … } = process` 是在取它的成员（env / argv），不算取走；
//   守卫式的逻辑 / 三元上下文（`typeof process === 'object' && process`、`cond ? process : x`、
//   `process ?? x`）也不算 —— 同构库里到处是这种写法，而 process 别名能碰到、成员规则又
//   认不出的尾部（exit / abort / kill / chdir）只剩拒绝服务一类。
//   globalThis / global **不做这两条豁免**：它们的别名能碰到 fetch（绕过 safe-fetch 的 SSRF 防线）。
//
// 已知局限（2026-12-05 实测口径，改之前先看 tests/plugin-gate-20261205.test.mjs 的两组样本）：
//   · 多拦：文件里把 global / process 当**局部变量名或形参**用的（npm CLI 的写法、UMD 包装的
//     `(function (global) {…})`），使用处会被判成取走 —— 静态文本分不清作用域，宁可误报；
//     正则字面量里的字样（`/\bglobal\b/`，去字符串不处理正则字面量）、`import process from
//     'node:process'` 的绑定名（这种导入本来就被高危模块规则拦）同理。
//     真实世界语料（Node 自带 npm 及 118 个依赖、undici / ws 等，1804 个 JS 文件）命中 49 个（2.7%）：
//     绝大多数是真的在把全局对象 / 进程对象当值传递（UMD 包装、npm 命令行、undici 内部），
//     其余就是上面这几类误报；项目自带的 21 个模块 / 58 个 JS 文件 0 命中。
//   · 少拦（有意）：守卫式上下文里的 process（见上）；`X.成员` 交给各条成员规则分别判 ——
//     所以 `process.exit` / `process.env` / `process.kill` 照旧被拦；`process.kill` 的
//     成员别名（`const k = process.kill; k(pid)`）仍不在静态规则覆盖内。
//
// ⚠️ 这里的任何调整 = 同时改三道闸。改之前先量两头（tests/plugin-gate-20261205.test.mjs 里
//   各有一组样本）：对抗样本（覆盖）与正常写法（误伤），两头都过了再改。

/** 裸标识符。连字符 / 反斜杠相邻的不是标识符（CSS 类名文本、正则字面量里的 `process\.x`）。 */
const GLOBAL_IDENT_RE = /(?<![\w$.#-])(globalThis|global|process)\b(?![-\\])/g;
/** 紧挨着的是声明关键字或 typeof。 */
const DECL_HEAD_RE = /(?:^|[^\w$.])(?:const|let|var|function|class|typeof)\s*$/;
/** 声明列表的中段：`var a, X, b;`。往前只有标识符、逗号、空白，再往前是声明关键字。 */
const DECL_LIST_RE = /(?:^|[^\w$.])(?:var|let|const)[\w$,\s]*$/;
/** 箭头函数的形参表：`(X, y) => …`。 */
const ARROW_PARAMS_RE = /^[^(){[\]]*\)\s*=>/;
/** 解构绑定的收尾：`… } = 右值`（不是 `==`）。 */
const DESTRUCT_RE = /^[^{}]*\}\s*=(?!=)/;

/**
 * 取走全局对象 / process 本身 —— 按结构判定。
 * @param {string} noStr 去掉字符串、去掉注释后的源码（三道闸本来就这样准备文本）
 * @returns {number} 第一处"取走"的下标；没有则 -1
 */
export function findGlobalTake(noStr) {
  const s = String(noStr ?? '');
  GLOBAL_IDENT_RE.lastIndex = 0;
  for (let m; (m = GLOBAL_IDENT_RE.exec(s)) !== null;) {
    const i = m.index;
    const end = i + m[0].length;
    let p = i - 1;
    while (p >= 0 && /\s/.test(s[p])) p -= 1;
    const prev = p >= 0 ? s[p] : '';            // 前一个非空白字符
    let j = end;
    while (j < s.length && /\s/.test(s[j])) j += 1;
    const next = s[j];                          // 后一个非空白字符
    const head = s.slice(Math.max(0, i - 14), i);
    if (DECL_HEAD_RE.test(head)) continue;
    if (prev === ',' && DECL_LIST_RE.test(s.slice(Math.max(0, i - 400), i))) continue;
    if (/(?:^|[^\w$.])(?:in|instanceof)\s*$/.test(head)) continue;
    if (/^\s*instanceof\b/.test(s.slice(end))) continue;         // X instanceof Y：只得到一个布尔值
    if (next === '.' && /[\w$]/.test(s[j + 1] ?? '')) continue;
    if (next === '(') continue;
    // 2026-12-06（复核）：`if (process)` / `while (process)` / `switch (process)` /
    //   `Boolean(process)` 只是在读它的真值，没有把全局对象取走。旧实现把这类
    //   守卫判成"取走"，正常插件（Node 环境探测、UMD 包装）被整包拒绝。
    if (next === ')' && /(?:^|[^\w$.])(?:if|while|switch|Boolean|Number|String)\s*\(\s*$/.test(head)) continue;
    // 形参：function f(process) { ... } —— 名字叫 process 的局部参数与全局无关
    if (next === ')' && /[\w$)\]]\s*\(\s*$/.test(head) && /^\s*(?:\{|=>)/.test(s.slice(end + 1))) continue;
    if (next === '=' && s[j + 1] !== '=' && s[j + 1] !== '>') continue;
    if (next === '=' && s[j + 1] === '>') continue;
    if (prev === '=' && m[0] === 'process') {
      let q = p - 1;
      while (q >= 0 && /\s/.test(s[q])) q -= 1;
      if (q >= 0 && (s[q] === '}' || s[q] === ']')) continue;   // { env } = process：取成员
    }
    if (next === ':' && (prev === '{' || prev === ',')) continue;
    if ((next === ',' || next === '}') && (prev === '{' || prev === ',') && DESTRUCT_RE.test(s.slice(end))) continue;
    if ((next === ')' || next === ',') && ARROW_PARAMS_RE.test(s.slice(end))) continue;
    if (next === ';' && (prev === ';' || prev === '{' || prev === '}' || p < 0)) continue;
    if (m[0] === 'process') {
      if (prev === '&' || prev === '|' || prev === '?') continue;
      if (next === '&' || next === '|' || next === ':') continue;
      if (next === '?') {
        const after = s[j + 1];                 // ?. 与 ?[ 不放行：那是成员访问
        if (after !== '.' && after !== '[') continue;
      }
    }
    return i;
  }
  return -1;
}

/** 给已经去过字符串的调用方（插件准入闸）直接用。 */
export function hitsAliasNoStrings(noStr) {
  return findGlobalTake(noStr) >= 0;
}

/**
 * forge / fix 两道闸用的整函数判定：先剥注释、去字符串，再判"取走全局对象 / process"。
 * @param {string} code 源码原文
 * @returns {boolean}
 */
export function hitsGlobalAlias(code) {
  const base = stripStringLiterals(scrubComments(String(code ?? '')));
  if (findGlobalTake(base) >= 0) return true;
  // 标识符里的 \u / \x 转义：`glob\u0061lThis`、`proc\u0065ss` 与字面量完全等价，
  // 但上面这份文本里还是转义形态。只在检测副本上解码，不改变原文。
  const decoded = decodeIdentifierEscapes(base);
  return decoded !== base && findGlobalTake(decoded) >= 0;
}

export default DANGER_PATTERNS;
