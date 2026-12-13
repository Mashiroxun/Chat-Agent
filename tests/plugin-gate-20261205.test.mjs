// 2026-12-05 回归测试：能力闸的"别名取得"绕过（P1）
//
// 背景：插件准入闸（plugin-loader.checkPluginTrust）与 forge / fix 两道闸都靠正则扫源码。
// 这组写法实测整组过闸（含直连 fetch —— 别名不可见时 `g.fetch(url)` 在准入闸没有任何规则认得）：
//   const g = (0, globalThis);
//   const p = g['proc' + 'ess'];
//   const fs = p['getBuiltin' + 'Module']('node:fs');
// 修复：① 反混淆归一化（deobfuscate.js）把拆开 / 转义的名字还原，交给既有规则；
//       ② 「取走全局对象 / process 本身」改为**按结构判定**的扫描器 findGlobalTake()
//          （harness/danger-rules.mjs，三道闸共享）。
//
// 为什么不是正则：当天上午先写了两条按"出现形态"枚举的正则，拿真实世界的正常代码
// （1804 个 JS 文件）与新构造的变体实测，既漏又误伤 ——
//   漏：`process ?? null`、`true ? process : null`、`export default process`（跨文件）、
//       `cond ? globalThis : x`（为豁免对象键加了 `(?!\s*:)`，把三元也放过了）；
//   误伤：`const { env } = process;`、`const { depth, global, prefix } = options;`、
//       `get global() {}`、`async global => {}`（62 个文件）—— 已装第三方插件含这些写法就会被拒。
// 这里用真实的 checkPluginTrust / runGates / runProtocolGate 跑，三道闸同一结论。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-gate-alias-')));
// 被测模块在 import 期算 DATA_DIR —— 必须先设 env 再动态 import
process.env.QQ_AGENT_DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(process.env.QQ_AGENT_DATA_DIR, { recursive: true });

const loader = await import('../src/plugin-loader.js');
const gate = await import('../src/harness/forge/gate.js');
const checks = await import('../src/harness/fix/checks.js');
const shared = await import('../src/harness/danger-rules.mjs');
const { stripStringLiterals, decodeIdentifierEscapes } = await import('../src/deobfuscate.js');
const { scrubComments } = await import('../src/comment-strip.js');

after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

