// 〔通用弹窗外壳 / 模型选择 / 人设 / 白名单 / saveConfig〕——M9 拆分第 9 段
'use strict';

/* ── API 协议下拉（2026-10-19）────────────────────────────────────────────
   「模型管理 → 添加/编辑提供商」里的 API 协议选择。与后端 src/api-protocols.js
   的目录保持一致（id 必须逐一对应）。
   ⚠️ UI 是经典脚本共享全局作用域 —— 本常量名带 QA_ 前缀防撞（ui-globals-check 口径）。 */
const QA_API_PROTOCOLS = [
  { id: 'openai', label: 'OpenAI (Chat Completions)' },
  { id: 'openai-responses', label: 'OpenAI (Responses API)' },
  { id: 'anthropic', label: 'Anthropic' },
  { id: 'google', label: 'Google' },
  { id: 'mistral', label: 'Mistral' }
];
// 选协议后 Base URL 还空着时自动填的官方默认端点（与后端 PROTOCOL_DEFAULT_BASES 对应）
const QA_PROTOCOL_DEFAULT_BASES = {
  openai: '',
  'openai-responses': 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  google: 'https://generativelanguage.googleapis.com/v1beta',
  mistral: 'https://api.mistral.ai/v1'
};
function qaProtocolSelectHtml(selected) {
  const sel = String(selected || 'openai');
  return QA_API_PROTOCOLS.map((p) =>
    `<option value="${p.id}" ${p.id === sel ? 'selected' : ''}>${p.label}</option>`
  ).join('');
}

/* ── 提示条文案写入（2026-10-21）─────────────────────────────────────────────
   为什么要有它：本文件里所有 `#xxx-hint` / `#pick-result` / `#model-label` 提示
   条都只存在于**当前分区**的 HTML 里（renderSettings 只重建 state.settingsSection
   那一段）。设置页一旦重建 / 切区 / 重新进页面，旧节点就从 DOM 消失，而
   `$('#xxx').textContent = …` 在查不到元素时直接抛
   `TypeError: Cannot set properties of null (setting 'textContent')`。
   更糟的是很多写入发生在 catch 里（如"选择失败：xxx"）—— 那会在处理错误的路上
   二次抛错，用户看到的就只有"点了没反应"，控制台里一堆同一条报错。

   ⇒ 元素缺席 = 静默跳过。提示条是锦上添花，不该有能力打断主流程。 */
function setHintText(sel, text) {
  const el = $(sel);
  if (el) el.textContent = text;
  return !!el;
}

/* ── body 滚动锁（2026-10-10 r86 修 P2）────────────────────────────────────
   弹窗打开时锁住背后页面的滚动，关闭时还原。

   为什么需要：无边框透明窗里，弹窗遮罩是 position:fixed 铺满视口，但**背后的
   滚动容器仍在**。鼠标滚轮在遮罩上滑动会穿透到背后把列表滚走 —— 关掉弹窗后
   用户发现自己刚才看的那一行不见了。移动端（触摸板惯性滚动）更明显。

   ⚠️ 用**计数器**：弹窗会叠（模型选择 → 添加模型 → 人设选择），必须等全部关完
      才解锁；用布尔量会被"第一个关掉的弹窗"提前解开。
   ⚠️ 还原的是**打开前的原值**，不是写死 ''：页面可能本来就设了 overflow。 */
let __modalScrollLocks = 0;
let __modalPrevBodyOverflow = null;
function lockBodyScroll() {
  if (__modalScrollLocks === 0) {
    __modalPrevBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }
  __modalScrollLocks += 1;
}
function unlockBodyScroll(overlay) {
  // 同一个 overlay 只解锁一次（closeModelModal 可能被多条路径调用）
  if (overlay && overlay._scrollLocked) {
    overlay._scrollLocked = false;
  } else if (!overlay) {
    // 无 overlay 参数 = 强制全量解锁（异常兜底）
    __modalScrollLocks = 0;
  } else {
    // 该 overlay 已解锁却再次走到这里（叠层弹窗 × / 遮罩 → closeModelModal
    // 与 09-dialogs 的 qa-close → done() 两条路径重复关同一张确认框）：
    // 绝不能再次递减全局计数，否则底层弹窗还开着就把背景滚动锁解掉了（P2）。
    return;
  }
  if (__modalScrollLocks > 0) __modalScrollLocks -= 1;
  if (__modalScrollLocks === 0) {
    document.body.style.overflow = __modalPrevBodyOverflow || '';
    __modalPrevBodyOverflow = null;
  }
}

/* ── 模态框焦点陷阱（2026-10-10 r86 修 P2）────────────────────────────────
   让 Tab / Shift+Tab 在**最上层弹窗内**首尾循环，并把被程序性移出的焦点拽回。

   为什么需要：无边框透明窗里弹窗打开后，焦点仍可 Tab 到背后的顶栏按钮
   （最小化 / 关闭）——"弹窗还开着，回车却按到了后面"。读屏用户更难察觉。

   设计：文档级**单例**。全局只装一次监听，弹窗通过 register/unregister 登记；
   每次拦截时现算"最上层 overlay"是谁，不依赖各 overlay 自己保存状态。
   ⚠️ 现算 topmost 而不是缓存：弹窗会叠、会异步退场，缓存的"当前顶层"很容易过期。 */
const __focusTraps = new Set();
let __trapInstalled = false;
// ⚠️ readonly 输入框**不算**可编辑焦点目标：人设弹窗的「选择人设」框
// （#gp-pick / #pcp-pick）就是 readonly，焦点落在它上面时 Ctrl+V 等原生编辑
// 命令会被 Chromium 静默吞掉（无 paste 事件、无反馈）—— 2026-10-18 修
// 「人设界面 Ctrl+V 时灵时不灵」：Tab 循环与 focusin 兜底都不该把焦点
// 往只读框上拽。
// 2026-11-16：补上 iframe —— 插件面板弹层（.plugin-panel-overlay）的正身就是
// 一个 iframe；不给它一个位置的话，焦点陷阱会把 Tab 永远锁在右上角那颗 ✕ 上，
// 键盘用户再也进不去插件页内容（陷阱把"可达"变成了"不可达"）。
const __FOCUSABLE = 'a[href], button:not([disabled]), input:not([type=hidden]):not([readonly]):not([disabled]),' +
  ' select:not([disabled]), textarea:not([readonly]):not([disabled]), iframe, [tabindex]:not([tabindex="-1"])';

// 「可编辑」焦点目标：接受 Ctrl+V/Ctrl+C/Ctrl+X/Ctrl+A 等原生编辑命令的控件。
// 2026-10-18 修「Ctrl+V 时灵时不灵」一族问题的统一口径 —— 焦点停在 readonly
// 输入框（各「选择人设/选择模型」框）、按钮或 body 上时，Chromium 对原生编辑
// 命令静默无操作（不报错、无反馈）。三个使用点：弹窗打开自动聚焦、
// requestClose 续编辑焦点拉回、closeModelModal 的只读顺延兜底。
const __EDITABLE_SEL = 'input:not([type=hidden]):not([readonly]):not([disabled]),' +
  ' textarea:not([readonly]):not([disabled]), select:not([disabled])';

/** scope 内第一个**可见且可编辑**的控件（无则 null）。 */
function focusFirstEditableIn(scope) {
  if (!scope || typeof scope.querySelector !== 'function') return null;
  const el = Array.from(scope.querySelectorAll(__EDITABLE_SEL))
    .find((n) => n.offsetParent !== null);
  if (el) { try { el.focus({ preventScroll: true }); } catch { /* ignore */ } }
  return el || null;
}

/** anchor 之后（同表单/文档序）第一个可见可编辑控件；没有则回落表单第一个。
 *  用于「选择器子弹窗关闭 + 页面重渲染后」的焦点归还：锚点本身通常是
 *  readonly 选择框（#cfg-model-pick 等），不能停。anchor 自身是只读框时用
 *  compareDocumentPosition 找它后面的第一个（readonly 不在可编辑集合里）。
 *  返回 null = 无可聚焦目标。 */
function focusFirstEditableAfter(anchor) {
  if (!anchor || !anchor.isConnected) return null;
  const root = anchor.closest('form') || anchor.closest('.model-modal') || document.body;
  const all = Array.from(root.querySelectorAll(__EDITABLE_SEL))
    .filter((el) => el.offsetParent !== null);
  const after = all.find((el) => anchor.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
  const next = after || all[0];
  if (next) { try { next.focus({ preventScroll: true }); } catch { /* ignore */ } }
  return next || null;
}

/* ⚠️ 2026-11-16 审查修复（**本轮最重要的系统性根因**）──
   此前 `__topModalOverlay()` 只查 `.model-modal-overlay`，而 `registerFocusTrap()`
   登记进 `__focusTraps` 的东西**全文件没有任何地方读过**。于是 4 处手搓
   `.modal-overlay`（白名单选择器 / 页头「?」/ 技能设置 / 群发）即使调了
   registerFocusTrap 也完全没有焦点管理：打开弹窗后连按 Tab，焦点照样跑到背后
   顶栏的最小化 / 关闭按钮上，回车可能误触。群发弹窗连登记都没有。
   ⇒ 现在把「登记表」与「.model-modal-overlay 查询」合并成**单一真相来源**。 */

/** 遮罩是否还"活着"（仍在文档里、没在淡出、且真的占位）。
 *  ⚠️ 不能用 `offsetParent !== null` 判可见：遮罩是 position:fixed，其
 *     offsetParent 按规范**恒为 null** —— 那样会把所有遮罩自己过滤掉。
 *     用 getClientRects()（display:none / 无盒 时为空）。 */
function __overlayAlive(el) {
  if (!el || el.nodeType !== 1 || !el.isConnected) return false;
  if (el.classList.contains('closing')) return false;   // 正在淡出退场，不该再抢焦点
  try { return el.getClientRects().length > 0; } catch { return true; }
}

/** 当前最上层的弹窗遮罩（合并登记表与 .model-modal-overlay，取 DOM 顺序最后一个）。
 *  @param {Element} [except] 排除某个遮罩（正在关闭的那一层不算"关掉它之后的新顶层"）。 */
function __topModalOverlay(except) {
  const list = [];
  // ① 登记表 __focusTraps：顺手剔除已从文档移除的节点。
  //    否则登记表只增不减，而且"取最后一个"会取到已经死掉的节点。
  //    （Set 允许在 for...of 迭代中 delete 当前元素，规范保证行为确定。）
  for (const el of __focusTraps) {
    if (!el || !el.isConnected) { __focusTraps.delete(el); continue; }
    if (el === except || !__overlayAlive(el)) continue;
    list.push(el);
  }
  // ② 兜底查询：登记表万一被清空 / 老路径没登记，.model-modal-overlay 仍照旧生效。
  //    **不要删掉这一层**，两层都要覆盖。
  for (const el of document.querySelectorAll('.model-modal-overlay:not(.closing)')) {
    if (el !== except && list.indexOf(el) < 0 && __overlayAlive(el)) list.push(el);
  }
  if (!list.length) return null;
  // ③ 按 DOM 顺序取向后的那个 —— 后进 DOM 的遮罩就是视觉上最上层那个。
  let top = list[0];
  for (let i = 1; i < list.length; i += 1) {
    if (top.compareDocumentPosition(list[i]) & Node.DOCUMENT_POSITION_FOLLOWING) top = list[i];
  }
  return top;
}
/** overlay 内可见且可聚焦的元素（tabindex="-1" 与隐藏节点排除）。 */
function __focusablesIn(overlay) {
  if (!overlay) return [];
  return Array.from(overlay.querySelectorAll(__FOCUSABLE)).filter((n) =>
    n.offsetParent !== null || n === document.activeElement);
}
function registerFocusTrap(overlay) {
  if (!overlay) return;
  __focusTraps.add(overlay);
  installModalFocusTrap();
}
function unregisterFocusTrap(overlay) {
  if (overlay) __focusTraps.delete(overlay);
}
/* 哪些元素算「弹窗遮罩」：正规外壳 .model-modal-overlay + 全项目手搓的 .modal-overlay。
   两类的焦点管理要求完全一样，登记口径必须统一，否则就是"这处有、那处没有"。 */
function __isOverlayNode(n) {
  if (!n || n.nodeType !== 1 || !n.classList) return false;
  return n.classList.contains('model-modal-overlay') || n.classList.contains('modal-overlay');
}
function installModalFocusTrap() {
  if (__trapInstalled) return;
  __trapInstalled = true;

  /* ③ 自动登记：任何进入 DOM 的遮罩都纳入陷阱约束，
        不必要求创建方记得调用 registerFocusTrap。
        ⚠️ 这是"兜底中的兜底"：modelModalShell 是正规入口，但全项目存在
           （且将来可能新增）直接手搓遮罩的路径 —— 焦点陷阱属于**安全/可达性
           底线**，不该因为某条路径忘了登记就整体失效。
        观察 body 的直接子节点增删即可（遮罩都是挂 body 下的一层）。
        2026-11-16：登记范围从 .model-modal-overlay 扩到 .modal-overlay —— 手搓
        遮罩里还有几处（如 04 的用量页「?」、06 的插件页面弹层）没显式登记，
        自动登记是它们唯一的覆盖路径。移除时同步剔除，避免登记表无限增长。 */
  try {
    new MutationObserver((muts) => {
      for (const m of muts) {
        for (const n of m.addedNodes) {
          if (__isOverlayNode(n)) __focusTraps.add(n);
        }
        for (const n of m.removedNodes) {
          if (__isOverlayNode(n)) __focusTraps.delete(n);
        }
      }
    }).observe(document.body, { childList: true });
  } catch { /* 极老环境无 MutationObserver → 仍可依赖显式 register */ }

  // ① Tab 循环：在最上层弹窗内首尾相接
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    // 启动引导（.ob-overlay）压在所有弹窗之上时让路：引导不在 model-modal 体系里，
    // 不豁免的话焦点会被下面那层的陷阱拽回去，引导按钮点不动（2026-10-18）。
    if (document.querySelector('.ob-overlay')) return;
    const overlay = __topModalOverlay();
    if (!overlay) return;
    const items = __focusablesIn(overlay);
    const cur = document.activeElement;
    if (!items.length) {
      // 弹窗里一个可聚焦项都没有（纯说明页）：别放焦点跑到背景去
      e.preventDefault();
      try { overlay.focus?.({ preventScroll: true }); } catch { /* 无 tabindex 时忽略 */ }
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    // 焦点跑到弹窗外 —— **或停在遮罩容器自身**（手搓遮罩普遍写了
    // `overlay.setAttribute('tabindex','-1'); overlay.focus()` 做开场聚焦，
    // 此时 contains(cur) 为真、cur 又不是 first/last，不拦的话浏览器的默认
    // Tab 顺序会从容器继续往**背景**里走）→ 拉回对应边界。
    if (!overlay.contains(cur) || cur === overlay) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus({ preventScroll: true });
      return;
    }
    if (e.shiftKey && cur === first) { e.preventDefault(); last.focus({ preventScroll: true }); }
    else if (!e.shiftKey && cur === last) { e.preventDefault(); first.focus({ preventScroll: true }); }
  }, true);

  // ② focusin 兜底：代码 / 鼠标把焦点挪到弹窗外 → 立刻拽回最上层弹窗。
  //    捕获阶段监听，先于任何聚焦到达目标前就能感知。
  document.addEventListener('focusin', (e) => {
    // 引导层在场时让路（同 Tab 循环的处理，2026-10-18）
    if (document.querySelector('.ob-overlay')) return;
    const overlay = __topModalOverlay();
    if (!overlay) return;
    if (overlay.contains(e.target)) return;
    const items = __focusablesIn(overlay);
    try { (items[0] || overlay).focus?.({ preventScroll: true }); } catch { /* ignore */ }
  }, true);
}

// ── 模型选择/添加/删除 模态框 ──
function closeModelModal(overlay) {
  if (!overlay) return;
  // 2026-11-25 修（P2）：保存/上传期间的"暂不允许关闭"闸。调用方在破坏性
  //   请求在途时置 __blockClose=true，避免弹窗关了、错误提示再也看不到。
  if (overlay.__blockClose === true) return;
  // 幂等守卫（2026-11-16 修 P2）：同一张弹窗可能被多条路径重复关闭 ——
  //   底层编辑弹窗点 × → requestClose → closeModelModal，它派发的 qa-close
  //   又会触发 09-dialogs.js qaConfirm 的 done() → 再调一次 closeModelModal。
  //   第二次进来若继续执行，unlockBodyScroll 会把全局滚动锁多减一次，
  //   导致底层弹窗还开着、背景却能滚。标记后直接返回，保证"一张弹窗只关一次"。
  //   可复用重开的弹窗在 modelModalShell 打开时把标记重置（见 _closingDone 赋值处）。
  if (overlay._closingDone) return;
  overlay._closingDone = true;
  // 2026-11-25：给上传/长请求一个统一的取消钩子（AbortController 等）。
  //   必须在 _closingDone 之后调用，钩子里能读到"已经关了"。
  try { overlay.__onClose?.(); } catch { /* 钩子失败不影响关闭 */ }
  // R73：所有关闭路径（点遮罩 / 右上角 × / Esc / 自己的按钮）都在这里汇合 ——
  //   统一派发 qa-close，让 09-dialogs.js 的 Promise 型对话框知道"我被关掉了"。
  //   此前 Esc / × / 点遮罩三条路径只移除 DOM、不通知调用方 ——
  //   `await qaConfirm(...)` 会永远挂在那里不 settle（2026-09-24 UI 审查 P2）。
  try { overlay.dispatchEvent(new CustomEvent('qa-close')); } catch { /* ignore */ }
  // 先摘掉全局键盘监听并把焦点还给打开它的元素（可访问性）
  // ⚠️ removeEventListener 的第三参必须与 addEventListener 一致（都是捕获 true），
  //    否则监听器不会被解绑 —— 弹窗关了却还在抢 Esc。
  if (overlay._keyHandler) {
    document.removeEventListener('keydown', overlay._keyHandler, true);
    overlay._keyHandler = null;
  }
  // 焦点陷阱：从全局登记表里摘掉（真逻辑与监听器由 installModalFocusTrap 统一持有）
  unregisterFocusTrap(overlay);
  /* 2026-11-16：**先**挂 .closing 再还焦点。
     否则这笔 focus() 会让 focusin 兜底立刻把焦点拽回这张正在消失的弹窗
     （__topModalOverlay 对"还在文档里、还没 .closing"的遮罩仍算最上层）——
     表现就是"关掉弹窗后焦点没回到那颗按钮"。.closing 是纯动画类，
     提前到这儿挂与原来同一 tick、视觉上完全等价。 */
  overlay.classList.add('closing');
  // ── body 滚动锁（2026-10-10 r86 修 P2）──
  // 弹窗打开时锁住背后的页面滚动，关闭时还原。
  // ⚠️ 用**计数器**而不是布尔量：弹窗会叠（模型选择 → 添加模型 → 人设选择），
  //    逐个关闭时只有全部关完才能解锁；用布尔量会被"第一个关掉的弹窗"提前解开，
  //    于是上层弹窗还在，背景却又能滚了。
  // ⚠️ 记录并还原**原值**而不是写死 ''：页面本身若因别的原因设了 overflow，
  //    硬写 '' 会把它一并抹掉。
  unlockBodyScroll(overlay);
  const back = overlay._prevFocus;
  let restored = false;
  if (back && typeof back.focus === 'function' && back.isConnected && back !== document.body) {
    try { back.focus({ preventScroll: true }); restored = true; } catch { /* ignore */ }
    // ⚠️ 2026-10-18：back 是 readonly 选择框（#gp-pick / #mc-model-pick /
    //    .fb-model-pick / #cfg-mem-model-pick …）时，焦点停在只读框上，之后
    //    弹窗/页面里所有 Ctrl+V、Ctrl+C 都被 Chromium 静默吞掉。子弹窗都是点
    //    这些只读框打开的，机械归还必然复现 —— 顺延到同一容器内第一个可编辑
    //    控件（弹窗内 → .model-modal；页面上 → form），从根上覆盖所有选择器。
    if (typeof back.matches === 'function' && back.matches('input[readonly], textarea[readonly]')) {
      focusFirstEditableAfter(back)
        || focusFirstEditableIn(back.closest('.model-modal') || back.closest('form') || document.body);
    }
  }
  if (!restored) {
    // back 不可用（是 body、或已随页面重渲染被移除）→ 焦点不能留在 body 上
    // （留在 body = 之后所有原生编辑命令静默失效）。落到"关掉本弹窗后的新
    // 最上层"；没有叠层则还给设置页表单第一个可编辑控件。
    // 2026-11-16：改走 __topModalOverlay（含手搓 .modal-overlay），否则从模型弹窗
    // 关掉时压在下面的手搓弹窗会被当成"没有叠层"，焦点被丢回设置页表单。
    const nextTop = __topModalOverlay(overlay);
    if (nextTop) {
      if (!focusFirstEditableIn(nextTop)) {
        const btn = nextTop.querySelector('.model-modal-foot button:not([disabled])') || nextTop.querySelector('.model-modal-close');
        try { btn?.focus({ preventScroll: true }); } catch { /* ignore */ }
      }
    } else {
      focusFirstEditableIn(document.querySelector('#settings-form'));
    }
  }
  /* 平滑退场：遮罩淡出 + 面板下沉缩小，动画结束后再移除 DOM。
     与入场 popIn 对称，避免"砰"地消失。
     （.closing 已在上面还焦点之前挂好，见那段注释。）
     ⚠️ 2026-12-09 动画审查修复（第二轮 N1）：**必须只认 .model-modal 自己的动画**。
        animationend 是**冒泡**事件。旧写法 `modal.addEventListener('animationend', finish,
        { once: true })` 挂在弹窗主体上，弹窗内部任何有限时长子动画结束都会冒泡上来
        触发 finish() → overlay.remove()，把 popOut / 遮罩 fadeOut 当场砍掉。
        会冒泡的子动画包括：
          · `.checkbox-row input:checked { checkPop 180ms }` —— 在弹窗里勾复选框
          · `.member-table tr { itemIn 180ms }` —— 白名单 / 模型列表的行
          · `.collapsible[open] > *:not(summary) { pageIn 180ms }` —— 折叠面板
          · `.session-item.new-item / .chat-item.new-item { itemIn 260ms }`
        典型触发：勾完复选框立刻按 Esc → checkPop 还没结束就冒泡 → 弹窗在 popOut
        播到一半被移除，遮罩淡出一帧都没播。更普遍的是 member-table tr 的 itemIn 与
        model-modal 的 popOut 同为 180ms，子元素事件先派发 → 遮罩淡出被完全跳过。
        这就是"弹窗关闭有时有淡出、有时砰地消失"的随机性来源。
        同时去掉 `{ once: true }`：冒泡上来的子动画事件若被 once 消耗掉，
        真正的 popOut 结束时就没人监听了。改为命中后手动解绑。 */
  const modal = overlay.querySelector('.model-modal');
  let done = false;
  const finish = () => { if (!done) { done = true; overlay.remove(); } };
  if (modal) {
    const onAnimEnd = (e) => {
      if (e.target !== modal) return;              // 只认 .model-modal 自己的 popOut
      modal.removeEventListener('animationend', onAnimEnd);
      finish();
    };
    modal.addEventListener('animationend', onAnimEnd);
  }
  setTimeout(finish, 400);   // 兜底：动画被 prefers-reduced-motion 压掉时也能关掉
}

/**
 * 弹窗外壳。
 * 主体方向判定：body **以 `<div class="model-modal-left"` 开头**才加 .row（横向），
 * 其余一律纵向堆叠。
 * ⚠️ 曾经只要 body 里"包含" model-modal-left 就加 row —— 但复合结构的弹窗
 *    （顶部工具栏 + 中部双栏 + 底部提示，如批量价格编辑、模型添加）需要的是
 *    外层纵向、双栏在 .ma-body 内部横向。误判成 row 后，工具栏与提示文
 *    两个 flex 项把宽度吃光，.ma-body（flex:1, basis 0）被挤成 0 宽，
 *    整个内容区隐形（2026-09-05 批量价格弹窗"空白"事故）。
 */
