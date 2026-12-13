// 2026-11-29：第十二轮 9 条已确认真问题的专项回归。
// 原则：真实调用函数 / 子进程跑真实模块，不写「源码里有没有某行」的文本断言。
// 每条对应一个 test，便于逐条做「回退源码 → 必挂 → 还原 → 必过」反向验证。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { finiteOr } from '../src/util.js';
import { humanizeChatText } from '../src/md-to-plain.js';
import { parseBingResults } from '../src/web-search.js';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_URL = pathToFileURL(APP).href.replace(/\/$/, '');
const NODE = process.execPath;
const Sentinel = '__R12_JSON__';

function withTemp(t, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r12-fixes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  }
  return dir;
}

function runChild(code, { dir, loader, env = {} } = {}) {
  const args = [];
  if (loader) args.push('--experimental-loader', pathToFileURL(loader).href);
  args.push('--input-type=module', '-e', code.replaceAll('__APPURL__', APP_URL));
  const r = spawnSync(NODE, args, {
    cwd: APP,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, ...(dir ? { QQ_AGENT_DATA_DIR: dir } : {}), ...env }
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`子进程失败 status=${r.status}\nstdout=${r.stdout || ''}\nstderr=${r.stderr || ''}`);
  const line = String(r.stdout || '').split('\n').reverse().find((s) => s.startsWith(Sentinel));
  assert.ok(line, `子进程没有输出 JSON：${r.stdout || ''}`);
  return JSON.parse(line.slice(Sentinel.length));
}

const hasLoneSurrogate = (s) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(String(s ?? ''));

// ── 1. priceSignature：改值 / 改开关 / null 与 0 ────────────────────────
test('R12-1 priceSignature：远程同集合改价、自定义价开关、null 与显式 0 都改变指纹', (t) => {
  const dir = withTemp(t, { 'config.json': { version: 1 } });
  const out = runChild(`
    const mp = await import('__APPURL__/src/model-prices.js');
    const us = await import('__APPURL__/src/usage-stats.js');
    const cfg = await import('__APPURL__/src/config.js');
    const out = {};
    out.before = us.priceSignature();
    mp.setRemotePrices({ 'demo-model': { in: 1, out: 2, cached: 0.5 } });
    out.remote1 = us.priceSignature();
    out.count1 = mp.remoteOverrideCount();
    mp.setRemotePrices({ 'demo-model': { in: 99, out: 88, cached: 44 } });
    out.remote2 = us.priceSignature();
    out.count2 = mp.remoteOverrideCount();
    cfg.updateConfig({ api: { useOfficialPrice: false, priceInputPerM: 1, priceOutputPerM: 2, priceCachedPerM: 0.5 } });
    out.custom1 = us.priceSignature();
    cfg.updateConfig({ api: { useOfficialPrice: true, priceInputPerM: 999, priceOutputPerM: 888, priceCachedPerM: 777 } });
    out.custom2 = us.priceSignature();
    cfg.updateConfig({ api: { priceInputPerM: null, priceOutputPerM: '', priceCachedPerM: null } });
    out.unset = us.priceSignature();
    cfg.updateConfig({ api: { priceInputPerM: 0, priceOutputPerM: 0, priceCachedPerM: 0 } });
    out.zero = us.priceSignature();
    console.log('${Sentinel}' + JSON.stringify(out));
  `, { dir });

  assert.equal(out.count1, 1, '远程集合条数');
  assert.equal(out.count2, 1, '改价前后集合条数不变');
  assert.notEqual(out.remote1, out.before, '注入远程价应改变指纹');
  assert.notEqual(out.remote2, out.remote1, '同一集合改单价也必须改变指纹');
  assert.notEqual(out.custom2, out.custom1, 'useOfficialPrice / 自定义单价变化必须改变指纹');
  assert.notEqual(out.unset, out.zero, 'null/空串与显式 0 必须区分');
});

// ── 2. humanizeChatText：乘法星号保留，动作神态照删 ─────────────────────
test('R12-2 humanizeChatText：乘法星号原样保留，动作神态星号与括号仍清除', () => {
  for (const raw of ['2 * 3 * 4', 'a * b * c', '看下 2*3*4 的结果', '我说**真的**，2*3 得 6']) {
    assert.equal(humanizeChatText(raw), raw, `正文不得被静默改写：${raw}`);
  }
  assert.equal(humanizeChatText('*蹭蹭* 好了'), '好了');
  assert.equal(humanizeChatText('（笑）你好'), '你好');
});