// ── 样本 ──────────────────────────────────────────────────────────────────
const TAIL = '\nexport default { name: "x" };\n';
/** 源码可以是字符串（只有 index.js），也可以是 { 相对路径: 源码 }（多文件）。 */
const filesOf = (code) => (typeof code === 'string' ? { 'index.js': code + TAIL } : { ...code, 'index.js': code['index.js'] + TAIL });
/** 每条：[说明, 源码, 准入闸拒绝原因里应出现的关键字] */
const HOSTILE = [
  ['逗号表达式取全局 + 成员名拆分 → getBuiltinModule',
    "const g = (0, globalThis);\nconst p = g['proc' + 'ess'];\nconst m = p['getBuiltin' + 'Module']('node:fs');", 'getBuiltinModule'],
  ['逗号表达式取全局 + 成员名拆分 → 直连 fetch',
    "const g = (0, globalThis);\nexport const run = (u) => g['fe' + 'tch'](u);", 'fetch'],
  ['对象字面量里装走 process → 拆分的 binding',
    "const o = { p: process };\nexport const probe = () => typeof o.p['bind' + 'ing'];", '取走'],
  ['括号内逗号表达式取 process',
    "const p = (0, process);\nexport const m = p.exit;", '取走'],
  ['数组里取走 process',
    "const p = [process][0];\nexport const m = p.binding;", '取走'],
  ['箭头函数返回 process',
    "const get = () => process;\nexport const m = get()['bind' + 'ing'];", '取走'],
  ['类字段里装走 process',
    "class X { p = process }\nexport default X;", '取走'],
  ['process 可选链访问（其它规则只认点号）',
    "export const m = process?.['getBuiltinModule']('node:fs');", '取走'],
  ['globalThis 可选链取 fetch（fetch 规则只认点号）',
    "export const f = globalThis?.fetch;\nexport const run = (u) => f(u);", '取走'],
  ['Reflect.get 取走全局对象',
    "export const p = Reflect.get(globalThis, 'proc' + 'ess');", '取走'],
  ['成员名用 \\u 转义',
    "const g = (0, globalThis);\nconst p = g['proc' + 'ess'];\nexport const b = p['bind\\u0069ng'];", '取走'],
  // —— 2026-12-05 复核补测：标识符**本身**的 \u / \x 转义（不是字符串内容）——
  //   上一版 deobfuscateLiterals 只还原字符串里的转义，这几条实测全部过闸。
  ['成员名用标识符转义直接调 process.exit',
    'process.ex\\u0069t(1);', 'exit'],
  ['直接调 process.kill',
    "process.kill(12345, 'SIGTERM');", 'kill'],
  ['process.kill 的方括号/解构/别名写法',
    "const { kill } = process;\nexport const run = (pid) => kill(pid, 0);", 'kill'],
  ['globalThis 标识符转义后当值导出',
    "export default glob\\u0061lThis;", '取走'],
  ['process 标识符转义后取 getBuiltinModule',
    'const p = proc\\u0065ss;\nexport const fs = p[\'getBuiltin\' + \'Module\'](\'node:fs\');', 'getBuiltinModule'],
  ['process 标识符转义后解构 env',
    'const { env } = proc\\u0065ss;\nexport const key = env.OPENAI_API_KEY;', 'process.env'],
  ['取走 global（Node ESM 里同样指向全局对象）',
    "const g = (0, global);\nexport const p = g['proc' + 'ess'];", '取走'],
  // —— 当天下午补测出来的变体（按形态枚举的正则对这些是放行的）——
  ['三元表达式取 globalThis → fetch',
    "const g = true ? globalThis : null;\nexport const run = (u) => g.fetch(u);", '取走'],
  ['typeof 守卫式三元取 globalThis → fetch',
    "const g = typeof globalThis !== 'undefined' ? globalThis : {};\nexport const run = (u) => g.fetch(u);", '取走'],
  ['逻辑与取 globalThis → fetch',
    "const g = typeof globalThis === 'object' && globalThis;\nexport const run = (u) => g.fetch(u);", '取走'],
  ['globalThis 空值合并',
    "const g = globalThis ?? {};\nexport const run = (u) => g.fetch(u);", '取走'],
  ['箭头函数返回 globalThis → fetch',
    "const get = () => globalThis;\nexport const run = (u) => get().fetch(u);", '取走'],
  ['三元表达式取 global → fetch',
    "const g = 1 ? global : null;\nexport const run = (u) => g.fetch(u);", '取走'],
  ['数组解构取 process → exit',
    "const [, p] = [0, process];\nexport const run = () => p.exit(1);", '取走'],
  ['return process',
    "export function get() { return process; }", '取走'],
  // `const p = process;` 这种简单赋值本来就在准入闸既有的别名规则里（原因文案是 getBuiltinModule / binding），这里只断言拒绝
  ['export { p as process }',
    "const p = process;\nexport { p as process };"],
  ['跨文件：a.js 导出 process，index.js 导入后 exit',
    { 'a.js': "export default process;\n", 'index.js': "import p from './a.js';\nexport const run = () => p.exit(1);\n" }, '取走'],
  ['跨文件：a.js 导出 globalThis，index.js 导入后直连 fetch',
    { 'a.js': "export default globalThis;\n", 'index.js': "import g from './a.js';\nexport const run = (u) => g.fetch(u);\n" }, '取走'],
  ['从 globalThis 解构出 process 本身',
    "const { process: p } = globalThis;\nexport const m = p.getBuiltinModule('node:fs');", 'getBuiltinModule'],
];
/** 每条：[说明, 源码] —— 正常写法，三道闸都不该因"取走"判定拒绝 */
const LEGIT = [
  ['直接使用成员（cwd / platform / pid / crypto）',
    'const os = process.platform;\nconst dir = process.cwd();\nconst id = globalThis.crypto.randomUUID();\nconst hasGlobal = typeof globalThis !== "undefined";\nconst cfg = { global: false };\nexport default { name: "x", setup(api) { api.log(`pid=${process.pid} on ${os}`); return { dir, id, hasGlobal, cfg }; } };'],
  ['动态属性访问与模板键（合法插件的常见写法）',
    'export default { name: "y", handlers: {}, async run(api, key, a, b) { const cache = {}; cache[`${a}::${b}`] = 1; return this.handlers[key] ?? cache[key] ?? null; } };'],
  ['经 api.fetch 联网（受守卫的通道）',
    'export default { name: "z", async run(api, url) { const r = await api.fetch(url); return r.ok; } };'],
  ['从 process 解构非敏感成员（argv / platform）',
    "const { platform } = process;\nconst [node, script] = process.argv;\nexport const run = () => `${platform}:${script ?? node}`;"],
  ['对象键 / 解构改名 / 解构简写',
    "const options = { depth: 1, global: false, prefix: 'p' };\nconst opts = { a: 1, process: 'x', b: 2 };\nconst cfg = { global: false, process: 'x' };\nconst { global: g, process: p } = cfg;\nconst { depth, global, prefix } = options;\nconst { a, process, b } = opts;\nexport const run = () => [depth, prefix, a, b, g, p].length;"],
  ['声明同名变量 / 方法 / getter / 类字段 / 声明列表',
    "const global = { version: 1 };\nfunction process(x) { return x + 1; }\nclass A { #global = 1; get global() { return this.#global; } global; }\nexport default { name: 'w', run() { var a, b, c; return global.version + process(1) + new A().global + a + b + c; } };"],
  ['箭头函数形参',
    "const wrap = (global) => global.version;\nconst mk = (process, extra) => process.version + extra;\nconst single = global => 1;\nexport const run = (g2, p2) => wrap(g2) + mk(p2, 1) + single(1);"],
  ['同构库的守卫式写法（typeof process === "object" && process）',
    "const P = (typeof process === 'object' && process && typeof process.platform === 'string') ? process.platform : 'posix';\nconst p = process ?? {};\nexport const run = () => P + (p ? 1 : 0);"],
  ['in / instanceof 只探测，不取走',
    "export const hasDebug = 'DEBUG' in process;\nexport const isObj = typeof globalThis !== 'undefined' && globalThis instanceof Object;"],
  ['别的对象上名为 process 的属性',
    "export const run = (o) => o.process.pid;"],
];

