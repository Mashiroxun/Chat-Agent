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
// 版本基准：gate.js 2026-11-25 / 11-19 的"最完整"口径（含 http/https/http2/
// dns/undici/ws、process-exit 的方括号/解构/别名、builtin-bypass 的别名链）。

export const DANGER_PATTERNS = Object.freeze({
  /** 凭据读取：必须覆盖真实存放凭据的文件名与字段。 */
  credentialRead:
    /account\.json|config\.json|\.env\b|apiKey\s*[:=]\s*['"][^'"]{8,}|dshProviderKeys|accessToken|httpAccessToken|\bcookie\b/i,

  /**
   * 终止进程：点号前后允许空白/换行；方括号、解构、别名四种等价写法全覆盖。
   * 注意 `process['exit']` 这类**无调用**形态由 builtinModuleBypass 的
   * `\bprocess\s*\[` 兜底（gate.js 历来如此，两边口径一致）。
   */
  processExit:
    /\bprocess\s*\.\s*(?:exit|abort)\s*\(|\bprocess\s*\[\s*['"`](?:exit|abort)['"`]\s*\]\s*\(|(?:const|let|var)\s*\{[^}]*\b(?:exit|abort)\b[^}]*\}\s*=\s*(?:globalThis\s*\.\s*)?process\b|\b(?:const|let|var)\s+([a-zA-Z_$][\w$]*)\s*=\s*(?:globalThis\s*\.\s*)?process\b[\s\S]{0,200}?\b\1\s*\.\s*(?:exit|abort)\s*\(/,

  /**
   * 高危模块导入：含 fs/child_process/net 全家桶 + http/https/http2/dns/undici/ws。
   * 锚点 `[^\w$]` 不排除 `.`（覆盖 module.require / globalThis.require）；
   * 反引号说明符与无空格 ESM/re-export 均已覆盖。
   */
  dangerousImport:
    /(?:^|[^\w$])(?:import\s*[\s\S]*?from\s*|export\s*(?:\*|\{)[\s\S]*?from\s*|import\s*\(?\s*|require\s*\)?\s*\(\s*|import\s+)['"\u0060](?:node:)?(?:fs(?:\/promises)?|child_process|cluster|dgram|net|tls|http2|https?|dns|undici|ws|worker_threads|inspector|v8|vm|module)['"\u0060]/,

  /**
   * 不经 import 取内置模块：getBuiltinModule / binding 的点号、方括号、解构、
   * 别名与链调用形态。末尾的 `\bprocess\s*\[` 是任意方括号访问的兜底。
   */
  builtinModuleBypass:
    /process\s*\.\s*getBuiltinModule\b|process\s*\.\s*binding\s*\(|(?:const|let|var)\s*\{[^}]*\b(?:getBuiltinModule|binding)\b[^}]*\}\s*=\s*(?:globalThis\s*\.\s*)?process\b|\bprocess\s*\[|\bgetBuiltinModule\s*\(|\b[\w$]+\s*(?:\.\s*|\?\s*\.\s*)(?:binding|getBuiltinModule)\s*\(|(?:const|let|var)\s+[\w$]+\s*=\s*(?:globalThis\s*\.\s*)?process\s*(?:;|,|\r?\n)|(?:const|let|var)\s+[\w$]+\s*=\s*(?:globalThis|global|window|self)\s*\.\s*process\b|(?:const|let|var)\s+[\w$]+\s*=\s*process\s*\.\s*(?:binding|getBuiltinModule)\b/,

  /** 向上穿越路径：相对 ../ 与 path.join(..., process.cwd(), '..') 两种形态。 */
  pathEscape:
    /\.\.\s*[\\/]|path\.join\([^)]*process\.cwd\(\)\s*,\s*['"]\.\./,

  /** 读取环境变量：点号（含拆行）、解构、方括号三种形态。 */
  envRead:
    /\bprocess\s*\.\s*env\b|(?:const|let|var)\s*\{[^}]*\benv\b[^}]*\}\s*=\s*(?:globalThis\s*\.\s*)?process\b|\bprocess\s*\[\s*['"]env['"]\s*\]/
});

export default DANGER_PATTERNS;
