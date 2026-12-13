// 2026-12-06：Electron 自激/重复触发专项回归。
//
// 本文件只覆盖 electron/** 里"同一条事件链会把自己再触发一次"的路径：
//   1. did-fail-load 后 Chromium 错误页也会发 did-finish-load —— 旧实现把
//      did-finish-load 一律当成功、清零重试/崩溃预算，形成无限重载循环；
//   2. giveUpWatchdog 每 10 分钟重置预算，原生框又不响应自动关闭 —— 会叠框；
//   3. unresponsive 绕过看门狗静默期/重入守卫；
//   4. 已销毁/已被替换窗口的迟到重试定时器同步抛错 → uncaughtException 致命框；
//   5. 桌宠 start 中段失败不回收定时器/IPC，下一次重试反而重复注册。
//
// 前三项的核心判定做成纯函数（navigation-outcome.js）可直接执行；其余是
// 接线契约，沿用本仓库既有的源码断言方式。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createLoadOutcomeTracker } from '../electron/navigation-outcome.js';
import { scheduleAutoClose } from '../electron/dialog-timer.js';
import { helperLockOwnedBy } from '../electron/self-update-apply.js';
import { writeHelperLock } from '../src/self-update.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// ── 1. 错误页 finish 不能清预算 ───────────────────────────────────────────
test('navigation-outcome：did-fail-load 后的 finish 不算成功，重试预算不会被错误页清零', () => {
  const t = createLoadOutcomeTracker();
  assert.equal(t.consumeFinish(), true, '没有失败记录的 finish 是真正成功');
  assert.equal(t.pendingFailures, 0);

  t.markFailure();
  assert.equal(t.pendingFailures, 1);
  assert.equal(t.consumeFinish(), false, '失败后紧跟的 finish 是 Chromium 错误页');
  assert.equal(t.pendingFailures, 0);

  assert.equal(t.consumeFinish(), true, '下一次真正的成功 finish 才恢复预算');
});

test('navigation-outcome：连续失败按一一对应消费，不会少清/多清', () => {
  const t = createLoadOutcomeTracker();
  t.markFailure();
  t.markFailure();
  assert.equal(t.consumeFinish(), false);
  assert.equal(t.consumeFinish(), false);
  assert.equal(t.pendingFailures, 0);
  assert.equal(t.consumeFinish(), true);
});

test('navigation-outcome：窗口重建 reset 丢弃旧窗口的失败记录', () => {
  const t = createLoadOutcomeTracker();
  t.markFailure();
  assert.equal(t.pendingFailures, 1);
  t.reset();
  assert.equal(t.pendingFailures, 0);
  assert.equal(t.consumeFinish(), true);
});

test('navigation-outcome：没有 finish 的失败不会污染下一次成功加载', () => {
  const t = createLoadOutcomeTracker();
  // 2026-12-06 实测：ERR_CONTENT_LENGTH_MISMATCH (-354) 只发 did-fail-load，
  // 后面没有 did-finish-load。旧计数会一直挂着，使下一次真正成功的 finish 被
  // 当成错误页 —— 预算永远不清、旧重试定时器还会打断新页面。
  t.markFailure();
  t.reset();                                   // 下一个成功导航 did-navigate 清旧账
  assert.equal(t.consumeFinish(), true, '新导航的成功 finish 必须恢复预算');
});

test('模拟主窗口连续 10 轮 fail→finish：重试预算持续累加，不会被错误页清零', () => {
  const t = createLoadOutcomeTracker();
  let retries = 0;
  for (let i = 0; i < 10; i += 1) {
    t.markFailure();
    retries += 1;                       // did-fail-load 的计数
    assert.equal(t.consumeFinish(), false);
    // 旧逻辑在这里 `retries = 0`，所以 5 次上限永远到不了；新逻辑保持累加。
    assert.equal(t.consumeFinish(), true, '下一轮真正的成功 finish 才会恢复');
    if (retries > 5) break;
  }
  assert.ok(retries >= 5, '错误页 finish 不能把重试预算提前清零');
});

test('dialog-timer：超时动作只执行一次，定时器被清掉，之后 Promise 收场不再重复', async () => {
  const timers = [];
  const cleared = [];
  let actions = 0;
  let resolveDialog;
  const p = new Promise((resolve) => { resolveDialog = resolve; });
  scheduleAutoClose(p, {
    autoCloseMs: 100,
    timeoutAction: () => { actions += 1; },
    setTimer: (fn) => { timers.push(fn); return 7; },
    clearTimer: (id) => { cleared.push(id); }
  });
  assert.equal(timers.length, 1, '必须且只能挂一个超时定时器');
  timers[0]();
  assert.equal(actions, 1, '超时动作执行一次');
  assert.deepEqual(cleared, [7], '超时收场必须清定时器');
  resolveDialog();
  await p;
  await Promise.resolve();
  assert.equal(actions, 1, '用户随后点掉框不能再触发第二次动作');
});