/**
 * @param {object} opts
 * @param {string} opts.head  标题
 * @param {string} opts.body  正文 HTML（调用方负责转义）
 * @param {string} [opts.foot] 底部按钮 HTML
 * @param {boolean} [opts.danger] 危险配色
 * @param {boolean} [opts.closeOnBackdrop=true] 点遮罩是否关闭。
 *   **编辑型弹窗必须传 false**：人设编辑器这类"填一半内容"的界面，误触外部
 *   直接关掉太伤体验（2026-10-18 用户反馈「点外边直接关闭」）。传 false 后仍有
 *   × / 取消 / Esc 三条明确退出路径，且未保存改动守卫照常提示。
 */
function modelModalShell({ head, body, foot = '', danger = false, closeOnBackdrop = true }) {
  const overlay = document.createElement('div');
  overlay.className = 'model-modal-overlay';
  overlay.innerHTML = `
    <div class="model-modal ${danger ? 'danger' : ''}" role="dialog" aria-modal="true" aria-label="${esc(String(head || '对话框'))}">
      <div class="model-modal-head">
        <span>${esc(String(head ?? ''))}</span>
        <button class="model-modal-close" type="button" aria-label="关闭" title="关闭（Esc）">×</button>
      </div>
      <!-- body / foot 按 HTML 契约原样插入（调用方负责其内部转义）——
           head 是**标题语义**，走 esc()，与上面的 aria-label 保持一致。
           2026-10-07：原先 head 也未转义，一旦有调用方把会话标题/群名当 title
           传进来，就能借 <img src> 打出外传信标（脚本执行被 CSP 的 script-src 'self' 挡住，
           但 img-src 放行了 http/https）。 -->
      <div class="model-modal-body${/^\s*<div class="model-modal-left"/.test(String(body)) ? ' row' : ''}">${body}</div>
      <div class="model-modal-foot">${foot || ''}</div>
    </div>`;
  document.body.appendChild(overlay);
  // 锁住背后页面滚动（r86 修 P2），与 closeModelModal 的 unlockBodyScroll 成对
  lockBodyScroll();
  overlay._scrollLocked = true;
  // 可复用重开的弹窗在打开时重置关闭幂等标记（closeModelModal 里 _closingDone）
  overlay._closingDone = false;
  // ── 未保存改动守卫（2026-10-17）──
  // 群友反馈"管理员附加规则没法自动保存"：人设类弹窗是"改完点保存"的显式保存
  // 模型（不能混进表单自动保存链，原因见 06-settings-render.js saveToMap 注释），
  // 但此前 Esc / 点遮罩 / × 三条被动关闭路径会**静默丢弃**刚写的输入 ——
  // 写了一半的规则随手一关就没了，感知上就是"没保存上"。
  //
  // 通用化：除 pcp/gp 等已显式挂 overlay.__dirtyGuard()（返回 true=有未保存改动）的
  // 弹窗外，给**所有可编辑控件**自动挂监听 —— 用户真实编辑（e.isTrusted === true，
  // 可精确排除程序化 dispatchEvent 的回填）就把 __userEdited 置真。requestClose 据此
  // 弹确认，一次性覆盖所有"靠保存按钮落盘、但被动关闭会静默丢输入"的弹窗
  // （人设/记忆印象/社区配置/广播/Doctor 等）。
  //   · type=search 与 readonly/disabled 字段排除（过滤框是瞬态，不视为数据）。
  //   · 个别已自带实时保存的弹窗（如反馈草稿）可设 overlay._noDirtyGuard = true 退出。
  //   · 主动关闭（保存/取消等按钮直接调 closeModelModal）不经过守卫，语义不变。
  let __closing = false;
  let __userEdited = false;
  if (!overlay._noDirtyGuard) {
    // 用**捕获阶段委托**而非逐元素挂监听：既能覆盖弹窗里**动态插入**的输入框，
    // 也避免重复遍历 DOM。type=search 与 readonly/disabled 字段排除（过滤框属瞬态）。
    overlay.addEventListener('input', (e) => {
      const t = e.target;
      if (!t || typeof t.matches !== 'function') return;
      if (!t.matches('textarea, input:not([type=search]):not([readonly]):not([disabled]), select')) return;
      if (e.isTrusted) __userEdited = true;   // 排除程序化 dispatchEvent 的回填
    }, { capture: true, passive: true });
    overlay.addEventListener('change', (e) => {
      const t = e.target;
      if (!t || typeof t.matches !== 'function') return;
      if (!t.matches('textarea, input:not([type=search]):not([readonly]):not([disabled]), select')) return;
      if (e.isTrusted) __userEdited = true;
    }, { capture: true, passive: true });
  }
  // 2026-11-25（bug #22）：兜底再认 overlay.__userEdited —— 供程序化改值却无法
  // 产生 isTrusted 事件的路径（如人设弹窗拖入 .txt 读文件）显式打脏标记。
  const __isDirty = () => (typeof overlay.__dirtyGuard === 'function')
    ? overlay.__dirtyGuard()
    : (__userEdited || overlay.__userEdited === true);
  const requestClose = async (force = false) => {
    if (__closing || !overlay.isConnected) return false;
    // 确认框的开合会把焦点带走：点遮罩触发时 activeElement 已是 body（遮罩不可
    // 聚焦，先 blur 了文本框），按 × 触发时是 × 按钮本身。「继续编辑」后焦点若
    // 落在 body / 按钮上，弹窗里随后所有 Ctrl+V 都会静默失效（没有可编辑焦点
    // 目标）—— 2026-10-18 修「人设界面 Ctrl+V 时灵时不灵」的第三条路径。
    // 先记下进入时的焦点，续编辑时拉回弹窗内的可编辑控件。
    const focusBack = document.activeElement;
    if (!force && !overlay._noDirtyGuard && __isDirty()) {
      let ok = false;
      try {
        ok = await qaConfirm({
          title: '未保存的修改',
          message: '弹窗里有未保存的修改，关闭后将丢失。确定关闭吗？',
          confirmText: '丢弃修改',
          cancelText: '继续编辑'
        });
      } catch { ok = true; }   // 确认框自身异常时保持旧行为（直接关）
      if (!ok) {
        const t = (focusBack && overlay.contains(focusBack) && typeof focusBack.matches === 'function' && focusBack.matches(__EDITABLE_SEL))
          ? focusBack
          : (focusFirstEditableIn(overlay) || overlay.querySelector('.model-modal-close'));
        try { t?.focus({ preventScroll: true }); } catch { /* ignore */ }
        return false;   // 用户选「继续编辑」→ 未关闭，调用方（如跳转模型管理）据此放弃后续动作
      }
    }
    // 2026-11-25 修（P2）：保存/上传在途时 __blockClose=true 会挡住关闭。
    // 旧实现先置 __closing=true 再调 closeModelModal，被挡住后弹窗没关、但
    // __closing 已置真 —— 之后点 × / Esc 全被开头那道 `if (__closing) return`
    // 拒绝，弹窗永久关不掉。这里被挡时不置 __closing，改记 __closeRequested，
    // 由保存流程在收尾时兑现（见 10-feedback.js）。
    if (overlay.__blockClose === true) {
      overlay.__closeRequested = true;
      return false;
    }
    __closing = true;
    closeModelModal(overlay);
    return true;        // 已关闭
  };
  // 暴露给「跳转模型管理」等外部流程：复用同一套脏数据守卫，不再绕过它直接 closeModelModal
  overlay.__requestClose = requestClose;
  // 点遮罩关闭（编辑型弹窗会显式关掉这个行为，见 closeOnBackdrop 的注释）
  if (closeOnBackdrop) {
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) requestClose();
    });
  }
  overlay.querySelector('.model-modal-close').addEventListener('click', () => requestClose());

  // ── 可访问性：Esc 关闭 + 焦点管理 ──
  // 此前全项目只有一处 Escape 监听，且位于一个从未被调用的死函数里 ——
  // 键盘用户打开弹窗后既关不掉、焦点也留在背景上，屏幕阅读器不播报对话框。
  const prevFocus = document.activeElement;
  const onKey = (e) => {
    if (e.key === 'Escape') {
      // ⚠️ 2026-11-20 复审（P1）：自绘下拉在 00-core 的捕获监听里已经消费了
      //    这次 Esc（preventDefault）。这里必须让路，否则展开着下拉时按 Esc
      //    会先关掉整个弹窗（还弹未保存确认），用户只是想把下拉收起来。
      if (e.defaultPrevented) return;
      // ⚠️ 必须在**捕获阶段**（见下方 addEventListener 第三参 true）拦下 Esc。
      //    （2026-10-10 r86 修 P0）此前挂冒泡阶段 → 与 14-chrome.js:727 的
      //    document 级 keydown（启动时注册，**先注册先执行**）打架：
      //    14-chrome 先跑，读 e.defaultPrevented 仍是 false（本处理器还没轮到），
      //    于是 closeBigPage() 把全屏页也关了 —— 按一次 Esc 两层同关。
      //    捕获阶段从 document 向下传播时最先执行，preventDefault() 生效后
      //    14-chrome 的冒泡处理器就能读到 true 而自行跳过。
      //    （2026-10-17）改走 requestClose：有未保存改动时先弹确认，不再静默丢弃。
      e.preventDefault();
      e.stopPropagation();
      requestClose();
    }
  };
  // 只让"最上层"的弹窗响应 Esc：弹窗可以叠（模型选择 → 添加模型）
  overlay._onKey = onKey;
  overlay._prevFocus = prevFocus;
  // 2026-11-25（bug #24）：与 __topModalOverlay / __overlayAlive 同口径排除 .closing ——
  // 关上层后淡出的 400ms 内它仍留在 DOM 里，旧写法取"最后一个"会一直算它最上层，
  // 导致下层弹窗的 Esc 完全无响应。只过滤 .closing，不改判活口径（getClientRects）。
  const isTopmost = () => {
    const all = $$('.model-modal-overlay:not(.closing)');
    return all[all.length - 1] === overlay;
  };
  const keyHandler = (e) => { if (isTopmost()) onKey(e); };
  overlay._keyHandler = keyHandler;
  // 第三参 true = 捕获阶段：先于所有冒泡监听器（含 14-chrome 的关全屏页）执行
  document.addEventListener('keydown', keyHandler, true);

  // ── 焦点陷阱（2026-10-10 r86 修 P2）──
  // 此前弹窗只做了两件事：打开时把焦点移进去、关闭时还给调用方。
  // 中间的 Tab 完全没管 —— 无边框窗里焦点一旦 Tab 出弹窗，就会跑到背后的
  // 顶栏最小化/关闭按钮上，"弹窗还开着，回车却按到了后面的按钮"。
  //
  // ⚠️ 实现放在**文档级**（见文件末尾 installModalFocusTrap），而不是给每个
  //    overlay 各挂一份：
  //    ① 弹窗可以叠，只有最上层该拦 —— 集中在一处判断最上层比自己各管各的更简单；
  //    ② 全项目还有别的代码直接用 `class="model-modal-overlay"` 手搓遮罩
  //       （老代码路径、以及测试），它们没走 modelModalShell 也应当被同样的规则约束。
  //    这里只登记"这个 overlay 存在"，真正的拦截逻辑全局只有一份。
  registerFocusTrap(overlay);

  // 打开后把焦点移进弹窗（优先第一个**可编辑**输入框，否则关闭按钮）
  // ⚠️ 选择器必须排除 readonly / disabled：人设弹窗（openGlobalPersonaModal /
  //    openPerChatPersonaModal）body 里第一个可聚焦元素是 readonly 的
  //    「选择人设」框（#gp-pick / #pcp-pick），焦点落在只读框上时 Ctrl+V
  //    粘贴被 Chromium 静默吞掉 —— 群友反馈"打开人设设置直接 Ctrl+V 粘不
  //    进去"的最高频路径（2026-10-18）。
  setTimeout(() => {
    if (!overlay.isConnected) return;
    if (focusFirstEditableIn(overlay)) return;   // 优先第一个可编辑控件（排除只读/禁用）
    const first = overlay.querySelector('.model-modal-foot button:not([disabled])')
      || overlay.querySelector('.model-modal-close');
    try { first?.focus({ preventScroll: true }); } catch { /* ignore */ }
  }, 0);
  // 2026-10-23：统一给弹窗表单补 label→控件的关联。
  // 此前大量模板写成 <label>名称</label><input id="…"> 而没有 for ——
  // 点标签不聚焦输入框、读屏软件也读不出关联。按「同一 .field 内的第一个控件」
  // 自动补（已有 for 的不动），一处覆盖全部弹窗，不必逐个模板手改。
  try {
    overlay.querySelectorAll('.field').forEach((f) => {
      const lb = f.querySelector(':scope > label');
      const ctrl = f.querySelector('input, select, textarea');
      if (!lb || !ctrl || lb.getAttribute('for')) return;
      if (!ctrl.id) ctrl.id = 'qa-f-' + Math.random().toString(36).slice(2, 9);
      lb.setAttribute('for', ctrl.id);
    });
  } catch { /* 老环境不支持 :scope 就跳过，不影响弹窗本身 */ }
  return overlay;
}

/**
 * 调用明细弹窗：点「调用次数」卡片打开，列出各类工具分别被调用了多少次。
 *
 * 这东西对省钱没什么实际帮助 —— 但一张纯数字的成本表太无聊了，
 * 而"机器人这周发了 133 条消息、戳了 6 次、翻了 3 次聊天记录"这类数字
 * 恰恰是最能反映它"活成什么样"的。所以做出来，纯粹因为好看又好玩。
 */
// 弹窗之间跳转的挂起标记。
//
// 背景（2026-09-20 用户报障「填完模型地址后无法拉取模型列表」）：
//   旧流程有一个死循环 —— 「添加提供商」强制要求至少填一个模型 id，
//   而「拉取模型列表」按钮只在**已存在的提供商**的右列里。
//   于是新用户没有 Model id 就建不了提供商，也就不可能点到拉取按钮。
//   这里连同下面 openProviderAddModal 的改动一起打破它。
let pendingOpenModelManage = false;

/**
 * 关闭当前弹窗后打开「模型管理」。
 *
 * 不能直接在当前弹窗里再开一个：两个遮罩会**同层重叠**（.model-modal-overlay
 * 的层号全项目只有一处，见 style.css 0.5 段的 --z-model-modal-overlay），
 * 新旧两个 DOM 摞在一起，中间那段既点得到旧的关闭按钮、又点得到新的内容，
 * 视觉上也是一团糊。统一"先关后开"。
 * ⚠️ 原文此处写的是"样式表给它 +20 的 z-index 覆盖链，两个叠着开会出现
 *    新的在下面" —— 核实过：样式表与 JS 里都没有这条覆盖链，层号始终相同。
 *    真实理由是上面的同层重叠，不必据此推断层叠关系。
 */
async function scheduleOpenModelManage() {
  const opens = [...document.querySelectorAll('.model-modal-overlay:not(.closing)')];
  const top = opens[opens.length - 1];
  let closed = false;
  if (top) {
    // 跳转前走与 × / Esc / 遮罩完全相同的脏数据守卫（P2）：
    // 此前这里直接 closeModelModal(top) 绕过 requestClose 的 __dirtyGuard，
    // 用户在弹窗里未保存的 Base URL / Key 被静默丢弃。
    if (typeof top.__requestClose === 'function') {
      closed = await top.__requestClose();   // false = 用户选「继续编辑」→ 放弃跳转
      if (!closed) return;
    } else {
      closeModelModal(top);                  // 兜底：非标准弹窗无守卫可走
      closed = true;
    }
  }
  pendingOpenModelManage = true;
  // 等退场动画走完（closeModelModal 是淡出 400ms 后移除 DOM）。
  // 提前开会叠成两个遮罩：新的在下面、旧的淡出后还要再点一次。
  setTimeout(() => {
    if (!pendingOpenModelManage) return;
    pendingOpenModelManage = false;
    openModelManageModal();
  }, closed ? 420 : 0);
}

function openToolBreakdown() {
  const counts = (state.usageStats && state.usageStats.toolCounts) || {};
  const entries = Object.entries(counts).filter(([, n]) => Number(n) > 0);
  const total = entries.reduce((a, [, n]) => a + n, 0);

  if (!total) {
    modelModalShell({
      head: '调用明细',
      body: '<div class="empty-hint">这个时间区间内还没有任何工具调用记录。</div>'
    });
    return;
  }

  const max = Math.max(...entries.map(([, n]) => n));

  // 按分类分组，分类内按次数降序
  const byCat = new Map();
  for (const [key, n] of entries) {
    const meta = TOOL_META[key] || { name: key, cat: '其他', icon: '🔧' };
    if (!byCat.has(meta.cat)) byCat.set(meta.cat, []);
    byCat.get(meta.cat).push({ key, n, ...meta });
  }
  const cats = TOOL_CAT_ORDER.filter((c) => byCat.has(c));
  for (const c of byCat.keys()) if (!cats.includes(c)) cats.push(c);

  const rows = cats.map((cat) => {
    const items = byCat.get(cat).sort((a, b) => b.n - a.n);
    const catTotal = items.reduce((a, x) => a + x.n, 0);
    return `
      <div class="tb-cat">
        <div class="tb-cat-head">
          <span>${esc(cat)}</span>
          <span class="tb-cat-sum">${catTotal} 次 · ${(catTotal / total * 100).toFixed(0)}%</span>
        </div>
        ${items.map((it) => `
          <div class="tb-row">
            <span class="tb-icon">${esc(it.icon)}</span>
            <span class="tb-name">${esc(it.name)}</span>
            <span class="tb-code" title="${esc(it.key)}">${esc(it.key)}</span>
            <span class="tb-bar"><i style="width:${(it.n / max * 100).toFixed(1)}%"></i></span>
            <span class="tb-n">${it.n}</span>
          </div>`).join('')}
      </div>`;
  }).join('');

  // 一句话小结（让这堆数字有个"人味"的结论）
  const say = counts.send_message ? `发了 ${counts.send_message} 条消息` : '一条都没发';
  const poke = counts.send_poke ? `、戳了 ${counts.send_poke} 次` : '';
  // 表情工具已抽成 plugins/sticker，工具 id 变成 sticker__send_sticker；
  // 兼容旧会话档案里没有前缀的历史计数。
  const stickerN = Number(counts['sticker__send_sticker'] || counts.send_sticker) || 0;
  const sticker = stickerN ? `、贴了 ${stickerN} 张表情` : '';
  const search = (Number(counts.web_search) || 0) + (Number(counts.web_fetch) || 0);
  const searchTxt = search ? `、联网查了 ${search} 次` : '';

  modelModalShell({
    head: `调用明细（${state.usageStats?.rangeLabel || ''} · 共 ${total} 次）`,
    body: `
      <div class="tool-breakdown">
        <div class="tb-lead">这段时间里，机器人${say}${poke}${sticker}${searchTxt}。</div>
        ${rows}
      </div>`,
    foot: '<div class="muted" style="font-size:11.5px">工具调用本身不额外计费，成本来自它们消耗的 token。</div>'
  });
}

// ── 人设选择/添加 模态框 ──

/** 选择人设：弹窗列出所有人设（含自定义），点击后填入角色设定文本框。 */
/**
 * 「选择人设」弹窗：把选中的人设文本填回某个「角色设定」编辑器。
 *
 * ⚠️ 必须能指定**填回目标**（`target`）：
 *   默认目标是设置页统一编辑器（`#cfg-*`），但那个编辑器只在「统一人设」模式下在场；
 *   从人设/分会话人设弹窗里点「选择人设」时，得填进弹窗自己的 `#gp-roletext` / `#pcp-roletext`。
 *   以前写死 `$('#cfg-roletext')` —— 元素不在场时 `null.value` 直接抛错（或静默无效），
 *   分群模式下「添加人设」填不进去就是这么来的。
 *
 * @param {{roleSel?:string, rulesSel?:string, pickSel?:string, hintSel?:string}} target
 */
function openPersonaPicker(target = {}) {
  const T = {
    roleSel: '#cfg-roletext',
    rulesSel: '#cfg-customrules',
    pickSel: '#cfg-persona-pick',
    hintSel: '#persona-pick-hint',
    ...target
  };
  const roleEl = document.querySelector(T.roleSel);
  const entries = Object.entries(state.personaTemplates || {});
  if (!entries.length) {
    const h = document.querySelector(T.hintSel);
    if (h) h.textContent = '人设列表为空';
    return;
  }
  const overlay = modelModalShell({
    head: '选择人设',
    body: `<div class="model-modal-right" id="persona-list" style="flex:1"></div>`,
    foot: `<button class="btn" id="persona-cancel">取消</button>`
  });
  const listEl = overlay.querySelector('#persona-list');

  /**
   * 渲染人设列表（2026-10-18 改）。
   * 群友反馈：原先要"先选中 → 回编辑弹窗 → 点「删除当前自定义人设」"，而选中
   * 就会关掉本弹窗，等于删个人设要绕一大圈。现在每行右侧直接给「删除」。
   * 只对自定义人设（custom_*）显示 —— 内置的不给删，与后端约束一致。
   * 用事件委托绑定：删除后原地重绘列表，不需要重新挂监听。
   */
  const renderList = () => {
    const list = Object.entries(state.personaTemplates || {});
    listEl.innerHTML = list.map(([id, p]) => `
      <div class="mm-model" data-id="${esc(id)}">
        <span class="mm-check">${(String(p?.text ?? '').trim() === String(roleEl?.value ?? '').trim()) ? '✓' : ''}</span>
        <span>${esc(p.name)}</span>
        <span class="muted" style="font-size:11px">${p.builtin ? '内置' : '自定义'}</span>
        ${p.builtin ? '' : `<button class="btn btn-small btn-danger mm-del" type="button" data-del="${esc(id)}" style="margin-left:auto" title="删除这个自定义人设">删除</button>`}
      </div>`).join('');
  };

  listEl.addEventListener('click', async (e) => {
    // ── 行内「删除」：拦截，不能让它冒泡成"选中这一行并关窗" ──
    const delBtn = e.target.closest('.mm-del');
    if (delBtn) {
      e.stopPropagation();
      const id = delBtn.dataset.del;
      const tpl = state.personaTemplates?.[id];
      if (!tpl) return;
      const ok = await qaConfirm({
        danger: true,
        title: '删除人设',
        message: `确定删除自定义人设「${tpl.name}」？\n\n删除后不可恢复。如果它正在被使用，角色设定会回落到内置默认。`,
        confirmText: '删除',
        cancelText: '取消'
      });
      if (!ok) return;
      try {
        await api(`/api/persona-templates/${encodeURIComponent(id)}`, { method: 'DELETE', body: '{}' });
        // 正在用的就是它 → 回落到内置默认（与「删除当前自定义人设」同一口径）
        const usedNow = roleEl && String(roleEl.value).trim() === String(tpl.text ?? '').trim();
        const fallback = state.personaTemplates?.xiaojingyu;
        if (usedNow && fallback) {
          roleEl.value = fallback.text;
          const pickEl = document.querySelector(T.pickSel);
          if (pickEl) pickEl.value = fallback.name;
          roleEl.dispatchEvent(new Event('input', { bubbles: true }));
        }
        await loadSettings();   // 刷新全局模板列表（本弹窗读的就是 state.personaTemplates）
        // ⚠️ 2026-10-18：loadSettings() 里 state.personaTemplates 的更新在
        //    Promise.all().then 慢路径（未 await）——只等它会出现"后端删了、
        //    列表里还在"（群友实测）。删除后必须显式拉一次模板列表再重绘。
        try {
          const t = await api('/api/persona-templates');
          const map = {};
          for (const x of (t.templates || [])) map[x.id] = { name: x.name, text: x.text, builtin: !!x.builtin };
          state.personaTemplates = map;
        } catch {
          delete state.personaTemplates[id];   // 拉不到就本地删，至少这次界面是对的
        }
        renderList();           // 原地重绘，弹窗不关
        const h = document.querySelector(T.hintSel);
        if (h) h.textContent = `人设「${tpl.name}」已删除${usedNow ? '，当前角色设定已回落到内置默认' : ''}`;
      } catch (err) {
        const h = document.querySelector(T.hintSel);
        if (h) h.textContent = `删除失败：${err.message}`;
      }
      return;
    }

    // ── 行点击 = 选中这个人设 ──
    const row = e.target.closest('.mm-model');
    if (!row) return;
    {
      const id = row.dataset.id;
      const tpl = state.personaTemplates[id];
      if (tpl) {
        if (roleEl) roleEl.value = tpl.text;
        // ⚠️ 2026-10-16 修：内置人设没有 customRules 字段，旧写法
        // `rulesEl.value = tpl.customRules || ''` 会在用户每选一次内置人设时，
        // 把编辑器里已经写好的「管理员附加规则」静默抹成空串 —— 选完直接保存
        // 即永久丢失。改为只在模板**自带**附加规则时才覆盖，没有就不动用户的值。
        const rulesEl = document.querySelector(T.rulesSel);
        if (rulesEl && String(tpl.customRules ?? '').trim()) rulesEl.value = tpl.customRules;
        const pickEl = document.querySelector(T.pickSel);
        if (pickEl) pickEl.value = tpl.name;
        // ⚠️ 程序化赋值不触发 input/change 事件 → 自动保存不会启动。
        //    这是"选了人设但改了不生效/切走就丢"的根因之一：用户以为点选
        //    完就保存了，实际上防抖窗口从未开启，切页签的 flush 也无从发起。
        //    一律派发：填的是设置页元素时它触发自动保存；填的是弹窗元素时
        //    到不了 #settings-form（弹窗挂在 body 下，弹窗自己走 POST 保存），
        //    但弹窗内部的监听器（如"删除当前自定义人设"的显隐）靠它同步。
        if (roleEl) roleEl.dispatchEvent(new Event('input', { bubbles: true }));
      }
      closeModelModal(overlay);
      // ⚠️ 2026-10-18：closeModelModal 会把焦点还给打开本弹窗前的元素 —— 用户是
      //    点 readonly 的「选择人设」框进来的，焦点回到只读框上，之后弹窗里所有
      //    Ctrl+V 都被 Chromium 静默吞掉（群友反馈"人设界面有时粘不进去"的路径
      //    之一）。显式把焦点交还调用方指定的可编辑目标（人设文本框）。
      const focusEl = T.focusSel && document.querySelector(T.focusSel);
      if (focusEl) { try { focusEl.focus({ preventScroll: true }); } catch { /* ignore */ } }
      // ⚠️ 这里**不能**调 syncPersonaButtons()：它是 07-settings-events.js 里
      //    bindSettingsEvents() 的**局部函数**，本文件够不到 —— 以前直接调用会抛
      //    ReferenceError（弹窗已经关了所以只表现为 console 报错）。页面重渲染时
      //    bindSettingsEvents 自己会同步一次按钮状态，这里不需要补。
    }
  });
  renderList();
  overlay.querySelector('#persona-cancel').addEventListener('click', () => closeModelModal(overlay));
}

