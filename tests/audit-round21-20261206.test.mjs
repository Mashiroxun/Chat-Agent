// 第二十一轮：12-06 深度审计的复核修复回归网。2026-12-06 晚。
// 覆盖：./ 前缀绕过、ENOENT 误判超时、BOM 误判、vLoad 认 entry、
//       findGlobalTake 守卫误判、@electron/remote 子路径、api 深拷贝、密钥掩码。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findGlobalTake } from '../src/harness/danger-rules.mjs';
import { DANGEROUS_MODULE_PATTERN } from '../src/dangerous-modules.js';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

// ── 1. `./` 前缀绕过清单语义闸 ─────────────────────────────────────────────
test('清单语义检查先归一化路径，`./plugins/x/plugin.json` 不再绕过', () => {
  const src = read('src/harness/fix/checks.js');
  assert.match(src, /path\.posix\.normalize\(String\(change\?\.path/, '清单检查的 rel 必须先 normalize');
  // vScan 的集合比较同样要归一化，否则 `./x` 与 `x` 对不上
  assert.match(src, /const changed = new Set\(changes\.map\(\(c\) => path\.posix\.normalize\(/);
});

// ── 2. ENOENT / EPERM 不再被当成超时 ──────────────────────────────────────
test('加载冒烟：只有 ETIMEDOUT 才算超时，环境问题走 skip', () => {
  const src = read('src/harness/fix/checks.js');
  assert.match(src, /const timedOut = res\.error\?\.code === 'ETIMEDOUT' \|\| \(res\.status === null && !res\.error\);/);
  assert.ok(!/const timedOut = res\.error\?\.code === 'ETIMEDOUT' \|\| res\.status === null;/.test(src),
    '不得把 status===null 一律当超时');
});

// ── 3. BOM 容错 ───────────────────────────────────────────────────────────
test('清单读取容忍 UTF-8 BOM，不再把合法 entry 判成“改了入口”', () => {
  const src = read('src/harness/fix/checks.js');
  assert.match(src, /const stripBom = \(t\) => String\(t \?\? ''\)\.replace\(\/\^\\uFEFF\/, ''\);/);
  assert.match(src, /after = JSON\.parse\(stripBom\(afterText\)\)/);
  assert.match(src, /before = JSON\.parse\(stripBom\(beforeText\)\)/);
});

// ── 4. vLoad 识别 manifest.entry ──────────────────────────────────────────
test('加载冒烟按清单 entry 找入口，dist/index.js 不再被跳过', () => {
  const src = read('src/harness/fix/checks.js');
  assert.match(src, /const entryOf = \(rel\) => \{/, '须按清单解析入口');
  assert.match(src, /obj\?\.entry \|\| 'index\.js'/, '须读取 manifest.entry');
  assert.ok(!/\^plugins\\\/\[\^\/\]\+\\\/index\\\.\(js\|mjs\|cjs\)\$\/\.test\(c\.path\)/.test(src),
    '不得再写死 index.js 判断');
});

// ── 5. findGlobalTake：条件守卫 / 形参不算“取走” ───────────────────────────
test('findGlobalTake 不再把 if (process) / Boolean(process) / 形参判成取走全局', () => {
  assert.equal(findGlobalTake('if (process) { run(); }'), -1, 'if 守卫应放行');
  assert.equal(findGlobalTake('while (process) { tick(); }'), -1, 'while 守卫应放行');
  assert.equal(findGlobalTake('const ok = Boolean(process);'), -1, '布尔转换应放行');
  assert.equal(findGlobalTake('function f(process) { return 1; }'), -1, '同名形参应放行');
  // 真的取走仍然要拦
  assert.ok(findGlobalTake('const p = process;') >= 0, '赋值取走必须仍然命中');
  assert.ok(findGlobalTake('foo(process);') >= 0, '作为实参传出仍算取走');
});

// ── 6. @electron/remote 子路径 ────────────────────────────────────────────
test('@electron/remote 的 /main 与 /renderer 子路径纳入黑名单', () => {
  const re = new RegExp(`^(?:node:)?(?:${DANGEROUS_MODULE_PATTERN})$`);
  assert.ok(re.test('@electron/remote'));
  assert.ok(re.test('@electron/remote/main'), '官方入口 /main 必须命中');
  assert.ok(re.test('@electron/remote/renderer'), '/renderer 必须命中');
  assert.ok(re.test('electron/renderer'));
  assert.ok(!re.test('electronica'), '不得误伤同前缀包名');
  assert.ok(!re.test('fs-extra'), '不得误伤 fs 前缀包');
});

// ── 7. api 副本深拷贝 ─────────────────────────────────────────────────────
test('给 provider 的 api 副本深拷贝，fallbackModels 不再与主配置共享引用', () => {
  const src = read('src/llm.js');
  assert.match(src, /copy = structuredClone\(src\);/, '须深拷贝');
  assert.ok(!/return Object\.freeze\(\{ \.\.\.\(api && typeof api === 'object' \? api : \{\}\), apiKey: '' \}\);/.test(src),
    '不得保留浅冻结写法');
});

// ── 8. 密钥掩码：只认整串星号 ─────────────────────────────────────────────
test('cleanSecretValue 不再剥掉 6 星号前缀，真实令牌原样保留', () => {
  const src = read('ui/app/00-core.js');
  assert.ok(!/s\.startsWith\('\*\*\*\*\*\*'\)/.test(src), '不得再按前缀剥离');
  assert.match(src, /if \(\/\^\\\*\{6,\}\$\/\.test\(s\)\) return '';/, '整串星号仍判空（保持不变）');
});

// ── 9. 插件闸：文案里的危险示例不算真实导入 ───────────────────────────────
test('插件闸要求匹配落在代码上下文，文案里的 import 示例不再整包拒绝', () => {
  const src = read('src/plugin-loader.js');
  assert.match(src, /const hitInCode = \(re\) => \{/, '须提供"必须在代码里"的匹配');
  assert.match(src, /if \(hitInCode\(DANGEROUS_MODULE_RE\)\)/, '模块规则须走 hitInCode');
  assert.match(src, /hitInCode\(DANGER_PATTERNS\.processExit\)/, '进程终止规则须走 hitInCode');
  assert.match(src, /hitInCode\(DANGER_PATTERNS\.envRead\)/, '环境变量规则须走 hitInCode');
  // credentialRead 只匹配文件名、可能整段落在字符串里，必须保留原文匹配
  assert.match(src, /else if \(hit\(CREDENTIAL_RE\)\)/, '凭据规则须保持 hit（否则真实读取漏检）');
});
