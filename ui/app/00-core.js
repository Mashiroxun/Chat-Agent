// QQ Agent 控制台前端：会话式（每次运行 = 一个会话）。
// ── 本文件是 12 段拆分（M9）中的第 1 段：基础层（工具函数 / state / 主题 / 峰谷 / 滑条）。
//    拆分原则：所有段都是**普通脚本**（无 import/export），按 index.html 里的 defer 顺序
//    执行；跨段共享的顶层 let/const 是全局词法绑定，语义与原单文件完全一致。
//    vendor 模块（tier-slider / price-match）由 /app.js（ESM 桥）挂到 window 上。
'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/* ── 2026-12-10 可访问性基础工具 ───────────────────────────────────────────
   1) 表单 label → 控件关联：设置/连接/记忆页大量模板是
      `<div class="field"><label>名称</label><input id="…"></div>`，没有 for。
      弹窗层 08-modals 已有一份局部补全；这里做全站版（含动态渲染）。
   2) 字段级错误：aria-invalid + aria-describedby + role=alert，并聚焦。
   3) 读屏播报：用于键盘排序等没有视觉 toast 的状态变化。 */
let __qaFieldSeq = 0;

/** 找 label 后面“唯一”的控件：直接兄弟，或兄弟容器里恰好一个控件。 */
function __qaNextSiblingControl(lb) {
  const next = lb.nextElementSibling;
  if (!next) return null;
  const sel = 'input:not([type="hidden"]), select, textarea';
  if (next.matches && next.matches(sel)) return next;
  if (!next.querySelectorAll) return null;
  const list = next.querySelectorAll(sel);
  return list.length === 1 ? list[0] : null;
}

function qaAssociateFieldLabels(root = document) {
  const scope = root && root.querySelectorAll ? root : document;
  const fields = [];
  if (scope.matches && scope.matches('.field')) fields.push(scope);
  if (scope.querySelectorAll) scope.querySelectorAll('.field').forEach((f) => fields.push(f));
  // 1) .field 内：label 与控件直接关联；不再用 WeakSet 永久跳过 ——
  //    同一 .field 里控件被替换时，下一次调用会把 for 修到新控件（R-05）。
  for (const f of fields) {
    const lb = f.querySelector(':scope > label');
    const ctrl = f.querySelector('input:not([type="hidden"]), select, textarea');
    if (!lb || !ctrl) continue;
    if (!ctrl.id) ctrl.id = 'qa-f-' + (++__qaFieldSeq);
    if (lb.getAttribute('for') !== ctrl.id) lb.setAttribute('for', ctrl.id);
  }
  // 2) 非 .field 的兄弟式 label：<label>名称</label><input>，或 label 后跟
  //    只含一个控件的容器（R-02）。
  const labels = [];
  if (scope.matches && scope.matches('label')) labels.push(scope);
  if (scope.querySelectorAll) scope.querySelectorAll('label').forEach((lb) => labels.push(lb));
  for (const lb of labels) {
    const ctrl = __qaNextSiblingControl(lb);
    if (!ctrl) continue;
    // 已有 for 且目标存在 → 不动；目标不存在（控件被换掉）→ 修到新控件。
    const forId = lb.getAttribute('for');
    if (forId && document.getElementById(forId)) continue;
    // 隐式包裹（label 里有控件）不重复加 for，原生语义已足够。
    if (lb.querySelector('input:not([type="hidden"]), select, textarea')) continue;
    if (!ctrl.id) ctrl.id = 'qa-f-' + (++__qaFieldSeq);
    lb.setAttribute('for', ctrl.id);
  }
}

/** 给一个控件挂字段级错误：就地插入错误文本、标 invalid、聚焦。 */
function qaFieldError(input, message) {
  if (!input) return null;
  const host = input.closest('.field') || input.parentElement;
  if (!host) return null;
  let err = host.querySelector(':scope > .qa-field-error');
  if (!err) {
    err = document.createElement('div');
    err.className = 'qa-field-error';
    err.id = 'qa-field-err-' + (++__qaFieldSeq);
    err.setAttribute('role', 'alert');
    // 插到“输入控件所在行”的后面，而不是 .field 最末尾 ——
    // 添加会话弹窗的 .field 里还有一长串候选列表，错误提示不能沉到列表底部。
    let anchor = input;
    while (anchor.parentElement && anchor.parentElement !== host) anchor = anchor.parentElement;
    if (anchor.parentElement === host) host.insertBefore(err, anchor.nextSibling);
    else host.appendChild(err);
  }
  err.textContent = message || '请检查这一项';
  input.setAttribute('aria-invalid', 'true');
  const ids = new Set(String(input.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean));
  ids.add(err.id);
  input.setAttribute('aria-describedby', [...ids].join(' '));
  if (!input.__qaErrBound) {
    input.__qaErrBound = true;
    input.addEventListener('input', () => qaClearFieldError(input));
    input.addEventListener('change', () => qaClearFieldError(input));
  }
  try { input.focus({ preventScroll: false }); } catch { /* ignore */ }
  return err;
}

function qaClearFieldError(input) {
  if (!input) return;
  input.removeAttribute('aria-invalid');
  const ids = String(input.getAttribute('aria-describedby') || '')
    .split(/\s+/).filter(Boolean).filter((id) => !id.startsWith('qa-field-err-'));
  if (ids.length) input.setAttribute('aria-describedby', ids.join(' '));
  else input.removeAttribute('aria-describedby');
  const host = input.closest('.field') || input.parentElement;
  host?.querySelector(':scope > .qa-field-error')?.remove();
}

/** 读屏专用播报（视觉上不可见）。 */
function qaAnnounce(message) {
  let el = document.getElementById('qa-sr-live');
  if (!el) {
    el = document.createElement('div');
    el.id = 'qa-sr-live';
    el.className = 'qa-sr-only';
    el.setAttribute('aria-live', 'polite');
    el.setAttribute('aria-atomic', 'true');
    document.body.appendChild(el);
  }
  el.textContent = '';
  setTimeout(() => { el.textContent = String(message == null ? '' : message); }, 40);
}

window.qaAssociateFieldLabels = qaAssociateFieldLabels;
window.qaFieldError = qaFieldError;
window.qaClearFieldError = qaClearFieldError;
window.qaAnnounce = qaAnnounce;

/* 先补首屏，再监听后续 innerHTML 渲染（设置页/连接页/弹窗/记忆页）。 */
(function initQaFieldLabels() {
  qaAssociateFieldLabels(document);
  if (typeof MutationObserver !== 'function') return;
  const queue = new Set();
  let scheduled = false;
  const flush = () => {
    scheduled = false;
    const list = [...queue];
    queue.clear();
    for (const f of list) qaAssociateFieldLabels(f);
  };
  const obs = new MutationObserver((muts) => {
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (!n || n.nodeType !== 1) continue;
        // 2026-12-10 复核：除 .field 外，也处理非 .field 的兄弟式 label（R-02）；
        // 控件晚于 label 插入时，把父容器也排一次，修掉可能过期的 for（R-05）。
        if (n.matches && n.matches('.field, label')) queue.add(n);
        if (n.querySelectorAll) n.querySelectorAll('.field, label').forEach((f) => queue.add(f));
        if (n.matches && n.matches('input, select, textarea') && n.parentElement) queue.add(n.parentElement);
      }
    }
    if (!queue.size || scheduled) return;
    scheduled = true;
    requestAnimationFrame(flush);
  });
  obs.observe(document.body, { childList: true, subtree: true });
})();

/**
 * 取第一个"用户可见字符"做头像首字。
 * `String(x).slice(0,1)` 会把 emoji（占 2 个 UTF-16 单元）劈成半个代理对，
 * esc() 又不会修复它 —— 昵称以 emoji 开头的群友，头像位就是一个 `�`。
 */
function firstGrapheme(str, fallback = '') {
  const s = String(str ?? '').trim();
  if (!s) return fallback;
  return Array.from(s)[0] || fallback;
}

/** 按"用户可见字符"截断（同上：不要用 slice 切代理对）。 */
function clipChars(str, n) {
  const chars = Array.from(String(str ?? ''));
  const limit = Math.max(0, Number(n) || 0);
  return chars.length <= limit ? chars.join('') : chars.slice(0, limit).join('');
}

// ── 活性心跳（R69）─────────────────────────────────────────────────────────
// 主进程的看门狗（electron/main.js 的 probePage）每 5 秒读一次 window.__qaBeat：
// 只要它在递增，就说明渲染主线程还在正常跑。
//
// 为什么需要它：有一类僵死是"JS 还活着、但界面已经冻住"（渲染/合成层面），
// 这类故障 render-process-gone 不会触发、appReady 之类的启动标志也恒为真，
// 只有"心跳还在不在动"能把它和正常工作区分开。
//
// ⚠️ 窗口隐藏时 Chromium 会节流甚至暂停定时器，心跳会停 —— 这是正常的，
//    所以主进程只在窗口可见时才拿它做判定（缩到托盘不会误判成僵死）。
window.__qaBeat = 0;
setInterval(() => { window.__qaBeat = (window.__qaBeat || 0) + 1; }, 1000);

// ── 后台降载（r93）────────────────────────────────────────────────────────
// 窗口隐藏/被遮挡时给 <html> 挂 .qa-bg，style.css 末尾那一段据此把**装饰性**
// infinite 动画（骨架 shimmer、各类 spinner、? 主题的 VHS 扫描线等，共 19 处）
// 统一改成 animation-play-state: paused。
//
// 为什么需要：R76 为了让"被遮挡时不误判僵死"关掉了 backgroundThrottling，
// 代价是页面在后台照样全速跑动画 —— 笔记本上实打实耗电，集显机上还会与
// 合成器抢资源、表现为偶发掉帧。可见时行为逐帧不变（class 只在隐藏时挂）。
document.addEventListener('visibilitychange', () => {
  document.documentElement.classList.toggle('qa-bg', document.hidden === true);
});

// 列表分页：一次渲染多少条 / 滚到底部再追加多少条
const SESSION_PAGE = 50;      // 会话页：一次渲染多少条
const SESSION_KEEP = 400;     // 会话页：内存里最多保留多少条（与请求量一致）
const CHAT_MSG_PAGE = 500;    // 存档页：首次加载条数
const CHAT_MSG_MORE = 200;    // 存档页：每次滚动追加

// ── 峰谷时段预设 ──────────────────────────────────────────────────────────
// 内置作息模板（一键填充时段+档位）+ 一份用户自定义（custom）。
// sliderPos 口径：0~100（10=仅艾特，100=全响应），与峰谷设置页输入框一致。
const PEAK_PRESETS = {
  // 2026-10-23：预设标签补「计费」二字 —— 这个功能的动机是**省钱**（部分厂商高峰时段
  // token 更贵），不是作息习惯。原先只写"高峰"，新人会以为是"群聊高峰时间"。
  workbuddy: { label: 'workbuddy（早 8~晚 11 计费高峰）',
    peak: { start: '08:00', end: '23:00', sliderPos: 10 }, valley: { start: '23:00', end: '08:00', sliderPos: 100 } },
  deepseek: { label: 'deepseek（早 9~晚 6 计费高峰）',
    peak: { start: '09:00', end: '18:00', sliderPos: 10 }, valley: { start: '18:00', end: '09:00', sliderPos: 100 } }
};

/** 预设下拉的选项列表：内置 2 个 + 自定义（有才显示）。 */
function peakPresetOptions(ps) {
  const out = Object.entries(PEAK_PRESETS).map(([k, v]) => [k, v.label]);
  const cu = ps?.custom;
  if (cu?.peak?.start) {
    out.push(['custom', `自定义（峰 ${cu.peak.start}~${cu.peak.end} @${cu.peak.sliderPos} / 其余时间 @${cu.valley?.sliderPos ?? 100}）`]);
  }
  return out;
}

/** 把预设套进当前表单（改 DOM 值，用户仍可继续微调后保存）。 */
function applyPeakPreset(key) {
  const p = PEAK_PRESETS[key] || state.config?.store?.peakSchedule?.custom;
  if (!p?.peak) return;
  // ⚠️ 设值后必须派发 input 事件：程序改 .value 不会触发监听，
  // 不派发的话时段字段的联动全停留在旧状态。
  const setVal = (sel, v) => {
    const el = $(sel);
    if (!el) return;
    el.value = v;
    try { el.dispatchEvent(new Event('input', { bubbles: true })); } catch { /* 旧环境无 Event 构造器时退化为只设值 */ }
  };
  setVal('#cfg-peak-start', p.peak.start);
  setVal('#cfg-peak-end', p.peak.end);
  // 档位点走自定义竖向滑条控制器（activeVSlider 在活跃设置弹窗打开时挂上）。
  // 高峰珠（档位低）与低谷珠（档位高）各就各位；applyValues 会触发一次
  // onChange 把值写进弹窗草稿 —— 刻度/区间带/说明文字随之刷新。
  const toSliderPos = (raw, fallback) => {
    if (raw === null || raw === undefined || raw === '') return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : fallback;
  };
  const peakPos = toSliderPos(p.peak.sliderPos, 0);
  const valleyPos = toSliderPos(p.valley?.sliderPos, 100);
  const hi = Math.min(peakPos, valleyPos);
  const lo = Math.max(peakPos, valleyPos);
  activeVSlider?.applyValues(lo, hi);
  const hint = $('#peak-preset-hint');
  if (hint) hint.textContent = key === 'custom' ? '已套用「自定义」。可继续微调，保存后生效。' : `已套用「${PEAK_PRESETS[key].label}」。可继续微调，保存后生效。`;
}

/* ═══ 自定义档位滑条（2026-09-19 竖向 / 2026-10-09 r34 改横向）═══
   从零实现的指针驱动滑条，**不用任何 <input type=range>** —— 原生 range 无法
   在同一条轨道上放两颗可独立抓取的珠子（两个 range 叠加只能点到最上面那个，
   这是当初实测踩过的坑）。控制器协议：
     createVSlider({ mount, dual, low, high, onChange, onInput })
       mount    挂载点元素
       dual     true = 双珠（峰谷），false = 单珠
       low/high 初始值（0~100，恒满足 low >= high；单珠只用 low）
       onChange 值变化回调 ({ low, high, byUser })
       onInput  拖动中高频回调（同参，可选）
     .setValues(low, high)   外部装值（不触发 onChange）
     .applyValues(low, high) 外部装值并**触发一次** onChange（预设套用用）
     .setDual(bool)          切换单/双珠形态（不触发 onChange）
     .setDisabled(bool)      只读态（分群模式但白名单为空）
     .destroy()              摘监听（弹窗关闭时调用）
   可访问性：容器 role=slider + aria-valuenow/min/max + 方向键步进（左右 1、
   PgUp/PgDn 10、Home/End 到端点）；双珠时 Tab 在两颗珠间切换，各自响应键盘。 */
let activeVSlider = null;   // 活跃设置弹窗当前打开的控制器实例（applyPeakPreset 要用）

function createVSlider({ mount, dual = false, low = 100, high = 10, onChange = null, onInput = null } = {}) {
  if (!mount) return null;
  const el = typeof mount === 'string' ? $(mount) : mount;
  if (!el) return null;

  el.classList.add('vslider2');
  el.setAttribute('role', 'slider');
  el.setAttribute('aria-orientation', 'horizontal');
  el.setAttribute('aria-valuemin', '0');
  el.setAttribute('aria-valuemax', '100');
  el.setAttribute('tabindex', '0');

  // DOM：轨道（渐变）+ 可选区间带 + 两颗珠（低谷彩珠 / 高峰灰珠）
  // ⚠️ r34 起改**横向**（照原型 v2 第 1046-1068 行的 .tier-slider + .tier-scale）：
  //    此前是竖向（bottom 锚点、轨道 300px），但改造层第 6 节把 `.vslider2` 和
  //    `.tier-slider`（横向 range）写在同一条规则里（height:6px / 背景 card-hi），
  //    竖向容器被一起压成 6px 横条 —— 轨道 12×6、右侧刻度 92×300，两者差 294px。
  el.innerHTML = `
    <div class="vs2-track"></div>
    <div class="vs2-band"></div>
    <div class="vs2-thumb vs2-low" tabindex="0" role="slider" aria-orientation="horizontal"
      aria-label="低谷时段档位（活跃）" aria-valuemin="0" aria-valuemax="100"></div>
    <div class="vs2-thumb vs2-high" tabindex="0" role="slider" aria-orientation="horizontal"
      aria-label="高峰时段档位（安静）" aria-valuemin="0" aria-valuemax="100"></div>`;
  const trackEl = el.querySelector('.vs2-track');
  const bandEl = el.querySelector('.vs2-band');
  const lowEl = el.querySelector('.vs2-low');
  const highEl = el.querySelector('.vs2-high');

  let lo = Math.min(100, Math.max(0, Number(low) || 0));
  let hi = Math.min(100, Math.max(0, Number(high) || 0));
  if (hi > lo) { const x = hi; hi = lo; lo = x; }
  let isDual = !!dual;
  let disabled = false;
  let dragging = null;         // 'low' | 'high' | null
  let destroyed = false;
  // 2026-10-23：珠心不再允许贴到 0% / 100% —— 那会让 18px 的视觉珠有一半跑到
  // 容器外（截图：拖到最左/最右时珠子被裁成半圆）。把珠心限制在 [R, 100%-R]，
  // 视觉上珠子边缘正好与轨道端点齐平，hover 放大也不会溢出。
  // R 取 12 = CSS 里 .vs2-thumb 的 margin-left:-12px（24px 热区的一半），
  // 这样连透明的热区也完整落在容器内。
  const THUMB_R = 12;
  // ⚠️ 必须写成 `calc(100% - 12px)` 而不是 `calc(100% + -12px)`：
  //    后者在 Chromium 里是无效值，会被静默丢弃（left 回落 auto → 珠子跳到 0）。
  const pctLeft = (v) => {
    const d = THUMB_R - (2 * THUMB_R * v) / 100;   // v=0 → +12；v=100 → -12
    return d >= 0 ? `calc(${v}% + ${d}px)` : `calc(${v}% - ${-d}px)`;
  };

  // ── 渲染 ──
  // 横向：珠心锚在值的位置（CSS 里 margin-left:-12px 把 left 锚点折回珠心）
  function render() {
    lowEl.style.left = pctLeft(lo);
    lowEl.setAttribute('aria-valuenow', String(Math.round(lo * 10) / 10));
    highEl.style.left = pctLeft(hi);
    highEl.setAttribute('aria-valuenow', String(Math.round(hi * 10) / 10));
    el.setAttribute('aria-valuenow', String(Math.round(lo * 10) / 10));
    highEl.style.display = isDual ? '' : 'none';
    if (isDual && lo > hi) {
      bandEl.style.display = '';
      // 区间带与两珠同一套映射：左端 = mapped(hi)，右端 = mapped(lo)
      bandEl.style.left = pctLeft(hi);
      bandEl.style.width = `calc(${lo - hi}% - ${(2 * THUMB_R * (lo - hi)) / 100}px)`;
    } else {
      bandEl.style.display = 'none';
    }
  }

  // ── 事件 ──
  function posFromEvent(e) {
    const rect = el.getBoundingClientRect();
    // left=0 在左（1 档端），100 在右（4 档端）。
    // 2026-10-23：与 pctLeft 互逆 —— 珠子中心只在 [R, width-R] 之间移动，
    // 指针映射也要按这段可用宽度算，否则拖到边缘时珠子与指针会差出 R 像素。
    const x = (e.touches?.[0] ?? e).clientX;
    const usable = Math.max(1, rect.width - 2 * THUMB_R);
    const raw = ((x - rect.left - THUMB_R) / usable) * 100;
    return Math.min(100, Math.max(0, raw));
  }

  function onDown(e) {
    if (disabled || destroyed) return;
    const pos = posFromEvent(e);
    // 抓取判定：离哪颗珠近抓哪颗；双珠重叠时优先低谷（彩珠在上层）
    const dLow = Math.abs(pos - lo);
    const dHigh = isDual ? Math.abs(pos - hi) : Infinity;
    dragging = dHigh < dLow ? 'high' : 'low';
    moveTo(dragging, pos, true);
    e.preventDefault();   // 阻止文本选中/触摸滚动
  }
  function onMove(e) {
    if (!dragging || disabled || destroyed) return;
    moveTo(dragging, posFromEvent(e), true);
    e.preventDefault();
  }
  function onUp() { dragging = null; }
  // 指针事件统一走 pointer 系列（鼠标+触摸+笔一套搞定），move/up 挂 window 才能拖出边界
  el.addEventListener('pointerdown', onDown);
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);

  function moveTo(which, pos, byUser) {
    if (which === 'high') {
      hi = pos;
      if (hi > lo) hi = lo;          // 高峰珠不能越过低谷珠（上界）
    } else {
      lo = pos;
      // 约束只在双珠时有意义：单珠模式下隐藏的高峰珠是"幽灵下界"，
      // 会把低谷珠锁死在初始位置以下（表现为"全局档位拖不动"，2026-09-19 修）。
      if (isDual && lo < hi) lo = hi;
      if (!isDual) hi = Math.min(hi, lo);   // 维持 lo >= hi 不变量（切双珠时干净）
    }
    render();
    if (byUser) {
      onInput?.({ low: lo, high: hi, byUser: true });
      onChange?.({ low: lo, high: hi, byUser: true });
    }
  }

  // 键盘：每颗珠各自响应方向键（可访问性硬要求）
  function keyFor(target, e) {
    const which = target === highEl ? 'high' : 'low';
    const step = e.shiftKey ? 10 : 1;
    let pos = which === 'high' ? hi : lo;
    switch (e.key) {
      case 'ArrowUp': case 'ArrowRight': pos += step; break;
      case 'ArrowDown': case 'ArrowLeft': pos -= step; break;
      case 'PageUp': pos += 10; break;
      case 'PageDown': pos -= 10; break;
      case 'Home': pos = 0; break;
      case 'End': pos = 100; break;
      default: return false;
    }
    e.preventDefault();
    moveTo(which, Math.min(100, Math.max(0, pos)), true);
    return true;
  }
  lowEl.addEventListener('keydown', (e) => keyFor(lowEl, e));
  highEl.addEventListener('keydown', (e) => keyFor(highEl, e));

  // 2026-10-23：构造完先画一次。此前初始位置要等调用方 setValues / moveTo 才生效，
  // 任何"创建后不立刻赋值"的入口都会看到两颗珠都停在最左端（实测 rect 落在 0%）。
  render();
  return {
    get values() { return { low: lo, high: hi }; },
    setValues(lowV, highV) {
      let nLo = Math.min(100, Math.max(0, Number(lowV) || 0));
      let nHi = Math.min(100, Math.max(0, Number(highV ?? nLo) || 0));
      if (nHi > nLo) { const x = nHi; nHi = nLo; nLo = x; }
      lo = nLo; hi = nHi; render();
    },
    applyValues(lowV, highV) {
      this.setValues(lowV, highV);
      onChange?.({ low: lo, high: hi, byUser: false });
    },
    setDual(on) { isDual = !!on; render(); },
    setDisabled(on) {
      disabled = !!on;
      el.classList.toggle('vs2-disabled', disabled);
      lowEl.setAttribute('aria-disabled', disabled ? 'true' : 'false');
      highEl.setAttribute('aria-disabled', disabled ? 'true' : 'false');
    },
    focusLow() { try { lowEl.focus({ preventScroll: true }); } catch { /* ignore */ } },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      el.innerHTML = '';
    }
  };
}