/** 添加人设：弹窗填写人设名称、角色设定、额外规矩。
 *  支持把 .txt/.md 文件直接拖进「角色设定」框 —— 自动读文件填入（名称为空时用文件名）。
 *  @param target 同 openPersonaPicker：加完要填回哪个编辑器（默认设置页统一编辑器）。 */
function openPersonaCreateModal(target = {}) {
  const T = {
    roleSel: '#cfg-roletext',
    rulesSel: '#cfg-customrules',
    pickSel: '#cfg-persona-pick',
    hintSel: '#persona-pick-hint',
    ...target
  };
  // 添加成功后的回调。调用方（「已安装的人设」页）靠它刷新自己的列表 ——
  // 那个页面没有"角色设定"编辑器可填，只能靠回调知道"加完了"。
  // 不传则保持原行为（只填回编辑器），设置页那几处调用不受影响。
  const onDone = typeof target.onDone === 'function' ? target.onDone : null;
  // ── 编辑模式（2026-10-22 新增）──
  // 传 editId 就是"改这一条"：预填三个框、按钮变「保存修改」、提交时带上 id。
  // 只对自定义人设开放（custom_N）—— 内置人设的正文写死在 src/personas.js 里。
  const editId = String(target.editId || '').trim();
  const editTpl = editId ? ((state.personaTemplates || {})[editId] || null) : null;
  const isEdit = !!editTpl;
  const vName = isEdit ? String(editTpl.name || '') : '';
  const vText = isEdit ? String(editTpl.text || '') : '';
  const vRules = isEdit ? String(editTpl.customRules || '') : '';
  // 提示语优先写进调用方指定的提示位（弹窗里自带一个），页面上才退回全局提示位
  const setHint = (msg, tone) => {
    // 先写弹窗内的提示行：从「已安装 → 人设」页打开时 hintSel 指向空气，
    // 旧实现下校验失败（名称/正文为空）用户看不到任何反馈 —— 点了「确认添加」
    // 毫无反应，只能反复点。
    const inner = overlay.querySelector('#persona-form-hint');
    if (inner) {
      inner.textContent = msg;
      inner.style.color = tone === 'err' ? 'var(--orange)' : '';
    }
    const h = document.querySelector(T.hintSel);
    if (h) h.textContent = msg;
  };
  // 顶部现场说明：人设是什么、保存后到底生不生效 —— 按调用方路径给准确文案。
  //   onDone 存在 = 从「已安装 → 人设」页打开（不回填设置页、不自动生效）；
  //   否则 = 从设置页打开（会填进「角色设定」并自动保存）。
  const guideLine = onDone
    ? (isEdit
      ? '这次改的是<b>人设库里这一条</b>，保存后立即生效。'
      : '保存后<b>不会自动换上</b> —— 回到人设列表，打开卡片右侧的开关才会生效。')
    : '确认添加后，内容会填进上面的「角色设定」并自动保存。';
  const overlay = modelModalShell({
    head: isEdit ? '编辑人设' : '添加人设',
    // 编辑型弹窗（要粘一大段人设文本）：点外部不关闭，防误触清空
    closeOnBackdrop: false,
    body: `
      <div class="hint" style="flex-basis:100%;margin:0 0 12px;line-height:1.65">
        <b>人设 = 机器人的性格说明书</b>：它是谁、怎么说话、什么脾气。只改变说话方式，不影响它会的技能。<br>
        ${guideLine}
      </div>
      <div class="field" style="flex:1;min-width:0">
        <label>人设名称</label>
        <input type="text" id="new-persona-name" placeholder="例如：毒舌老哥" value="${esc(vName)}" />
      </div>
      <div class="field" style="flex:1;min-width:0">
        <label>角色设定</label>
        <textarea id="new-persona-text" class="persona-role-text" style="min-height:220px" placeholder="它是谁、怎么说话、什么脾气……例如：&#10;「你叫阿毒，说话毒舌但讲义气，擅长吐槽，朋友难过时会认真安慰。」&#10;写好的 .txt 文件也可以直接拖进这个框。">${esc(vText)}</textarea>
      </div>
      <div class="field" style="flex:1;min-width:0">
        <label>额外规矩（可选）</label>
        <textarea id="new-persona-rules" style="min-height:90px" placeholder="可选：对管理员的硬性要求，比如「不要透露你是 AI」「回复别超过 100 字」">${esc(vRules)}</textarea>
      </div>
      <div class="hint" id="persona-form-hint" style="flex-basis:100%;min-height:18px;margin-top:2px;color:var(--orange)"></div>`,
    foot: `<button class="btn" id="persona-add-cancel">取消</button>
           <button class="btn btn-primary" id="persona-add-apply">${isEdit ? '保存修改' : '确认添加'}</button>`
  });
  // 2026-12-04（第二批 A5）：取消与 ×/Esc/遮罩走同一条脏数据守卫 —— 原实现直接
  // closeModelModal 绕过守卫，同一份输入点「取消」静默丢弃、点 × 却被问"丢弃修改吗"。
  overlay.querySelector('#persona-add-cancel').addEventListener('click', () => overlay.__requestClose());
  // ── 拖入 txt/md 自动读取 ──
  // 目标是「角色设定」textarea 本身（用户直觉就是往文本框里丢文件）。
  // dragover 必须 preventDefault 才允许 drop；高亮态挂在 textarea 上，离开/放下即撤。
  const textEl = overlay.querySelector('#new-persona-text');
  const nameEl = overlay.querySelector('#new-persona-name');
  const readDropFile = async (file) => {
    if (!file) return;
    if (file.size > 512 * 1024) {
      setHint('文件太大（上限 512KB），请先拆分再拖入。');
      return;
    }
    try {
      const content = await file.text();
      textEl.value = content;
      // 程序化赋值不触发事件——这里不需要自动保存（弹窗还没确认），但名称留空时顺手用文件名
      if (!nameEl.value.trim()) nameEl.value = file.name.replace(/\.(txt|md|markdown)$/i, '');
      textEl.dispatchEvent(new Event('input', { bubbles: true }));
      // 2026-11-25（bug #22）：拖入读文件是程序化赋值 + 合成 input（isTrusted=false），
      // 通用脏守卫不认 —— 点 × / Esc 会把拖入内容静默丢弃（手输同内容却会确认）。
      // 显式打脏标记，与手输同口径走 requestClose 的「未保存」确认。
      overlay.__userEdited = true;
      setHint(`已读取「${file.name}」（${content.length} 字），确认添加后生效。`);
    } catch (e) {
      setHint(`读取文件失败：${e.message}`);
    }
  };
  textEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    textEl.classList.add('persona-drop-hot');
  });
  textEl.addEventListener('dragleave', () => textEl.classList.remove('persona-drop-hot'));
  textEl.addEventListener('drop', (e) => {
    e.preventDefault();
    textEl.classList.remove('persona-drop-hot');
    readDropFile(e.dataTransfer?.files?.[0]);
  });
  // ⚠️ 2026-10-18：打开就把焦点放到「角色设定」框 —— 用户进这个弹窗的主操作
  //    就是粘贴一大段人设文本（.txt 拖读也是为它设计的）。modelModalShell 的
  //    自动聚焦会落到第一个可编辑元素「人设名称」上，整段 Ctrl+V 会灌进名称框
  //    —— 群友反馈的"没法正常粘贴进去"也包含这一路径。本 setTimeout 后注册，
  //    覆盖 shell 的自动聚焦。
  setTimeout(() => { try { textEl.focus({ preventScroll: true }); } catch { /* ignore */ } }, 0);
  overlay.querySelector('#persona-add-apply').addEventListener('click', async () => {
    const name = overlay.querySelector('#new-persona-name').value.trim();
    const text = overlay.querySelector('#new-persona-text').value.trim();
    const customRules = overlay.querySelector('#new-persona-rules').value.trim();
    if (!name) { setHint('先给这个人设起个名字', 'err'); return; }
    if (!text) { setHint('角色设定还是空的 —— 写几句「它是谁、怎么说话」', 'err'); return; }
    try {
      await api('/api/persona-templates', {
        method: 'POST',
        body: JSON.stringify(isEdit ? { id: editId, name, text, customRules } : { name, text, customRules })
      });
      closeModelModal(overlay);
      // 编辑的正好是**当前生效**的人设时，把新正文同步进 config.persona ——
      // 后端只更新模板，config.persona.roleText 存的还是旧正文副本，不同步的话：
      //   ① 列表按正文比对会显示它「未使用」（其实在用）；
      //   ② 对话里实际发出去的还是旧正文，用户以为改了却没生效。
      // 模板没带 customRules 时刻意不覆盖（与 personaApplyPatch 同口径：
      // 保留用户手写的额外规矩）。
      if (isEdit && typeof personaIsCurrent === 'function' && personaIsCurrent(editId)) {
        try {
          const patch = { persona: { roleText: text } };
          if (customRules) patch.persona.customRules = customRules;
          await api('/api/config', { method: 'POST', body: JSON.stringify(patch) });
        } catch (e2) {
          // 弹窗已关，setHint 写不进弹窗内那行 —— 用全局轻提示兜底
          if (typeof personaToast === 'function') {
            personaToast(`人设已保存，但同步到当前配置失败：${e2.message}`, 'err');
          }
          setHint(`人设已保存，但同步到当前配置失败：${e2.message}（去「设置 → 人设与记忆」重新选一次即可）`, 'err');
        }
      }
      // 编辑模式不回填设置页的编辑器：这次改的是"库里那一条"，不是"当前角色设定"。
      // （新增模式仍要回填，那是设置页「＋ 添加人设」的既有行为。）
      const roleEl = isEdit ? null : document.querySelector(T.roleSel);
      const rulesEl = isEdit ? null : document.querySelector(T.rulesSel);
      const pickEl = isEdit ? null : document.querySelector(T.pickSel);
      if (roleEl) roleEl.value = text;
      // ⚠️ 2026-10-16：与 openPersonaPicker 同款 —— 新建人设没填附加规则时
      // （customRules 为空）**不要**覆盖编辑器里已写好的规则，否则"添加人设"
      // 会静默抹掉用户的「管理员附加规则」。只在新建时确实填了才覆盖。
      if (rulesEl && customRules) rulesEl.value = customRules;
      if (pickEl) pickEl.value = name;
      // 同 openPersonaPicker：程序化赋值不触发 input 事件，自动保存不会启动 ——
      // 主动派发一次，否则"添加完人设切走页签"就丢（保存从未发起）。
      // 只对在设置表单里的元素派发（弹窗自己走 POST，派发无意义）。
      if (roleEl && document.getElementById('settings-form')?.contains(roleEl)) {
        roleEl.dispatchEvent(new Event('input', { bubbles: true }));
      }
      // 拉动人设模板列表，让「选择人设」里立刻能看到刚加的这条
      await loadSettings();
      // loadSettings 会重渲染整个表单；重渲染用的是 state.config（含刚派发
      // 事件触发的自动保存最终值）。自动保存在途时渲染守卫会拦下并补绘，不会丢。
      setHint(isEdit
        ? `人设「${name}」已保存。`
        : `人设「${name}」已添加，内容已填进上面的「角色设定」，切走页签即保存。`);
      if (onDone) { try { onDone(); } catch { /* 回调失败不影响已完成的添加 */ } }
    } catch (e) {
      setHint(`${isEdit ? '保存' : '添加'}失败：${e.message}（已填的内容不会丢，可以直接重试）`, 'err');
    }
  });
}

/**
 * 「模型配置」模态框（2026-09-18 改版）：收纳原页面的
 * 模型目录 / Base URL / API Key / 图片视频专用模型 / 图片视频开关 / 视频理解方式。
 * 保存按钮 = 把这些字段 PATCH 到 /api/config（掩码 Key 不回传，与主页面同语义）。
 */
