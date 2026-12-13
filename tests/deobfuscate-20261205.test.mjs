// 2026-12-05 回归测试：反混淆归一化（src/deobfuscate.js）
//
// 能力闸靠正则扫源码；`'proc' + 'ess'`、`'\u0066s'` 这类"静态就能算出来"的写法能让
// 所有锚定字面量的规则失明。归一化把它们还原成最朴素的形态，供既有规则重跑。
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { deobfuscateLiterals, stripStringLiterals } = await import('../src/deobfuscate.js');

/** 断言归一化文本与原文等长、行数相同（规则命中位置才能按行号对回原文）。 */
function sameShape(src, out) {
  assert.equal(out.length, src.length, `长度须不变\n原文: ${JSON.stringify(src)}\n归一: ${JSON.stringify(out)}`);
  assert.equal(out.split('\n').length, src.split('\n').length, '行数须不变');
}

test('相邻字符串字面量拼接被折成一个字面量', () => {
  const src = `const p = g['proc' + 'ess'];\nconst fs = p['getBuiltin' + 'Module']('node:fs');`;
  const out = deobfuscateLiterals(src);
  sameShape(src, out);
  assert.match(out, /g\[\s*'process'\s*\]/, out);
  assert.match(out, /p\[\s*'getBuiltinModule'\s*\]\(/, out);
});

test('跨行拼接：折掉后换行原样保留，行数不变', () => {
  const src = "const a = x['fe'\n  + 'tch']('http://x');";
  const out = deobfuscateLiterals(src);
  sameShape(src, out);
  assert.match(out, /x\[\s*'fetch'\s*\]/, out);
});

test('三段以上拼接与不同引号', () => {
  const src = `const k = o['no' + "de:" + 'fs'];`;
  const out = deobfuscateLiterals(src);
  sameShape(src, out);
  assert.match(out, /o\[\s*'node:fs'\s*\]/, out);
});

test('字符串里的 \\u / \\x / \\u{…} 转义被还原', () => {
  const src = `import cp from 'node:ch\\u0069ld_process';\nconst q = "x\\x41y";\nconst w = r['\\u{62}inding'];`;
  const out = deobfuscateLiterals(src);
  sameShape(src, out);
  assert.ok(out.includes(`'node:child_process'`), out);
  assert.ok(out.includes(`"xAy"`), out);
  assert.match(out, /r\[\s*'binding'\s*\]/, out);
});

test('解出来是引号 / 反斜杠 / 换行的转义保持原样（不破坏引号配对与行数）', () => {
  const src = `const s = 'a\\u0022b\\u005cc\\u000ad';`;
  const out = deobfuscateLiterals(src);
  sameShape(src, out);
  assert.equal(out, src);
});

test('动态拼接、模板插值、含转义引号的字面量：一律不动', () => {
  const src = [
    "const u = 'http://x/' + base;",
    'const k = `${a}::${b}`;',
    "const s = 'it\\'s' + 'ok';",
    "const t = 'a' + `b`;",
    'const v = x[y] + z;',
    'const w = "he said \\"hi\\"" + "ok";',
  ].join('\n');
  const out = deobfuscateLiterals(src);
  sameShape(src, out);
  // 含转义引号的两个相邻字面量：不能从转义后面的引号开始错位合并
  assert.ok(out.includes(`'it\\'s' + 'ok'`), out);
  assert.ok(out.includes(`"he said \\"hi\\"" + "ok"`), out);
  assert.equal(out, src);
});

test('注释与正则字面量里的引号不干扰识别', () => {
  const src = [
    "// 说明：'fe' + 'tch' 只是注释",
    "/* 'proc' + 'ess' */",
    "const re = /['\"]\\s*\\+\\s*['\"]/;",
    "const s = 'a' + 'b';",
    'const url = "http://example.com/a"; // 路径',
  ].join('\n');
  const out = deobfuscateLiterals(src);
  sameShape(src, out);
  assert.ok(out.includes(`'ab'`), out);
  assert.ok(out.includes(`"http://example.com/a"`), '字符串里的 // 不被当注释');
  assert.ok(!out.includes("'tch' 只是"), '注释被剥掉');
});

test('模板插值里的代码照常归一化', () => {
  const src = "const s = `${o['getBuiltin' + 'Module']('fs')}`;";
  const out = deobfuscateLiterals(src);
  sameShape(src, out);
  assert.match(out, /o\[\s*'getBuiltinModule'\s*\]\('fs'\)/, out);
});

test('没有任何可还原内容时原样返回', () => {
  const src = 'export default { name: "x" };\nexport const add = (a, b) => a + b;\n';
  assert.equal(deobfuscateLiterals(src), src);
});

test('去字符串：模板插值里再嵌套的字符串 / 模板也被剥掉，插值里的代码保留', () => {
  // 原实现把插值表达式原样拷出，里面再嵌套的字符串文本留了下来 —— 各条"去字符串后判定"的规则
  // 会把它当代码（只会多拦：`${err ? "global" : "local"}` 会让插件被"取走全局对象"判定拒绝）。
  const src = [
    'const v = `${cond ? "global" : "process"}`;',
    'const w = `<a>${c ? `<span class="ps-global-note">x</span>` : ""}</a>`;',
    'const u = `x ${a ? fetch(url) : `y ${z}`} end`;',
  ].join('\n');
  const out = stripStringLiterals(src);
  assert.ok(!/global|process|ps-/.test(out), `嵌套字符串的文本必须被剥掉：${JSON.stringify(out)}`);
  assert.match(out, /cond \?/, '插值里的代码保留');
  assert.match(out, /fetch\(url\)/, '插值里的调用必须保留（不能因为递归而丢代码）');
  assert.match(out, /z/, '深层插值里的标识符保留');
});
