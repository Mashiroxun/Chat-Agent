// 致命异常对话框的一次性闸门（2026-12-04）。
//
// 背景（群友反馈「点开始聊天后无限弹 node 环境弹窗」）：
//   main.js 的 uncaughtException 处理器会弹一个「QQ Agent 发生未捕获错误」原生框，
//   框里的 detail 是完整堆栈 —— 里面满是 `node:internal/…` / `node:fs` 之类的行，
//   用户看到的就是一个「node 环境」弹窗。
//
//   问题在于这个处理器**没有防重入**：Electron 的 showDialog 是异步的，第一个框
//   还开着的时候进程并不会立刻退出。如果异常发生在 setInterval / 事件回调里（很常见：
//   窗口已销毁还去调它的方法、后台定时任务读到半截配置……），下一拍又抛一次，
//   处理器就再弹一个框 —— 一秒钟一个，看起来就是「无限弹」。
//
//   这里只做一件事：第一次异常认领「弹出并退出」的资格；之后的异常只写日志，
//   不再叠框。判定抽成纯函数模块，方便在 node --test 里直接验证（main.js 本身
//   依赖 electron，跑不起来）。
export function createFatalGuard() {
  let claimed = false;
  let seen = 0;
  return {
    /**
     * 认领一次「负责弹框并退出」的资格。
     * @returns {boolean} true = 本次由调用方弹框；false = 已经处理过，调用方只记日志。
     */
    claim() {
      seen += 1;
      if (claimed) return false;
      claimed = true;
      return true;
    },
    /** 是否已经有异常认领过退出流程。 */
    get claimed() { return claimed; },
    /** 累计看到的致命异常次数（含只记日志的那些）。 */
    get count() { return seen; }
  };
}
