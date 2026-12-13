// 自创扩展的**五道闸门**：结构 → 语法 → 危险模式 → 声明-实现一致 → 环境适配。
//
// 全部通过才允许进入"人工确认 → 落地"环节。任一不过就把逐条原因回给模型，
// 让它自己改（这比直接拒绝更好用：模型看到"第 12 行用了 child_process"就会换实现）。
//
// ── 为什么不用 self-doctor/scan.js 的规则 ──
//   1. **语义不同**。scan.js 是 lint（severity: info/warning，"你可能想看看"），
//      对 `eval` 的态度是注释里明写的"计算器技能属预期用法"——刻意宽松。
//      这里要的是**安全策略**（block/confirm/allow），尺度必须更严。
//   2. **项目约定**：每个 Skill 自包含，不跨插件 import
//      （plugin-loader.js 明确把"逃出自包含模型"列为要防的事）。
//   3. 两者的重叠部分（child_process / dynamic-eval / process-exit）在这里都覆盖到了，
//      并额外补上了凭据读取、符号链接等在**生成代码**场景下才特别危险的项。
//
// ⚠️ 静态扫描是启发式的，不是沙箱。它挡的是"模型顺手写出危险调用"，
//    挡不住精心构造的绕过。所以它必须与**人工确认**配合使用 —— 见 index.js 的注释。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';   // M6（2026-10-14）：语法闸结果缓存的哈希
import { spawnSync } from 'node:child_process';
import { draftDir, MAX_DRAFT_DIR_DEPTH } from './forge-tools.js';
import { scrubComments } from '../../comment-strip.js';
// 反混淆归一化（2026-12-05）：还原字符串转义、把 `'proc' + 'ess'` 折成一个字面量，
// 让规则看见被拆开 / 转义过的名字；文本与原文等长、行数相同，命中位置可按行号对回原文。
import { deobfuscateLiterals, decodeIdentifierEscapes, stripStringLiterals } from '../../deobfuscate.js';
// 2026-11-29（P2-1）：危险正则抽为共享真源，消灭与 fix/checks.js 的手抄漂移。
// 规则集合 / level / 文案仍由本文件自留（生成新扩展的场景语义），只有正则同源。
import { DANGER_PATTERNS, hitsGlobalAlias } from '../danger-rules.mjs';

// 闸门的文件数上限。**注意与写盘时的防跑飞上限（forge-tools 的 20）是两件事**：
// 写盘那道上限管的是"模型别一次生成上百个文件"；这道只管"这个包是不是离谱地大"。
// 用 20 会拦死正常的第三方包 —— 2026-10-08 实测：27 个文件的包（emotion-core）
// 在「改别人的包」里被拦死，且结构闸一失败后面四道检查全跳过，用户以为"配置坏了"。
export const GATE_MAX_FILES = 200;

// ── 闸门 2 的策略表 ────────────────────────────────────────────────────────
//
// level 的含义：
//   block   —— 一票否决。模型必须换实现，用户也无法放行。
//   confirm —— 标红，但用户在界面上可以显式放行（有些是正当用法）。
//   notice  —— 只提示，不拦。
//
// why 会直接展示给模型，所以要写成"为什么不行 + 怎么改"。
/**
 * 裸 fetch / 全局 fetch 判定（审计 P2-2）。与加载器 FETCH_BYPASS 同口径，但
 * 先剥字符串再判，避免把文档字符串里的 `fetch(` 当成真实调用；计算属性
 * `obj['fetch']()` 在剥字符串后会丢 key，所以单独在脱敏原文上判。
 */
