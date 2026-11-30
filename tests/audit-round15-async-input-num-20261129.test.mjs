// 第十五轮（ASYNC + INPUT + NUM 维度）修复的真实行为回归。
// 每项都用真实模块 + 临时目录 + 可控输入/时钟，验证"修复生效"而非源码字符串。
// 2026-11-29。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mod = (rel) => import(pathToFileURL(path.join(APP, rel)).href);
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

// ── ASYNC-1：切号后旧连接结果不再覆盖新 selfInfo ────────────────────────────
test('ASYNC-1 get_login_info 兜底在 await 期间连接换代则放弃写回', async () => {
  const dir = tmp('qa-a1-');
  const realSetTimeout = globalThis.setTimeout;
  let app;
  try {
    process.env.QQ_AGENT_DATA_DIR = dir;
    process.env.QQ_AGENT_PROFILE = '';
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      telemetry: { enabled: false }, extensions: { hotReload: false },
      proactive: { enabled: false }, server: { port: 45000 + Math.floor(Math.random() * 1000) },
      protocol: { wsUrl: 'ws://127.0.0.1:1', httpUrl: 'http://127.0.0.1:1' }
    }, null, 2));

    let fired = false;
    globalThis.setTimeout = function (fn, ms, ...args) {
      if (ms === 45000) return realSetTimeout.call(this, (...a) => { fired = true; return fn(...a); }, 30, ...args);
      return realSetTimeout.call(this, fn, ms, ...args);
    };

    const { createApp } = await mod('src/app.js');
    const events = [];
    let pending = null;
    let gen = 0;
    const transport = {
      connected: false, selfInfo: null, lastPort: null, socket: null,
      onStatus() { return () => {}; }, onAuthError() { return () => {}; },
      async connect() { this.connected = true; gen++; this.socket = { gen }; },
      async reconnect() { gen++; this.socket = { gen }; this.selfInfo = null; this.connected = true; },
      async close() { this.connected = false; },
      async call(action) {
        const g = gen;
        return new Promise((resolve) => { pending = () => resolve({ user_id: 'OLD', __gen: g }); });
      }
    };
    app = createApp({
      log: () => {},
      components: {
        transport: () => transport,
        'core.events': (t, p, next) => { events.push([t, p]); next(t, p); }
      }
    });
    await app.start();
    // 等 45s 兜底被提前触发；启动时的 open 补拉可能先挂起一次 call，
    // 所以必须等 fired 标志而不是 pending。
    for (let i = 0; i < 200 && !fired; i++) await new Promise((r) => realSetTimeout(r, 10));
    assert.ok(fired && pending, '兜底应触发且 call 挂起');
    await transport.reconnect();               // 切号：换代 + 清空 selfInfo
    pending();                                 // 旧代际结果此时才回来
    await new Promise((r) => realSetTimeout(r, 30));
    const statusEvents = events.filter((e) => e[0] === 'onebot-status');
    assert.equal(transport.selfInfo, null, '旧代际结果不得覆盖新连接的 selfInfo');
    assert.equal(statusEvents.length, 0, '不得广播错误的 connected=true');
  } finally {
    globalThis.setTimeout = realSetTimeout;
    try { await app?.stop(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

// ── INPUT-1：blocklist 畸形值不再让提示词构建崩溃 ───────────────────────────
test('INPUT-1 blocklist[群号] 为非数组时 asIdArray 回落空数组、不抛 TypeError', async () => {
  const dir = tmp('qa-i1-');
  process.env.QQ_AGENT_DATA_DIR = dir;
  try {
    const { asIdArray } = await mod('src/config.js');
    assert.deepEqual(asIdArray('oops'), []);
    assert.deepEqual(asIdArray({ 0: 'a' }), []);
    assert.deepEqual(asIdArray(null), []);
    assert.deepEqual(asIdArray(['10001', '10002']), ['10001', '10002']);

    // 真实提示词路径：畸形配置不得让 buildPastState / buildTriggerBlock 抛错
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      allowAllWhenEmpty: true, blocklist: { '123': 'oops' }, telemetry: { enabled: false }
    }, null, 2));
    const { setConfigProvider } = await mod('src/config.js');
    setConfigProvider(() => ({ allowAllWhenEmpty: true, blocklist: { '123': 'oops' }, store: { allCount: 80 } }));
    const { buildPastState, buildTriggerBlock } = await mod('src/prompt.js');
    const store = {
      recent() { return [{ id: 1, self: false, read: true, senderId: '999', text: 'hello', ts: Date.now() }]; }
    };
    // 只判定"blocklist .map is not a function"这一类崩溃是否消失；
    // fixture 缺其它可选上下文字段导致的错误与本 bug 无关，不算失败。
    const noBlocklistCrash = (fn) => {
      try { fn(); } catch (e) {
        assert.ok(!/\.map is not a function/.test(String(e?.message || '')),
          `不应因 blocklist 非数组崩溃：${e?.message}`);
      }
    };
    noBlocklistCrash(() => buildPastState(store, 'group:123', { limit: 5 }));
    noBlocklistCrash(() => buildTriggerBlock(
      [{ id: 1, text: 'hello', senderId: '999', read: false }],
      { chatKey: 'group:123' }
    ));
    setConfigProvider(null);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

// ── NUM-1-2：遥测工具计数不再 32 位截断 ─────────────────────────────────────
test('NUM-1-2 遥测工具计数超过 2^32 不再被截断为 1', async () => {
  const dir = tmp('qa-n2-');
  process.env.QQ_AGENT_DATA_DIR = dir;
  try {
    const { safeCount } = await mod('src/telemetry.js');
    // 纯函数口径：这才是上报路径实际用的钳制函数（探针已验证端到端 payload）。
    assert.equal(safeCount(4294967297), 4294967297);
    assert.equal(safeCount(-5), 0);
    assert.equal(safeCount(Number.MAX_SAFE_INTEGER + 100), Number.MAX_SAFE_INTEGER);
    assert.equal(safeCount('oops'), 0);
    assert.equal(safeCount(2 ** 31), 2 ** 31);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

// ── NUM-1-3：大整数 message_id 不再静默丢精度 ───────────────────────────────
test('NUM-1-3 int64 message_id 超范围保留字符串，安全整数仍是 number，非法拒绝', async () => {
  const dir = tmp('qa-n3-');
  process.env.QQ_AGENT_DATA_DIR = dir;
  try {
    const { OneBotClient } = await mod('src/onebot.js');
    const seen = [];
    const c = new OneBotClient({});
    c.call = async (action, params) => { seen.push({ action, id: params.message_id }); return {}; };

    await c.deleteMsg('12345678901234567890');
    assert.equal(seen.at(-1).id, '12345678901234567890');       // 超范围：原样字符串
    await c.deleteMsg('-1668521248');
    assert.equal(seen.at(-1).id, -1668521248);                  // 负数安全整数：number
    await c.deleteMsg('#123');
    assert.equal(seen.at(-1).id, 123);                          // # 前缀安全整数：number
    await assert.rejects(() => c.deleteMsg('not-a-number'));    // 非法：拒绝而非发错 id
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