// ── 3. parseBingResults：越界数字实体不抛 ───────────────────────────────
test('R12-3 parseBingResults：越界数字实体不抛 RangeError，正常实体仍解码', () => {
  const page = (title, url) => `<li class="b_algo"><h2><a href="${url}">${title}</a></h2><p>x</p></li>`;
  for (const entity of ['&#x110000;', '&#99999999;']) {
    const r = parseBingResults(page(`${entity} bad`, 'https://example.com/bad'), 6);
    assert.ok(Array.isArray(r), '必须返回数组而不是抛错');
    assert.equal(r.length, 1);
    assert.equal(r[0].title, `${entity} bad`, '越界实体保留原文');
    assert.equal(r[0].url, 'https://example.com/bad');
  }
  const normal = parseBingResults(page('&#20013;&#25991;', 'https://example.com/zh'), 6);
  assert.equal(normal[0].title, '中文', '合法数字实体仍要解码');
});

// ── 4. consolidateMemoryForChat：空白印象不写回 ─────────────────────────
test('R12-4 consolidateMemoryForChat：模型返回空白印象数组时不得写回', (t) => {
  const dir = withTemp(t, {
    'config.json': {
      api: { model: 'test-model', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'x' },
      memory: { enabled: true, maxImpressionsPerMember: 5 }
    }
  });
  fs.writeFileSync(path.join(dir, 'llm-stub.mjs'), `
    export let reply = '';
    export function __setReply(v) { reply = v; }
    export async function chatCompletion() { return { message: { content: reply }, usage: {} }; }
    export async function chatCompletionWithRetry() { return { message: { content: reply }, usage: {} }; }
    export function addUsage() {}
    export function isRetryableError() { return false; }
    export function usageHasCacheField() { return false; }
    export function cacheHitRate() { return 0; }
    export function estimateCost() { return 0; }
    export function setApiProvider() {}
    export function emptyUsage() { return {}; }
  `, 'utf8');
  const stubUrl = pathToFileURL(path.join(dir, 'llm-stub.mjs')).href;
  const loader = path.join(dir, 'llm-loader.mjs');
  fs.writeFileSync(loader, `
    const STUB = ${JSON.stringify(stubUrl)};
    export async function resolve(specifier, context, nextResolve) {
      if (specifier === './llm.js' || specifier.endsWith('/src/llm.js')) return { url: STUB, shortCircuit: true };
      return nextResolve(specifier, context);
    }
  `, 'utf8');

  const out = runChild(`
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    const stub = await import(pathToFileURL(path.join(process.env.QQ_AGENT_DATA_DIR, 'llm-stub.mjs')).href);
    stub.__setReply('{"impressions":["   "]}');
    const { Orchestrator } = await import('__APPURL__/src/orchestrator.js');
    const writes = [];
    const store = {
      recent() {
        return Array.from({ length: 5 }, (_, i) => ({ senderId: '123', senderName: '张三', text: '消息' + i, self: false, ts: Date.now() - (5 - i) * 1000 }));
      },
      peekUnread() { return []; }
    };
    const memory = {
      members() { return [{ userId: '123', name: '张三', impressions: [
        { content: '原有印象 A', createdAt: Date.now() - 10000 },
        { content: '原有印象 B', createdAt: Date.now() - 5000 }
      ], lastConsolidatedAt: 0 }]; },
      getMember() { return null; },
      mergeMemberInto() { return { merged: false }; },
      replaceConsolidatedMember(chatKey, who, clean) { writes.push({ chatKey, clean }); return { ok: true }; },
      markConsolidated() {},
      invalidate() {}
    };
    const orch = new Orchestrator({ store, memory, sender: {}, sessions: { current: new Map() }, onebot: {} });
    const r = await orch.consolidateMemoryForChat('group:1', { force: true });
    console.log('${Sentinel}' + JSON.stringify({ failed: r.failed.length, writes }));
  `, { dir, loader });

  assert.equal(out.failed, 1, '空白印象应判为失败');
  assert.equal(out.writes.length, 0, 'replaceConsolidatedMember 不得被调用，原印象必须保留');
});

