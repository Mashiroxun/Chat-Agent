// 2026-11-24 第五轮（src 核心 + 会话实时层 + mem-layered 深审）修复回归测试。
//
// 重点：plugin-loader 准入闸的 4 条 P1 绕过（data:/blob:/百分号编码说明符、
// 越界引用静默跳过、fetch 别名、bare 'ws' 落宿主 node_modules）用临时沙箱做
// 真实行为测试；mergeUsage / archive.contextAround 为纯函数行为测试；
// 其余按仓库既有约定做源码契约断言。原版备份在 data/code-backups/round5-20261124/。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ⚠️ 必须在任何模块 import 之前：config.js 的 DATA_DIR 在模块加载时固化。
const DATA_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-round5-data-'));
process.env.QQ_AGENT_DATA_DIR = DATA_TMP;

const { checkPluginTrust } = await import('../src/plugin-loader.js');
const { mergeUsage } = await import('../src/llm.js');
const { MemoryStore } = await import('../src/memory.js');
const { ArchiveReader } = await import('../plugins/mem-layered/lib/archive.js');

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-round5-plugins-'));

function makePlugin(dirName, files, entryName = 'index.js') {
  const dir = path.join(SANDBOX, dirName);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const p = path.join(dir, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  return path.join(dir, entryName);
}

// ── plugin-loader 准入闸（行为测试）─────────────────────────────────────────
test('准入闸：data: URL 动态 import 被拒绝（原闸零命中放行，实测可 PWNED）', () => {
  const entry = makePlugin('pl-data', {
    'index.js': "export async function go() { await import('data:text/javascript,ZXZpbCgpOw%3D%3D'); }"
  });
  const r = checkPluginTrust('pl-data', entry, path.dirname(entry));
  assert.equal(r.ok, false, `data: 说明符必须拒绝：${JSON.stringify(r)}`);
});

test('准入闸：百分号编码说明符被拒绝', () => {
  const entry = makePlugin('pl-pct', {
    'index.js': "export async function go() { return import('./p%2Fayload.js'); }"
  });
  const r = checkPluginTrust('pl-pct', entry, path.dirname(entry));
  assert.equal(r.ok, false, `百分号编码说明符必须拒绝：${JSON.stringify(r)}`);
});

test('准入闸：fetch 别名（const f = globalThis.fetch）被拒绝', () => {
  const entry = makePlugin('pl-fetch', {
    'index.js': "const f = globalThis.fetch;\nexport function go(u) { return f(u); }"
  });
  const r = checkPluginTrust('pl-fetch', entry, path.dirname(entry));
  assert.equal(r.ok, false, `fetch 别名必须拒绝：${JSON.stringify(r)}`);
});

test('准入闸：bare specifier ws 被拒绝（运行时会落宿主 node_modules 拿裸 TCP）', () => {
  const entry = makePlugin('pl-ws', {
    'index.js': "import WebSocket from 'ws';\nexport const w = WebSocket;"
  });
  const r = checkPluginTrust('pl-ws', entry, path.dirname(entry));
  assert.equal(r.ok, false, `import 'ws' 必须拒绝：${JSON.stringify(r)}`);
});

test('准入闸：越界相对 import 按 fail-closed 拒绝（原先静默跳过不进扫描集合）', () => {
  const entry = makePlugin('pl-out', {
    'index.js': "import '../payload.js';\nexport function go() { return 1; }"
  });
  // 伴生 payload.js 故意放在 moduleDir 之外（plugins 根，无清单）
  fs.writeFileSync(path.join(SANDBOX, 'payload.js'), "import { execSync } from 'child_process';\nexport const p = execSync;");
  const r = checkPluginTrust('pl-out', entry, path.dirname(entry));
  assert.equal(r.ok, false, `越界引用必须 fail-closed：${JSON.stringify(r)}`);
});

test('准入闸：正常插件不误伤（回归护栏）', () => {
  const entry = makePlugin('pl-ok', {
    'index.js': "import { hi } from './helper.js';\nexport const msg = hi();",
    'helper.js': "export const hi = () => 'ok';"
  });
  const r = checkPluginTrust('pl-ok', entry, path.dirname(entry));
  assert.equal(r.ok, true, `正常插件不得误伤：${JSON.stringify(r)}`);
});

// ── llm.js ──────────────────────────────────────────────────────────────────
test('mergeUsage：三种缓存字段形态归一 + total 缺失按 prompt+completion 回填', () => {
  const m1 = mergeUsage(
    { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 80 },
    { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 }
  );
  assert.equal(m1.prompt_tokens, 150);
  assert.equal(m1.total_tokens, 165, 'a 侧 total 缺失必须回填 110，不再是 0+55');
  assert.equal(m1.prompt_tokens_details.cached_tokens, 80);

  const m2 = mergeUsage(
    { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    { prompt_tokens: 50, completion_tokens: 5, cached_tokens: 20 }
  );
  assert.equal(m2.prompt_tokens_details.cached_tokens, 20, '顶层 cached_tokens 也要认');
  assert.equal(m2.total_tokens, 165);

  const m3 = mergeUsage(
    { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 30 } },
    { prompt_tokens: 50, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 12 } }
  );
  assert.equal(m3.prompt_tokens_details.cached_tokens, 42, '原有口径不变');
});

