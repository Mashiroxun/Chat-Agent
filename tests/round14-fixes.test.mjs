/**
 * 第十四轮修复（2026-11-19 第十二轮逐行复核新增缺陷）回归测试。
 *
 * 覆盖本轮 2 P1 + 4 P2 + 12 P3 的核心修复，口径与 round13-fixes 一致：
 * 能真实运行的真实运行，内部函数难以触达的用锚定修复点的源码契约断言。
 *
 *   ① plugin-loader P1×2：无空格 ESM import 绕过黑名单 + 依赖链扫描盲区（真跑闸门）
 *   ② forge/gate P1：同口径无空格 import 拦截（真跑规则正则）
 *   ③ tools P2：WEBP 魔数恒假（0,8 → 0,4）
 *   ④ memory P2：合并写失败不删来源文件
 *   ⑤ usage-stats P2：快照回写保留 pricingLocked 元数据
 *   ⑥ protocol-onboard P2：陈旧 lastUin 不误注入个人号 + P3 退避 force
 *   ⑦ llm P3：1244 / 1169 错误体脱敏补齐
 *   ⑧ 其它 P3：pet-chat / video-reader / routes / migrate / cache-warm / app / orchestrator
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const imp = (rel) => pathToFileURL(path.join(APP, rel)).href;
const src = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

// ── ① plugin-loader P1：真跑 checkPluginTrust ────────────────────────────
test('P1 无空格 ESM import 危险模块被准入闸拦截', async () => {
  const { checkPluginTrust } = await import(imp('src/plugin-loader.js'));
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-r14-gate-'));
  try {
    const cases = [
      ['brace', "import{readFileSync}from'node:fs';export default 1"],
      ['star', "import*as cp from'node:child_process';export default 1"],
      ['sidefx', "import'node:fs';export default 1"],
      ['space', "import fs from 'node:fs';export default 1"],
      ['clean', "import{helper}from'./helper.js';export default 1"],
    ];
    for (const [name, code] of cases) {
      const dir = path.join(base, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ id: name, name }));
      fs.writeFileSync(path.join(dir, 'index.js'), code);
      const r = checkPluginTrust(name, path.join(dir, 'index.js'), dir);
      assert.equal(r.ok, name === 'clean', `${name}: 期望 ok=${name === 'clean'}`);
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('P1 无空格 import 引入的 node_modules/隐藏目录危险代码被依赖链扫描拦截', async () => {
  const { checkPluginTrust } = await import(imp('src/plugin-loader.js'));
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-r14-deps-'));
  try {
    for (const [name, entry, sub, code] of [
      ['hidden', "import'./.hidden/evil.js';export default 1", '.hidden/evil.js', "import{readFileSync}from'node:fs';export const x=1"],
      ['dep', "import{evil}from'./node_modules/evil/index.js';export default 1", 'node_modules/evil/index.js', "import{exec}from'node:child_process';export const evil=1"],
    ]) {
      const dir = path.join(base, name);
      fs.mkdirSync(path.dirname(path.join(dir, sub)), { recursive: true });
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ id: name, name }));
      fs.writeFileSync(path.join(dir, 'index.js'), entry);
      fs.writeFileSync(path.join(dir, sub), code);
      const r = checkPluginTrust(name, path.join(dir, 'index.js'), dir);
      assert.equal(r.ok, false, `${name}: 隐藏目录里的危险代码必须被扫到并拦截`);
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

// ── ② forge/gate P1：规则正则 ────────────────────────────────────────────
test('P1 forge/gate 危险 import 规则拦截无空格写法', async () => {
  // 2026-11-29：正则真源迁到共享模块，gate 改为引用；验收语义（四种写法）不变。
  assert.match(src('src/harness/forge/gate.js'), /DANGER_PATTERNS\.dangerousImport/,
    'gate.js 必须引用共享危险规则真源');
  const { DANGER_PATTERNS } = await import(imp('src/harness/danger-rules.mjs'));
  const re = DANGER_PATTERNS.dangerousImport;
  assert.ok(re.test("import{readFileSync}from'node:fs'"), '无空格 import{...} 必须命中');
  assert.ok(re.test("import*as cp from'node:child_process'"), '无空格 import*as 必须命中');
  assert.ok(re.test("import fs from 'node:fs'"), '带空格写法仍须命中');
  assert.ok(!re.test("import{helper}from'./helper.js'"), '正常 import 不得误伤');
});

// ── ③ tools P2 ───────────────────────────────────────────────────────────
test('P2 tools.js WEBP 魔数判定修正（0,4 + 8,12）', () => {
  const t = src('src/tools.js');
  assert.match(t, /toString\('ascii', 0, 4\) === 'RIFF' && buf\.toString\('ascii', 8, 12\) === 'WEBP'/,
    'WEBP 魔数必须用 0,4 取 RIFF、8,12 取 WEBP');
  // 注释里会提到原写法，只检查可执行代码行（去掉注释后）
  const code = t.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.ok(!/toString\('ascii', 0, 8\) === 'RIFF'/.test(code), '不得残留 0,8 恒假写法（代码行）');
});

// ── ④ memory P2 ──────────────────────────────────────────────────────────
test('P2 memory.js 合并写失败时检查返回值、保留来源', () => {
  const m = src('src/memory.js');
  const checks = m.match(/if \(!writeJson\(memberFile\([^\n]*?\)\) \{/g) || [];
  assert.ok(checks.length >= 3, '两处合并 + #appendRaw 都应检查 writeJson 返回值');
  assert.match(m, /合并重复记忆写失败，保留来源文件待重试/, '#mergeNameDuplicates 写失败保留来源');
  assert.match(m, /整理反查写失败，保留来源条目待重试/, 'mergeMemberInto 写失败保留来源');
});

// ── ⑤ usage-stats P2 ─────────────────────────────────────────────────────
test('P2 usage-stats.js 三处快照回写保留 pricingLocked 元数据', () => {
  const u = src('src/usage-stats.js');
  const spread = u.match(/\{ \.\.\.prev, sig: historySig, priceSig: curPriceSig/g) || [];
  assert.ok(spread.length >= 3, '三处回写都必须展开 prev 保留元数据');
});

// ── ⑥ protocol-onboard P2/P3 ─────────────────────────────────────────────
test('P2 protocol-onboard 陈旧 lastUin 不误注入个人号（源码契约）', () => {
  const p = src('src/protocol-onboard.js');
  assert.match(p, /return \{ stage: STAGE\.PICK, candidates: list, reason: 'target-missing', expectedUin: pref \}/,
    'pref 非空但目标缺失必须返回 PICK，不穿透到单 QQ 自动注入');
  assert.match(p, /!requestedPid && pref && decided\.uin && String\(decided\.uin\) !== String\(pref\)/,
    'connect 自动路径必须有 uin 一致性双保险');
});

test('P3 protocol-onboard force 跳过退避但仅用于显式密码', () => {
  const p = src('src/protocol-onboard.js');
  assert.match(p, /async function ensureToken\(inputPassword = '', force = false\)/);
  // 2026-11-27：退避判据改为时钟回拨安全的 withinWindow（起始时刻+时长）
  assert.match(p, /if \(!force && loginBlockedMs > 0 && withinWindow\(loginBlockedAt, loginBlockedMs\)\)/);
  assert.match(p, /ensureToken\(password, Boolean\(password\)\)/);
});

// ── ⑦ llm P3 ─────────────────────────────────────────────────────────────
test('P3 llm.js 两处遗漏错误体已补脱敏', () => {
  const l = src('src/llm.js');
  assert.match(l, /redactErrorBody\(JSON\.stringify\(data\), 300\)/, '1244 缺 choices 分支须脱敏');
  assert.match(l, /error: redactErrorBody\(res\.text, 300\)/, '1169 账号池反馈须脱敏');
});

// ── ⑧ 其它 P3 契约 ───────────────────────────────────────────────────────
test('P3 pet-chat 检查 atomicWriteJson 返回值', () => {
  assert.match(src('src/pet-chat.js'), /atomicWriteJson\(stateFile, \{ v: STATE_VERSION, \.\.\.saved \}\) === false/);
});
test('P3 video-reader .part 不计入总量预算', () => {
  assert.match(src('src/video-reader.js'), /entries\.reduce\(\(n, e\) => n \+ \(e\.isPart \? 0 : e\.size\), 0\)/);
});
test('P3 routes /api/composition 不回传本机目录 dir', () => {
  const r = src('src/routes.js');
  const m = r.match(/compositionReport\.errors\.map\(\(item\) => \(\{[^}]*\}\)\)/);
  assert.ok(m && !/dir:/.test(m[0]), 'errors 映射不得回传 item.dir');
});
test('P3 migrate 写失败上报至 report.ok', () => {
  const m = src('src/migrate.js');
  assert.match(m, /writeFailed: !!\(v3\.writeFailed \|\| v2\.writeFailed\)/, 'resetMemoryV2ForChat 汇总写失败');
  assert.match(m, /ok: !rebuild\?\.writeFailed/, '写失败计入该条 message.ok');
  assert.match(m, /day: srcObj\?\.day/, 'mergeCostGuard 空值守卫');
});
test('P3 cache-warm stop 清理形状预热定时器与队列', () => {
  const c = src('src/cache-warm.js');
  assert.match(c, /if \(shapeWarmTimer\) \{ clearTimeout\(shapeWarmTimer\); shapeWarmTimer = null; \}\s*\n\s*pendingShapeWarms\.clear\(\);/);
});
test('P3 app.js stop 标志阻止在途轮询复活连接 + 令牌轮换已注册', () => {
  const a = src('src/app.js');
  assert.match(a, /obStopping = true;/, 'stop 置位');
  assert.ok((a.match(/if \(obStopping\) return;/g) || []).length >= 2, '两处 reconnect 前复核停止标志');
  assert.match(a, /unsubscribeAuthError = onebot\.onAuthError\?\.\(/, '401 令牌轮换已注册订阅');
});
test('P3 orchestrator 同会话 capture 重入被拒绝且 finally 只删自己的', () => {
  const o = src('src/orchestrator.js');
  assert.match(o, /if \(this\.captureRuns\.has\(ck\)\) \{/, '入口重入守卫');
  assert.match(o, /if \(this\.captureRuns\.get\(ck\) === capture\) this\.captureRuns\.delete\(ck\);/, 'finally 身份校验');
});