const BARE_FETCH_CALL_RE = /(?<![\w$.])fetch\s*\(|(?:globalThis|global|window|self)\s*(?:\.|\[\s*['"])fetch\b|(?:const|let|var)\s*\{[^}\n]*\bfetch\b[^}\n]*\}\s*=|(?:const|let|var)\s+[\w$]+\s*=\s*(?:(?:globalThis|global|window|self)\s*(?:\.|\[\s*['"])\s*)?fetch\b|(?<![\w$.])fetch\s*\.\s*(?:bind|call|apply)\s*\(|(?:const|let|var)\s+[\w$]+\s*=\s*\(\s*0\s*,\s*fetch\s*\)/;
const BARE_FETCH_COMPUTED_RE = /\b[\w$]+\s*\[\s*['"]fetch['"]\s*\]\s*\(/;
function hitsBareFetch(code) {
  const scrubbed = scrubComments(String(code || ''));
  const callHit = (s) => BARE_FETCH_CALL_RE.test(stripStringLiterals(s))
    || BARE_FETCH_COMPUTED_RE.test(s);
  if (callHit(scrubbed)) return true;
  const norm = deobfuscateLiterals(scrubbed);
  if (norm !== scrubbed && callHit(norm)) return true;
  const decoded = decodeIdentifierEscapes(norm);
  return decoded !== norm && callHit(decoded);
}

const DANGER_RULES = [
  {
    id: 'child-process',
    level: 'block',
    // 查 import 与调用两种形态：只要出现就说明要用 shell
    re: /\bchild_process\b|\bexecSync\b|\bspawnSync\b|\bexecFileSync\b|\bspawn\s*\(|\bexec\s*\(/,
    title: 'shell 执行（child_process）',
    why: '自动生成的扩展没有理由调用系统命令 —— 这等于把整台机器交给模型生成的代码。'
      + '如果确实需要跑外部程序，请改成用纯 JS 实现，或把需求告诉用户由人工实现。'
  },
  {
    id: 'process-exit',
    level: 'block',
    // 点号前后允许空白/换行：`process\n.exit(` 是合法 JS，逐行与字面点号正则都会漏判。
    // 2026-11-25 修（P1）：旧正则只认字面 `process.exit(`，实测四种等价写法全部
    // 零阻断过闸（方括号 `process['exit']()`、解构 `const {exit}=process`、别名
    // `const p=process; p.exit()`、模板方括号 `process[`exit`]()`）。与同文件
    // builtin-module-bypass / env-read 规则的等价写法覆盖口径对齐，把这些形态补上。
    re: DANGER_PATTERNS.processExit,
    title: '终止/杀死进程（process.exit / process.kill）',
    why: '会直接杀掉整个应用或本机别的进程，且在工具调用中触发时用户看不到任何解释。'
      + '要表达"这次调用失败"，请 return { isError: true }。'
  },
  {
    id: 'credential-read',
    level: 'block',
    // 必须覆盖**真实存放凭据的文件名**，而不只是"代码里硬编码了一个字面量"。
    // 教训（2026-10-07 审查）：原规则只认 account.json，于是
    //   JSON.parse(fs.readFileSync('data/config.json')).apiKey
    // 完整地穿了过去 —— 而 apiKey 恰恰就存在 data/config.json 里（不是 account.json）。
    // `apiKey\s*[:=]\s*['"]…` 只能挡住"硬编码字面量"，挡不住"读文件再取字段"这一真实攻击形态。
    re: DANGER_PATTERNS.credentialRead,
    title: '读取凭据',
    why: '这是凭据泄露的一票否决项：API Key 在 data/config.json，OneBot/网关 token 也在配置里。'
      + '需要配置请通过 api.config()（清单 settings 声明过的项），不要直接读文件。'
  },
  {
    // ── 能力闸（比字符串黑名单更可靠的一条路）────────────────────────────
    // 为什么加这条：`credential-read` 这类正则永远追不上等价写法
    // （require('f'+'s')、fs['readFileSync']、动态 import）。真正稳定的判据是
    // **代码需不需要这些模块的能力** —— 出现了就说明要碰文件系统/进程/网络栈，
    // 而自动生成的扩展没有任何正当理由需要它们。
    id: 'dangerous-import',
    level: 'block',
    // ⚠️ 2026-10-28 修（审计 H1）：锚点原为 `[^\w$.]`，把 `.` 排除在外，本意是放过
    //   `obj.require(...)` 这类属性访问；但它同时放过了**最危险的三种形态**：
    //     module.require('fs') / globalThis.require('net') / process.mainModule.require('fs')
    //   —— require 前恰好是 `.`，正则不匹配，fs/net/child_process 被静默放行，
    //   生成出来的扩展可以无提示地读任意文件。属性访问上的 require 本来也不该出现在
    //   自动生成的扩展里，所以这里**不再排除 `.`**（只排除标识符字符与 `$`）。
    //   同时把 `require\s*\(\s*` 放宽为 `require\s*\)?\s*\(\s*`，覆盖 `(require)('fs')`。
    // ⚠️ 2026-11-19 修（第四轮 P1，与 plugin-loader.js 同日同修）：第四条等价写法
    //   ESM re-export —— `export { readFileSync as x } from 'node:fs'` 与
    //   `export * from 'node:fs'` 同样加载模块、却不含 import/require 关键字。
    //   两处黑名单现在逐字同口径（同一黑名单写两遍正是当初漏修的根因）。
    // ⚠️ 2026-11-19 修（第十二轮 P1，与 plugin-loader.js 同日同修）：第一分支原 `import\s`
    //   强制空白，无空格 ESM `import{fs}from'node:fs'` / `import*as cp from'node:child_process'`
    //   实测绕过（export 分支是 \s* 故拦得住，不对称）。改为 `import\s*` 与 export 对齐。
    // 2026-11-19（复核轮）：与 plugin-loader 同步去掉 `{0,80}` 上限（长导入名/长注释
    //   会撑爆窗口），并允许反引号说明符（`require(`node:fs`)` / `import(`node:fs`)`）。
    re: DANGER_PATTERNS.dangerousImport,
    title: '导入高危 Node 模块（fs / child_process / net / vm 等）',
    why: '自动生成的扩展不需要直接读文件、起进程或开 socket —— 扩展的数据应当通过 '
      + 'api.storage.get(key) / api.storage.set(key, value) 持久化（宿主落在扩展自己的数据目录），'
      + '网络必须走 api.fetch()（有权限声明与审计）。直接 import 这些模块等于绕过整套权限体系，'
      + '也正是凭据泄露（读 config.json）与命令执行的入口。请改用 api.* 能力。'
  },
  {
    // ⚠️（2026-10-14 修 H4）process.getBuiltinModule 是 **Node 22+ 内置**的取模块通道：
    //   它既不写 import 也不写 require，任何基于这两者的正则都结构性看不见它
    //   （`process.getBuiltinModule('child_process')` 即可拿到完整进程能力）。
    //   自动生成的扩展没有任何正当用途需要它 → 与导入高危模块同档，直接 block。
    id: 'builtin-module-bypass',
    level: 'block',
    // ⚠️ 2026-11-18 修（P1-3）：补「解构 / 方括号」两种写法。
    //   `const { getBuiltinModule } = process` 与 `process['getBuiltinModule']` 都是
    //   模型写代码时最自然的形态，原正则只认字面 `process.xxx`，等于只挡住了不自然写法。
    // ⚠️ 2026-11-19 修（第四轮 P3 等价写法残余）：末尾补 `\bgetBuiltinModule\s*\(` ——
    //   `const p = process; p.getBuiltinModule('fs')` 这类别名写法上面三种形态全接不住
    //   （与 plugin-loader.js 同口径）。
    re: DANGER_PATTERNS.builtinModuleBypass,
    title: 'process.getBuiltinModule / process.binding（绕过模块导入检查）',
    why: 'Node 22+ 的 process.getBuiltinModule 能不经 import/require 直接拿到 fs / child_process '
      + '等模块；process.binding("fs") 是同类的内部通道，静态检查更看不见它。'
      + '两者都等于绕开本闸门的模块检查，扩展需要的能力请走 api.*。'
  },
  {
    id: 'path-escape',
    level: 'block',
    re: DANGER_PATTERNS.pathEscape,
    title: '向上穿越路径',
    why: '试图访问扩展目录之外的位置。扩展只应操作自己的目录或 api 提供的路径。'
  },
  {
    // 2026-12-05（P1）：取走全局对象 / process 本身 —— `(0, globalThis)`、`g['proc' + 'ess']`、
    //   `process?.[…]`、`true ? globalThis : x`、`export default process`。上面的别名规则都锚在
    //   字面量上，这一组写法实测整组过闸。按结构判定（见 danger-rules.mjs 的 findGlobalTake），
    //   整函数 check，不定位行号。
    id: 'global-alias',
    level: 'block',
    check: (code) => hitsGlobalAlias(code),
    title: '取得全局对象 / process 本身（别名、逗号表达式、三元、解构、可选链）',
    why: "const g = (0, globalThis)、g['proc' + 'ess']、process?.[…] 这类写法是在绕开上面几条模块 / 进程规则的别名检查。"
      + '生成的扩展没有理由拿到全局对象或 process 本身；需要什么能力请用 api.*。'
  },
  {
    id: 'dynamic-eval',
    level: 'confirm',
    // eslint-disable-next-line no-useless-escape
    re: /\b(?:eval|Function)\b|\.constructor\s*\(|(?:const|let|var)\s+[\w$]+\s*=\s*[^;\n]*\.constructor\b|\bReflect\s*\.\s*construct\s*\(|\(\s*0\s*,\s*eval\s*\)\s*\(|vm\s*\.\s*runIn/,
    title: '动态执行（eval / new Function）',
    why: '入参若可被外部影响，等于任意代码执行。计算器这类"只算数字表达式"是正当用法，'
      + '但请确保入参先经过严格白名单校验（例如只允许数字与运算符）。'
      + '加载器对 eval/Function/constructor 是硬拒绝——未受信任的第三方扩展即使人工勾选也加载不了。'
  },
  {
    id: 'network',
    level: 'confirm',
    re: /\bfetch\b|https?:\/\/|require\(['"]https?['"]\)|node:https?/,
    title: '网络访问',
    why: '生成的扩展要联网必须有清单权限声明。请确认这是需求的必要部分，'
      + '并在 skill.json 的 permissions 里加上 web_fetch。'
  },
  {
    // 2026-12-06（审计 P2-2）：加载器的 FETCH_BYPASS_RE 对「裸 fetch / 全局 fetch」
    // 是硬拒绝；forge 这里原先只有 confirm，导致「确认后 install 成功、加载器却拒绝」。
    // 注意不能简单把整条 network 改成 block：api.fetch(...) 是受 guardedFetch 保护的
    // 推荐写法，必须继续放行（点号前的 fetch 不匹配本规则）。
    id: 'bare-fetch',
    level: 'block',
    check: (code) => hitsBareFetch(code),
    title: '直接使用全局 fetch（绕过 api.fetch 的 SSRF/超时/大小限制）',
    why: '扩展联网必须走 api.fetch()（有权限声明与 guardedFetch 防护）。'
      + '裸 fetch / globalThis.fetch / 把 fetch 赋给变量都会绕过这层防护；'
      + '加载器会把它当成"直接调用 fetch"硬拒绝。请改用 api.fetch()。'
  },
  {
    id: 'destructive-fs',
    level: 'confirm',
    re: /\bunlinkSync\b|\brmSync\b|\brmdirSync\b|\brimraf\b|\btruncateSync\b/,
    title: '删除类文件操作',
    why: '扩展不应删除文件（哪怕是自己的）。需要重置状态请覆盖写为初始值。'
  },
  {
    id: 'env-read',
    level: 'block',
    // 点号前后允许空白/换行：`process\n.env` 是合法 JS 且确实 access process.env，
    // 字面点号正则即使全文扫描也不命中，等于给闸门留了拆行绕过口。
    // ⚠️ 2026-11-18 修（P1-3）：同时覆盖 `const { env } = process` 与 `process['env']`
    // —— 解构赋值是模型写代码时最常见的形态之一。
    re: DANGER_PATTERNS.envRead,
    title: '读取环境变量（process.env）',
    why: '环境变量里常有 token / 密钥（QQ_AGENT_* 系列、以及本进程继承来的任何机密）。'
      + '把环境变量的值返回给模型等于把整台机器的机密放进聊天记录 —— 与读 config.json 同等级，'
      + '故与凭据读取一并 block。需要配置请用 api.config()（清单 settings 声明的项）。'
  },
  {
    id: 'dynamic-import',
    level: 'confirm',
    // import(变量)：import()/require() 后面不是引号/反引号开头 → 运行期才决定加载什么，
    // 静态分析全部失效（含本闸门的其它规则）—— 闸门拦不住你真正 import 的东西。
    re: /\b(?:import|require)\s*\(\s*[^'"`)]/,
    title: '动态 import（加载目标在运行期才确定）',
    why: 'import(变量) / require(变量) 会绕过所有静态检查 —— 闸门无法知道你最终加载了什么代码。'
      + '请改为静态 import 声明，或 import 字符串字面量。'
  },
  {
    // ⚠️（2026-10-14 修 H4）上一条规则只拦"import( 后面不是引号"的形态，
    //   而**引号里的拼接**同样让加载目标在运行期才确定：
    //     require('node:child' + '_process') / import('node:' + m)（拼接）
    //     await import(`node:${m}`)（模板串）
    //   两者都能拿到完整 Node 能力，却完全不过上一条正则（首字符是引号）。
    //   定 confirm 而不是 block：本地动态加载（拼接自己的文件路径）是正当用法，
    //   交给人工确认；提示文字里说清"运行期决定的加载目标"这个实质。
    id: 'dynamic-load-nonliteral',
    level: 'confirm',
    re: /(?:require|import)\s*\(\s*(?:[^()"'`;]|\([^()]*\)|['"][^'"]*['"])*?\+|(?:require|import)\s*\(\s*`[^`]*\$\{/,
    title: '运行期拼接模块名（require/import 参数是表达式）',
    why: 'require/import 的参数字符串是拼出来或模板串插值的 —— 加载目标在运行期才确定，'
      + '静态闸门无法判断它最终加载了什么（拼接出 node:child_process 这类即可拿到完整进程能力）。'
      + '请改成字符串字面量；确实要动态加载自己目录下的文件，请人工确认后继续。'
  },
  {
    // 加载器 REMOTE_SPECIFIER_RE 会硬拒绝 data:/blob: 说明符。forge 侧原先
    // 只看 "模块名黑名单"，`import('data:text/javascript,...')` 源码里不出现
    // 任何危险模块名，整组规则零命中 —— 安装成功、加载器却拒绝（或内置升级后
    // 基线重算直接执行）。这里与加载器同口径，未受信任目标一律 block。
    id: 'remote-code-import',
    level: 'block',
    re: /(?:import|export)\s*(?:\([^)]*\)|[\s\S]*?from\s*)?['"`]\s*(?:data:|blob:)|(?:^|[^\w$.])require\s*\(\s*['"`]\s*(?:data:|blob:)/,
    title: '从 data:/blob: 加载代码',
    why: 'data:/blob: 说明符可以在源码里完全隐藏真实代码，静态闸门与肉眼审查都看不到；'
      + '加载器会把这类说明符按不可信拒绝。请改成本地文件或普通字符串字面量。'
  },
  {
    // 与 plugin-loader 的 CJS_ESCAPE_RE / MAIN_MODULE_RE 同口径。ESM 里虽然
    // 通常没有 module/mainModule，但 .cjs 入口或历史包仍可能拿到它们。
    id: 'cjs-escape',
    level: 'block',
    re: /\bmainModule\b|\bmodule\s*(?:\[\s*['"](?:constructor|_load|parent|children)['"]|\.\s*(?:constructor|_load|parent|children|require)\b)|\brequire\s*\.\s*(?:cache|main|extensions)\b/,
    title: 'CommonJS module/require 逃生门',
    why: 'module.constructor._load / require.cache / mainModule 能在不写 require(\'fs\') 的'
      + '情况下拿到 Node 内置模块；加载器对第三方模块是硬拒绝。请改用 ESM import 和 api.*。'
  },
  {
    // 与 plugin-loader 的 ESCAPED_SPECIFIER_RE 同口径：`import x from './f\u0069le.js'`
    // 是合法 ESM，静态解析看到的是转义串；普通第三方被加载器硬拒绝。
    id: 'escaped-specifier',
    level: 'block',
    re: /(?:^|[^\w$.])(?:import|export)\s*(?:[^;]*?\bfrom\s*)?['"`][^'"`]*\\[ux][0-9a-fA-F]{2}|(?:^|[^\w$.])require\s*\(\s*['"`][^'"`]*\\[ux][0-9a-fA-F]{2}/,
    title: '模块说明符使用 \\u/\\x 转义',
    why: '说明符转义会让静态闸门与肉眼审查看到不同的路径；加载器会把这类模块按不可信拒绝。'
      + '请使用普通字符串字面量。'
  },
  {
    id: 'write-protected',
    level: 'confirm',
    // 写调用 + 敏感目标出现在同一调用括号内：往应用关键路径写 = 自装/自改/清配置
    re: /write\s?File(Sync)?\s*\([^)]{0,160}(config\.json|plugins|skills|\.env|package\.json)|createWriteStream\s*\([^)]{0,160}(config\.json|plugins|skills|\.env)/,
    title: '写入应用关键路径',
    why: '往 plugins/ / skills/ / config.json 等路径写文件，等于扩展给自己开后门：'
      + '重启后会被当正式扩展加载，或直接改掉应用配置。扩展只应写自己目录内的文件。'
  },
  {
    id: 'timer-leak',
    level: 'notice',
    // 全文级规则（check 而非 re）：单看一行判断不了 —— setInterval 出现但
    // 同文件没有 clearInterval 才算泄漏；deactivate 里清了就是正经写法。
    check: (code) => /setInterval\s*\(/.test(code) && !/clearInterval\s*\(/.test(code),
    title: 'setInterval 没有 clearInterval（疑似定时器泄漏）',
    why: '定时器会让扩展卸载后仍在后台跑。请在合适的时机（如 dispose / deactivate）clearInterval。'
  },
  {
    id: 'huge-literal',
    level: 'notice',
    // 单个字符串字面量 >32KB：体积炸弹，git/编辑器/闸门扫描都被拖慢，模型读不动
    re: /'[^'\n]{32768,}'|"[^"\n]{32768,}"|`[^`]{32768,}`/,
    title: '超大字符串字面量（>32KB）',
    why: '内置大段文本请放到独立数据文件并分段读取，不要内联进代码。'
  },
  {
    id: 'unbounded-loop',
    level: 'notice',
    re: /while\s*\(\s*true\s*\)|for\s*\(\s*;\s*;\s*\)/,
    title: '看似无界的循环',
    why: '若循环条件依赖外部输入，可能卡死主进程。请确保有明确的退出条件。'
  },
  {
    id: 'console-log',
    level: 'notice',
    re: /\bconsole\.log\s*\(/,
    title: '残留调试输出',
    why: '生产扩展请用 api.log()，它带 skillId 前缀，便于在日志里定位来源。'
  }
];

// 把注释内容换成等长空格（保留换行与长度），供全文级危险判定使用：
//   · 正则里的 [\s\S]{0,80}? 是**跨行**意图（如 `import foo\n from 'node:fs'`、
//     `process\n.env`），逐行 split('\n') 会把它们拆散而漏判 → 闸门误放行；
//   · 但整份源码直接 test 又会把注释里提到的 "import fs" / "config.json" 算成命中。
//   所以全文判定跑在脱敏文本上：既支持跨行，又不因注释误报（注释里的代码本就不执行）。
//   行号定位仍用原文逐行做，与展示口径一致。
//
// ⚠️ 2026-11-19 修（第四轮 P2）：改为**字符串感知**的逐字符扫描。朴素的
//   /\/\/[^\n]*/g 不认字符串字面量 —— `const s = 'http://x'` 里的 // 会被当成
//   注释吞掉整行余下内容，于是"危险调用与任意含 // 的字符串写在同一物理行"
//   就能让 block 档完全失明（实测：把 http:// 换成不含 // 的字符串立刻恢复命中）。
//   现在只在**代码上下文**里剥注释；'…' / "…" / `…` 内部原样保留。模板串的
//   ${} 插值段按代码处理（里面可以再嵌字符串、注释与模板），早闭/错配只会
//   朝着"少剥注释"的方向偏 —— 后果是多报（false positive），不会漏报。
// scrubComments 的实现已提为共享模块 src/comment-strip.js —— 与 plugin-loader
// 的准入闸共用同一份，避免"一边脱敏、一边不脱敏"的行为漂移。

/** 清单必填项与格式。 */
const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const API_VERSION = 1;

/**
 * 跑完五道闸门。
 *
 * 前四道（结构 / 语法 / 危险模式 / 声明-实现）回答的是"这东西**安全吗、能装上吗**"。
 * 第五道 `env`（本地环境适配）回答的是另一个问题：**装上之后能正常工作吗** ——
 * 第三方扩展常常用着本机没有的能力、或调用了本地不存在的 API。
 * 这一道只在调用方提供了 env 时才跑（纯函数不知道本机装了啥）。
 *
 * @param {object} ctx
 * @param {string} draftId
 * @param {object} [opts]
 * @param {boolean} [opts.allowNetwork]
 * @param {{hasCapability?: (n:string)=>boolean, existingIds?: Set<string>, envReady?: boolean}} [opts.env]
 * @returns {{
 *   ok: boolean, canInstall: boolean, blocking: number, confirm: number, notice: number,
 *   gates: object, kind: 'skill'|'plugin'|null, manifest: object|null, entry: string|null,
 *   issues: Array
 * }}
 */
export function runGates(ctx, draftId, opts = {}) {
  const base = draftDir(ctx, draftId);
  // 闸门档位：模型现写的（generated，最严）vs 别人打包的（third-party）。
  // 见 gateDanger 里的 THIRD_PARTY_CONFIRM 说明。
  const profile = opts.profile === 'third-party' ? 'third-party' : 'generated';
  const gopts = { ...opts, profile };
  const structure = gateStructure(base, gopts);
  const manifest = structure.manifest || null;
  const entry = structure.entry || null;

  const skip = (why) => ({ ok: false, issues: [{ level: 'block', code: 'skipped', title: why, why: '' }] });

  // 结构不过就没必要往下扫 —— 连入口文件都没有，扫什么
  const syntax = structure.ok
    ? gateSyntax(base, gopts)
    : skip('结构未通过，跳过语法检查');
  const danger = structure.ok
    ? gateDanger(base, manifest, entry, gopts)
    : skip('结构未通过，跳过危险扫描');
  const contract = structure.ok
    ? gateContract(manifest, entry, base)
    : skip('结构未通过，跳过契约检查');
  const env = structure.ok
    ? gateEnv(base, manifest, entry, gopts.env)
    : skip('结构未通过，跳过环境适配检查');

  const all = [...structure.issues, ...syntax.issues, ...danger.issues, ...contract.issues, ...env.issues];
  const blocking = all.filter((i) => i.level === 'block').length;
  const confirm = all.filter((i) => i.level === 'confirm').length;

  return {
    ok: structure.ok && blocking === 0,
    canInstall: structure.ok && blocking === 0,
    blocking,
    confirm,
    // 内容摘要：人工确认与落盘之间的"这份东西没被改过"凭据。
    // 闸门结论与安装之间隔着人看界面 + 点按钮，草稿完全可能在这段时间被改
    // （模型继续修改、另一个请求覆盖写）。只按 draftId 发许可，等于许可的是
    // "这个名字"，不是"这份内容" —— 所以票要绑摘要，安装时再算一遍比对。
    digest: draftDigest(base),
    notice: all.filter((i) => i.level === 'notice').length,
    gates: { structure, syntax, danger, contract, env },
    kind: structure.kind,
    manifest,
    entry,
    issues: all
  };
}

// ── 闸门 4：语法 ──────────────────────────────────────────────────────────
//
// 结构检查（以及原来的危险/契约两道）全是正则级检查，抓不住**语法错误** ——
// 而那是最坑小白的失败模式：模型写出一个 SyntaxError 的 index.js，全部闸过、
// 装上、开启，
// 然后 register() 在加载时直接抛错，用户看到的是"装了、开了、没反应"。
//
// 做法：node --check（只解析不执行，~100ms/文件）。两个关键细节：
//   · Electron 主进程里 process.execPath 是 electron.exe，直接跑 --check
//     会启动 GUI。必须带 ELECTRON_RUN_AS_NODE=1 让它以纯 Node 模式运行
//     （Electron 官方支持的开关）。
//   · 生成代码是 ESM（模板教的就是 export function register），所以 stdin
//     模式配 --input-type=module。module 语法是 CJS 的严格超集，CJS 风格
//     的草稿（require 调用）在这个模式下也能通过 —— require 只是普通标识符。
//
// 检查器起不来（极端环境）时降级为 notice：语法闸缺失不能把整条安装链堵死，
// 三道静态闸与人工确认仍然在。
/**
 * 语法检查结果缓存（M6，2026-10-14）。
 * key = 「输入模式 + 代码内容」的 sha1；value = { verdict, detail, at }。
 * verdict：'ok' | 'error'（有语法错，detail 是 node --check 的正文）| 'unavailable'（检查器起不来）。
 * 只缓存与文件名无关的信息 —— issue 的标题（含文件名）在使用处重建。
 * 上限 512 条，满了淘汰最久未访问的一半。
 */
const SYNTAX_CACHE = new Map();
const SYNTAX_CACHE_MAX = 512;
function cacheSyntaxResult(key, verdict, detail) {
  if (SYNTAX_CACHE.size >= SYNTAX_CACHE_MAX) {
    const byAge = [...SYNTAX_CACHE.entries()].sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
    for (let i = 0; i < Math.ceil(byAge.length / 2); i++) SYNTAX_CACHE.delete(byAge[i][0]);
  }
  SYNTAX_CACHE.set(key, { verdict, detail, at: Date.now() });
}

function gateSyntax(base, opts = {}) {
  // opts.nodePath：显式指定检查器（测试注入 / 特殊环境适配）。
  // 默认 process.execPath：Electron 主进程里是 electron.exe，
  // 由下面的 ELECTRON_RUN_AS_NODE=1 切成纯 Node 模式（Electron 官方开关）。
  const nodePath = String(opts.nodePath || process.execPath);
  const issues = [];
  const jsFiles = listAll(base).filter((f) => /\.(js|mjs|cjs)$/i.test(f));
  if (!jsFiles.length) return { ok: true, issues };

  // ⚠️（2026-10-14 修 M6）两个防"主进程冻结"的加护：
  //   ① 结果按**代码内容哈希**记忆：spawnSync 是同步阻塞（~50-150ms/文件，
  //      检查器挂起时 8s/文件，200 个文件最坏能把主进程冻住几十分钟）。
  //      而 forge.list（被 UI、被 install 预检、被**每轮提示词组装** promptSections
  //      调用）会对同一份草稿反复跑全套闸门 —— 内容没变就不该反复起进程。
  //   ② 整轮时间预算：超出即停止起新进程，剩余文件如实记为"未检查"（notice），
  //      宁可标注"没查完"也不把应用冻死。
  const startAt = Date.now();
  const SYNTAX_BUDGET_MS = 20000;
  for (const rel of jsFiles) {
    let code = '';
    try {
      code = fs.readFileSync(path.join(base, rel), 'utf8');
    } catch { continue; }
    if (!code.trim()) continue;
    if (code.charCodeAt(0) === 0xFEFF) code = code.slice(1);

    // .cjs 按 CommonJS 解析，其余按 ESM
    const inputType = /\.cjs$/i.test(rel) ? 'commonjs' : 'module';

    // ① 内容哈希命中 → 直接复用上次裁决（不 spawn 进程）
    const cacheKey = crypto.createHash('sha1').update(`${inputType}\n${code}`).digest('hex');
    const cached = SYNTAX_CACHE.get(cacheKey);
    if (cached) {
      cached.at = Date.now();
      if (cached.verdict === 'ok') continue;
      if (cached.verdict === 'unavailable') {
        issues.push({ level: 'notice', code: 'syntax-check-unavailable', title: `语法检查未完成：${rel}`, why: cached.detail });
        continue;
      }
      issues.push({ level: 'block', code: 'syntax-error', title: `语法错误（${rel}）`, why: cached.detail });
      continue;
    }

    // ② 时间预算用尽 → 不再起进程，如实标注"未检查"
    if (Date.now() - startAt > SYNTAX_BUDGET_MS) {
      issues.push({
        level: 'notice',
        code: 'syntax-check-budget',
        title: `语法检查未完成：${rel} 及后续文件`,
        why: `语法检查（node --check）超过 ${SYNTAX_BUDGET_MS / 1000} 秒预算已停止，剩下的文件没查 —— 请人工确认代码能运行。`
      });
      break;
    }
    let res;
    try {
      res = spawnSync(nodePath, ['--check', `--input-type=${inputType}`], {
        input: code,
        timeout: 8000,
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
      });
    } catch {
      issues.push({ level: 'notice', code: 'syntax-check-unavailable', title: '语法检查未运行（检查器不可用）', why: '本机无法启动语法检查器 —— 请人工确认代码能运行。' });
      continue;
    }
    // ⚠️ spawnSync 不抛异常，错误在 res.error / res.status=null。
    //    必须先分清"检查器没跑起来"（降级 notice，绝不能误报 block）
    //    与"检查器跑了、代码真有语法错"（block）。
    if (res.error || res.status === null) {
      const why = res.error?.code === 'ETIMEDOUT'
        ? '检查器没在时限内返回 —— 请人工确认代码能运行。'
        : `检查器启动失败（${res.error?.code || '未知原因'}）—— 请人工确认代码能运行。`;
      issues.push({ level: 'notice', code: res.error?.code === 'ETIMEDOUT' ? 'syntax-check-timeout' : 'syntax-check-unavailable', title: `语法检查未完成：${rel}`, why });
      cacheSyntaxResult(cacheKey, 'unavailable', why);
      continue;
    }
    if (res.status === 0) {
      cacheSyntaxResult(cacheKey, 'ok', '');
      continue;
    }

    // status !== 0：语法错误。错误输出第一段含行号列号，截给用户看关键行。
    const errText = String(res.stderr || res.stdout || '语法错误').trim();
    const firstLines = errText.split('\n').slice(0, 4).join('\n').slice(0, 600);
    const issue = {
      level: 'block',
      code: 'syntax-error',
      title: `语法错误（${rel}）`,
      why: `代码无法通过解析 —— 装上后扩展会加载失败。node --check 的报告：\n${firstLines}`
    };
    issues.push(issue);
    // ⚠️ 出错结果**也缓存**（同一份坏代码反复触发时不必反复起进程）；
    //    缓存的是与文件名无关的错误正文，标题按当前文件重建。
    cacheSyntaxResult(cacheKey, 'error', issue.why);
  }
  return { ok: !issues.some((i) => i.level === 'block'), issues };
}

// ── 闸门 1：结构 ──────────────────────────────────────────────────────────

function gateStructure(base, opts = {}) {
  const issues = [];
  const push = (level, code, title, why) => issues.push({ level, code, title, why });

  if (!fs.existsSync(base)) {
    push('block', 'no-draft', '草稿不存在', '还没有生成任何文件。请先写 skill.json 与 index.js。');
    return { ok: false, issues, kind: null, manifest: null, entry: null };
  }

  const files = listAll(base);

  if (!files.length) {
    push('block', 'empty', '草稿是空的', '还没有写任何文件。');
    return { ok: false, issues, kind: null, manifest: null, entry: null };
  }

  // 后缀白名单（写工具已经拦过，这里二次确认 —— 不信任任何单一环节）
  for (const f of files) {
    if (!/\.(js|mjs|cjs|json|md|txt|css|html)$/i.test(f)) {
      push('block', 'bad-ext', `不允许的文件类型：${f}`, '只能放 js/mjs/cjs/json/md/txt/css/html。');
    }
  }

  // 清单：优先 skill.json，其次 plugin.json（与 plugin-loader.js readManifest 同序）
  let kind = null;
  let manifestRel = null;
  if (files.includes('skill.json')) { kind = 'skill'; manifestRel = 'skill.json'; }
  else if (files.includes('plugin.json')) { kind = 'plugin'; manifestRel = 'plugin.json'; }
  else {
    push('block', 'no-manifest', '缺少清单文件',
      '必须有一个 skill.json（技能）或 plugin.json（插件）。没有清单的目录会被装载器直接忽略。');
    return { ok: false, issues, kind: null, manifest: null, entry: null };
  }

  // 解析清单（含 BOM 处理 —— Windows 编辑器常写 BOM，JSON.parse 会直接抛）
  let manifest = null;
  try {
    let text = fs.readFileSync(path.join(base, manifestRel), 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    manifest = JSON.parse(text);
  } catch (e) {
    push('block', 'manifest-parse', '清单 JSON 解析失败', `${manifestRel} 不是合法 JSON：${e.message}`);
    return { ok: false, issues, kind, manifest: null, entry: null };
  }

  if (!manifest || typeof manifest !== 'object') {
    push('block', 'manifest-shape', '清单不是对象', `${manifestRel} 顶层必须是 JSON 对象。`);
    return { ok: false, issues, kind, manifest: null, entry: null };
  }

  if (!manifest.id || !ID_RE.test(String(manifest.id))) {
    push('block', 'bad-id', `id 不合法：${manifest.id ?? '(缺失)'}`,
      'id 必须匹配 [a-zA-Z0-9][a-zA-Z0-9._-]{0,63}，它会成为目录名。');
  }
  if (!String(manifest.name || '').trim()) {
    push('block', 'no-name', '缺少 name', '清单必须有可读的中文名（会显示在扩展列表里）。');
  }
  const av = Number(manifest.apiVersion);
  if (av !== API_VERSION) {
    push('block', 'bad-api-version', `apiVersion 应为 ${API_VERSION}，实际 ${manifest.apiVersion ?? '(缺失)'}`,
      `当前核心的扩展 API 版本是 ${API_VERSION}。`);
  }

  // ── 清单字段结构校验（收包人报告③④⑤）────────────────────────────────
  // 为什么要在这里拦：加载器对这些字段全部"宽进 + 静默降级"——
  // tools 写成字符串 → 声明-实现对账空转；prompt 写成字符串 → 静默丢弃；
  // permissions 写成字符串 → 零权限；category 拿错词表 → 回退 utility。
  // 运行时不报错、UI 无提示，模型与用户都毫无线索。闸门必须在装之前指出。
  // （运行时侧的宽容化——字符串 prompt 转 instruction、permissions 归一化——
  //   已在 src/skills/manifest.js 落地；这里拦的是"作者明显写错了"，教他改对。）

  // tools：字符串数组或 {id,...} 对象数组。它是"声明-实现对账"与人工确认的输入，
  // 结构错了对账就空转 —— 报告⑥"静默错配"的温床之一。
  if (manifest.tools !== undefined && !Array.isArray(manifest.tools)) {
    push('block', 'bad-tools', 'tools 必须是数组',
      `当前是 ${Array.isArray(manifest.tools) ? '' : `${typeof manifest.tools} 类型`}。`
      + `正确写法：tools: ["工具id"] 或 tools: [{ "id": "工具id", "name": "显示名", "description": "一句话说明" }]。`);
  } else if (Array.isArray(manifest.tools)) {
    const badItem = manifest.tools.find((t) =>
      !(typeof t === 'string' && t.trim()) && !(t && typeof t === 'object' && String(t.id || '').trim()));
    if (badItem !== undefined) {
      push('block', 'bad-tools-item', 'tools 数组里有缺 id 的元素',
        '每个元素要么是字符串（工具 id），要么是带 id 字段的对象。缺 id 的元素对账时会被静默跳过。');
    }
  }

  // prompt：加载器只认 { instruction } 或 { sections: [...] }。
  // 字符串写法在运行时已被宽容成 instruction（manifest.js），但金标准示例与
  // 生成约定都是对象 —— 写字符串多半是作者没看懂格式，当场纠正比静默收下好。
  if (manifest.prompt !== undefined) {
    if (typeof manifest.prompt !== 'object' || manifest.prompt === null || Array.isArray(manifest.prompt)) {
      push('block', 'bad-prompt', 'prompt 必须是对象（不能是字符串/数组）',
        '正确写法：prompt: { "instruction": "什么时候调用、怎么用（一两句话）" }，'
        + '或分段式 prompt: { "sections": [{ "id": "main", "title": "标题", "content": "内容", "priority": 50 }] }。');
    } else if (!String(manifest.prompt.instruction || '').trim() && !Array.isArray(manifest.prompt.sections)) {
      push('block', 'bad-prompt', 'prompt 缺少 instruction 或 sections',
        'prompt 对象至少要有 instruction（字符串）或 sections（数组）之一，否则加载后不会产生任何提示词。');
    }
  }

  // permissions：必须是字符串数组（当前白名单只有 web_fetch）。
  // 写成字符串在旧版会静默变零权限（报告④）；写不认识的值也不会生效（见第 4 道闸）。
  if (manifest.permissions !== undefined && !Array.isArray(manifest.permissions)) {
    push('block', 'bad-permissions', 'permissions 必须是字符串数组',
      `当前是 ${typeof manifest.permissions} 类型。正确写法：permissions: ["web_fetch"]。`
      + `写作字符串会被当成没有声明任何权限，api.fetch 会直接拒绝。`);
  }

  // category：清单级白名单（与 src/skills/manifest.js 的 VALID_CATEGORIES 同口径）。
  // ⚠️ 与工具的 category 是**两套词表**：清单级 = model/message/knowledge/media/utility/fun/query；
  //    工具级（tools[] 里）= messaging/sticker/query/memory/web/system/media/knowledge/utility/...
  //    金标准示例两级并存，模型最容易把 "system"（工具级）抄到清单级 —— 装上后被
  //    静默回退成 utility（收包人报告⑤的混淆来源），在这里拦住并讲清区别。
  const VALID_CATEGORIES = new Set(['model', 'message', 'knowledge', 'media', 'utility', 'fun', 'query']);
  if (manifest.category !== undefined && !VALID_CATEGORIES.has(manifest.category)) {
    push('block', 'bad-category', `清单级 category 非法：${manifest.category}`,
      `清单级 category 只能是 model / message / knowledge / media / utility / fun / query 之一。`
      + `注意别和 tools[] 里**工具级** category 混用（那套词表是 messaging/sticker/query/memory/web/system 等）。`
      + `不确定就用 "utility"。`);
  }

  // 入口文件：entry 字段，默认 index.js
  const entryRel = String(manifest.entry || 'index.js');
  // 入口必须锁死在草稿目录内（与 plugin-loader.js 同一判据）。
  // 2026-12-06（审计 P2-2）：加载器对绝对路径 entry 永远拒绝（即使它恰好
  // 解析回草稿内）；forge 原来只检查 relative()，绝对路径能过闸但装完不加载。
  const entryIsAbsolute = path.isAbsolute(entryRel) || /^[A-Za-z]:/.test(entryRel);
  const entryAbs = path.resolve(base, entryRel);
  const relToBase = path.relative(base, entryAbs);
  if (entryIsAbsolute) {
    push('block', 'entry-absolute', `entry 必须是相对路径：${entryRel}`,
      '加载器只接受模块目录内的相对 entry；绝对路径会让扩展装完无法加载。');
  } else if (!relToBase || relToBase.startsWith('..') || path.isAbsolute(relToBase)) {
    push('block', 'entry-escape', `entry 越界：${entryRel}`, 'entry 必须是草稿目录内的相对路径。');
  } else if (!files.includes(relToBase.replace(/\\/g, '/'))) {
    push('block', 'no-entry', `入口文件不存在：${entryRel}`,
      `清单声明 entry=${entryRel}，但草稿里没有这个文件。`);
  }

  // 2026-12-06（审计 P2-2）：加载器对普通第三方硬拒绝 .cjs 入口与
  // package.json { "type": "commonjs" }（CJS 包装器可绕过模块能力闸）。
  // 内置/trustedPlugins 目标不受这条限制（opts.loaderExempt）。
  if (opts.loaderExempt !== true) {
    if (/\.cjs$/i.test(entryRel)) {
      push('block', 'cjs-entry', `入口是 CommonJS：${entryRel}`,
        '第三方扩展只允许 ESM 入口（.cjs 会被加载器拒绝）。请改成 .js/.mjs，或移除 CJS 写法。');
    }
    try {
      const pkgPath = path.join(base, 'package.json');
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        if (String(pkg?.type || '').toLowerCase() === 'commonjs' && !/\.(?:mjs|cjs)$/i.test(entryRel)) {
          push('block', 'cjs-package', 'package.json 声明了 type=commonjs',
            '第三方扩展的入口会被加载器按 CJS 拒绝；请改为 "type": "module" 或删除该声明。');
        }
      }
    } catch { /* package.json 坏了交给加载器/语法闸；这里不额外报 */ }
  }

  // 深度必须与 copyDir 的 8 层上限一致。旧行为：write/extract 允许写 9+ 层，
  // 统计与 gate 的 listAll 却静默跳过 → 文件既看不见、装的时候又必然抛错。
  const tooDeep = findTooDeep(base);
  if (tooDeep) {
    push('block', 'too-deep', `目录层级过深：${tooDeep}`,
      '草稿最多允许 8 层目录。请压平目录结构；否则安装复制会失败（文件也不会参与统计/扫描）。');
  }

  // 限额（写工具已按文件拦过，这里按整体再确认一次）
  //
  // ⚠️ maxFiles 是"防跑飞启发式"，**不是安全边界** —— 真正的防跑飞在**写盘时**
  //    （forge-tools 的 write-new：生成草稿时第 21 个文件就被拒）。闸门这道只该拦
  //    "离谱的大包"，不该拦正常的第三方包。
  //    2026-10-08 实测报障：`emotion-core`（27 个文件）在「改别人的包」里被这里拦死，
  //    而且因为结构闸先失败，后面语法/危险/契约/环境四道检查全被跳过 ——
  //    用户看到的是"配置一样，全是阻断"，三个扩展一个都装不了。默认 20 → 200。
  const maxFiles = Number(opts.maxFiles) || GATE_MAX_FILES;
  if (files.length > maxFiles) push('block', 'too-many-files', `文件过多（${files.length}）`, `一个扩展不该有这么多文件（上限 ${maxFiles}）。`);

  return { ok: issues.every((i) => i.level !== 'block'), issues, kind, manifest, entry: entryRel };
}

// ── 闸门 2：危险模式 ──────────────────────────────────────────────────────
//
// ⚠️ 策略必须与 plugin-loader 的 checkPluginTrust 一致（2026-12-06 审计 P2-2）：
//   · generated（模型现写的）：fs / child_process / eval / 裸 fetch 等一律 block。
//   · third-party（导入包 / 市场包 / 升级副本）：只有**加载器会放行的目标**
//     （随包内置模块、config.trustedPlugins 里的目录）才允许把 fs / child_process /
//     globalThis 等降为 confirm；普通第三方目标保持 block。
//   原因：checkPluginTrust 对普通第三方的 DANGEROUS_MODULE / EVAL / 裸 fetch /
//   动态 import 是硬拒绝，且不接收 forge 的 confirmIssues/票据。若 forge 仍按
//   confirm 放行，用户点完确认只会得到"安装成功但永不加载"；更糟的是加载器报错
//   会引导用户把这些目录加进 trustedPlugins，等于按提示扩大授权。
//   `opts.loaderExempt` 由 forge/index.js 的 gateOpts() 根据升级目标是否内置 /
//   trustedPlugins 传入；默认 false（最严）。
//   · 不可降的：credential-read（读 config.json / apiKey）、process-exit（杀进程）、
//     builtin-module-bypass、env-read、path-escape。
const THIRD_PARTY_CONFIRM = new Set(['child-process', 'dangerous-import', 'global-alias', 'remote-code-import', 'cjs-escape', 'escaped-specifier']);
// 这些规则被加载器硬拒绝：普通第三方/新装 draft 必须 block；只有 loaderExempt 目标
// 才保留规则原本的 confirm 语义（内置/已信任模块的更新仍可人工确认后加载）。
const LOADER_HARD_BLOCK = new Set([
  'child-process', 'dangerous-import', 'global-alias',
  'dynamic-eval', 'dynamic-import', 'dynamic-load-nonliteral',
  'bare-fetch', 'remote-code-import', 'cjs-escape', 'escaped-specifier'
]);
const THIRD_PARTY_NOTE = '\n该目标不是随包内置、也不在 config.trustedPlugins 中，'
  + '加载器会硬拒绝这类能力；因此这里直接阻断，勾选确认也无法让它加载。';

function gateDanger(base, manifest, entryRel, opts) {
  const issues = [];
  const allowNetwork = opts.allowNetwork === true;
  const thirdParty = opts.profile === 'third-party';
  const loaderExempt = opts.loaderExempt === true;

  // 只扫代码文件（.md/.txt 里的示例代码不该触发拦截）
  // 2026-11-19 修（修复轮复核）：scrubComments 改字符串感知逐字符扫描后比原正则
  // 慢一个量级 —— 原实现每条规则 × 每个文件都重新 scrub 全文与每一行（大包 =
  // 16 规则 × 200 文件 × 全文扫描），主进程会被闸门卡住数秒。改为**每个文件只
  // scrub 一次**（全文 + 逐行），规则循环复用，结果逐字节相同。
  const srcs = [];
  for (const f of listAll(base)) {
    if (!/\.(js|mjs|cjs)$/i.test(f)) continue;
    try {
      const text = fs.readFileSync(path.join(base, f), 'utf8');
      srcs.push({
        path: f,
        text,
        scrubbed: scrubComments(text),
        scrubbedLines: null   // 惰性：只有进入逐行定位时才 split + scrub
      });
    } catch { /* ignore */ }
  }
  if (!srcs.length) {
    return { ok: false, issues: [{ level: 'block', code: 'no-code', title: '没有任何 JS 文件', why: '扩展至少需要一个可执行的入口 .js。' }] };
  }

  for (const rule of DANGER_RULES) {
    // 网络规则在"允许联网"时降级为 notice（api.fetch 的页面提示）。
    let level = (rule.id === 'network' && allowNetwork) ? 'notice' : rule.level;
    let why = rule.why;
    // 未受加载器豁免的目标：加载器会硬拒绝的能力在这里也 block，避免
    // "install ok → 加载器拒绝" 的半安装/误授权链路。
    if (!loaderExempt && LOADER_HARD_BLOCK.has(rule.id)) {
      level = 'block';
      if (thirdParty) why = `${rule.why}${THIRD_PARTY_NOTE}`;
    } else if (thirdParty && loaderExempt && level === 'block' && THIRD_PARTY_CONFIRM.has(rule.id)) {
      // 内置 / 已信任目标：加载器不会硬拒绝，保留"人工确认后可升级"的历史语义。
      level = 'confirm';
      why = `${rule.why}\n该目标是内置模块或 config.trustedPlugins 目录，加载器会放行；`
        + '但仍需你确认这类高危能力。';
    } else if (rule.id === 'bare-fetch' && loaderExempt) {
      // 内置/信任目标可以自己承担裸 fetch 的风险；普通目标已在上一个分支 block。
      level = 'confirm';
    }

    // 全文级规则：check(fullText) —— 单看一行判断不了的模式（见 timer-leak 注释）
    if (rule.check) {
      for (const s of srcs) {
        if (!rule.check(s.text)) continue;
        issues.push({
          level,
          code: rule.id,
          title: `${rule.title}（${s.path}）`,
          why,
          file: s.path,
          line: null,
          snippet: ''
        });
      }
      continue;
    }

    // 逐行只用来定位行号/摘要（模型才知道改哪里）；是否命中由**全文**判定。
    // 危险规则（尤其 block 档）若逐行 split('\n') 判定，跨行写法会被拆散而漏判：
    //   `import foo\n from 'node:fs'`、`process\n.env` 单行都不命中但 node --check 通过
    //   —— 旧实现因此放行，属 P1 绕过。全文判定用脱敏文本（去掉注释），详见 scrubComments。
    const useFullText = level === 'block';
    for (const s of srcs) {
      // 惰性预计算：原文行数组 + 脱敏行数组 + 归一化文本（每文件一次，规则循环复用）
      if (!s.lines) {
        s.lines = s.text.split('\n');
        s.scrubbedLines = s.lines.map((line) => scrubComments(line));
        // 2026-12-05：反混淆归一化文本（与原文行数相同）。规则在脱敏原文与归一化文本上
        //   各跑一遍、取并集 —— 归一化只会让被拆开 / 转义的字面量显形，不会让原文的命中变没。
        s.norm = deobfuscateLiterals(s.text);
        s.normLines = s.norm.split('\n');
        // 标识符里的 \u / \x 转义（`fet\u0063h` / `proc\u0065ss`）与字面名字等价，
        //   字符串归一化不会碰它们，单独解一份只用于检测。
        s.scan = decodeIdentifierEscapes(s.norm);
        s.scanLines = s.scan.split('\n');
      }
      const fullHit = useFullText
        ? (rule.re.test(s.scrubbed)
          || (s.norm !== s.scrubbed && rule.re.test(s.norm))
          || (s.scan !== s.scrubbed && rule.re.test(s.scan)))
        : false;
      const lines = s.lines;
      let hit = null;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        // 2026-11-19 修：行尾去注释同样要字符串感知（原 /\/\/.*$/ 会把
        // 'http://x' 当成注释吞掉，与本轮 scrubComments 的缺陷同源）
        const code = s.scrubbedLines[i];
        if (!rule.re.test(code) && !rule.re.test(s.normLines[i] ?? '') && !rule.re.test(s.scanLines[i] ?? '')) continue;
        // 跳过明显的注释整行
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
        hit = { line: i + 1, snippet: line.trim().slice(0, 160) };
        break;   // 同一规则同一文件只报第一处，避免刷屏
      }

      // block：全文命中即拦（含逐行定位不到的跨行情形）；confirm/notice 保持原逐行语义。
      // 2026-11-19 修（第四轮 P2）：原来对 block 档只认 fullHit，上面逐行算出的
      // hit 在这条分支被丢弃 —— 脱敏一旦被致盲，逐行这个本可兜底的通道也一起失效。
      // 改为"全文或逐行任一命中即拦"（设计意图本是如此）。
      if (useFullText ? (!fullHit && !hit) : !hit) continue;
      issues.push({
        level,
        code: rule.id,
        title: hit ? `${rule.title}（${s.path}:${hit.line}）` : `${rule.title}（${s.path}）`,
        why,
        file: s.path,
        line: hit ? hit.line : null,
        snippet: hit ? hit.snippet : ''
      });
    }
  }
  return { ok: issues.every((i) => i.level !== 'block'), issues };
}

// ── 闸门 3：声明-实现一致 ────────────────────────────────────────────────

function gateContract(manifest, entryRel, base) {
  const issues = [];
  const declared = Array.isArray(manifest.tools)
    ? manifest.tools.map((t) => (typeof t === 'string' ? t : t?.id)).filter(Boolean).map(String)
    : [];

  let entrySrc = '';
  try { entrySrc = fs.readFileSync(path.join(base, entryRel), 'utf8'); } catch { /* 上面已拦 */ }

  // 静态找 registerTool({ id: 'xxx' })
  // ⚠️ 这是启发式：抓 `<...id: 'xxx'...>` 且附近有 registerTool。
  //    抓不到 ≠ 没实现（可能是变量拼接）—— 所以"抓不到就报 confirm 让人看一眼"，
  //    绝不静默放行。这正是 self-doctor 那条"声明了工具但入口未注册"的规则精神。
  //
  // 块提取：**等长脱敏**后按括号配对取整个 registerTool(...) 调用 ——
  // 字符串内容换成 X 占位、注释换成空格，长度不变、索引与原 src 一一对应：
  //   · 括号配对在脱敏文本上做（不受字符串里的怪括号干扰）；
  //   · 返回的块从**原 src** 按同一区间切 —— id 提取要的是真实字符串内容。
  //
  // ⚠️ 2026-10-10 收包人报告⑥的根源：旧实现把字符串剥成 ''/""/`` 后**从剥过的
  //    文本里提 id**，`id: 'foo'` 早已变成 `id: ''` —— registered 集合恒为空，
  //    possibly-missing / registered-not-declared 两道对账从此全部空转，
  //    "清单声明 A、代码注册 B"静默穿过。等长脱敏后两头都对得上。
  const extractRegisterBlocks = (src) => {
    // 2026-11-25 修（BUG-2）：原先用两条朴素正则剥注释 —— 字符串里的 `//`
    // （如 `description:'http://docs...'`）会被当成行注释抹到行尾，本行余下的
    // `});` 一并消失，括号永远配不平 → registerTool 调用取不到 →
    // id-mismatch / register-missing-execute 两道对账静默空转。
    // 改用共享的 scrubComments（字符串/模板插值感知、非 collapse 为等长替换，
    // 索引仍与原 src 一一对应），剥完注释再把字符串内容换成等长 X 占位。
    const scrubbed = scrubComments(src)
      .replace(/'(?:\\.|[^'\\\n])*'/g, (m) => `'${'X'.repeat(Math.max(0, m.length - 2))}'`)
      .replace(/"(?:\\.|[^"\\\n])*"/g, (m) => `"${'X'.repeat(Math.max(0, m.length - 2))}"`)
      .replace(/`(?:\\.|[^`\\])*`/g, (m) => `\`${'X'.repeat(Math.max(0, m.length - 2))}\``);
    const blocks = [];
    const re = /registerTool\s*\(/g;
    let m;
    while ((m = re.exec(scrubbed))) {
      let i = m.index + m[0].length - 1, depth = 0, end = -1;
      for (; i < scrubbed.length; i++) {
        if (scrubbed[i] === '(') depth++;
        else if (scrubbed[i] === ')') { depth--; if (depth === 0) { end = i; break; } }
      }
      if (end > 0) blocks.push(src.slice(m.index, end + 1));
    }
    return blocks;
  };

  const registered = new Set();
  const blocks = extractRegisterBlocks(entrySrc);
  for (const b of blocks) {
    const idm = b.match(/id\s*:\s*['"`]([^'"`]+)['"`]/);
    if (idm) registered.add(idm[1]);
  }
  // 提取失败（字符串里怪括号等）时保守退回旧行为：只要源码提到 registerTool
  // 就不算"完全没注册"，让下游的 confirm 分支接手，不冤枉人。
  const sawRegisterCall = blocks.length > 0 || /registerTool\s*\(/.test(entrySrc);

  // 注册块缺 execute：回调键名写错（如 handler: / run:）会让工具在加载器注册失败，
  // **整个扩展**加载失败，UI 只能看到 v0.0.0 占位 —— 实战事故（2026-10-06 bmi-helper
  // 适配）：模型写了 handler:，五道闸全放行，装上去才炸。闸门必须拦在装之前。
  // 2026-11-18 修（P2）：带 `...spread` 的注册块无法静态判断 execute 在不在（常见
  // `api.registerTool({ ...t, name:'x' })`），原来会误判成"缺 execute"并一票否决。
  // 2026-11-25 修（P2）：旧实现用 `\bexecute\b` 全块匹配，description:'execute a thing'
  // 或注释里提到 execute 就会让错误键名（handler:/run:）过闸 —— 正是这条规则要防的事故。
  // 先把字符串字面量与注释等长脱敏（保留长度/位置，不改结构），再只认真正的键名形态
  // （execute: / execute( / async execute）。
  const stripStringsAndComments = (s) => s
    .replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  const noExecute = blocks.filter((b) => {
    if (/\.\.\./.test(b)) return false;
    // 2026-11-26 复审（P2）：字符串脱敏会把带引号的**合法键名** `'execute': fn`
    // 也抹成空格，导致合法扩展被 block 级拒绝。带引号键名是 JS 合法写法
    // （从 JSON 迁移的代码尤甚）。放在脱敏判断之前，作为独立放行条件 ——
    // `'execute':` 的形态不可能是字符串值里的普通文字（值后面不会紧跟冒号）。
    if (/['"`]\s*execute\s*['"`]\s*:/.test(b)) return false;
    const code = stripStringsAndComments(b);
    if (/\bexecute\s*(?::|\()/.test(code) || /\basync\s+execute\b/.test(code)) return false;
    return /['"`]?[a-zA-Z_$][\w$]*['"`]?\s*:/.test(code);
  });
  for (const b of noExecute) {
    const idm = b.match(/id\s*:\s*['"`]([^'"`]+)['"`]/);
    issues.push({
      level: 'block', code: 'register-missing-execute',
      title: `工具注册缺少 execute 函数${idm ? `：${idm[1]}` : ''}`,
      why: 'registerTool 的回调键名必须是 execute(ctx, args) —— 写成 handler / run / callback 等'
        + '任何别的名字，工具都会在加载器注册失败，整个扩展加载失败。请把回调键名改成 execute。'
    });
  }

  // 2026-11-18 修（P2）：入口里若有**本地相对 import**，registerTool 很可能在子文件里
  // （结构闸明确允许 200 个文件）。这时不能一票否决，降级为"请人工确认"。
  const hasLocalImports = /\bimport\s[^;]*?from\s*['"]\.\.?\//.test(entrySrc)
    || /\brequire\s*\(\s*['"]\.\.?\//.test(entrySrc);
  if (declared.length && !sawRegisterCall) {
    if (hasLocalImports) {
      issues.push({
        level: 'confirm', code: 'declared-not-registered-imported',
        title: `清单声明了 ${declared.length} 个工具，入口本身没有 registerTool（但入口 import 了本地文件）`,
        why: 'registerTool 可能写在被 import 的子文件里 —— 静态只扫入口时无法确认。'
          + '请确认这些工具确实会被注册（装上后可打开「插件/技能」页看工具是否出现）。'
      });
    } else {
      issues.push({
        level: 'block', code: 'declared-not-registered',
        title: `清单声明了 ${declared.length} 个工具，但入口没有 registerTool 调用`,
        why: `清单 tools[] 只是元数据，真正让模型看见工具的是 api.registerTool()。`
          + `请在入口里为 ${declared.join('、')} 各写一次 api.registerTool({ id: ... }) —— `
          + `注意 id 会被自动加上 "${manifest.id}__" 前缀。`
      });
    }
  } else if (declared.length && sawRegisterCall && registered.size) {
    // registered 非空 = 从源码里真的提取到了字面量 id，可以对账了。
    const missing = declared.filter((d) => !registered.has(d));
    const undeclared = [...registered].filter((r) => !declared.includes(r));

    if (missing.length === declared.length) {
      // 声明与注册**完全错位**（零交集）—— 这不是"可能漏了"，是 id 写岔了：
      // 装上后清单与实现永久脱节，人工确认看清单、运行时跑的是另一套 id
      // （收包人报告⑥"静默错配"）。两边都是字面量、可信度高，直接 block。
      issues.push({
        level: 'block', code: 'id-mismatch',
        title: `清单声明的工具与实际注册的完全对不上`,
        why: `清单 tools[] 声明：${declared.join('、')}；入口 registerTool 注册：${[...registered].join('、')}。`
          + `两边的 id 必须一字不差（registerTool 里的 id 不带前缀，加载器会自动加 "${manifest.id}__"）。`
          + `请把 tools[] 与 registerTool 的 id 改成同一组。`
      });
    } else if (missing.length) {
      issues.push({
        level: 'confirm', code: 'possibly-missing-tools',
        title: `清单声明了但没能静态确认注册：${missing.join('、')}`,
        why: '可能是动态拼接的 id（无妨），也可能是真的漏了。请人工看一眼入口代码。'
      });
    }

    // 反向：注册了但清单没声明 —— 不影响功能，但清单与实现对不上会误导后续维护
    if (undeclared.length) {
      issues.push({
        level: 'notice', code: 'registered-not-declared',
        title: `入口注册了但清单未声明：${undeclared.join('、')}`,
        why: '功能不受影响，但建议把 tools[] 补齐 —— 清单是给用户看的目录。'
      });
    }
  }

  // prompt 段：技能靠它让模型知道"什么时候该用我"
  if (!manifest.prompt && !declared.length) {
    issues.push({
      level: 'notice', code: 'no-prompt-no-tools',
      title: '既没有 prompt 也没有工具',
      why: '这样的扩展装上去不会产生任何行为 —— 请至少提供 tools[] 或 prompt。'
    });
  }

  return { ok: issues.every((i) => i.level !== 'block'), issues, declared, registered: [...registered] };
}

// ── 闸门 4：本地环境适配 ─────────────────────────────────────────────────
//
// 与前三道的分工：那三道判"安全 / 能不能装上"，这一道判"装上后能不能工作"。
// 对**第三方**扩展尤其重要 —— 它们往往对着另一套环境写的：
//   · requires 声明了一个本机没人提供的能力 → 核心判定它不可用，永远不激活
//   · 调用了本地 createSkillApi 没有的 api.xxx → 运行时 TypeError
//   · id 与已装扩展撞车 → 会被自动加 _1 后缀，但扩展自身若硬编码自己的 id 就会行为异常
//
// ⚠️ 这一道只在调用方给了 env 时才跑。gate.js 是纯模块，不知道本机装了什么 ——
//    硬要它猜只会产生假结论，不如明确地"不检查"。

/** createSkillApi 实际提供的成员（src/plugin-loader.js）。
 *  改动核心 API 时这里要同步 —— 漏了只表现为"少报一个不适配"，不会误伤。
 *  ⚠️ 三处必须同步：本表 / extension-forge index.js 的 envBrief.knownApis /
 *     plugin-loader.js 的 createSkillApi 本体。2026-10-10 收包人报告①②的教训：
 *     闸门文案推荐 api.storage()，但 createSkillApi 与本表都没有它 —— 模型按文案改
 *     用 storage 反而撞上 unknown-api，两头死路。现在 storage 已真实实现，
 *     表里必须保留。 */
export const KNOWN_APIS = new Set([
  'registerTool', 'config', 'isSkillActive', 'capability', 'hasCapability',
  'storage', 'log', 'warn', 'error', 'fetch', 'utils',
  // 2026-11-18 修（P2）：这几个 createSkillApi 早就提供了，但表里漏了 ——
  // 模型按闸门文案会主动避开正当入口，用户还要为一个假问题点"确认"。
  'tools', 'getTool', 'callTool', 'panel',
  // 2026-11-26 终审（P3）：qqCall 是 createSkillApi 的真实成员（需 qq_sticker 权限）。
  //   漏在表外时闸门会误报“本机没有该 API”，把正当写法判成水土不服。
  'qqCall'
]);

/** 本地 createSkillApi 真正认的权限值（plugin-loader.js 的 has('...') 调用）。
 *  与 KNOWN_APIS 同理：漏一个只会造成假告警，但会误导模型删掉正当能力。 */
export const KNOWN_PERMISSIONS = new Set(['web_fetch', 'qq_sticker']);

function gateEnv(base, manifest, entryRel, env) {
  const issues = [];
  if (!env?.envReady) return { ok: true, issues, skipped: true };

  // ① 硬依赖要有提供者 —— 否则该扩展永远不会被激活（装了等于没装）
  const requires = Array.isArray(manifest.requires) ? manifest.requires.map(String) : [];
  if (requires.length && typeof env.hasCapability === 'function') {
    for (const need of requires) {
      if (env.hasCapability(need)) continue;
      issues.push({
        level: 'confirm',
        code: 'missing-requires',
        title: `硬依赖的能力本机没有提供者：${need}`,
        why: `清单 requires 声明了 ${need}，但本机没有任何扩展提供它 —— `
          + `核心会把本扩展判为"依赖未就绪"，永远不会激活它（装了也用不上）。`
          + `如果只是想要"有就增强、没有也能跑"，应该改用软依赖 api.capability()；`
          + `如果确实需要它，就要先把提供者装上。`
      });
    }
  }

  // ② id 撞车 —— 会被自动改成 xxx_1，但扩展自身写死 id 的地方会错位
  if (env.existingIds && env.existingIds.has(String(manifest.id || ''))) {
    issues.push({
      level: 'notice',
      code: 'id-conflict',
      title: `已有一个同名扩展：${manifest.id}`,
      why: '安装时会自动加 _1 后缀落到新目录（不覆盖已有的），所以功能上没问题。'
        + '但如果这个扩展在代码里写死了自己的 id（比如去读自己的配置目录），加后缀后会读错地方。'
    });
  }

  // ③ 调用了本地没有的 api 成员 —— 运行时才会炸，是最典型的"水土不服"
  //
  // ⚠️ 认定"哪个标识符是 skill API 对象"不能只看名字。
  //    原来写死匹配 `api.xxx`，但本仓库 37 个扩展里**只有 3 个**用 `register(api)`，
  //    其余用 `setup(x)` 之类 —— 这条检查对它们**完全失效**（假阴性：明明有问题却报"没问题"）。
  //    改成按行为认定：**谁身上调过 registerTool，谁就是 api 对象**
  //    （那是 createSkillApi 独有的方法，别的对象不会有）。
  //    这个判据不依赖命名习惯，也不会因为作者把形参叫 ctx/a/theApi 就漏掉。
  let entrySrc = '';
  try { entrySrc = fs.readFileSync(path.join(base, entryRel), 'utf8'); } catch { /* 上面已拦 */ }

  const apiVars = new Set();
  for (const mm of entrySrc.matchAll(/\b([A-Za-z_$][\w$]*)\s*\.\s*registerTool\s*\(/g)) apiVars.add(mm[1]);
  // 兜底：一个 registerTool 都没调的入口，按约定名 api 认（聊胜于无）
  if (!apiVars.size) apiVars.add('api');

  const unknown = new Set();
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\b(?:${[...apiVars].map(esc).join('|')})\\s*\\.\\s*([A-Za-z_$][\\w$]*)`, 'g');
  let m;
  while ((m = re.exec(entrySrc))) {
    const name = m[1];
    if (!KNOWN_APIS.has(name)) unknown.add(name);
  }
  if (unknown.size) {
    issues.push({
      level: 'confirm',
      code: 'unknown-api',
      title: `用到了本机没有的 api 成员：${[...unknown].join('、')}`,
      why: `入口代码里出现了 ${[...apiVars][0]}.${[...unknown][0]}()，但本地 skill API 只提供：`
        + `${[...KNOWN_APIS].join(' / ')}。这多半是照着别的（或更新版本的）核心写的 —— `
        + `运行到那一行会直接抛 TypeError。需要把这些调用改成等价的本地写法，或删掉依赖它的功能。`
    });
  }

  // ④ permissions 里有本地不认的值 —— 声明了也不会生效，容易让人误以为"已授权"
  const perms = Array.isArray(manifest.permissions) ? manifest.permissions.map(String) : [];
  const badPerms = perms.filter((p) => !KNOWN_PERMISSIONS.has(p));
  if (badPerms.length) {
    issues.push({
      level: 'notice',
      code: 'unknown-permission',
      title: `清单声明了本地不认的权限：${badPerms.join('、')}`,
      why: `本地权限白名单只有：${[...KNOWN_PERMISSIONS].join(' / ')}。`
        + `${badPerms[0]} 不会被授予 —— 依赖它的代码会拿到拒绝（fetch 会直接 reject）。`
    });
  }

  return { ok: issues.every((i) => i.level !== 'block'), issues };
}

/**
 * 找出第 9 层及更深的目录/文件（copyDir 的硬上限是 8 层，超过会抛错）。
 * 返回第一个越界相对路径；没有返回空串。
 */
function findTooDeep(base) {
  let hit = '';
  const walk = (dir, depth) => {
    if (hit) return;
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const fp = path.join(dir, e.name);
      if (e.isDirectory()) {
        const next = depth + 1;
        if (next > MAX_DRAFT_DIR_DEPTH) {
          hit = path.relative(base, fp).replace(/\\/g, '/');
          return;
        }
        walk(fp, next);
        if (hit) return;
      }
    }
  };
  walk(base, 0);
  return hit;
}

/** 列出草稿内所有文件（相对路径，正斜杠）。 */
function listAll(base) {  const out = [];
  const walk = (dir, depth) => {
    if (depth > 8) return;
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const fp = path.join(dir, e.name);
      if (e.isDirectory()) { walk(fp, depth + 1); continue; }
      out.push(path.relative(base, fp).replace(/\\/g, '/'));
    }
  };
  walk(base, 0);
  return out.sort();
}

/**
 * 草稿内容摘要（sha256，按路径排序后把「路径 + 长度 + 字节」依次喂进去）。
 *
 * 为什么需要它：**闸门通过 ≠ 安装许可**。两者之间隔着"人看界面、点确认"的
 * 时间窗，而草稿在这段时间里可能被模型改（修改轮）、被另一个请求覆盖写。
 * 只凭 draftId 发许可，许可的是"这个名字"，不是"这份字节"。
 * 所以确认动作要签发一张**绑摘要**的一次性票，落盘前重算比对 —— 内容变了票自动失效。
 *
 * 路径也进摘要：只哈希内容的话，把 a.js 改名成 b.js 能绕过
 * （而文件名恰恰参与入口判定 / 契约校验）。
 */
export function draftDigest(base) {
  try {
    const h = crypto.createHash('sha256');
    for (const rel of listAll(base)) {
      let buf;
      try { buf = fs.readFileSync(path.join(base, ...rel.split('/'))); } catch { continue; }
      h.update(rel, 'utf8');
      h.update('\0');
      h.update(String(buf.length), 'utf8');
      h.update('\0');
      h.update(buf);
      h.update('\0');
    }
    return h.digest('hex');
  } catch {
    return '';   // 算不出来时返回空串：调用方据此拒绝签发 / 校验票据，不会误放行
  }
}