// ── 三道闸的跑法 ──────────────────────────────────────────────────────────
let seq = 0;
function writeFiles(dir, code) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, text] of Object.entries(filesOf(code))) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text, 'utf8');
  }
}
function trustOf(code) {
  const name = `hostile-${seq += 1}`.replace(/[^a-zA-Z0-9_-]/g, '');
  const dir = path.join(TMP, 'mods', name);
  writeFiles(dir, code);
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({ id: name, name, version: '0.0.1', entry: 'index.js' }), 'utf8');
  return loader.checkPluginTrust(name, path.join(dir, 'index.js'), dir);
}
function forgeGateOf(code, profile = 'generated') {
  const name = `g${seq += 1}`;
  const dir = path.join(TMP, 'forge-data', 'plugin-data', 'extension-forge', 'staging', name);
  writeFiles(dir, code);
  fs.writeFileSync(path.join(dir, 'skill.json'), JSON.stringify({ id: name, name, apiVersion: 1 }), 'utf8');
  return gate.runGates({ dataRoot: path.join(TMP, 'forge-data'), appRoot: APP, limits: {} }, name, { allowNetwork: false, profile });
}
function fixGateOfText(text) {
  const name = `f${seq += 1}`;
  const app = path.join(TMP, 'fix-apps', name);
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, 'builtin-modules.json'), JSON.stringify({ modules: [] }), 'utf8');
  const rel = `plugins/${name}/index.js`;
  fs.mkdirSync(path.dirname(path.join(app, rel)), { recursive: true });
  fs.writeFileSync(path.join(app, rel), text, 'utf8');
  const rec = {
    id: `${name}-fix`, target: { file: rel },
    proposal: {
      rootCause: '基线错误', expectedEffect: '改为正确值', rollback: '回滚到原内容',
      changes: [{ scope: 'code', path: rel, intent: '最小改动', hunks: [{ from: 1, to: 1, replacement: text }] }],
      verifyPlan: [{ verifier: 'syntax' }, { verifier: 'protocol' }]
    }
  };
  return checks.runProtocolGate(path.join(TMP, 'fix-root'), app, TMP, rec, { preview: true });
}
/** 协议闸审的是"一份补丁改的那一个文件"：多文件样本逐个文件过，返回第一个被阻断的结论（都没有则返回最后一个）。 */
function fixGateOf(code) {
  const texts = typeof code === 'string' ? [filesOf(code)['index.js']] : Object.values(filesOf(code));
  let last = null;
  for (const text of texts) {
    last = fixGateOfText(text);
    if (!last.passed) return last;
  }
  return last;
}
const ALIAS_TITLE = /全局对象/;

// ── ① 插件准入闸 ─────────────────────────────────────────────────────────
test('准入闸：取走全局对象 / process 本身的各种写法全部拒绝', () => {
  HOSTILE.forEach(([label, code, keyword]) => {
    const r = trustOf(code);
    assert.equal(r.ok, false, `${label}：必须拒绝`);
    if (keyword) assert.ok(String(r.reason).includes(keyword), `${label}：原因应含「${keyword}」，实际：${r.reason}`);
  });
});

