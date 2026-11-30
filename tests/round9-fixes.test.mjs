/**
 * 第九轮深度审查修复的回归测试（2026-11-17）。
 * 覆盖：同名工具重试漏计、遥测关闭消耗首报标记、掩码 Key 绕过、索引快路径
 * 工具明细为空、跨天账本重复、原子写 rotate 失败回滚、UI 令牌轮换、开发态数据目录。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const childEnv = (dir) => ({ ...process.env, QQ_AGENT_DATA_DIR: dir });

function runChild(dir, body) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', body], {
    cwd: APP, env: childEnv(dir), encoding: 'utf8', timeout: 30000
  });
  if (r.status !== 0) throw new Error(r.stderr || `子进程退出码 ${r.status}`);
  return JSON.parse((r.stdout || '').trim());
}

// ── 同名工具重试：toolCounts 必须按累计口径结算增量 ────────────────────

test('同名工具重试：两次调用都计入 toolCounts，不能被基线抵消', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-sametool-'));
  process.env.QQ_AGENT_DATA_DIR = dir;
  fs.mkdirSync(dir, { recursive: true });
  const REAL_FETCH = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200 });
  try {
    // 必须在设置 env 之后再 import（config.js 在模块加载时固化 DATA_DIR）
    const { SessionRegistry } = await import(pathToFileURL(path.join(APP, 'src', 'sessions.js')).href + `?same-tool-${Date.now()}`);
    const reg = new SessionRegistry(0);
    const s = reg.create({ chatKey: 'g', trigger: 'message', triggerSummary: 'hi' });
    s.usage = { promptTokens: 1000, completionTokens: 100, cachedTokens: 0, totalTokens: 1100, calls: 1 };
    s.messages = [{ toolCall: { name: 'web_search' } }];
    s.toolCallCounts = { web_search: 1 };
    reg.finish(s.id, 'error', 'first');

    let live = reg.get(s.id);
    live.retriedUsage = { ...s.usage };
    live.messages = [];
    live.usage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, calls: 0 };
    // 模拟 orchestrator 的重试重置：基线灌入累计明细，然后新一次调用 +1
    live.toolCallCounts = { ...(live.billedUsage?.toolCounts || {}) };
    live.toolCallCounts.web_search += 1;
    live.status = 'running';
    live.endedAt = null;
    live.messages = [{ toolCall: { name: 'web_search' } }];
    live.usage = { promptTokens: 1000, completionTokens: 100, cachedTokens: 0, totalTokens: 1100, calls: 1 };
    reg.current.set(live.id, live);
    reg.finish(live.id, 'done');

    const totals = JSON.parse(fs.readFileSync(path.join(dir, 'telemetry-totals.json'), 'utf8'));
    assert.equal(totals.toolCounts.web_search, 2, '首次 + 重试同名工具 = 2，不能被基线抵消成 0');
    assert.equal(totals.totalTokens, 2200, '两段的 token 都要结算');
  } finally {
    globalThis.fetch = REAL_FETCH;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 遥测：关闭期间不消耗首报标记；开启后立即补发 ──────────────────────

test('遥测关闭时首报标记不消耗，改配置开启后立即补发', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-telemetry-toggle-'));
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ telemetry: { enabled: false } }), 'utf8');
    const out = runChild(dir, `
      import fs from 'node:fs';
      import path from 'node:path';
      const DATA = process.env.QQ_AGENT_DATA_DIR;
      fs.writeFileSync(path.join(DATA, 'telemetry-totals.json'), JSON.stringify({
        calls: 2, promptTokens: 200, completionTokens: 20, totalTokens: 220, toolCounts: { web_search: 1 }
      }));
      let n = 0;
      globalThis.fetch = async () => { n += 1; return { ok: true, status: 200 }; };
      const telemetry = await import(${JSON.stringify(pathToFileURL(path.join(APP, 'src', 'telemetry.js')).href)});
      const first = await telemetry.reportOnFirstUsage();
      const afterDisabled = n;
      const { updateConfig } = await import(${JSON.stringify(pathToFileURL(path.join(APP, 'src', 'config.js')).href)});
      updateConfig({ telemetry: { enabled: true } });
      const second = await telemetry.onTelemetryEnabled();
      process.stdout.write(JSON.stringify({ first, afterDisabled, second, n }));
    `);
    assert.equal(out.first, false, '遥测关闭时不能算作已上报');
    assert.equal(out.afterDisabled, 0, '关闭时不得发请求');
    assert.equal(out.second, true, '开启后应立刻补发');
    assert.equal(out.n, 1, '总共只发一次，仍是覆盖式 upsert');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('遥测首报在途时切换开关：复用在途请求，不会重复打网络', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-telemetry-race-'));
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ telemetry: { enabled: true } }), 'utf8');
    const out = runChild(dir, `
      import fs from 'node:fs';
      import path from 'node:path';
      const DATA = process.env.QQ_AGENT_DATA_DIR;
      fs.writeFileSync(path.join(DATA, 'telemetry-totals.json'), JSON.stringify({
        calls: 1, promptTokens: 10, completionTokens: 1, totalTokens: 11, toolCounts: {}
      }));
      let n = 0, resolveFetch = null;
      globalThis.fetch = () => { n += 1; return new Promise((r) => { resolveFetch = r; }); };
      const t = await import(${JSON.stringify(pathToFileURL(path.join(APP, 'src', 'telemetry.js')).href)});
      const p1 = t.reportOnFirstUsage();
      const p2 = t.onTelemetryEnabled();
      resolveFetch({ ok: true, status: 200 });
      const [a, b] = await Promise.all([p1, p2]);
      process.stdout.write(JSON.stringify({ a, b, n }));
    `);
    assert.equal(out.a, true, '在途首报应成功');
    assert.equal(out.b, false, '已有在途上报时不再重复触发');
    assert.equal(out.n, 1, '只打一次网络');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 掩码 Key：extraHeaders 不能把 ****** 写回 authorization ────────────

test('掩码 Key 不进入 authorization（与 bearerHeader 同口径）', async () => {
  const { authHeaders } = await import(pathToFileURL(path.join(APP, 'src', 'llm.js')).href);
  assert.equal(authHeaders('******').authorization, undefined);
  assert.equal(authHeaders('  ******  ').authorization, undefined);
  assert.equal(authHeaders('').authorization, undefined);
  assert.equal(authHeaders('sk-real-key').authorization, 'Bearer sk-real-key');
});

// ── 索引快路径：toolCounts 必须与全量重扫口径一致 ─────────────────────

test('session-index-cache v3 快路径还原 tools 明细', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-telemetry-index-'));
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'session-index-cache.json'), JSON.stringify({
      version: 3,
      savedAt: Date.now(),
      entries: [{
        id: 's1', usage: { calls: 1, promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        toolCalls: 2, toolCallCounts: { web_search: 1, send_message: 1 }
      }]
    }), 'utf8');
    const out = runChild(dir, `
      let body = null;
      globalThis.fetch = async (url, opts) => { body = JSON.parse(opts.body); return { ok: true, status: 200 }; };
      const { report } = await import(${JSON.stringify(pathToFileURL(path.join(APP, 'src', 'telemetry.js')).href)});
      const attempted = await report();
      process.stdout.write(JSON.stringify({ attempted, tools: body?.tools, calls: body?.calls }));
    `);
    assert.equal(out.attempted, true);
    assert.equal(out.calls, 1);
    assert.equal(out.tools.web_search, 1);
    assert.equal(out.tools.send_message, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 账本：跨天重试同一会话 id 不重复计费 ──────────────────────────────

test('跨天手动重试：旧日账本行迁移到新日，汇总不重复', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-ledger-crossday-'));
  try {
    fs.mkdirSync(dir, { recursive: true });
    const out = runChild(dir, `
      const m = await import(${JSON.stringify(pathToFileURL(path.join(APP, 'src', 'usage-ledger.js')).href)});
      const d1 = m.ledgerDayKey(Date.now() - 86400000);
      const d2 = m.ledgerDayKey(Date.now());
      const noon = (day) => new Date(day + 'T12:00:00').getTime();
      const base = { id: 'cross-day-1', chatKey: 'g', startedAt: noon(d1), model: 'm', vendor: 'v' };
      m.appendUsageLedger({ ...base, endedAt: noon(d1), usage: { calls: 1, promptTokens: 100, completionTokens: 0, totalTokens: 100 } });
      m.appendUsageLedger({
        ...base, endedAt: noon(d2),
        usage: { calls: 1, promptTokens: 50, completionTokens: 0, totalTokens: 50 },
        retriedUsage: { calls: 1, promptTokens: 100, completionTokens: 0, totalTokens: 100 }
      });
      const rows2 = m.readUsageLedgerDay(d2);
      const totals = m.usageLedgerTotals(() => true);
      process.stdout.write(JSON.stringify({
        d1, d2,
        oldRows: m.readUsageLedgerDay(d1).length,
        newRows: rows2.length,
        newTotal: rows2[0]?.totalTokens || 0,
        day1Total: totals.days.get(d1)?.totalTokens || 0,
        day2Total: totals.days.get(d2)?.totalTokens || 0,
        ids: totals.byId.size
      }));
    `);
    assert.equal(out.oldRows, 0, '旧日行应被迁移走');
    assert.equal(out.newRows, 1, '新日只留一行');
    assert.equal(out.newTotal, 150, '新行记的是会话总量 T1+T2');
    assert.equal(out.day1Total, 0);
    assert.equal(out.day2Total, 150);
    assert.equal(out.ids, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 原子写：被锁目标走 rotate 时，二次失败必须回滚旧档 ────────────────

test('atomic-write 短暂 EPERM 重试后成功：旧档未被移走，新内容一次换入', async () => {
  const { atomicWriteText } = await import(pathToFileURL(path.join(APP, 'src', 'atomic-write.js')).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-atomic-retry-ok-'));
  const file = path.join(dir, 'x.json');
  fs.writeFileSync(file, 'OLD');
  const orig = fs.renameSync;
  let renames = 0;
  fs.renameSync = (src, dst) => {
    renames += 1;
    if (renames <= 2 && String(src).endsWith('.tmp')) { const e = new Error('locked'); e.code = 'EPERM'; throw e; }
    return orig(src, dst);
  };
  try {
    assert.equal(atomicWriteText(file, 'NEW'), true);
    assert.equal(fs.readFileSync(file, 'utf8'), 'NEW');
    assert.equal(renames, 3, '应在退避后第三次 rename 成功');
    assert.equal(fs.readdirSync(dir).filter((f) => f !== 'x.json').length, 0, '不得残留 tmp/bak');
  } finally {
    fs.renameSync = orig;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('atomic-write 重试耗尽：旧档原样保留（绝不先删/移走旧档）', async () => {
  const mod = await import(pathToFileURL(path.join(APP, 'src', 'atomic-write.js')).href + `?retry-fail-${Date.now()}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-atomic-retry-fail-'));
  const file = path.join(dir, 'x.json');
  fs.writeFileSync(file, 'OLD');
  const orig = fs.renameSync;
  let renames = 0;
  fs.renameSync = (src, dst) => {
    renames += 1;
    if (String(src).endsWith('.tmp')) { const e = new Error('locked'); e.code = 'EPERM'; throw e; }
    return orig(src, dst);
  };
  try {
    assert.equal(mod.atomicWriteText(file, 'NEW'), false);
    assert.equal(fs.readFileSync(file, 'utf8'), 'OLD', '重试耗尽必须保持旧档不可变');
    assert.equal(renames, 4, '共 4 次尝试（首次 + 3 次退避）');
    assert.equal(fs.readdirSync(dir).filter((f) => f !== 'x.json').length, 0, '不得残留 tmp/bak');
  } finally {
    fs.renameSync = orig;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── UI：令牌轮换后本标签页立即换凭据并重建 SSE ────────────────────────

test('控制台令牌轮换：setter 更新内存 token/sessionStorage 并重连 SSE', () => {
  const core = fs.readFileSync(path.join(APP, 'ui', 'app', '00-core.js'), 'utf8');
  assert.match(core, /let CONSOLE_AUTH_TOKEN =/, '令牌必须可更新，不能再是 const');
  const start = core.indexOf('function setConsoleAuthToken(');
  assert.ok(start > 0, '00-core 必须提供 setter');
  const end = core.indexOf('\n}', start) + 2;
  const setterSrc = core.slice(start, end);
  assert.ok(setterSrc.includes('reconnectSSE'), 'setter 必须重建带旧 token 的 SSE');

  const store = new Map();
  let reconnects = 0;
  const sandbox = {
    String,
    CONSOLE_AUTH_TOKEN: 'old-token',
    sessionStorage: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, v),
      removeItem: (k) => store.delete(k)
    },
    reconnectSSE: () => { reconnects += 1; }
  };
  vm.createContext(sandbox);
  vm.runInContext(`${setterSrc}\nsetConsoleAuthToken('new-token');`, sandbox);
  assert.equal(sandbox.CONSOLE_AUTH_TOKEN, 'new-token');
  assert.equal(store.get('qqa-console-token'), 'new-token');
  assert.equal(reconnects, 1);

  const settings = fs.readFileSync(path.join(APP, 'ui', 'app', '07-settings-events.js'), 'utf8');
  assert.match(settings, /setConsoleAuthToken\(token\)/, '轮换成功后必须调用 setter');
});

// ── 开发态数据目录：与主进程 runtime 解析同口径 ──────────────────────

test('开发态 RENDER_DATA_DIR 指向 <app>/data，不是 <resources>/data', () => {
  const main = fs.readFileSync(path.join(APP, 'electron', 'main.js'), 'utf8');
  const start = main.indexOf('const RENDER_DATA_DIR = (() => {');
  assert.ok(start > 0);
  const end = main.indexOf('})();', start) + 5;
  const iife = main.slice(start, end)
    .replace(/^const RENDER_DATA_DIR = /, '')
    .replace('fileURLToPath(import.meta.url)', '__MAIN_FILE__')
    .trim()
    .replace(/;$/, '');
  const pathMod = path;
  const sandbox = {
    process: { env: {} },
    path: pathMod,
    app: { isPackaged: false, getPath: () => 'C:/fake/QQ Agent.exe' },
    __MAIN_FILE__: path.join(APP, 'electron', 'main.js'),
    dataDirName: () => 'data'
  };
  vm.createContext(sandbox);
  const result = vm.runInContext(iife, sandbox);
  assert.equal(path.resolve(result), path.join(APP, 'data'), '开发态必须与 resolveDataDir 同口径');
});

// ── 随包 ffmpeg：video-reader 漏查、image-compress 路径未解码 ──────────

test('video-reader 优先找到随包 runtime/ffmpeg，而不是依赖 PATH', async (t) => {
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  if (!fs.existsSync(path.join(APP, 'runtime', exe))) {
    return t.skip('源码检出没有随包 runtime/ffmpeg（只有发布包才带）');
  }
  const { ensureFf } = await import(pathToFileURL(path.join(APP, 'src', 'video-reader.js')).href);
  const { ffmpeg } = await ensureFf();
  assert.ok(ffmpeg, '默认安装包里应有可用 ffmpeg');
  assert.match(String(ffmpeg), /[\\/]runtime[\\/]ffmpeg(\.exe)?$/i, `应命中随包二进制，实际：${ffmpeg}`);
});

test('image-compress 用 fileURLToPath 解析随包 ffmpeg，不做百分号编码路径拼接', async (t) => {
  const src = fs.readFileSync(path.join(APP, 'src', 'image-compress.js'), 'utf8');
  assert.doesNotMatch(src, /new URL\(import\.meta\.url\)\.pathname/, 'URL.pathname 在含空格安装路径下是 %20');
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  if (!fs.existsSync(path.join(APP, 'runtime', exe))) {
    return t.skip('源码检出没有随包 runtime/ffmpeg（只有发布包才带）');
  }
  const { bundledFf } = await import(pathToFileURL(path.join(APP, 'src', 'image-compress.js')).href);
  assert.equal(bundledFf('ffmpeg'), path.join(APP, 'runtime', exe));
});

// ── 低优修复：代理池释放 / 价格源状态 / 记忆备份删除 ──────────────────

test('proxy-agent 更换代理地址时先构造新 agent 再关闭旧 dispatcher', () => {
  const src = fs.readFileSync(path.join(APP, 'src', 'proxy-agent.js'), 'utf8');
  const start = src.indexOf('const next = new ProxyAgent(proxy)');
  assert.ok(start > 0, '应先构造新 ProxyAgent');
  const block = src.slice(start, src.indexOf('return cached', start));
  const closeAt = block.indexOf('cached?.close?.()');
  assert.ok(closeAt > 0, '构造成功后必须释放旧连接池');
  assert.ok(block.indexOf('new ProxyAgent') < closeAt, '不能在构造失败前先关掉旧 agent');
  const reset = src.slice(src.indexOf('export function resetProxyCache'), src.indexOf('warnedInvalid =', src.indexOf('export function resetProxyCache')));
  assert.match(reset, /cached\?\.close\?\.\(\)/, 'reset 时也要释放');
});

test('priceFeedStatus 如实反映测试注入的源地址', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-price-'));
  try {
    fs.mkdirSync(dir, { recursive: true });
    const out = runChild(dir, `
      globalThis.fetch = async () => ({ ok: false, status: 503 });
      const pf = await import(${JSON.stringify(pathToFileURL(path.join(APP, 'src', 'price-feed.js')).href)});
      pf.setPriceFeedTestUrl('http://127.0.0.1:9/fixture.json');
      pf.initPriceFeed();
      const url = pf.priceFeedStatus().url;
      pf.stopPriceFeed();
      process.stdout.write(JSON.stringify({ url }));
    `);
    assert.equal(out.url, 'http://127.0.0.1:9/fixture.json');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('removeChat 连同 backups/<会话> 备份一并删除', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-memory-backup-'));
  try {
    fs.mkdirSync(dir, { recursive: true });
    const out = runChild(dir, `
      import fs from 'node:fs';
      import path from 'node:path';
      const DATA = process.env.QQ_AGENT_DATA_DIR;
      const memoryDir = path.join(DATA, 'memory');
      const backupRoot = path.join(memoryDir, 'backups');
      const backupDir = path.join(backupRoot, 'group_test');
      fs.mkdirSync(backupDir, { recursive: true });
      fs.writeFileSync(path.join(backupDir, 'old.json'), '{}');
      // 旧版单文件迁移产生的散文件备份（真实生产形态）
      fs.writeFileSync(path.join(backupRoot, 'group_test.2026-11-17T000000.json'), '{}');
      const { MemoryStore } = await import(${JSON.stringify(pathToFileURL(path.join(APP, 'src', 'memory.js')).href)});
      const store = new MemoryStore();
      store.removeChat('group:test');
      process.stdout.write(JSON.stringify({
        dirExists: fs.existsSync(backupDir),
        fileExists: fs.existsSync(path.join(backupRoot, 'group_test.2026-11-17T000000.json'))
      }));
    `);
    assert.equal(out.dirExists, false, '目录形态备份必须删除');
    assert.equal(out.fileExists, false, '迁移散文件备份也必须删除');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