test('llm 契约：402/URL 解析错误不可重试 + 专用路由切走时清 poolAccountId', () => {
  const src = read('src/llm.js');
  assert.match(src, /HTTP\\s\*\(401\|400\|402\|403/, '402 进早退清单（含 quota 的报错体不再被误判可重试）');
  assert.match(src, /Invalid URL\|Failed to parse URL/, 'baseUrl 非法不重试');
  const forced = src.slice(src.indexOf('if (route.forced) {'), src.indexOf('if (route.forced) {') + 300);
  assert.match(forced, /poolAccountId = '';/, 'route.forced 切走端点时必须清 poolAccountId');
});

// ── memory.js remove 全删分支（行为测试）────────────────────────────────────
test('memory_remove：userId/target 都不传时删全部印象（工具描述承诺的能力）', () => {
  const store = new MemoryStore();
  const ck = 'group:qa5';
  store.editMemberImpression(ck, { userId: '10001', name: '阿甲', impressions: [{ content: '爱发电', at: 1 }] });
  store.editMemberImpression(ck, { userId: '10002', name: '阿乙', impressions: [{ content: '爱抬杠', at: 2 }] });
  const r = store.remove(ck, 'memberImpression', {});
  // 2026-11-29：remove 改为返回 {ok, removed, error}（写盘失败时如实告知）
  assert.equal(r.removed, true, '全删必须返回 removed=true');
  assert.equal(r.ok, true, '正常路径 ok=true');
  assert.deepEqual(store.members(ck), [], '全部成员印象被清空');
});

// ── mem-layered archive（行为测试）──────────────────────────────────────────
test('archive contextAround：长前置消息烧不穿预算，◄命中行必在结果里', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-round5-arch-'));
  const msgs = [];
  for (let i = 0; i < 6; i++) {
    msgs.push({ id: i + 1, ts: 1700000000000 + i * 60000, self: false, senderName: `群友${i}`, text: '长'.repeat(300) });
  }
  msgs.push({ id: 99, ts: 1700000400000, self: false, senderName: '阿甲', text: '这条是命中词所在的关键消息' });
  fs.writeFileSync(path.join(dir, 'group_888.json'), JSON.stringify({ messages: msgs }));
  const r = new ArchiveReader({ messagesDir: dir }).contextAround({ chatKey: 'group:888', anchor: '命中词' });
  assert.ok(r.ok, `contextAround 应成功：${r.error || ''}`);
  assert.ok(r.lines.some((l) => l.includes('◄命中')), `命中行必须保留：${JSON.stringify(r.lines).slice(0, 160)}`);
  assert.ok(r.lines.some((l) => l.includes('关键消息')));
});

// ── 其余源码契约 ────────────────────────────────────────────────────────────
test('zip-install：冲突递增耗尽后拒装，不再写进已存在目录', () => {
  const src = read('src/zip-install.js');
  assert.match(src, /目录名冲突过多.*拒绝安装/);
});

test('protocol-onboard：unload 失败即中止注入并带原因返回', () => {
  const src = read('src/protocol-onboard.js');
  assert.match(src, /if \(!u\?\.ok\) \{[\s\S]*?本次注入已中止/);
});

test('onebot：断线清 connectedAt（序列化约定），抖动重连回填首次上线锚', () => {
  const src = read('src/onebot.js');
  assert.match(src, /this\.firstOnlineAt = null;/, '锚在构造函数初始化');
  assert.match(src, /this\.connectedAt = this\.firstOnlineAt;/, '重连回填首次上线时刻，时长不归零');
  assert.match(src, /now - this\.disconnectedAt > 300000/, '超过 5 分钟视为新一轮在线，重新起算');
  assert.match(src, /else \{\s*this\.disconnectedAt = Date\.now\(\);\s*this\.connectedAt = null;/, '断线清空，保住 system.js:98「没连上就是 null」约定');
});

test('memory_remove：只传 content 时跨成员按内容删，不整群清空（复审回归）', () => {
  const store = new MemoryStore();
  const ck = 'group:qa5b';
  store.editMemberImpression(ck, { userId: '20001', name: '阿丙', impressions: ['爱发电', '话痨'] });
  store.editMemberImpression(ck, { userId: '20002', name: '阿丁', impressions: ['爱发电'] });
  const r = store.remove(ck, 'memberImpression', { content: '爱发电' });
  // 2026-11-29：remove 改为返回 {ok, removed, error}，以便如实告知写盘失败
  assert.equal(r.ok, true);
  assert.equal(r.removed, true);
  const ms = store.members(ck);
  assert.equal(ms.length, 1, '只删匹配内容，清空的成员才移除文件');
  const j = JSON.stringify(ms);
  assert.equal(j.includes('爱发电'), false);
  assert.ok(j.includes('话痨'), '未匹配的印象保留');
});

test('准入闸：api.fetch.bind 等合法包装不误伤（bind 锚定裸/全局 fetch）', () => {
  const entry = makePlugin('pl-bind', {
    'index.js': 'export function make(api) { const g = api.fetch.bind(api); return (u) => g(u); }'
  });
  const r = checkPluginTrust('pl-bind', entry, path.dirname(entry));
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('captcha：failAll 同时兑现已挂起的 onPass，verify() 不再永久悬挂', () => {
  const src = read('ui/app/10a-captcha.js');
  assert.match(src, /const hung = onPass;\s*\n\s*onPass = null;\s*\n\s*if \(hung\) q\.unshift\(hung\);/);
});

test('面板：配置就绪后重启列表轮询，刷新间隔重启后即生效', () => {
  const src = read('ui/app/11-init.js');
  // 2026-12-12（首启）：init() 原来连着拉两次 /api/config（cfg0 给主题/外观、cfg 给
  // state.config），合并成一次后变量名从 cfg 变成 bootCfg。这里不钉变量名，只钉
  // 「config 落进 state 之后必须紧跟着重启轮询」这个意图。
  const at = src.search(/state\.config = state\.config \|\| \w+;/);
  assert.ok(at > 0, 'init 里要有「config 落进 state.config」这一步');
  assert.match(src.slice(at, at + 400), /startListPoller\(\)/);
});