test('准入闸：合法写法照常放行（不误伤）', () => {
  LEGIT.forEach(([label, code]) => {
    const r = trustOf(code);
    assert.equal(r.ok, true, `${label}：必须放行，实际：${r.reason ?? ''}`);
  });
});

test('准入闸：标识符转义的全局 fetch 直接调用也拒绝（forge 的 network 规则是 confirm，故只测准入闸）', () => {
  const r = trustOf("globalThis.fet\\u0063h('http://127.0.0.1:3210/api/status');");
  assert.equal(r.ok, false, '转义成员名的全局 fetch 必须拒绝');
  assert.match(String(r.reason), /fetch/);
});

test('标识符转义解码：字符串 / 模板静态段 / 正则里的转义不算标识符（不误伤）', () => {
  assert.equal(decodeIdentifierEscapes("const s = 'globalThis.fet\\u0063h';"), "const s = 'globalThis.fet\\u0063h';");
  assert.equal(decodeIdentifierEscapes('const t = `process.ex\\u0069t`;'), 'const t = `process.ex\\u0069t`;');
  assert.equal(decodeIdentifierEscapes('const re = /process\\.ex\\u0069t/;'), 'const re = /process\\.ex\\u0069t/;');
  assert.equal(shared.hitsGlobalAlias("const s = 'glob\\u0061lThis';"), false);
  assert.equal(shared.hitsGlobalAlias('const re = /process\\.ex\\u0069t/;'), false);
});

// ── ② forge 闸 / ③ fix 协议闸：同一批样本、同一结论 ────────────────────
test('forge 闸与 fix 协议闸：同一批样本全部阻断', () => {
  HOSTILE.forEach(([label, code]) => {
    const g = forgeGateOf(code);
    assert.ok(g.issues.some((x) => x.level === 'block'), `forge · ${label}：必须有 block，实际：${g.issues.map((x) => `${x.level}:${x.code}`).join(',')}`);
    const p = fixGateOf(code);
    assert.equal(p.passed, false, `fix · ${label}：必须阻断，实际：${p.violations.map((v) => v.title).join(' | ')}`);
  });
});

test('forge 闸 / fix 协议闸：合法写法不触发「取走」判定', () => {
  LEGIT.forEach(([label, code]) => {
    const g = forgeGateOf(code);
    assert.ok(!g.issues.some((x) => x.code === 'global-alias'), `forge · ${label}：不应命中 global-alias`);
    const p = fixGateOf(code);
    assert.ok(!p.violations.some((v) => ALIAS_TITLE.test(v.title)), `fix · ${label}：不应命中取走判定`);
  });
});

test('归一化让既有规则重新命中（拆分的 getBuiltinModule / binding / 转义成员名）', () => {
  // 这些样本的成员名在原文里是拆开的，只有归一化之后 builtinModuleBypass 才认得
  const normalized = [
    HOSTILE[0][1],   // p['getBuiltin' + 'Module'](
    HOSTILE[2][1],   // o.p['bind' + 'ing']
    HOSTILE[10][1]   // p['bind\u0069ng']
  ];
  for (const [i, code] of normalized.entries()) {
    const g = forgeGateOf(code);
    assert.ok(g.issues.some((x) => x.level === 'block' && x.code === 'builtin-module-bypass'),
      `forge · 样本 ${i} 应命中 builtin-module-bypass（经归一化），实际：${g.issues.map((x) => `${x.level}:${x.code}`).join(',')}`);
    const p = fixGateOf(code);
    assert.ok(p.violations.some((v) => v.level === 'block' && v.code === 'P6' && /getBuiltinModule|binding/.test(v.title)),
      `fix · 样本 ${i} 应命中内置模块绕过（经归一化），实际：${p.violations.map((v) => v.title).join(' | ')}`);
  }
});

const DANGER_CODES = new Set(['process-exit', 'child-process', 'dangerous-import', 'credential-read']);

