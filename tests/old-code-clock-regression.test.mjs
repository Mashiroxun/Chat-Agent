// 2026-11-27 老代码审查回归：时钟回拨导致的 TTL/去重/退避失效。
// 核心口径统一为：时间戳在未来 = 不可信 = 视为已过期/不在窗口内。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const APP = process.cwd();
const src = (p) => fs.readFileSync(path.join(APP, p), 'utf8');

test('P1 boot-state：交接标记未来时间戳按残留处理（程序可自愈启动）', () => {
  const s = src('electron/boot-state.js');
  assert.match(s, /const age = effectiveNow - at;/, '须用 age 变量');
  assert.match(s, /age < 0 \|\| age > maxAgeMs/, '未来(age<0)与超龄都要判为残留');
});

test('P2 forge-draft-lock：草稿锁用 withinWindow', () => {
  const s = src('src/forge-draft-lock.js');
  assert.match(s, /withinWindow\(cur\.since, LOCK_TTL_MS\)/);
  assert.match(s, /from '\.\/elapsed\.js'/);
});

test('P2 instance-lock：心跳陈腐用 expiredSince', () => {
  const s = src('src/instance-lock.js');
  assert.match(s, /expiredSince\(lock\.hb, LOCK_HEARTBEAT_STALE_MS\)/);
});

