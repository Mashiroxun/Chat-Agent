// 高危 Node 内置模块的**单一来源**。
//
// 为什么单独抽出来：准入闸（plugin-loader.js）与自动生成扩展的闸门
// （harness/forge/gate.js）守的是同一面墙。历史上两处各写一份正则，结果
// 一边补了 `ws` / `dns` / `https`，另一边没补 —— forge 放行、加载器拒绝，
// 更糟的是内置模块升级后重算基线，下一次加载直接按“随包内容”免检。
//
// 这里只放“模块名”这一份事实；两处各自拼自己的分支语法。
// 顺序：fs 在 fs/promises 前，https? 同时覆盖 http / https。
// 2026-12-06：补 Electron 主进程内置模块。
//   · original-fs —— 绕过 asar 的 Node fs，等价于完整文件系统；
//   · electron —— 主进程 app/BrowserWindow/ipcMain 全能力，等价于主进程代码；
//   · @electron/remote —— 渲染进程访问主进程的桥。
export const DANGEROUS_MODULE_PATTERN = '(?:fs(?:\\/promises)?|original-fs|child_process|cluster|dgram|net|tls|http2|https?|dns|undici|ws|worker_threads|inspector|v8|vm|module|process|electron(?:\\/.*)?|@electron\\/remote(?:\\/.*)?)';

/** 便于测试/文档展示的名单（需与 DANGEROUS_MODULE_PATTERN 保持同口径）。 */
export const DANGEROUS_MODULE_NAMES = [
  'fs', 'fs/promises', 'original-fs', 'child_process', 'cluster', 'dgram', 'net', 'tls',
  'http2', 'http', 'https', 'dns', 'undici', 'ws',
  'worker_threads', 'inspector', 'v8', 'vm', 'module', 'process',
  'electron', '@electron/remote'
];
