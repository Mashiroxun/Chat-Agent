/* 2026-12-06：全局按下反馈兜底。
 *
 * 主界面的按钮大多有 :active，但自绘的 div / span / label（会话行、下拉项、
 * 模型行、白名单选择行、工具分类、用量条形……）不一定有伪类可用，也无法靠
 * 一个通用选择器覆盖。这里在 pointerdown 时给“点击目标”加 .qa-pressed，
 * 由 09-click-feedback.css 做 80ms 的淡出；pointerup / pointercancel / 140ms
 * 后自动移除。
 *
 * 约束：
 *   · 只处理左键 / 触摸（button 0），不改 preventDefault，不阻止原有事件；
 *   · 标准 button / a / role / onclick / .clickable 优先取 closest，避免点在
 *     图标/文字子节点上只闪子节点；
 *   · 其余元素只在 computed cursor 为 pointer 时才处理（拖动柄 grab 不闪）；
 *   · disabled / aria-disabled 不处理；水印层是 pointer-events:none，不会进来。
 */
(function () {
  'use strict';
  var STANDARD = 'button, a[href], [role="button"], [role="tab"], [role="menuitem"], [onclick], .clickable';
  var last = null;
  var timer = 0;

  function clear() {
    if (last) {
      try { last.classList.remove('qa-pressed'); } catch (e) { /* 节点已移除 */ }
      last = null;
    }
    if (timer) { clearTimeout(timer); timer = 0; }
  }

  function targetOf(e) {
    var t = e.target;
    if (!t || t.nodeType !== 1) return null;
    var el = null;
    try { el = t.closest ? t.closest(STANDARD) : null; } catch (e) { el = null; }
    if (!el) {
      try {
        if (window.getComputedStyle(t).cursor === 'pointer') el = t;
      } catch (e) { el = null; }
    }
    if (!el) return null;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return null;
    if (el.closest && el.closest('.qa-watermark')) return null;
    return el;
  }

  document.addEventListener('pointerdown', function (e) {
    if (e.button !== 0) return;
    var el = targetOf(e);
    if (!el) return;
    clear();
    try { el.classList.add('qa-pressed'); } catch (e2) { return; }
    last = el;
    timer = setTimeout(clear, 140);
  }, { capture: true, passive: true });

  document.addEventListener('pointerup', clear, { capture: true, passive: true });
  document.addEventListener('pointercancel', clear, { capture: true, passive: true });
  window.addEventListener('blur', clear);
})();