test('dialog-timer：用户先点掉框会清定时器；Promise 拒绝也不会留下未处理拒绝', async () => {
  const cleared = [];
  let actions = 0;
  let rejectDialog;
  const p = new Promise((_resolve, reject) => { rejectDialog = reject; });
  scheduleAutoClose(p, {
    autoCloseMs: 100,
    timeoutAction: () => { actions += 1; },
    setTimer: () => 9,
    clearTimer: (id) => { cleared.push(id); }
  });
  rejectDialog(new Error('parent destroyed'));
  await p.catch(() => {});
  await Promise.resolve();
  assert.deepEqual(cleared, [9], '拒绝收场也要清定时器');
  assert.equal(actions, 0, '用户/窗口收场不应再执行退出动作');
});

test('main.js：did-finish-load 必须先消费 loadOutcome，再清重试/崩溃预算', () => {
  const src = read('electron/main.js');
  const start = src.indexOf("mainWindow.webContents.on('did-finish-load'");
  assert.ok(start >= 0, '必须保留 did-finish-load 处理器');
  const seg = src.slice(start, src.indexOf("mainWindow.webContents.on('did-fail-load'", start));
  const consumeAt = seg.indexOf('const loadSucceeded = loadOutcome.consumeFinish();');
  const resetAt = seg.indexOf('loadFailRetries = 0;');
  assert.ok(consumeAt >= 0, '错误页 finish 必须被识别');
  assert.ok(seg.includes('if (!loadSucceeded) {'), '错误页 finish 不得进入清零分支');
  assert.ok(resetAt > consumeAt, '清零预算必须发生在确认成功之后');
  assert.match(seg, /rendererCrashCount = 0;/, '健康计时器仍负责恢复崩溃预算');
});

test('main.js：主框架提交新文档时丢弃上一个未 finish 的失败与旧定时器', () => {
  const src = read('electron/main.js');
  const finishAt = src.indexOf("mainWindow.webContents.on('did-finish-load'");
  const navAt = src.lastIndexOf("mainWindow.webContents.on('did-navigate'", finishAt);
  assert.ok(navAt >= 0 && navAt < finishAt, '清旧账必须在 did-finish-load 之前注册');
  const seg = src.slice(navAt, finishAt);
  assert.match(seg, /if \(!isCurrentWindow\(\)\) return;/, '旧窗口的迟到 did-navigate 不得刷新窗口');
  assert.match(seg, /loadOutcome\.reset\(\)/, '新文档提交必须丢弃上一个导航的失败记录');
  assert.match(seg, /clearWindowLoadTimers\(\)/, '旧导航的重试/崩溃重载定时器必须撤掉');
});

