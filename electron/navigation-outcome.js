// 主框架导航结果跟踪（2026-12-06）。
//
// ── 为什么需要这个模块 ────────────────────────────────────────────────────
// Electron 在主框架加载失败时的真实事件顺序是：
//     did-fail-load（带错误码） → Chromium 提交错误页 → did-finish-load
// （electron/electron#40661 的修复说明、#2666 的实测输出都明确写了这一点：
//  `did-finish-load` 在失败后仍会为 chrome-error://chromewebdata 触发。）
//
// main.js 原来把每个 did-finish-load 都当成"加载成功"，在回调里直接把
// loadFailRetries / rendererCrashCount 清零。于是：
//   did-fail-load → 2s 后 loadURL → 再失败（先 fail 再 finish）→ 预算又被清零
// 5 次重试上限永远到不了，窗口在"连接失败页 ↔ 重新加载"之间每 2 秒循环一次。
// 渲染进程崩溃后的 1.5s 重载若也失败，同样会被错误页的 finish 重置，变成
// 1.5 秒一次的崩溃重载循环。
//
// 这个纯函数模块只做一件事：记录"尚未被对应 finish 消费的失败"。
// main.js 只在 consumeFinish() 返回 true 时清预算；错误页的 finish 只消费
// 一次失败记录，返回 false。这样重试/崩溃预算真正有上限。
//
// 为什么用计数而不是时间戳：重试间隔是 2→4→8→16 秒，任何固定时间窗都可能
// 在慢重试时被跨过；计数与"每个失败导航对应一次 finish"的事件顺序直接对应。
// 若某次失败没有提交任何文档（Electron 不保证一定发 finish），计数会暂时多 1，
// 最多让紧接着的一次成功 finish 保守地不清预算，下一次成功再清 —— 方向是
// "宁可晚一轮恢复，也不无限循环"，符合崩溃自愈的安全取向。

export function createLoadOutcomeTracker() {
  let pendingFailures = 0;
  return {
    /** did-fail-load（仅主框架）时调用。 */
    markFailure() {
      pendingFailures += 1;
    },
    /**
     * did-finish-load 时调用。
     * @returns {boolean} true = 本次 finish 对应真正成功的导航，可以清零重试/崩溃预算；
     *                    false = 它只是 did-fail-load 之后的 Chromium 错误页。
     */
    consumeFinish() {
      if (pendingFailures > 0) {
        pendingFailures -= 1;
        return false;
      }
      return true;
    },
    /** 窗口重建/销毁时丢弃状态，防止旧窗口的失败记录污染新窗口。 */
    reset() {
      pendingFailures = 0;
    },
    get pendingFailures() {
      return pendingFailures;
    }
  };
}
