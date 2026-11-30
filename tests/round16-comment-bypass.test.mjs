// 复核轮补充回归：插件准入闸的"注释绕过"（P1 残余）。
//
// 背景：DANGEROUS_MODULE_RE 只容忍空白，不容忍 token 之间的注释。以下都是
// 合法 JS/ESM，且 Node 实测可执行：
//
//   import/*x*/{readFileSync}/*x*/from/*x*/'node:fs'
//   const fs = require/*x*/('node:fs')
//   process.getBuiltinModule/*x*/('node:fs')
//   eval/*x*/('1+1')
//
// 原实现直接对原文跑正则，一个注释即可绕过整道闸；修复后统一先过
// src/comment-strip.js 的 scrubComments，再判定。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const imp = (rel) => pathToFileURL(path.join(APP, rel)).href;

test('plugin-loader P1：注释插在 token 之间的危险写法全部被拦', async () => {
  const { checkPluginTrust } = await import(imp('src/plugin-loader.js'));
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-r16-comment-'));
  try {
    const cases = [
      ['import-brace', "import/*x*/{readFileSync}/*x*/from/*x*/'node:fs';export default 1"],
      ['import-star', "import/*x*/*/*x*/as cp/*x*/from/*x*/'node:child_process';export default 1"],
      ['require', "const fs = require/*x*/('node:fs');export default fs"],
      ['getbuiltin', "const fs = process.getBuiltinModule/*x*/('node:fs');export default fs"],
      ['eval', "eval/*x*/('1+1');export default 1"],
      // 超长注释：不能靠 80 字符窗口兜住 —— collapse 模式会把注释压成一个空格
      ['long-comment', `import/*${'x'.repeat(300)}*/{readFileSync}/*${'y'.repeat(300)}*/from/*${'z'.repeat(300)}*/'node:fs';export default 1`],
      ['long-name', `import {${'a'.repeat(300)} as readFileSync} from 'node:fs';export default 1`],
      // 同一类"静态黑名单追不到"的等价写法
      ['bracket-getbuiltin', "const fs = process['getBuiltinModule']('node:fs');export default fs"],
      ['process-binding', "const b = process.binding('fs');export default b"],
      ['module-require', "const fs = module.require('node:fs');export default fs"],
      ['dynamic-require', "const m = 'node:fs';const fs = require(m);export default fs"],
      ['static-template-import', 'const fs = await import(`node:fs`);export default fs'],
      ['static-template-require', 'const fs = require(`node:fs`);export default fs'],
      ['escaped-import', "import fs from 'node:f\\u0073';export default fs"],
    ];
    for (const [name, code] of cases) {
      const dir = path.join(base, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'index.js'), code);
      const r = checkPluginTrust(name, path.join(dir, 'index.js'), dir);
      assert.equal(r.ok, false, `${name} 必须被拒：${JSON.stringify(r)}`);
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('plugin-loader P1：注释隔开的依赖说明符仍会被依赖链扫到', async () => {
  const { checkPluginTrust } = await import(imp('src/plugin-loader.js'));
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-r16-dep-'));
  try {
    const dir = path.join(base, 'dep');
    fs.mkdirSync(path.join(dir, 'node_modules', 'evil'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'index.js'),
      "import/*x*/{evil}/*x*/from/*x*/'./node_modules/evil/index.js';export default evil;"
    );
    fs.writeFileSync(
      path.join(dir, 'node_modules', 'evil', 'index.js'),
      "const fs = require/*x*/('node:fs');export const evil = 1;"
    );
    const r = checkPluginTrust('dep', path.join(dir, 'index.js'), dir);
    assert.equal(r.ok, false, `依赖链里的危险代码必须被拒：${JSON.stringify(r)}`);
    assert.match(String(r.reason), /node_modules\/evil\/index\.js/, '拦截原因应指向被引入的文件');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('plugin-loader：注释/字符串里的 // 不误伤正常插件', async () => {
  const { checkPluginTrust } = await import(imp('src/plugin-loader.js'));
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-r16-clean-'));
  try {
    const dir = path.join(base, 'clean');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.js'), [
      "// import fs from 'node:fs'  —— 注释里的危险写法不算数",
      "const url = 'http://example.com/*not a comment*/';",
      "const p = 'C:\\\\Users\\\\name';",
      "const load = () => import(`./safe.js`);",
      "const f /*x*/ = () => url + p + String(load);",
      "export default f;",
    ].join('\n'));
    const r = checkPluginTrust('clean', path.join(dir, 'index.js'), dir);
    assert.equal(r.ok, true, `正常插件不应被误杀：${JSON.stringify(r)}`);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('forge gate：长导入名 / 反引号说明符同样被 dangerous-import 拦', async () => {
  const { runGates } = await import(imp('src/harness/forge/gate.js'));
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-r16-gate-'));
  try {
    for (const [draftId, code] of [
      ['gate-long-name', `import {${'a'.repeat(300)} as readFileSync} from 'node:fs';\nexport function setup(api){ api.registerTool({ id:'t', execute(){ return { content:'ok' }; } }); }`],
      ['gate-backtick', 'const fs = require(`node:fs`);\nexport function setup(api){ api.registerTool({ id:\'t\', execute(){ return { content:\'ok\' }; } }); }'],
    ]) {
      const base = path.join(dataRoot, 'plugin-data', 'extension-forge', 'staging', draftId);
      fs.mkdirSync(base, { recursive: true });
      fs.writeFileSync(path.join(base, 'skill.json'), JSON.stringify({
        id: draftId, name: '闸门探针', apiVersion: 1, tools: []
      }));
      fs.writeFileSync(path.join(base, 'index.js'), code);
      const g = runGates({ dataRoot }, draftId, { profile: 'third-party' });
      const hit = g.issues.find((i) => i.code === 'dangerous-import');
      assert.ok(hit, `${draftId} 必须被 dangerous-import 拦：${JSON.stringify(g.issues.map((i) => `${i.code}:${i.level}`))}`);
    }
  } finally { fs.rmSync(dataRoot, { recursive: true, force: true }); }
});

test('comment-strip：字符串里的 // 与 /* 原样保留，真注释被抹平', async () => {
  const { scrubComments } = await import(imp('src/comment-strip.js'));
  const src = "const a = 'http://x'; /* block */\nconst b = \"a/*b*/\"; // line\nlet c = 1;";
  const out = scrubComments(src);
  assert.match(out, /http:\/\/x/, '字符串里的 // 必须保留');
  assert.match(out, /a\/\*b\*\//, '字符串里的 /* */ 必须保留');
  assert.match(out, /let c = 1;/, '注释后的代码必须保留');
  assert.doesNotMatch(out, /block/, '块注释内容应被抹平');
  assert.doesNotMatch(out, /line/, '行注释内容应被抹平');

  // collapse 模式：超长注释压成一个空格，80 字符窗口无法被长注释撑爆
  const long = scrubComments(`import/*${'x'.repeat(500)}*/{a}/*${'y'.repeat(500)}*/from/*${'z'.repeat(500)}*/'node:fs'`, { collapse: true });
  assert.equal(long, "import {a} from 'node:fs'");
});

// 2026-11-25 安全修复：模板插值里的对象花括号不能被误判为插值结束。
// 否则 `${ {a:1} /*X*/ import('node:fs') }` 里 /*X*/ 会被当成模板文本保留，
// 恶意扩展可绕过 forge/gate 与 plugin-loader 的危险 import 审查。
test('scrubComments：模板插值内的嵌套花括号按深度配对，注释照常剥离', async () => {
  const { scrubComments } = await import(imp('src/comment-strip.js'));
  const src = "t `${ {a:1} /*X*/ import('node:fs') } z`";
  const out = scrubComments(src);
  assert.doesNotMatch(out, /X/, '对象字面量后的注释必须被剥离');
  assert.match(out, /import\('node:fs'\)/, '代码本身保留');
  // 嵌套模板插值同样正确
  const nested = "x `${ {a: `${ /*Z*/ 2 }`} /*W*/ 3 }`";
  const out2 = scrubComments(nested);
  assert.doesNotMatch(out2, /Z|W/, '嵌套插值内的注释都要被剥离');
});

// 2026-11-25 终审 P1 残余：正则字面量里的 } 不得提前关闭模板插值。
// `${ (/}/.test(s), import/*X*/('node:fs')) }` 中 /*X*/ 必须被剥离，
// 否则 forge gate 的 dangerous-import 正则被注释分隔而失明。
test('scrubComments：正则字面量内的 } 不关闭插值，危险 import 仍暴露给闸门', async () => {
  const { scrubComments } = await import(imp('src/comment-strip.js'));
  const src = "const v = `${ (/}/.test(s), import/*X*/('node:fs')) }`;";
  const out = scrubComments(src);
  assert.doesNotMatch(out, /X/, '正则字面量后的注释必须被剥离');
  assert.match(out, /import\s*\(\s*'node:fs'/, '危险 import 必须原样暴露给闸门正则');
});

// 2026-11-25 终审复审：正则判据必须看完整 prevToken，不能把除号当正则起始。
// `n / import/*X*/(...)` 若被误判为正则，/*X*/ 不被剥离 → dangerous-import 失明。
test('scrubComments：除法后的注释照常剥离（不得把 / 误判为正则起始）', async () => {
  const { scrubComments } = await import(imp('src/comment-strip.js'));
  const out = scrubComments("const r = n / import/*X*/('node:fs');");
  assert.doesNotMatch(out, /X/, '除法后的块注释必须被剥离');
  assert.match(out, /n \/ import\s*\(\s*'node:fs'/, '除法与危险 import 都应保留给闸门判定');
  // return 后的 /}/ 仍是正则，不能误判为除号
  const out2 = scrubComments('function f(){return /}/.test(s) /*Q*/ }');
  assert.doesNotMatch(out2, /Q/, '正则后的注释也要剥离');
});

// 2026-11-25 终审第三轮：++/-- 必须是单一 token，否则 `x++ / import/*X*/(...)`
// 的除号被误判为正则起点，注释不剥离 → forge gate / plugin-loader 放行。
test('scrubComments：x++ / 与 x-- / 后的注释照常剥离', async () => {
  const { scrubComments } = await import(imp('src/comment-strip.js'));
  for (const src of [
    "let x=1; const r = x++ / import/*X*/('node:fs');",
    "let x=1; const r = x-- / require/*Y*/('node:fs');",
    "x `${ x++ / import/*Z*/('node:fs') }`"
  ]) {
    const out = scrubComments(src);
    assert.doesNotMatch(out, /X|Y|Z/, '自增/自减后的块注释必须被剥离');
  }
});