test('main.js：did-fail-load 记录失败、忽略 -3 主动取消、重试定时器只留一条', () => {
  const src = read('electron/main.js');
  const start = src.indexOf("mainWindow.webContents.on('did-fail-load'");
  const seg = src.slice(start, src.indexOf("mainWindow.webContents.on('render-process-gone'", start));
  assert.match(seg, /loadOutcome\.markFailure\(\)/, '主框架失败必须登记');
  assert.match(seg, /code === -3/, '主动取消不能计入重试');
  assert.match(seg, /if \(loadRetryTimer\) clearTimeout\(loadRetryTimer\)/, '每次失败先清旧定时器');
  assert.match(seg, /if \(!isCurrentWindow\(\) \|\| windowRef\.webContents\.isDestroyed\(\)\) return;/, '到点先确认窗口仍有效');
  assert.match(seg, /try \{\s*windowRef\.loadURL/, 'loadURL 必须包 try（已销毁窗口会同步抛）');
});

test('main.js：render-process-gone 排除退出/重建/旧窗口，重载定时器同样单飞', () => {
  const src = read('electron/main.js');
  const start = src.indexOf("mainWindow.webContents.on('render-process-gone'");
  const seg = src.slice(start, src.indexOf('mainWindow.webContents.on(\'unresponsive\'', start));
  assert.match(seg, /if \(quitting \|\| shuttingDown \|\| rebuilding\) return;/, '退出/重建态不得记崩溃');
  assert.match(seg, /if \(!isCurrentWindow\(\)\) return;/, '旧窗口迟到事件不得记到新窗口');
  assert.match(seg, /if \(crashReloadTimer\) clearTimeout\(crashReloadTimer\)/, '重载定时器单飞');
  assert.match(seg, /if \(!isCurrentWindow\(\) \|\| windowRef\.webContents\.isDestroyed\(\)\) return;/, '重载前复核窗口');
});

test('main.js：旧窗口的迟到 ready-to-show / finish 不会操作替身窗口', () => {
  const src = read('electron/main.js');
  const ready = src.slice(src.indexOf("mainWindow.once('ready-to-show'"), src.indexOf("mainWindow.webContents.on('did-finish-load'"));
  assert.match(ready, /mainWindow !== windowRef \|\| windowRef\.isDestroyed\(\)/, '先确认还是当前窗口');
  assert.match(ready, /try \{[\s\S]{0,200}windowRef\.show\(\)/, 'show 必须在 try 内');
  const finish = src.slice(src.indexOf("mainWindow.webContents.on('did-finish-load'"), src.indexOf("mainWindow.webContents.on('did-fail-load'"));
  assert.match(finish, /if \(!isCurrentWindow\(\)\) return;/, 'finish 先确认窗口归属');
  assert.match(finish, /try \{ mainWindow\?\.show\(\); \} catch/, 'show 必须包 try');
});

test('showWindow：窗口已销毁时也先清 windowHidden，重建后才能亮相', () => {
  const src = read('electron/main.js');
  const start = src.indexOf('function showWindow()');
  const seg = src.slice(start, src.indexOf('function buildTrayMenu()', start));
  const clearAt = seg.indexOf('windowHidden = false;');
  const createAt = seg.indexOf('createWindowWhenCoreReady();');
  assert.ok(clearAt >= 0 && clearAt < createAt, '重建分支前必须清 windowHidden');
});

// ── 2. 看门狗终态框单飞 ───────────────────────────────────────────────────
test('giveUpWatchdog：上一只原生框未收场时不再叠第二只', () => {
  const src = read('electron/main.js');
  const start = src.indexOf('function giveUpWatchdog(reason)');
  const seg = src.slice(start, src.indexOf('function suspendWatchdogBriefly', start));
  const gateAt = seg.indexOf('if (watchdogDialogOpen)');
  const showAt = seg.indexOf('showDialog({');
  assert.ok(gateAt >= 0, '必须有单飞闸门');
  assert.ok(showAt > gateAt, '先检查闸门再弹框');
  assert.match(seg, /watchdogDialogOpen = true;/);
  const releaseCount = (seg.match(/watchdogDialogOpen = false;/g) || []).length;
  assert.ok(releaseCount >= 3, '成功/拒绝/同步异常三条出口都要释放闸门');
  assert.ok(!seg.includes('autoCloseMs:'), '仍不得假装原生框能自动关闭');
});

test('relaunchForCompatMode：重复的兼容模式重启请求只排一次', () => {
  const src = read('electron/main.js');
  const start = src.indexOf('function relaunchForCompatMode(');
  const seg = src.slice(start, src.indexOf('// ── 健康启动哨兵', start));
  const gateAt = seg.indexOf('if (compatRelaunchScheduled)');
  const setAt = seg.indexOf('compatRelaunchScheduled = true;');
  const runAt = seg.indexOf('const run = () => {');
  assert.ok(gateAt >= 0, '必须有单飞闸门');
  assert.ok(setAt > gateAt && setAt < runAt, '先占位再排定 run');
  assert.match(seg, /return false;/, '重复请求返回 false');
  assert.match(seg, /quitting = true;[\s\S]{0,100}app\.exit\(0\);/, 'exit 前标记退出态');
});

test('healIfStuck：统一挡住退出/静默期/并发自愈，但用户再次启动可越过冷却', () => {
  const src = read('electron/main.js');
  const start = src.indexOf('async function healIfStuck');
  const seg = src.slice(start, src.indexOf('/** 自愈预算耗尽', start));
  assert.match(seg, /if \(quitting \|\| shuttingDown \|\| rebuilding\) return true;/, '退出/重建态不动作');
  assert.match(seg, /if \(Date\.now\(\) < resumeGraceUntil\) return true;/, '电源恢复宽限期对所有入口都生效');
  assert.match(seg, /if \(!userInitiated && Date\.now\(\) < watchdogSuppressedUntil\) return true;/, '自动入口在放弃自愈冷却期不动作');
  assert.match(seg, /if \(watchdogDialogOpen\) return true;/, '终态框未收场时不得 reload/重建其模态父窗');
  assert.match(seg, /if \(userInitiated\) watchdogSuppressedUntil = 0;/, '用户主动自愈应解除放弃自愈冷却');
  assert.match(seg, /if \(healInFlight\) return true;/, '单飞');
  assert.match(seg, /healInFlight = true;[\s\S]*finally \{[\s\S]*healInFlight = false;/, '必须 finally 释放');
  const second = src.slice(src.indexOf("app.on('second-instance'"), src.indexOf('/**\n * 页面活性探针', src.indexOf("app.on('second-instance'")));
  assert.match(second, /healIfStuck\('用户再次启动', probe\.state, \{ userInitiated: true \}\)/, '用户再次启动必须带 userInitiated');
});

test('unresponsive：走与看门狗 tick 同口径的静默期 + 可见性 + 单飞', () => {
  const src = read('electron/main.js');
  const start = src.indexOf("mainWindow.webContents.on('unresponsive'");
  const seg = src.slice(start, src.indexOf("mainWindow.webContents.on('responsive'", start));
  assert.match(seg, /if \(quitting \|\| shuttingDown \|\| rebuilding\) return;/);
  assert.match(seg, /Date\.now\(\) < resumeGraceUntil \|\| Date\.now\(\) < watchdogSuppressedUntil/);
  assert.match(seg, /if \(unresponsiveProbeInFlight\) return;/);
  assert.match(seg, /!windowJudgeable\(probe\)/, '隐藏/被遮挡时不下结论');
  assert.match(seg, /\.finally\(\(\) => \{ unresponsiveProbeInFlight = false; \}\)/, '单飞标志必须释放');
});

test('watchdogTick：跨 await 后确认仍是本轮窗口，不把旧探针套到替身窗口', () => {
  const src = read('electron/main.js');
  const start = src.indexOf('async function watchdogTick()');
  const seg = src.slice(start, src.indexOf('function startWidgetSync()', start));
  assert.match(seg, /const tickWindow = mainWindow;/, '捕获本轮窗口');
  assert.match(seg, /probePage\(tickWindow\)/, '探针必须打在本轮窗口上');
  const checks = seg.match(/mainWindow !== tickWindow \|\| tickWindow\.isDestroyed\(\)/g) || [];
  assert.ok(checks.length >= 4, `每个 await 恢复点都要复核，实际 ${checks.length} 处`);
});

test('小窗：300ms 配置轮询单例，退出清理时收掉，退出期不再建窗', () => {
  const src = read('electron/main.js');
  const start = src.indexOf('function startWidgetSync()');
  const seg = src.slice(start, start + 500);
  assert.match(seg, /if \(widgetSyncTimer\) return;/, '重复调用不能叠第二条轮询');
  assert.match(seg, /widgetSyncTimer\.unref\?\.\(\)/);
  const quit = src.slice(src.indexOf("app.on('before-quit'"), src.indexOf("app.on('before-quit'") + 1200);
  assert.match(quit, /if \(widgetSyncTimer\) \{ clearInterval\(widgetSyncTimer\); widgetSyncTimer = null; \}/);
  const create = src.slice(src.indexOf('function createWidgetWindow('), src.indexOf('function destroyWidgetWindow()'));
  assert.match(create, /if \(quitting \|\| shuttingDown\) return;/, '退出期不再新建小窗');
  const sync = src.slice(src.indexOf('function syncWidget('), src.indexOf('function widgetPushPrefs()'));
  assert.match(sync, /if \(quitting \|\| shuttingDown\) return;/, '退出期不再同步/重建小窗');
});

// ── 3. 桌宠 start 中段失败必须整组回收 ────────────────────────────────────
test('desktop-pet：start 整体 try/catch，失败走 host.close() 再允许重试', () => {
  const src = read('electron/desktop-pet.js');
  const start = src.indexOf('async start({ port, consoleToken');
  assert.ok(start >= 0);
  const seg = src.slice(start, src.indexOf('sync(nextState)', start));
  assert.match(seg, /const run = \(async \(\) => \{\s*try \{/, '整个启动链必须在 try 内');
  assert.match(seg, /\} catch \(error\) \{[\s\S]{0,400}try \{ host\.close\(\); \} catch/, '失败必须整组回收');
  assert.match(seg, /if \(cursorTimer\) \{ clearInterval\(cursorTimer\); cursorTimer = null; \}/, '重试前清旧轮询');
  assert.match(seg, /if \(serviceTimer\) \{ clearInterval\(serviceTimer\); serviceTimer = null; \}/);
});

test('desktop-pet：崩溃后的 800ms 重载定时器捕获窗口，不能 reload 新窗口', () => {
  const src = read('electron/desktop-pet.js');
  const start = src.indexOf("petWindow.webContents.on('render-process-gone'");
  const seg = src.slice(start, start + 2200);
  assert.match(seg, /const crashedWindow = petWindow;/, '必须捕获崩溃时的窗口');
  assert.match(seg, /petWindow !== crashedWindow/, '到点确认模块级引用仍是同一窗口');
  assert.match(seg, /rendererReloadTimer\.unref\?\.\(\)/, '释放引用');
  assert.match(src, /win\.on\('closed', clearTimers\)/, '子窗关闭要清恢复定时器');
});

test('desktop-pet：close 中单个插件/屏幕回调失败不能阻断后续清理', () => {
  const src = read('electron/desktop-pet.js');
  const start = src.indexOf('    close() {');
  const seg = src.slice(start, src.indexOf('    shutdown()', start));
  assert.match(seg, /try \{ if \(previousService\) previousService\.bindHost\?\.\(null\); \} catch/);
  assert.match(seg, /try \{ endDrag\(\); \} catch/);
  assert.match(seg, /for \(const channel of ipcHandlers\.splice\(0\)\) ipcMain\.removeHandler\(channel\);/, 'IPC 回收不能被前面失败跳过');
});

test('desktop-pet：高频 cursor/drag/display 回调自行收住销毁竞态异常', () => {
  const src = read('electron/desktop-pet.js');
  const cursor = src.slice(src.indexOf('cursorTimer = setInterval'), src.indexOf('cursorTimer = setInterval') + 900);
  assert.match(cursor, /try \{[\s\S]{0,500}petWindow\.getBounds\(\)[\s\S]{0,400}\} catch/);
  const drag = src.slice(src.indexOf('dragTimer = setInterval'), src.indexOf('dragTimer = setInterval') + 500);
  assert.match(drag, /try \{[\s\S]{0,300}tickDrag\(\)[\s\S]{0,200}\} catch/);
  const display = src.slice(src.indexOf('function displaysChanged()'), src.indexOf('function reconcileService()'));
  assert.match(display, /try \{[\s\S]{0,500}applyWindowGeometry\(true\)[\s\S]{0,300}\} catch/);
});

// ── 4. 更新失败提示的 Promise 必须有人接 ──────────────────────────────────
test('main.js：更新失败提示不再留下无人处理的 dialog Promise', () => {
  const src = read('electron/main.js');
  const start = src.indexOf("title: partial ? '更新失败：部分文件未还原'");
  assert.ok(start > 0);
  const seg = src.slice(start - 200, start + 700);
  assert.match(seg, /Promise\.resolve\(showDialog\(\{/, 'showDialog 必须被 Promise.resolve 包住');
  assert.match(seg, /\.catch\(\(\) => \{\}\)/, '拒绝必须被消费');
});

// ── 5. 更新助手：等 pid / 动文件前复核锁仍属于自己 ─────────────────────────
test('helperLockOwnedBy：只认自己 pid 的助手锁，锁缺失/被别人接管都返回 false', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-helper-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(helperLockOwnedBy(dir, process.pid), false, '没有锁不能当成自己持有');
  writeHelperLock(dir, 424242);
  assert.equal(helperLockOwnedBy(dir, 424242), true);
  assert.equal(helperLockOwnedBy(dir, process.pid), false, '别人的锁不能被本进程当成自己的');
});

test('self-update-apply：等待前后、替换前至少三次复核助手锁', () => {
  const src = read('electron/self-update-apply.js');
  const applyAt = src.indexOf('async function applyOnce');
  const seg = src.slice(applyAt, src.indexOf('/**\n * 判定结果文件里的', applyAt));
  const checks = seg.match(/if \(!helperLockOwnedBy\(rootDir\)\)/g) || [];
  assert.ok(checks.length >= 3, `等待前/等待后/替换前都要复核，实际 ${checks.length} 次`);
  assert.ok(seg.indexOf('if (!helperLockOwnedBy(rootDir))') < seg.indexOf('waitForPidExit(pid)'), '等待退出前先确认锁');
  assert.ok(seg.lastIndexOf('if (!helperLockOwnedBy(rootDir))') < seg.indexOf('const backupDir ='), '动 backup/staging 前再确认');
  assert.ok(seg.indexOf('if (!helperLockOwnedBy(rootDir))') < seg.indexOf('applyFullFromStaging'), '替换前确认');
});
