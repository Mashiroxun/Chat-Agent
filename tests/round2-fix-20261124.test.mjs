// 2026-11-24 第二轮补充审查（零测试触碰 / 低覆盖核心）修复回归测试。
//
// 对应《补充审查-第二轮-2026-11-24.html》的 10 条处置：
//   P2-1 二进制下载跨源重定向剥离凭据（safe-fetch.js 三条路径）
//   P2-2 开发工单「中止」对工具执行生效（executor.js runCommand/executeTool）
//   P2-3 暂停响应期间提醒循环不发群消息（orchestrator.js startReminderLoop）
//   P2-4 forge 确认票据 maxFiles 与升级落地同一口径（harness/forge/index.js）
//   P2-5 记忆写盘失败不再静默吞错（memory.js writeJson/writeJsonWarn）
//   P3-1 stop() 与 boot 期 reloadSkills 的 watcher 代次守卫（app.js skillsGen）
//   P3-2 dev.send 重新激活归档会话时先关同 chat 其它 active（harness/dev/index.js）
//   P3-3 state.json 解析失败备份留痕（harness/dev/index.js load）
//   P3-4 nudge 裁判期间中止必须上抛，不得吞成「不发」（orchestrator.js #judgeNudgeSend）
//   P3-5 nudgeTurn 复核结论：按设计保留每轮开头统一复位（:2128），不新增断言。
//
// 可纯函数实测的直接单测（safeRefererForCrossOrigin）；dev 状态机用
// QQ_AGENT_DATA_DIR 指到临时目录做隔离单测（本文件独立进程运行，不污染真实 data/）；
// 其余依赖 Electron/全量 app 装配的按仓库既有约定做源码契约断言。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ⚠️ 必须在任何模块 import 之前设置：config.js 的 DATA_DIR 在模块加载时固化，
// 且本文件在 node --test 下独占一个进程，env 不会泄漏给其它测试文件。
const DATA_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-round2-data-'));
process.env.QQ_AGENT_DATA_DIR = DATA_TMP;

const { safeRefererForCrossOrigin } = await import('../src/safe-fetch.js');
const dev = await import('../src/harness/dev/index.js');

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// ── P2-1：跨源凭据剥离 ─────────────────────────────────────────────────────
test('safeRefererForCrossOrigin：保留 origin+path，丢弃 query/hash/userinfo', () => {
  assert.equal(
    safeRefererForCrossOrigin('https://api.bilibili.com/x/player?bvid=BX&t=1#frag'),
    'https://api.bilibili.com/x/player'
  );
  assert.equal(safeRefererForCrossOrigin('https://u:p@example.com/a/b?sig=one'), 'https://example.com/a/b');
  assert.equal(safeRefererForCrossOrigin('不是 URL'), '');
  assert.equal(safeRefererForCrossOrigin(null), '');
  assert.equal(safeRefererForCrossOrigin(''), '');
});