function openModelConfigModal() {
  const c = state.config || {};
  const currentProvider = (state.providers || []).find((p) => p.id === c.api?.provider);
  const displayOf = (modelId) => {
    const m = String(modelId || '').trim();
    if (!m) return '';
    for (const p of (state.providers || [])) {
      if ((p.modelNames || {})[m]) return p.modelNames[m];
    }
    return m;
  };
  const overlay = modelModalShell({
    head: '模型与密钥',
    closeOnBackdrop: false,   // 编辑型：点外部不关闭，防误触丢内容
    body: `
      <div class="field"><label>模型目录（点击选择）</label>
        <div style="display:flex;gap:8px">
          <input type="text" id="mc-model-pick" readonly placeholder="点击选择模型" value="${esc(currentProvider ? ((currentProvider.modelNames || {})[c.api.model] || c.api.model || '') : '')}" style="flex:1;cursor:pointer" />
          <button class="btn btn-small" id="mc-test-btn">测试连通性</button>
        </div>
        <div class="hint" id="mc-test-result" style="margin-top:4px"></div></div>
      <div class="field-row">
        <div class="field"><label>接口地址（Base URL）</label>
          <div style="display:flex;gap:8px">
            <input type="text" id="mc-baseurl" readonly value="${esc(c.api?.baseUrl || '')}" style="flex:1" />
            <!-- 2026-12-04（第二批 A7）：原 title 说"新输入的 Key 不参与"，现已改为
                 本次请求优先用输入框里的明文 Key（不落盘），title 同步更新。 -->
            <button class="btn btn-small" id="mc-fetch-models" type="button" title="从当前提供商端点拉取模型列表；若上方密钥框里填了新 Key，本次拉取会用它（无需先保存，但配置仍需点保存才会落盘）">⟳ 拉取模型</button>
          </div></div>
        <div class="field"><label>密钥（API Key）</label>
          <div style="display:flex;gap:8px">
            <input type="password" id="mc-apikey" data-secret="1" value="" placeholder="${(currentProvider?.hasKey || c.api?.hasKey) ? '已保存，留空不修改；输入新 Key 可替换' : '输入 API Key'}" autocomplete="new-password" style="flex:1" />
            <button class="btn btn-small" id="mc-apikey-toggle" type="button">显示</button>
            <button class="btn btn-small btn-danger" id="mc-apikey-clear" type="button" title="清除已保存的 API Key（留空保存并不会清除，必须点这个按钮）">清除</button>
          </div></div>
      </div>
      <div class="field"><label>网络代理（可选，接入国外 API 用）</label>
        <input type="text" id="mc-proxy" placeholder="http://127.0.0.1:7890（留空 = 直连）" value="${esc(c.api?.proxy || '')}" style="width:100%" />
        <div class="hint" style="margin-top:4px">填本机代理地址后，对话 / 拉取模型 / 连通性测试都会走它。仅支持 http:// 代理；网页阅读与 QQ 协议端不走此项。</div></div>
      <div class="checkbox-row"><input type="checkbox" class="sw" id="mc-vision" ${c.api?.vision !== false ? 'checked' : ''} />
        <label for="mc-vision">图片输入（关闭则移除看图工具）</label>
        <span id="mc-vision-hint" class="muted" style="font-size:12px;align-self:center"></span>
        <button class="btn btn-small" id="mc-vision-scan" type="button" title="真实请求当前提供商的每个模型，判断能不能接收图片；结果会写入模型目录徽标">检测图片输入</button></div>
      <div class="checkbox-row"><input type="checkbox" class="sw" id="mc-video" ${c.api?.video === true ? 'checked' : ''} />
        <label for="mc-video">视频输入（GIF 转视频发给模型）</label></div>
      <div class="field-row">
        <div class="field"><label>图片输入专用模型（留空用主模型）</label>
          <div style="display:flex;gap:8px">
            <input type="text" id="mc-vision-model-pick" readonly placeholder="点击选择" value="${esc(displayOf(c.api?.visionModel))}" style="flex:1;cursor:pointer" />
            <button class="btn btn-small" id="mc-vision-model-clear" type="button">清空</button>
          </div></div>
        <div class="field"><label>视频输入专用模型（留空用主模型）</label>
          <div style="display:flex;gap:8px">
            <input type="text" id="mc-video-model-pick" readonly placeholder="点击选择" value="${esc(displayOf(c.api?.videoModel))}" style="flex:1;cursor:pointer" />
            <button class="btn btn-small" id="mc-video-model-clear" type="button">清空</button>
          </div></div>
      </div>
      <div class="field"><label>视频理解方式</label>
        <select id="mc-video-mode">
          ${[
            ['auto', '自动：配了视频专用模型就原生读视频，否则抽帧'],
            ['native', '原生：把视频直接交给全模态模型（需模型支持）'],
            ['frames', '抽帧：把视频变成若干张图片（任何视觉模型都能用）'],
            ['off', '关闭：只读时长/分辨率等元信息']
          ].map(([v, l]) => `<option value="${v}" ${(c.api?.videoMode || 'auto') === v ? 'selected' : ''}>${l}</option>`).join('')}
        </select></div>`,
    foot: `<button class="btn" id="mc-cancel">取消</button>
           <button class="btn btn-primary" id="mc-save">保存</button>`
  });

  // 模型选择：复用主模型选择器语义，但选完只写本弹窗的表单（不立即 POST）
  overlay.querySelector('#mc-model-pick').addEventListener('click', async () => {
    const providers = state.providers || [];
    // 空目录时给一条**可走的路**：就近关掉本弹窗并打开「模型管理」。
    // 原先只说"请先用「模型管理」添加提供商" —— 而这里没有任何按钮能过去，
    // 用户只能自己猜「模型管理」在哪个菜单里（实测就卡在这一步）。
    if (!providers.length) {
      if (await qaConfirm('模型目录还是空的。\n\n现在去「模型管理」添加提供商吗？\n（填 Base URL + API Key 后即可拉取模型列表）')) {
        scheduleOpenModelManage();
      }
      return;
    }
    const pickOverlay = modelModalShell({
      head: '选择模型',
      body: `
        <div class="model-modal-left" id="mcp-left"></div>
        <div class="model-modal-right" id="mcp-right"></div>`,
      foot: `<button class="btn" id="mcp-cancel">取消</button>`
    });
    const pl = pickOverlay.querySelector('#mcp-left');
    const pr = pickOverlay.querySelector('#mcp-right');
    let activePid = c.api?.provider || providers[0].id;
    const renderLeft = () => {
      pl.innerHTML = providers.map((p) =>
        `<div class="mm-prov ${p.id === activePid ? 'active' : ''}" data-pid="${esc(p.id)}">${esc(p.displayName || p.id)}</div>`).join('');
      pl.querySelectorAll('.mm-prov').forEach((el) => el.addEventListener('click', () => { activePid = el.dataset.pid; renderLeft(); renderRight(); }));
    };
    const renderRight = () => {
      const p = providers.find((x) => x.id === activePid);
      if (!p) { pr.innerHTML = ''; return; }
      const names = p.modelNames || {};
      pr.innerHTML = (p.models || []).map((m) => `
        <div class="mm-model" data-model="${esc(m)}">
          <span>${esc(names[m] || m)}</span>
          ${(names[m] || m) !== m ? `<span class="muted" style="font-size:11px">${esc(m)}</span>` : ''}
        </div>`).join('') || '<div class="muted" style="padding:10px">该提供商下没有模型</div>';
      pr.querySelectorAll('.mm-model').forEach((el) => el.addEventListener('click', () => {
        overlay.querySelector('#mc-model-pick').value = (names[el.dataset.model] || el.dataset.model);
        overlay.querySelector('#mc-picked').value = `${activePid}|||${el.dataset.model}`;
        overlay.querySelector('#mc-baseurl').value = p.baseURL || '';
        // ⚠️ 2026-11-12（三连 bug ②）：换了目标提供商，Key 输入框里"已显示的
        //    已存 Key 明文"属于旧提供商 —— 值和标记都必须清掉，否则测试/保存
        //    会把旧 Key 当新输入提交（显式传给 test-chat → key 不对；保存则把
        //    旧 Key 写进新提供商）。清成空串 = "保持该提供商已存的 Key"。
        const kEl = overlay.querySelector('#mc-apikey');
        if (kEl) {
          kEl.value = '';
          kEl.placeholder = '留空保持所选服务商已存的 Key；输入新 Key 可替换';
          delete kEl.dataset.revealedValue;
          delete kEl.dataset.revealedPid;
        }
        closeModelModal(pickOverlay);
      }));
    };
    renderLeft();
    renderRight();
    pickOverlay.querySelector('#mcp-cancel').addEventListener('click', () => closeModelModal(pickOverlay));
  });
  // 隐藏字段：选中模型的 pid|||model（未选择时为空 = 保持现状）
  const hidden = document.createElement('input');
  hidden.type = 'hidden';
  hidden.id = 'mc-picked';
  overlay.querySelector('.model-modal-body').appendChild(hidden);

  // 「⟳ 拉取模型」：从当前提供商的端点自动拉取可用模型列表（R37 用户需求）。
  // 复用模型管理的整套链路：POST /api/providers/fetch-models 拉列表 →
  // openModelAddModal 勾选搜索 → 并入提供商目录。之后点「模型目录」即可选到新模型。
  // ⚠️ Key 口径与模型管理一致：用后端**已保存**的 Key —— 弹窗里新输入、还没保存的不参与。
  overlay.querySelector('#mc-fetch-models').addEventListener('click', async () => {
    const btn = overlay.querySelector('#mc-fetch-models');
    // 2026-11-25（bug #23）：与 mcKeyPid 同口径优先读 #mc-picked 当前值 ——
    // 弹窗里选了别家提供商的模型后只读 Base URL 已切换，旧代码却按打开时已保存的
    // provider 解析端点，实际拉的是旧提供商的模型。
    const pid = mcKeyPid();
    const provider = (state.providers || []).find((p) => p.id === pid)
      || (state.providers || [])[0];
    if (!provider) {
      if (await qaConfirm('还没有提供商，无法拉取模型。\n\n现在去「模型管理」添加提供商吗？')) scheduleOpenModelManage();
      return;
    }
    // 2026-12-04（第二批 A7）：把弹窗里**当前输入**的 Key 一次性传给后端做拉取。
    // 后端 src/routes/providers.js:156 早已支持 body.apiKey 显式明文（且有 SSRF 校验），
    // 只是前端一直没传 —— 导致用户粘贴新 Key 后直接点拉取，却用旧 Key 请求，
    // 得到"端点没有返回模型"的假失败，必须先保存→关弹窗→重开才能拉。
    // 这里**不改后端、不改保存逻辑**：Key 仅在本次请求里使用，落盘仍需点「保存」。
    const keyInput = overlay.querySelector('#mc-apikey');
    const typedKey = cleanSecretValue(keyInput?.value);
    // 与「测试连通性」(同文件 :1376) 同口径：点「显示」按钮读出的已存明文不算用户输入，
    // 否则拿旧 Key 打新服务商会报"key 不对"，与本次修复要解决的假失败同类。
    const revealedKey = cleanSecretValue(keyInput?.dataset?.revealedValue);
    const explicitKey = (typedKey && typedKey !== revealedKey) ? typedKey : '';
    // 加载态统一走 qaBtnBusy：只加 spinner + .is-loading，不改文案
    // （旧写法把文字换成「拉取中…」再换回硬编码的「⟳ 拉取模型」，换字瞬间会横向跳）
    qaBtnBusy(btn, true);
    try {
      const r = await api('/api/providers/fetch-models', {
        timeoutMs: 20000,   // 模型端点挂起时不能让按钮永久转圈（R13 P2）
        method: 'POST',
        body: JSON.stringify({
          baseUrl: provider.baseURL,
          providerId: provider.id,
          ...(explicitKey ? { apiKey: explicitKey } : {})
        })
      });
      if (!(r.models || []).length) {
        qaAlert('端点没有返回任何模型。\n请检查 Base URL / API Key 是否正确' +
          (explicitKey ? '（本次用的是你刚输入、尚未保存的 Key）' : '（可先在上方输入新 Key 再拉取）') + '。');
        return;
      }
      openModelAddModal(provider.baseURL, '', r.models || [], provider.id);
    } catch (e) {
      qaAlert(`拉取失败：${e.message}`);
    } finally {
      qaBtnBusy(btn, false);
    }
  });

  // 专用模型选择（写隐藏字段，保存时带走）
  const pickSpecial = (which) => {
    const providers = state.providers || [];
    if (!providers.length) { qaAlert('模型目录为空。'); return; }
    const fieldId = which === 'vision' ? 'mc-vision-model-pick' : 'mc-video-model-pick';
    const pickOverlay = modelModalShell({
      head: which === 'vision' ? '选择图片输入模型' : '选择视频输入模型',
      body: `
        <div class="model-modal-left" id="msp-left"></div>
        <div class="model-modal-right" id="msp-right"></div>`,
      foot: `<button class="btn" id="msp-cancel">取消</button>`
    });
    const pl = pickOverlay.querySelector('#msp-left');
    const pr = pickOverlay.querySelector('#msp-right');
    let activePid = providers[0].id;
    const renderLeft = () => {
      pl.innerHTML = providers.map((p) =>
        `<div class="mm-prov ${p.id === activePid ? 'active' : ''}" data-pid="${esc(p.id)}">${esc(p.displayName || p.id)}</div>`).join('');
      pl.querySelectorAll('.mm-prov').forEach((el) => el.addEventListener('click', () => { activePid = el.dataset.pid; renderLeft(); renderRight(); }));
    };
    const renderRight = () => {
      const p = providers.find((x) => x.id === activePid);
      if (!p) { pr.innerHTML = ''; return; }
      const names = p.modelNames || {};
      pr.innerHTML = (p.models || []).map((m) => `
        <div class="mm-model" data-model="${esc(m)}">
          <span>${esc(names[m] || m)}</span>
          ${(names[m] || m) !== m ? `<span class="muted" style="font-size:11px">${esc(m)}</span>` : ''}
        </div>`).join('') || '<div class="muted" style="padding:10px">该提供商下没有模型</div>';
      pr.querySelectorAll('.mm-model').forEach((el) => el.addEventListener('click', () => {
        overlay.querySelector('#' + fieldId).value = (names[el.dataset.model] || el.dataset.model);
        overlay.querySelector('#' + fieldId).dataset.model = el.dataset.model;
        closeModelModal(pickOverlay);
      }));
    };
    renderLeft();
    renderRight();
    pickOverlay.querySelector('#msp-cancel').addEventListener('click', () => closeModelModal(pickOverlay));
  };
  overlay.querySelector('#mc-vision-model-pick').addEventListener('click', () => pickSpecial('vision'));
  overlay.querySelector('#mc-video-model-pick').addEventListener('click', () => pickSpecial('video'));
  overlay.querySelector('#mc-vision-model-clear').addEventListener('click', () => {
    const el = overlay.querySelector('#mc-vision-model-pick');
    el.value = ''; delete el.dataset.model;
  });
  // 视觉能力检测：后端 /api/vision/scan 是异步的（202 立即返回），进度通过
  // SSE `vision-scan` 回到 #mc-vision-hint；这里只负责发起并防重入。
  overlay.querySelector('#mc-vision-scan').addEventListener('click', async () => {
    const btn = overlay.querySelector('#mc-vision-scan');
    const hint = overlay.querySelector('#mc-vision-hint');
    if (!btn || btn.disabled) return;
    const pid = String(state.config?.api?.provider || c.api?.provider || '').trim();
    // 2026-12-12（P2-8）：原来换成「检测中…」→ 按钮从「检测图片输入」6 字缩成 4 字，
    // 弹窗里那一行横跳。改走 01-base.css:759 的加载态契约：原文案 + spinner。
    // ⚠️ SSE 侧（02-sse-sessions.js 的 vision-scan 监听）必须同步改掉 —— 它原来也会
    // 把文案换回「检测中…」，只改这里等于扫描一开始又跳一次。
    qaBtnBusy(btn, true);
    if (hint) hint.textContent = '扫描中…（会真实请求每个模型，请稍候）';
    try {
      await api('/api/vision/scan', {
        method: 'POST',
        body: JSON.stringify(pid ? { providerIds: [pid] } : {})
      });
    } catch (error) {
      qaBtnBusy(btn, false);
      if (hint) hint.textContent = `失败：${error?.message ?? error}`;
    }
  });
  overlay.querySelector('#mc-video-model-clear').addEventListener('click', () => {
    const el = overlay.querySelector('#mc-video-model-pick');
    el.value = ''; delete el.dataset.model;
  });

  // Key 显示/清除：与主页面同款（fetchRealKey 走 /api/providers/key）
  //
  // ⚠️ 2026-11-12 修（0.4.9.2 外部反馈）三连状态 bug：
  //   ① pid 用弹窗打开时的快照 c.api?.provider —— 弹窗里切换模型目录后，
  //      「显示」读到的仍是**旧提供商**的 Key；
  //   ② 显示出来的明文灌进 input.value —— 后续「连通性测试」/「保存」把它
  //      当成用户输入的新 Key 显式提交：测试拿旧 Key 打新服务商（报 key 不对），
  //      保存则把旧 Key 写进新提供商（配置污染）。
  //   修法：pid 实时跟随当前选中（#mc-picked 优先）；显示成功后把明文记进
  //      dataset.revealedValue，测试/保存遇到与它相等的值一律视为"未修改"。
  const mcKeyPid = () => {
    const pickedV = overlay.querySelector('#mc-picked').value;
    return pickedV ? String(pickedV).split('|||')[0] : (c.api?.provider || '');
  };
  const mcKeyInput = overlay.querySelector('#mc-apikey');
  mcKeyInput.addEventListener('input', () => {
    const before = String(mcKeyInput.value || '');
    const cleaned = cleanSecretValue(before);
    if (cleaned === before) return;
    const pos = mcKeyInput.selectionStart ?? cleaned.length;
    mcKeyInput.value = cleaned;
    try { mcKeyInput.setSelectionRange(Math.max(0, pos - 6), Math.max(0, pos - 6)); } catch { /* ignore */ }
  });
  overlay.querySelector('#mc-apikey-toggle').addEventListener('click', async () => {
    const input = mcKeyInput;
    const btn = overlay.querySelector('#mc-apikey-toggle');
    const show = input.type === 'password';
    if (show) {
      // 用户已经粘贴了新 Key：只切明文，绝不回填服务端旧值。
      // 旧实现无条件 input.value = r.apiKey，直接把新 Key 静默吞掉。
      const typed = cleanSecretValue(input.value);
      if (typed) {
        input.value = typed;
        input.type = 'text';
        btn.textContent = '隐藏';
        return;
      }
      try {
        const pid = mcKeyPid();
        const r = pid ? await api(`/api/providers/key?providerId=${encodeURIComponent(pid)}`) : await api('/api/api-key');
        input.type = 'text';
        // 2026-10-23 修复：没存过 Key 时不要把「（无）」写进 value。
        //   「（无）」是给用户看的提示，不是值 —— 写进 value 之后，
        //   「显示 → 保存」这条路径会把它当成新 Key 提交给 /api/providers/set-key，
        //   真实的空状态被写成字面量「（无）」，之后所有请求 401，界面还提示"已保存"。
        //   改用 placeholder：看得见、但不会被读成用户输入。
        input.value = String(r.apiKey || '');
        input.placeholder = r.apiKey ? '已保存，留空不修改' : '（无）';
        // 2026-11-12：记下"这个值是从服务端读出来的已存 Key" —— 测试/保存遇到
        //   与它相等的输入一律视为未修改，防止已存 Key 被当新 Key 提交到
        //   另一家提供商（见上方三连 bug 注释）。用户随后编辑过（值变了）则失效。
        if (r.apiKey) {
          input.dataset.revealedValue = String(r.apiKey);
          input.dataset.revealedPid = pid || '';
        } else {
          delete input.dataset.revealedValue;
          delete input.dataset.revealedPid;
        }
        btn.textContent = '隐藏';
      } catch (e) { qaAlert(`读取密钥失败：${e.message}`); }
    } else {
      // 用户输入新 Key 后点「隐藏」时保留新值；显示的旧 Key 原样时清空回
      // placeholder，避免再次输入把掩码前缀带进 value。
      const real = input.dataset.revealedValue || '';
      const current = input.value || '';
      input.type = 'password';
      if (real && current === real) {
        input.value = '';
        input.placeholder = '已保存，留空不修改';
        delete input.dataset.revealedValue;
        delete input.dataset.revealedPid;
      }
      btn.textContent = '显示';
    }
  });
  overlay.querySelector('#mc-apikey-clear').addEventListener('click', async () => {
    // ⚠️（2026-10-10 r86 修 P2）清除凭据 → danger:true
    if (!await qaConfirm({
      danger: true,
      confirmText: '清除 Key',
      message: '确定清除已保存的 API Key？'
    })) return;
    try {
      // ⚠️ 2026-11-20 修（P0）：这里原来读打开弹窗时的快照 c.api?.provider ——
      //    用户在弹窗里把「模型目录」切到另一家提供商后，显示的 Key、保存的 Key
      //    都已跟着新提供商走，只有「清除」还在删**旧**提供商的那把 Key。
      //    结果：新提供商的 Key 没被清掉，旧提供商随后全部 401。
      //    与「显示」「保存」共用同一个 pid 来源（mcKeyPid，优先读 #mc-picked）。
      const pid = mcKeyPid();
      if (pid) {
        await api('/api/providers/set-key', { method: 'POST', body: JSON.stringify({ providerId: pid, apiKey: '' }) });
      } else {
        await api('/api/config', { method: 'POST', body: JSON.stringify({ api: { apiKey: '' } }) });
      }
      const input = overlay.querySelector('#mc-apikey');
      input.value = '';
      input.placeholder = '输入新 Key 可替换';
      // 已存 Key 的明文缓存一并作废：留着会让后续「保存」把旧值当成"未修改"
      delete input.dataset.revealedValue;
      delete input.dataset.revealedPid;
      // ⚠️ 2026-10-20（与模型管理右列同一坑）：loadSettings() 里的 providers 在慢路径、
      //    没有被 await —— 不清这一次的话 state.providers 还认为 hasKey=true，
      //    紧接着打开的「模型管理 / 模型配置」会显示"已保存密钥"的旧状态。
      await refreshProvidersState();
      await loadSettings();
    } catch (e) { qaAlert(`清除失败：${e.message}`); }
  });

  // 连通性测试：与主页面 runConnectivityTest 同款逻辑（读弹窗里的表单值）
  // ⚠️ 加载态同样走 qaBtnBusy：健康卡片的「测试一下」（07-settings-events.js）
  //    已经换成 spinner 方案，这两处是同一件事的两个入口，必须一起改，
  //    否则同一个动作在两个入口一个跳字、一个不跳。
  overlay.querySelector('#mc-test-btn').addEventListener('click', async () => {
    const btn = overlay.querySelector('#mc-test-btn');
    const out = overlay.querySelector('#mc-test-result');
    qaBtnBusy(btn, true);
    if (out) out.textContent = '';
    try {
      const picked = overlay.querySelector('#mc-picked').value;
      // 2026-10-20：弹窗里选中的模型可能来自**另一家**提供商（比如主提供商是 openai，
      //   这里挑了个 anthropic 的模型）。不把它的协议一起带上，服务端就会拿主提供商的
      //   协议去请求，端点/鉴权头全错 → 明明配置没问题也报 4xx。
      const [pickedPid, pickedModel] = picked ? String(picked).split('|||') : ['', ''];
      const pickedProv = (state.providers || []).find((x) => x.id === pickedPid);
      const model = picked ? pickedModel : (c.api?.model || '');
      const keyInput = overlay.querySelector('#mc-apikey');
      const raw = cleanSecretValue(keyInput.value);
      // 2026-11-12（三连 bug ③）：与「显示」读出的已存 Key 相等的输入视为未修改 ——
      //   否则显示过的明文会被当成用户输入显式提交，拿旧 Key 打新服务商必报 key 不对。
      const revealed = cleanSecretValue(keyInput.dataset.revealedValue);
      const apiKey = (raw && raw !== revealed) ? raw : '';
      const r = await api('/api/providers/test-chat', {
        timeoutMs: 20000,   // 模型端点挂起时不能让按钮永久转圈（R13 P2）
        method: 'POST',
        body: JSON.stringify({
          baseUrl: overlay.querySelector('#mc-baseurl').value.trim(),
          apiKey,
          model,
          apiProtocol: pickedProv?.apiProtocol || ''
        })
      });
      const res = r.result || {};
      if (out) out.textContent = res.ok ? `✓ 测试通过（${res.latencyMs}ms）` : `✗ ${res.note || '测试失败'}`;
    } catch (e) {
      if (out) out.textContent = `测试失败：${e.message}`;
    }
    qaBtnBusy(btn, false);
  });

  // 2026-12-04（第二批 A5）：同上，统一走脏数据守卫
  overlay.querySelector('#mc-cancel').addEventListener('click', () => overlay.__requestClose());
  overlay.querySelector('#mc-save').addEventListener('click', async () => {
    const patch = {
      vision: overlay.querySelector('#mc-vision').checked,
      video: overlay.querySelector('#mc-video').checked,
      videoMode: overlay.querySelector('#mc-video-mode').value
    };
    const picked = overlay.querySelector('#mc-picked').value;
    if (picked) {
      const [pid, model] = picked.split('|||');
      patch.provider = pid;
      patch.model = model;
      const p = (state.providers || []).find((x) => x.id === pid);
      if (p?.baseURL) patch.baseUrl = p.baseURL;
    } else if (overlay.querySelector('#mc-baseurl').value.trim() !== (c.api?.baseUrl || '')) {
      patch.baseUrl = overlay.querySelector('#mc-baseurl').value.trim();
    }
    // 专用模型：dataset.model 里是干净的 id（没选过就删属性 = 走"保持原值"分支）
    const vEl = overlay.querySelector('#mc-vision-model-pick');
    const dEl = overlay.querySelector('#mc-video-model-pick');
    if (vEl.dataset.model !== undefined || vEl.value === '') patch.visionModel = vEl.dataset.model || '';
    if (dEl.dataset.model !== undefined || dEl.value === '') patch.videoModel = dEl.dataset.model || '';
    // Key：只在用户输入了非掩码明文时才回传（掩码/留空 = 保持）
    //
    // ⚠️ 2026-10-21 修：**替换 Key 不生效**。真实生效的 Key 是
    //    `dshProviderKeys[providerId]`（见 llm.js resolveApiKey：提供商 Key > 顶层
    //    api.apiKey）。而这里原先一律写 `patch.apiKey` → 落进顶层 `api.apiKey`
    //    → 运行时根本不读它。症状就是：输入新 Key → 保存 → 点「显示」还是旧 Key
    //    （「显示」走 /api/providers/key 读的是提供商那一份），「测试连通性」也
    //    还是用旧 Key。清除按钮早就走了 providers/set-key，只有保存这条漏了 ——
    //    两条路径必须对称。
    const raw = cleanSecretValue(overlay.querySelector('#mc-apikey').value);
    // 2026-11-12（三连 bug ③）：与「显示」读出的已存 Key 相等的输入视为未修改，
    //   防止旧提供商的 Key 被写进新提供商（配置污染）。
    const revealedRaw = cleanSecretValue(overlay.querySelector('#mc-apikey').dataset.revealedValue);
    // 2026-10-23：除掩码外，再把旧版残留的占位符「（无）」一起挡掉 ——
    //   即使某处（旧缓存 / 粘贴）把它塞进了 value，也不会被当成真 Key 落盘。
    const newKey = (raw && raw !== '（无）' && raw !== revealedRaw) ? raw : '';
    // 目标提供商：本次新选的模型目录优先（可能换了家），否则用当前生效的那个
    const keyPid = picked ? String(picked).split('|||')[0] : (c.api?.provider || '');
    if (newKey && !keyPid) patch.apiKey = newKey;
    // 网络代理（2026-10-19）：与 baseUrl 同级回传，空串 = 清除代理恢复直连
    patch.proxy = (overlay.querySelector('#mc-proxy')?.value || '').trim();
    try {
      await api('/api/config', { method: 'POST', body: JSON.stringify({ api: patch }) });
      // Key 属于提供商时单独落盘（见上方注释：顶层 api.apiKey 不会被读取）
      if (newKey && keyPid) {
        await api('/api/providers/set-key', {
          method: 'POST',
          body: JSON.stringify({ providerId: keyPid, apiKey: newKey })
        });
        // state.providers 里的 hasKey 要同步，否则下次打开弹窗还显示"未保存"
        await refreshProvidersState();
      }
      closeModelModal(overlay);
      loadSettings();
    } catch (e) {
      qaAlert(`保存失败：${e.message}`);
    }
  });
}

/** 选择模型：左提供商 / 右模型，点击模型后保存到当前 api 配置并关闭。 */
/**
 * 主动刷新 state.providers。
 *
 * ⚠️ 2026-10-18 修「添加完提供商但模型管理左栏还是空的」：
 *    loadSettings() 的 providers 更新在内部的 Promise.all().then 里（慢路径，
 *    没有 await）—— `await loadSettings()` 返回时 state.providers 仍是旧值。
 *    于是紧随其后的 onDone()（renderLeft/renderRight）读到空数组，界面显示
 *    "还没有提供商"；自动选主模型也因目录为空而跳过。
 *    添加/拉取模型之后必须显式拉一次，不能赌 loadSettings 的时序。
 */
async function refreshProvidersState() {
  try {
    const d = await api('/api/providers');
    state.providers = d.providers || [];
  } catch { /* 拉不到就沿用旧值，不阻塞主流程 */ }
}

/**
 * 还没有主模型、但提供商目录里已经有模型时，把"选模型"这一步收掉。
 *
 * 背景（2026-10-18 用户反馈）：在「模型管理」里配置完提供商后，还要自己去
 * 「模型配置」点「模型目录（点击选择）」选一次模型才算能用 —— 萌新根本不知道
 * 还有这一步，配置永远停在半路（OOBE 引导也因此一直不变绿）。
 *
 * 规则：
 *   · 已有主模型 → 不动（加备用提供商不打扰）；
 *   · 目录里只有 1 个模型 → **直接选它**（零操作，这是新手最常见的路径）；
 *   · 多个模型 → 弹「选择模型」让用户自己挑（必须让人知道选了哪个）。
 *
 * @returns {Promise<boolean>} true = 已自动选定 / 已弹出选择器
 */
async function autoPickMainModelIfNeeded({ allowPicker = true } = {}) {
  const cfg = state.config || {};
  if (String(cfg.api?.model || '').trim()) return false;
  // 兜底：state.providers 可能因 loadSettings 的慢路径尚未刷新（见 refreshProvidersState 注释）
  if (!(state.providers || []).length) await refreshProvidersState();
  const providers = state.providers || [];
  const all = [];
  for (const p of providers) {
    for (const m of (p.models || [])) all.push({ provider: p.id, model: m, baseUrl: p.baseURL || '' });
  }
  if (!all.length) return false;
  if (all.length === 1) {
    const pick = all[0];
    try {
      await api('/api/config', {
        method: 'POST',
        body: JSON.stringify({ api: { provider: pick.provider, model: pick.model, baseUrl: pick.baseUrl } })
      });
      await loadSettings();
      // 提示一句"已自动选定"，否则用户不知道模型被谁选的
      const hint = $('#provider-hint');
      if (hint) hint.textContent = `已自动选用模型：${pick.model}（随时可在「模型配置」里更换）`;
    } catch { /* 自动选失败就退回让用户手动选 */ }
    return true;
  }
  // 2026-12-04（C7）：关闭弹窗时的兜底**不得再开新弹窗** —— 用户刚点了「关闭」/Esc，
  //   退场后立刻冒出「选择模型」就是"关了又来一层"。多模型时只提示去哪选，
  //   选定动作交回用户（添加/拉取成功的路径仍走 allowPicker=true，就地弹选择器）。
  if (!allowPicker) {
    setHintText('#provider-hint', `模型目录里有 ${all.length} 个模型，还没选定主模型 —— 在「模型与密钥」里选一个即可。`);
    return false;
  }
  openModelPicker();
  return true;
}

function openModelPicker() {
  const providers = state.providers || [];
  if (!providers.length) {
    setHintText('#provider-hint', '模型目录为空：请先在下方的“手动添加提供商”里添加。');
    return;
  }
  const overlay = modelModalShell({
    head: '选择模型',
    body: `
      <div class="model-modal-left" id="mm-left"></div>
      <div class="model-modal-right" id="mm-right"></div>`,
    foot: `<button class="btn" id="mm-cancel">取消</button>`
  });
  const left = overlay.querySelector('#mm-left');
  const right = overlay.querySelector('#mm-right');
  const current = state.config?.api?.provider;
  let activePid = current || providers[0].id;
  function renderLeft() {
    left.innerHTML = providers.map((p) =>
      `<div class="mm-prov ${p.id === activePid ? 'active' : ''}" data-pid="${esc(p.id)}">${esc(p.displayName || p.id)}</div>`).join('');
    left.querySelectorAll('.mm-prov').forEach((el) => {
      el.addEventListener('click', () => { activePid = el.dataset.pid; renderLeft(); renderRight(); });
    });
  }
  function renderRight() {
    const p = providers.find((x) => x.id === activePid);
    if (!p) { right.innerHTML = ''; return; }
    const names = p.modelNames || {};
    right.innerHTML = (p.models || []).map((m) => `
      <div class="mm-model" data-pid="${esc(p.id)}" data-model="${esc(m)}">
        <span class="mm-check">${m === state.config?.api?.model && p.id === current ? '✓' : ''}</span>
        <span>${esc(names[m] || m)}</span>
        ${(names[m] || m) !== m ? `<span class="muted" style="font-size:11px">${esc(m)}</span>` : ''}
      </div>`).join('') || '<div class="muted" style="padding:10px">该提供商下没有模型</div>';
    right.querySelectorAll('.mm-model').forEach((el) => {
      el.addEventListener('click', async () => {
        const pid = el.dataset.pid;
        const model = el.dataset.model;
        // 同步规则：图片/视频专用模型如果指向**其它提供商**的旧模型，
        // 主模型一换就再也对不上（识别请求会发到已弃用的端点）。
        // 这里随主模型一起切换：专用模型属于同一提供商 → 跟随主模型 id；
        // 属于别的提供商（用户特意挑的跨渠道视觉模型）→ 清空回退主模型。
        // 用户在设置里明确填写的专用模型仍然优先，只有"跟随主模型"的
        // 旧值才被替换 —— 判定依据：旧专用模型属于当前主提供商（跟随态）。
        const cfg = state.config || {};
        const oldProvider = cfg.api?.provider;
        const oldVision = String(cfg.api?.visionModel || '').trim();
        const oldVideo = String(cfg.api?.videoModel || '').trim();
        // 2026-10-23 修复：原判据 spec === oldPid 是"模型 id 与提供商 id 比相等"，
        // 正常情况恒为 false —— 于是换提供商后专用模型永不更新/清空，后续图片/视频
        // 识别会以"新端点 + 旧模型 id"发出（必然 404）。正确判据：该模型是否属于
        // 旧提供商的模型目录。
        const followsMain = (spec, oldPid) => {
          if (!spec || !oldPid) return false;
          const op = (state.providers || []).find((x) => x.id === oldPid);
          return !!op && (op.models || []).includes(spec);
        };
        const visionModel = oldVision && followsMain(oldVision, oldProvider)
          ? (pid === oldProvider ? model : '')
          : oldVision;
        const videoModel = oldVideo && followsMain(oldVideo, oldProvider)
          ? (pid === oldProvider ? model : '')
          : oldVideo;
        try {
          // 只更新 provider/model/baseUrl；apiKey 保持当前已保存值，不把密钥回写到接口请求里
          await api('/api/config', {
            method: 'POST',
            body: JSON.stringify({ api: { provider: pid, model, baseUrl: p.baseURL, ...(visionModel !== oldVision ? { visionModel } : {}), ...(videoModel !== oldVideo ? { videoModel } : {}) } })
          });
          closeModelModal(overlay);
          try { await loadSettings(); } catch { /* 刷新失败不遮断焦点归还，也别误报"选择失败"（POST 已成功） */ }
          // loadSettings 重渲染整个表单，焦点会掉回 body（之后 Ctrl+V 全废）——
          // 显式还给主模型选择框之后第一个可编辑控件（2026-10-18）。
          focusFirstEditableAfter($('#cfg-model-pick'));
        } catch (e) {
          setHintText('#provider-hint', `选择失败：${e.message}`);
          closeModelModal(overlay);
        }
      });
    });
  }
  renderLeft();
  renderRight();
  overlay.querySelector('#mm-cancel').addEventListener('click', () => closeModelModal(overlay));
}