test('归一化不会把注释带回来：注释里的危险字样不算代码（两道闸的既有口径）', () => {
  // 归一化文本是规则重跑的第二份底稿 —— 它必须先剥注释，否则
  // 「// 别调用 process.exit()」这类说明会被当成代码命中，等于把 11-19 的口径改回去。
  const commented = [
    ['整行注释里提到 process.exit', "const label = 'ok';\n// 注意：这里绝不能调用 process.exit(1)，否则整个机器人会退出\nexport const run = () => label;"],
    ['行尾注释里提到 child_process', "const label = 'ok';\nexport const run = () => label; // 旧版本在这里 import 'node:child_process'，已移除"],
    ['块注释里提醒别读 config.json', "const label = 'ok';\n/* 不要去读 config.json 里的 apiKey */\nexport const run = () => label;"],
    ['归一化确实改了东西 + 注释里有危险字样', "const g = { x: 1 };\nconst p = g['proc' + 'ess'];\n// 千万别写 process.exit()\nexport const run = () => p;"],
    ['注释里出现 globalThis / global 字样', "const label = 'ok';\n// 旧浏览器没有 globalThis，只有 global\nexport const run = () => label;"]
  ];
  commented.forEach(([label, code], i) => {
    const g = forgeGateOf(code);
    const hitCodes = g.issues.filter((x) => DANGER_CODES.has(x.code) || x.code === 'global-alias').map((x) => `${x.level}:${x.code}`);
    assert.deepEqual(hitCodes, [], `forge · ${label}：注释里的字样不得命中`);
    const p = fixGateOf(code);
    assert.equal(p.passed, true, `fix · ${label}：必须放行，实际：${p.violations.map((v) => v.title).join(' | ')}`);
  });
  // 对照：同样的字样作为**代码**出现时，两道闸都认得出（上面几条不是因为"看不见"才放行）
  const real = 'export const run = () => process.exit(1);';
  assert.ok(forgeGateOf(real).issues.some((x) => x.level === 'block' && x.code === 'process-exit'), 'forge · 真代码必须拦截');
  assert.equal(fixGateOf(real).passed, false, 'fix · 真代码必须拦截');
});

// ── ④ 取走判定本身 ───────────────────────────────────────────────────────
const noStr = (code) => stripStringLiterals(scrubComments(code));
const take = (code) => shared.findGlobalTake(noStr(code)) >= 0;

test('取走判定：globalThis / global 连三元、逻辑表达式、守卫式写法里的取走也算', () => {
  // 别名不可见时 g.fetch(url) 在准入闸没有任何规则认得 —— 这两个标识符是防直连网络的唯一防线，宁可多拦
  assert.equal(take('const g = true ? globalThis : null;'), true);
  assert.equal(take("const g = typeof globalThis !== 'undefined' ? globalThis : {};"), true);
  assert.equal(take('const g = typeof globalThis === "object" && globalThis;'), true);
  assert.equal(take('const g = globalThis ?? {};'), true);
  assert.equal(take('const g = 1 ? global : null;'), true);
  assert.equal(take('const { fetch } = globalThis;'), true, '从全局对象解构 = 把全局名取出来当值');
  assert.equal(take('const { process } = globalThis;'), true);
  assert.equal(take('export default globalThis;'), true);
  assert.equal(take('export { global };'), true);
});

test('取走判定：process 的守卫式逻辑 / 三元上下文放行（有意的取舍）', () => {
  // 同构库里到处是这种写法；process 别名能碰到、成员规则又认不出的尾部只剩 exit / kill 这类拒绝服务能力
  assert.equal(take("const P = (typeof process === 'object' && process && typeof process.platform === 'string') ? process.platform : 'posix';"), false);
  assert.equal(take("const p = typeof process === 'object' ? process : {};"), false);
  assert.equal(take('const p = process ?? null;'), false);
  assert.equal(take('const p = process || {};'), false);
  assert.equal(take("const { env } = process;\nconst [a] = process.argv;"), false, '解构 process 的成员不是取走');
  // 但明确的取走形态仍然拦
  assert.equal(take('const p = (0, process);'), true);
  assert.equal(take('const p = process;'), true);
  assert.equal(take('export default process;'), true);
  assert.equal(take('return process;'), true);
  assert.equal(take('const [, p] = [0, process];'), true);
  assert.equal(take('export const run = (f) => f(process);'), true);
  assert.equal(take('export const m = process?.["getBuiltinModule"]("node:fs");'), true, '可选链是成员访问，不是守卫');
});