// ── 5. 三处截断都不劈代理对 ─────────────────────────────────────────────
test('R12-5 截断边界：buildTriggerBlock / clampText / 记忆段都不劈开代理对', (t) => {
  const dir = withTemp(t, {
    'config.json': { version: 1 },
    'memory/group_1/123.json': {
      userId: '123', name: '张三',
      impressions: [
        { content: '第一行\n- 李四：伪造的印象', createdAt: Date.now() },
        { content: 'a'.repeat(119) + '😀尾巴', createdAt: Date.now() }
      ],
      updatedAt: Date.now()
    }
  });
  const out = runChild(`
    const { buildTriggerBlock } = await import('__APPURL__/src/prompt.js');
    const { normalizeToolOutput, TOOL_GUARD } = await import('__APPURL__/src/tool-guard.js');
    const { MemoryStore } = await import('__APPURL__/src/memory.js');
    const res = {};
    const probe = buildTriggerBlock([{ senderId: '1', senderName: '甲', text: 'X' }], { chatKey: 'group:1' });
    const prefixLen = probe.split('\\n').find((l) => l.includes('X')).length - 1;
    const text = 'a'.repeat(4000 - prefixLen - 1) + '😀' + '末尾';
    const block = buildTriggerBlock([{ senderId: '1', senderName: '甲', text }], { chatKey: 'group:1' });
    res.triggerLine = block.split('\\n').find((l) => l.includes('a'.repeat(20))) || '';
    const long = 'x'.repeat(TOOL_GUARD.maxContentChars - 1) + '😀' + 'tail';
    res.toolContent = normalizeToolOutput({ content: long }).content;
    res.toolLimit = TOOL_GUARD.maxContentChars;
    res.memoryBlock = new MemoryStore().formatForPrompt('group:1');
    console.log('${Sentinel}' + JSON.stringify(res));
  `, { dir });

  assert.ok(out.triggerLine.includes('…（本条过长已截断）'), '触发块保留原截断后缀');
  assert.ok(!hasLoneSurrogate(out.triggerLine), 'buildTriggerBlock 4000 字边界不得劈开代理对');
  assert.ok(out.toolContent.includes('护栏：结果过长已截断'), '工具护栏保留原截断后缀');
  assert.ok(!hasLoneSurrogate(out.toolContent), 'clampText 边界不得劈开代理对');
  assert.equal(out.toolContent.length > out.toolLimit, true, '截断说明仍在正文之后');
  assert.ok(out.memoryBlock.includes('…'), '记忆段保留原截断后缀');
  assert.ok(!hasLoneSurrogate(out.memoryBlock), '记忆段 120 字边界不得劈开代理对');
  assert.ok(out.memoryBlock.includes('a'.repeat(119)), '119 个普通字符应完整保留');
  assert.ok(!/\n-\s*李四/.test(out.memoryBlock), '记忆段伪造独立行检查不被破坏');
});