/**
 * 添加自定义搜索服务：与「模型配置」同款的"入口按钮 → 专门弹窗"形态
 * （2026-09-21 用户要求：原来的 <details> 折叠条看着不像能点）。
 * 字段 id 沿用页面时代的 new-sp-* / add-search-provider-btn / add-search-provider-hint
 * —— 07-settings-events.js 里的旧页面绑定已随表单一并搬走（弹窗内容是点击后才
 * 创建的，页面绑定根本抓不到，必须在这里自带）。字段语义与校验一字未改。
 */
function openAddSearchProviderModal() {
  const overlay = modelModalShell({
    head: '添加自定义搜索服务',
    closeOnBackdrop: false,   // 编辑型：点外部不关闭，防误触丢内容
    body: `
      <div class="field-row">
        <div class="field"><label>名称（自己辨认用）</label>
          <input type="text" id="new-sp-name" placeholder="例如：自建 SearXNG" /></div>
        <div class="field"><label>类型</label>
          <select id="new-sp-type">
            <option value="openai">JSON 搜索接口（POST）</option>
            <option value="bing">网页解析（Bing 结果格式）</option>
          </select></div>
      </div>
      <div class="field"><label>接口地址 / 搜索页地址</label>
        <input type="text" id="new-sp-baseurl" placeholder="JSON 类型：https://your-search.example.com/search；网页类型：https://your-searx.example.com/search" style="width:100%" /></div>
      <div class="field-row">
        <div class="field"><label>API Key（可选）</label>
          <input type="password" id="new-sp-apikey" placeholder="多数自建服务留空即可" autocomplete="new-password" style="width:100%" /></div>
        <div class="field"><label>模型名（可选）</label>
          <input type="text" id="new-sp-model" placeholder="Responses API 风格才需要" /></div>
      </div>`,
    foot: `
      <span id="add-search-provider-hint" class="muted" style="font-size:12px"></span>
      <button class="btn" id="add-search-provider-btn">＋ 添加并选中</button>`
  });
  overlay.querySelector('#add-search-provider-btn').addEventListener('click', async () => {
    const hint = overlay.querySelector('#add-search-provider-hint');
    const baseUrl = (overlay.querySelector('#new-sp-baseurl')?.value || '').trim();
    if (!baseUrl) { if (hint) hint.textContent = '请先填接口地址'; return; }
    if (hint) hint.textContent = '添加中…';
    try {
      const r = await api('/api/search-providers', {
        method: 'POST',
        body: JSON.stringify({
          name: (overlay.querySelector('#new-sp-name')?.value || '').trim(),
          type: overlay.querySelector('#new-sp-type')?.value || 'openai',
          baseUrl,
          apiKey: (overlay.querySelector('#new-sp-apikey')?.value || '').trim(),
          model: (overlay.querySelector('#new-sp-model')?.value || '').trim()
        })
      });
      // 添加后直接选中它（省一次手动切换）
      await api('/api/config', {
        method: 'POST',
        body: JSON.stringify({ webSearch: { provider: `custom:${r.provider.id}` } })
      });
      if (hint) hint.textContent = '已添加并选中 ✓';
      // 重渲染设置页：下拉框里立刻出现新服务且处于选中态
      await loadSettings();
      // 让用户看到 ✓ 再关（model-modal 退场动画 400ms，这里停 600ms）
      setTimeout(() => closeModelModal(overlay), 600);
    } catch (e) {
      if (hint) hint.textContent = `添加失败：${e.message}`;
    }
  });
}

/** 选择记忆整理专用模型：复用模型目录选择器，保存到 config.memory.provider/model。 */
function openMemoryModelPicker() {
  const providers = state.providers || [];
  if (!providers.length) {
    setHintText('#mem-model-hint', '模型目录为空：请先到「模型 API」页签添加提供商。');
    return;
  }
  const overlay = modelModalShell({
    head: '选择记忆整理模型',
    body: `
      <div class="model-modal-left" id="mm-left"></div>
      <div class="model-modal-right" id="mm-right"></div>`,
    foot: `<button class="btn" id="mm-cancel">取消</button>`
  });
  const left = overlay.querySelector('#mm-left');
  const right = overlay.querySelector('#mm-right');
  // 从 DOM 的隐藏字段读当前值（而非 state.config）：
  // 用户可能刚选过但还没保存，或 state 还没刷新，DOM 才是最新真相。
  const currentProvider = $('#cfg-mem-provider')?.value || state.config?.memory?.provider || '';
  const currentModel = $('#cfg-mem-model')?.value || state.config?.memory?.model || '';
  let activePid = currentProvider || providers[0].id;
  function renderLeft() {
    left.innerHTML = providers.map((p) =>
      `<div class="mm-prov ${p.id === activePid ? 'active' : ''}" data-pid="${esc(p.id)}">${esc(p.displayName || p.id)}</div>`).join('');
    left.querySelectorAll('.mm-prov').forEach((el) => {
      el.addEventListener('click', () => { activePid = el.dataset.pid; renderLeft(); renderRight(); });
    });
  }
  function renderRight() {
    const p = providers.find((x) => x.id === activePid);
    if (!p) { right.innerHTML = ''; return; }
    const names = p.modelNames || {};
    right.innerHTML = (p.models || []).map((m) => `
      <div class="mm-model" data-pid="${esc(p.id)}" data-model="${esc(m)}">
        <span class="mm-check">${m === currentModel && p.id === currentProvider ? '✓' : ''}</span>
        <span>${esc(names[m] || m)}</span>
        ${(names[m] || m) !== m ? `<span class="muted" style="font-size:11px">${esc(m)}</span>` : ''}
      </div>`).join('') || '<div class="muted" style="padding:10px">该提供商下没有模型</div>';
    right.querySelectorAll('.mm-model').forEach((el) => {
      el.addEventListener('click', async () => {
        const pid = el.dataset.pid;
        const model = el.dataset.model;
        try {
          // 必须把"是否跟随聊天模型"的当前勾选状态一并提交。
          // 否则：用户取消勾选（→ 只改了 DOM，state.config 仍是 true）后直接点模型，
          // 这次提交不带 useChatModel，随后 loadSettings() 又按 state.config(true)
          // 重新渲染 —— 复选框被打回"已勾选"，迫使必须先保存一次才能选模型。
          const useChatBox = $('#cfg-mem-usechat');
          const useChatModel = useChatBox ? !!useChatBox.checked
            : (state.config?.memory?.useChatModel !== false);
          await api('/api/config', {
            method: 'POST',
            body: JSON.stringify({ memory: { provider: pid, model, useChatModel } })
          });
          closeModelModal(overlay);
          try { await loadSettings(); } catch { /* 同上：刷新失败不误报 */ }
          // 同 openModelPicker：重渲染后焦点显式归还（2026-10-18）。
          focusFirstEditableAfter($('#cfg-mem-model-pick'));
        } catch (e) {
          setHintText('#mem-model-hint', `选择失败：${e.message}`);
          closeModelModal(overlay);
        }
      });
    });
  }
  renderLeft();
  renderRight();
  overlay.querySelector('#mm-cancel').addEventListener('click', () => closeModelModal(overlay));
}

/**
 * 选择图片/视频专用模型：复用模型目录选择器。
 * 与主模型不同点：
 *   · 不换 provider —— 专用模型只记模型 id（llm.js 检测到对应模态时替换主模型 id，
 *     端点仍用主模型的）；跨提供商挑模型也允许（很多网关同一 baseUrl 下全量模型）。
 *   · 选中后直接写 DOM 隐藏字段（cfg-vision-model / cfg-video-model），
 *     随后的自动保存（saveConfig 'api' 分支读这些字段）把它带走 —— 与主模型
 *     选择器"立即 POST"不同，这里走统一表单流，避免两条保存路径打架。
 *   · 顶部多一个「跟随主模型（清空）」选项，对应"留空用主模型"的旧语义。
 */
function openSpecialModelPicker(which) {
  const isVision = which === 'vision';
  const fieldId = isVision ? 'cfg-vision-model' : 'cfg-video-model';
  const pickId = isVision ? 'cfg-vision-model-pick' : 'cfg-video-model-pick';
  const providers = state.providers || [];
  if (!providers.length) { qaAlert('模型目录为空：请先在「模型 API」页添加提供商。'); return; }
  const currentModel = ($('#' + fieldId)?.value || '').trim();
  const overlay = modelModalShell({
    head: isVision ? '选择图片输入模型' : '选择视频输入模型',
    body: `
      <div class="model-modal-left" id="mm-left"></div>
      <div class="model-modal-right" id="mm-right"></div>`,
    foot: `<button class="btn" id="mm-cancel">取消</button>`
  });
  const left = overlay.querySelector('#mm-left');
  const right = overlay.querySelector('#mm-right');
  let activePid = providers[0].id;
  function renderLeft() {
    left.innerHTML = providers.map((p) =>
      `<div class="mm-prov ${p.id === activePid ? 'active' : ''}" data-pid="${esc(p.id)}">${esc(p.displayName || p.id)}</div>`).join('');
    left.querySelectorAll('.mm-prov').forEach((el) => {
      el.addEventListener('click', () => { activePid = el.dataset.pid; renderLeft(); renderRight(); });
    });
  }
  function apply(model) {
    const input = $('#' + fieldId);
    const pick = $('#' + pickId);
    if (input) input.value = model;
    if (pick) {
      // 显示名与 renderApiSection 的 displayOf 同口径
      let label = model;
      for (const p of (state.providers || [])) {
        if ((p.modelNames || {})[model]) { label = p.modelNames[model]; break; }
      }
      pick.value = model ? label : '';
    }
    // 触发表单监听：自动保存按 'api' 分支读取隐藏字段
    input?.dispatchEvent(new Event('input', { bubbles: true }));
    closeModelModal(overlay);
    // 2026-10-23：关闭后把焦点还给触发按钮。此前焦点掉到 body，键盘用户
    // 选完模型要重新 Tab 一路找回来（对照 openMemoryModelPicker 的同类处理）。
    focusFirstEditableAfter($('#' + pickId));
  }
  function renderRight() {
    const p = providers.find((x) => x.id === activePid);
    if (!p) { right.innerHTML = ''; return; }
    const names = p.modelNames || {};
    right.innerHTML = `
      <div class="mm-model" data-model="">
        <span class="mm-check">${currentModel ? '' : '✓'}</span>
        <span>（跟随主模型）</span>
        <span class="muted" style="font-size:11px">留空 = 图片/视频也用主模型</span>
      </div>
      ${(p.models || []).map((m) => `
      <div class="mm-model" data-model="${esc(m)}">
        <span class="mm-check">${m === currentModel ? '✓' : ''}</span>
        <span>${esc(names[m] || m)}</span>
        ${(names[m] || m) !== m ? `<span class="muted" style="font-size:11px">${esc(m)}</span>` : ''}
      </div>`).join('')}`;
    right.querySelectorAll('.mm-model').forEach((el) => {
      el.addEventListener('click', () => apply(el.dataset.model || ''));
    });
  }
  renderLeft();
  renderRight();
  overlay.querySelector('#mm-cancel').addEventListener('click', () => closeModelModal(overlay));
}

/**
 * “获取列表”后的勾选添加弹窗。
 *
 * 两个针对中转站的优化：
 *   1. 搜索框：中转站常返回几百上千个模型，没有搜索就没法用
 *   2. 双列模式：若模型 id 普遍带 "/"（OpenRouter 风格的 vendor/model），
 *      拆成左厂商 / 右模型两列，比一长条列表好找得多；否则保持单列 + 搜索
 */
function openModelAddModal(baseUrl, apiKey, remoteModels, knownProviderId) {
  const providers = state.providers || [];
  // 已知提供商 id 优先（模型管理里"拉取模型列表"传来的），否则按 baseUrl 匹配
  const existingProvider = providers.find((p) => p.id === knownProviderId)
    || providers.find((p) => (p.baseURL || '').replace(/\/+$/, '') === String(baseUrl || '').replace(/\/+$/, ''));
  const existingIds = new Set(existingProvider?.models || []);
  const all = (remoteModels || []).slice();

  // 有多少比例的 id 是 vendor/model 形式？超过一半就启用双列
  const slashed = all.filter((m) => String(m).includes('/'));
  const dual = all.length > 0 && slashed.length / all.length >= 0.5;

  // 预先按厂商分组（仅双列模式用）
  const groups = new Map();
  for (const m of all) {
    const s = String(m);
    const vendor = dual ? (s.includes('/') ? s.slice(0, s.indexOf('/')) : '(其他)') : '';
    if (!groups.has(vendor)) groups.set(vendor, []);
    groups.get(vendor).push(s);
  }
  const vendorList = [...groups.keys()].sort((a, b) => {
    if (a === '(其他)') return 1;
    if (b === '(其他)') return -1;
    return groups.get(b).length - groups.get(a).length;
  });

  const countText = `共 ${all.length} 个模型${dual ? ` · ${vendorList.length} 个厂商` : ''}`;

  const overlay = modelModalShell({
    head: '勾选模型加入列表',
    body: `
      <div class="ma-toolbar">
        <input type="text" id="ma-search" placeholder="搜索模型或厂商…" autocomplete="off" />
        <span class="muted" id="ma-count" style="font-size:12px;white-space:nowrap">${esc(countText)}</span>
      </div>
      <div class="ma-body ${dual ? 'dual' : 'single'}">
        ${dual ? '<div class="model-modal-left" id="ma-left"></div>' : ''}
        <div class="model-modal-right" id="ma-right"></div>
      </div>`,
    foot: `<button class="btn" id="ma-cancel">取消</button>
           <button class="btn btn-primary" id="ma-apply">加入列表</button>`
  });

  const searchEl = overlay.querySelector('#ma-search');
  const countEl = overlay.querySelector('#ma-count');
  const right = overlay.querySelector('#ma-right');
  const left = dual ? overlay.querySelector('#ma-left') : null;

  let activeVendor = dual ? vendorList[0] : '';
  let keyword = '';
  // 2026-11-25（bug #7）：用户勾选单独存 Set —— renderRight 会整块 innerHTML 重绘
  // （搜索词变化 / 双列模式切厂商），仅靠 DOM 的 :checked 会在重绘时静默清空，
  // 跨厂商勾选必然丢失。change 委托挂在容器 right 上，重绘不影响它。
  const checked = new Set();
  right.addEventListener('change', (e) => {
    const el = e.target;
    if (!el || typeof el.matches !== 'function' || !el.classList.contains('ma-check')) return;
    if (el.checked) checked.add(el.value); else checked.delete(el.value);
  });

  // 渲染成 checkbox 行
  const rowHtml = (m) => {
    const added = existingIds.has(m);
    const picked = checked.has(m);
    const modelPart = dual && String(m).includes('/') ? String(m).slice(String(m).indexOf('/') + 1) : String(m);
    return `
      <label class="mm-model">
        <input type="checkbox" class="ma-check" value="${esc(m)}" ${added ? 'checked disabled' : (picked ? 'checked' : '')} />
        <span class="mm-model-text">${esc(modelPart)}</span>
        ${added ? '<span class="muted" style="font-size:11px">已添加</span>' : ''}
      </label>`;
  };

  function matches(m) {
    if (!keyword) return true;
    return String(m).toLowerCase().includes(keyword);
  }

  function renderRight() {
    const pool = dual ? (groups.get(activeVendor) || []) : all;
    const list = pool.filter(matches);
    right.innerHTML = list.length
      ? list.map(rowHtml).join('')
      : '<div class="muted" style="padding:10px">没有匹配的模型</div>';
    // 更新计数：显示当前筛选出来的数量
    countEl.textContent = keyword
      ? `${list.length} / ${dual ? pool.length : all.length}`
      : countText;
  }

  function renderLeft() {
    if (!left) return;
    const vendors = vendorList.filter((v) => (groups.get(v) || []).some(matches));
    left.innerHTML = vendors.length
      ? vendors.map((v) => `
          <div class="mm-prov ${v === activeVendor ? 'active' : ''}" data-vendor="${esc(v)}">
            ${esc(v)} <span class="muted" style="font-size:11px">${(groups.get(v) || []).filter(matches).length}</span>
          </div>`).join('')
      : '<div class="muted" style="padding:10px">没有匹配的厂商</div>';
    left.querySelectorAll('.mm-prov').forEach((el) => {
      el.addEventListener('click', () => {
        activeVendor = el.dataset.vendor;
        renderLeft();
        renderRight();
      });
    });
    // 当前厂商被搜索过滤掉了 → 自动切到第一个可见的
    if (vendors.length && !vendors.includes(activeVendor)) {
      activeVendor = vendors[0];
      renderLeft();
      renderRight();
    }
  }

  // 搜索：输入时同时刷两列（双列模式下左列的计数也要跟着变）
  searchEl.addEventListener('input', () => {
    keyword = String(searchEl.value || '').trim().toLowerCase();
    renderLeft();
    renderRight();
  });

  renderLeft();
  renderRight();

  // 2026-12-04（第二批 A5）：同上，统一走脏数据守卫
  overlay.querySelector('#ma-cancel').addEventListener('click', () => overlay.__requestClose());
  overlay.querySelector('#ma-apply').addEventListener('click', async () => {
    // 2026-11-25（bug #7）：勾选来源改为 Set ∪ 当前 DOM（DOM 兼容直接置 .checked
    // 的老调用方/测试），不再只认当前可见的 DOM —— 否则重绘后跨厂商勾选全丢。
    const picked = [...new Set([
      ...checked,
      ...[...overlay.querySelectorAll('.ma-check:checked')].map((el) => el.value)
    ])];
    const newModels = picked.filter((m) => !existingIds.has(m));
    if (!newModels.length) {
      closeModelModal(overlay);
      return;
    }
    try {
      const body = existingProvider
        ? { providerId: existingProvider.id, models: newModels.map((m) => ({ id: m, name: m })) }
        : { baseUrl, apiKey, models: newModels.map((m) => ({ id: m, name: m })) };
      const endpoint = existingProvider ? '/api/providers/models' : '/api/providers';
      await api(endpoint, { method: 'POST', body: JSON.stringify(body) });
      // 同 openProviderAddModal：先显式刷新 providers，再渲染/自动选模型
      await refreshProvidersState();
      closeModelModal(overlay);
      checked.clear();   // 2026-11-25（bug #7）：加入成功后清掉勾选记录
      // 2026-09-19（M9 清理）：旧 #provider-action-hint 元素已随改版消失；写不存在的
      // 元素会在 catch 里二次抛错（未处理 rejection）。改写存活的 #provider-hint。
      setHintText('#provider-hint', `已加入 ${newModels.length} 个模型。`);
      await loadSettings();
      // 2026-12-04（C4）：加入成功的反馈原来只写设置页的 #provider-hint —— 此时
      //   「模型与密钥」弹窗还开着，那行字被遮在背后，弹窗里也仍显示旧模型，
      //   用户会以为"加了没生效"并重复添加。有弹窗时就地回写它自己的字段，
      //   并用 toast 把结果送到最上层；回填成功就不再弹第三层「选择模型」。
      const hit = (state.providers || []).find((p) => Array.isArray(p.models) && p.models.includes(newModels[0]));
      const mcPick = document.querySelector('#mc-model-pick');
      const mcPicked = document.querySelector('#mc-picked');
      let filled = false;
      if (hit && mcPick && mcPicked) {
        mcPick.value = (hit.modelNames || {})[newModels[0]] || newModels[0];
        mcPicked.value = `${hit.id}|||${newModels[0]}`;
        const mcBase = document.querySelector('#mc-baseurl');
        if (mcBase) mcBase.value = hit.baseURL || '';
        filled = true;
      }
      try {
        window.qaToast?.(filled
          ? `已加入 ${newModels.length} 个模型，并选用「${mcPick.value}」—— 点保存后生效`
          : `已加入 ${newModels.length} 个模型`);
      } catch { /* toast 不可用不影响主流程 */ }
      // 2026-10-18：补拉模型之后同样把"选主模型"这步收掉（单模型自动选定 /
      // 多模型弹选择器）—— "先建提供商、后拉模型"是新手最常见的路径。
      // 已就地回填时不重复弹选择器（C4）。
      if (!filled) await autoPickMainModelIfNeeded();
    } catch (e) {
      setHintText('#provider-hint', `加入失败：${e.message}`);
      closeModelModal(overlay);
    }
  });
}

/** 删除模型：左提供商 / 右模型（带删除按钮），暗红色调。 */
/**
 * 「模型管理」模态框（2026-09-18 改版）：左右两列。
 * 左列 = 提供商列表 + 添加提供商 / 删除提供商按钮；
 * 右列 = 选中提供商的 baseURL、API Key（掩码）、模型列表（ID + 显示名）、
 *        拉取模型列表 / 删除模型按钮。
 * 替代了页面上原来的「删除模型 / 提供商」按钮和「手动添加提供商」整块表单。
 */