const state = {
  tab: 'sessions',
  sessions: [],          // 摘要列表
  currentSessionId: null,
  sessionDetail: null,   // 完整记录
  chats: [],
  currentChatKey: null,
  chatMessages: [],
  config: null,
  // 2026-11-29（E2E BUG-5）：GET /api/config 返回的 X-Config-Rev 世代号。
  // 保存配置时随请求头回传，服务端据此做多标签页乐观锁（版本不匹配 → 409）。
  configRev: null,
  personaTemplates: {},
  skills: [],            // 扩展条目状态列表（技能+插件，后端判定，含 kind 与不可用原因）
  skillsReady: false,    // 扩展列表是否已从后端拉回（区分"加载中"与"真的一件都没装"）
  skillsSummary: {},     // 后端全量摘要 { total, active, disabled, broken, capabilities }
                         // ⚠️ 两页的"生效 N/M"不读它，而是按本页条目现算 ——
                         // 否则技能页会把插件的数量也算进去，两个页签显示同一组数字。
  uninstalledSkills: [], // 配置里有 skills.<id> 段、但磁盘上已无此条目（删目录后的配置残留）
  status: null,
  paused: false,
  pauseReason: null,
  autoFollowRunning: true,
  settingsSection: 'api',
  memoryView: 'events',
  usageMetric: 'runs',   // 用量页三张图当前显示的指标（USAGE_METRICS 里的键）
  currentMemoryChatKey: null,
  groupMembers: [],
  groupMembersLoaded: false,
  // 记忆整理状态：按 chatKey 存，不依赖 DOM。
  // 切页签会导致记忆页 DOM 重建，状态若只存在按钮/文本节点里就会丢失，
  // 用户切回来时看不出整理是在跑还是已经结束了。
  consolidating: {},      // chatKey -> { startedAt }
  consolidateResult: {}, // chatKey -> { note, at, failed? }
  // 提示词预览缓存（GET /api/prompt-preview）：按当前启停状态组装的系统提示 + 可用工具。
  // 设置-工具页与技能页右侧共用；开关变动后 refreshPromptPreview() 拉新并原地替换 DOM。
  promptPreview: null
};

// ── 工具函数 ──
// 控制台标识头：证明请求来自本控制台页面，而非外部网页冒用浏览器。
// 带自定义头的请求必须过 CORS 预检，天然挡住跨站脚本/表单的静默读取。
/** 数字加千分位（token 计数用）。表格里的精确数值用它，不做单位压缩。 */
const fmtTok = (n) => (Number(n) || 0).toLocaleString('zh-CN');

/**
 * token 计数的紧凑格式（图表气泡、坐标轴、顶部概览条共用）。
 *
 * ⚠️ 这里曾经是**三套**互不相同的换算，是用量页最刺眼的一类 bug：
 *   ① 本函数旧版（01-boot.js）：阈值 10000，出 1687 万 token 会显示
 *      「16871.7k tok」——k 后面再套 k，看不出量级；
 *   ② fmtMetricShort（04-archive-usage.js）：同一个量显示成「16872k」，
 *      而且用 Math.round(n/1000) 丢精度（16871 → 17k）；
 *   ③ fmtTok：完全不加单位，与上面两个在同一页面上并存。
 * 结果是同一个数字在概览条 / 卡片 / 坐标轴 / 表格里长得都不一样。
 *
 * 现在统一到 K / M / G 三档，阈值 1000（不是 10000 —— 否则 9999 显示
 * 「9999」而 10000 突然跳成「10.0k」，视觉上像数据出错）：
 *   999  → 999        1000 → 1.0k       16_871_668 → 16.9M
 */
function fmtTokShort(n) {
  const v = Number(n) || 0;
  const abs = Math.abs(v);
  if (abs < 1000) return String(Math.round(v));
  if (abs < 1e6) return `${(v / 1e3).toFixed(1)}k`;
  if (abs < 1e9) return `${(v / 1e6).toFixed(2)}M`;
  return `${(v / 1e9).toFixed(2)}G`;
}

/**
 * 金额格式化（成本用）。
 * 成本经常是小额（几分钱），固定两位小数会全显示成 ¥0.00 看不出差别，
 * 所以小于 1 时多给两位有效数字。
 */
const fmtYuan = (n) => {
  const v = Number(n) || 0;
  if (v === 0) return '¥0';
  if (Math.abs(v) < 1) return `¥${v.toFixed(4)}`;
  return `¥${v.toFixed(2)}`;
};

/**
 * 用量页当前选中的时间范围（对应 USAGE_RANGES 里的值）。
 * 用 let 而不是 const：点范围按钮会改它，改完要重新拉取数据。
 */
let usageRange = '7';

/*
 * 工具的中文名与分类，用于"调用明细"弹窗。
 *
 * 用 emoji 当图标只是为了扫一眼好认 —— 这类"没什么实际用处但有趣"的细节，
 * 是特意保留的：一张纯数字的表格很无聊，分类 + 图标能让人真的去看一眼。
 */
const TOOL_META = {
  // 发言类
  send_message:      { name: '发消息',     cat: '发言',   icon: '💬' },
  send_poke:         { name: '戳一戳',     cat: '发言',   icon: '👆' },
  // 查看类
  get_recent_messages: { name: '翻聊天记录', cat: '查看', icon: '📜' },
  get_message_detail:  { name: '看消息详情', cat: '查看', icon: '🔍' },
  get_message_images:  { name: '看图片',     cat: '查看', icon: '🖼️' },
  get_active_members:  { name: '看活跃群友', cat: '查看', icon: '👥' },
  // 表情包（plugins/sticker 注册，工具 id 带 sticker__ 前缀）
  sticker__send_sticker:          { name: '发送表情',       cat: '表情', icon: '😀' },
  sticker__list_stickers:         { name: '查看表情库',     cat: '表情', icon: '📋' },
  sticker__get_sticker_image:     { name: '查看表情图片',   cat: '表情', icon: '🖼️' },
  sticker__collect_sticker:       { name: '收藏表情',       cat: '表情', icon: '⭐' },
  sticker__note:                  { name: '备注表情',       cat: '表情', icon: '📝' },
  sticker__delete_sticker:        { name: '删除表情',       cat: '表情', icon: '🗑️' },
  sticker__restore_sticker:       { name: '恢复表情',       cat: '表情', icon: '↩️' },
  sticker__list_deleted_stickers: { name: '看删过哪些表情', cat: '表情', icon: '🗃️' },
  // 记忆
  memory_append:     { name: '记一条',     cat: '记忆',   icon: '🧠' },
  memory_query:      { name: '查记忆',     cat: '记忆',   icon: '🧠' },
  memory_remove:     { name: '删记忆',     cat: '记忆',   icon: '🧹' },
  // 联网
  web_search:        { name: '联网搜索',   cat: '联网',   icon: '🌐' },
  web_fetch:         { name: '抓网页',     cat: '联网',   icon: '🔗' },
  // 其他
  report_feedback:   { name: '汇报反馈',   cat: '其他',   icon: '📣' },
  finish:            { name: '结束本次',   cat: '其他',   icon: '🏁' },

  // ── 插件 / 技能注册的工具（id 一律带 `<插件id>__` 前缀，见 plugin-loader 的 registerTool）──
  // 「用量 → 调用明细」按这里的 cat 分组；**没登记的工具会退化成裸 id + 🔧**，
  // 所以插件新增工具时记得在这里补一行。
  // 中文名 / 图标优先照抄插件自己声明的 name / icon；只有插件没声明图标（落到 🔧
  // 占位）时才补一个更贴切的。分类按插件声明的 category 映射到下面的展示分组。
  // 知识
  'knowledge-memes__memory_meme_save':   { name: '记录梗',           cat: '知识', icon: '📚' },
  'knowledge-memes__memory_meme_search': { name: '搜知识库',         cat: '知识', icon: '🔍' },
  'memory-recall__memory_search':        { name: '检索长期记忆',     cat: '知识', icon: '🧠' },
  'memory-recall__memory_archive':       { name: '翻阅聊天归档',     cat: '知识', icon: '🗂️' },
  'memory-recall__memory_status':        { name: '查看记忆索引状态', cat: '知识', icon: '📊' },
  'mem-layered__memory_todo':            { name: '记待办 / 办完待办', cat: '知识', icon: '📌' },
  // 发言 / 查看
  'keyword-reply__keyword_reply':        { name: '关键词自动回复',   cat: '发言', icon: '🔑' },
  'keyword-reply__keyword_reply_list':   { name: '查看关键词列表',   cat: '查看', icon: '📋' },
  // 媒体
  'image-generate__draw':                { name: '生成图片',         cat: '媒体', icon: '🎨' },
  'random-image__random_image':          { name: '发二次元随机图',   cat: '媒体', icon: '🖼️' },
  // 工具
  'calculator__calculate':               { name: '计算',             cat: '工具', icon: '🧮' },
  'calculator__base_convert':            { name: '进制转换',         cat: '工具', icon: '🔢' },
  'help-board__help_board':              { name: '指令一览',         cat: '工具', icon: '🧭' },
  'schedule__schedule_add':              { name: '添加日程',         cat: '工具', icon: '📅' },
  'schedule__schedule_list':             { name: '查看日程',         cat: '工具', icon: '📋' },
  'schedule__schedule_del':              { name: '删除日程',         cat: '工具', icon: '🗑️' },
  // 系统
  'self-doctor__self_doctor':            { name: '系统自检',         cat: '系统', icon: '🩺' },
  'self-doctor__scan_project':           { name: '全项目扫描',       cat: '系统', icon: '🔬' },
  'cache-guard__cache_report':           { name: '缓存命中率报表',   cat: '系统', icon: '📈' }
};

/**
 * 分类的展示顺序（"其他"垫底）。
 * ⚠️ 这里没列到的分类**不会消失**（08-modals.js 会把它们追加到末尾），
 *    但会排到"其他"后面，所以新增展示分类时要同步加到这里。
 */
const TOOL_CAT_ORDER = ['发言', '查看', '表情', '知识', '记忆', '媒体', '工具', '系统', '联网', '其他'];

/** 用量页的时间范围选项：[传给后端的值, 按钮文案] */
const USAGE_RANGES = [
  ['today', '今日'],
  ['7', '近 7 天'],
  ['30', '近 30 天'],
  ['all', '全部']
];

/** 三张图表（按天折线 / 按会话条形 / 按模型条形）共用的指标：[键, 按钮文案] */
const USAGE_METRICS = [
  ['runs', '调用次数'],
  ['cost', '成本'],
  ['tokens', 'Token']
];