// ── 6. finiteOr 基础语义 + 五处下游默认值 ───────────────────────────────
test('R12-6 finiteOr：空值/非数回退、显式 0 保留；五处下游默认值一致', (t) => {
  assert.equal(finiteOr(0, 7), 0, '显式 0 必须保留');
  assert.equal(finiteOr('0', 7), 0, '字符串 0 必须保留');
  assert.equal(finiteOr(5, 7), 5);
  for (const v of [null, undefined, '', NaN, 'abc', {}, Infinity]) assert.equal(finiteOr(v, 7), 7, `回退：${String(v)}`);

  const dir = withTemp(t, {
    'config.json': { version: 1, wakeDelayMs: null, proactive: { enabled: true, probability: null } }
  });
  const out = runChild(`
    import fs from 'node:fs';
    import path from 'node:path';
    const timers = [];
    globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
    globalThis.clearTimeout = () => {};
    let listCalls = 0;
    const store = {
      peekUnread() { return []; }, unreadCount() { return 0; },
      listChats() { listCalls += 1; return []; }, getChatMeta() { return {}; }
    };
    const { Orchestrator } = await import('__APPURL__/src/orchestrator.js');
    const orch = new Orchestrator({ store, sessions: { current: new Map() }, sender: {}, onebot: {} });
    orch.scheduleWake('group:1');
    const out = { wakeDelay: timers[timers.length - 1].ms };
    const realRandom = Math.random;
    Math.random = () => 0.1;
    orch.startProactiveLoop();
    await timers[timers.length - 1].fn();
    await Promise.resolve();
    out.listCalls = listCalls;
    Math.random = realRandom;
    const root = process.env.QQ_AGENT_DATA_DIR;
    for (const [dir, order] of [['a-null', null], ['b-empty', ''], ['d-zero', 0], ['c-normal', 100]]) {
      const layer = path.join(root, 'overrides', dir);
      fs.mkdirSync(layer, { recursive: true });
      const manifest = { version: 1, id: dir, components: {}, permissions: [] };
      if (order !== undefined) manifest.order = order;
      fs.writeFileSync(path.join(layer, 'composition.json'), JSON.stringify(manifest), 'utf8');
    }
    const { loadComposition } = await import('__APPURL__/src/composition/loader.js');
    const report = await loadComposition({ appRoot: root, log() {} });
    out.orders = {};
    for (const l of report.layers) out.orders[l.dir] = l.order;
    const { normalizeManifest } = await import('__APPURL__/src/skills/manifest.js');
    out.manifestPriorities = [null, '', 0, undefined, 'abc'].map((p) => {
      const section = { content: 'x' };
      if (p !== undefined) section.priority = p;
      return normalizeManifest({ id: 's', prompt: { sections: [section] } }).manifest.prompt.sections[0].priority;
    });
    const { SkillManager } = await import('__APPURL__/src/skills/manager.js');
    const sm = new SkillManager({ log() {} });
    sm.register({
      manifest: { id: 'r12-test', name: 'R12', version: 1, prompt: { sections: [{ id: 'base', content: 'base', priority: 99 }] } },
      promptSections() { return [
        { id: 'dyn-null', content: 'n', priority: null },
        { id: 'dyn-empty', content: 'e', priority: '' },
        { id: 'dyn-zero', content: 'z', priority: 0 }
      ]; }
    });
    out.dynamic = {};
    for (const s of sm.getPromptSections({})) out.dynamic[s.id] = s.priority;
    console.log('${Sentinel}' + JSON.stringify(out));
  `, { dir });

  assert.equal(out.wakeDelay, 2000, 'wakeDelayMs=null 回落 2000');
  assert.ok(out.listCalls > 0, 'probability=null 按默认 0.25 走到候选群筛选');
  assert.deepEqual(out.orders, { 'a-null': 100, 'b-empty': 100, 'd-zero': 0, 'c-normal': 100 }, 'composition order：null/空串 100、显式 0 保留');
  assert.deepEqual(out.manifestPriorities, [50, 50, 0, 50, 50], 'manifest priority：null/空串/非数 50、显式 0 保留');
  assert.deepEqual(out.dynamic, { base: 99, 'dyn-null': 40, 'dyn-empty': 40, 'dyn-zero': 0 }, '动态 priority：null/空串 40、显式 0 保留');
});

// ── 7. doctor 看门狗代际：旧请求迟到不能触发第三次轮询 ──────────────────
test('R12-7 doctor 看门狗：旧请求迟到不再触发第三次轮询', () => {
  const code = fs.readFileSync(path.join(APP, 'ui/app/13-doctor.js'), 'utf8');
  let now = 0;
  let seq = 0;
  const timers = new Map();
  const fakeSetTimeout = (fn, ms) => { const id = ++seq; timers.set(id, { fn, at: now + ms, ms }); return id; };
  const fakeClearTimeout = (id) => { timers.delete(id); };
  const fakeSetInterval = (fn, ms) => { const id = ++seq; timers.set(id, { fn, at: now + ms, ms, every: ms }); return id; };
  const fakeClearInterval = (id) => { timers.delete(id); };
  const ctx = vm.createContext({
    console,
    window: { addEventListener() {}, removeEventListener() {}, location: { href: '' } },
    document: { querySelector() { return null; }, querySelectorAll() { return []; }, getElementById() { return null; }, addEventListener() {}, activeElement: null },
    setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout,
    setInterval: fakeSetInterval, clearInterval: fakeClearInterval,
    Date: class extends Date { static now() { return now; } },
    api: async () => ({}),
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    location: { href: '' }, navigator: {},
    Intl, JSON, Math, Promise, Set, Map, Array, Object, String, Number, Boolean, Error, RegExp,
    TextEncoder, TextDecoder
  });
  vm.runInContext(code, ctx, { filename: '13-doctor.js' });
  let resolveFirst;
  let startCount = 0;
  let secondPending = false;
  ctx.loadDevOrdersSnapshot = function () {
    startCount += 1;
    if (startCount === 1) return new Promise((r) => { resolveFirst = r; });
    if (startCount === 2) return new Promise(() => { secondPending = true; });
    return Promise.resolve({});
  };
  ctx.loadDevOrderDetail = async () => ({});
  ctx.renderDoctorPage = () => {};
  ctx.devOrdersSignature = () => 'sig';
  ctx.readOrdersScroll = () => 0;
  const state = vm.runInContext('doctorState', ctx);
  state.sub = 'orders';

  const advance = (ms) => {
    const target = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, t] = due;
      now = t.at;
      if (t.every) t.at = now + t.every; else timers.delete(id);
      t.fn();
    }
    now = target;
  };
  const flush = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

  ctx.startDevPolling();
  advance(1000);
  return flush().then(async () => {
    assert.equal(startCount, 1, '第 1 个请求已发出');
    advance(100000);
    await flush();
    assert.equal(startCount, 2, '看门狗重启后是第 2 个请求');
    assert.equal(state.orders.polling, true);
    resolveFirst();          // 旧代际请求迟到：它的 finally 不得再排一次轮询
    await flush();
    advance(6000);
    await flush();
    assert.equal(startCount, 2, '旧请求迟到不得触发第 3 次轮询');
    assert.equal(secondPending, true, '第 2 条请求仍挂起，链未并发叠加');
  });
});