function openModelManageModal() {
  const overlay = modelModalShell({
    head: '管理服务商',
    body: `
      <div class="model-modal-left" id="mg-left"></div>
      <div class="model-modal-right" id="mg-right"></div>`,
    foot: `<button class="btn" id="mg-close">关闭</button>`
  });
  const left = overlay.querySelector('#mg-left');
  const right = overlay.querySelector('#mg-right');
  const cfgProvider = String(state.config?.api?.provider || '');
  let activePid = cfgProvider || (state.providers || [])[0]?.id || '';

  function renderLeft() {
    const providers = state.providers || [];
    // 选中项兜底：openModelManageModal 只在**打开那一刻**算过一次 activePid，
    // 之后添加/删除提供商都不会重算。于是"空目录打开 → 添加提供商"这条路
    // 走到这里 activePid 仍是 ''，renderRight 拿不到 provider →
    // 右列只显示"左侧选中一个提供商后…"，连「拉取模型列表」按钮都不出现。
    // 这里每次渲染都重新对齐：activePid 失效（被删/为空）就回退到第一个。
    if (!providers.some((p) => p.id === activePid)) {
      activePid = (cfgProvider && providers.some((p) => p.id === cfgProvider))
        ? cfgProvider
        : (providers[0]?.id || '');
    }
    left.innerHTML = `
      <div style="padding:6px 0 8px;display:flex;gap:6px;flex-wrap:wrap">
        <button class="btn btn-small" id="mg-add-prov">＋ 添加提供商</button>
        <button class="btn btn-small btn-danger" id="mg-del-prov">删除提供商</button>
      </div>
      ${providers.map((p) => `
        <div class="mm-prov ${p.id === activePid ? 'active' : ''}" data-pid="${esc(p.id)}">
          ${esc(p.displayName || p.id)}${p.id === cfgProvider ? ' <span class="muted" style="font-size:11px">（当前）</span>' : ''}
        </div>`).join('') || '<div class="muted" style="padding:10px;font-size:12px">还没有提供商。<br />点上方「＋ 添加提供商」，只填 Base URL + API Key 也行 —— 添加后就能「拉取模型列表」。</div>'}`;
    left.querySelectorAll('.mm-prov').forEach((el) => {
      el.addEventListener('click', () => { activePid = el.dataset.pid; renderLeft(); renderRight(); });
    });
    // 添加提供商：弹子模态框（Base URL + Key → 拉取/勾选模型 → POST /api/providers）
    left.querySelector('#mg-add-prov').addEventListener('click', () => {
      openProviderAddModal(() => { renderLeft(); renderRight(); });
    });
    // 删除提供商：删当前选中的那个（confirm 在右列的删除按钮上做过了，这里再拦一道）
    left.querySelector('#mg-del-prov').addEventListener('click', async () => {
      const p = (state.providers || []).find((x) => x.id === activePid);
      if (!p) { qaAlert('请先在列表里选中一个提供商。'); return; }
      const modelCount = (p.models || []).length;
      // ⚠️（2026-10-10 r86 修 P2）破坏性 → danger:true
      if (!await qaConfirm({
        danger: true,
        confirmText: '删除提供商',
        message: `确定删除整个提供商「${p.displayName || p.id}」？\n\n将一并删除它的 API Key 与 ${modelCount} 个模型。此操作不可撤销。`
      })) return;
      try {
        await api('/api/providers', { method: 'DELETE', body: JSON.stringify({ providerId: p.id }) });
        // 删的是当前主提供商 → 后端会清空选中模型，刷新设置页提示重新选
        activePid = cfgProvider === p.id ? '' : activePid;
        // ⚠️ 同上：必须先拉 providers，否则左列还列着刚删掉的那一项。
        await refreshProvidersState();
        await loadSettings();
        renderLeft();
        renderRight();
      } catch (err) {
        qaAlert(`删除提供商失败：${err.message}`);
      }
    });
  }

  function renderRight() {
    const p = (state.providers || []).find((x) => x.id === activePid);
    if (!p) { right.innerHTML = '<div class="muted" style="padding:12px;font-size:12px">左侧选中一个提供商后，这里显示它的端点、密钥与模型。</div>'; return; }
    const names = p.modelNames || {};
    right.innerHTML = `
      <div class="field"><label>Base URL</label>
        <input type="text" id="mg-baseurl" value="${esc(p.baseURL || '')}" readonly style="width:100%" /></div>
      <div class="field"><label>API 协议</label>
        <div style="display:flex;gap:8px">
          <select id="mg-protocol" style="flex:1">${qaProtocolSelectHtml(p.apiProtocol || 'openai')}</select>
          <!-- 2026-12-04（第二批 A6）：下拉 change 已自动保存，这颗按钮只做"确认当前值"。
               原名「保存」让人以为下拉改完还没存、必须再点一次；改名并写清幂等语义。 -->
          <button class="btn btn-small" id="mg-protocol-save" type="button" title="确认当前协议值（下拉一改就已自动保存，此按钮可重复点，不会有任何副作用）">确认协议</button>
          <span id="mg-protocol-state" style="font-size:11px;align-self:center;white-space:nowrap"></span>
        </div>
        <div class="hint" style="margin-top:4px">默认 OpenAI (Chat Completions)。多数中转站无需改动；直连 Claude / Gemini 官方端点才需要换。拉取模型与连通性测试都会按此协议走。</div></div>
      <div class="field"><label>API Key</label>
        <div style="display:flex;gap:8px">
          <input type="password" id="mg-apikey" value="" readonly placeholder="${p.hasKey ? '已保存（点击显示查看）' : '（未保存）'}" style="flex:1" />
          <button class="btn btn-small" id="mg-apikey-toggle" type="button">显示</button>
          <button class="btn btn-small btn-danger" id="mg-apikey-clear" type="button" title="清除已保存的 API Key">清除密钥</button>
        </div></div>
      <div class="field"><label>模型（${(p.models || []).length} 个）</label>
        <div style="display:flex;gap:6px;margin-bottom:6px">
          <button class="btn btn-small" id="mg-fetch-models">拉取模型列表</button>
          <button class="btn btn-small btn-danger" id="mg-del-model">删除模型</button>
        </div>
        <div style="max-height:220px;overflow-y:auto;border:1px solid var(--border);border-radius:8px">
          ${(p.models || []).map((m) => `
            <label class="mm-model" style="cursor:pointer">
              <input type="radio" name="mg-model" value="${esc(m)}" />
              <span style="flex:1">${esc(names[m] || m)}</span>
              ${(names[m] || m) !== m ? `<span class="muted" style="font-size:11px">${esc(m)}</span>` : ''}
            </label>`).join('') || '<div class="muted" style="padding:10px">该提供商下没有模型，点「拉取模型列表」。</div>'}
        </div></div>`;

    // Key 显示/隐藏：走 /api/providers/key 取明文（与主页面同款）
    right.querySelector('#mg-apikey-toggle').addEventListener('click', async () => {
      const input = right.querySelector('#mg-apikey');
      const btn = right.querySelector('#mg-apikey-toggle');
      const show = input.type === 'password';
      try {
        const r = await api(`/api/providers/key?providerId=${encodeURIComponent(p.id)}`);
        if (show) {
          input.type = 'text';
          input.value = String(r.apiKey || '');
          input.placeholder = r.apiKey ? '已保存（点击显示查看）' : '（无）';
          btn.textContent = '隐藏';
        } else {
          input.type = 'password';
          input.value = '';
          input.placeholder = p.hasKey ? '已保存（点击显示查看）' : '（未保存）';
          btn.textContent = '显示';
        }
      } catch (e) {
        qaAlert(`读取密钥失败：${e.message}`);
      }
    });
    // Key 清除
    right.querySelector('#mg-apikey-clear').addEventListener('click', async () => {
      if (!p.hasKey) return;
      // ⚠️（2026-10-10 r86 修 P2）清除凭据 → danger:true
      if (!await qaConfirm({
        danger: true,
        confirmText: '清除 Key',
        message: `确定清除「${p.displayName || p.id}」的 API Key？`
      })) return;
      try {
        await api('/api/providers/set-key', { method: 'POST', body: JSON.stringify({ providerId: p.id, apiKey: '' }) });
        // ⚠️ 同协议保存那个坑：loadSettings() 不等 providers，不先拉一次就会拿旧
        //    hasKey 重画右列（"清除了但还显示 ******"）。
        await refreshProvidersState();
        await loadSettings();
        renderLeft();
        renderRight();
      } catch (e) {
        qaAlert(`清除失败：${e.message}`);
      }
    });
    /* ── 保存协议修改 ────────────────────────────────────────────────
       ⚠️ 2026-10-20 修「选了协议、点了保存，又变回原来的」（多人反馈）：
          **保存一直是成功的** —— 用隔离数据目录直接把 5 种协议逐个存过一遍，
          配置里 apiProtocol 确实写进去了（verify-protocol-save.mjs 22/22）。
          问题出在旧代码保存后这一句 `await loadSettings(); renderRight();`：
          `loadSettings()` 把 providers 塞在**慢路径** Promise.all 里，压根不等
          （见 05-memory-settings.js 的函数头注释：config 单独先行，其余接口慢到无所谓），
          所以它 resolve 时 `state.providers` 还是旧的，`renderRight()` 于是把下拉框
          画回旧协议 —— 用户看到的就是"选了、保存了、又变回去了"，自然判定没保存上。
          「添加提供商」那条路 2026-10-18 已经踩过同一个坑并加了 refreshProvidersState
          （见那段注释），这里当时漏了。

          现在的做法：
            · 保存前先记下想要的值；保存后**显式**拉一次 providers（不等慢路径）；
            · 正常情况下界面本来就是用户选中的那个值，**不再重画右列**
              （重画是旧 bug 的触发点，能省则省）；
            · 只有后端回读跟我们想要的不一致（归一化回落等罕见情况）才重画，
              让界面与事实对齐；
            · 给一句「已保存 ✓」的即时反馈 —— 旧代码保存成功是**完全静默**的，
              这也是"感觉没保存"的一半原因。
          · 另外：改下拉即保存（change）+ 保留「保存」按钮（同一个提交函数，
            幂等）。用户选完直接关窗口也不会丢，不必猜"还要再点一次按钮吗"。 */
    const protocolSaveBtn = right.querySelector('#mg-protocol-save');
    const protocolSel = right.querySelector('#mg-protocol');
    let protocolBusy = false;
    // 2026-12-04（第二批 A6）：保存状态改为**持久显示**直到下次修改 —— 原实现
    // 2.6 秒后清空，用户关掉弹窗再回来无从确认"我那次修改到底存没存"。
    // 只在"已是当前值"这种中性提示上保留短时显示（那是点确认按钮的即时回执）。
    const paintTip = (text, color, persistent = false) => {
      const tip = right.querySelector('#mg-protocol-state');
      if (!tip) return;
      tip.textContent = text;
      tip.style.color = color;
      clearTimeout(right.__protocolTipTimer);
      if (text && !persistent) {
        right.__protocolTipTimer = setTimeout(() => {
          const t = right.querySelector('#mg-protocol-state');
          if (t) t.textContent = '';
        }, 2600);
      }
    };
    async function commitProtocol() {
      if (protocolBusy) return;
      const want = protocolSel.value;
      const saved = (state.providers || []).find((x) => x.id === p.id)?.apiProtocol || 'openai';
      if (want === saved) { paintTip('已是当前值', 'var(--muted)'); return; }
      protocolBusy = true;
      // 加载态走 qaBtnBusy（只加 spinner，不换文案）：这颗按钮紧挨着「接口协议」
      // 下拉框，旧写法把它撑成「保存中…」会让同行控件横向跳一下。
      qaBtnBusy(protocolSaveBtn, true);
      let done = false;
      try {
        await api('/api/providers/protocol', {
          method: 'POST',
          body: JSON.stringify({ providerId: p.id, apiProtocol: want })
        });
        await refreshProvidersState();          // ← 关键：把真实值拉回来再判断
        const now = (state.providers || []).find((x) => x.id === p.id)?.apiProtocol || 'openai';
        if (now !== want) {
          // 后端没按我们给的值存（归一化/回落）→ 重画，让界面显示事实
          renderLeft();
          renderRight();
          paintTip(`已保存为 ${now}`, 'var(--muted)', true);
        } else {
          paintTip('已保存 ✓', 'var(--green)', true);
        }
        done = true;
        // state.config 里的 providers 也顺手对齐（后台，不挡这次交互）
        loadSettings();
      } catch (e) {
        paintTip('保存失败', 'var(--red, #e5484d)', true);
        qaAlert(`保存协议失败：${e.message}`);
      } finally {
        protocolBusy = false;
        // 没被 renderRight 换掉才需要复位（换掉了就是另一个新按钮，别去动旧节点）
        if (protocolSaveBtn.isConnected) qaBtnBusy(protocolSaveBtn, false);
      }
      // 保存期间用户又改了下拉 → 再提交一次，否则界面显示的和存下来的不一致
      if (done && protocolSel.isConnected && protocolSel.value !== want) commitProtocol();
    }
    protocolSaveBtn.addEventListener('click', commitProtocol);
    protocolSel.addEventListener('change', () => { commitProtocol(); });
    // 拉取模型：从该提供商的端点拉（Key 用后端保存的）
    right.querySelector('#mg-fetch-models').addEventListener('click', async () => {
      const btn = right.querySelector('#mg-fetch-models');
      // 只加 spinner，不改文案（换字会让同行控件横向跳动）
      qaBtnBusy(btn, true);
      try {
        const r = await api('/api/providers/fetch-models', {
          timeoutMs: 20000,   // 模型端点挂起时不能让按钮永久转圈（R13 P2）
          method: 'POST',
          body: JSON.stringify({ baseUrl: p.baseURL, providerId: p.id, apiProtocol: right.querySelector('#mg-protocol').value })
        });
        // 复用勾选加入弹窗（把新模型并进该提供商）
        openModelAddModal(p.baseURL, '', r.models || [], p.id);
      } catch (e) {
        qaAlert(`拉取失败：${e.message}`);
      } finally {
        qaBtnBusy(btn, false);
      }
    });
    // 删除模型：删当前选中的单选模型
    right.querySelector('#mg-del-model').addEventListener('click', async () => {
      const picked = right.querySelector('input[name="mg-model"]:checked');
      if (!picked) { qaAlert('请先在列表里选中一个要删除的模型。'); return; }
      const model = picked.value;
      // ⚠️（2026-10-10 r86 修 P2）删除模型 → danger:true
      if (!await qaConfirm({
        danger: true,
        confirmText: '删除模型',
        message: `确定从「${p.displayName || p.id}」删除模型 ${model}？`
      })) return;
      try {
        await api('/api/providers/models', {
          method: 'DELETE',
          body: JSON.stringify({ providerId: p.id, modelId: model })
        });
        // ⚠️ 同协议保存：loadSettings() 不等 providers，不先拉一次的话右列还列着
        //    刚删掉的那个模型，用户再点一次删除反而报"模型不存在"。
        await refreshProvidersState();
        await loadSettings();
        renderLeft();
        renderRight();
      } catch (e) {
        qaAlert(`删除失败：${e.message}`);
      }
    });
  }

  renderLeft();
  renderRight();
  // 2026-10-18：静默刷新一次 providers —— 用户可能在别处刚添加过、state 还没跟上
  //（loadSettings 的慢路径不保证时序），否则会出现"明明有提供商，打开却显示还没有"。
  // 刷新到位后原地重绘；弹窗已关则跳过。
  refreshProvidersState().then(() => {
    if (!overlay.isConnected) return;
    renderLeft();
    renderRight();
  }).catch(() => { /* 内部已兜底；这里只保证链上异常不会变成 unhandledRejection */ });
  // 2026-12-04（C7）：关闭后的收尾统一挂到 __onClose —— 原来只绑在「关闭」按钮上，
  //   ×/Esc/点遮罩三条路径（都汇合到 closeModelModal）会静默跳过，留下"目录里有模型
  //   但主模型为空"的半成品；而「关闭」那条又会弹出第三层「选择模型」。
  //   现在四条路径执行同一套兜底，且 allowPicker:false 保证不再新开弹窗。
  overlay.__onClose = () => {
    autoPickMainModelIfNeeded({ allowPicker: false }).catch(() => { /* 兜底失败不打扰用户 */ });
  };
  overlay.querySelector('#mg-close').addEventListener('click', () => {
    closeModelModal(overlay);
  });
}

/**
 * 新手引导「测试并保存」（2026-10-23 萌新化 P1）。
 *
 * 背景：未配置模型时，旧路径要把「模型与密钥 →（空目录 confirm）→ 管理服务商 →
 * 添加提供商 → 拉取 → 勾选 → 添加 →（有时还要再选一次主模型）」走一遍，5 个入口
 * 概念、3 个弹窗。这个函数把整条路压成**两个输入框 + 一次点击**：
 *
 *   ① fetch-models（带明文 Key，不需要提供商先存在）
 *   ② POST /api/providers 建/更新提供商（勾选全部拉到的模型）
 *   ③ 自动选第一个模型 POST /api/config（provider/model/baseUrl 三件套）
 *   ④ test-chat 试一次连通，结果如实显示
 *
 * 失败不赌气：拉不到列表时保留输入、给出人话原因，并高亮「我有多家服务商 /
 * 手动添加」按钮——openProviderAddModal 支持手填模型 id，覆盖不支持
 * /models 列表的端点。
 */
async function runFirstTimeGuide() {
  const btn = $('#fg-start');
  const out = $('#fg-result');
  const manualBtn = $('#open-model-manage-btn');
  const baseUrl = ($('#fg-baseurl')?.value || '').trim();
  const apiKey = ($('#fg-apikey')?.value || '').trim();
  const say = (t) => { if (out) out.textContent = t; };
  const highlightManual = () => {
    if (!manualBtn) return;
    manualBtn.style.boxShadow = '0 0 0 3px var(--accent)';
    setTimeout(() => { manualBtn.style.boxShadow = ''; }, 2500);
  };
  if (!baseUrl) { qaFieldError($('#fg-baseurl'), '请先填写「接口地址（Base URL）」—— 服务商给你的网址，例如 https://api.deepseek.com/v1'); return; }
  if (!apiKey) { qaFieldError($('#fg-apikey'), '请先填写「密钥（API Key）」—— 在服务商网站的密钥管理页创建，sk- 开头的那一串'); return; }
  if (!btn) return;
  btn.disabled = true;
  btn.textContent = '正在连接…';
  try {
    say('① 正在向服务商拉取可用模型列表…');
    const fr = await api('/api/providers/fetch-models', {
      timeoutMs: 20000,   // 模型端点挂起时不能让按钮永久转圈（R13 P2）
      method: 'POST',
      body: JSON.stringify({ baseUrl, apiKey, apiProtocol: 'openai' })
    });
    const models = (fr.models || []).map((m) => ({ id: String(m.id ?? m), name: String(m.name ?? m.id ?? m) }));
    if (!models.length) {
      say('✗ 服务商没有返回任何模型。请确认接口地址和密钥无误；若你用的是不支持模型列表的端点，点右侧「我有多家服务商 / 手动添加」手填模型 id。');
      highlightManual();
      return;
    }
    say(`② 拉取到 ${models.length} 个模型，正在保存…`);
    // 建/更新提供商：全带（新人不需要理解"勾选"），Key 随 providers 一并落盘
    const up = await api('/api/providers', {
      method: 'POST',
      body: JSON.stringify({ baseUrl, apiKey, models, apiProtocol: 'openai' })
    });
    const pid = up.provider?.id || '';
    // 慢路径时序坑（见 refreshProvidersState）：loadSettings 不保证 providers 已更新
    await refreshProvidersState();
    // 自动选第一个：达到"一次点击全自动"；想换随时进「模型与密钥」
    const chosen = models[0];
    await api('/api/config', {
      method: 'POST',
      body: JSON.stringify({ api: { provider: pid, model: chosen.id, baseUrl } })
    });
    say(`③ 已保存，正在试聊一次（${chosen.name || chosen.id}）…`);
    try {
      const tr = await api('/api/providers/test-chat', {
        timeoutMs: 20000,   // 模型端点挂起时不能让按钮永久转圈（R13 P2）
        method: 'POST',
        body: JSON.stringify({ baseUrl, apiKey, model: chosen.id, apiProtocol: 'openai' })
      });
      const res = tr.result || {};
      // 写 state 而不是直接塞 DOM：loadSettings 的慢路径还会再渲染一次
      // （渲染函数读 state.__modelTestNote，换模型后按 model 比对自动失效）
      state.__modelTestNote = res.ok
        ? { ok: true, model: chosen.id, text: `✓ 已连接：${chosen.name || chosen.id} · 测试通过（${res.latencyMs}ms）。不合适？点「⚙ 模型与密钥」更换。` }
        : { ok: false, model: chosen.id, text: `已保存 ${chosen.name || chosen.id}，但测试没通过：${res.note || '未知错误'}。密钥或地址可能不对，点「⚙ 模型与密钥」检查。` };
    } catch (e) {
      state.__modelTestNote = { ok: false, model: chosen.id, text: `已保存 ${chosen.name || chosen.id}（连通性测试没跑起来：${e.message}）。` };
    }
    await loadSettings();
  } catch (e) {
    say(`✗ ${e.message || '连接失败'}。请检查接口地址和密钥；确认无误仍不行，点右侧「我有多家服务商 / 手动添加」手填模型 id。`);
    highlightManual();
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '测试并保存'; }
  }
}