const CONSOLE_MARKER = 'qq-agent-console';
// Browser/headless users may open the console with ?token=<server.token>.
// Cache it for this tab, then remove it from the address bar; Electron replaces the marker
// with its process-private renderer credential in the main-process request interceptor.
let CONSOLE_AUTH_TOKEN = (() => {
  try {
    const url = new URL(window.location.href);
    const supplied = url.searchParams.get('token');
    if (supplied) {
      try { sessionStorage.setItem('qqa-console-token', supplied); } catch { /* 当前标签页仍可用本次凭据 */ }
      url.searchParams.delete('token');
      try { history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`); } catch { /* 不影响请求鉴权 */ }
      return supplied;
    }
    try { return sessionStorage.getItem('qqa-console-token') || ''; } catch { return ''; }
  } catch { return ''; }
})();

/* ── 配置写入冻结（2026-12-06）：数据重置是全进程范围动作 ────────────────
   重置接口返回前，其它页面/其它浏览器标签仍可能 POST /api/config，把旧
   配置写回刚清空的数据目录。冻结由 api() 统一拦截，并通过 BroadcastChannel
   + localStorage 同步到同一控制台的同源标签页。只在本次页面生命周期内有效：
   新开的标签页从磁盘读到的已经是重置后的配置，不需要继承冻结状态。 */
const QA_CONFIG_FREEZE_KEY = 'qqa-config-write-frozen';
let __qaConfigFreezeChannel = null;
try {
  if (typeof BroadcastChannel === 'function') {
    __qaConfigFreezeChannel = new BroadcastChannel('qqa-config-freeze');
    __qaConfigFreezeChannel.onmessage = (e) => {
      if (!e || !e.data || e.data.type !== 'config-write-frozen') return;
      window.__qaConfigWriteFrozen = e.data.on === true;
      try { window.dispatchEvent(new CustomEvent('qa-config-freeze-changed', { detail: { on: e.data.on === true } })); } catch { /* ignore */ }
    };
  }
} catch { /* 不支持 BroadcastChannel 时仅本标签页生效 */ }
function setConfigWriteFrozen(on) {
  window.__qaConfigWriteFrozen = on === true;
  try {
    localStorage.setItem(QA_CONFIG_FREEZE_KEY, on === true ? '1' : '0');
  } catch { /* 隐私模式 / 存储满：仍广播 */ }
  try {
    __qaConfigFreezeChannel?.postMessage({ type: 'config-write-frozen', on: on === true });
  } catch { /* ignore */ }
  try { window.dispatchEvent(new CustomEvent('qa-config-freeze-changed', { detail: { on: on === true } })); } catch { /* ignore */ }
}
try {
  window.addEventListener('storage', (e) => {
    if (e.key !== QA_CONFIG_FREEZE_KEY) return;
    window.__qaConfigWriteFrozen = e.newValue === '1';
    try { window.dispatchEvent(new CustomEvent('qa-config-freeze-changed', { detail: { on: e.newValue === '1' } })); } catch { /* ignore */ }
  });
} catch { /* ignore */ }
window.setConfigWriteFrozen = setConfigWriteFrozen;

/**
 * 给 <img>/<video>/<iframe> 这类**不能带请求头**的资源 URL 补 ?token=。
 *
 * 2026-11-23 修（P2）：外部浏览器用 ?token= 打开控制台时，头像/背景/壁纸/插件面板
 * 的请求不带 x-console-token，全部 401。Electron 有主进程 header 注入，所以只有
 * 浏览器模式可见。CONSOLE_MARKER 是 Electron 的占位符，不能当真实令牌发出去。
 *
 * 2026-12-11（B-2）：轮换令牌后头像端点 cache-control: private, max-age=604800，
 * 同一 URL 会吃 7 天本地缓存；每次轮换递增 epoch 并加 _tv 参数强制重新取图。
 */
let consoleTokenEpoch = 0;
function withConsoleToken(url) {
  const token = String(CONSOLE_AUTH_TOKEN || '');
  if (!token || token === CONSOLE_MARKER) return String(url ?? '');
  try {
    const u = new URL(String(url), window.location.href);
    // 2026-11-28 修（P1）：插件面板 iframe 的 URL 绝不能带控制台令牌 ——
    //   面板 JS 读一下 location.search 就能拿到它，然后调 /api/api-key 等接口。
    //   静态面板文件现在允许无令牌读取，面板内的 @data / plugin-tool 请求由
    //   patchConsoleIframe 单独补头。
    if (u.pathname.startsWith('/plugin-panel/')) return `${u.pathname}${u.search}${u.hash}`;
    // 控制台令牌只允许出现在“浏览器无法带请求头”的只读资源上（头像/背景/壁纸）。
    // 面板与应用同源，能调用本页的全局函数；若这里接受任意 /api，面板就能
    // parent.withConsoleToken('/api/api-key') 拿到带令牌的 URL。白名单收口。
    const okPrefixes = ['/api/avatar/', '/api/ui-bg', '/api/wallpaper/file'];
    if (!okPrefixes.some((p) => u.pathname.startsWith(p))) return `${u.pathname}${u.search}${u.hash}`;
    u.searchParams.set('token', token);
    if (consoleTokenEpoch > 0) u.searchParams.set('_tv', String(consoleTokenEpoch));
    return `${u.pathname}${u.search}${u.hash}`;
  } catch { return String(url ?? ''); }
}

/**
 * 让同源插件面板 iframe 里的 fetch/XHR 自动带上控制台令牌。
 *
 * 2026-11-23 修（P2）：外部浏览器没有 Electron 的 webRequest 注入，面板页面里的
 * 相对 `/api` / `@data` 请求默认 401。iframe 与本页同源，可以在 load 后包一层；
 * 只在本页确有真实令牌时启用，Electron（CONSOLE_MARKER）不碰。
 */
function patchConsoleIframe(frame) {
  // 2026-11-23 修（P2）：读实时值而非捕获快照。令牌轮换后（setConsoleAuthToken）
  // 已打开的面板 iframe 不重新 load，旧快照会让面板内 API 全部 401。
  const getToken = () => String(CONSOLE_AUTH_TOKEN || '');
  if (!getToken() || getToken() === CONSOLE_MARKER) return;
  let w = null;
  try { w = frame?.contentWindow; } catch { return; }
  if (!w || w.__qqaConsoleTokenPatched) return;
  try { w.__qqaConsoleTokenPatched = true; } catch { /* 跨源 / 受限文档 */ return; }
  try {
    const origFetch = w.fetch;
    // 2026-11-28 修（P1）：面板只能拿到“够用”的接口 —— 面板静态资源 / @data /
    //   /api/plugin-tool（有工具白名单）。绝不再给 /api/api-key、/api/config 等
    //   全量控制台权限，避免任意插件页面窃取主模型 Key 或重置数据。
    const panelScoped = (raw) => {
      try {
        const u = new w.URL(String(raw), w.location.href);
        if (u.origin !== w.location.origin) return false;
        return u.pathname.startsWith('/plugin-panel/') || u.pathname === '/api/plugin-tool';
      } catch { return false; }
    };
    if (typeof origFetch === 'function') {
      w.fetch = function (input, init = {}) {
        const raw = typeof input === 'string' ? input : String(input?.url ?? '');
        if (!panelScoped(raw)) {
          // 2026-12-04（NEW-01 纵深）：面板与主控制台同源，能直接读到
          //   sessionStorage 里的真令牌（浏览器模式没有主进程兜底），
          //   所以非白名单请求里自带的 x-console-token 一律剥掉再发。
          try {
            const h = new w.Headers(init?.headers || {});
            if (h.has('x-console-token')) {
              h.delete('x-console-token');
              return origFetch.call(this, input, { ...init, headers: h });
            }
          } catch { /* 头不合法就按原样发 */ }
          return origFetch.call(this, input, init);
        }
        const headers = new w.Headers(init.headers || {});
        headers.set('x-console-token', getToken());
        return origFetch.call(this, input, { ...init, headers });
      };
    }
  } catch { /* fetch 不可写就跳过 */ }
  try {
    const XHR = w.XMLHttpRequest;
    if (XHR?.prototype && !XHR.prototype.__qqaTokenPatched) {
      XHR.prototype.__qqaTokenPatched = true;
      const open = XHR.prototype.open;
      const send = XHR.prototype.send;
      XHR.prototype.open = function (method, url, ...rest) {
        try {
          const u = new w.URL(String(url), w.location.href);
          this.__qqaPanelScope = u.origin === w.location.origin
            && (u.pathname.startsWith('/plugin-panel/') || u.pathname === '/api/plugin-tool');
        } catch { this.__qqaPanelScope = false; }
        return open.call(this, method, url, ...rest);
      };
      XHR.prototype.send = function (...args) {
        // 只给面板范围内的同源请求带令牌，绝不给第三方站点或全量 /api。
        if (this.__qqaPanelScope) {
          try { this.setRequestHeader('x-console-token', getToken()); } catch { /* 已发送/只读 */ }
        }
        return send.apply(this, args);
      };
      // 2026-12-04（NEW-01 纵深）：XHR 一旦 setRequestHeader 就删不掉，
      //   所以在入口处丢弃"非面板范围"自带的控制台令牌（与 fetch 分支同口径）。
      const setHeader = XHR.prototype.setRequestHeader;
      if (typeof setHeader === 'function') {
        XHR.prototype.setRequestHeader = function (name, value) {
          if (String(name).toLowerCase() === 'x-console-token' && this.__qqaPanelScope !== true) {
            return;   // 面板范围之外的请求不允许携带控制台令牌
          }
          return setHeader.call(this, name, value);
        };
      }
    }
  } catch { /* ignore */ }
}

/**
 * 控制台令牌轮换后必须同步本标签页的会话凭据：
 * 原先 ?token= 已从地址栏擦掉、CONSOLE_AUTH_TOKEN 又是 const，轮换后所有
 * fetch 仍带旧令牌 → 全部 401，只能手拼 URL 重进（无头/外部浏览器必现）。
 * 这里同时更新内存常量与 sessionStorage，并重建 SSE（老连接的 URL 里也是旧 token）。
 *
 * 2026-11-23 修（P2）：sessionStorage 是**按标签页**隔离的，其它已打开的标签页
 * 收不到轮换，仍拿旧令牌打 401。用 BroadcastChannel 广播新令牌（不落持久存储），
 * 收到的一端只更新内存/sessionStorage，不再二次广播。
 */
let consoleTokenChannel = null;
try {
  if (typeof BroadcastChannel !== 'undefined') consoleTokenChannel = new BroadcastChannel('qqa-console-token');
} catch { /* 浏览器不支持就退回单标签页行为 */ }

function setConsoleAuthToken(token, { broadcast = true } = {}) {
  CONSOLE_AUTH_TOKEN = String(token || '');
  // B-2：换令牌即换 epoch，让 withConsoleToken() 生成的头像 URL 带上新 _tv，
  // 绕开头像端点 7 天强缓存；否则签名缓存不清时旧 <img> 仍吃本地缓存。
  // 测试/嵌入环境可能只切走本函数、没有带上模块级 epoch：此处兜底初始化，
  // 真实页面里 consoleTokenEpoch 始终存在，行为不变。
  if (typeof consoleTokenEpoch === 'number') consoleTokenEpoch += 1;
  try {
    if (CONSOLE_AUTH_TOKEN) sessionStorage.setItem('qqa-console-token', CONSOLE_AUTH_TOKEN);
    else sessionStorage.removeItem('qqa-console-token');
  } catch { /* 隐私模式下不阻断轮换 */ }
  try { if (typeof reconnectSSE === 'function') reconnectSSE(); } catch { /* SSE 还没初始化时忽略 */ }
  // B-2：已渲染的头像 <img> 一次性刷成新 URL，覆盖不归本文件管的视图
  //（03/04/05/14/15 的头像都是 withConsoleToken() 拼出来后塞进 DOM 的）。
  try {
    document.querySelectorAll('img[src*="/api/avatar/"]').forEach((img) => {
      const raw = img.getAttribute('src') || '';
      try {
        const u = new URL(raw, window.location.href);
        u.searchParams.delete('token');
        u.searchParams.delete('_tv');
        img.src = withConsoleToken(`${u.pathname}${u.search}${u.hash}`);
      } catch { /* 解析不了就跳过，别打断轮换 */ }
    });
  } catch { /* 老环境不支持 forEach 就忽略 */ }
  // B-2：牌堆/叠层的渲染签名不含令牌，必须显式通知它们清缓存重建。
  try {
    window.dispatchEvent(new CustomEvent('qa-console-token-changed', {
      detail: { token: CONSOLE_AUTH_TOKEN, epoch: consoleTokenEpoch }
    }));
  } catch { /* ignore */ }
  if (broadcast) {
    try { consoleTokenChannel?.postMessage({ token: CONSOLE_AUTH_TOKEN }); } catch { /* ignore */ }
  }
}

try {
  consoleTokenChannel?.addEventListener('message', (event) => {
    const token = String(event?.data?.token || '');
    if (!token || token === CONSOLE_AUTH_TOKEN) return;
    setConsoleAuthToken(token, { broadcast: false });
  });
} catch { /* ignore */ }

/* ══════════════════════════════════════════════════════════════
   主题（明/暗/系统/？）
   ══════════════════════════════════════════════════════════════
   四种取值：'dark' | 'light' | 'system'（跟随系统偏好）| '?'（整活主题）。
   持久化两层：
     1. localStorage —— 立即生效，避免每次启动都等接口
     2. 后端 config.ui.theme —— 跨设备/重装后保留（尽力而为，失败不阻塞）
   首屏防闪由 index.html 的内联脚本负责（读 localStorage 直接设 data-theme）。
*/
const THEME_ICON = { dark: '🌙', light: '☀️', system: '🖥️', '?': '❓' };
const THEME_LABEL = { dark: '暗色', light: '亮色', system: '跟随系统', '?': '？' };
const THEME_VALUES = ['dark', 'light', 'system', '?'];

/** 读取当前主题设置（localStorage 优先，其次系统偏好）。 */
function getThemePref() {
  try {
    const v = localStorage.getItem('qqa-theme');
    if (THEME_VALUES.includes(v)) return v;
  } catch { /* 隐私模式下 localStorage 可能不可用 */ }
  return 'dark';
}

/** 把设置解析成实际要应用的主题名。 */
function resolveTheme(pref) {
  if (THEME_VALUES.includes(pref) && pref !== 'system') return pref;
  // system：跟随系统
  try {
    return (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) ? 'light' : 'dark';
  } catch { return 'dark'; }
}

/** 应用主题到 <html>，并同步按钮图标。 */
function applyTheme(pref) {
  const actual = resolveTheme(pref);
  document.documentElement.setAttribute('data-theme', actual);
  syncChaosLayers(actual === '?');
  try { localStorage.setItem('qqa-theme', pref); } catch { /* 忽略 */ }
}

/* ══════════════════════════════════════════════════════════════
   外观个性化（R40）：强调色 / 界面底色 / 底色不透明度 / 背景图 / 整窗不透明度
   ══════════════════════════════════════════════════════════════
   全部只改 CSS 变量与一个静态背景层，不重建 DOM、不加动画 ——
   本机是软件渲染，个性化不能变成性能负担。
   空值一律"跟随主题"：不覆盖对应变量，这样换主题仍然协调。 */

/** 判断一个字符串是不是可用的 #rgb / #rrggbb 颜色。 */
function isHexColor(v) {
  return /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(String(v || '').trim());
}

/** 预设色板：调色不必先想十六进制，点一下就有。 */
const ACCENT_PRESETS = [
  ['#5b8cff', '默认蓝'], ['#7c6cff', '紫罗兰'], ['#00b3a4', '青碧'],
  ['#3fce7a', '草绿'], ['#ffb454', '琥珀'], ['#ff6b8a', '樱粉'],
  ['#e5484d', '朱红'], ['#8b9bb4', '石墨']
];
const BG_PRESETS = [
  ['#0e1013', '默认墨'], ['#151515', '纯黑'], ['#101a24', '深夜蓝'],
  ['#1b1420', '暗紫'], ['#0f1a14', '墨绿'], ['#241a14', '暖棕']
];
/* 玻璃色调（2026-10-23）：半透明面板/卡片的底色往这个色相上拉。
   只在「全界面透明度」< 100 时看得出来 —— 不透明时卡片是实色，染色等于换了个卡片色。
   ⚠️ 这里给的是**色相**，不是最终卡片色：实际会按比例混进主题原色
   （暗色主题仍保持暗、亮色主题仍保持亮），见 20-glass.js 的 TINT_WEIGHT。 */
const GLASS_TINT_PRESETS = [
  ['#3d6fd8', '深海蓝'], ['#6d5ce0', '紫雾'], ['#12897f', '青瓷'],
  ['#2f9e5f', '苔绿'], ['#c98a2e', '琥珀'], ['#c9526e', '樱粉'],
  ['#9aa7bd', '月白'], ['#d2694a', '陶土']
];

function clampInt(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

// 上一次真正推给主进程的整窗不透明度（见 applyUiCustom 里的 R46 注释）。
// 初值 100 = "主窗口生来就是不透明的"，所以配置为 100% 时永远不会触发那次调用。
// 窗口被看门狗重建时页面会整体重载，这个变量跟着归位，不会错记成"已经调过"。
// ⚠️（2026-10-24 修）这行曾被合并 0.4.9 的补丁吃掉，而 applyUiCustom 里仍在读写它。
//    读未声明变量直接抛 → 被外面那个"桥不可用"的 catch 吞掉 → 整窗不透明度
//    这个功能从此永远不生效，而且看不出任何错误。别删。
let lastWinOpacity = 100;

/**
 * 把 config.ui 里的个性化项应用到界面上。
 * 任何一项留空/非法 = 用主题默认值（把对应的内联样式删掉，而不是写成空串 ——
 * 空串会让 var() 回落到"无效"，同样整条声明失效）。
 * @param {object} ui config.ui（可为空对象）
 * @param {{live?: boolean}} [opts]
 *   live=true（拖动滑条的过程中）：只更新 CSS 变量做即时预览，
 *   **跳过昂贵的跨进程调用**（setOpacity）。理由见下方注释。
 */
function applyUiCustom(ui, opts) {
  const u = ui || {};
  const live = !!(opts && opts.live);
  const root = document.documentElement;

  // 强调色
  // 2026-12-04：同时打/清 data-accent-custom 标记。派生色（--accent-hi / --accent-soft /
  // --pcl-sel / --hint-fg / --btn-hl / --btn-normal，共 110 处引用）由 01-base.css 里的
  // color-mix 规则按当前 --accent 实时派生 —— 少了这个标记，用户改完强调色后选中态与
  // 浅色变体仍是固定蓝，界面会出现两套主色（设置页文案承诺的「选中态」也没兑现）。
  // 默认主题不带此标记，外观零变化。
  // ⚠️ --topbar-1/2 故意不派生：顶栏文字是白色，跟随亮色强调色后白字对比度会掉到
  //    1.6–2.6:1（见 01-base.css 该规则的注释）。
  if (isHexColor(u.accent)) {
    root.style.setProperty('--accent', String(u.accent).trim());
    root.setAttribute('data-accent-custom', '1');
  } else {
    root.style.removeProperty('--accent');
    root.removeAttribute('data-accent-custom');
  }

  // 界面底色：只覆盖 --layer-0（--bg 由它派生），卡片仍用 layer-1/2 保持层次
  const bg = isHexColor(u.bgColor) ? String(u.bgColor).trim() : '';
  if (bg) root.style.setProperty('--layer-0', bg);
  else root.style.removeProperty('--layer-0');

  // 底色不透明度：100 = 不透明；调低后窗口底色变半透明（透明窗口下透出背景图/桌面）
  // 下限放到 0：要配合壁纸当底色时，0% 才真的能看清底图（原版 30% 永远压着一层）
  const alpha = clampInt(u.frameAlpha, 0, 100, 100);
  if (alpha >= 100) root.style.setProperty('--frame-bg', 'var(--layer-0)');
  else root.style.setProperty('--frame-bg', `color-mix(in srgb, var(--layer-0) ${alpha}%, transparent)`);

  // 背景图
  const bgEl = document.getElementById('app-bg');
  if (bgEl) {
    const name = String(u.bgImage || '').trim();
    /* ⚠️⚠️ 2026-10-23 修「刚开始打开是一张特别糊的自己的桌面壁纸」：
       内置主题跟随（src/wallpaper/theme.js）抓的是小红车工坊壁纸的 **preview 缩略图**（当前这张
       bg-we-3d6c4ba604d7.gif 实测 192×192 / 50 帧），用 cover 铺满 1000+ 宽的窗口
       等于放大 6 倍多 —— 糊成一片色块，正是用户描述的那张"特别糊的桌面壁纸"。
       它本来只是「壁纸套件没接管时的降级兜底」（见该插件头部注释"不抢用户的图"），
       所以：用户在「壁纸」页选过真壁纸时（localStorage 的 wp-console-bg 里有 id，
       真媒体由 14-wallpaper.js 的 #wp-bg-video / #wp-bg-img 负责），这里就绝不能铺。
       否则启动首帧先闪那张糊缩略图，等 4K 视频解出首帧才被盖住，观感就是"打开时糊一下"。
       用户自己上传的图（文件名不带 bg-we-）不受影响，照旧铺满。
       注意这条判断必须留在首帧绘制前的 applyUiCustom 里 —— 只在 wp 那边挂
       html[data-wp='on'] 再 display:none 是来不及的，那时糊图已经画上屏了。 */
    const autoThumb = name.startsWith('bg-we-');
    const wpOwnsBg = (() => {
      try { return !!(JSON.parse(localStorage.getItem('wp-console-bg') || '') || {}).id; }
      catch { return false; }   // 存储被禁/内容坏掉：当作没有壁纸，退回插件兜底
    })();
    const useBg = !!name && !(autoThumb && wpOwnsBg);
    // 2026-12-06：主页防倒卖水印在“用户自定义背景图”时必须消失（见
    // ui/08-watermark.css）。用属性而不是直接查 #app-bg 的 inline style：
    // ① 清除背景图会 removeProperty，属性可以一并撤掉；② 图标/超时重绘时
    // 不依赖 style 字符串；③ 壁纸套件另有 html[data-wp='on'] 走同一条隐藏规则。
    if (useBg) root.setAttribute('data-qa-bg', 'on');
    else root.removeAttribute('data-qa-bg');
    if (useBg) {
      const dim = clampInt(u.bgDim, 0, 85, 0) / 100;
      const fit = String(u.bgFit || 'cover');
      // 暗化不靠 backdrop-filter（软件渲染的帧率杀手），直接叠一层黑纱
      const veil = dim > 0 ? `linear-gradient(rgba(0,0,0,${dim}), rgba(0,0,0,${dim})), ` : '';
      bgEl.style.backgroundImage = `${veil}url("${withConsoleToken(`/api/ui-bg?v=${encodeURIComponent(name)}`)}")`;
      if (fit === 'repeat') {
        bgEl.style.backgroundSize = 'auto';
        bgEl.style.backgroundRepeat = 'repeat';
      } else if (fit === 'contain') {
        bgEl.style.backgroundSize = 'contain';
        bgEl.style.backgroundRepeat = 'no-repeat';
      } else {
        bgEl.style.backgroundSize = 'cover';
        bgEl.style.backgroundRepeat = 'no-repeat';
      }
    } else {
      bgEl.style.backgroundImage = '';
    }
    /* 小图柔化（补上插件的 bgSoften 契约）：插件量过预览图宽度，<720px 时写
       bgSoften（像素半径），本意是"交给前端一次性高斯模糊，做一张柔和的氛围底，
       比硬拉伸体面得多"（原文见 src/wallpaper/theme.js 头部的
       「分辨率说明」）。但改版后前端从未读过这个字段（全局 0 处引用），
       于是缩略图只能被 cover 硬拉伸成马赛克。这里补上 —— 交给 CSS 做，
       filter 挂在静态层上只栅格化一次，不是 backdrop-filter 那种逐帧整屏模糊。 */
    const soften = clampInt(u.bgSoften, 0, 60, 0);
    if (useBg && soften > 0) {
      bgEl.style.setProperty('--app-bg-soften', `${soften}px`);
      bgEl.classList.add('is-soft');
    } else {
      bgEl.classList.remove('is-soft');
      bgEl.style.removeProperty('--app-bg-soften');
    }
  }

  // 整窗不透明度：只有 Electron 桌面端有这座桥（浏览器里打开没有 qqaDesktop）
  // ⚠️（2026-10-10 r86 修 P1）live（拖动滑条）阶段**跳过**这次 IPC：
  //    setOpacity 是跨进程调用，挂在滑条的 `input` 上会让拖动期间的每一帧都
  //    打一次（60fps → 60 次/秒），既浪费又可能拖慢主进程。
  //    CSS 变量部分照常更新（用户立刻看到颜色变化），真正的窗口透明度等到
  //    松手（change 事件）那一次再落 —— 用户感知不到差别。
  // ⚠️（2026-10-23，R46 真凶）**100% 时一次都不要打**，值没变也别打。
  //    Electron 在 Windows 上的 SetOpacity（native_window_views.cc）会无条件
  //    给窗口加 WS_EX_LAYERED 并调 SetLayeredWindowAttributes(LWA_ALPHA)，
  //    而且**没有**"回到 1.0 就摘掉这个样式"的分支。LWA_ALPHA 与真透明窗口
  //    用的逐像素 alpha 是互斥的两种分层模式 —— 一旦调用，那个窗口就只剩
  //    第一帧、之后永不重绘。
  //    这段代码启动时恒被调用一次（11-init.js → applyUiCustom），即使配置是
  //    100% 也照调 —— 于是"真透明窗口"必挂。R46 记录的 8/10 轮冻结、
  //    "GPU 开关 / 禁 DComp 全无效"，根源就在这里，不是系统坏了。
  if (!live) {
    const op = clampInt(u.winOpacity, 30, 100, 100);
    try {
      if (op !== lastWinOpacity
        && window.qqaDesktop && typeof window.qqaDesktop.setOpacity === 'function') {
        window.qqaDesktop.setOpacity(op / 100);
        lastWinOpacity = op;
      }
    } catch { /* 桥不可用（浏览器/旧壳）就只保留界面内的个性化 */ }
  }

  // 2026-11-25 修（P1）：配置就绪后重算壁纸遮罩。14-wallpaper 的 wpSyncVeil 在
  //   首帧执行时 state.config 还是 null，旧实现按 100 挂上 data-wp-veil，之后
  //   没有任何地方重算 → 重启后已选壁纸被整块隐藏，直到打开壁纸页。
  try { window.wpSyncVeil?.(u); } catch { /* 14 未加载/浏览器预览 */ }
}


/* ── 「？」主题的 JS 层：VHS 覆盖层 + 点击爆粒子 ──
   CSS 管不了的就这两件需要一个真实 DOM 层（body 的 ::before/::after 已被占用）。
   主题切走即移除，零残留。 */
function syncChaosLayers(on) {
  let vhs = document.getElementById('chaos-vhs');
  if (on && !vhs) {
    vhs = document.createElement('div');
    vhs.id = 'chaos-vhs';
    vhs.innerHTML = '<div class="vhs-track"></div>';   // 白闪太刺眼已移除，只留扫描线+追踪误差带
    document.body.appendChild(vhs);
  } else if (!on && vhs) {
    vhs.remove();
  }
}

// 点击爆「？」粒子：只在「？」主题下生效（判断放点击时，不绑状态）
//
// ⚠️ R95：加了"在飞粒子"上限。每个粒子都是 position:fixed + will-change:
//    transform,opacity（见 style.css 的 .chaos-pop），850ms 后才回收 —— 原先
//    没有任何节流，在 ? 主题下快速连点 50 次会瞬间堆出 ~200 个常驻合成层，
//    合成器扲不住（表现为连点期间掉帧，正是"看着像闪了一下"的来源之一）。
//    上限取 48：单击最多爆 5 个，48 足够容纳任何正常操作节奏，
//    只有"按住连点"才会被截流；被截流时**只少几个装饰粒子**，不影响任何功能。
const CHAOS_POP_MAX = 48;
let chaosPopAlive = 0;
document.addEventListener('click', (e) => {
  if (document.documentElement.getAttribute('data-theme') !== '?') return;
  if (chaosPopAlive >= CHAOS_POP_MAX) return;
  // 一次爆 3~5 个，方向随机（抽象 = 不统一）
  const n = 3 + Math.floor(Math.random() * 3);
  for (let i = 0; i < n; i++) {
    const el = document.createElement('span');
    el.className = 'chaos-pop';
    el.textContent = '？';
    el.style.left = `${e.clientX}px`;
    el.style.top = `${e.clientY}px`;
    el.style.setProperty('--dx', `${(Math.random() - 0.5) * 160}px`);
    el.style.setProperty('--dy', `${-40 - Math.random() * 90}px`);
    el.style.setProperty('--rot', `${(Math.random() - 0.5) * 540}deg`);
    el.style.fontSize = `${14 + Math.random() * 20}px`;
    document.body.appendChild(el);
    chaosPopAlive++;
    setTimeout(() => { el.remove(); chaosPopAlive--; }, 850);
  }
}, { passive: true });

// R112：渲染端网络自愈看门狗。说明见下面 api() catch 里的注释。
let __netFailStreak = 0;
let __netFailAt = 0;
// 2026-11-19 修（第三轮 P2）：重载节流锚点持久化到 sessionStorage —— 变量在
// reload 后归零，而 now 是 epoch 毫秒 → `now - 0 > 300000` 恒真，重载后第一次
// 累积到 4 次失败就立刻再次 reload，5 分钟节流失效；后端持续不通时界面反复
// 刷新。sessionStorage 跟着页面生命周期（关窗/重启应用即归零），不会永久禁止自愈。
let __netRecoverAt = (() => {
  try { return Number(sessionStorage.getItem('qqa-net-recover-at')) || 0; } catch { return 0; }
})();

// 组C（P2）：整页 reload 会丢掉未保存输入 / 在途保存 / 打开的弹窗。
// 兜底刷新前做宽泛检查；不硬依赖别的模块私有变量（settingsGuard 仅可选读取）。
let __pendingNetReload = false;
let __netReloadVisBound = false;
// 2026-12-06（P2）：同一轮待刷新只能有一个确认框。
// 旧实现只记 __pendingNetReload，后台每 5 分钟仍失败一次就会再走 trySafeNetworkReload，
// 用户没点掉时 qaConfirm 一层层叠起来（「无限弹窗」同族）。
let __netReloadPromptOpen = false;
// 用户已经点过「稍后」（或 Esc 关闭）→ 本次页面生命周期内不再自动弹。
// 待刷新标志仍保留：用户保存完、页面重新可见时，安全路径会直接刷新。
let __netReloadPromptDismissed = false;
function hasUnsavedUiState() {
  // ① 在途保存：设置页把挂起的自动保存计数记在 settingsGuard.pending
  try {
    if (typeof settingsGuard !== 'undefined' && settingsGuard && settingsGuard.pending > 0) return true;
  } catch { /* 模块未就绪：跳过 */ }
  // ② 可见弹窗：正规 modelModalShell / 手搓遮罩 / 统一对话框
  try {
    if (document.querySelector('.model-modal-overlay:not(.closing), .modal-overlay:not(.closing), .qa-modal:not([hidden])')) return true;
  } catch { /* 忽略 */ }
  // ③ 显式脏标记（项目已有的 overlay.__dirtyGuard 一般随弹窗出现，②已覆盖；这里兜 dataset）
  try {
    for (const el of document.querySelectorAll('[data-dirty="1"],[data-dirty="true"]')) {
      if (el.getClientRects().length) return true;
    }
  } catch { /* 忽略 */ }
  // ④ 可见输入项当前值与初始值不一致（JS 填充的字段 default 为空、value 有值，宁可保守不刷）
  try {
    for (const el of document.querySelectorAll('input,textarea')) {
      if (el.disabled || el.readOnly || el.type === 'hidden' || el.type === 'checkbox' || el.type === 'radio') continue;
      if (!el.getClientRects().length) continue;
      if (typeof el.defaultValue === 'string' && el.value !== el.defaultValue) return true;
    }
  } catch { /* 忽略 */ }
  return false;
}

/** 网络看门狗兜底：安全时直接刷；不安全则留待刷新标志 + 页面内确认，不打断用户。 */
function trySafeNetworkReload() {
  if (!hasUnsavedUiState()) {
    __pendingNetReload = false;
    try { location.reload(); } catch { /* 忽略 */ }
    return;
  }
  __pendingNetReload = true;
  // 已经有一个确认框挂着 / 用户明确选择了「稍后」：别再弹第二个。
  if (__netReloadPromptOpen || __netReloadPromptDismissed) return;
  try {
    if (typeof qaConfirm === 'function') {
      __netReloadPromptOpen = true;
      qaConfirm({
        title: '连接异常，需要刷新界面',
        message: '控制台与后端的连接持续失败，通常需要刷新界面才能恢复。\n\n检测到你可能还有未保存的内容或正在编辑，自动刷新已暂停。点「刷新界面」会丢失未保存的改动；点「稍后」可先保存，再手动刷新。',
        confirmText: '刷新界面',
        cancelText: '稍后'
      }).then((ok) => {
        if (ok) {
          __pendingNetReload = false;
          try { location.reload(); } catch { /* 忽略 */ }
        } else {
          __netReloadPromptDismissed = true;
        }
      }).catch(() => {
        // 弹窗被销毁等异常：保留待刷新标志，但不自动重复弹（否则仍是每 5 分钟一层）。
        __netReloadPromptDismissed = true;
      }).finally(() => {
        __netReloadPromptOpen = false;
      });
    } else if (typeof qaAlert === 'function') {
      // 没有可选择的确认框：只提示一次，之后交给「保存完回到前台自动刷新」。
      __netReloadPromptDismissed = true;
      qaAlert('控制台与后端的连接持续失败，需要刷新界面。你似乎还有未保存的内容，请先保存再手动刷新页面。');
    }
  } catch { /* 弹窗不可用：只保留待刷新标志，等回到前台且安全时再试 */
    __netReloadPromptOpen = false;
  }
  // 待刷新标志：回到前台且已无未保存内容时再刷一次，绝不在用户编辑途中打断。
  if (!__netReloadVisBound) {
    __netReloadVisBound = true;
    document.addEventListener('visibilitychange', () => {
      if (__pendingNetReload && !document.hidden && !hasUnsavedUiState()) trySafeNetworkReload();
    });
  }
}

function noteNetworkFailure() {
  const now = Date.now();
  if (now - __netFailAt > 20000) __netFailStreak = 0;   // 间隔太久不算"连续"
  __netFailStreak++;
  __netFailAt = now;
  // 连续 4 次失败且 5 分钟内没自愈过 → 走一次兜底
  if (__netFailStreak >= 4 && now - __netRecoverAt > 300000) {
    __netRecoverAt = now;
    try { sessionStorage.setItem('qqa-net-recover-at', String(now)); } catch { /* ignore */ }
    __netFailStreak = 0;
    // 先重建 SSE（轻量，多数情况这一下就好）
    try { if (typeof reconnectSSE === 'function') reconnectSSE(); } catch { /* 忽略 */ }
    // 延迟探针：已经自愈就别打扰用户；还失败才让 Chromium 丢掉整个坏 socket 池
    setTimeout(() => {
      try {
        fetch('/api/status', { headers: { 'x-console-token': CONSOLE_AUTH_TOKEN || CONSOLE_MARKER } })
          .then(() => { /* 已恢复，无需重载 */ })
          .catch(() => { trySafeNetworkReload(); });
      } catch { trySafeNetworkReload(); }
    }, 800);
  }
}

/**
 * 把 HTTP 状态码翻成用户能转述的一句话（只在后端没给 data.error 时使用）。
 * 不写"请联系开发者"这类空话 —— 每条都指向用户自己能做的下一步。
 */
function httpStatusText(status) {
  const s = Number(status) || 0;
  if (s === 401 || s === 403) return '没有权限（控制台令牌失效或被拒绝）—— 重启 QQ Agent 可恢复';
  if (s === 404) return '接口不存在 —— 软件文件可能不完整，更新或重新安装一次';
  if (s === 413) return '内容太大，后端拒绝接收';
  if (s === 429) return '请求太频繁，等几秒再试';
  if (s >= 500) return `后端内部错误（${s}）—— 详细原因见「工具 → 连接 → 应用日志」`;
  if (s >= 400) return `请求被拒绝（${s}）—— 参数可能不合法`;
  return `请求失败（HTTP ${s}）`;
}

async function api(path, options = {}) {
  // keepalive 由调用方按需传（配置保存的 POST 用它：页面卸载后请求仍能完成）
  // timeoutMs：请求级超时（AbortSignal.timeout）。用量页统计接口在历史数据多、
  // 后端忙时可能长时间无响应 —— 没有超时兜底的话加载态会永远转下去，
  // 到点抛错让页面能显示失败原因 + 重试按钮（R49）。
  // ⚠️ headers 必须单独解构出来合并（E7，2026-11-12 审查）：原来 `...rest` 把
  // 上面拼好的 headers 整体覆盖掉 —— 调用方只要传了 headers（哪怕只是
  // {'x-foo':'1'}），console-token 就丢了，请求会被服务端按"无凭据"拒绝，
  // 而现象只是"这个接口一直 401"，很难联想到这里。
  const { keepalive, timeoutMs, headers: extraHeaders, ...rest } = options;
  // 2026-12-06：timeoutMs 是“请求级超时”，调用方同时传 signal（关窗/停止按钮）时
  // 也不能作废它 —— 否则口令安装这类 120s 超时会在加了 abort signal 后变成永不超时。
  const timeoutSignal = timeoutMs && typeof AbortSignal?.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs) : null;
  const reqSignal = timeoutSignal
    ? (rest.signal
      ? (typeof AbortSignal.any === 'function' ? AbortSignal.any([rest.signal, timeoutSignal]) : rest.signal)
      : timeoutSignal)
    : rest.signal;
  // 2026-11-29（E2E BUG-5）：多标签页乐观锁。保存配置（POST /api/config）时自动带上
  // 最近一次 GET /api/config 记下的世代号 X-Config-Rev；服务端若发现版本已变
  // （另一个标签页先写了），回 409 + 最新配置，这里统一提示冲突并把最新配置灌回
  // state.config，避免用旧快照 __replace__ 整体回滚对方的改动。
  // 在 api() 统一出口做，30+ 个保存入口无需各自改动。
  const isConfigPath = typeof path === 'string' && path.split('?')[0] === '/api/config';
  const isConfigPost = isConfigPath && (rest.method || 'GET').toUpperCase() === 'POST';
  // 数据重置期间全局冻结配置写入：其它标签页/弹窗/轮询都走 api()，这里是最
  // 后一道进程内闸门。只拦 POST；GET /api/config、/api/reset-data 等仍可用。
  if (isConfigPost && window.__qaConfigWriteFrozen) {
    const err = new Error('数据已重置，本窗口设置已冻结；请重启应用后再修改');
    err.code = 'CONFIG_WRITE_FROZEN';
    throw err;
  }
  const mergedHeaders = {
    'content-type': 'application/json',
    'x-console-token': CONSOLE_AUTH_TOKEN || CONSOLE_MARKER,
    ...(isConfigPost && state.configRev != null ? { 'x-config-rev': String(state.configRev) } : {}),
    ...(extraHeaders || {})
  };
  try {
    const res = await fetch(path, {
      headers: mergedHeaders,
      ...rest,
      ...(keepalive ? { keepalive: true } : {}),
      ...(reqSignal ? { signal: reqSignal } : {})
    });
    // 记下服务端返回的世代号：任何响应都可能带（内部 updateConfig 也会推进），
    // 用 Math.max 防止并发/乱序响应把世代号往回改。页面实例内只增不减。
    const revHdr = res.headers?.get?.('x-config-rev');
    if (revHdr != null && /^\d+$/.test(String(revHdr).trim())) {
      const rev = Number(String(revHdr).trim());
      state.configRev = Math.max(Number(state.configRev) || 0, rev);
    }
    const data = await res.json().catch(() => ({}));
    // 2026-11-29（E2E BUG-5）：409 配置冲突 —— 服务端回 {conflict:true, config}。
    // 灌回最新配置（含世代号），让本标签页立刻与服务端对齐；统一提示并抛带
    // conflict 标记的错误，调用方 catch 里会显示 e.message（已在后端本地化）。
    if (res.status === 409 && data && data.conflict === true) {
      if (data.config && typeof data.config === 'object') state.config = data.config;
      if (Number.isFinite(data.rev)) state.configRev = data.rev;
      state.configRemoteChangedAt = Date.now();
      try {
        window.dispatchEvent(new CustomEvent('qa-config-server-update', {
          detail: { conflict: true, rev: Number(data.rev) || state.configRev || 0 }
        }));
      } catch { /* 通知失败不影响抛错 */ }
      const now = Date.now();
      if (now - Number(api._lastConflictHint || 0) > 2000) {
        api._lastConflictHint = now;
        try {
          // 2026-12-04（第二批 A4）：qaToast 第二参是 {tone,timeout} 对象，不是字符串。
          // 旧写法传 'warn' → tone 落回 info、2.6 秒消失，用户根本来不及反应。
          // 配置冲突与"未落盘"同级，改用 err 色 + 8 秒，确保看清。
          if (typeof window.qaToast === 'function') {
            window.qaToast(`⚠️ ${data.error || '配置冲突，请刷新后重试'}`, { tone: 'err', timeout: 8000 });
          } else if (typeof qaAlert === 'function') qaAlert(`⚠️ ${data.error || '配置冲突，请刷新后重试'}`);
        } catch { /* 提示不可用不影响流程 */ }
      }
      const err = new Error(data.error || '配置冲突，请刷新后重试');
      err.status = 409;
      err.conflict = true;
      err.data = data;
      throw err;
    }
    // 2026-10-20：后端没给 data.error 时，旧代码直接抛 `HTTP 500` —— 用户看到的是
    // 「保存失败：HTTP 500」，既不知道是谁的问题，也不知道下一步干什么。
    // 状态码分档翻译成人话；后端给了 error 就以它为准（src/error-l10n.js 已本地化）。
    if (!res.ok) {
      // 2026-11-22 修（P2）：把后端报告挂到 error 上再抛。整包导入/回滚部分失败
      //   返回 HTTP 400 + 完整报告（messages/stats/backupId），旧代码只保留
      //   `data.error` 一句话，调用方拿不到失败明细，也无法提示如何回滚。
      const err = new Error(data.error || httpStatusText(res.status));
      err.status = res.status;
      err.data = data;
      throw err;
    }
    // 2026-11-29（静默失败专项 S2-2）：/api/config 在"内存已生效、磁盘没写成"
    //   （磁盘满 / 杀软占用 / 本次启动读配置失败）时回 200 + saved:false + warning。
    //   但 42 个直接 POST 的入口没有一个检查它 —— 界面照样报"已保存"，重启全回退。
    //   在统一出口兜住：如实告知（30 秒节流，避免持续失败时反复弹），不改调用方流程。
    if (data && data.saved === false && data.warning) {
      const now = Date.now();
      if (now - Number(api._lastUnsavedHint || 0) > 30000) {
        api._lastUnsavedHint = now;
        try {
          // 2026-12-04（第二批 A4）：同上，'warn' 字符串参数无效（qaToast 只认
          // opts.tone）。"内存生效但没写盘"与"保存成功"直接相反，必须用 err 色 +
          // 8 秒长提示，否则用户按常规"已保存"认知操作后重启会丢全部配置。
          if (typeof window.qaToast === 'function') {
            window.qaToast(`⚠️ ${data.warning}（本次改动尚未写入磁盘，请勿关闭应用；可重试保存一次）`,
              { tone: 'err', timeout: 8000 });
          } else if (typeof qaAlert === 'function') qaAlert(`⚠️ ${data.warning}`);
        } catch { /* 提示不可用不影响保存流程 */ }
      }
    }
    // 本页自己刚成功写入配置：记下这一代。设置页的 doSave 用它区分
    // “本页快捷开关/其它入口写的”与“别的标签页写的”，否则下一次表单保存
    // 会把同页写入误判成远端更新，清掉用户正在输入的脏字段。
    if (isConfigPost) {
      state.configLocalRev = Math.max(Number(state.configLocalRev) || 0, Number(state.configRev) || 0);
    }
    return data;
  } catch (e) {
    // R112：网络层失败单独计数。服务端 keep-alive 超时后 Chromium 若复用了那条
    // 半死 socket，fetch 会抛 TypeError: "Failed to fetch"（此时 curl 依然正常，
    // 是渲染端 socket 池的问题，不是服务端挂了）。连续失败说明池卡死了 ——
    // 触发一次自愈（重建 SSE + 必要时整页重载），否则用量页/会话列表会永远停
    // 在那张转圈的"加载中…"上，只能重启，即用户反馈的"卡加载"。
    if (e && e.name === 'TypeError' && /Failed to fetch|NetworkError|network/i.test(String(e.message))) {
      noteNetworkFailure();
      // R125-P2-1：网络层失败单独转译。旧代码原样往上抛 "Failed to fetch"，
      // 群友看到的是一段英文，既不知道该重试还是该查端口，也没法转述给别人。
      // ⚠️ 这条路径同时覆盖「服务真没起（端口不通）」与 R112 那条
      //    「服务端活着、但渲染端 socket 池卡了（keep-alive 半死 socket）」——
      //    两者前端表现完全一样，所以文案里两种可能都写上，别只说一种。
      // R13 二刷 P2：转译后必须留下瞬态标记，否则 apiWithRetry 的英文正则
      // 永远命中不了这条唯一的网络失败路径，重试保护等于没写。
      const e2 = new Error('连不上控制台服务（网络层失败：服务可能没起、端口被占、被杀软拦截，或连接被重置）');
      e2.transient = true;
      throw e2;
    }
    // AbortSignal.timeout 抛的是 TimeoutError DOMException，message 是英文，
    // 转成用户能看懂的中文（调用方的 catch 直接展示 e.message）
    if (e && e.name === 'TimeoutError') throw new Error(`请求超时（${Math.round((timeoutMs || 0) / 1000)} 秒无响应）`);
    throw e;
  }
}

function fmtTime(ts) {
  if (!ts) return '-';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  // R194（2026-11-04）：时间口径统一 —— 今天的只显示时钟（与会话卡头的
  // fmtClock HH:MM:SS 同格式），非今天的才带日期。原来一律 MM-DD HH:mm，
  // 列表里"更新于 今天 18:44"这种最常见的场景反而看不出秒、和卡头对不上。
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtClock(ts) {
  // 2026-11-28 修（审查 P3）：无空值兜底 —— ts=0/undefined 时输出 epoch 本地时间
  // "08:00:00"。与同文件 fmtTime 的口径对齐。
  if (!ts) return '-';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/**
 * 密钥输入归一化（2026-12-06）。
 *
 * 页面不再把 `******` 写进可编辑 input 的 value；但用户可能从旧页面/剪贴板
 * 粘到整串掩码，或保留旧 DOM 的掩码。
 *   · 空串、纯 `******`（整串都是星号）→ ''（= 保持不变，不落盘）
 *   · 其它一律原样返回
 * 2026-12-06（复核）：原实现还会把任何以 `******` 开头的值剥掉前 6 个字符。
 *   OneBot 令牌是用户自定义的任意字符串，`******abc` 会被静默存成 `abc`，
 *   保存后协议端连不上、且界面没有任何提示。掩码前缀只在"整串都是星号"时
 *   才成立，所以这里只保留整串判断。
 */
function cleanSecretValue(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (/^\*{6,}$/.test(s)) return '';
  return s;
}

/* 按钮加载态（2026-11-16）：契约见 01-base.css 的 .btn-spin 注释 ——
   **不改文案**，只注入 spinner + .is-loading，避免换字导致的横向跳动。
   旧写法（btn.textContent = '测试中…' / finally 再改回来）会让 `.btn`（nowrap、
   自适应宽）连同同一行控件左右跳一下；这里保留原文案、只加 spinner。
   幂等：重复 on 不叠 spinner，重复 off 不会误清按钮里的图标等既有子节点。 */
function qaBtnBusy(btn, on) {
  if (!btn) return btn;
  const busy = btn.classList.contains('is-loading');
  if (on) {
    if (busy) return btn;
    // 只给「纯文本按钮」升级结构：本来就有子元素（图标 + 文字）的按钮不重构，
    // 只加 class —— 否则会把既有子节点吞掉。
    if (!btn.querySelector('.btn-spin') && !btn.children.length) {
      const text = btn.textContent;
      btn.textContent = '';
      const sp = document.createElement('span');
      sp.className = 'btn-spin';
      sp.setAttribute('aria-hidden', 'true');
      const lb = document.createElement('span');
      lb.className = 'btn-label';
      lb.textContent = text;
      btn.append(sp, lb);
    }
    btn.classList.add('is-loading');
    btn.setAttribute('aria-busy', 'true');
    // CSS 里 `.btn.is-loading:disabled { opacity:1 }` 是特意压过 .btn:disabled 的，
    // 所以这里必须同时设 disabled（否则视觉上"没在忙"、还能被再点一次）。
    if ('disabled' in btn) btn.disabled = true;
  } else {
    if (!busy) return btn;
    btn.classList.remove('is-loading');
    btn.removeAttribute('aria-busy');
    if ('disabled' in btn) btn.disabled = false;
    const lb = btn.querySelector('.btn-label');
    const sp = btn.querySelector('.btn-spin');
    // 只还原由本函数升级过结构的按钮（正好两个子节点 = spinner + label），
    // 避免吃掉按钮里的图标等既有子节点。
    if (lb && sp && btn.children.length === 2) btn.textContent = lb.textContent;
  }
  return btn;
}
// 显式挂到 window：调用点分散在 7 个脚本里，且已有代码用 window.xxx 探测的方式引用全局
window.qaBtnBusy = qaBtnBusy;

/**
 * 2026-12-09 动画审查：统一的「单元素单动画」播放入口。
 *
 * 为什么需要：项目里散落着十来处裸 `el.animate(...)`，每次调用都新建一个 Animation
 * 对象、从不对上一段做 cancel。同一元素上叠着多个 `translateY(6px) → none` 时，
 * 后创建的生效，但**每次触发都从 6px 重新起播** —— 快速连点 / 快速切页时画面反复
 * "下沉 6px 再上来"，观感就是抖动与不连贯。
 *
 * 做法：把动画引用存到元素上（默认 key `__qaAnim`），再次播放前先 cancel 旧的；
 * 播完自动清引用，不留常驻合成层。
 *
 * @param {Element} el        目标元素
 * @param {Keyframe[]} frames 关键帧
 * @param {KeyframeAnimationOptions} options 动画参数
 * @param {string} [key]      同一元素要并存多段动画时换一个 key（如 '__qaSpin'）
 * @returns {Animation|null}  动画对象（调用方可能需要给它打标记，例如 __qaKeep）；
 *                            WAAPI 不可用时返回 null，元素保持静态。
 */
function qaAnimateOnce(el, frames, options, key = '__qaAnim') {
  if (!el || typeof el.animate !== 'function') return null;
  try {
    const prev = el[key];
    if (prev) { try { prev.cancel(); } catch { /* 已结束或已销毁 */ } }
    const a = el.animate(frames, options);
    el[key] = a;
    a.addEventListener('finish', () => { if (el[key] === a) el[key] = null; }, { once: true });
    return a;
  } catch { return null; }
}
window.qaAnimateOnce = qaAnimateOnce;

const STATUS_LABEL = { waiting: '等待中', done: '已发言', noreply: '未回复', running: '运行中', error: '出错', aborted: '中止' };

// ── 启动 loading 壳：页面先渲染，等服务可用后自动隐藏 ──
const loadingOverlay = $('#loading-overlay');
/* 2026-12-10 a11y：启动遮罩期间把背景导航/主舞台设为 inert，避免 Tab 跑到遮罩后面。
   顶栏的窗口控制（#win-controls）刻意不锁 —— 启动卡住时用户仍能最小化/关闭。 */
const __qaBootInert = [$('#tabs'), $('.stage'), $('#bigpage')].filter(Boolean);
for (const el of __qaBootInert) {
  try { el.inert = true; } catch { /* 老 Chromium 不支持 inert 时忽略 */ }
}
try { loadingOverlay?.focus({ preventScroll: true }); } catch { /* ignore */ }

/** 启动遮罩的焦点范围：遮罩内控件 + 顶栏窗口控制（保留关闭/最小化能力）。 */
function qaBootFocusables() {
  const list = [];
  if (loadingOverlay) {
    loadingOverlay.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')
      .forEach((el) => list.push(el));
  }
  document.querySelectorAll('#win-controls .win-btn:not([disabled])').forEach((el) => list.push(el));
  return list.filter((el) => !el.hidden && el.getClientRects().length > 0);
}

/** Tab 在「启动遮罩 + 窗口控制」内循环，不进入背后的页面（R-04）。 */
function qaBootTrapKeydown(e) {
  if (e.key !== 'Tab' || !loadingOverlay || !loadingOverlay.isConnected) return;
  const list = qaBootFocusables();
  if (!list.length) return;
  const idx = list.indexOf(document.activeElement);
  if (e.shiftKey) {
    if (idx <= 0) {
      e.preventDefault();
      try { list[list.length - 1].focus(); } catch { /* ignore */ }
    }
  } else if (idx === -1 || idx === list.length - 1) {
    e.preventDefault();
    try { list[0].focus(); } catch { /* ignore */ }
  }
}
document.addEventListener('keydown', qaBootTrapKeydown, true);
const loadingStatus = $('#loading-status');
const loadingLogs = $('#loading-logs');
let appReady = false;
let bootLogs = [];
// R125-P0-3：失败卡片里的日志 <pre> 一旦渲染出来，就存引用；
// setLoadingStatus 在后台继续轮询期间同步更新它，卡片日志实时滚动而不是定格。
let failureLogEl = null;
// R125-P1-3：页面加载时刻。bootLogs 每行带一个「距今多少秒」。
// 群友截图里那种 5~6 秒一行、整齐得像钟摆的日志，光看墙钟时间看不出所以然
// （2026-10-14 群友那张图：19:21:46 → 19:21:51 → 19:21:57 … 每步 5~6 秒）。
// 带上偏移才能一眼看出「这是 5 秒超时 + 1 秒间隔的固定步长」，
// 而不是"服务每隔 5 秒才动一下"——后者会让人以为服务在挣扎，其实它只是没被问到。
const bootT0 = Date.now();

function setLoadingStatus(text) {
  const off = ((Date.now() - bootT0) / 1000).toFixed(1);
  bootLogs.push(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })} +${off}s] ${text}`);
  const tail = bootLogs.slice(-12).join('\n');
  if (loadingStatus) loadingStatus.textContent = text;
  if (loadingLogs) loadingLogs.textContent = tail;
  // R125-P0-3：后台轮询期间，失败卡片里的日志也跟着滚，用户能实时看到"服务在动"。
  if (failureLogEl) failureLogEl.textContent = tail;
}

// 2026-10-23：启动壳日志默认折叠 —— 原来 <pre> 常显，萌新一启动先被一堵等宽小字
// 墙迎面砸上来。现在折成一行「查看详细日志」，点了才展开；展开态只活到本次启动
// （overlay 整个会被 remove，没有落盘的必要）。失败卡片（showBootFailure）里的
// 日志仍然常显 —— 那时候用户就是来看日志找原因的。
const loadingLogsToggle = $('#loading-logs-toggle');
if (loadingLogsToggle && loadingLogs) {
  loadingLogsToggle.addEventListener('click', () => {
    const willShow = loadingLogs.hidden;
    loadingLogs.hidden = !willShow;
    loadingLogsToggle.textContent = willShow ? '收起详细日志' : '查看详细日志';
    loadingLogsToggle.setAttribute('aria-expanded', String(willShow));
  });
}

function hideLoading() {
  const firstReady = !appReady;
  appReady = true;
  /* 2026-12-10 a11y：解除启动期间对背景导航/主舞台的 inert；
     首次就绪后把焦点交还主界面（有弹窗时让弹窗自己管焦点）。 */
  for (const el of __qaBootInert) {
    try { el.inert = false; } catch { /* ignore */ }
  }
  // 启动焦点陷阱只在遮罩存在期间生效（R-04）。
  document.removeEventListener('keydown', qaBootTrapKeydown, true);
  failureLogEl = null;   // R125-P0-3：自愈后卡片已收起，断开日志引用
  if (loadingOverlay) {
    // 2026-12-09 审查修复（两处）：
    //   ① **先放行点击**。.loading-overlay 是 position:fixed + z-index:999、没有
    //      pointer-events:none，旧实现在淡出的 250ms + 50ms 空档里仍完全拦截点击 ——
    //      用户看到界面已经可用，点了却没反应。opacity:0 不影响命中测试，必须显式关。
    //   ② 整屏 opacity 换成「遮罩硬切 + 卡片淡出」。旧实现给整个遮罩（覆盖整个视口
    //      约 1.4MP）播 250ms opacity，软件渲染下每帧要混合整屏，而此刻 loadSessions /
    //      loadMemoryView / connectSSE / renderSideNav 全在并发 —— 首启掉帧的主要来源。
    //      遮罩底色与页面底色同源（--layer-0 / --page-bg），硬切不刺眼；只让居中的
    //      .loading-card 淡出，面积小一个数量级。
    loadingOverlay.style.pointerEvents = 'none';
    const card = loadingOverlay.querySelector('.loading-card');
    // 2026-12-09 复核：真正做「遮罩硬切 + 卡片淡出」。
    //   上一版虽然写了同样的注释，实际仍给整屏遮罩挂了 `transition: opacity .2s`，
    //   软件渲染下这 200ms 依旧每帧在 CPU 上混合整个视口（≈1.4MP），与注释矛盾。
    //   遮罩里只有一层与页面同源的底色，直接透明化不会闪；卡片自己 160ms 淡出，
    //   180ms 后整体移除（比卡片多留 20ms，避免最后一帧被硬切）。
    // 2026-12-12 修：补 fill:'forwards'。.loading-card 自身没有 opacity 声明，
    //   没有 fill 时 160ms 一结束卡片就弹回 opacity:1，而遮罩要 180ms 才移除 ——
    //   中间那 20ms（1~2 帧）卡片是全不透明的，正是注释想避免的"最后一帧被硬切"。
    if (card && typeof card.animate === 'function') {
      try { card.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, easing: 'ease', fill: 'forwards' }); } catch { /* 不支持 WAAPI 就直接消失 */ }
      loadingOverlay.style.background = 'transparent';
      setTimeout(() => { loadingOverlay?.remove(); }, 180);
    } else {
      // 不支持 WAAPI：没有可淡出的卡片，直接移除，不再做整屏 opacity。
      loadingOverlay.remove();
    }
  }
  if (firstReady) {
    setTimeout(() => {
      if (document.querySelector('.modal-overlay:not(.closing), .model-modal-overlay:not(.closing)')) return;
      const target = document.querySelector('#tabs .nav-item.active') || document.querySelector('#launch-btn');
      try { target?.focus({ preventScroll: true }); } catch { /* ignore */ }
    }, 0);
  }
}

/** R125-P0-1：探测「控制台服务（HTTP）本身活着吗」—— 不碰任何业务逻辑。
 *  /api/version 是零依赖的极简路由（routes.js:3268），拿它当"服务活着"的证据。
 *
 *  为什么需要：旧逻辑从头到尾只探 /api/status 一个接口，于是
 *    · HTTP 没起（端口拒绝连接）→ 报"服务还没响应：请求超时"
 *    · HTTP 起了但 /api/status 慢（旧版本 / OneBot 未连）→ 也报同一句
 *  两类故障被当成一种，而它们的自救方法完全不同（前者查端口和杀软，
 *  后者只需再等一等）。失败时补这一下就能分开。
 *  ⚠️ 只在失败路径上跑，正常启动一次都不多请求。 */
async function pingConsole() {
  try {
    await api('/api/version', { signal: AbortSignal.timeout(2500) });
    return true;
  } catch { return false; }
}

// 最后一次探测到的"服务是否活着"，showBootFailure 用它决定给哪套文案
// （null = 一次都没探到，按最保守的说法处理）。
let lastConsoleAlive = null;

async function pollUntilReady(startedAt) {
  try {
    // ⚠️ 单次请求必须有超时（R45）：fetch 在网络栈层面"既不 resolve 也不 reject"时，
    //    await 会永久挂住 —— 启动循环停在第一次调用上，界面永远显示最开始那句
    //    "正在启动 QQ Agent 服务…"（R44 用户看到的就是这个）。加了超时至少能继续下一轮。
    const status = await api('/api/status', { signal: AbortSignal.timeout(5000) });
    lastConsoleAlive = true;
    if (!status.onebot?.connected) setLoadingStatus(status.onebot?.diagnosis || '协议端已就绪，正在等机器人上线…');
    else setLoadingStatus(`机器人已上线${status.onebot.self ? `（${status.onebot.self.nickname}）` : ''}，即将进入控制台…`);
    // 服务已可达，无需等到 OneBot 完全连上即可进入控制台（体检卡会继续提示）
    return 'ok';
  } catch (e) {
    // startedAt 由 bootLoop 传入：曾经在这里声明，每轮重置，
    // 45 秒超时判定永远为 false，"启动超时"提示从未出现过
    const secs = Math.round((Date.now() - startedAt) / 1000);
    // e.message 已被 api() 转译过（超时 → 「请求超时（5 秒无响应）」、
    // 网络层 → 「连不上控制台服务（…）」），这里直接用，不再判 e.name。
    const why = e?.message || String(e);
    // R125-P0-1：失败时补一次"服务到底活着没"，两类故障写进日志时分开说。
    const alive = await pingConsole();
    lastConsoleAlive = alive;
    setLoadingStatus(alive
      ? `服务在跑，但状态接口没回：${why}（已等待 ${secs} 秒）`
      : `连不上控制台服务：${why}（已等待 ${secs} 秒）`);
    // R125-P0-3：45 秒只是"该给用户看卡片了"的门槛，不是"放弃"的门槛。
    // 超过 45 秒返回 'giveup'（让 bootLoop 渲染卡片），但**仍然继续轮询**——
    // 后端一旦能回（慢机器建完索引、OneBot 连上、或只是瞬时网络抖动恢复），
    // 下一轮 pollUntilReady 直接返回 'ok'，bootLoop 原地恢复，不再卡死等手动刷新。
    return Date.now() - startedAt > 45000 ? 'giveup' : 'fail';
  }
}

/** 启动失败兜底界面：不再无限转圈，给出原因、实时日志和自救按钮；且后台仍在轮询，
 *  后端一旦恢复会自动收起卡片继续走（见 bootLoop 的 giveup 分支，R125-P0-3）。
 *  本函数只负责"渲染一次卡片"，重复进入只更新日志文本、不重建 DOM。 */
function showBootFailure() {
  const card = document.querySelector('#loading-overlay .loading-card');
  appReady = false;   // 保持"未就绪"，主进程看门狗据此重载 / 弹窗提示
  if (!card) return;
  if (failureLogEl) return;  // 已经渲染过，bootLoop 之后每轮只更新日志文本，不重建 DOM

  card.innerHTML = '';
  const title = document.createElement('div');
  title.className = 'loading-title';
  title.textContent = '界面没能启动完成';
  const sub = document.createElement('div');
  sub.className = 'loading-sub';
  // R125-P0-1：按"服务到底活着没"给两套不同的引导 —— 死端口（ECONNREFUSED / 杀软拦截）
  // 和"端口在、业务没好"是两种完全不同的自救路径，别再混着说。
  sub.textContent = lastConsoleAlive === false
    ? '页面连不上控制台服务（HTTP 端口没起 / 被杀软拦截 / 端口被占）。后端多半没起来，看下面的日志找原因，或点「打开日志目录」排查。'
    : '控制台服务 45 秒内还没完全就绪。后端多半是正常在跑的，通常是页面这一侧没能连上它，或 OneBot 还在连 —— 后台仍在重试，连上会自动继续。';

  const pre = document.createElement('pre');
  pre.className = 'loading-logs';
  pre.textContent = (bootLogs || []).slice(-12).join('\n');
  failureLogEl = pre;

  const btnRow = document.createElement('div');
  btnRow.style.marginTop = '10px';
  btnRow.style.display = 'flex';
  btnRow.style.gap = '8px';
  btnRow.style.flexWrap = 'wrap';

  // ① 重新加载界面（带 6 秒冷却，R125-P2-5：防止手抖连点把刚起来的页面又刷掉）
  const btn = document.createElement('button');
  btn.className = 'btn btn-small';
  btn.id = 'boot-retry-btn';
  btn.textContent = '重新加载界面';
  let cooling = false;
  btn.addEventListener('click', () => {
    if (cooling) return;
    cooling = true;
    btn.disabled = true;
    let left = 6;
    btn.textContent = `重新加载界面（${left}s）`;
    const t = setInterval(() => {
      left -= 1;
      if (left <= 0) { clearInterval(t); location.reload(); }
      else btn.textContent = `重新加载界面（${left}s）`;
    }, 1000);
  });

  // ② 打开日志目录（R125-P0-2：需主进程桥 shell.openPath）
  const logBtn = document.createElement('button');
  logBtn.className = 'btn btn-small';
  logBtn.textContent = '打开日志目录';
  logBtn.addEventListener('click', () => {
    // 浏览器里打开控制台（无桌面壳）时没有 openLogDir 这个桥，点了没反应是正常的
    try { window.qqaDesktop?.openLogDir?.(); } catch (_) { /* 无桌面壳时忽略 */ }
  });

  // ③ 复制错误详情（R125-P0-2：纯前端，便于发群里/贴给开发者）
  const copyBtn = document.createElement('button');
  copyBtn.className = 'btn btn-small';
  copyBtn.textContent = '复制错误详情';
  copyBtn.addEventListener('click', async () => {
    const detail = `QQ Agent 启动失败（${new Date().toLocaleString('zh-CN')}）\n服务是否可达：${lastConsoleAlive}\n\n${(bootLogs || []).slice(-12).join('\n')}`;
    try {
      await navigator.clipboard.writeText(detail);
      copyBtn.textContent = '已复制 ✓';
      setTimeout(() => { copyBtn.textContent = '复制错误详情'; }, 1500);
    } catch (_) { copyBtn.textContent = '复制失败'; }
  });

  btnRow.append(btn, logBtn, copyBtn);
  card.append(title, sub, pre, btnRow);

  // R125-P2-4：通知主进程把这次启动失败 + 尾部日志写进主进程日志，便于远程排查。
  try { window.qqaDesktop?.reportBootFailure?.({ logs: (bootLogs || []).slice(-12), alive: lastConsoleAlive }); } catch (_) { /* 上报失败不影响错误卡片展示 */ }
}

async function bootLoop() {
  const startedAt = Date.now();
  let shownFailure = false;
  // R125-P0-3：45 秒后只"亮卡片"不"放弃"，后端一旦恢复即原地收起卡片继续走，
  // 彻底解决"卡 45 秒就死、只能手动刷新"的体感。看门狗的 60 秒重载作为兜底仍有效。
  // ⚠️（2026-10-19 修）上限从"240 次"改为"24 分钟"硬时间预算：旧实现按"每轮
  //    ~6 秒"（状态接口超时 5s + 探测 2.5s + sleep 1s）估出"≈24 分钟"，但只有
  //    超时路径才这么慢 —— 最常见的死端口（ECONNREFUSED）毫秒级失败，240 轮
  //    ≈4 分钟就穷尽退出，"后台仍在重试"的承诺恰恰在最需要它的场景最先失效。
  const BOOT_MAX_MS = 24 * 60_000;
  while (Date.now() - startedAt < BOOT_MAX_MS) {
    const result = await pollUntilReady(startedAt);
    if (result === 'ok') { hideLoading(); return; }
    if (result === 'giveup' && !shownFailure) { showBootFailure(); shownFailure = true; }
    await new Promise((r) => setTimeout(r, 1000));
  }
  // 真正穷尽（24 分钟仍连不上）：保留失败卡片，不再轮询，等用户手动操作（按钮/看门狗重载）。
}

// ── 就绪度体检（傻瓜式引导的核心） ──
function assessReadiness(cfg, status) {
  const checks = [];
  if (!cfg) return { ready: false, checks: [{ ok: false, label: '配置加载失败' }] };
  // 拆成"接口地址"与"模型"两步：合并判断时新手分不清到底缺哪个。
  // 出厂 baseUrl 为空，第一条会直接指出该填什么。
  const urlOk = !!String(cfg.api.baseUrl || '').trim();
  checks.push({
    ok: urlOk,
    label: urlOk ? `接口地址：${cfg.api.baseUrl}` : '还没有填接口地址（Base URL，必填）：官方 API 或中转站提供的 OpenAI 兼容地址',
    fix: urlOk ? null : 'settings-api'
  });
  const modelOk = !!String(cfg.api.model || '').trim();
  checks.push({
    ok: modelOk,
    label: modelOk ? `模型已选择：${cfg.api.model}` : '还没有选择模型（填好地址后点「获取列表」或手动添加）',
    fix: modelOk ? null : 'settings-api'
  });
  const allowOk = (cfg.allow?.groups?.length || cfg.allow?.private?.length || cfg.allowAllWhenEmpty);
  checks.push({ ok: !!allowOk, label: allowOk ? `白名单：${(cfg.allow.groups || []).length} 个群 / ${(cfg.allow.private || []).length} 个好友` : '还没有配置白名单（必填）', fix: allowOk ? null : 'settings-allow' });
  // status 在启动早期为空：state.status 初值是 null，而设置页可能在首次 /api/status
  // 返回前就被渲染（loadSettings → renderSettings → 页头体检）。这里只防了 cfg 没防
  // status，导致 `status.onebot.diagnosis` 抛 TypeError，被 error-boot 弹成右下角报错。
  // 归一化后按"状态未知"表述，既不崩也不误报"机器人没连上"。
  const ob = status?.onebot || {};
  const obOk = ob.connected;
  checks.push({
    ok: !!obOk,
    label: obOk
      ? `机器人已上线${ob.self ? `（${ob.self.nickname}）` : ''}`
      : (status ? (ob.diagnosis || '机器人没连上 —— 请到「连接」页看看') : '正在读取机器人连接状态…'),
    fix: obOk ? null : 'connection-tab'
  });
  return { ready: urlOk && modelOk && allowOk && obOk, checks };
}

// r94：横幅内容签名。refreshStatus 每轮都会调到这里，而旧实现只要横幅该显示
// 就无条件 `banner.innerHTML = html` —— 值没变也把整块重建（两个按钮和它们的
// click 监听器一起重造）。暂停中 / 一直未连接时，用户看到横幅周期性闪一下。
// 现在内容串不变就不动 DOM（按钮与监听器原地保留）。
let lastBannerHtml = null;
function renderBanner() {
  const banner = $('#banner');
  const s = state.status;
  let show = false;
  let html = '';
  // 预算保险丝已移除：原先这里有一个 pauseReason === 'budget' 的分支
  if (state.paused) {
    show = true;
    html = '⏸ 机器人已暂停，不会处理任何消息。';
  } else if (state.statusStale) {
    // 2026-10-23（P1-3）：后端持续无响应（01-boot.js 连续 3 次 /api/status 失败）
    // 时，顶栏改了口径，但主界面左栏身份卡还是旧数据、而"曾经连上又掉线"的
    // 情况旧逻辑压根不亮横幅 —— 用户以为一切正常，反复戳界面。这里补一条
    // 醒目横幅 + 一个"重新加载页面"的出路。
    show = true;
    html = '🛑 和控制台失去联系，界面显示的可能还是旧状态'
      + ' <button class="btn btn-small" id="banner-reload-btn">重新加载页面</button>';
  } else if (s && !s.onebot.connected && !s.onebot.everConnected) {
    show = true;
    // 2026-10-19：横幅此前是纯文字，想动手只能去找顶栏就绪圆点（hover 才知道能点）。
    // 补一个直达按钮 —— 与签名机制兼容：html 变了才重建，监听器在重建分支里补挂。
    // 2026-10-20：原文案把未连接一律归因于「连接组件是否启动」，可最常见的其实是
    // 机器人 QQ 没登录（协议端好着呢）。这里按协议端端口是否在监听分两档说。
    // 2026-10-23：协议端改由用户自装（SnowLuma / NapCat），所以不再说"没启动"，
    // 而是"没在运行 / 没监听端口" —— 用户可能是压根没装。
    const protoUp = !!s.protocol?.portOpen;
    html = protoUp
      ? '🔌 机器人没连上 · 多半是机器人 QQ 还没登录 <button class="btn btn-small" id="banner-goto-connection-btn">去排查</button>'
      : '🔌 机器人没连上 · 协议端（SnowLuma / NapCat）没在运行 <button class="btn btn-small" id="banner-goto-connection-btn">去连接页</button>';
  }
  banner.classList.toggle('hidden', !show);
  if (show) {
    if (state.paused) {
      html += ` <button class="btn btn-small" id="banner-resume-btn">恢复</button>
        <button class="btn btn-small btn-danger" id="banner-resume-read-btn" title="恢复运行，并把暂停期间积压的所有未读消息直接标记为已读（不再处理）">恢复并全部标为已读</button>`;
    }
    // r94：内容没变就不重建（见 lastBannerHtml 的说明）
    if (html !== lastBannerHtml) {
      lastBannerHtml = html;
      banner.innerHTML = html;
      // 注意：横幅里从来没有 #banner-goto-settings 这个元素（旧的死监听，已删）
      const resumeBtn = $('#banner-resume-btn');
      if (resumeBtn) resumeBtn.addEventListener('click', () => resumePause({ skipBacklog: false }));
      const resumeReadBtn = $('#banner-resume-read-btn');
      if (resumeReadBtn) resumeReadBtn.addEventListener('click', () => resumePause({ skipBacklog: true }));
      const gotoConnectionBtn = $('#banner-goto-connection-btn');
      if (gotoConnectionBtn) gotoConnectionBtn.addEventListener('click', () => switchTab('connection'));
      // N(第五轮)：status-stale 横幅上的"重新加载页面"曾无任何监听器，是死按钮。
      // 复用 trySafeNetworkReload（兼顾未保存内容提示），别用裸 location.reload。
      const reloadBtn = $('#banner-reload-btn');
      if (reloadBtn) reloadBtn.addEventListener('click', () => trySafeNetworkReload());
    }
  } else {
    // 藏起来时把签名清空：下次重新显示一定会重建一次，不赌"隐藏期间 DOM 没被动过"。
    lastBannerHtml = null;
  }
}

async function resumePause({ skipBacklog = false } = {}) {
  try {
    if (skipBacklog) {
      await api('/api/pause', { method: 'DELETE', body: '{}' });
    } else {
      await api('/api/pause', { method: 'POST', body: JSON.stringify({ paused: false }) });
    }
    await refreshStatus();
    if (state.tab === 'chats') loadChats({ quiet: true });
  } catch (e) {
    // 2026-10-20：原来只写 console —— 用户点横幅上的「恢复」，失败时界面毫无反应，
    // 只能再点一次（还是没反应），看起来像按钮坏了。必须说出来。
    console.error('恢复失败:', e);
    try { qaAlert(`恢复运行失败：${e?.message || e}\n\n机器人仍处于暂停状态。请确认程序还在运行，然后再试一次。`); } catch { /* 弹窗不可用则只留控制台 */ }
  }
}

function switchTab(name, opts) {
  // 「左侧栏切子页」可以传 { animate: false }：只换内容、不播整页 4px 位移。
  // 顶部一级页签仍保留入场；子页切换右侧会显得像“跳一下”，这里单独关掉。
  const animatePage = !(opts && opts.animate === false);
  // 离开设置页（无论去哪）前，先把防抖窗口内还没落盘的改动立即保存。
  // 必须在页签切换、任何 loadXxx 触发**之前**做：等切走之后表单 DOM 还在
  // （只是视图隐藏）其实也能读，但"正在输入的最后一个字段"可能只过了
  // 防抖窗口的一部分 —— 不 flush 的话这次改动要等 600ms 定时器到点，
  // 期间用户看到的其它页签数据（用量/状态）就是旧配置算出来的。
  if (state.tab === 'settings' && name !== 'settings') flushSettingsSaves();
  // ⚠️ 2026-11-18 修（P1-2）：离开「工具」页时要停掉开发工单轮询。
  //   原来只在切换**子页**时停，切到会话/存档/用量等顶层页后 tick 仍判定
  //   `sub === 'orders'` 而继续跑：空闲 5 秒一次、有工单在跑 1 秒一次，且每次
  //   都整页重渲染一个不可见的 DOM。
  if (state.tab === 'harness' && name !== 'harness' && typeof stopDevPolling === 'function') {
    try { stopDevPolling(); } catch { /* 未初始化时忽略 */ }
  }
  // 2026-10-22：人设预览浮层是挂在 body 下的全局单例（人设市场页 / 已安装人设页
  // 共用），不再随页面容器一起隐藏 —— 切页时必须主动关掉，否则它会一直盖在新页面上。
  if (typeof closePersonaPreview === 'function') {
    try { closePersonaPreview(); } catch { /* 浮层没开时是空操作 */ }
  }
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  // ⚠️（2026-10-10 r86 修 P2）可访问性：把「当前页」用 aria 明确标出来。
  //    此前只用 .active 这个**纯视觉**类表达选中态 —— 屏幕阅读器读导航时
  //    听到的是一排没有状态差异的按钮，用户根本不知道自己在哪一页。
  //    aria-current="page" 是 WAI-ARIA 对「当前页」的标准表达（对比 aria-selected
  //    是给 tablist 用的）。二级左栏的具体项由 syncChrome 负责（它才知道 name 归属哪个组）。
  $$('.tab').forEach((t) => {
    if (t.classList.contains('active')) t.setAttribute('aria-current', 'page');
    else t.removeAttribute('aria-current');
  });
  // R91：切页挂起子动画（PCL2 AniControlEnabled）。110ms 挂载窗口内
  // 把「正被切走的那个 view」的过渡关掉，避免旧页残留的悬停态 / 浮层过渡
  // 在切换瞬间闪一下。
  // 2026-11-16 审查修复：原先给 body 加 .switching，CSS 用
  // `body.switching .view:not(.active) *` 命中全部 14 个非活动视图的后代，
  // 一次切页两次大范围样式重算。改为只给"正要离开的那一个 view"加 .leaving。
  // ⚠️ 2026-12-09 审查复核：**这条守卫实际是空转的**，已整段删除。
  //   下面那个循环（`v.classList.toggle('active', on)`）与它同处一个同步块，
  //   立刻就把旧 view 的 .active 摘掉 → display:none。display:none 的子树没有
  //   transition 可关，`.view.leaving * { transition:none !important }` 什么都不做，
  //   只留下一个无效 class 和一个 110ms 定时器。
  //   若将来真要做「旧页先播退场再隐藏」，需要改成异步两段式（播完再摘 .active），
  //   不能靠这里加 class 实现 —— 届时 CSS 侧的 .view.leaving 规则也需一并恢复。
  $$('.view').forEach((v) => {
    const on = v.id === `view-${name}`;
    if (on) {
      v.classList.toggle('no-page-anim', !animatePage);
      // 只给左侧子页切换加内容块淡入；顶层页签切换只用整页 2px 位移，
      // 不再做内容块透明度动画 —— 软件渲染下从 0/45% 起步都会看成“底下闪一下”。
      // 用量页是顶层页签，自然不再挂 qa-sub-enter，保留它自己的图表动画。
      // 2026-12-09 审查修复：挂起窗口从 1200ms 缩到 400ms。
      //   动画本身只有 150ms（qaSubBlockIn / qaSubBlockSoft）+ 最多 126ms 错峰延迟
      //   ≈ 280ms 就全部播完。旧实现把 class 留 1200ms，意味着这 1.2 秒内**任何**
      //   异步渲染（SSE 刷新 / loadModulePage 回包 / renderSettings 重建 / 轮询）
      //   新插入的 .mcard / .mk-card / .set-card / .cx-card 都会自动重播一遍淡入，
      //   用户看到的就是"内容出现后又闪一下"。400ms 足够覆盖整段动画，又把误触发
      //   窗口压到原来的三分之一。
      if (!animatePage) {
        v.classList.add('qa-sub-enter');
        clearTimeout(v.__qaSubEnterTimer);
        v.__qaSubEnterTimer = setTimeout(function () { v.classList.remove('qa-sub-enter'); }, 400);
      }
      // 2026-12-08：技能 / 插件 / 人设页的卡片再单独走一次错峰淡入。
      // qa-cards-enter 只负责卡片，页面头 / 内容块仍由 qa-sub-enter 的
      // qaSubBlockIn 负责；卡片延迟 14ms/张，封顶 126ms。
      var hasModuleCards = !!v.querySelector('.mcard');
      if (hasModuleCards) {
        v.classList.add('qa-cards-enter');
        var subCards = v.querySelectorAll('.mcard');
        for (var sci = 0; sci < subCards.length; sci++) {
          subCards[sci].style.animationDelay = Math.min(sci * 14, 126) + 'ms';
        }
        clearTimeout(v.__qaCardsTimer);
        v.__qaCardsTimer = setTimeout(function () { v.classList.remove('qa-cards-enter'); }, 400);
      } else if (v.id === 'view-skills' || v.id === 'view-plugins' || v.id === 'view-personas') {
        // 首次进入时卡片还没异步建出来：记一个短窗口，等 06 / 19 渲染完再补动画。
        v.__qaCardsEnterAt = Date.now();
      }
    } else {
      v.classList.remove('no-page-anim');
      v.classList.remove('qa-sub-enter');
      v.classList.remove('qa-cards-enter');
      clearTimeout(v.__qaSubEnterTimer);
      clearTimeout(v.__qaCardsTimer);
      v.__qaCardsEnterAt = 0;
    }
    v.classList.toggle('active', on);
    /* 切到不同视图时，.active 是新加上的，CSS 动画会自然播放，不需要
       `style.animation='none' + void offsetWidth + 复位` 那套强制回流。
       2026-12-06 晚：那一步在大页面上每次切页都要同步布局一次，快速连点
       顶部栏时会明显卡；只在“本来就是当前视图”时才需要重启动画。
       ⚠️ 2026-12-09 审查复核：这条分支恰恰是**最不需要动画**的场景 ——
       `state.tab === name` 只在"重复点当前页签"时成立，此时画面本来就没有任何变化，
       却每次都付一次强制同步布局 + 把整页 pageInLively 从头重播（观感是反复跳 2px）。
       重复点当前页签应该什么都不做（按下反馈由 .btn / .nav-item 自己的 :active 承担）。
       故整段删除：既省掉同步 reflow，也不再有重复点时的动画重启。 */
  });
  state.tab = name;
  if (state.quoteMode && name !== 'chats') exitQuoteMode();   // 离开存档页自动退出金句勾选
  // 2026-11-04（R174）：切回会话页用 quiet 加载。
  // 以前是无参调用，等于每次都走"全量渲染"分支：几百条会话时把列表整块
  // 推倒重画 —— 滚动位置回到顶部、悬停/拖拽的行被抹掉、还闪一下。
  // loadSessions 内部本就有签名短路（数据一字未变直接 return），但那道闸门
  // 只在 quiet=true 时生效；SSE 一直在推，切页时数据通常是没变的。
  // 传 quiet 后：没变 → DOM 原样保留（滚动位置、悬停状态都在）；变了 → 照常重绘。
  // 首次进入也能正确渲染：此时 state.sessionsSig 还是 undefined，签名必然不匹配。
  if (name === 'sessions') loadSessions({ quiet: true });
  // 壁纸页（内置模块 src/wallpaper 前端）：每次进入都重新拉列表，插件热重载换了壁纸能立刻看到。
  // 用 typeof 守卫 —— 14-wallpaper.js 若没装（纯核心部署），这里不能抛错。
  if (name === 'wallpaper' && typeof loadWallpaperPage === 'function') loadWallpaperPage();
  // 桌宠页（desktop-pet 插件）：进入才启动 4s 轮询与预览 URL 管理，离开立即停止并回收
  // ObjectURL —— 轮询跑在别的页面上会白耗电，预览不回收会漏内存。
  // typeof 守卫与壁纸页同口径：没装插件时这里不能抛错。
  if (name === 'desktop-pet' && typeof loadDesktopPetPage === 'function') loadDesktopPetPage();
  else if (typeof stopDesktopPetPage === 'function') stopDesktopPetPage();
  if (name === 'chats') loadChats({ quiet: true });   // 同上：没变就不重绘（R174）
  // 群名补底：设置页（人设分群按钮/活跃设置分群下拉）用 chatNameOf 取名字，
  // 依赖 state.chats —— 若用户没先进过存档页这里是空的，会只显示群号。
  // 进设置页时悄悄拉一次（quiet，失败不报错），列表已在就跳过。
  if (name === 'settings' && !(state.chats || []).length) {
    api('/api/chats').then((d) => { state.chats = d.chats || []; }).catch(() => {});
  }
  // 切回记忆页用 quiet：数据没变就不整块重建列表（与会话/存档页同口径，
  // 避免入场动画重播、hover/点击中的条目被换掉）。数据变更路径（整理完成/
  // 删除成员等）仍走全量 loadMemoryView()，不受影响。
  if (name === 'memory') loadMemoryView({ quiet: true });
  if (name === 'usage') loadUsageView({ force: true });
  // 2026-12-07：切页用 quiet —— 数据/筛选/搜索指纹没变就不整块重建顶部
  // （标题、按钮、状态筛选、来源、卡片），避免 innerHTML 重建叠加 .view.active
  // 入场动画时顶部"跳一下"。与会话/存档/记忆页同口径；用户主动刷新、装完模块
  // 走的是 rescan/fresh 分支，不受 quiet 影响。
  if (name === 'skills') loadModulePage('skill', { quiet: true });
  if (name === 'plugins') loadModulePage('plugin', { quiet: true });
  // 2026-10-22：已安装的人设页（左栏「下载 → 已安装 → 人设」）
  if (name === 'personas') loadPersonasPage();
  if (name === 'harness') loadHarnessPage();
  if (name === 'connection') loadConnectionPage();
  if (name === 'settings') {
    // 2026-10-23 修复：loadSettings 首行 await api('/api/config') 失败即 reject，
    // 此前无人 catch → 未处理拒绝；设置页保持空白或旧内容，没有任何提示与重试入口，
    // 用户看到的就是"点了设置没反应"。这里兜底成一张带「重试」的错误卡。
    loadSettings().catch((e) => {
      const box = document.getElementById('settings-form');
      if (!box) return;
      box.innerHTML = `<div class="empty-hint">设置加载失败：${esc(e?.message || e)}<br><br>`
        + '<button class="btn btn-small" id="settings-retry-btn" type="button">重试</button></div>';
      const btn = box.querySelector('#settings-retry-btn');
      if (btn) btn.addEventListener('click', () => switchTab('settings'));
    });
  }
}

// 2026-12-08：首次进入技能 / 插件页时，卡片是在 switchTab 之后异步渲染的，
// switchTab 只能在“已有卡片”时立即错峰。这里给 06 一个补播入口：模块页
// 渲染完卡片后调用，若还在切页后的 1.2s 窗口内，就补 qa-cards-enter + 延迟。
window.__qaModuleCardsEnter = function (root) {
  try {
    var view = root && root.closest ? root.closest('.view') : null;
    if (!view || !view.__qaCardsEnterAt) return;
    // 2026-12-09：窗口与 switchTab 侧统一收窄到 400ms（动画 150ms + 错峰 126ms + 余量）。
    if (Date.now() - view.__qaCardsEnterAt > 400) { view.__qaCardsEnterAt = 0; return; }
    var cards = view.querySelectorAll('.mcard');
    if (!cards.length) return;
    view.__qaCardsEnterAt = 0;
    view.classList.add('qa-cards-enter');
    for (var i = 0; i < cards.length; i++) {
      cards[i].style.animationDelay = Math.min(i * 14, 126) + 'ms';
    }
    clearTimeout(view.__qaCardsTimer);
    view.__qaCardsTimer = setTimeout(function () { view.classList.remove('qa-cards-enter'); }, 400);
  } catch (e) { /* 忽略 */ }
};

// ── 自定义下拉框（美化原生 <select>）──
// 原生 select 的弹出列表是操作系统渲染的，改不了样式、也没法做过渡动画。
// 这里把每个 <select> 换成自绘的 .sel 组件（隐藏原 select 但保留在 DOM ——
// val()/chk() 与 change 监听全部照常工作，getElementById 绑定零改动）。
// 由 MutationObserver 自动接管所有后渲染出来的 select（设置页/弹窗/连接页）。
// 2026-11-13：是否有展开的自绘下拉。同一时刻至多一个（打开会先关其它），
// 所以布尔足够。用它在全局滚动监听里做 O(1) 守卫，替代每次滚动都全 DOM
// querySelector('.sel.open, .sel-menu.open')（大页面快滚时的主要开销）。
let anySelOpen = false;

function enhanceOneSelect(sel) {
  if (sel.dataset.selEnhanced) return;
  sel.dataset.selEnhanced = '1';
  sel.style.display = 'none';

  const wrap = document.createElement('span');
  wrap.className = 'sel' + (sel.disabled ? ' sel-disabled' : '');
  const head = document.createElement('button');
  head.type = 'button';
  head.className = 'sel-head';
  // 自绘下拉的语义：屏幕阅读器至少要能听出「这是个下拉、当前是否展开」。
  head.setAttribute('aria-haspopup', 'listbox');
  head.setAttribute('aria-expanded', 'false');
  const CHEV = '<svg class="sel-arrow" viewBox="0 0 12 12" aria-hidden="true"><path class="ln" d="M2.5 4.5 6 8l3.5-3.5"/></svg>';
  head.innerHTML = '<span class="sel-label"></span>' + CHEV;
  const menu = document.createElement('span');
  menu.className = 'sel-menu';
  menu.setAttribute('role', 'listbox');
  wrap.appendChild(head);
  sel.after(wrap);
  // ⚠️（r107）菜单 portal 到 body：脱离 .sel 祖先的 backdrop-filter / overflow /
  //    transform 子树，软件渲染下下拉动画不再拖累毛玻璃层逐帧重光栅（卡顿根因）。
  document.body.appendChild(menu);
  // UI-24：portal 菜单与触发器互相关联 —— 页面重绘（innerHTML）销毁 wrap 时，
  // 由全局 MutationObserver 的 removedNodes 分支据此回收 body 上的菜单，
  // 否则每次重绘都泄漏一棵含全部 option 的子树（连接页日志面板每次刷新一次）。
  wrap._selMenu = menu;
  menu._selWrap = wrap;

  const label = () => (sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].text : '');
  const syncHead = () => {
    head.firstElementChild.textContent = label();
    // 空 select（没有任何 option）以前仍然能点开，弹出一个 10px 的空菜单；
    // 桌宠未启用时「已有 API 配置 / AI 模型」就是这种状态。空 / disabled
    // 一律标记出来，点开逻辑里直接拒绝。
    const blocked = !!sel.disabled || sel.options.length === 0;
    wrap.classList.toggle('sel-disabled', blocked);
    head.setAttribute('aria-disabled', blocked ? 'true' : 'false');
  };
  // 缓存菜单渲染快照：打开时先比较 options；内容没变就绝不重建 innerHTML。
  // 原先每次点击都把整个选项列表（有些下拉有上百项）销毁并重新创建，随后又
  // 立刻读取几何信息触发布局 —— 弹出瞬间主线程忙着重建 DOM，动画第一帧就掉了。
  let menuSnapshot = [];
  let menuSelectedIndex = -1;
  const syncMenu = () => {
    const options = sel.options;
    let changed = menuSelectedIndex !== sel.selectedIndex || menuSnapshot.length !== options.length;
    if (!changed) {
      for (let i = 0; i < options.length; i++) {
        const o = options[i], prev = menuSnapshot[i];
        if (o.value !== prev.value || o.text !== prev.text || o.disabled !== prev.disabled) { changed = true; break; }
      }
    }
    if (!changed) return;
    menu.innerHTML = [...options].map((o, i) =>
      '<span class="sel-opt' + (i === sel.selectedIndex ? ' selected' : '') + (o.disabled ? ' disabled' : '')
        + '" role="option" aria-selected="' + (i === sel.selectedIndex ? 'true' : 'false') + '" data-i="' + i
        + '" aria-disabled="' + (o.disabled ? 'true' : 'false') + '">' + esc(o.text) + '</span>'
    ).join('');
    menuSnapshot = Array.from(options, (o) => ({ value: o.value, text: o.text, disabled: o.disabled }));
    menuSelectedIndex = sel.selectedIndex;
  };
  syncHead(); syncMenu();

  const close = () => {
    // 同一时间最多只有一个下拉展开（head.click 里会先关别的），所以收起任意
    // 一个都可以直接复位全局标志。旧实现只在 wrap 带 .open 时复位，wrap 被
    // 重绘销毁时就留下"僵尸真值"，下一次 Esc 会被白白吞掉。
    anySelOpen = false;
    wrap.classList.remove('open');
    menu.classList.remove('open');
    head.setAttribute('aria-expanded', 'false');
    // ⚠️ 菜单已 portal 到 body 且用 position:fixed 定位。收起动画期间若把
    //    position/left/width/top/bottom/zIndex 清回 CSS 的 absolute，菜单会瞬间
    //    跳到视口左上角（body 是 absolute 的包含块），造成肉眼可见的"收回跳帧"。
    //    故只清 maxHeight（避免下次展开用到陈旧限高把菜单裁短）；其余内联定位
    //    全部保留，下次展开会整体重写，隐藏态留着也无害（fixed 脱离文档流）。
    menu.style.maxHeight = '';
  };
  wrap._selClose = close;   // 供全局的滚动/点外收起逻辑复位
  // 2026-10-23 修复（键盘可达性）：原生 select 被 display:none 之后，键盘用户
  // 只能 Tab 到触发条、Enter 展开，然后方向键毫无反应 —— 等于无法更改任何下拉选项。
  // 这里在触发条上补方向键/Home/End 直接改选中项（与原生 select 行为对齐），
  // Enter/Space 仍由 button 的默认行为展开菜单。
  head.addEventListener('keydown', (e) => {
    if (sel.disabled) return;
    const n = sel.options.length;
    if (!n) return;
    const i = sel.selectedIndex;
    const usable = (idx) => idx >= 0 && idx < n && !sel.options[idx].disabled;
    const first = () => { for (let j = 0; j < n; j++) if (usable(j)) return j; return null; };
    const last = () => { for (let j = n - 1; j >= 0; j--) if (usable(j)) return j; return null; };
    const step = (from, dir) => {
      let j = from;
      for (;;) {
        j += dir;
        if (j < 0 || j >= n) return null;
        if (usable(j)) return j;
      }
    };
    let next = null;
    if (e.key === 'ArrowDown') next = i < 0 ? first() : step(i, 1);
    else if (e.key === 'ArrowUp') next = i < 0 ? last() : step(i, -1);
    else if (e.key === 'Home') next = first();
    else if (e.key === 'End') next = last();
    if (next === null) return;
    e.preventDefault();
    if (next !== i) {
      sel.selectedIndex = next;
      syncHead(); syncMenu();
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
  head.addEventListener('click', () => {
    // 空 select 以前会弹出一个 10px 的空菜单；直接不响应。
    if (sel.disabled || !sel.options.length) return;
    // 展开前重同步：options 可能被代码重建过（如搜索服务商下拉动态填充）
    syncMenu(); syncHead();
    // 先关掉别的开着的下拉，避免菜单叠菜单（走各自的 close 以清干净内联定位）
    document.querySelectorAll('.sel.open').forEach((w) => {
      if (w === wrap) return;
      if (typeof w._selClose === 'function') w._selClose();
      else w.classList.remove('open');
    });
    // ⚠️（2026-10-10 r86）不能直接用 classList.toggle('open') —— 那会绕过 close()，
    //    导致收起时展开期写下的内联定位（position/left/width/zIndex…）残留，
    //    下次展开若走别的分支就会用到陈旧坐标。这里显式分支。
    if (wrap.classList.contains('open')) {
      close();          // 再点一次 = 收起（并复位内联样式）
      return;
    }
    // 先完成测量与定位，最后才加 .open：这样浏览器首次绘制菜单时就已处于最终位置，
    // 避免菜单先按旧坐标开始动画、紧接着被 fixed/宽度/top 等样式改写造成跳帧。
    {
    // 菜单可滚动后，展开时把选中项滚进可视区（长列表不再"选中的在下面看不到")
      // 视口自适应（2026-09-20）：菜单是绝对定位的，下拉框贴近窗口底部时
      // 会被设置页滚动口裁掉一截（图示反馈）。空间不够就上弹或限高 ——
      // 保证菜单永远完整落在最近的滚动容器（通常是 .settings-pane）可视区内。
      //
      // ⚠️（2026-10-10 r86 修 P1）原实现只做了"上弹/限高"，但在**模态框**里会失效：
      //    .sel-menu 是 position:absolute，定位上下文是 .sel；而模态框的
      //    .model-modal-body 带 overflow:auto（见 03-workspace.css 同名规则）。absolute 定位的
      //    菜单一旦超出该 body 就被**裁掉**，并且它随 body 一起滚动 ——
      //    实测贴近底部展开时菜单高度 112px、可见 0px，选项完全点不到。
      //    限高治不了根：根因是"裁剪容器"而非"空间不足"。
      //    改用 position:fixed 把菜单**提离**所有 overflow 祖先的裁剪：fixed 的
      //    包含块是视口，不再受任何祖先 overflow 影响。此时用 head 的视口坐标
      //    手动定位（top/left/width），上弹/限高逻辑依旧照用。
      // close() 已在收起时复位所有内联坐标；这里不重复清空（避免多余的样式写入）。
      const hr = head.getBoundingClientRect();
      // ⚠️（2026-10-11 r107 根治"下拉弹出卡顿"）
      //    根因：自绘菜单原本是 .sel 的子节点，而市场页 .mk-filter-panel 带了
      //    backdrop-filter:blur(14px)。在 Chromium 软件合成（本应用默认关 GPU）
      //    下，**任何在 backdrop-filter 子树里做动画的后代都会迫使那一层毛玻璃
      //    每帧重新光栅化** —— 这就是"弹出来卡一下"的真正元凶，比 transform
      //    本身重得多。
      //    解法是把菜单**从子树里 portal 出去**：创建时挂到 document.body，
      //    于是它同时脱离了 (a) backdrop-filter 毛玻璃层 (b) 任何祖先 overflow
      //    裁剪 (c) 自定义 fixed 包含块。三者一次性解决，且不再需要下面的
      //    裁剪/包含块探测与坐标补偿。菜单用 position:fixed + head 视口坐标
      //    统一定位即可。
      menu.style.position = 'fixed';
      // ⚠️ 横向刻意不取整：hr.left/width 常为小数（如 210.4px），round 后菜单
      //    会比触发按钮窄最多 0.5px、左缘偏移 —— 人眼对竖边对齐敏感，就是之前
      //    反馈的"左右像素偏移"。交浏览器做亚像素定位。top/bottom 仍取整。
      // 横向兜底：触发条贴近右边缘时，菜单不要整块伸出视口。
      // 正常情况下仍保持与 head 同宽同左缘；只有放不下才向左收。
      let menuLeft = hr.left;
      const MENU_GAP = 8;
      if (menuLeft + hr.width > window.innerWidth - MENU_GAP) {
        menuLeft = Math.max(MENU_GAP, window.innerWidth - MENU_GAP - hr.width);
      }
      menu.style.left = menuLeft + 'px';
      menu.style.width = hr.width + 'px';
      menu.style.right = 'auto';
      // ⚠️ 层号不要写死数字 —— 读 0.5 段的层号令牌（见 style.css）。
      //    原写 260、注释说"高于 .model-modal-overlay(200)"，但 r93(UI-11)
      //    早已把遮罩抬到 900/910：260 比遮罩还低 650 层，于是**凡是开在
      //    modal 里的 <select>，展开的菜单整块被压在遮罩底下**（模型配置的
      //    「视频理解方式」就是这个症状）。改用变量后与 .sel-menu 的 CSS
      //    兜底同源，不会再因某一侧漏改而走偏。
      //    取值 920：高于 900/910（要在 modal 里展开），低于 .loading-overlay(999)
      //    ——首启加载遮罩必须压住一切可交互元素。
      //    getComputedStyle 只在展开时读一次，开销可忽略；读不到时兜底 920。
      menu.style.zIndex =
        getComputedStyle(document.documentElement).getPropertyValue('--z-sel-menu').trim() || '920';
      // 视口自适应：菜单已 fixed 在 body，不受任何祖先 overflow 裁剪，
      // 直接以视口为安全边界（这块原本要区分 absolute/fixed 两套边界，现已统一）。
      const MARGIN = 8;
      const lo = MARGIN, hi = window.innerHeight - MARGIN;
      const below = hi - hr.bottom;
      const above = hr.top - lo;
      const NEED = 132;   // 约四行选项，低于这个数就换边/限高
      if (below < NEED && above > below) {
        // 上弹：菜单底边贴在 head 顶边上方 5px（fixed 相对视口底边 = 窗口高度）
        menu.style.top = 'auto';
        menu.style.bottom = Math.round(window.innerHeight - hr.top + 5) + 'px';
        menu.style.maxHeight = Math.min(288, Math.round(above)) + 'px';
      } else {
        // 下弹
        menu.style.top = Math.round(hr.bottom + 5) + 'px';
        menu.style.bottom = 'auto';
        if (below < 288) menu.style.maxHeight = Math.max(NEED, Math.round(below)) + 'px';
      }
      const cur = menu.querySelector('.sel-opt.selected');
      if (cur) menu.scrollTop = Math.max(0, cur.offsetTop - menu.clientHeight / 2 + cur.offsetHeight / 2);
      // 所有同步布局操作结束后才切状态：菜单加 .open（触发位移入场），
      // 触发条加 .open（箭头旋转）。两 class 分开管，因菜单已不在 .sel 内，
      // 旧的 ".sel.open .sel-menu" 后代选择器不再命中。
      menu.classList.add('open');
      wrap.classList.add('open');
      head.setAttribute('aria-expanded', 'true');
      anySelOpen = true;
    }
  });
  menu.addEventListener('click', (e) => {
    const opt = e.target.closest('.sel-opt');
    if (!opt || sel.disabled) return;
    const i = Number(opt.dataset.i);
    if (!Number.isFinite(i) || !sel.options[i] || sel.options[i].disabled) return;
    if (i !== sel.selectedIndex) {
      sel.selectedIndex = i;
      syncHead(); syncMenu();
      // 派发 change：所有既有监听（保存/联动）原样触发
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    close();
  });
  // 代码改 value 后手动 dispatch 的 change 也同步显示
  sel.addEventListener('change', () => { syncHead(); syncMenu(); });
  // 2026-12-09：原生 select 被代码异步填 options 时（桌宠的
  // dpFillOptions、搜索服务商下拉等）没有 change 事件，自绘 head 会一直
  // 停在空标签 / “未选择”并保持 sel-disabled。这里盯住 select 的
  // childList / selected / disabled，填完自动刷新标签和菜单快照。
  try {
    const mo = new MutationObserver(() => { syncHead(); syncMenu(); });
    mo.observe(sel, { childList: true, subtree: true, attributes: true, attributeFilter: ['selected', 'disabled'] });
    wrap._selObserver = mo;
  } catch { /* 老浏览器没有 MutationObserver 时退回 change 路径 */ }
  // 点外面 / Esc 收起（全局监听只挂一次）
  if (!window.__selOutsideBound) {
    window.__selOutsideBound = true;
    // 统一收起：优先走各 wrap 自己的 close（会清掉展开期的内联定位样式），
    // 拿不到就退回只删 class。
    const closeAll = () => {
      document.querySelectorAll('.sel.open').forEach((w) => {
        if (typeof w._selClose === 'function') w._selClose();
        else w.classList.remove('open');
      });
      // UI-25：孤儿菜单兜底 —— wrap 已随页面重绘销毁、portal 菜单还挂在 body 上
      // （带 .open + 内联 fixed + pointer-events:auto，上面那轮遍历够不到它）。
      // 点外/Esc/滚动时顺手把这种彻底回收，而不是永远关不掉。
      document.querySelectorAll('.sel-menu.open').forEach((m) => {
        if (!m._selWrap || !m._selWrap.isConnected) m.remove();
      });
      anySelOpen = false;
    };
    document.addEventListener('click', (e) => {
      // .sel-menu 已 portal 到 body，不在 .sel 子树里。只看 .sel 会把
      // 「点菜单里的禁用项 / 菜单空白处」也当成点外面，导致菜单被提前收起；
      // 禁用项本来应该保持展开让用户继续选。
      if (!e.target.closest('.sel, .sel-menu')) closeAll();
    });
    // Tab 到别的控件 / 弹窗把焦点拉走时也收起，避免菜单孤零零挂在页面上。
    document.addEventListener('focusin', (e) => {
      if (!anySelOpen) return;
      if (e.target && e.target.closest && e.target.closest('.sel, .sel-menu')) return;
      closeAll();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!anySelOpen) return;
      closeAll();
      // ⚠️ 2026-11-20：收起下拉也算"消费了这次 Esc"。标记后，弹窗（08）与
      //    全屏页（14）都会读到 defaultPrevented 自行让路 —— 用户在下拉展开时
      //    按 Esc，只应该收起下拉，不能连弹窗/整页一起关。
      //    必须是**捕获阶段**：弹窗的 Esc 也挂在捕获，谁先注册谁先跑；本文件
      //    先加载，捕获监听会排在它们前面，否则照样是"弹窗先关"。
      e.preventDefault();
    }, true);
    // ⚠️（2026-10-10 r86）展开态可能是 position:fixed（模态框内），它**不随页面滚动**。
    //    任何滚动/窗口尺寸变化都会让菜单与它的 head 脱位 → 直接收起，比错位更稳。
    //    capture=true：滚动事件不冒泡，必须用捕获阶段才能收到任意滚动容器的滚动。
    const closeAllOnMove = () => closeAll();
    window.addEventListener('resize', closeAllOnMove);
    // 2026-11-04（R182）：这是挂在 document 上、capture=true 的**全局**滚动监听，
    // 任何页面任何容器滚动都会走到。原先每次滚动都无条件 closeAll()（内含两次
    // 全 DOM querySelectorAll + 一次 remove），软件渲染下会和合成器抢 CPU。
    // 短路由两层组成：① e.target.closest 排除"在菜单内部滚动"；
    //   ② anySelOpen 布尔（O(1)）—— 没有任何展开的下拉时直接返回，
    //   99% 的滚动帧到此为止，不再对整份 DOM 做 querySelector。
    //   （2026-11-13 优化：原实现每次滚动都全 DOM 遍历找 '.sel.open'，
    //    自检页这类大 DOM 快滚时是可见的主线程开销。）
    document.addEventListener('scroll', (e) => {
      // 只处理真正滚动的容器；.sel-menu 自己在菜单内滚动时不该收起
      if (e.target && e.target.closest && e.target.closest('.sel-menu')) return;
      if (!anySelOpen) return;
      closeAll();
    }, true);
  }
}

let selObserverStarted = false;
function startSelectEnhancer() {
  if (selObserverStarted) return;
  selObserverStarted = true;
  const scan = (root) => {
    if (root instanceof HTMLSelectElement) enhanceOneSelect(root);
    if (root.querySelectorAll) root.querySelectorAll('select').forEach(enhanceOneSelect);
  };
  scan(document);
  new MutationObserver((muts) => {
    for (const m of muts) {
      m.addedNodes.forEach((n) => { if (n.nodeType === 1) scan(n); });
      // UI-24：wrap 随页面重绘被移出 DOM 时回收其 portal 菜单。延迟到下一轮
      // 任务再判定 isConnected：若是「搬迁」（先 remove 再 insert 同一节点），
      // 届时节点已重新入树，不误杀；真正的销毁则 isConnected 仍为 false。
      if (m.removedNodes.length) {
        setTimeout(() => {
          m.removedNodes.forEach((n) => {
            if (n.nodeType !== 1) return;
            const deadWraps = [];
            if (n.classList?.contains('sel') && n._selMenu) deadWraps.push(n);
            if (n.querySelectorAll) n.querySelectorAll('.sel').forEach((w) => { if (w._selMenu) deadWraps.push(w); });
            deadWraps.forEach((w) => { if (!w.isConnected) w._selMenu.remove(); });
            // 菜单随宿主一起没了：标志不能停在"有下拉展开"，否则下一次 Esc 会被
            // 空转的 closeAll 消费掉（全屏页/弹窗就关不掉了）。
            if (anySelOpen && !document.querySelector('.sel.open')) anySelOpen = false;
          });
        }, 0);
      }
    }
  }).observe(document.body, { childList: true, subtree: true });
}

/* ── R75：输入框"点了却不聚焦"的自愈兜底 + 取证埋点 ──────────────────────
   症状（2026-09-24 群友反馈）：点到文本框里，光标不出现、敲键盘没反应，
   **只有输入框**这样（按钮一切正常），且"有的时候又能恢复"。

   这条链路的可能成因有五六个（DOM 重建夺焦 / 祖先 user-select:none /
   Electron 拖拽区吞事件 / 窗口失焦回流 / 输入法组字被拆），在拿到现场数据前
   逐个猜是不负责任的。**这里做两件确定有益的事**：
     ① 兜底：一次指针按下结束后，若目标本该聚焦却没聚焦 —— 替浏览器补一次
        focus()。这本来就是浏览器该做的，补上不会引入新语义；
     ② 取证：每次兜底命中都用 console.error 打一条结构化诊断
        （level 3 = error → 主进程 R71 的 console-message 监听会落盘，
         打包版也能在 data/logs 里拿到），把"当时谁抢了焦点 / 谁是命中目标"
        一并记下来。

   刻意收缩作用域：只处理 INPUT/TEXTAREA/SELECT/contenteditable，且排除
   disabled —— 点了按钮、点了普通区域一律不干预。 */
(function initInputFocusGuard() {
  if (window.__inputFocusGuardBound) return;
  window.__inputFocusGuardBound = true;

  const EDITABLE = 'input, textarea, select, [contenteditable="true"], [contenteditable=""]';
  let pending = null;
  let lastX = 0, lastY = 0;

  const describe = (el) => {
    if (!el) return 'null';
    const cls = String(el.className || '').split(/\s+/).filter(Boolean).slice(0, 2).join('.');
    const boxId = el.closest?.('.model-modal') ? `[modal:${el.closest('.model-modal').getAttribute('aria-label') || '?'}]` : '';
    return `${el.tagName}${el.id ? '#' + el.id : ''}${cls ? '.' + cls : ''}${boxId}`;
  };
  const focusable = (el) =>
    !!el && el.isConnected && !el.disabled &&
    el.getAttribute('readonly') == null && el.tabIndex !== -1 &&
    (!el.offsetParent || el.getClientRects().length > 0);

  document.addEventListener('pointerdown', (e) => {
    const el = e.target?.closest?.(EDITABLE) || null;
    pending = focusable(el) ? el : null;
    lastX = e.clientX; lastY = e.clientY;
  }, true);

  const check = () => {
    const el = pending;
    pending = null;
    if (!el || !el.isConnected) return;
    if (document.activeElement === el) return;   // 正常聚焦，不打扰
    // 拖选/拖动插件 focus（如 marked）等中间态允许晚一拍；再给一拍机会
    requestAnimationFrame(() => {
      if (document.activeElement === el) return;
      const activeBefore = document.activeElement;
      const hit = document.elementFromPoint(lastX, lastY);
      console.error(
        `[焦点自愈] 目标=${describe(el)} 点击坐标=(${lastX},${lastY}) ` +
        `命中元素=${describe(hit)} 抢到焦点的是=${describe(activeBefore)} ` +
        `hasFocus=${document.hasFocus()} body.class="${document.body.className}" ` +
        `祖先userSelect=${(() => { let s = '', n = el; while (n && n !== document.body) { const v = getComputedStyle(n).webkitUserSelect || getComputedStyle(n).userSelect; if (v === 'none') { s += describe(n) + ' '; } n = n.parentElement; } return s || 'clean'; })()}`
      );
      try { el.focus({ preventScroll: true }); } catch { /* 兜底失败不影响用户 */ }
    });
  };

  document.addEventListener('pointerup', () => setTimeout(check, 0), true);
})();

/* 2026-11-26：全局快速搜索。
   Ctrl/Cmd+K、或在非编辑态按 `/` → 聚焦当前页面可见的搜索框。
   只做焦点转移，不新增查询逻辑；搜索框本身仍由各页负责。
   输入框/文本域/contenteditable 内不抢键，避免中文输入或快捷键冲突。 */
(function bindQuickSearch() {
  const SELECTORS = [
    '#set-search-input', '#cc-q', '#bp-q', '#chat-q', '#memory-q',
    '#mk-q-skill', '#mk-q-plugin', '#pm-q', '#dmp-search'
  ];
  const visible = () => {
    // 全屏页开着时优先它自己的搜索（#cc-q 聊天 / #bp-q 会话设置），
    // 避免 Ctrl+K 把焦点送给遮罩后面的存档/记忆搜索框。
    const bp = document.getElementById('bigpage');
    const selectors = (bp && !bp.hidden) ? ['#cc-q', '#bp-q', ...SELECTORS] : SELECTORS;
    return selectors.map((sel) => document.querySelector(sel))
      .find((el) => el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden');
  };
  document.addEventListener('keydown', (e) => {
    const key = String(e.key || '').toLowerCase();
    const ctrlK = (e.ctrlKey || e.metaKey) && !e.shiftKey && key === 'k';
    const slash = !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === '/';
    if (!ctrlK && !slash) return;          // 先判键，普通输入不碰 DOM/样式查询
    if (e.defaultPrevented || e.altKey) return;
    // 弹窗打开时不把焦点抢到背后的搜索框。
    try {
      if (document.querySelector('.model-modal-overlay:not(.closing), .modal-overlay:not(.closing), .qa-modal:not([hidden])')) return;
    } catch { /* 忽略 */ }
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    const el = visible();
    if (!el) return;
    e.preventDefault();
    try { el.focus(); el.select?.(); } catch { /* 焦点失败不影响页面 */ }
  }, true);

  /* ── 折叠面板 <details.collapsible>：高度展开 / 收起 ─────────────
     原生 details 的开关只做 display 切换，高度瞬间到位；内容虽然有一层
     pageIn 淡入，但整块面板是“啪”地展开的。这里拦截 summary 点击，手动
     开合并给 .coll-body 加 qa-coll-expanding / qa-collapsing 类；真正的
     高度动画是 CSS 的 max-height keyframes（见 02-shell.css），不依赖
     height transition 的起点采样 —— Chromium 130 会把同一任务里的
     0→h 合并成一次样式变更，transition 可能根本不启动。 */
  (function bindCollapseExpand() {
    if (window.__qaCollapseExpandBound) return;
    window.__qaCollapseExpandBound = true;
    const DUR = 320;                 // 比 CSS 的 300ms 多留一帧
    const MAX_ANIM_HEIGHT = 900;     // 超长 JSON 直接原生展开，避免逐帧重排大内容

    const bodyOf = (d) => d.querySelector(':scope > .coll-body');
    const finish = (d, body, collapse) => {
      if (collapse) d.open = false;
      d.classList.remove('qa-coll-expanding', 'qa-collapsing');
      body.style.removeProperty('--qa-coll-h');
      d.__qaCollapseTimer = 0;
      d.__qaCollapseBusy = false;
    };

    document.addEventListener('click', (e) => {
      const summary = e.target && e.target.closest ? e.target.closest('summary') : null;
      if (!summary) return;
      const d = summary.parentElement;
      if (!d || !d.classList || !d.classList.contains('collapsible')) return;
      // summary 里的链接 / 按钮有自己的动作，不拦截
      if (e.target.closest('button, a, input, select, textarea')) return;
      const body = bodyOf(d);
      if (!body) return;             // 结构异常时交给原生开关
      e.preventDefault();
      if (d.__qaCollapseTimer || d.__qaCollapseBusy) return;   // 动画中连点：忽略
      if (d.open) {
        const h = Math.round(body.getBoundingClientRect().height);
        if (!h) { d.open = false; return; }
        if (h > MAX_ANIM_HEIGHT) { d.open = false; return; }   // 超长内容：直接收
        d.__qaCollapseBusy = true;
        body.style.setProperty('--qa-coll-h', h + 'px');
        d.classList.remove('qa-coll-expanding');
        d.classList.add('qa-collapsing');
        d.__qaCollapseTimer = setTimeout(function () { finish(d, body, true); }, DUR);
      } else {
        d.open = true;
        d.classList.remove('qa-collapsing');
        const h = Math.round(body.getBoundingClientRect().height);
        if (!h) return;
        if (h > MAX_ANIM_HEIGHT) return;   // 超长内容：原生展开（不逐帧改高度）
        d.__qaCollapseBusy = true;
        body.style.setProperty('--qa-coll-h', h + 'px');
        d.classList.add('qa-coll-expanding');
        d.__qaCollapseTimer = setTimeout(function () { finish(d, body, false); }, DUR);
      }
    }, true);
  })();

  /* ── 其它折叠面板 <details>：展开 / 收起高度动画 ─────────────
     站内只有会话详情用 .collapsible（.coll-body + qaColl*）。更新报告的
     「历史版本」、连接页四个折叠区、用量「数值表」、桌宠「最近观察记录」、
     自检「改前 / 改后原文」等仍是原生 details —— 高度瞬间切换，点开像
     “啪”地撕开一页，这是用户反复能抓到的“这里没做动画”。
     这里统一补一段高度动画：拦截 summary 点击，按当前 / 目标高度给 details
     挂 qa-det-expanding / qa-det-collapsing，由 CSS keyframes 直接动 height
     （与 qaColl 同思路，不依赖 transition 的起点采样）。超过 860px 的超长
     内容仍交给原生开关，避免软件渲染下逐帧重排整屏。 */
  (function bindDetailsHeightAnim() {
    if (window.__qaDetailsAnimBound) return;
    window.__qaDetailsAnimBound = true;
    const OPEN_MS = 220;
    const CLOSE_MS = 180;
    const MAX_ANIM_HEIGHT = 860;

    const summaryOf = (d) => d.querySelector(':scope > summary');

    // 收起后的高度：summary 高度 + details 自身的边框 / 内边距。
    const closedHeightOf = (d) => {
      const s = summaryOf(d);
      if (!s) return 0;
      const cs = getComputedStyle(d);
      const ss = getComputedStyle(s);
      return s.getBoundingClientRect().height
        + (parseFloat(cs.borderTopWidth) || 0)
        + (parseFloat(cs.borderBottomWidth) || 0)
        + (parseFloat(cs.paddingTop) || 0)
        + (parseFloat(cs.paddingBottom) || 0)
        + (parseFloat(ss.marginTop) || 0)
        + (parseFloat(ss.marginBottom) || 0);
    };

    const start = (d, from, to, cls, ms, collapse) => {
      d.__qaDetBusy = true;
      d.style.setProperty('--qa-det-from', Math.round(from) + 'px');
      d.style.setProperty('--qa-det-to', Math.round(to) + 'px');
      d.classList.remove('qa-det-expanding', 'qa-det-collapsing');
      void d.offsetHeight;              // 让重复展开能重新起跑动画
      d.classList.add(cls);
      d.__qaDetTimer = setTimeout(function () {
        d.classList.remove('qa-det-expanding', 'qa-det-collapsing');
        d.style.removeProperty('--qa-det-from');
        d.style.removeProperty('--qa-det-to');
        if (collapse) d.open = false;
        d.__qaDetBusy = false;
        d.__qaDetTimer = 0;
      }, ms + 40);
    };

    document.addEventListener('click', function (e) {
      const summary = e.target && e.target.closest ? e.target.closest('summary') : null;
      if (!summary) return;
      const d = summary.parentElement;
      if (!d || d.tagName !== 'DETAILS' || d.classList.contains('collapsible')) return;
      // summary 内的按钮 / 链接 / 表单控件有自己的动作，不拦截
      if (e.target.closest('button, a, input, select, textarea, label')) return;
      if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      if (d.__qaDetBusy) { e.preventDefault(); return; }

      const closedH = closedHeightOf(d);
      e.preventDefault();
      if (!d.open) {
        d.open = true;
        const openH = d.getBoundingClientRect().height;
        if (openH <= closedH + 1 || openH > MAX_ANIM_HEIGHT) return;
        start(d, closedH, openH, 'qa-det-expanding', OPEN_MS, false);
      } else {
        const openH = d.getBoundingClientRect().height;
        if (openH > MAX_ANIM_HEIGHT) { d.open = false; return; }
        start(d, openH, closedH, 'qa-det-collapsing', CLOSE_MS, true);
      }
    }, true);
  })();
})();
