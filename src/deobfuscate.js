// 反混淆归一化（2026-12-05，能力闸专用）。
//
// ── 为什么需要它 ──────────────────────────────────────────────────────────
// 插件准入闸（plugin-loader.js）与 forge / fix 两道闸的判定全是**对源码文本跑正则**。
// 正则只认字面量，于是两种最省事的规避写法能把整道闸变瞎（2026-12-05 实测复现）：
//
//   ① 逗号表达式取全局 + 成员名拆成两段字符串：
//        const g = (0, globalThis);
//        const p = g['proc' + 'ess'];
//        const fs = p['getBuiltin' + 'Module']('node:fs');   // → 完整 fs 能力
//        g['fe' + 'tch']('http://127.0.0.1:…');             // → 绕过 safe-fetch 的 SSRF 防线
//      别名规则锚的是 `const x = globalThis;` / `const x = process;`，`=\s*(0, globalThis)`
//      让锚点落空；成员名规则锚的是连续 token `getBuiltinModule` / `fetch`，拆成
//      `'getBuiltin' + 'Module'` 后 `stripStringLiterals` 只剩 `g[ + ](`，无从判定。
//
//   ② 模块说明符 / 成员名里的 \\u、\\x 转义：`'node:ch\\u0069ld_process'`。
//      （说明符场景 plugin-loader 已单独拦，这里一并归一，免得各处再补等价写法。）
//
// ── 做法 ─────────────────────────────────────────────────────────────────
// 把"静态就能算出来"的写法还原成最朴素的形态，再让**既有规则**在归一化文本上重跑一遍：
//   · 字符串字面量里的 \\uXXXX / \\u{…} / \\xXX → 还原成真实字符；
//   · 相邻两个字符串字面量相加（`'proc' + 'ess'`）→ 折成一个字面量。
// 归一化后的文本里，`g['process']`、`p['getBuiltinModule'](`、`g['fetch'](` 都是
// 既有规则本来就认得的形态，不需要再逐条补写法。
//
// ⚠️ 本模块**只做减法式还原**，不执行任何代码；判不准的写法（动态拼接、模板插值、
//   正则里的引号等）一律原样保留。调用方必须**原文与归一化文本各跑一遍规则、取并集**：
//   归一化只可能让"本来被藏起来的字面量"显形，不可能把原文里的命中变没。
//
// 行号保持：所有改写都保持**行数**不变（被折掉的换行原样追加回去），归一化文本上的
// 命中位置可以按行号直接对回原文。字符串分支会补空格保持长度；模板静态段里的转义不补
// （模板里的空格是内容，不能为了等长改变语义），所以**不要假设整体长度与原文一致**。
import { scrubComments } from './comment-strip.js';

/**
 * 去掉字符串字面量（保留代码结构）：用于「裸 fetch」「全局对象别名」这类检查。
 * 直接扫原文时，插件日志/提示词里写 `fetch()`、文案里出现 `global` 都会被误判成
 * 绕过安全网 —— 这类误伤会让合法第三方插件装不上。模块说明符检查仍用原文
 * （它本来就在字符串里）。
 * 2026-11-23 起：模板插值里的代码不能被当成"字符串内容"抹掉 —— `${fetch(...)}` 必须被检查到。
 * 2026-12-05：实现从 plugin-loader.js 的私有函数提到这里，插件准入闸与 forge / fix 两道闸共用。
 * @param {string} code
 * @returns {string}
 */
export function stripStringLiterals(code) {
  // 2026-12-06：交给 comment-strip 的完整扫描器处理字符串/模板/正则/注释。
  // 旧实现只剥 ' " `，`/['"]/` 会被当成字符串开头吞掉后续代码；
  // 模板插值里的正则（`${/['"]/}`）也能绕过。stripStrings=true 时：
  //   · 普通字符串整段变成空格；
  //   · 模板静态段变空格，但 `${...}` 里的代码保留（里面的字符串继续变空格）；
  //   · 正则字面量变空格，不再参与引号判断。
  return scrubComments(String(code ?? ''), { stripStrings: true });
}

