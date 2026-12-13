// headless 入口：node src/server.js（不带 Electron 窗口，浏览器访问控制台）
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// ⚠️ app.js / composition 必须**动态 import**：src/config.js 在模块求值的瞬间
//    就把 DATA_DIR 固化了（process.env.QQ_AGENT_DATA_DIR || ROOT/data）。
//    静态 import 会让下面的 env 设置晚一步，等于没设 —— electron/main.js
//    里为同一件事也留了同样的注释。
import { resolveHeadlessDataDir } from './data-dir.js';

process.on('unhandledRejection', (error) => console.error('[未处理异常]', error));
// 未捕获异常后进程处于未定义状态（定时器丢失/连接悬空），记录后退出，
// 交给外层（systemd/脚本守护）重启 —— 只打印不退出会"半死不活"地挂着
process.on('uncaughtException', (error) => {
  console.error('[未捕获异常]', error);
  process.exit(1);
});

// 启动组合（0.4.9.2）：先解析 overrides/ 下的追加层，再交给 createApp。
// 层清单非法时明确失败，不静默降级到出厂实现。
const APP_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// 与桌面版共用同一份数据目录，并把结果打在启动首行 —— 以后再遇到
// 「插件没了 / 记忆空了」，一眼就能看出进程到底读的是哪套 data。
const resolvedDataDir = resolveHeadlessDataDir(APP_ROOT);
if (!process.env.QQ_AGENT_DATA_DIR) process.env.QQ_AGENT_DATA_DIR = resolvedDataDir.dir;
console.log(`[启动] DATA_DIR = ${resolvedDataDir.dir}（${resolvedDataDir.source}）`);
if (resolvedDataDir.warning) console.warn(`[启动] ${resolvedDataDir.warning}`);

// env 定型之后才允许加载业务模块（否则 config.js 读到的是旧目录）
const [{ createApp }, { loadComposition }] = await Promise.all([
  import('./app.js'),
  import('./composition/loader.js')
]);

let components = {};
let compositionReport = null;
let appRef = null;
let stopping = false;
// app.stop() 万一卡在某个 await 上，worker 会变成没有父进程、没有窗口、
// 却还占着 data-N 锁和端口的孤儿。15 秒是强制保险丝（主进程正常会在
// stopWorkersGracefully 超时后直接 taskkill，轮不到这里）。
const STOP_HARD_TIMEOUT_MS = 15_000;

/**
 * 统一优雅退出入口：/api/app/quit、父 PID watchdog、SIGINT/SIGTERM 共用。
 * 旧实现里 watchdog 直接调 app.stop()，不经过 stopping 闸门；SIGTERM 同时
 * 到达时会并行跑两遍清理。现在所有路径都从这里进，stopping 先置位保证幂等。
 */
function shutdown(reason) {
  if (stopping) return;
  stopping = true;
  console.log(`[退出] ${reason}，开始优雅停止`);
  const hardTimer = setTimeout(() => {
    console.error(`[退出] app.stop() ${STOP_HARD_TIMEOUT_MS}ms 未完成，强制结束进程`);
    process.exit(0);
  }, STOP_HARD_TIMEOUT_MS);
  hardTimer.unref?.();
  const stopApp = async () => {
    if (appRef && typeof appRef.stop === 'function') {
      await appRef?.stop?.();
      return;
    }
    // 极早期兜底（正常路径 appRef 在 createApp 后立即赋值）：保留直接
    // app.stop() 的调用形状，退出语义与历史版本一致。
    await app.stop();
  };
  Promise.resolve()
    .then(stopApp)
    .catch((error) => console.error('[退出] 关闭失败：', error))
    .finally(() => {
      clearTimeout(hardTimer);
      process.exit(0);
    });
}

try {
  const composition = await loadComposition({ appRoot: APP_ROOT });
  components = composition.components;
  compositionReport = composition;
  if (composition.errors.length) {
    console.error(`[启动组合] ${composition.errors.length} 个层/组件加载失败，已跳过：`);
    for (const item of composition.errors) {
      console.error(`  - ${item.dir}${item.key ? ` / ${item.key}` : ''}：${item.error}`);
    }
  }
} catch (error) {
  console.error('[启动组合] 加载失败：', error?.message ?? error);
  process.exit(1);
}

// 多账号 worker 的优雅退出入口：主进程退出时先 POST /api/app/quit，
// 由这里走 app.stop()（会话索引 / 存档 flush / 连接关闭）后再退出进程，
// 避免 Windows 上 taskkill /f 把最后一次落盘切掉。
components = {
  ...components,
  'app.quit': () => shutdown('收到 /api/app/quit')
};

const app = createApp({ components, composition: compositionReport });
appRef = app;
app.start().catch((error) => {
  console.error('[启动失败]', error);
  process.exit(1);
});

// 2026-12-10 多账号：主程序把 worker 拉起来时会带 QQ_AGENT_PARENT_PID。
// 父进程崩溃/被任务管理器结束时不会走 before-quit，worker 不能变成没有窗口、
// 没人管理的孤儿。这里每 5 秒探一次父 PID，父进程没了就优雅退出。
const parentPid = Number(process.env.QQ_AGENT_PARENT_PID) || 0;
if (parentPid > 0) {
  const parentWatch = setInterval(() => {
    try {
      process.kill(parentPid, 0);
    } catch {
      clearInterval(parentWatch);
      shutdown('父进程已不存在');
    }
  }, 5000);
  parentWatch.unref?.();
}

// r12 修：instance-lock.js 的 registerLockCleanup() 已为 SIGINT 和 SIGTERM 都挂了
// "什么都不做、只留 30s 保险丝"的监听器 —— 它会覆盖 Node 对 SIGTERM 的默认终止行为。
// 原来这里只处理 SIGINT，于是 headless 模式收到 SIGTERM（systemd stop / docker stop /
// kill 默认信号）时 app.stop() 根本不会被调用：会话索引与存档不落盘、协议端子进程变孤儿、
// 30s 后保险丝以 exit(1) 误报崩溃。补上与 SIGINT 对称的 SIGTERM，stopping 保证幂等。
process.on('SIGINT', () => { shutdown('SIGINT'); });
process.on('SIGTERM', () => { shutdown('SIGTERM'); });