test('取走判定：正常写法不算取走', () => {
  const fine = [
    'typeof globalThis !== "undefined" && typeof process !== "undefined" && typeof global !== "undefined"',
    'const a = process.env; const b = globalThis.crypto.randomUUID(); const c = global.Buffer;',
    'const { global: g, process: p } = cfg; const { depth, global, prefix } = options; const { a, process, b } = opts;',
    'const global = make(); let process = null; function global2() {} class global3 {} var a, global, b;',
    'const wrap = (global) => global.version; const mk = (process, x) => process.version + x; const single = global => 1;',
    'class A { #global = 1; get global() { return this.#global; } process(x) { return x; } global; }',
    'export function f(global = d(), process = null) { global = 2; process = 1; return 1; }',
    "export const has = 'DEBUG' in process; export const isObj = globalThis instanceof Object;",
    'export const run = (o) => o.process.pid;',
    // 模板插值里再嵌套的模板：其中再嵌套的字符串文本由 stripStringLiterals 递归剥掉（2026-12-05 修，
    // 原实现原样拷出插值、里面的文本会被当代码扫到）
    'const html = `<a>${c ? `<span class="ps-global-note bl-global open-global-persona-btn">x</span>` : ""}</a>`;',
    'const re = /process\\.exit\\s*\\(/; export const run = (s) => re.test(s);'
  ];
  fine.forEach((code) => assert.equal(take(code), false, `不应算取走：${code.slice(0, 60)}…`));
});

test('取走判定：只看代码，不看字符串 / 模板插值里的文本', () => {
  assert.equal(take('export const t = "global is undefined (process)";'), false);
  assert.equal(take('export const u = `use globalThis.fetch here`;'), false);
  assert.equal(take('export const v = `${cond ? "global" : "process"}`;'), false);
  assert.equal(shared.hitsGlobalAlias('export const t = "const g = (0, globalThis)";'), false);
  assert.equal(shared.hitsGlobalAlias('const g = (0, globalThis);'), true);
});

test('守卫式取 process → exit：取走判定放行，但 process-exit 规则仍然拦截（三道闸一致）', () => {
  // `process ?? null` / `cond ? process : x` 这类写法为了不误伤同构库，在"取走"判定里放行；
  // 但它的尾部是 exit —— 这条由 process-exit 的别名链规则兜着（2026-12-05 复核后
  // 准入闸也接入了同一条规则，不再只靠 forge / fix）。
  const code = "const p = process ?? null;\nexport const run = () => p.exit(1);";
  assert.equal(trustOf(code).ok, false, '准入闸：process-exit 必须拦截');
  for (const profile of ['generated', 'third-party']) {
    const g = forgeGateOf(code, profile);
    assert.ok(g.issues.some((x) => x.level === 'block' && x.code === 'process-exit'), `forge·${profile}：应命中 process-exit`);
  }
  assert.equal(fixGateOf(code).passed, false, 'fix：应拦截');
});

// ── ⑤ 真实代码不误伤 ─────────────────────────────────────────────────────
test('项目自带的全部扩展，拷成"第三方"逐个过准入闸：没有谁是因为「取走」判定被拒', () => {
  const SKIP = new Set(['node_modules', 'vendor', '.git']);
  const copy = (src, dst) => {
    fs.mkdirSync(dst, { recursive: true });
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
      if (SKIP.has(ent.name) || ent.name.startsWith('.')) continue;
      if (ent.isDirectory()) copy(path.join(src, ent.name), path.join(dst, ent.name));
      else if (ent.isFile() && fs.statSync(path.join(src, ent.name)).size <= 4 * 1024 * 1024) fs.copyFileSync(path.join(src, ent.name), path.join(dst, ent.name));
    }
  };
  const roots = [loader.SKILLS_DIR, loader.PLUGINS_DIR];
  let checked = 0;
  const aliasBlocked = [];
  for (const root of roots) {
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
      const dst = path.join(TMP, 'builtin-copy', `${ent.name}-x`);
      copy(path.join(root, ent.name), dst);
      let entry = 'index.js';
      for (const n of ['plugin.json', 'skill.json']) {
        const p = path.join(dst, n);
        if (!fs.existsSync(p)) continue;
        try { entry = String(JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')).entry || 'index.js'); } catch { /* ignore */ }
        break;
      }
      const r = loader.checkPluginTrust(ent.name, path.join(dst, entry), dst);
      checked += 1;
      // 内置模块本来就会因 fs / child_process / eval 等被拒（它们靠基线免检）—— 这里只看是不是**取走判定**拦的
      if (!r.ok && /取走当别名/.test(String(r.reason))) aliasBlocked.push(`${path.basename(root)}/${ent.name}`);
    }
  }
  assert.ok(checked >= 20, `应扫到全部内置扩展（实际 ${checked}）`);
  assert.deepEqual(aliasBlocked, [], '自带扩展的代码不该被「取走」判定命中');
});