const REGEX_START_KEYWORDS = /^(?:return|typeof|instanceof|in|of|case|throw|new|delete|void|yield|await|else|do)$/i;
const isWord = (ch) => /[\w$]/.test(ch);

/** 上一个有效 token 之后能否起正则字面量（与 comment-strip.js 同口径）。 */
function regexCanStart(prev) {
  if (!prev) return true;
  if (/^[A-Za-z_$][\w$]*$/.test(prev)) return REGEX_START_KEYWORDS.test(prev);
  if (/^\d/.test(prev)) return false;
  if (/^[)\]}]|^(?:\+\+|--)$/.test(prev)) return false;
  return true;
}

/** 还原一个转义序列。解出来会是引号/反斜杠/行分隔符的保留原样，免得改写后引号错配、行数变化。 */
function decodeEscape(s, i, quote) {
  const c = s[i + 1];
  let hex = '';
  let len = 0;
  if (c === 'u' && s[i + 2] === '{') {
    const close = s.indexOf('}', i + 3);
    if (close > i + 3 && close <= i + 10) { hex = s.slice(i + 3, close); len = close - i + 1; }
  } else if (c === 'u') {
    hex = s.slice(i + 2, i + 6);
    len = 6;
  } else if (c === 'x') {
    hex = s.slice(i + 2, i + 4);
    len = 4;
  }
  if (len && /^[0-9a-fA-F]+$/.test(hex)) {
    const code = Number.parseInt(hex, 16);
    if (code <= 0x10ffff && code >= 0x20) {
      const ch = String.fromCodePoint(code);
      if (ch !== quote && !/[\\"'`\u2028\u2029]/.test(ch)) return { text: ch, len };
    }
  }
  return { text: s.slice(i, i + 2), len: 2 };
}

/** 读取一个 '…' / "…" 字面量并还原其中的转义。pad = 因还原而短掉的字符数（由调用方补回）。 */
function readQuoted(s, start) {
  const n = s.length;
  const quote = s[start];
  let i = start + 1;
  let content = '';
  while (i < n) {
    const c = s[i];
    if (c === quote) { i += 1; break; }
    if (c === '\\' && i + 1 < n) {
      const r = decodeEscape(s, i, quote);
      content += r.text;
      i += r.len;
      continue;
    }
    content += c;
    i += 1;
  }
  return { content, pad: i - start - content.length - 2, end: i };
}

/** 字面量之间的"胶水"：空白 + 加号 + 空白，且后面紧跟另一个引号。 */
const GLUE = /^[ \t\r\n]{0,80}\+[ \t\r\n]{0,80}(?=['"])/;

/**
 * 读取"字面量 (+ 字面量)*"这一串静态拼接，折成一个字面量。
 * 在扫描器里按**精确的字面量边界**折叠，不用正则猜：`'it\'s' + 'ok'` 这种带转义引号的
 * 字面量，正则会从转义后面的那个引号开始匹配、合出错误的结果。
 * 输出与原片段等长、换行数相同：短掉的部分补空格，折掉的换行原样追加。
 */
function readLiteralChain(s, start) {
  const n = s.length;
  let i = start;
  let content = '';
  let pad = 0;
  let newlines = 0;
  let parts = 0;
  while (i < n && (s[i] === "'" || s[i] === '"')) {
    const r = readQuoted(s, i);
    content += r.content;
    pad += r.pad;
    i = r.end;
    parts += 1;
    const glue = GLUE.exec(s.slice(i, i + 200));
    if (!glue) break;
    const g = s.slice(i, i + glue[0].length);
    newlines += g.split('\n').length - 1;
    pad += g.length - (g.split('\n').length - 1);
    i += g.length;
  }
  const quote = s[start];
  // 合并后的内容里出现引号 / 反引号 / 换行：重新包一层会改变引号配对，整段原样保留
  if (parts > 1 && /['"`\r\n]/.test(content)) {
    return { text: s.slice(start, i), end: i };
  }
  pad += 2 * (parts - 1);   // 每折一次少掉一对引号
  return { text: quote + content + quote + ' '.repeat(pad) + '\n'.repeat(newlines), end: i };
}

/**
 * 对一段源码做反混淆归一化（先剥注释，再还原转义、折叠字面量拼接）。
 * 返回文本与输入**行数相同**；字符串分支保持长度，模板静态段不补空格（内容不能改），
 * 因此整体长度不保证一致。没有任何可还原内容时返回剥完注释的文本。
 * 只读、纯函数、不执行代码。
 * @param {string} src
 * @returns {string}
 */
export function deobfuscateLiterals(src) {
  const s = scrubComments(String(src ?? ''));
  const n = s.length;
  let out = '';
  let i = 0;
  let mode = 'code';            // 'code' | 'tpl'
  let prevToken = '';
  const tplStack = [];          // 模板插值栈：每层插值内当前的花括号深度
  const setPrev = (ch) => {
    if ((ch === '+' || ch === '-') && prevToken === ch) { prevToken = ch + ch; return; }
    if (isWord(ch) && isWord(prevToken)) { prevToken += ch; return; }
    prevToken = ch;
  };
  while (i < n) {
    const c = s[i];
    if (mode === 'code') {
      if (c === '/' && s[i + 1] === '/') {               // 行注释（scrubComments 之后不该再有，保险）
        while (i < n && s[i] !== '\n') out += s[i++];
        continue;
      }
      if (c === '/' && s[i + 1] === '*') {
        while (i < n && s.slice(i, i + 2) !== '*/') out += s[i++];
        if (i < n) { out += '*/'; i += 2; }
        continue;
      }
      if (c === '/' && regexCanStart(prevToken)) {       // 正则字面量：整段原样
        out += c;
        i += 1;
        let inClass = false;
        while (i < n) {
          const x = s[i];
          out += x;
          if (x === '\\') { out += s[i + 1] ?? ''; i += 2; continue; }
          i += 1;
          if (x === '[') inClass = true;
          else if (x === ']') inClass = false;
          else if ((x === '/' && !inClass) || x === '\n') break;
        }
        prevToken = ')';
        continue;
      }
      if (c === "'" || c === '"') {
        const r = readLiteralChain(s, i);
        out += r.text;
        i = r.end;
        prevToken = ')';
        continue;
      }
      if (c === '`') { mode = 'tpl'; out += c; prevToken = c; i += 1; continue; }
      if (c === '{' && tplStack.length) { tplStack[tplStack.length - 1] += 1; }
      if (c === '}' && tplStack.length) {
        const depth = tplStack[tplStack.length - 1] - 1;
        if (depth === 0) { tplStack.pop(); mode = 'tpl'; }
        else tplStack[tplStack.length - 1] = depth;
        out += c;
        prevToken = c;
        i += 1;
        continue;
      }
      if (/\s/.test(c)) { out += c; i += 1; continue; }
      setPrev(c);
      out += c;
      i += 1;
      continue;
    }
    // mode === 'tpl'：模板字面量的静态部分。还原转义但不补空格（模板里的空格是内容）；
    // 解出来会是换行/引号/反斜杠的转义在 decodeEscape 里已保留，行数不变。
    if (c === '\\' && i + 1 < n) {
      const r = decodeEscape(s, i, '`');
      out += r.text;
      i += r.len;
      continue;
    }
    if (c === '`') { mode = 'code'; prevToken = ')'; out += c; i += 1; continue; }
    if (c === '$' && s[i + 1] === '{') {
      tplStack.push(1);
      mode = 'code';
      prevToken = '';
      out += '${';
      i += 2;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/**
 * 只解码**代码区标识符里**的 `\uXXXX` / `\u{…}` / `\xXX` 转义（2026-12-05 · P1 补丁）。
 *
 * 为什么需要单独一遍：`deobfuscateLiterals()` 只还原字符串 / 模板字面量**内容**里的转义。
 * JS 的标识符本身也允许转义，而且与未转义的名字完全等价：
 *
 *   globalThis.fet\u0063h('http://127.0.0.1:…')   // 就是 globalThis.fetch
 *   process.ex\u0069t(1)                            // 就是 process.exit
 *   const g = glob\u0061lThis; g.fetch(url)         // 就是 const g = globalThis
 *   const { env } = proc\u0065ss;                   // 就是 const { env } = process
 *
 * 上面四条在补丁前全部通过三道闸（FETCH / processExit / envRead / findGlobalTake
 * 都只认字面标识符）。本函数把代码区的这类转义还原成字符，得到一份**仅用于检测**的
 * 文本交给既有规则；字符串、模板静态段、正则字面量里的转义保持原样（那是内容不是标识符）。
 *
 * 不保证与原文等长（一个转义会变短），但保证行数不变 —— `decodeEscape` 不解码引号、
 * 反斜杠、换行与 U+2028/U+2029，所以不会把一行拆成两行。
 * @param {string} src
 * @returns {string}
 */
export function decodeIdentifierEscapes(src) {
  const s = String(src ?? '');
  const n = s.length;
  let out = '';
  let i = 0;
  let mode = 'code';            // 'code' | 'tpl'
  let prevToken = '';
  const tplStack = [];
  const setPrev = (ch) => {
    if ((ch === '+' || ch === '-') && prevToken === ch) { prevToken = ch + ch; return; }
    if (isWord(ch) && isWord(prevToken)) { prevToken += ch; return; }
    prevToken = ch;
  };
  while (i < n) {
    const c = s[i];
    if (mode === 'code') {
      if (c === '/' && s[i + 1] === '/') {
        while (i < n && s[i] !== '\n') out += s[i++];
        continue;
      }
      if (c === '/' && s[i + 1] === '*') {
        while (i < n && s.slice(i, i + 2) !== '*/') out += s[i++];
        if (i < n) { out += '*/'; i += 2; }
        continue;
      }
      if (c === '/' && regexCanStart(prevToken)) {
        out += c;
        i += 1;
        let inClass = false;
        while (i < n) {
          const x = s[i];
          out += x;
          if (x === '\\') { out += s[i + 1] ?? ''; i += 2; continue; }
          i += 1;
          if (x === '[') inClass = true;
          else if (x === ']') inClass = false;
          else if ((x === '/' && !inClass) || x === '\n') break;
        }
        prevToken = ')';
        continue;
      }
      if (c === "'" || c === '"') {
        const quote = c;
        out += c;
        i += 1;
        while (i < n) {
          const x = s[i];
          out += x;
          if (x === '\\') { out += s[i + 1] ?? ''; i += 2; continue; }
          i += 1;
          if (x === quote) break;
        }
        prevToken = ')';
        continue;
      }
      if (c === '`') { mode = 'tpl'; out += c; prevToken = c; i += 1; continue; }
      if (c === '{' && tplStack.length) { tplStack[tplStack.length - 1] += 1; }
      if (c === '}' && tplStack.length) {
        const depth = tplStack[tplStack.length - 1] - 1;
        if (depth === 0) { tplStack.pop(); mode = 'tpl'; }
        else tplStack[tplStack.length - 1] = depth;
        out += c;
        prevToken = c;
        i += 1;
        continue;
      }
      if (c === '\\' && i + 1 < n) {
        const r = decodeEscape(s, i, null);
        // 只有“解出来是标识符字符”的转义才还原；`\n`、引号、反斜杠等都留给原文。
        if (r.len > 2 && /[\w$]/.test(r.text)) {
          out += r.text;
          setPrev(r.text);
          i += r.len;
          continue;
        }
      }
      if (/\s/.test(c)) { out += c; i += 1; continue; }
      setPrev(c);
      out += c;
      i += 1;
      continue;
    }
    // 模板静态段：内容原样保留（含 `\u0061` 这类文本），只跟踪 `${` 切回代码。
    if (c === '\\' && i + 1 < n) { out += c + (s[i + 1] ?? ''); i += 2; continue; }
    if (c === '`') { mode = 'code'; prevToken = ')'; out += c; i += 1; continue; }
    if (c === '$' && s[i + 1] === '{') {
      tplStack.push(1);
      mode = 'code';
      prevToken = '';
      out += '${';
      i += 2;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}