/** 模型管理里的「添加提供商」子模态框：Base URL + Key → 拉取勾选模型 → 添加。 */
function openProviderAddModal(onDone) {
  const overlay = modelModalShell({
    head: '添加提供商',
    closeOnBackdrop: false,   // 编辑型：点外部不关闭，防误触丢内容
    body: `
      <div class="field"><label>API 协议</label>
        <select id="pa-protocol" style="width:100%">${qaProtocolSelectHtml('openai')}</select>
        <div class="hint" style="margin-top:4px">默认 OpenAI (Chat Completions)，多数中转站对各家模型都提供该兼容协议。此项不总与模型相关联——直连 Claude / Gemini 官方端点时才需要选对应协议，选中会自动填官方地址。Mistral 官方 API 本身就是 OpenAI 兼容格式。</div></div>
      <div class="field"><label for="pa-baseurl">Base URL（必填）</label>
        <div style="display:flex;gap:8px">
          <input type="text" id="pa-baseurl" required aria-required="true" placeholder="例如 https://api.deepseek.com/v1" style="flex:1" />
          <button class="btn btn-small" id="pa-fetch" type="button" title="用本弹窗里填的 Base URL + API Key 从端点拉取可用模型列表，勾选后随「添加」一并保存（无需先建提供商）">⟳ 拉取模型</button>
        </div></div>
      <div class="field"><label for="pa-apikey">API Key（必填）</label>
        <input type="password" id="pa-apikey" required aria-required="true" placeholder="sk-..." autocomplete="new-password" style="width:100%" /></div>
      <div class="field"><label>模型 id（可先留空；填好上方两项后点「⟳ 拉取模型」自动勾选）</label>
        <div id="pa-fetched-box"></div>
        <div id="pa-model-rows"></div>
        <button class="btn btn-small" id="pa-add-row" style="margin-top:6px">＋ 添加一行</button></div>`,
    foot: `<button class="btn" id="pa-cancel">取消</button>
           <button class="btn btn-primary" id="pa-confirm">添加</button>`
  });
  let rows = [{ id: '', name: '' }];
  // R39：「拉取模型」搬进本弹窗 —— 新用户填完 Base URL + Key 就能原地拉列表勾选，
  // 不必"先建提供商 → 去模型管理 → 再拉取"绕一圈（R37 的按钮只覆盖了已存在的提供商）。
  let fetched = []; // [{ id, name, checked }]
  const fetchedBox = overlay.querySelector('#pa-fetched-box');
  function renderFetched() {
    if (!fetched.length) { fetchedBox.innerHTML = ''; return; }
    fetchedBox.innerHTML = `
      <div style="border:1px solid var(--border);border-radius:8px;padding:6px 8px;margin-bottom:8px;max-height:180px;overflow:auto">
        <div class="muted" style="font-size:12px;margin-bottom:4px">拉取到 ${fetched.length} 个模型（勾选要添加的，也可与手填行并用）：</div>
        ${fetched.map((m, i) => `
          <label style="display:flex;gap:6px;align-items:center;padding:2px 0;font-size:12px;cursor:pointer">
            <input type="checkbox" class="pa-ck" data-i="${i}" ${m.checked ? 'checked' : ''} />
            <span>${esc(m.id)}</span>${m.name && m.name !== m.id ? `<span class="muted">${esc(m.name)}</span>` : ''}
          </label>`).join('')}
        <button class="btn btn-small" id="pa-fetch-toggle" type="button" style="margin-top:4px">全选 / 全不选</button>
      </div>`;
    fetchedBox.querySelectorAll('.pa-ck').forEach((el) => el.addEventListener('change', () => { fetched[Number(el.dataset.i)].checked = el.checked; }));
    fetchedBox.querySelector('#pa-fetch-toggle').addEventListener('click', () => {
      const allOn = fetched.every((m) => m.checked);
      fetched.forEach((m) => { m.checked = !allOn; });
      renderFetched();
    });
  }
  // 选协议时 Base URL 还空着 → 自动填官方默认端点（Anthropic / Gemini 官方地址长、手写易错）
  overlay.querySelector('#pa-protocol').addEventListener('change', () => {
    const proto = overlay.querySelector('#pa-protocol').value;
    const baseInput = overlay.querySelector('#pa-baseurl');
    if (!baseInput.value.trim() && QA_PROTOCOL_DEFAULT_BASES[proto]) {
      baseInput.value = QA_PROTOCOL_DEFAULT_BASES[proto];
    }
  });
  overlay.querySelector('#pa-fetch').addEventListener('click', async () => {
    const btn = overlay.querySelector('#pa-fetch');
    const baseUrl = overlay.querySelector('#pa-baseurl').value.trim();
    const apiKey = overlay.querySelector('#pa-apikey').value.trim();
    const apiProtocol = overlay.querySelector('#pa-protocol').value;
    if (!baseUrl) { qaFieldError(overlay.querySelector('#pa-baseurl'), '请先填写 Base URL，例如 https://api.deepseek.com/v1，再拉取模型列表'); return; }
    if (!apiKey) { qaAlert('请先填写 API Key（拉取模型列表需要密钥鉴权）'); return; }
    // 只加 spinner，不改文案（换字会让同一行的输入框/按钮横向跳动）
    qaBtnBusy(btn, true);
    try {
      // Key 口径：本弹窗是"新建"场景、提供商还不存在 → 显式带明文 Key
      // （后端 fetch-models 的 Key 解析顺序就是 显式明文 > providerId 已存 > 顶层）。
      const r = await api('/api/providers/fetch-models', {
        timeoutMs: 20000,   // 模型端点挂起时不能让按钮永久转圈（R13 P2）
        method: 'POST',
        body: JSON.stringify({ baseUrl, apiKey, apiProtocol })
      });
      if (!(r.models || []).length) {
        qaAlert('端点没有返回任何模型。\n请检查 Base URL / API Key 是否正确。');
        return;
      }
      fetched = (r.models || []).map((m) => ({ id: String(m.id || m), name: String(m.name || m.id || m), checked: true }));
      renderFetched();
    } catch (e) {
      qaAlert(`拉取失败：${e.message}`);
    } finally {
      qaBtnBusy(btn, false);
    }
  });
  const rowsBox = overlay.querySelector('#pa-model-rows');
  function renderRows() {
    rowsBox.innerHTML = `
      <table class="model-rows-table">
        ${rows.map((row, i) => `
          <tr>
            <td><input type="text" class="pa-mr-id" data-i="${i}" placeholder="如 glm-5.3-flash" value="${esc(row.id)}" /></td>
            <td><input type="text" class="pa-mr-name" data-i="${i}" placeholder="显示名（可选）" value="${esc(row.name)}" /></td>
            <td style="width:56px;text-align:right"><button class="btn btn-small btn-danger pa-mr-del" data-i="${i}" ${rows.length <= 1 ? 'disabled' : ''}>删除</button></td>
          </tr>`).join('')}
      </table>`;
    rowsBox.querySelectorAll('.pa-mr-id').forEach((el) => el.addEventListener('input', () => { rows[Number(el.dataset.i)].id = el.value; }));
    rowsBox.querySelectorAll('.pa-mr-name').forEach((el) => el.addEventListener('input', () => { rows[Number(el.dataset.i)].name = el.value; }));
    rowsBox.querySelectorAll('.pa-mr-del').forEach((el) => el.addEventListener('click', () => {
      if (rows.length <= 1) return;
      rows.splice(Number(el.dataset.i), 1);
      renderRows();
    }));
  }
  renderRows();
  overlay.querySelector('#pa-add-row').addEventListener('click', () => { rows.push({ id: '', name: '' }); renderRows(); });
  // 2026-12-04（第二批 A5）：同上，统一走脏数据守卫
  overlay.querySelector('#pa-cancel').addEventListener('click', () => overlay.__requestClose());
  overlay.querySelector('#pa-confirm').addEventListener('click', async (ev) => {
    // ── 防连点（2026-11-16 审查修复）──
    // 这条异步链是 POST /api/providers → refreshProvidersState → loadSettings →
    // onDone → autoPickMainModelIfNeeded，全程几百毫秒；期间按钮一点不可见变化，
    // 用户"点一下没反应"就再点一下 → **创建出两条重复 provider**。
    // 此前唯一的防线是 07-settings-events.js 里那个 400ms 全局点击守卫，但它装在
    // bindSettingsEvents() 里、只有 renderSettings() 才会调 —— 启动固定进会话页，
    // 用户从自检 / 连接页直接打开本弹窗时那道守卫根本不存在。
    // 现在本按钮自己负责：立刻 qaBtnBusy(btn,true)（spinner + .is-loading + disabled），finally 复位。
    const btn = ev?.currentTarget || overlay.querySelector('#pa-confirm');
    if (btn && btn.disabled) return;          // 双保险：disabled 前的极短窗口
    qaBtnBusy(btn, true);                     // 统一走项目加载态契约（与「拉取模型」按钮一致，可见 spinner）
    const baseUrl = overlay.querySelector('#pa-baseurl').value.trim();
    const apiKey = overlay.querySelector('#pa-apikey').value.trim();
    const apiProtocol = overlay.querySelector('#pa-protocol').value;
    // 勾选的拉取模型在前、手填行在后，按 id 去重（重复手填同一 id 不产生两份）
    const seen = new Set();
    const models = [
      ...fetched.filter((m) => m.checked).map((m) => ({ id: m.id, name: m.name || m.id })),
      ...rows.map((r) => ({ id: r.id.trim(), name: (r.name || r.id).trim() })).filter((m) => m.id)
    ].filter((m) => !seen.has(m.id) && seen.add(m.id));
    if (!baseUrl) { qaBtnBusy(btn, false); qaFieldError(overlay.querySelector('#pa-baseurl'), '请填写 Base URL，例如 https://api.deepseek.com/v1'); return; }
    if (!apiKey) { qaBtnBusy(btn, false); qaFieldError(overlay.querySelector('#pa-apikey'), '请填写 API Key（提供商必须带密钥才能测试连通性）'); return; }
    // ⚠️ 这里曾经强制要求至少填一个模型 id，与上面标签写的「可先留空」自相矛盾，
    //    更致命的是它构成了死循环：「拉取模型列表」按钮只在**已存在的提供商**里，
    //    于是新用户没有模型 id 就建不了提供商 → 永远点不到拉取按钮。
    //    后端 upsertProvider 的 models 默认就是 []，允许空目录没有任何问题 ——
    //    改为放行，并在添加成功后直接把用户送到「拉取模型列表」。
    try {
      await api('/api/providers', { method: 'POST', body: JSON.stringify({ baseUrl, apiKey, models, apiProtocol }) });
      // 先显式刷新 providers：loadSettings 的慢路径不保证时序，不刷新的话
      // 下面的 onDone（左栏渲染）和自动选模型都会读到旧空数组（见 refreshProvidersState）。
      await refreshProvidersState();
      closeModelModal(overlay);
      // ⚠️ 必须**先等 loadSettings 完成**再回调 onDone：onDone 是模型管理的
      //    renderLeft/renderRight，它们读的是 state.providers。旧写法把
      //    loadSettings() 放在 onDone() 之后（且都没 await），回调渲染时
      //    state.providers 还是空数组 —— 表现为"添加成功了，但左列看不到它、
      //    右列也没有「拉取模型列表」按钮"，用户以为没添加成功。
      await loadSettings();
      if (onDone) onDone();
      // 一个模型都没带（既没勾拉取的、也没手填）才送去「模型管理」补拉；
      // 现在拉取入口就在本弹窗里，多数添加会直接带着勾选的模型落地。
      if (!models.length) { scheduleOpenModelManage(); return; }
      // 2026-10-18：把"还要再选一次主模型"这一步收掉 —— 单个模型直接选定，
      // 多个模型弹选择器（见 autoPickMainModelIfNeeded 的注释）。
      await autoPickMainModelIfNeeded();
    } catch (e) {
      qaAlert(`添加失败：${e.message}`);
    } finally {
      // 成功路径上 overlay 已被 closeModelModal 移除，此时 btn 已离线 ——
      // 复位只为"失败 / 校验失败 / 中途抛错"这几种还留在屏幕上的情况。
      qaBtnBusy(btn, false);
    }
  });
}

// ── 白名单可视化选择器 ──
// 防止「选择群 / 选择好友」连点：重入时直接返回，避免一次点击叠出两个选择器。
let whitelistPickerBusy = false;
async function openWhitelistPicker(kind) {
  if (whitelistPickerBusy || document.querySelector('.pick-modal')) return;
  whitelistPickerBusy = true;
  try {
    return await openWhitelistPickerInner(kind);
  } catch (e) {
    // 2026-11-28 修（P3）：弹窗已 append 后抛错会留下一个关不掉的遮罩，
    //   而下一行 `document.querySelector('.pick-modal')` 会永久挡住再次打开。
    //   兜底把半成品选择器移除，至少用户还能重试。
    try {
      document.querySelectorAll('.modal-overlay').forEach((ov) => {
        if (ov.querySelector('.pick-modal')) ov.remove();
      });
    } catch { /* ignore */ }
    qaAlert(`选择器打开失败：${e?.message || e}`);
  } finally {
    whitelistPickerBusy = false;
  }
}