test('safe-fetch：文本与两条二进制重定向路径统一调用跨源凭据剥离', () => {
  const src = read('src/safe-fetch.js');
  const calls = src.match(/=\s*stripCredentialsOnCrossOrigin\(/g) || [];
  assert.ok(calls.length >= 3, `safeFetch / safeFetchBinary / safeFetchBinaryToFile 三条路径都要剥离，实际 ${calls.length} 处`);
  // 头名大小写：调用方（bili.js）传首字母大写的 'Cookie'/'Referer'，必须按小写比对后删除
  assert.match(src, /CREDENTIAL_HEADERS\.includes\(k\.toLowerCase\(\)\)/);
  // 剥离只对跨 origin 生效，同源重定向原样保留
  assert.match(src, /if \(fromOrigin === toOrigin\) return headers;/);
});

// ── P2-2：中止对工具执行生效 ───────────────────────────────────────────────
test('dev：工具执行带上 abort 信号，长命令可被「中止」杀掉进程树', () => {
  const src = read('src/harness/dev/executor.js');
  assert.match(src, /executeTool\(defs, \{ signal: ac\.signal \}/, 'executeTool 的 ctx 必须带 signal');
  assert.match(src, /function runCommand\(command, cwd, timeoutMs, signal = null\)/, 'runCommand 必须接收 signal');
  assert.match(src, /signal\?\.aborted.*已中止/, 'abort 先行时直接短路返回');
  assert.match(src, /signal\.addEventListener\('abort', onAbort/, 'abort 到达时杀当前命令');
});

// ── P2-3：暂停期间提醒循环 ─────────────────────────────────────────────────
test('提醒循环：先续链再判暂停，暂停结束后闹钟链仍然活着', () => {
  const src = read('src/orchestrator.js');
  const start = src.indexOf('startReminderLoop() {');
  const stop = src.indexOf('stopReminderLoop() {', start);
  assert.ok(start > 0 && stop > start, 'startReminderLoop 段定位失败');
  const seg = src.slice(start, stop);
  const arm = seg.indexOf("this.reminderTimer = setTimeout(() => { tick().catch(() => {}); }, 20000);");
  const paused = seg.indexOf('if (this.paused) return;');
  assert.ok(arm > 0, 'tick 收尾必须重新武装 20s 定时器');
  assert.ok(paused > arm, '必须先重新武装、再判断 paused —— 顺序反了暂停期间就断链，恢复后闹钟静默失效');
  // 2026-11-25 复审补：暂停拦截必须在发送之前（原实现只在 tick 末尾判 paused，
  // 发提醒早已执行完 → 暂停期间照发且 markFired，恢复后不补发）。
  const guard = seg.indexOf('this.paused ? [] : this.reminders.due(Date.now())');
  const fire = seg.indexOf('#fireReminder(r)');
  assert.ok(guard > 0 && fire > guard, '暂停判据必须在 fireReminder 之前，否则暂停期间提醒照发');
});

// ── P3-4：nudge 裁判期间的 abort ───────────────────────────────────────────
test('nudge 裁判：abort 必须原样上抛走统一收尾，不得吞成「不发」', () => {
  const src = read('src/orchestrator.js');
  assert.match(src, /if \(abortSignal\?\.aborted\) throw error;/);
});

// ── P2-4：forge 确认票据 maxFiles ──────────────────────────────────────────
test('forge：确认票据与升级落地用同一套 maxFiles 放宽口径', () => {
  const src = read('src/harness/forge/index.js');
  const hits = src.match(/maxFiles: Math\.max\(GATE_MAX_FILES, stats\.count \+ 10\)/g) || [];
  assert.ok(hits.length >= 2, `upgrade-install 与 confirm-ticket 都要按草稿实际放宽，实际 ${hits.length} 处`);
});

// ── P2-5：记忆写盘吞错 ─────────────────────────────────────────────────────
test('memory：管理端写入口检查 writeJson 返回值，void 入口至少留痕', () => {
  const src = read('src/memory.js');
  const checks = src.match(/if \(!writeJson\(/g) || [];
  assert.ok(checks.length >= 5, `有返回值的管理端写入口都要检查失败，实际 ${checks.length} 处`);
  assert.match(src, /function writeJsonWarn\(file, value, what = '记忆'\)/, 'void 写入口要有统一留痕包装');
  assert.match(src, /atomicWriteJson\(file, value, 1\) !== false/, '写失败返回 false（不抛）');
});

// ── P3-1：app.js watcher 代次守卫 ──────────────────────────────────────────
test('app：reloadSkills/stop 用代次号防「退出后新建 pluginWatcher」', () => {
  const src = read('src/app.js');
  assert.match(src, /let skillsGen = 0;/);
  assert.match(src, /const myGen = skillsGen;/);
  assert.match(src, /if \(myGen !== skillsGen\) return result;/, 'reloadSkills 在建 watcher 前核对代次');
  assert.match(src, /skillsGen \+= 1;/, 'stop() 递增代次作废在途 reload');
});

// ── P3-3 + P3-2：dev 状态机（隔离单测）─────────────────────────────────────
const storeDir = () => path.join(DATA_TMP, 'plugin-data', 'dev-orders');

test('dev：state.json 损坏时改名备份并以空状态启动，不再被静默清盘', () => {
  const dir = storeDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), '{ 这不是 JSON');
  dev.setup({ log: () => {} });
  const files = fs.readdirSync(dir);
  assert.ok(files.some((f) => f.startsWith('state.json.corrupt-')), '坏文件必须改名留档');
  assert.ok(!files.includes('state.json'), '坏文件不能留在原地等下次 save 覆盖');
  const snap = dev.providers['dev.snapshot']({});
  assert.equal(snap.ok, true);
  assert.equal(snap.sessions.length, 0, '以空状态启动');
});

test('dev.send：重新激活归档会话时先关同 chat 其它 active，不出现双活跃', () => {
  const dir = storeDir();
  const stateA = {
    v: 2,
    whitelist: [],
    seq: 2,
    sessions: [
      { id: 'ord-a', seq: 1, title: '工单A', chatKey: 'group:888', source: 'qq', status: 'active', createdAt: 1, updatedAt: 1 },
      { id: 'ord-b', seq: 2, title: '工单B', chatKey: 'group:888', source: 'qq', status: 'closed', createdAt: 2, updatedAt: 2 }
    ]
  };
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(stateA));
  dev.setup({ log: () => {} });

  const r = dev.providers['dev.send']({ id: 'ord-b', text: '继续' });
  assert.equal(r.ok, true, `dev.send 应成功：${r.error || ''}`);

  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  const a = saved.sessions.find((s) => s.id === 'ord-a');
  const b = saved.sessions.find((s) => s.id === 'ord-b');
  assert.equal(b.status, 'active', 'B 重新激活');
  assert.equal(a.status, 'closed', '同 chatKey 的 A 必须先关掉，否则消息按创建序进错工单');
});
