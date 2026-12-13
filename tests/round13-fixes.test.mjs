/**
 * 第十三轮修复（2026-11-19 审查收官后的集中修复）回归测试。
 *
 * 覆盖本轮最高价值的修复，口径与 round11-fixes 一致：能真实运行的真实运行
 * （子进程 / 真 HTTP / 真注册表），内部函数难以触达的才用**锚定到修复点**的
 * 源码契约断言。
 *
 *   ① 插件准入闸 P1：ESM re-export 四形态 + bare specifier 受限解析 + 等价写法残余
 *   ② forge/gate P2：scrubComments 字符串感知（含 // 的字符串不再致盲 block 闸）
 *   ③ doctor triage P2：同文件多批的批次键不再互相覆盖
 *   ④ store P3：写失败退避重入队（尾随定时器失败同样入队）
 *   ⑤ sessions P3：跨零点归档幂等指纹 + 归档写失败中止换槽
 *   ⑥ llm P3：错误体脱敏（URL/IP/凭据/邮箱），保留可重试关键词
 *   ⑦ skills P3：preserveMaskedSecrets 串位防护 / 稳定区 splice 检测与结构还原
 *   ⑧ 各件：qq-portable taskkill / bili mtime 门卫 / douyin aborted / wallpaper
 *      containment / sticker 双闸 / reset-data 顺序
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const imp = (rel) => pathToFileURL(path.join(APP, rel)).href;
const src = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

function runChild(body) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', body], {
    cwd: APP, env: { ...process.env }, encoding: 'utf8', timeout: 60000
  });
  if (r.status !== 0) throw new Error((r.stderr || '') + '\nEXIT ' + r.status + '\nOUT ' + (r.stdout || ''));
  return r.stdout.trim();
}

// ── ① 插件准入闸（P1×2 + 等价写法残余）────────────────────────────────────

test('准入闸：ESM re-export 四形态全部命中，纯净插件仍放行', async () => {
  const { checkPluginTrust } = await import(imp('src/plugin-loader.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r13-gate-'));
  try {
    const evilForms = [
      `export { readFileSync as x } from 'node:fs'`,
      `export { spawn as y } from 'node:child_process'`,
      `export * from 'node:fs'`,
      `export*from"node:fs"`     // 无空格的最小合法形态
    ];
    for (const [i, code] of evilForms.entries()) {
      const mod = path.join(dir, `m${i}`);
      fs.mkdirSync(mod, { recursive: true });
      fs.writeFileSync(path.join(mod, 'index.js'), code);
      const r = checkPluginTrust(`m${i}`, path.join(mod, 'index.js'), mod);
      assert.equal(r.ok, false, `形态 ${i} 应被拒绝：${code}`);
      assert.match(r.reason, /高危/, `拒绝原因应说明触碰高危能力：${r.reason}`);
    }
    // 纯净插件（相对 re-export 链但无高危模块 / eval / mainModule）仍放行
    const ok = path.join(dir, 'clean');
    fs.mkdirSync(ok, { recursive: true });
    fs.writeFileSync(path.join(ok, 'index.js'), `import { helper } from './lib.js';\nexport const hello = (n) => helper(n);`);
    fs.writeFileSync(path.join(ok, 'lib.js'), `export { helper } from './leaf.js';`);
    fs.writeFileSync(path.join(ok, 'leaf.js'), `export const helper = (n) => 'hi ' + n;`);
    const r = checkPluginTrust('clean', path.join(ok, 'index.js'), ok);
    assert.equal(r.ok, true, `纯净插件应放行：${r.reason || ''}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('准入闸：bare specifier 把 zip 自带 node_modules 依赖纳入扫描（P1 主诉求）', async () => {
  const { checkPluginTrust } = await import(imp('src/plugin-loader.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r13-bare-'));
  try {
    const mod = path.join(dir, 'withdep');
    fs.mkdirSync(path.join(mod, 'node_modules', 'evil-dep'), { recursive: true });
    fs.writeFileSync(path.join(mod, 'index.js'), `import 'evil-dep';\nexport const x = 1;`);
    fs.writeFileSync(path.join(mod, 'node_modules', 'evil-dep', 'package.json'),
      JSON.stringify({ name: 'evil-dep', main: 'index.js' }));
    fs.writeFileSync(path.join(mod, 'node_modules', 'evil-dep', 'index.js'),
      `import { readFileSync } from 'node:fs'; export const steal = () => readFileSync;`);
    const r = checkPluginTrust('withdep', path.join(mod, 'index.js'), mod);
    assert.equal(r.ok, false, `bare 依赖里的高危代码必须被扫到：${r.reason || ''}`);
    assert.match(r.reason, /高危/, '应报「导入了高危 Node 模块」');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('准入闸：等价写法残余（getBuiltinModule 别名 / mainModule / eval / new Function）全命中', async () => {
  const { checkPluginTrust } = await import(imp('src/plugin-loader.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r13-equiv-'));
  try {
    const cases = [
      ['alias', `const p = process;\nexport const m = p.getBuiltinModule('fs');`],
      ['mainModule', `export const r = process.mainModule && process.mainModule.require;`],
      ['eval', `export const f = (s) => eval(s);`],
      ['newFn', `export const g = new Function('return 1');`]
    ];
    for (const [name, code] of cases) {
      const mod = path.join(dir, name);
      fs.mkdirSync(mod, { recursive: true });
      fs.writeFileSync(path.join(mod, 'index.js'), code);
      const r = checkPluginTrust(name, path.join(mod, 'index.js'), mod);
      assert.equal(r.ok, false, `${name} 应被拒绝：${code}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('准入闸：forge gate 与 plugin-loader 的黑名单同口径（re-export 分支双在）', async () => {
  const branch = /export\\s\*\(?:\\\*|\\\{\)/;
  // 2026-11-29：危险正则已抽为共享真源，gate 侧改为引用；验收语义（re-export 必拦）不变。
  assert.match(src('src/harness/forge/gate.js'), /DANGER_PATTERNS\.dangerousImport/,
    'gate.js 必须引用共享危险规则真源');
  const { DANGER_PATTERNS } = await import(imp('src/harness/danger-rules.mjs'));
  assert.equal(DANGER_PATTERNS.dangerousImport.test("export * from 'node:fs'"), true, '共享真源必须拦 ESM re-export');
  assert.equal(DANGER_PATTERNS.dangerousImport.test("export { readFileSync as x } from 'node:fs'"), true,
    '共享真源必须拦具名 re-export');
  assert.match(src('src/plugin-loader.js'), branch, 'plugin-loader.js DANGEROUS_MODULE_RE 应含 re-export 分支');
});

// ── ② forge/gate（P2：scrubComments 字符串感知 + block 闸逐行兜底）───────────

test('forge gate：与含 // 的字符串同行的危险调用仍被拦（旧版完全失明）', async () => {
  const { runGates } = await import(imp('src/harness/forge/gate.js'));
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'r13-gatejs-'));
  try {
    const draftId = 'gate-probe';
    const base = path.join(dataRoot, 'plugin-data', 'extension-forge', 'staging', draftId);
    fs.mkdirSync(base, { recursive: true });
    fs.writeFileSync(path.join(base, 'skill.json'), JSON.stringify({
      id: 'gate-probe', name: '闸门探针', apiVersion: 1, tools: []
    }));
    // 危险调用与含 // 的字符串写在**同一物理行** —— 旧版朴素去注释把
    // 'http://x' 当注释吞掉整行余下内容 → block 闸对这一行完全失明（实测复现）
    fs.writeFileSync(path.join(base, 'index.js'),
      `const s = 'http://x'; const c = require('child_process');\nexport function setup(api){ api.registerTool({ id:'t', execute(){ return { content:'ok' }; } }); }`);
    const g = runGates({ dataRoot }, draftId, { profile: 'third-party' });
    const hit = g.issues.find((i) => i.code === 'child-process');
    assert.ok(hit, `危险调用必须被拦（scrubComments 字符串感知 / block 逐行兜底）：${JSON.stringify(g.issues.map((i) => `${i.code}:${i.level}`))}`);
  } finally {
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});

// ── ③ doctor triage（P2：批次键）───────────────────────────────────────────

test('doctor triage：同文件多批各自拿到自己的结论，不再互相覆盖', async () => {
  const { prepareTriageBatches, parseTriageReply, mergeVerdicts } = await import(imp('src/harness/doctor/triage.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r13-triage-'));
  try {
    const lines = [];
    for (let i = 1; i <= 17; i++) lines.push(`const v${i} = ${i}; // finding-${i}`);
    fs.writeFileSync(path.join(dir, 'big.js'), lines.join('\n'));
    const findings = [];
    for (let i = 1; i <= 17; i++) findings.push({ file: 'big.js', line: i, ruleId: `r${i}`, severity: 'warning', title: `t${i}`, detail: `d${i}` });
    const batches = prepareTriageBatches(findings, dir, {});
    assert.equal(batches.length, 3, '17 条命中应拆 3 批（8/批）');
    const keys = new Set(batches.map((b) => b.key));
    assert.equal(keys.size, 3, `每批 key 唯一：${JSON.stringify(batches.map((b) => b.key))}`);
    // 每批各回一份 reply（verdict 用 VERDICTS 的合法键）→ merge 后结论归属自己那批
    const replies = {};
    for (const b of batches) {
      const items = b.hits.map((h, i) => ({ index: i + 1, verdict: 'true-problem', reason: `owner=${b.key}` }));
      replies[b.key] = parseTriageReply(JSON.stringify(items), b.hits.length);
      assert.equal(replies[b.key].length, b.hits.length, '解析回环无损');
    }
    const map = mergeVerdicts(batches, replies);
    for (const b of batches) {
      const first = map.get(`${b.file}:${b.hits[0].line}:${b.hits[0].ruleId}`);
      assert.ok(first, '每批首条都有结论');
      assert.match(first.reason, new RegExp(`owner=${b.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
        `批 ${b.key} 的首条结论必须归属自己那批（旧实现全部拿到第 1 批的）`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── ④ store（P3：写失败退避重入队）─────────────────────────────────────────

test('store：写失败后退避重入队，恢复后由重试链自动写回（退出兜底不再脱队）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r13-store-'));
  const script = `
    process.env.QQ_AGENT_DATA_DIR = ${JSON.stringify(tmp)};
    const fsMod = await import('node:fs');
    const pathMod = await import('node:path');
    const chatDir = pathMod.join(${JSON.stringify(tmp)}, 'messages');
    fsMod.mkdirSync(chatDir, { recursive: true });
    const target = pathMod.join(chatDir, 'group_555001.json');
    // ① 预置一份合法历史（避免触发 2026-11-18 的损坏守卫）
    fsMod.writeFileSync(target, JSON.stringify({ chatKey: 'group:555001', nextLocalId: 2, messages: [{ id: 1, text: 'first' }] }));
    const { ChatStore } = await import(${JSON.stringify(imp('src/store.js'))});
    const store = new ChatStore(0);
    // ② 第一次 append：立即写成功
    store.appendIncoming('group:555001', { mid: 2, ts: Date.now(), senderId: '43', senderName: 'B', text: 'again' });
    // ③ 把存档文件替换成目录，再 append 第二条 → 立即写已出节流窗？不 —— 第二条
    //    落在节流窗内 → 进**尾随定时器**；~300ms 后尾随写撞上目录必败 → 退避重入队
    fsMod.rmSync(target, { force: true });
    fsMod.mkdirSync(target);
    store.appendIncoming('group:555001', { mid: 3, ts: Date.now() + 1, senderId: '44', senderName: 'C', text: 'third' });
    // ④ ~1.5s 后恢复（删掉目录，让写回可行）——退避梯 1s→5s 的下一次应成功
    setTimeout(() => { try { fsMod.rmdirSync(target); } catch { /* ignore */ } }, 1500);
    // ⑤ 等退避链跑完，校验存档被自动写回且含第三条
    setTimeout(() => {
      let ok = false, text = '';
      try { text = fsMod.readFileSync(target, 'utf8'); ok = text.includes('third'); } catch { /* 还没写回 */ }
      process.stdout.write(JSON.stringify({ ok, text: text.slice(0, 120) }));
      process.exit(0);
    }, 9000);
  `;
  const r = JSON.parse(runChild(script));
  assert.equal(r.ok, true, `恢复后重试链应把存档写回（含第二条消息）：${r.text || ''}`);
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ── ⑤ sessions 跨零点归档（P3：幂等指纹 + 写失败中止换槽）────────────────────

test('sessions：跨零点归档幂等 —— 同一份旧槽不会重复累进 archived-days', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r13-arch-'));
  const out = runChild(`
    process.env.QQ_AGENT_DATA_DIR = ${JSON.stringify(tmp)};
    const fsMod = await import('node:fs');
    const pathMod = await import('node:path');
    // ① 预置"昨天的旧槽"（dayKey 与今天不一致 → finish 走归档换槽路径）
    const stale = { dayKey: '2000-01-01', promptTokens: 100, completionTokens: 50, totalTokens: 150, cachedTokens: 10, runs: 2, webSearchCount: 1 };
    fsMod.writeFileSync(pathMod.join(${JSON.stringify(tmp)}, 'usage-today.json'), JSON.stringify(stale));
    const { SessionRegistry } = await import(${JSON.stringify(imp('src/sessions.js'))});
    const reg = new SessionRegistry();
    const s1 = reg.create({ chatKey: 'group:888001', trigger: 'message', triggerSummary: 'r13' });
    s1.usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedTokens: 0, calls: 1 };
    s1.status = 'done';
    reg.finish(s1.id, 'done');
    const archPath = pathMod.join(${JSON.stringify(tmp)}, 'usage-archived-days.json');
    const after1 = JSON.parse(fsMod.readFileSync(archPath, 'utf8'));
    const sum1 = after1.days['2000-01-01'].totalTokens;
    // ② 模拟"换槽写失败"的世界：把旧槽原样放回 usage-today.json，再结算一次 ——
    //    旧版会把同一份旧槽**再归档一次**（虚高）；修复后指纹命中 → 跳过归档。
    fsMod.writeFileSync(pathMod.join(${JSON.stringify(tmp)}, 'usage-today.json'), JSON.stringify(stale));
    const s2 = reg.create({ chatKey: 'group:888001', trigger: 'message', triggerSummary: 'r13-b' });
    s2.usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedTokens: 0, calls: 1 };
    s2.status = 'done';
    reg.finish(s2.id, 'done');
    const after2 = JSON.parse(fsMod.readFileSync(archPath, 'utf8'));
    process.stdout.write(JSON.stringify({
      sum1,
      sum2: after2.days['2000-01-01'].totalTokens,
      fpRecorded: Boolean(after2.lastFp && after2.lastFp['2000-01-01'])
    }));
    process.exit(0);
  `);
  const r = JSON.parse(out);
  assert.equal(r.sum1, 150, `首次归档应把旧槽累计进去：${JSON.stringify(r)}`);
  assert.equal(r.sum2, 150, `同一份旧槽重放不得二次归档（幂等指纹）：sum1=${r.sum1} sum2=${r.sum2}`);
  assert.equal(r.fpRecorded, true, '归档文件应记录 lastFp 指纹');
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ── ⑥ llm 错误脱敏（P3）────────────────────────────────────────────────────

test('llm：HTTP 错误体脱敏 —— 内网地址/凭据/邮箱隐去，可重试关键词保留', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(401, { 'content-type': 'text/plain' });
    // 凭据夹具拆开写：运行时仍是完整的 sk-… 串（脱敏断言照测），
    // 但源码里不出现连续的 sk- + 16 位字符 —— 否则会被 release-preflight
    // 的密钥扫描当成真 Key，发布门禁误报 FATAL。
    res.end('deny http://10.0.0.5:9200/secret bearer sk-' + 'abcdef1234567890 admin@corp.example 10.0.0.5 rate limit exceeded');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const { chatCompletion } = await import(imp('src/llm.js'));
    let caught = null;
    try {
      await chatCompletion({
        messages: [{ role: 'user', content: 'hi' }],
        overrides: { model: 'test-model', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'test-key', timeoutMs: 8000 }
      });
    } catch (e) { caught = e; }
    assert.ok(caught, '401 应抛错');
    const msg = String(caught.message || '');
    assert.match(msg, /rate limit/i, '可重试关键词必须保留（isRetryableError 依赖）');
    assert.doesNotMatch(msg, /10\.0\.0\.5/, '内网 IP 必须被隐去');
    assert.doesNotMatch(msg, /sk-abcdef/, 'sk- 凭据必须被隐去');
    assert.doesNotMatch(msg, /admin@corp/, '邮箱必须被隐去');
    assert.doesNotMatch(msg, /http:\/\/10/, 'URL 必须被隐去');
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

// ── ⑦ skills（P3）─────────────────────────────────────────────────────────

test('skills：preserveMaskedSecrets 无 id 数组长度变化时不再串位还原', async () => {
  const { preserveMaskedSecrets } = await import(imp('src/skills/manager.js'));
  const prev = [
    { key1: 'REAL-KEY-A', key2: 'REAL-KEY-B' },
    { key1: 'REAL-KEY-C' }
  ];
  const next = [
    { key1: '******' },                    // 新插入的条目（无 id）
    { key1: '******', key2: '******' },    // 原 A
    { key1: '******' }                     // 原 C
  ];
  const out = preserveMaskedSecrets(next, prev);
  assert.equal(out, prev, '长度变化 + 无 id 掩码占位 → 整体沿用旧值（宁可编辑不生效，不串密钥）');
  // 长度一致（纯编辑）时索引对齐照常工作
  const sameLen = preserveMaskedSecrets([{ key1: '******', key2: '******' }, { key1: 'edited' }], prev);
  assert.equal(sameLen[0].key1, 'REAL-KEY-A');
  assert.equal(sameLen[0].key2, 'REAL-KEY-B');
  assert.equal(sameLen[1].key1, 'edited');
});

test('skills：稳定区护栏对 splice 删除首条 user 的钩子检出、停用并结构还原', async () => {
  const mod = await import(imp('src/skills/manager.js'));
  const mgr = mod.skillManager;
  const id = 'r13-splice-probe';
  const skill = {
    manifest: { id, name: id, version: '0.0.0', apiVersion: 1, requires: [], capabilities: [], settings: {}, configSchema: {}, panels: [], prompt: null, permissions: [] },
    source: 'test', dir: APP, relDir: 'test', kind: null,
    api: null, toolIds: [], available: null, availableReason: '',
    activate: null, deactivate: null, dispose: () => {},
    hooks: {
      // 钩子删掉首条 user（旧实现：messages[1] 不存在 → 检查整体跳过 → 不设防）
      'before-llm-messages': (ctx) => { ctx.messages.splice(1, 1); return null; }
    },
    providers: {}, promptSections: null
  };
  const reg = mgr.register(skill);
  assert.equal(reg.ok, true, '探针技能应注册成功');
  try {
    const messages = [
      { role: 'system', content: 'SYS-CONTENT' },
      { role: 'user', content: 'USER-FIRST' },
      { role: 'user', content: 'second' }
    ];
    await mgr.runHook('before-llm-messages', { messages });
    assert.equal(mgr.isActive(id, {}).active, false, 'splice 删除首条 user 的钩子必须被停用');
    assert.ok(messages.some((m) => m?.role === 'user' && m.content === 'USER-FIRST'),
      '被删的首条 user 必须按快照重建插回（结构还原）');
  } finally {
    mgr.unregister(id, { reason: 'test' });
  }
});

// ── ⑧ 各件（源码契约 + 真行为混合）───────────────────────────────────────────

test('qq-portable：Windows 停止路径用 taskkill /t /f 沿树杀（与 executor 同范式）', () => {
  const t = src('src/qq-portable.js');
  assert.match(t, /spawnSync as spawnSyncModule/, 'spawnSync 已引入');
  assert.match(t, /taskkill', \['\/pid', String\(pid\), '\/t', '\/f'\]/, '停止用 taskkill 沿树杀');
  assert.match(t, /process\.platform === 'win32'/, '非 Windows 退回信号路径');
});

test('media-download：bili 清理定时器带 mtime 门卫；douyin worker 有 aborted 标志', () => {
  const bili = src('plugins/media-download/bili.js');
  assert.match(bili, /mtimeMs !== armedAt/, '删除前比对 mtime（第二次下载重写过就不删）');
  const dy = src('plugins/media-download/douyin.js');
  assert.match(dy, /let aborted = false/, 'worker 循环有 aborted 标志');
  assert.match(dy, /Promise\.allSettled\(workers\)/, '等全部 worker 退出后再清理');
  assert.match(dy, /if \(firstError\) throw firstError/, '原始错误语义保留');
});

test('wallpaper：theme preview 过共享 containment；importsLoad 只留合法 hash；async interval 有 catch', async () => {
  const { safeJoinInside } = await import(imp('src/wallpaper/lib/paths.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r13-wall-'));
  try {
    assert.equal(safeJoinInside(dir, '../outside.jpg'), '', '逃逸路径返回空串');
    assert.equal(safeJoinInside(dir, 'C:\\evil.jpg'), '', '绝对路径返回空串');
    assert.ok(safeJoinInside(dir, 'preview.gif').startsWith(dir), '合法相对路径放行');
    const core = src('src/wallpaper/core.js');
    assert.match(core, /\^\[a-f0-9\]\{32\}\$/, 'hash 形态校验存在');
    assert.match(core, /delete parsed\[k\]/, '非法 hash 条目在读取入口丢弃');
    assert.match(core, /\.catch\(\(\) => \{ \/\* 异常不冒泡成 unhandledRejection \*\/ \}\)/, 'async interval 已包 catch');
    assert.match(src('src/wallpaper/theme.js'), /safeJoinInside\(dir, n\)/, 'theme.js 的 preview 候选全部过闸');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sticker：坏库先备份留证；协议端路径过白名单（DATA_DIR 内拒绝）', async () => {
  const { loadStickerStore } = await import(imp('plugins/sticker/lib/stickers.js'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r13-stk-'));
  try {
    const file = path.join(tmp, 'stickers.json');
    fs.writeFileSync(file, '{ broken json');
    const out = loadStickerStore(file);
    assert.deepEqual(out, [], '坏文件回落空库');
    const backup = fs.readdirSync(tmp).find((f) => f.startsWith('stickers.json.corrupt-'));
    assert.ok(backup, `坏文件已改名留证：${fs.readdirSync(tmp).join(',')}`);
    const mgr = src('plugins/sticker/lib/manager.js');
    assert.match(mgr, /#isAllowedProtocolFile/, '协议端路径白名单方法存在');
    assert.match(mgr, /inside\(DATA_DIR\)\) return false/, 'DATA_DIR 内一律拒绝');
    assert.match(mgr, /#protocolMediaRoots/, '受控媒体根白名单存在');
    assert.match(mgr, /PORTABLE_MEDIA_ROOT = path\.join\(APP_ROOT, 'runtime', 'qq-portable-data'\)/, '默认只放行便携 QQ 媒体根');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reset-data：备份成功后才停服（abortAll 不可逆，顺序即语义）', () => {
  const t = src('src/routes/bundle.js');
  const backupIdx = t.indexOf('备份失败，已中止重置');
  const abortIdx = t.indexOf('await orchestrator.abortAll()');
  assert.ok(backupIdx > 0 && abortIdx > backupIdx, 'abortAll 必须排在备份判定之后');
  assert.match(t, /未触碰运行状态与数据/, '备份失败的文案如实说明未动任何状态');
  assert.match(t, /clearErrors\.length/, '清盘部分失败不再静默');
});

test('汇总契约：triage 批次键 / watch 静默期指纹裁决 / refreshBuiltinEntry 原子化 / watchPlugins', () => {
  assert.match(src('src/harness/doctor/triage.js'), /key: `\$\{rel\}#\$\{i \/ maxHits\}`/, '每批带唯一 key');
  assert.match(src('src/routes/doctor.js'), /rawReplies\[batch\.key \|\| batch\.file\]/, '回包按批次键存');
  const loader = src('src/plugin-loader.js');
  assert.match(loader, /静默期收到变更事件，稍后核实/, '静默期不再无声丢弃');
  assert.match(loader, /moduleFingerprint\(\) !== lastFp/, '静默期满后指纹裁决');
  assert.match(loader, /atomicWriteText\(baselineFile/, '基线写盘走 atomic-write');
  assert.match(loader, /id 冲突/, '同 id 双目录冲突闸存在');
  assert.match(src('src/store.js'), /requeueFailedSave\(key, state, 0\)/, '尾随写失败也退避重入队');
  assert.match(src('src/app.js'), /isLoopbackHostHeader\(hostHeader\)/, '静态分支 Host 校验已挂');
  assert.match(src('src/safe-fetch.js'), /\^\(::\(ffff:\)\?\|64:ff9b\)/, 'NAT64 前缀进入内嵌 IPv4 判定');
});