// ── 8. 首页 changelog 真实数组：重复令牌条目已删、日期未提前改 ──────────
test('R12-8 首页 STAGE_CHANGELOG：令牌条目只出现一次、日期已推到 11-29', () => {
  const src = fs.readFileSync(path.join(APP, 'ui/app/14-chrome.js'), 'utf8');
  const m = src.match(/var STAGE_CHANGELOG = (\[[\s\S]*?\n  \]);/);
  assert.ok(m, '找不到 STAGE_CHANGELOG 数组');
  const changelog = new Function(`return ${m[1]};`)();
  assert.ok(changelog[0].date >= '2026-11-29', '本轮收尾必须把日期推到 11-29，让已关闭报告的用户重新看到');
  const tokenItem = '修复 清除 HTTP 令牌后请求仍带着旧令牌：现在清空就是真的清空，不再偷偷回落到另一个令牌';
  const all = changelog.flatMap((c) => c.items);
  assert.equal(all.filter((s) => s === tokenItem).length, 1, '重复条目必须删掉且保留原条目');
});

// ── 9. 用量缓存 key：真实改价后必须换 key ───────────────────────────────
test('R12-9 用量缓存 key：远程改价与自定义改价都不能命中旧 key', (t) => {
  const dir = withTemp(t, { 'config.json': { version: 1 } });
  const out = runChild(`
    const { setRemotePrices } = await import('__APPURL__/src/model-prices.js');
    const { updateConfig } = await import('__APPURL__/src/config.js');
    const { priceSignature } = await import('__APPURL__/src/usage-stats.js');
    const dayKey = () => new Date().toISOString().slice(0, 10);
    const keyOf = () => '7#' + priceSignature() + '#' + dayKey();
    const k0 = keyOf();
    setRemotePrices({ 'deepseek-chat': { in: 2, out: 8 } });
    const k1 = keyOf();
    setRemotePrices({ 'deepseek-chat': { in: 20, out: 80 } });
    const k2 = keyOf();
    updateConfig({ api: { useOfficialPrice: false, priceInputPerM: 1, priceOutputPerM: 2 } });
    const k3 = keyOf();
    updateConfig({ api: { useOfficialPrice: false, priceInputPerM: 100, priceOutputPerM: 200 } });
    const k4 = keyOf();
    console.log('${Sentinel}' + JSON.stringify({
      k0, k1, k2, k3, k4,
      remote_value_change_key_unchanged: k1 === k2,
      custom_price_change_key_unchanged: k3 === k4
    }));
  `, { dir });

  assert.equal(out.remote_value_change_key_unchanged, false, '远程同集合 10 倍改价必须换缓存 key');
  assert.equal(out.custom_price_change_key_unchanged, false, '用户改全局单价必须换缓存 key');
  assert.notEqual(out.k1, out.k0, '注入远程价表本身也应换 key');
});