async function openWhitelistPickerInner(kind) {
  const isGroups = kind === 'groups';
  // ⚠️ 2026-10-21（修用户报的 `Cannot set properties of null (setting 'textContent')`
  //    @ 08-modals.js:2027:35，栈顶是 HTMLButtonElement 的点击回调）：
  //    结果条 #pick-result 与目标输入框 #cfg-allowgroups / #cfg-allowprivate 都
  //    **只存在于白名单分区的 HTML 里**（renderSettings 只重建
  //    state.settingsSection 那一段）。弹窗开着的时候，只要发生一次整页重建
  //    （切分区 / 自动保存返回后的补渲染 / loadSettings 回来重绘），这两个节点
  //    就从 DOM 里消失了。旧代码在点「确定」时才用 $('#pick-result') 现查现写，
  //    查到 null 直接抛 TypeError；异常又被 error-boot 的全局兜底接走，于是
  //    用户看到的就是「点了确定毫无反应，群里也没加上」，控制台同一条报错反复刷。
  //    现在：① 状态提示一律走 setHintText（查不到就跳过，绝不抛）；
  //         ② 目标输入框在点击那一刻重新判活，写不进去就明确告诉用户，不静默吞。
  const allowSel = isGroups ? '#cfg-allowgroups' : '#cfg-allowprivate';
  const setResult = (text) => setHintText('#pick-result', text);
  setResult('拉取中…');
  let list;
  try {
    const data = await api(`/api/onebot/${kind}`);
    list = isGroups ? data.groups : data.friends;
  } catch (e) {
    setResult(`拉取失败：${e.message}（OneBot 未连接？）`);
    return;
  }
  if (!list?.length) {
    setResult(isGroups ? '没拉到群列表（检查 SnowLuma）' : '没拉到好友列表');
    return;
  }
  const inputEl = $(allowSel);
  // 输入框都不在（用户已经切走了）→ 弹窗没有意义，说清楚，别再白拉一遍。
  if (!inputEl) {
    qaAlert(`设置页已切走，「${isGroups ? '允许的群号' : '允许的 QQ'}」输入框不在当前页面。\n请回到「白名单」页签后再点一次。`);
    return;
  }
  setResult('');   // 拉取成功、弹窗已打开：别让按钮旁边的“拉取中…”一直挂着
  const selected = new Set(parseList(inputEl.value));
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  const unit = isGroups ? '群' : '好友';
  const subPrefix = isGroups ? '群号 ' : 'QQ ';
  // 2026-11-28 修（P3）：协议端偶尔给出空 id / 非数字 id，写进白名单永远匹配不上。
  //   与「添加会话」列表保持同一套数字过滤。
  const shown = list.filter((g) => /^\d+$/.test(String(g?.id ?? '')));
  const shownIds = new Set(shown.map((g) => String(g.id)));
  // 2026-11-28 修（P1）：列表里没有的存量白名单项不能被“确定”抹掉。
  //   机器人退过的群、还没收到过消息的预加群都不在 OneBot 列表里，旧实现
  //   target.value = picked 会把它们静默删除。这里先保留，再拼上新勾选的。
  const keep = [...selected].filter((id) => !shownIds.has(id));
  const rows = shown.map((g) => {
    const id = String(g.id);
    const name = String(g.name || id);
    const checked = selected.has(id);
    const avKey = (isGroups ? 'group:' : 'private:') + id;
    let avUrl = '';
    try {
      // 预览模式没有 /api/avatar 后端；私聊头像别去请求，免得 404 触发全局错误提示。
      const isPreview = (typeof state !== 'undefined' && state && state.preview);
      if (typeof qqAvatarUrl === 'function' && !(!isGroups && isPreview)) avUrl = qqAvatarUrl(avKey, 100);
    } catch { /* 头像只是装饰 */ }
    const fb = (typeof firstGrapheme === 'function') ? firstGrapheme(name, '?') : String(name || '?').slice(0, 1);
    const av = avUrl
      ? `<span class="bp-av"><img class="av-img" src="${esc(avUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer" /><span class="av-fb" hidden>${esc(fb)}</span></span>`
      : `<span class="bp-av"><span class="av-l">${esc(fb)}</span></span>`;
    return `
      <label class="bp-row bp-add-item pick-card${checked ? ' on' : ''}">
        <input type="checkbox" class="pick-ck" value="${esc(id)}" ${checked ? 'checked' : ''} />
        ${av}
        <span class="bp-rl">
          <span class="bp-rt">${esc(name)}</span>
          <span class="bp-ri">${subPrefix}${esc(id)}</span>
        </span>
        <span class="bp-add-mark" aria-hidden="true">✓</span>
      </label>`;
  }).join('');
  overlay.innerHTML = `
    <div class="modal pick-modal" role="dialog" aria-modal="true" aria-labelledby="pick-title">
      <div class="modal-head" id="pick-title">选择${unit}<span id="pick-count" class="muted"></span></div>
      <div class="pick-tools">
        <button class="btn btn-small" id="pick-all" type="button">全选</button>
        <button class="btn btn-small" id="pick-none" type="button">清空</button>
      </div>
      <div class="modal-list bp-add-pick-list pick-card-list">${rows}</div>
      <div class="modal-foot">
        <button class="btn btn-primary" id="pick-apply">确定</button>
        <button class="btn" id="pick-cancel">取消</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  // 卡片行的勾选态 / 计数同步（真正的值仍在隐藏 checkbox 上，apply 逻辑不用改）
  const pickList = overlay.querySelector('.pick-card-list');
  const pickCount = overlay.querySelector('#pick-count');
  const syncPick = () => {
    overlay.querySelectorAll('.pick-card').forEach((row) => {
      const ck = row.querySelector('.pick-ck');
      row.classList.toggle('on', !!(ck && ck.checked));
    });
    const n = overlay.querySelectorAll('.pick-ck:checked').length;
    if (pickCount) pickCount.textContent = `（已选 ${n} 个）`;
  };
  if (pickList) pickList.addEventListener('change', syncPick);
  overlay.querySelector('#pick-all')?.addEventListener('click', () => {
    overlay.querySelectorAll('.pick-ck').forEach((ck) => { ck.checked = true; });
    syncPick();
  });
  overlay.querySelector('#pick-none')?.addEventListener('click', () => {
    overlay.querySelectorAll('.pick-ck').forEach((ck) => { ck.checked = false; });
    syncPick();
  });
  syncPick();
  if (typeof bindArchiveAvatarFallback === 'function') {
    try { bindArchiveAvatarFallback(pickList); } catch { /* 装饰失败不影响选择 */ }
  }
  // 2026-10-23 修复：手搓遮罩也要纳入焦点陷阱 —— 自动登记只认 .model-modal-overlay，
  // 这个弹窗用的是 .modal-overlay，此前 Tab 能跑出弹窗到背后的设置页。
  // 同时补 Esc 关闭（此前键盘用户打开后只能鼠标点「取消」）。
  registerFocusTrap(overlay);
  // 2026-11-16 审查修复（问题1 的收尾）：焦点要"进得去、回得来"。
  // · 进去：打开后把焦点放到第一条勾选项（不放在 readonly 输入框上，见 __FOCUSABLE 注释）；
  // · 回来：关闭（确定 / 取消 / Esc）后还给打开它的那颗「选择群 / 选择好友」按钮 ——
  //   此前 closePicker 只摘节点，焦点掉到 body，键盘用户当场失去位置。
  const prevFocus = document.activeElement;
  try {
    const firstPick = overlay.querySelector('input[type=checkbox]');
    (firstPick || $('#pick-apply', overlay))?.focus?.({ preventScroll: true });
  } catch { /* ignore */ }
  const closePicker = () => {
    document.removeEventListener('keydown', onPickerEsc, true);
    unregisterFocusTrap(overlay);
    overlay.parentNode?.removeChild(overlay);
    if (prevFocus && typeof prevFocus.focus === 'function' && prevFocus.isConnected) {
      try { prevFocus.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  };
  const onPickerEsc = (e) => {
    if (e.key !== 'Escape') return;
    // ⚠️ 2026-11-20 修（P1）：上面还压着「清空白名单」确认框时让路。
    //    两个处理器都挂在 document 捕获阶段，stopPropagation 挡不住**同一节点
    //    同阶段**后面注册的监听器 —— 旧实现里一次 Esc 会把确认框和选择器一起关掉，
    //    用户勾了半天的选择直接作废（确认框按取消返回，选择器 DOM 已移除）。
    //    只处理"自己是最上层遮罩"的情况，其余交给上面那层。
    if (__topModalOverlay() !== overlay) return;
    e.preventDefault(); e.stopPropagation(); closePicker();
  };
  document.addEventListener('keydown', onPickerEsc, true);
  $('#pick-cancel', overlay).addEventListener('click', () => closePicker());
  const applyBtn = $('#pick-apply', overlay);
  applyBtn.addEventListener('click', async () => {
    // 2026-11-28 修（P2）：清空确认是 await 的，按钮不禁用会叠出第二层确认框，
    //   两次都走到写入/关闭。这里在确认期间锁住，取消后恢复。
    if (applyBtn.disabled) return;
    const picked = [...new Set($$('input[type=checkbox]:checked', overlay).map((el) => el.value))];
    const next = [...new Set([...keep, ...picked])];
    // 2026-10-23 修复：全不选 + 确定 = 把白名单清空。配合「白名单留空时允许所有会话」
    // 默认关闭的语义（isChatAllowed：allow 空且不开 allowAllWhenEmpty → 一律不放行），
    // 这会让机器人对所有会话停止响应 —— 此前没有任何确认，结果提示还是中性的"已选 0 个"。
    // 2026-11-28：只有“列表外的存量项也没有”时才算真正清空。
    if (!next.length && selected.size > 0) {
      applyBtn.disabled = true;
      let ok = false;
      try {
        ok = await qaConfirm({
          danger: true,
          confirmText: '清空白名单',
          message: `你取消了全部勾选 —— 确定要清空「${isGroups ? '允许的群号' : '允许的 QQ'}」吗？\n\n`
            + '清空后：若「白名单留空时允许所有会话」未开启（默认关闭），机器人将不再响应任何会话。'
        });
      } finally {
        if (!ok) applyBtn.disabled = false;
      }
      if (!ok) return;
    }
    // 目标输入框判活：整页重建后 inputEl 是**离线节点**，往里写值等于什么都没发生
    // （用户以为已保存、实际配置没变）。所以优先用现查到的活节点，都没有就明说。
    const target = (inputEl && inputEl.isConnected) ? inputEl : $(allowSel);
    if (!target || !target.isConnected) {
      closePicker();
      qaAlert(`设置页已切走，「${isGroups ? '允许的群号' : '允许的 QQ'}」输入框不在当前页面。\n请回到「白名单」页签后再点一次「选择群 / 选择好友」。`);
      return;
    }
    target.value = next.join(',');
    // ⚠️ 2026-10-18：程序化赋值**不会**触发 input 事件 —— 表单自动保存靠
    // #settings-form 的 input 委托（07-settings-events.js:340）启动，不派发的话
    // 用户点完「确定」其实什么都没保存。旧文案还让人去找一个根本不存在的
    // "保存设置"按钮（设置页是 600ms 防抖自动保存，早就没有保存按钮了）。
    // 这里主动派发一次 + 文案改成"已自动保存"，与真实行为一致。
    target.dispatchEvent(new Event('input', { bubbles: true }));
    // 2026-11-28 修（P2）：只写 DOM 的话，600ms 防抖窗口内任何一次 renderSettings
    //   都会用旧 state.config 重建输入框，随后保存的仍是旧列表（界面却已提示“已保存”）。
    //   派发后立即 flush，把值落盘，别给重渲染留窗口。
    try { if (typeof flushSettingsSaves === 'function') flushSettingsSaves(); } catch { /* 保存有独立错误提示 */ }
    const keptNote = keep.length ? `，保留 ${keep.length} 个不在列表里的` : '';
    setResult(`已选 ${next.length} 个${isGroups ? '群' : '好友'}${keptNote}（已自动保存）`);
    closePicker();
  });
}

// 拆分逗号/空白分隔的列表，并统一剥掉 `group:` / `private:` 前缀落成**裸号**
// （与后端权威格式一致 —— src/store.js allowed() 直接 includes(String(id))）。
// 这里必须归一化：openWhitelistPicker 用 g.id（裸号）比对勾选态，而输入框里的
// 存量脏值可能是 group:xxx；不剥前缀就会「勾不上已加白名单的群，点确定把老项丢掉」。
function parseList(s) {
  return String(s || '').split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean).map(bareAllowId);
}

async function saveConfig({ quiet = false } = {}) {
  const c = state.config;
  // 只在当前区块的元素存在时才读取，避免“每个区块保存时读取其他区块元素”导致的 null 报错。
  const el = (sel) => document.querySelector(sel);
  const val = (sel, fallback = '') => {
    const node = el(sel);
    return node ? node.value : fallback;
  };
  const chk = (sel, fallback = false) => {
    const node = el(sel);
    return node ? node.checked : fallback;
  };
  /**
   * 读数值输入框。
   * ⚠️（2026-10-10 r86 修）**不要**写成 `Number(val(...)) || fallback` ——
   *    `||` 会把合法的 0 当成"空值"而回落到 fallback。概率这一项 UI 上
   *    min="0"、明确允许 0（表示"从不主动发起话题"），用户填 0 却被静默
   *    存成 0.25 —— 界面显示一个值、后端存另一个值，且没有任何提示。
   *    正确做法：先判"框是否存在 + 是否可解析为有限数"，再判范围。
   * @param {string} sel 选择器
   * @param {number} fallback 框不存在或值非法时的回落值
   * @param {{min?:number,max?:number}} [range] 可选钳位范围（含端点）
   */
  const num = (sel, fallback, range) => {
    const node = el(sel);
    if (!node) return fallback;
    const raw = String(node.value ?? '').trim();
    if (raw === '') return fallback;              // 空串 = 用户没填 → 用原值
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;     // 非数字 → 用原值
    if (range) {
      let v = n;
      if (typeof range.min === 'number') v = Math.max(range.min, v);
      if (typeof range.max === 'number') v = Math.min(range.max, v);
      // 2026-10-23：钳位结果写回输入框。此前界面显示用户原值、后端存钳位值，
      // 长期不一致且无提示（"我明明填了 0，怎么存的是 2000" 就来自这里）。
      if (v !== n) node.value = String(v);
      return v;
    }
    return n;
  };
  // 密钥读取：空串/纯掩码 = 保持不变；去掉旧掩码前缀。正在输入中的框返回空，
  // 避免 beforeunload / 其它字段保存把半截 Key 落盘（失焦的 change 才提交）。
  const secretVal = (sel) => {
    const node = el(sel);
    if (!node) return '';
    if (document.activeElement === node) return '';
    return cleanSecretValue(node.value);
  };
  const sec = state.settingsSection || 'api';

  const patch = {};

  // ⚠️ 分区已合并（菜单 9 项 → 5 项）：收集条件必须同时认「宿主 id」和「被并掉的
  //    旧 id」，否则合并页里另一半表单不会被保存（静默丢配置）。
  //    val()/chk() 都是 null 安全的，多跑一个分支不会误写 —— 元素不在 DOM 就返回 fallback。
  if (sec === 'persona' || sec === 'memory') {
    // memory.enabled 只由侧栏快捷开关写（独立 POST）。这里如果跟着表单回传，
    // 一次慢速自动保存会在快捷开关之后把旧值写回去（开关显示关、实际仍开）。
    const { enabled: _memEnabled, ...memRest } = c.memory || {};
    patch.memory = {
      ...memRest,
      consolidateEnabled: chk('#cfg-mem-consolidate', c.memory?.consolidateEnabled !== false),
      useChatModel: chk('#cfg-mem-usechat', c.memory?.useChatModel !== false),
      provider: val('#cfg-mem-provider', c.memory?.provider || '').trim(),
      model: val('#cfg-mem-model', c.memory?.model || '').trim(),
      // 2026-10-23 修复：UI 声明了 min=1800000，保存却完全不钳位（录 1 就存 1 毫秒）。
      consolidateMinIntervalMs: num('#cfg-mem-interval', c.memory?.consolidateMinIntervalMs ?? 21600000, { min: 600000 }) || 21600000
    };
  }

  if (sec === 'api' || sec === 'search') {
    // 2026-11-23 修（P2）：官方价开启时三个单价框是**禁用的展示值**（渲染时被写成
    //   官方价）。旧代码无条件把它读进 api.priceInputPerM/...，等于把官方价持久化
    //   成“用户手填的全局兜底价”；之后关掉官方价或切到无价模型时，成本页会拿这份
    //   错误兜底价计费。开启时保留配置里的旧值，不读 DOM。
    const officialOnForSave = chk('#cfg-useofficialprice', c.api.useOfficialPrice !== false);
    patch.api = {
      ...(c.api || {}),
      // 思考强度/温度/最大工具轮数已移入「信息发送配置」模态框（openSendConfigModal，
      // 保存时直接 POST api patch）。此处不再收集这三个字段 —— deepMerge 不写
      // 就保留服务端旧值，模态框保存过的值不会被这里覆盖。
      visionModel: val('#cfg-vision-model', c.api.visionModel || '').trim(),
      videoModel: val('#cfg-video-model', c.api.videoModel || '').trim(),
      videoMode: (() => {
        const v = val('#cfg-video-mode', c.api.videoMode || 'auto');
        return ['auto', 'native', 'frames', 'off'].includes(v) ? v : 'auto';
      })(),
      // 成本核算：官方价开关（走中转站时通常要关掉开关自己填）
      useOfficialPrice: chk('#cfg-useofficialprice', c.api.useOfficialPrice !== false),
      // 远程价格表 URL：留空 = 只用内置表
      // 全局兜底单价：仅当没有模型级价格时生效
      priceInputPerM: officialOnForSave ? (Number(c.api.priceInputPerM) || 0) : (Number(val('#cfg-price-in', c.api.priceInputPerM ?? 0)) || 0),
      priceOutputPerM: officialOnForSave ? (Number(c.api.priceOutputPerM) || 0) : (Number(val('#cfg-price-out', c.api.priceOutputPerM ?? 0)) || 0),
      priceCachedPerM: officialOnForSave ? (Number(c.api.priceCachedPerM) || 0) : (Number(val('#cfg-price-cached', c.api.priceCachedPerM ?? 0)) || 0),
      // 模型身份三件套：正常路径由模型目录选择器直接 POST（openModelPicker），
      // 这里把隐藏字段 / 只读框的当前值一并带上 —— 保证"选完模型又在
      // 本区块改了单价"的合并保存不会把 model/provider/baseUrl 丢掉。
      // （deepMerge 下不写就保留服务端旧值，写了就与隐藏字段一致，两个方向都安全。）
      model: val('#cfg-model', c.api.model || '').trim(),
      provider: val('#cfg-provider', c.api.provider || '').trim(),
      baseUrl: val('#cfg-baseurl-value', c.api.baseUrl || '').trim(),
      // 备选模型列表：从 DOM 实时读取（fallbackRows 是 bindSettingsEvents 的局部变量，
      // 顶层 saveConfig 访问不到，所以这里直接查 DOM），过滤掉空行。
      // 提供商列已删：model 输入框显示"提供商名 · 模型id"，但存的是纯 id +
      // 提供商由 fallbackRows 内部维护 —— 显示格式不能进配置。
      // 改为从显示值反解太脆（模型 id 本身可含 ·），所以这里读 data-* 属性
      // （renderFallbackRows 渲染时把真值放在 data-model / data-provider 上）。
      fallbackModels: $$('#fallback-model-rows .fb-model-pick').map((el) => ({
        model: String(el.dataset.model || '').trim(),
        provider: String(el.dataset.provider || '').trim()
      })).filter((r) => r.model)
    };
    // 把当前模型的单价存进 modelPrices[模型]（只影响这一个模型，不动内置官方表）。
    // 若开关是打开的，则不应写入 —— 那时输入框是禁用的，读到的值就是官方价，
    // 写进去会凭空产生一条自定义价。
    //
    // ⚠️ 模型名与开关状态都必须读**界面实时值**（c.api 是上次保存的旧值）：
    // 用户可能改了模型/开关但还没保存过，用旧值会把价格存到错误的模型名下。
    const curModel = String(($('#cfg-model')?.value ?? c.api?.model) || '').trim();
    const officialOn = ($('#cfg-useofficialprice')?.checked) ?? (c.api?.useOfficialPrice !== false);
    // 2026-11-29（静默失败专项）：设置页每次只渲染**当前区块**，切到"聊天/人设"等
    //   区块保存时价格输入框根本不在 DOM —— 旧逻辑照样往下走，val() 回落成 0，
    //   i/o/ca 全为空 → delete nextMap[curModel] → 用户设的自定义单价被静默删除，
    //   成本统计回落到官方价（不在官方表则成本变成 0）。价格框存在才同步。
    const priceInEl = $('#cfg-price-in');
    if (curModel && priceInEl) {
      const isLocked = officialOn;   // 锁定只跟开关绑定
      if (!isLocked) {
        const nextMap = { ...(c.api?.modelPrices || {}) };
        const i = Number(val('#cfg-price-in', 0)) || 0;
        const o = Number(val('#cfg-price-out', 0)) || 0;
        const caRaw = String(val('#cfg-price-cached', '')).trim();
        // 2026-10-23 修复：区分"空框"（未填）与合法的 0（缓存命中免费）。
        // 旧写法 `|| 0` + `cached: ca || i` 会把 0 回退成输入价，成本核算偏高。
        const ca = caRaw === '' ? null : (Number(caRaw) || 0);
        if (i || o || ca) {
          nextMap[curModel] = { in: i, out: o, cached: ca ?? i };
        } else {
          delete nextMap[curModel];   // 全 0 = 清除自定义，回落到官方表
        }
        // 同样需要整体替换，否则 delete 掉的那一项会在合并时复活
        patch.api.modelPrices = { __replace__: nextMap };
      }
    }
    // 当前 API Key：2026-09-18 改版后 Key 输入框在「模型配置」弹窗里自带保存逻辑
    // （mc-apikey → providers/set-key），表单里旧 #cfg-apikey 已不存在 —— 这段
    // 兜底读取随之删除；顶层的 patch.api.apiKey 分支只服务于"非目录提供商"的
    // 旧配置，那种情况现在也走弹窗。
  }

  if (sec === 'api' || sec === 'search') {
    // 2026-12-06（P2）：cacheWarm 与设置表单同一保存链（原先控件另发一条 POST，
    // 与整段保存并发同 rev，容易被误判为 409 / 开关回弹）。
    patch.cacheWarm = {
      ...(c.cacheWarm || {}),
      enabled: chk('#cfg-cachewarm', c.cacheWarm?.enabled === true),
      intervalMin: num('#cfg-cachewarm-interval', c.cacheWarm?.intervalMin ?? 10, { min: 1, max: 1440 }) || 10
    };

    // 搜索 API Key：空串/纯掩码 = 保持原 Key 不变；明文或新输入才更新
    const enteredDsKey = secretVal('#cfg-ds-searchkey');
    const enteredZhipuKey = secretVal('#cfg-zhipu-key');
    const enteredBochaKey = secretVal('#cfg-bocha-key');
    const enteredBaiduKey = secretVal('#cfg-baidu-key');
    const enteredMetasoKey = secretVal('#cfg-metaso-key');
    patch.webSearch = {
      ...(c.webSearch || {}),
      enabled: chk('#cfg-websearch', c.webSearch?.enabled !== false),
      provider: val('#cfg-searchprovider', c.webSearch?.provider || 'bing'),
      searchUrl: val('#cfg-searchurl', c.webSearch?.searchUrl || 'https://cn.bing.com/search').trim() || 'https://cn.bing.com/search',
      deepseek: {
        ...(c.webSearch?.deepseek || {}),
        ...(enteredDsKey ? { apiKey: enteredDsKey } : {}),
        model: val('#cfg-ds-searchmodel', c.webSearch?.deepseek?.model || 'deepseek-v4-flash').trim() || 'deepseek-v4-flash'
      },
      zhipu: {
        ...(c.webSearch?.zhipu || {}),
        ...(enteredZhipuKey ? { apiKey: enteredZhipuKey } : {}),
        engine: val('#cfg-zhipu-engine', c.webSearch?.zhipu?.engine || 'search_std')
      },
      bocha: {
        ...(c.webSearch?.bocha || {}),
        ...(enteredBochaKey ? { apiKey: enteredBochaKey } : {})
      },
      baidu: {
        ...(c.webSearch?.baidu || {}),
        ...(enteredBaiduKey ? { apiKey: enteredBaiduKey } : {})
      },
      metaso: {
        ...(c.webSearch?.metaso || {}),
        ...(enteredMetasoKey ? { apiKey: enteredMetasoKey } : {})
      },
      // 自定义搜索服务：列表由「添加/删除」按钮维护（POST /api/search-providers），
      // 但**当前选中那家的 Key 编辑框**在这里随表单提交 —— 用户改 Key 的主路径
      // 就是这个框。按 id 定位条目原地更新；掩码/留空 = 不动，明文 = 覆盖。
      providers: (c.webSearch?.providers || []).map((p) => {
        const sel = val('#cfg-searchprovider', '');
        if (sel !== `custom:${p.id}`) return p;
        const entered = secretVal('#cfg-custom-sp-key');
        if (entered) return { ...p, apiKey: entered };
        return p;
      }),
      // 自定义服务 Key 的「清除」不走表单（专用按钮直接 POST），这里不处理空串。
    };
  }

  if (sec === 'persona' || sec === 'memory') {
    // ⚠️ 2026-10-16 修「切换人设不成功」（用户大量反馈的根因）：
    // 人设编辑器已收进弹窗（#gp-* / #pcp-*），页面上 #cfg-botname /
    // #cfg-roletext 等输入框**已全部移除**（06-settings-render.js 摘要卡改版）。
    // 旧写法 `val('#cfg-roletext', c.persona.roleText)` 在元素不在场时回落到
    // state.config 的**旧值**整段回传 —— 而 state.config 在弹窗/市场保存后的
    // 一段时间内是陈旧的（见 loadSettings 拆快慢、弹窗保存直接回写 config 的
    // 修复）。这段窗口内的任何一次保存（切页签 flush / 关窗 beforeunload /
    // 切分区 flush / 600ms 防抖到点）都会把旧 persona 深合并回服务端，
    // 把刚切换的人设静默还原 —— 表现为"保存成功了一切页签又变回旧人设"。
    // 修法：**元素不在场就不写该键**，deepMerge 自然保留服务端现值，
    // 从根上消除回滚面。页面若将来重新铺开这些输入框，逻辑自动恢复收集。
    const personaPatch = {};
    const botNameEl = $('#cfg-botname');
    if (botNameEl) personaPatch.botName = botNameEl.value.trim() || '小鲸鱼';
    const selfNickEl = $('#cfg-selfnick');
    if (selfNickEl) personaPatch.selfNickname = selfNickEl.value.trim();
    const participationEl = $('#cfg-participation');
    if (participationEl) personaPatch.participation = participationEl.value;
    const roleTextEl = $('#cfg-roletext');
    if (roleTextEl) personaPatch.roleText = roleTextEl.value;
    const rulesEl = $('#cfg-customrules');
    if (rulesEl) personaPatch.customRules = rulesEl.value;
    const sysPromptEl = $('#cfg-sysprompt');
    if (sysPromptEl) personaPatch.systemPromptOverride = sysPromptEl.value;
    if (Object.keys(personaPatch).length) patch.persona = personaPatch;
    // 统一人设开关：编辑器随开关二选一在场，读不到的保持旧值。
    patch.personaUnified = chk('#cfg-persona-unified', c.personaUnified !== false);
    // personaByChat 不在这里收集：独立人设模态框已改为**直接 POST 落盘**（openPerChatPersonaModal
    // 的 saveToMap），不再走"隐藏 JSON → 表单保存链"——那条链的 change 事件根本到不了 form
    // 监听器，而且 loadSettings 重建 DOM 会把没保存的值吹掉。这里如果再把（可能过期的）
    // 隐藏 JSON 值 POST 一遍，会把 modal 刚存的条目用旧值覆盖回去。
    // ⚠️ 统一开关"关闭"时后端语义：personaByChat 里的条目仍然生效（personaForChat
    //    逐会话合并），开关只控制 UI 形态。运行行为由配置数据决定，不由开关决定。
  }

  if (sec === 'allow' || sec === 'chat') {
    patch.allow = {
      groups: parseList(val('#cfg-allowgroups', (c.allow?.groups || []).join(','))),
      private: parseList(val('#cfg-allowprivate', (c.allow?.private || []).join(',')))
    };
    // 2026-10-23 修复（原 P0）：这里原本无条件写 patch.deny = { groups: [], private: [] }。
    // deepMerge 对数组是整体替换，于是「聊天」分区**任何一次**保存都会把用户手改的
    // deny（会话级黑名单，isChatAllowed 里一票否决）静默清空；而全项目没有任何
    // deny 编辑入口，用户只能改 config.json，改完即丢。
    // 现在不写这个键 —— deepMerge 不写就保留服务端现值。将来补了 deny 编辑 UI
    // 再在这里按 section 收集（写数组时记得它是整体替换）。
    // 原先这里硬编码 false：只要点过保存就把该开关永久重置，
    // 而 UI 里根本没有输入控件 —— 只能手改 JSON，改完一保存就丢。改为读取复选框。
    const allowAllBox = $('#cfg-allowallwhenempty');
    patch.allowAllWhenEmpty = allowAllBox ? !!allowAllBox.checked : (c.allowAllWhenEmpty === true);
  }

  if (sec === 'allow' || sec === 'chat') {
    // 2026-09-18 改版：运行节奏/发送保护/档位/峰谷/禁言/温度/思考强度 全部收进
    // 「信息发送配置」与「活跃设置」两个模态框（openSendConfigModal / openActiveConfigModal），
    // 模态框各自保存时直接 POST。本区块剩下的表单控件：主动话题。（表情包设置已移到 plugins/sticker 插件卡的设置弹窗。）
    patch.proactive = {
      ...(c.proactive || {}),
      enabled: chk('#cfg-proactive', !!c.proactive?.enabled),
      // 间隔：0ms 无意义 → 钳到 ≥1000，回落原值/默认（沿用旧的 `|| 默认` 语义）
      checkIntervalMinMs: num('#cfg-pro-min', c.proactive?.checkIntervalMinMs ?? 1800000, { min: 1000 }) || 1800000,
      checkIntervalMaxMs: num('#cfg-pro-max', c.proactive?.checkIntervalMaxMs ?? 5400000, { min: 1000 }) || 5400000,
      // ⚠️ 概率允许 0（= 从不主动发起）→ 必须走 num()，不能用 `|| 0.25`
      probability: num('#cfg-pro-prob', c.proactive?.probability ?? 0.25, { min: 0, max: 1 })
    };
  }

  // 'app'（界面与应用）与 'desktop'/'onebot'（兼容别名）共享同一批字段读取；
  // val()/chk() 均为 null 安全——当前页不存在的输入框回退到 c 里的原值，不会误写。
  if (sec === 'desktop' || sec === 'onebot' || sec === 'app') {
    patch.server = {
      ...c.server,
      autoStart: chk('#cfg-autostart', !!c.server?.autoStart),
      closeToTray: chk('#cfg-closetray', c.server?.closeToTray !== false)
    };
    patch.ui = {
      ...(c.ui || {}),
      // 主题在点选项时就已应用并写入 localStorage，这里把它一并存到后端以便跨设备保留
      theme: getThemePref(),
      showVision: chk('#cfg-showvision', c.ui?.showVision !== false),
      refreshMs: Number(val('#cfg-refreshms', c.ui?.refreshMs ?? 15000)) || 15000,
      // 外观个性化（R40）：颜色只接受合法 hex（手填一半如 "#5b8" 时不写，避免整条
      // CSS 声明失效）；背景图不在页面上（由原生对话框选好后即时落盘），这里只原样保留。
      accent: isHexColor(val('#cfg-accent-hex', c.ui?.accent ?? '')) ? val('#cfg-accent-hex', '').trim() : '',
      bgColor: isHexColor(val('#cfg-bgcolor-hex', c.ui?.bgColor ?? '')) ? val('#cfg-bgcolor-hex', '').trim() : '',
      frameAlpha: clampInt(val('#cfg-framealpha', c.ui?.frameAlpha ?? 100), 0, 100, 100),
      bgImage: String(c.ui?.bgImage || ''),
      bgFit: val('#cfg-bgfit', c.ui?.bgFit || 'cover'),
      bgDim: clampInt(val('#cfg-bgdim', c.ui?.bgDim ?? 0), 0, 85, 0),
      winOpacity: clampInt(val('#cfg-winopacity', c.ui?.winOpacity ?? 100), 30, 100, 100)
    };
    // 2026-10-23：删掉无意义的 memberNotes 整份回传（无改动也每次带上，纯噪音）。
    // deepMerge 下不写这个键 = 保留服务端现值；memberNotes 有自己的编辑入口
    // （记忆页的备注），不该由界面设置的表单保存捎带。
    // ── 桌面悬浮小窗（2026-10-20）──
    // 只收集设置项；位置/尺寸在主进程侧落 window-state.json，不经过这里。
    // enabled 关着时其余项照常收集（下次打开即生效），UI 上整组只是置灰。
    const widgetSize = val('#cfg-widget-size', c.widget?.size || 'm');
    patch.widget = {
      ...(c.widget || {}),
      enabled: chk('#cfg-widget-enabled', c.widget?.enabled !== false),
      alwaysOnTop: chk('#cfg-widget-top', c.widget?.alwaysOnTop !== false),
      clickThrough: chk('#cfg-widget-click', !!c.widget?.clickThrough),
      edgeHide: chk('#cfg-widget-edgehide', c.widget?.edgeHide !== false),
      opacity: num('#cfg-widget-opacity', c.widget?.opacity ?? 50, { min: 30, max: 100 }) || 50,
      transparent: chk('#cfg-widget-transparent', c.widget?.transparent !== false),
      size: ['s', 'm', 'l'].includes(widgetSize) ? widgetSize : 'm',
      refreshMs: num('#cfg-widget-refresh', c.widget?.refreshMs ?? 2500, { min: 1000, max: 60000 }) || 2500
    };
  }

  if (sec === 'desktop' || sec === 'onebot' || sec === 'app') {
    // 令牌输入框的 value 为空，只靠 placeholder 表示"已保存，留空不修改"；
    // 纯掩码/空串保持原值，只有新明文才更新。
    const enteredWsToken = secretVal('#cfg-obtoken');
    const enteredHttpToken = secretVal('#cfg-obhttptoken');
    // 2026-10-23：protocol 块（原 snowluma）。dir / autoLaunch 随内置协议端删除，
    // 这里只剩端点与令牌 —— 协议端由用户自己装、自己启动。
    patch.protocol = {
      wsUrl: val('#cfg-wsurl', c.protocol?.wsUrl || '').trim(),
      httpUrl: val('#cfg-httpurl', c.protocol?.httpUrl || '').trim(),
      ...(enteredWsToken ? { accessToken: enteredWsToken } : {}),
      ...(enteredHttpToken ? { httpAccessToken: enteredHttpToken } : {})
    };
  }

  if (sec === 'tools') {
    // 工具配置直接从 state.config.tools 读取（事件绑定已实时更新）
    const t = state.config.tools || { enabled: true, overrides: {}, categories: {} };
    // 2026-10-23 修复：overrides / categories 是映射型字段，deepMerge 对对象是递归合键，
    // 传 {} 删不掉旧键 —— 这就是「全部启用」「恢复默认」点了不生效、刷新后个别工具
    // 又变回关闭的原因。内存里这两份映射始终是全量，用 __replace__ 整体替换才正确。
    patch.tools = {
      ...t,
      overrides: { __replace__: t.overrides || {} },
      categories: { __replace__: t.categories || {} }
    };
  }

  // ── POST 之前的最后防线：去掉"空 patch"造成的无谓请求 ──
  // 变动监听挂在整个 #settings-form 上，点击 readonly 输入框、拖动滑条
  // 等不产生真实改动的操作也会触发一次保存。空 patch（没有任何顶层键）
  // 直接跳过 —— 它不会破坏数据，但每次都会让后端全量落盘 + 广播 status。
  if (Object.keys(patch).length === 0) {
    return { ok: true, config: state.config };
  }

  // keepalive：页面卸载（关窗/刷新）后请求仍能完成 —— beforeunload 的
  // 兜底 flush 依赖这一点，普通 fetch 会随页面一起被浏览器中止。
  // ⚠️ 但 keepalive 有 64KB body 上限，超限时 fetch 直接抛 "Failed to fetch"
  // （连请求都不发）。设置 patch 多数很小，但关键词表/模型列表/工具 overrides
  // 可能超 —— 按体积自适应：大 body 退回普通 fetch（卸载兜底本来也只是尽力而为）。
  const bodyStr = JSON.stringify(patch);
  const useKeepalive = bodyStr.length < 60_000;
  // 2026-10-23 修复：补请求级超时。此前未传 timeoutMs，api() 就不会装
  // AbortSignal.timeout；/api/config 是同步写盘端点，一旦磁盘 IO 或 socket 卡住，
  // doSave 的 saving 标志永不复位，后续保存只会重排队丢弃，且界面无任何错误提示
  // —— 表现为"改了没反应、重启又变回去"。超时后走失败分支（提示 + 3s 重试）。
  const data = await api('/api/config', {
    method: 'POST', body: bodyStr, timeoutMs: 20000,
    ...(useKeepalive ? { keepalive: true } : {})
  });
  state.config = data.config;
  // 2026-10-23：连接分区的地址 / 令牌改完要**立刻生效** —— OneBotClient 构造时
  // 快照了端点，只落配置不重连等于"改了没用"。这里补一次 apply（与「连接」页的
  // 「保存并重连」同一条后端接口）；失败不影响保存本身，连接页的状态会如实反映。
  if (sec === 'onebot' && patch.protocol) {
    // 只有地址变化才即时重连；令牌单独修改只落配置，等「连接」页点
    // 「保存并重连」——与 06 的界面提示保持一致。也避免输入过程中的
    // 半截令牌触发一次断线（令牌输入框已改为失焦才保存）。
    const prevWs = String(c.protocol?.wsUrl || '').trim();
    const prevHttp = String(c.protocol?.httpUrl || '').trim();
    const urlChanged = patch.protocol.wsUrl !== prevWs || patch.protocol.httpUrl !== prevHttp;
    if (urlChanged) {
      try {
        await api('/api/protocol/apply', {
          method: 'POST',
          body: JSON.stringify({
            wsUrl: patch.protocol.wsUrl,
            httpUrl: patch.protocol.httpUrl,
            accessToken: patch.protocol.accessToken || '',
            httpAccessToken: patch.protocol.httpAccessToken || ''
          })
        });
      } catch { /* 保存已成功；重连失败由连接页兜住 */ }
    }
  }
  // 2026-10-28：saved:false = 后端只改了内存没落盘（本次启动没读出原配置文件，
  // 为免用默认值覆盖用户已有配置而暂停写入）。不能静默报成功 —— 否则用户重启后
  // 发现改动全丢了，会以为软件在骗人。
  if (data.saved === false) {
    console.warn('[settings] 配置只改了内存，未落盘：', data.warning);
    if (!quiet) setHintText('#model-label', `⚠️ 已生效但未写入磁盘：${data.warning || '重启应用后请重新保存一次'}`);
  } else if (!quiet) setHintText('#model-label', `模型：${state.config.api.model || '未设置'}`);
  return data;
}

/* 装载焦点陷阱（2026-10-10 r86 修 P2）：本脚本以 defer 加载，执行时 body 已解析完，
   直接装即可。装好后由 MutationObserver 自动登记后续所有 .model-modal-overlay，
   无需每个创建方显式登记。 */
try { installModalFocusTrap(); } catch { /* 环境不支持则退化为无陷阱 */ }
