// 字符串感知的注释剥离（安全扫描专用）。
//
// 为什么需要它：危险模式正则只容忍空白，不容忍注释。攻击者只要在 token 之间
// 插一段注释（`import/*x*/{readFileSync}/*x*/from/*x*/'node:fs'`、
// `process.getBuiltinModule/*x*/('node:fs')`、`eval/*x*/('…')`），
// 正则就完全失明 —— 这些都是合法 JS/ESM。扫描前先把注释替换成等长空白，
// 后续正则才能按"代码 token"判定，同时字符串字面量里的 // 不会被误吞。
//
// 2026-11-19 修（复核轮 P1 残余）：plugin-loader 的准入闸原来直接扫原文，
//   与 forge/gate 共用同一份正则却少了这一步脱敏 —— 一边拦得住、一边拦不住。
//   现在两处共用本模块，避免再次漂移。
//
// 2026-11-25 修（P1 安全）：模板插值的 `${}` 内部必须跟踪花括号嵌套深度。
//   原实现把任何 `}` 都当插值结束，`` `${ {a:1} /*X*/ import('node:fs') }` ``
//   中对象字面量的 `}` 会提前关闭插值，后面的注释被当成模板文本不再剥离，
//   恶意扩展可据此绕过 forge/gate 与 plugin-loader 的危险 import 审查。
//
// 2026-11-25 复审（P1 残余）：正则字面量里的 `}`（如 `/}/.test(s)`）同样会
//   提前关闭插值。新增 regex 模式：按 JS 规则识别正则起始（前一个有效 token
//   是表达式起始位），整段原样保留、不剥注释、不计花括号深度。判不准时一律
//   当正则处理（宁可多报不漏报，符合安全闸"绝不漏报"的声明）。
//
// 实现要点：只在**代码上下文**里剥注释；'…' / "…" / `…` 内部原样保留。
//   模板串的 ${} 插值段按代码处理（里面可以再嵌字符串、注释与模板）。
//   早闭/错配只会朝"少剥注释"的方向偏 —— 后果是多报（false positive），不会漏报。
//   collapse: true 时把代码上下文里的连续空白/注释压成一个空格（插件准入闸用），
//   避免超长注释把 DANGEROUS_MODULE_RE 的 `{0,80}` 窗口撑爆。
export function scrubComments(src, { collapse = false, stripStrings = false } = {}) {
  const s = String(src);
  const out = [];
  const n = s.length;
  const pushBlank = () => {
    if (!collapse) return false;
    if (out[out.length - 1] !== ' ') out.push(' ');
    return true;
  };
  let i = 0;
  let mode = 'code';        // 'code' | 'sq' | 'dq' | 'tpl' | 'regex'
  // 2026-11-25 终审：判正则起始必须看**完整的前一个 token**，不是单个字符。
  // 单字符判据会把 `n / import(...)` 的除法当正则、吞掉后面的 /*X*/，
  // 让 dangerous-import 闸门失明（实测可绕）。
  let prevToken = '';       // 上一个有效 token（标识符/数字/运算符，完整）
  // 模板插值栈：进入 `${` 时压入花括号嵌套深度（初始 1）。插值里的对象字面量、
  // 块等会再开 `{`，必须用深度配对，不能被内层 `}` 提前关闭（P1 安全，见文件头）。
  const tplStack = [];      // number[]：每层插值的当前花括号深度
  const blank = (ch) => {
    if (collapse) { pushBlank(); return; }
    out.push(ch === '\n' ? '\n' : ' ');
  };
  const WS = /\s/;
  // 累积"上一个 token"：标识符/数字连续累积成一个词，其它字符各自成 token。
  const setPrev = (ch) => {
    // 2026-11-25 终审：连续 ++ / -- 必须累积成单一 token。原实现第二个 + 会
    // 覆盖第一个，prevToken 永不为 '++' → `x++ / import/*X*/(...)` 的除号被
    // 误判为正则起点，注释不剥离、forge gate 与 plugin-loader 双双放行。
    if ((ch === '+' || ch === '-') && prevToken === ch) { prevToken = ch + ch; return; }
    if (/[\w$]/.test(ch) && /[\w$]/.test(prevToken)) { prevToken += ch; return; }
    prevToken = ch;
  };
  // 正则起始判据（JS 标准做法）：'/' 前若是"表达式已结束"的 token（标识符、
  // 数字、字符串、`)`/`]`/`}`/后置 ++ --），它是除号；若前面是运算符/分隔符/
  // 期待表达式的关键字（return/typeof/case/throw/await/=/(/,:等），它是正则。
  // 关键：`prevToken='n'`（标识符）必须判除号——否则 `n / import/*X*/(...)` 的
  // 注释不被剥离，dangerous-import 闸门被绕过（2026-11-25 终审实测 P1）。
  const REGEX_START_KEYWORDS = /^(?:return|typeof|instanceof|in|of|case|throw|new|delete|void|yield|await|else|do)$/i;
  const regexCanStart = (prev) => {
    if (!prev) return true;                                   // 段首
    if (/^[A-Za-z_$][\w$]*$/.test(prev)) return REGEX_START_KEYWORDS.test(prev); // 标识符/关键字
    if (/^\d/.test(prev)) return false;                        // 数字 → 除号
    if (/^[)\]}]|^(?:\+\+|--)$/.test(prev)) return false;      // 表达式结尾 → 除号
    return true;                                              // 运算符/分隔符 → 正则
  };
  while (i < n) {
    const c = s[i];
    const two = c + (s[i + 1] ?? '');
    if (mode === 'code') {
      if (two === '//') {                     // 行注释：吞到行尾，保留换行
        // 2026-12-06（P1）：JS 的行注释终止符是 LF / CR / U+2028 / U+2029，不只 \n。
        // 旧实现遇到 `// note\u2028import('node:fs')` 会把 import 也当注释抹掉，
        // checkPluginTrust / forge gate 随后看到空白，危险模块检查完全失明。
        while (i < n) {
          const ch = s[i];
          if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') break;
          blank(ch); i++;
        }
        continue;
      }
      if (two === '/*') {                     // 块注释：等长空白，保留换行
        blank('/'); blank('*'); i += 2;
        while (i < n && (s[i] + (s[i + 1] ?? '')) !== '*/') { blank(s[i]); i++; }
        if (i < n) { blank('*'); blank('/'); i += 2; }
        continue;
      }
      // 2026-11-25 复审（P1 残余）：正则字面量整段原样保留，其中的 } 不得
      // 参与模板插值深度计算（否则 /}/ 会让 ${...} 提前关闭、注释不被剥离）。
      if (c === '/' && regexCanStart(prevToken)) {
        mode = 'regex'; out.push(c); setPrev(c); i++; continue;
      }
      if (c === "'") { mode = 'sq'; out.push(stripStrings ? ' ' : c); setPrev(c); i++; continue; }
      if (c === '"') { mode = 'dq'; out.push(stripStrings ? ' ' : c); setPrev(c); i++; continue; }
      if (c === '`') { mode = 'tpl'; out.push(stripStrings ? ' ' : c); setPrev(c); i++; continue; }
      // 2026-11-25 修（P1 安全）：插值内花括号按深度配对，只有最外层 `}` 才结束插值。
      if (c === '{' && tplStack.length) { tplStack[tplStack.length - 1] += 1; out.push(c); setPrev(c); i++; continue; }
      if (c === '}' && tplStack.length) {
        const depth = tplStack[tplStack.length - 1] - 1;
        if (depth === 0) { tplStack.pop(); mode = 'tpl'; }
        else tplStack[tplStack.length - 1] = depth;
        out.push(c); setPrev(c); i++; continue;
      }
      // collapse 模式：代码里的连续空白/超长注释压成一个空格。
      // 否则攻击者用 200 个字符的块注释就能越过 DANGEROUS_MODULE_RE 的
      // `[\s\S]{0,80}` 窗口，闸门依旧会被"合法长注释"绕过。
      if (collapse && WS.test(c)) {
        while (i < n && WS.test(s[i])) i++;
        pushBlank();
        continue;
      }
      if (!WS.test(c)) setPrev(c);
      out.push(c); i++; continue;
    }
    if (mode === 'sq' || mode === 'dq') {
      if (c === '\\') {
        if (stripStrings) { out.push(' '); out.push(' '); }
        else { out.push(c); out.push(s[i + 1] ?? ''); }
        i += 2; continue;
      }
      // 字符串结束 → 视为"值结束"，后续 '/' 判除号（不能留下引号字符当 token）
      if ((mode === 'sq' && c === "'") || (mode === 'dq' && c === '"')) { mode = 'code'; prevToken = ')'; }
      out.push(stripStrings ? (c === '\n' ? '\n' : ' ') : c); i++; continue;
    }
    // 2026-11-25 复审（P1 残余）：正则字面量整段原样输出——其中的 //、/*、} 都
    // 是正则内容，不能当注释或插值结束。处理字符类 [...] 内有转义的 ] 与 /。
    if (mode === 'regex') {
      out.push(stripStrings ? ' ' : c);
      if (c === '\\') {
        out.push(stripStrings ? ' ' : (s[i + 1] ?? ''));
        i += 2; continue;
      }
      if (c === '[') { // 字符类内的 '/' 不结束正则
        i++;
        while (i < n) {
          const x = s[i];
          out.push(stripStrings ? ' ' : x);
          if (x === '\\') {
            out.push(stripStrings ? ' ' : (s[i + 1] ?? ''));
            i += 2; continue;
          }
          i++;
          if (x === ']') break;
        }
        continue;
      }
      if (c === '/') { mode = 'code'; prevToken = ')'; }   // 正则结束 → 值结束
      i++; continue;
    }
    // mode === 'tpl'：模板字面量内部除 ` 与 ${ 全部原样
    if (c === '\\') {
      if (stripStrings) { out.push(' '); out.push(' '); }
      else { out.push(c); out.push(s[i + 1] ?? ''); }
      i += 2; continue;
    }
    if (c === '`') { mode = 'code'; prevToken = ')'; out.push(stripStrings ? ' ' : c); i++; continue; }   // 模板结束 → 值结束
    if (c === '$' && s[i + 1] === '{') {
      tplStack.push(1);   // 2026-11-25：压入花括号深度而非占位字符串
      mode = 'code';
      prevToken = '';   // 新插值段，重置正则判据上下文
      out.push('$'); out.push('{'); i += 2;
      continue;
    }
    out.push(stripStrings ? (c === '\n' ? '\n' : ' ') : c); i++;
  }
  return out.join('');
}