test('P2 self-update：助手锁心跳用 expiredSince', () => {
  const s = src('src/self-update.js');
  // 2026-12-06：先挡住"来自未来"的心跳（时钟回拨/NTP 校准），只有 at <= now 才按
  // HELPER_LOCK_STALE_MS 判陈腐。2026-12-11（D3A-4）拆成 if/else 分支，并在 else 里
  // 对超出 LOCK_FUTURE_TOLERANCE_MS 的未来时间戳 fail-closed（语义不变，结构更清晰）。
  assert.match(s, /if \(at <= now\) \{[\s\S]*?expiredSince\(at, HELPER_LOCK_STALE_MS, now\)[\s\S]*?return false;/);
  assert.match(s, /at > now \+ LOCK_FUTURE_TOLERANCE_MS/);
});

test('P2 protocol-onboard：登录退避改起始时刻+withinWindow', () => {
  const s = src('src/protocol-onboard.js');
  assert.match(s, /loginBlockedMs > 0 && withinWindow\(loginBlockedAt, loginBlockedMs\)/);
  // 赋值处须同步维护
  assert.match(s, /loginBlockedAt = Date\.now\(\); loginBlockedMs = 30_000/);
  assert.match(s, /loginBlockedAt = Date\.now\(\); loginBlockedMs = 15 \* 60_000/);
});

test('P2 ban-state：禁言记录时刻在未来时解除（不永久装聋）', () => {
  const s = src('plugins/ban-state/index.js');
  assert.match(s, /elapsedSince\(notedAt\) === Infinity/);
  assert.match(s, /clockSkewed \|\| \(rec\.until/);
});

test('P2 self-update-apply：pending 标记用 expiredSinceFile（带 mtime 容差）', () => {
  const s = src('electron/self-update-apply.js');
  assert.match(s, /expiredSinceFile\(stat\.mtimeMs, PENDING_MAX_AGE_MS\)/);
});

test('P2 UI 点击守卫/桌宠/小窗：时钟回拨判据已替换', () => {
  // ui/app 经典脚本走 window.__elapsedWithin（避免全局 const 冲突，见 BUG-01 测试）
  const init = src('ui/app/11-init.js');
  assert.match(init, /window\.__elapsedWithin\(b\.__lastClick, 400, now\)/);
  const widget = src('ui/app/widget.js');
  assert.match(widget, /window\.__elapsedWithin\(menuToggleAt, 300, now\)/);
  assert.match(widget, /window\.__elapsedWithin\(lastPrefsAt, 1000, now\)/);
  // desktop-pet 是 ESM，用局部 __within（模块作用域不冲突）
  const pet = src('ui/desktop-pet/pet.js');
  assert.match(pet, /__within\(lastSpeechAt, 750\)/);
  assert.match(pet, /retryAt - Date\.now\(\)\) <= 600000/);
  const ac = src('ui/desktop-pet/action-controller.js');
  assert.match(ac, /Math\.max\(0, now\(\) - lastClick\)/);
  assert.match(ac, /__within\(lastAt\.get\(motion\.id\)/);
});

test('P3 doctor/dev 缓存清理与新鲜度用 elapsed', () => {
  const doc = src('src/harness/doctor/index.js');
  assert.match(doc, /withinWindow\(ended, staleMs, now\)/);
  assert.match(doc, /expiredSince\(store\.lastRunAt \|\| 0, 5 \* 60 \* 1000\)/);
  const dev = src('src/harness/dev/index.js');
  assert.match(dev, /expiredSince\(v\.at, ROUTE_CACHE_MS\)/);
});

test('P3 md-to-plain：splitForQQ 切点修正避免超长 1 字符', () => {
  const s = src('src/md-to-plain.js');
  assert.match(s, /lastIndexOf\('\\n', safeMax - 1\)/);
});

test('P3 holidays：2027 中元节已补', () => {
  const s = src('src/holidays.js');
  assert.match(s, /'2027-08-16': \{ name: '中元节'/);
});

// 行为级：elapsed.js 本身对未来时间戳的口径（所有上述修复的公共基础）
test('elapsed.js：未来时间戳判为过期/不在窗口内', async () => {
  const { elapsedSince, withinWindow, expiredSince } = await import(new URL('file://' + APP + '/src/elapsed.js').href);
  assert.equal(elapsedSince(1000, 500), Infinity, '未来时间戳 → Infinity');
  assert.equal(withinWindow(1000, 5000, 500), false, '未来时间戳不在窗口内');
  assert.equal(expiredSince(1000, 5000, 500), true, '未来时间戳判为已过期');
  // 正常时钟下与减法等价
  assert.equal(withinWindow(1000, 5000, 2000), true);
  assert.equal(expiredSince(1000, 5000, 7000), true);
});

// 2026-11-27 收敛复核 BUG-01：ui/app 的 classic script 共享全局词法环境，
// 多个文件顶层 const __within 会冲突导致整段脚本不执行。
test('BUG-01：ui/app classic script 不得有顶层 const __within（全局冲突）', () => {
  for (const f of ['ui/app/11-init.js', 'ui/app/18-onboarding.js', 'ui/app/widget.js']) {
    const s = src(f);
    assert.doesNotMatch(s, /^const __within\s*=/m, `${f} 不得有顶层 const __within`);
    assert.match(s, /window\.__elapsedWithin\s*=\s*\(/, `${f} 应用 window 幂等定义`);
  }
  // 行为：模拟两脚本先后定义不抛错
  const def = (w) => { if (typeof w.__elapsedWithin !== 'function') w.__elapsedWithin = (at, ms, t) => { const d = (t === undefined ? Date.now() : t) - Number(at); return Number.isFinite(d) && d >= 0 && d < ms; }; };
  const win = {};
  def(win); def(win);   // 两次定义不抛
  assert.equal(win.__elapsedWithin(1000, 5000, 500), false, '未来时间戳不在窗口内');
  assert.equal(win.__elapsedWithin(1000, 5000, 2000), true, '正常在窗口内');
});

// 收敛复核 BUG-02~05：批量替换遗漏的 4 处同源判据
test('BUG-02~05：遗漏的 4 处裸减法已补齐', () => {
  const doc = src('src/harness/doctor/index.js');
  assert.match(doc, /withinWindow\(store\.lastRunAt \|\| 0, 5 \* 60 \* 1000\)/);
  assert.doesNotMatch(doc, /Date\.now\(\) - \(store\.lastRunAt \|\| 0\)/);
  const su = src('src/self-update.js');
  assert.match(su, /expiredSince\(lastDataAt, stallMs\)/);
  const cw = src('src/cache-warm.js');
  assert.match(cw, /expiredSince\(s\.at, 24 \* 3600 \* 1000\)/);
  const st = src('plugins/mem-layered/lib/store.js');
  assert.match(st, /withinWindow\(this\.lastStateSaveAt \|\| 0, 30000, now\)/);
});

// 最后 12 处同类残留清零（收敛复核第五节）
test('残留清零：stats/account-pool/image-cache/market/orchestrator/usage-stats/video-reader', () => {
  const st = src('plugins/mem-layered/lib/stats.js');
  assert.match(st, /expiredSince\(this\.lastFlushAt, FLUSH_INTERVAL_MS\)/);
  const ap = src('plugins/account-pool/index.js');
  assert.match(ap, /withinWindow\(prevLimitedAt, cooldownMs, now\)/);
  const ic = src('src/image-cache.js');
  assert.match(ic, /expiredSince\(Number\(v\.ts \|\| 0\), MAX_AGE_MS, now\)/);
  const mk = src('src/market.js');
  assert.match(mk, /expiredSince\(parsed\.at, MARKET_DISK_TTL_MS\)/);
  const orch = src('src/orchestrator.js');
  assert.match(orch, /withinWindow\(cachedNow\.checkedAt \|\| 0, MUTE_CACHE_TTL_MS, now\)/);
  assert.match(orch, /expiredSince\(this\.#muteReverifyAt\.get\(chatKey\) \|\| 0, MUTE_REVERIFY_MS, now\)/);
  assert.match(orch, /expiredSince\(ban\.notedAt \|\| 0, MUTE_REVERIFY_MS, now\)/);
  const us = src('src/usage-stats.js');
  assert.match(us, /withinWindow\(usageRowsCache\.at, USAGE_CACHE_TTL_MS\)/);
  assert.match(us, /expiredSince\(v\.at, USAGE_STATS_CACHE_TTL_MS, now\)/);
  const vr = src('src/video-reader.js');
  assert.match(vr, /withinWindow\(this\._lastCachePruneAt \|\| 0, 10 \* 60 \* 1000, now\)/);
});

// 最终收敛复核 NEW-01~03 + 6 处 cutoff 残留
test('NEW-01~03：orchestrator/sender 最后 3 处裸减法已清', () => {
  const orch = src('src/orchestrator.js');
  assert.match(orch, /withinWindow\(st\.lastConsolidatedAt \|\| 0, minInterval\)/);
  assert.match(orch, /withinWindow\(wakeStartedAt, TIME_BUDGET\)/);
  assert.match(orch, /expiredSince\(wakeStartedAt, TIME_BUDGET\)/);
  assert.doesNotMatch(orch, /Date\.now\(\) > wakeReqBudget\.deadline/);
  const sd = src('src/sender.js');
  assert.match(sd, /withinWindow\(at, ownWin, now\)/, '去重清理按条目自己的窗口做时钟安全判定');
  assert.doesNotMatch(sd, /expiredSince\(t, win, now\)/, '不得再按本次调用的短窗口清理长窗口条目');
});

test('cutoff 模式 6 处已改为 elapsed 判据', () => {
  const mc = src('plugins/media-download/media-common.js');
  assert.match(mc, /expiredSinceFile\(mtimeMs, maxAgeMs\)/);
  const gi = src('plugins/mem-layered/lib/gist.js');
  assert.match(gi, /!expiredSince\(Number\(g\.evictedAt\) \|\| 0, days \* 86400000, now\)/);
  const ij = src('plugins/mem-layered/lib/inject.js');
  assert.match(ij, /expiredSince\(at, 6 \* 3600000\)/);
  const st = src('plugins/mem-layered/lib/store.js');
  assert.match(st, /!expiredSince\(when, Number\(forgetAfterDays\) \* 86400000, now\)/);
  const ic = src('src/image-cache.js');
  assert.match(ic, /orphanExpired\(st\.mtimeMs\)/);
});

// 全面复盘 P3-1：轮次耗尽提醒在同一唤醒内只注入一次
test('P3-1：轮次提醒一次唤醒只注入一条（行为模拟）', () => {
  const roundsReminderText = (left) => `【系统提醒】工具调用轮次只剩 ${left} 轮。`;
  // 复刻修复后的逻辑：一次性标志
  let used = false;
  const injected = [];
  const maxRounds = 5;
  let sent = 0;
  for (let round = 0; round < maxRounds; round++) {
    const left = maxRounds - round;
    if (!used && left <= 3 && left > 0 && sent === 0) {
      used = true;
      injected.push(roundsReminderText(left));
    }
  }
  assert.equal(injected.length, 1, '最后 3 轮只应注入 1 条提醒');
  assert.match(injected[0], /只剩 3 轮/, '首次命中即注入，取最早的提醒');
  // 源码层确认标志存在
  const orch = src('src/orchestrator.js');
  assert.match(orch, /let roundsReminderUsed = false/);
  assert.match(orch, /!roundsReminderUsed && roundsLeft <= 3/);
  assert.match(orch, /roundsReminderUsed = true/);
});
