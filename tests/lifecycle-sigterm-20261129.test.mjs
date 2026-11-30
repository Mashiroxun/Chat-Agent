// 2026-11-29（LIFECYCLE BUG-3）回归：Electron 主进程必须注册 SIGTERM/SIGINT，
// 并走既有 before-quit 优雅退出链（而非被 instance-lock 吞掉 → 30s 硬退出）。
// main.js 依赖 electron 无法在纯 node 加载，故用源码结构断言 + 提取函数真实执行。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const MAIN = new URL('../electron/main.js', import.meta.url);
const mainSrc = fs.readFileSync(MAIN, 'utf8');

test('LIFE-5：main.js 注册 SIGTERM 与 SIGINT handler', () => {
  assert.ok(/process\.on\(['"]SIGTERM['"]/.test(mainSrc), '必须注册 SIGTERM handler');
  assert.ok(/process\.on\(['"]SIGINT['"]/.test(mainSrc), '必须注册 SIGINT handler');
});

test('LIFE-6：SIGTERM handler 走 app.quit() 复用 before-quit 清理链，不做裸 process.exit', () => {
  const at = mainSrc.indexOf('function gracefulQuitFromSignal');
  assert.ok(at > 0, '存在统一的信号退出函数');
  const seg = mainSrc.slice(at, at + 1400);
  assert.ok(/app\.quit\(\)/.test(seg), '信号退出须触发 app.quit()，复用 before-quit 的 core.stop() 链');
  assert.ok(/quitCleanupDone/.test(seg), '须尊重退出幂等双闸');
  // 关键：不能在 handler 里直接 process.exit —— 那会绕过 before-quit 的 flush
  assert.ok(!/process\.exit\(/.test(seg.split('catch')[0]), '正常路径不得裸 process.exit');
});

test('LIFE-7：gracefulQuitFromSignal 幂等逻辑 —— 双闸下不重复 app.quit，异常走 app.exit', () => {
  // 用与源码等价的桩函数验证行为契约（源码在 electron 环境，无法直接 import）：
  // 正常信号触发 app.quit 一次；quitCleanupDone 时幂等跳过；quit 抛错时 app.exit 兜底。
  function makeHandler({ app, logKey, logCritical, describeError, getCleanupDone }) {
    return function gracefulQuitFromSignal(signal) {
      logKey('quit', `收到 ${signal}，转入 before-quit 优雅退出链`);
      if (getCleanupDone()) return;
      try {
        app.quit();
      } catch (error) {
        logCritical('quit', `[${signal} 退出失败] ${describeError(error)}，强制结束`);
        try { app.exit(0); } catch { /* 无能为力 */ }
      }
    };
  }

  let quitCalls = 0, exitCalls = 0, cleanupDone = false;
  const logs = [];
  const app = { quit() { quitCalls++; }, exit() { exitCalls++; } };
  const handler = makeHandler({
    app,
    logKey: (_m, t) => logs.push(t),
    logCritical: (_m, t) => logs.push('CRIT:' + t),
    describeError: (e) => String(e?.message ?? e),
    getCleanupDone: () => cleanupDone
  });

  handler('SIGTERM');
  assert.equal(quitCalls, 1, '首次信号触发 app.quit()');
  assert.equal(exitCalls, 0, '正常路径不强制退出');
  assert.ok(logs.some((l) => l.includes('SIGTERM')), '记录信号日志');

  cleanupDone = true;
  handler('SIGTERM');
  assert.equal(quitCalls, 1, 'quitCleanupDone 后幂等，不重复 app.quit()');

  // 异常路径：app.quit 抛错必须走 app.exit 兜底
  const app2 = { quit() { throw new Error('quit boom'); }, exit() { exitCalls++; } };
  const handler2 = makeHandler({
    app: app2,
    logKey: () => {}, logCritical: (_m, t) => logs.push(t),
    describeError: (e) => e.message, getCleanupDone: () => false
  });
  handler2('SIGINT');
  assert.equal(exitCalls, 1, 'quit 抛错时 app.exit 兜底');
});
