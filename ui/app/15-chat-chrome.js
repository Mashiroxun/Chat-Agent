// 〔15-chat-chrome〕全屏页「会话选择」的左栏 / 右栏 chrome —— 照原型 v2 `.bigpage.mode-chat`
//
// 为什么单独一层：原型这一页是「左＝聊天对象列表（带搜索 / 页面 / 分组 / 快捷操作），
// 右＝状态条 + 会话头 + 该聊天的 N 个会话卡片」。真机原来的 #bigpage.mode-chat 是
// 「左＝逐条会话平铺 + 状态卡，右＝单条会话消息流」—— 数据模型不同（左栏列"聊天对象"，
// 不是"会话"）。要对齐原型就得换一层组织方式，而 #session-items / #session-detail
// 的渲染全在 02-sse-sessions.js 里（它被 16 个脚本依赖）。所以这里**不碰它**，
// 改用「包裹 + 后处理」：
//   · 包裹 renderSessionList / renderSessionDetail / selectSession —— 与 14-chrome.js
//     包裹 switchTab 是同一套做法（函数声明在全局，重新赋值即可，调用方无感）；
//   · 左栏：新建三个自己的容器（搜索 / 列表 / 快捷操作）插到 #session-list 最前，
//     逐条会话的 #session-items 与分页提示隐藏（渲染器照旧跑，只是不展示）；
//     「聊天对象」由 state.sessions 按 chatKey 去重得出；
//   · 右栏：把 #session-detail 里 02 渲染出来的节点**搬进**当前会话卡片的卡体，
//     卡头 / 状态条 / 会话头是本层新加的 —— 这样 JSON 模式、删除、折叠面板全照旧工作。
//   · 卡体里的工具卡：02 渲染的是整张 JSON 卡，原型 `.tool-step` 只占一行 ——
//     这里做 DOM 级后处理（skinTools）：单行摘要照原型，入参 / 返回原文收进 .ts-raw，
//     由右侧小按钮展开。见 skinTools() 上方注释。
//
// 左栏「页面」三项（会话 / 存档 / 记忆）＝ 右栏的三个视图，照原型 bpRightRender：
//   · 会话 → 03 的会话卡（本层自建卡壳 + 02 的节点）
//   · 存档 → 04-archive-usage.js 的 #chat-detail 搬进右栏
//   · 记忆 → 05-memory-settings.js 的 #memory-detail 搬进右栏
// 点这三项**不关全屏页**（原型 v22：关了会被当成"退出"），底层的落点由 bpPrevSub
// 在关闭时还原（原型 v23）。详见 gotoPage / applyRightAux 的注释。
//
// ⚠️ 只在大屏页开着且是 mode-chat 时生效；关掉后所有节点还原。
// ⚠️ .session-status 由这里搬进右栏，另有一个观察器兜住回挂 —— 见 rehomeStatus()。
'use strict';

(function () {
  var BIG = document.getElementById('bigpage');
  var LIST = document.getElementById('session-list');
  var DETAIL = document.getElementById('session-detail');
  if (!BIG || !LIST || !DETAIL) return;

  // 放大镜：照原型 `.bp-search .bp-mag` 的 path（1040 视框、实心、fill: --fg-dim）
  var ICON_MAG = 'M675.9168 242.816C556.3008 123.2 362.4448 123.2 242.8288 242.816 123.2128 362.432 123.2128 556.288 ' +
    '242.8288 675.904 362.4448 795.52 556.3008 795.52 675.9168 675.904 795.5328 556.288 795.5328 362.432 675.9168 ' +
    '242.816L675.9168 242.816ZM1000.7168 892.48C1030.6048 922.368 1030.6048 970.816 1000.7168 1000.704 ' +
    '970.8288 1030.656 922.3808 1030.656 892.4288 1000.704L730.0608 838.336C728.1408 836.416 727.4368 833.92 ' +
    '725.7728 831.872 546.3168 960.448 295.7568 945.408 134.5408 784.192-44.8512 604.8-44.8512 313.92 ' +
    '134.5408 134.528 313.9328-44.864 604.8128-44.864 784.2048 134.528 945.4208 295.744 960.4608 546.304 ' +
    '831.8848 725.76 833.9328 727.424 836.4288 728.128 838.3488 730.048L1000.7168 892.48Z';
  var ICON_X = 'M2,0 L0,2 8,10 0,18 2,20 10,12 18,20 20,18 12,10 20,2 18,0 10,8 2,0Z';
  var ICON_MEGA = 'M4 9v6h3l5 4V5L7 9H4zm11-1a5 5 0 0 1 0 8';
  var ICON_BROOM = 'M13 3l4 4-7 7-4-4 7-7zM6 12l2 2-2 6-4 1 1-4z';
  // 〔页面〕三枚线性图标 —— 照原型 Lucide 线条风（24×24 / 描边 / 与 .sm-ico · .sn-logo 同族）。
  //   会话 = 双气泡（区别于「聊天」单气泡）   存档 = 归档箱   记忆 = 数据库圆柱（r108 定稿）。
  var ICON_SESSIONS = 'M5 4 h5 a2 2 0 0 1 2 2 v3 a2 2 0 0 1 -2 2 h-5 a2 2 0 0 1 -2 -2 v-3 a2 2 0 0 1 2 -2 z M14 13 h5 a2 2 0 0 1 2 2 v3 a2 2 0 0 1 -2 2 h-5 a2 2 0 0 1 -2 -2 v-3 a2 2 0 0 1 2 -2 z';
  var ICON_CHATS    = 'M2 4h20v4H2z M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8 M10 12h4';
  var ICON_MEMORY   = 'M12 3c4.97 0 9 1.34 9 3s-4.03 3-9 3-9-1.34-9-3 4.03-3 9-3z M3 6v12c0 1.66 4.03 3 9 3s9-1.34 9-3V6 M3 12c0 1.66 4.03 3 9 3s9-1.34 9-3';

  var st = { chat: null, q: '', status: 'all', chatFilter: 'all', memFilter: 'all' };
  // R116：用户主动选中（点卡头 / 自动跟随）的会话 id。该会话下一次详情渲染
  // **必须保证展开** —— 与 02 是否真的重渲染了内容无关，见 renderSessionDetail
  // 包裹层里的说明（修「运行中的卡片点了展开不开」）。
  var ccPendingExpand = null;
  // R121：用户**手动展开过**的会话卡（sid → true）。治「手动展开的为什么会
  // 自动收起」（2026-10-14 用户反馈）：新会话到达时自动跟随会切换选中会话，
  // 全量重建把非选中卡一律折叠；会话跑完 autoFoldTick 也按 r37 设计自动收起。
  // 用户明确点开来的卡，只有用户自己能关 —— 其它路径（重建 / 状态迁移）
  // 一律绕开它。用户手动收起（点已展开卡头）或点了别的卡（手风琴）时销账。
  var ccUserExpanded = {};
  // R121：重建时暂存「被展开卡体」的离帧容器。刻意不用 HOLD —— collectSessionNodes
  // 会扫 HOLD，混在一起会把旧内容错挂到新选中的卡体上。
  var ccBodyHold = document.createElement('div');

  // R126：右栏会话卡**分页**。根因（2026-10-15 用户报「点会话选择卡一下」）：
  // applyRightInner 原来把该聊天的**全部**会话一次性建成 DOM —— 这个群 4115
  // 条会话 = 一万多个节点 + 4115 次 innerHTML 解析 + 一次全量样式/布局，
  // 主线程阻塞约 1s，全屏页半天出不来。左栏 02 的列表早有 SESSION_PAGE
  // 分页（00-core.js），右栏卡片照同一思路补上：首屏只建 CC_CARD_PAGE 张，
  // 滚到底再补下一批（loader 挂右栏滚动容器 #session-detail，见 buildStatic）。
  // ⚠️ ccShown 在每次全量重建（applyRightInner）时归零重来。
  var CC_CARD_PAGE = 50;
  // 2026-12-11：首屏窗口至少 1 张 —— 常量被误改 / 计算异常也不能出现
  // “列表非空但 slice(0, 0) 一张卡都不建”。正常仍是 50。
  var ccShown = Math.max(1, CC_CARD_PAGE);

  // R122：两个卡体小工具。
  // R208：占位节点抽成 loadingHint —— 切聊天对象时往「已建好的选中卡卡体」里
  // 只塞这一个节点，绝不再整块写 DETAIL.innerHTML（那会把 #cc-cards 冲掉）。
  function loadingHint() {
    var hint = document.createElement('div');
    hint.className = 'empty-hint';
    hint.dataset.ccHint = 'loading';
    hint.textContent = '加载中…';
    return hint;
  }
  // loadingBody：「加载中…」占位卡体（R117 点击即展开 / R122-C1 卡体自愈共用）。
  function loadingBody() {
    var body = document.createElement('div');
    body.className = 'bs-cb';
    body.appendChild(loadingHint());
    return body;
  }
  // pullParkedBody：取回某个会话被手风琴 park 掉的卡体（R122-C5），没有返回 null。
  // ccBodyHold 每次 applyRightInner 快照时会整体清空（见 applyRightInner ①），
  // 所以 park 的卡体最多存活到下一次全量重建 —— 之后按账本走 keepBodies /
  // 占位 + 重填，语义不断。
  function pullParkedBody(sid) {
    var kids = Array.prototype.slice.call(ccBodyHold.children);
    for (var i = 0; i < kids.length; i++) {
      if (kids[i].dataset && kids[i].dataset.ccOwner === sid) {
        ccBodyHold.removeChild(kids[i]);
        return kids[i];
      }
    }
    return null;
  }

  /** R208：会话选择全屏页接管 02 的「加载中… / 加载失败」占位。
   *  02-sse-sessions.js 的 selectSession 延迟占位（>200ms）与 loadSessionDetail
   *  失败分支都是 `detail.innerHTML = '<div class="empty-hint">…</div>'` —— 直接
   *  覆盖 #session-detail，把本层 #cc-right-head / #cc-cards 骨架整块冲掉：中间
   *  一帧右栏只剩裸文本（空白帧），随后 promise 落地 restoreSkeleton 再
   *  applyRight(true) 二次全量重建（闪）。这是「切聊天对象右栏闪一下」的主因之一。
   *  改写进「当前选中会话卡」的卡体：骨架、会话头、其它卡片、滚动位置全部不动。
   *  @param {string} text 占位 / 错误文案
   *  @param {string} sid  本次加载的会话 id
   *  @returns {boolean} true = 已接管（02 不要再写 innerHTML）；false = 走 02 原路
   */
  function placeDetailHint(text, sid) {
    if (!active || tabNow() !== 'sessions') return false;
    var cards = DETAIL.querySelector('#cc-cards');
    if (!cards) return false;              // 骨架已不在，让 02 走原路，15 的兜底会补
    var sel = '';
    try { sel = String(sid || state.currentSessionId || ''); } catch (e) { sel = ''; }
    if (!sel) return false;
    var card = null;
    // 按值比对：session id 里出现引号 / 反斜杠时拼属性选择器会抛 SyntaxError
    var all = cards.querySelectorAll('.bp-card[data-sid]');
    for (var i = 0; i < all.length; i++) {
      if (all[i].dataset.sid === sel) { card = all[i]; break; }
    }
    if (!card) return false;
    var body = card.querySelector('.bs-cb');
    if (!body) {
      body = document.createElement('div');
      body.className = 'bs-cb';
      card.appendChild(body);
    }
    // 卡体里已是 02 的真详情（轮询 / SSE 抢先渲染过）就别覆盖 —— 占位只填空体
    if (body.querySelector('.detail-header, .msg-flow, .tool-card-flow')) return true;
    var isFail = String(text).indexOf('加载失败') === 0;
    var hint = body.querySelector('.empty-hint');
    if (!hint) {
      hint = loadingHint();
      while (body.firstChild) body.removeChild(body.firstChild);
      body.appendChild(hint);
    }
    hint.textContent = text;
    hint.dataset.ccHint = isFail ? 'fail' : 'loading';
    // 失败兜底：错误留在卡体里（不冲骨架），按会话 5s 节流静默重试一次，
    // 保留 R193 「补内容」的自愈语义 —— 绕过 R188 同会话短路 + R122-B 暂停窗口。
    if (isFail) retryFailedHint(sel, body, hint);
    return true;
  }

  var ccFailRetryAt = Object.create(null);
  function retryFailedHint(sid, body, hint) {
    var key = String(sid);
    var now = Date.now();
    if (now - (ccFailRetryAt[key] || 0) < 5000) return;
    ccFailRetryAt[key] = now;
    setTimeout(function () {
      if (!active || tabNow() !== 'sessions') return;
      if (hint.parentNode !== body) return;                    // 已被新详情替换
      if (String(state.currentSessionId || '') !== key) return; // 用户已切走
      try { state.sessionDetail = null; } catch (e) { /* 忽略 */ }
      ccFromUserClick = key;
      if (typeof selectSession === 'function') selectSession(key);
    }, 1500);
  }

  // 02 通过这个钩子把占位交回本层（未激活 / 非会话页 / 找不到卡体时返回 false）。
  // 15 号脚本晚于 02 加载，但钩子只在运行时（hintTimer / 失败回调）才被调用，
  // 那时本 IIFE 早已执行完，钩子一定存在。
  window.__ccPlaceDetailHint = function (text, sid) {
    try { return placeDetailHint(text, sid); } catch (e) { return false; }
  };

  /** R208：把「节点重建 / 离屏摘挂」后重新起步的 CSS 入场动画直接推到终态。
   *  Chromium 在元素被摘出文档再挂回（R114 的 HOLD）或整块重建后，会重播
   *  03-workspace.css:583 的 .collapsible[open] > *:not(summary) { animation: pageIn }
   *  —— 切聊天对象时就是右栏「闪一下」的最后一环。getAnimations({subtree:true})
   *  强制一次样式计算并返回这些动画；有限次动画 finish() = 立刻呈现终态
   *  （opacity 1 / transform none），不再淡入；无限循环动画（呼吸点等状态指示）
   *  跳过。⚠️ prefers-reduced-motion 下 01-base.css:383 已把这类动画置 none，
   *  getAnimations 返回空，本函数等价无操作 —— 无障碍兜底不受影响。
   */
  function settleEntranceAnimations(root) {
    if (!root || typeof root.getAnimations !== 'function') return;
    var anims = [];
    try { anims = root.getAnimations({ subtree: true }) || []; } catch (e) { return; }
    for (var i = 0; i < anims.length; i++) {
      try {
        var a = anims[i];
        // 只管 CSS 入场动画，别碰 CSSTransition（.bp-chev 折叠旋转等过渡照旧）
        if (a && a.constructor && a.constructor.name === 'CSSTransition') continue;
        if (a && a.__qaKeep) continue;   // 明确要播完的主动画（切聊天对象卡片上浮等）
        // 2026-12-12 修：会话卡展开/收起动画必须播完，不能 finish()。
        //   qaCardAnimOpen 走的是 CSS keyframes qaCardOpen（06-stage.css:1415，both），
        //   拿不到 JS 引用所以没法像 qaSideCascade 那样打 __qaKeep；而且本包裹层
        //   上面先把 #cc-cards 摘进 HOLD 再挂回（:2792/:2809），重挂载会让 Chromium
        //   **重建**这条 CSSAnimation，__qaKeep 就算打了也会丢 —— 只能按 DOM 状态判断。
        //   不跳过的话：点卡头 → 280ms 展开起跑 → 详情接口 20~200ms 返回触发重渲染
        //   → 这里 finish() 把卡体钉在 height:var(--qa-card-h)（占位态 360px）
        //   + overflow:hidden，真实详情下半截被裁掉；300ms 定时器摘 class 时
        //   再瞬间硬跳到完整高度 —— 展开动画一次都没播出来。
        var tgt = (a && a.effect && a.effect.target) || null;
        if (tgt && tgt.closest && tgt.closest('.qa-card-opening, .qa-card-closing')) continue;
        var t = (a.effect && typeof a.effect.getTiming === 'function') ? a.effect.getTiming() : null;
        if (t && t.iterations === Infinity) continue;
        if (a.playState === 'idle' || a.playState === 'finished') continue;
        a.finish();
      } catch (e2) { /* 单个动画不支持 finish 不影响其余 */ }
    }
  }

  // R118：上一次实际渲染过的聊天对象（st.chat）。fillLeft 每次跑完更新。
  // 用来区分「同聊天的列表刷新」（新会话插顶/行重排 → 恢复滚动锚点）与
  // 「切换了聊天对象」（pickChat 会先改 st.chat 再 applyRight → 不恢复，
  // 那份 scrollTop 属于另一个聊天的列表）。只在 applyRightInner / fillLeft
  // 开头读、fillLeft 末尾写 —— 两处 rebuild 路径都先于 fillLeft 或伴随它。
  var ccLastChat = null;

  // R208：显式切换聊天对象的同步窗口 —— pickChat 置位，applyRightInner 内消费。
  // 置位期间的全量重建必须：
  //   ① 不用 state.currentSessionId 把 st.chat 改回旧群（那时 selectSession 还没跑）；
  //   ② 丢弃旧群留在 DETAIL / HOLD 里的详情节点（否则被塞进新群选中卡 → 旧内容一闪）；
  //   ③ 选中卡卡体只放「加载中…」占位，避免末尾 healEmptyBody 再发一次
  //      selectSession（两个请求 / 两个 200ms hintTimer / 二次重建的源头）。
  var ccSwitchingChat = null;
  // R208：HOLD 里 02 详情节点所属的聊天对象（stashSessionNodes 时记下）。
  // 在存档 / 记忆页换了群再切回会话时，这批节点属于旧群，不能挂到新群的卡上。
  var ccHeldChat = null;
  function dropHeldNodes() {
    while (HOLD.firstChild) HOLD.removeChild(HOLD.firstChild);
    ccHeldChat = null;
  }

  // ── R209（2026-11-13）：把「切聊天对象的首帧 = 选中卡已展开」做成同步不变量 ──
  //  用户复现：切左栏聊天 → 右栏先出现「整列卡片全折叠」，过一拍第一张才展开，
  //  看上去像闪了一下。重启后依旧 —— 说明不是旧脚本 / HTTP 缓存，而是 R208 之外
  //  还有两处没约束住：
  //   ① 全量重建后、异步详情回来前的这一帧里，autoFoldTick（runSeen 活跃→终态
  //      迁移）与 refreshCards 的补卡（buildCard 传 selId=null，新建卡一律折叠）
  //      都可能把选中卡留成 collapsed；随后 renderSessionDetail 包裹层的
  //      wantExpand / madeBody 才把它掀开 —— 两帧之间正是「全折叠 → 第一张展开」。
  //   ② 即使折叠态没错，R208 的占位是 .empty-hint，06-stage.css:902 给它
  //      `min-height:0; padding:24px 12px`，只有几十像素高；真详情（系统提示 +
  //      本次输入）常有 600~800px，内容一到，下面 8 张卡被整体推下去 —— 观感
  //      同样是「突然展开」。
  //  对策：切换窗口内，在每个同步回合的末尾强制选中卡展开且带卡体（seal），
  //  并把上一张展开卡体的高度带到新占位上，让首帧就占住最终版面。异步详情
  //  只替换卡体内容，不再改折叠态、不再改列表总高。
  var ccSwitchSealUntil = 0;   // 切换窗口（ms 时间戳）：仅此窗口内轮询刷新也执行 seal

  /** 首帧证据：万一仍闪，window.__ccDump() 可直接贴出每一帧的真实折叠态，
   *  不用再靠沙箱推断。纯诊断，任何异常都不许打断渲染。 */
  function ccSnapshot(cards, selId, tag, sealed) {
    try {
      var all = cards ? cards.querySelectorAll('.bp-card[data-sid]') : [];
      var first = all[0] || null;
      var fb = first ? first.querySelector('.bs-cb') : null;
      var rec = {
        t: Math.round(performance.now()),
        tag: tag || '',
        sel: String(selId == null ? '' : selId),
        total: all.length,
        expanded: cards ? cards.querySelectorAll('.bp-card[data-sid]:not(.collapsed)').length : 0,
        firstCollapsed: !!(first && first.classList.contains('collapsed')),
        firstBodyPx: fb ? Math.round(fb.getBoundingClientRect().height) : 0,
        sealed: !!sealed
      };
      var buf = window.__ccTrace || (window.__ccTrace = []);
      buf.push(rec);
      if (buf.length > 80) buf.shift();
    } catch (e) { /* 诊断失败不影响渲染 */ }
  }
  window.__ccDump = function () { return JSON.stringify(window.__ccTrace || [], null, 2); };
  // 没有 DevTools 也能取证：Alt+Shift+D 弹可复制的轨迹文本框（产品逻辑零参与）。
  document.addEventListener('keydown', function (e) {
    if (e.altKey && e.shiftKey && (e.key === 'D' || e.key === 'd')) {
      try { window.prompt('R209 首帧轨迹（Ctrl+C 复制后发我）', window.__ccDump()); } catch (e2) { /* 忽略 */ }
    }
  });

  /** 同步回合末尾：保证选中卡此刻就是展开态、且有卡体。 */
  function ccSealSelected(cards, selId, tag) {
    if (!cards || selId == null || selId === '') return;
    var all = cards.querySelectorAll('.bp-card[data-sid]');
    var selCard = null;
    for (var i = 0; i < all.length; i++) {
      if (all[i].dataset.sid === String(selId)) { selCard = all[i]; break; }
    }
    var changed = false;
    if (selCard) {
      if (selCard.classList.contains('collapsed')) {
        selCard.classList.remove('collapsed');
        changed = true;
      }
      // refreshCards 补出来的选中卡没有卡体 —— 补一个「加载中…」占位盒，
      // 避免它被 02 的 madeBody 分支在下一拍才掀开（那正是两步跳变）。
      if (!selCard.querySelector('.bs-cb')) {
        selCard.appendChild(loadingBody());
        changed = true;
      }
    }
    ccSnapshot(cards, selId, tag, changed);
  }

  // R122-B：自动跟随「用户接管」暂停。治「用户正在读旧卡，每个新会话都把
  // 当前选中切走」（autoFollowRunning 默认 true，02 的 session-start 每次都
  // selectSession 活跃会话）。规则：用户手动选择（点卡头 / 点左栏聊天）后
  // CC_PAUSE_MS 内，**系统发起**的 selectSession 直接跳过 —— 选择留在用户
  // 正在读的会话上；新会话卡照常出现在列表里（refreshCards 增量补卡），
  // 只是不抢选择。暂停窗口从最后一次手动选择起算，用户持续操作就顺延。
  // ccFromUserClick 区分「用户点出来的 selectSession」与系统调用方
  // （02 自动跟随 / autoFoldTick / activate 默认选）。
  var CC_PAUSE_MS = 60000;
  var ccUserPickAt = 0;
  var ccFromUserClick = null;
  // R119：右栏滚动锚定（治「新消息到达被弹回顶部」，R118 没治干净的那版）。
  //
  // R118 为什么没挡住：回退分支（新会话的卡还不存在 → 全量重建）里，
  // 02 的 rd.apply 先 `detail.innerHTML = 整串` 把 DETAIL 连骨架一起清掉、
  // scrollTop 归零，**然后**才 applyRight(true) —— 锚点抓到时已经是 0，
  // `sdTop0 > 4` 不成立，恢复被跳过。所以锚点必须在清空**之前**抓。
  //
  // 三个抓锚入口（谁可能引发清空/重建，谁负责在动手前抓）：
  //   ① 详情包裹层回退分支：rd.apply 之前（主路径：新会话 + 自动跟随）；
  //   ② selectSession 包裹层入口：覆盖详情 >200ms 时 02 延迟占位的清空；
  //   ③ applyRightInner 入口：R122-C3 —— 骨架健在（#cc-cards 还在，DETAIL
  //      内容完好、scrollTop 是实时有效位置）就 force 重抓；骨架没了（已被
  //      02 的占位/重建清空）才非强制抓，沿用 ①/② 已抓好的好锚点。
  // 统一在 applyRightInner 末尾（autoFoldTick 之后）restoreScrollAnchor() 消费。
  // 守卫：同一聊天 + 15 秒内 + 用户原本不在顶部（scrollTop>4）。切了聊天 /
  // 陈年旧锚点一律丢弃 —— 别把用户拽到莫名其妙的位置。
  // ⚠️ force 参数：入口②（用户点击 selectSession）与入口③的骨架健在分支传
  //    true —— 抓取时机的滚动位置实时有效，永远重新抓；入口① 与入口③的
  //    骨架已失分支传默认值 —— DETAIL 可能已被 02 的占位清空，此刻再抓只能
  //    抓到 0，会把好锚点覆盖没，已有 TTL 内的新锚点就沿用。
  // ⚠️ TTL 5s → 15s（R122-C3）：慢接口场景（详情 >200ms 才落）下，从「抓锚」
  //    到「重建完恢复」可能跨过好几步异步，5 秒太紧，锚点会在恢复前就过期。
  var CC_ANCHOR_TTL = 15000;
  var ccAnchor = null;
  function captureScrollAnchor(force) {
    if (!force && ccAnchor && Date.now() - ccAnchor.at <= CC_ANCHOR_TTL && ccAnchor.chat === st.chat) return;
    ccAnchor = null;
    try {
      if (!active || tabNow() !== 'sessions') return;
      if (ccLastChat !== st.chat) return;          // 切了聊天 = 另一份列表，不锚
      var top = DETAIL.scrollTop;
      if (top > 4) ccAnchor = { top: top, h: DETAIL.scrollHeight, chat: st.chat, at: Date.now() };
    } catch (e) { ccAnchor = null; }
  }
  function restoreScrollAnchor() {
    var a = ccAnchor;
    ccAnchor = null;
    if (!a) return;
    if (a.chat !== st.chat || Date.now() - a.at > CC_ANCHOR_TTL) return;
    var d = 0;
    try { d = DETAIL.scrollHeight - a.h; } catch (e) { d = 0; }
    try { DETAIL.scrollTop = a.top + (d > 0 ? d : 0); } catch (e) { /* 忽略 */ }
  }

  // ── 小工具 ─────────────────────────────────────────────────────────────
  function S() { try { return (state && state.sessions) || []; } catch (e) { return []; } }
  function tabNow() { try { return state.tab || 'sessions'; } catch (e) { return 'sessions'; } }
  // ⚠️（2026-10-17 修 L2）原实现是
  //     `typeof esc === 'function' ? esc(s) : String(s == null ? '' : s)`
  //   —— 它把转义这件事**跨文件依赖**在 00-core.js 的 esc 上。那个文件一旦加载失败
  //   或顶层异常中断（本文件比它晚执行，19 个脚本按序 defer），兜底分支就会把
  //   **完全未转义**的字符串交给 innerHTML / 属性拼接：群名、会话标题、图片 URL
  //   里塞一段 `<img src=x onerror=...>` 就是可执行代码。
  //   本文件里被 esc2 包住的有群名、会话标题、头像 URL、状态文案等十余处，
  //   全都在 HTML 字符串里拼 —— 静默退化 = 静默 XSS。
  //   正确写法是像 14-chrome.js 的 escH 那样**本文件独立实现**（那才是同项目范本）。
  //   行为与 00-core.js 的 esc 完全一致，所以正常路径下没有任何变化。
  function esc2(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function kindOf(k) { return /^private:/.test(String(k || '')) ? 'p' : 'g'; }
  function isLive(s) { return s && (s.status === 'running' || s.status === 'waiting'); }

  function chatDisplayName(key) {
    var n = '';
    try { n = typeof chatNameOf === 'function' ? chatNameOf(key) : ''; } catch (e) { n = ''; }
    n = String(n || '').trim();
    if (n) return n;
    var m = /:(\d+)$/.exec(String(key || ''));
    return (kindOf(key) === 'p' ? '私聊 ' : '群 ') + (m ? m[1] : String(key || ''));
  }
  function avLabel(name) { return firstGrapheme(name, '?'); }

  /* ═══ 真实 QQ 头像（r34；2026-11-05 私聊改本地缓存）═══
       群   → https://p.qlogo.cn/gh/<群号>/<群号>/100（群头像只能走 gh）
       私聊 → /api/avatar/<QQ号>?s=100（R185 的磁盘缓存端点，与存档 / 记忆页统一）
     ⚠️ 群头像**不能**用 b=qq&nk=群号 —— 那是个人接口，对群号返回 404。
     ⚠️ /api/avatar 只认 40/100/140/640，非白名单尺寸收敛到 100，避免 404
        触发首字兜底（群头像的 gh 接口不受此限制）。
     拿不到 id（非纯数字的 key）时返回 ''，由调用方退回首字。 */
  function qqAvatarUrl(chatKey, size) {
    var m = /^(group|private):(\d{5,12})$/.exec(String(chatKey || ''));
    if (!m) return '';
    var id = m[2];
    var s = size || 100;
    if (m[1] === 'group') return 'https://p.qlogo.cn/gh/' + id + '/' + id + '/' + s;
    var localSize = [40, 100, 140, 640].indexOf(Number(s)) >= 0 ? Number(s) : 100;
    return withConsoleToken('/api/avatar/' + id + '?s=' + localSize);
  }

  /* 头像方块：<img> + 首字兜底。
     ⚠️ 不能用内联 onerror —— CSP script-src 'self' 会拦内联事件，
     必须渲染后用 addEventListener 绑 error（与 05-memory-settings.js 同因）。 */
  function avHtml(chatKey, name, cls) {
    var fb = esc2(avLabel(name));
    var url = qqAvatarUrl(chatKey, 100);
    if (!url) return '<span class="bp-av' + (cls ? ' ' + cls : '') + '"><span class="av-l">' + fb + '</span></span>';
    return '<span class="bp-av' + (cls ? ' ' + cls : '') + '" data-avk="' + esc2(chatKey) + '">' +
      '<img class="av-img" src="' + esc2(url) + '" alt="" loading="lazy" referrerpolicy="no-referrer" />' +
      '<span class="av-l av-fb" hidden>' + fb + '</span></span>';
  }
  /* 把首字兜底揭开：img 加载成功 → 藏首字；失败 → 藏 img、显首字。
     用 event delegation 绑在长期容器上（W_LIST 会被整体重绘，不能逐节点绑）。
     ⚠️ 必须用捕获（true）：error 事件不冒泡，默认监听收不到。 */
  function bindAvatarFallback(root) {
    if (!root || root.__avBound) return;
    root.__avBound = true;
    root.addEventListener('error', function (e) {
      var im = e.target;
      if (!im || im.tagName !== 'IMG' || !im.classList.contains('av-img')) return;
      var box = im.parentNode;
      var fb = box && box.querySelector('.av-fb');
      im.style.display = 'none';
      if (fb) fb.hidden = false;
    }, true);
  }

  function dur(s) {
    var a = Number(s.startedAt) || 0, b = Number(s.endedAt) || 0;
    if (!a || !b || b < a) return '';
    return ((b - a) / 1000).toFixed(1) + 's';
  }
  function statusText(s) {
    try { return (STATUS_LABEL && STATUS_LABEL[s.status]) || s.status || '-'; } catch (e) { return s.status || '-'; }
  }

  /** 按 chatKey 去重成「聊天对象」，顺序 = 最近有会话的排前面。
   *  2026-11-12 合并「聊天花名册」（state.knownChats，来自 /api/sessions）：
   *  会话文件按 keepSessionFiles 滚动清理，只看会话的话，群里没新会话
   *  它就会从左栏消失（用户实测的"列表消失"bug）。花名册里的群没有近期
   *  会话时排后面、行上标"无近期会话"，点开右栏保持原样。 */
  function chatGroups() {
    var map = {}, out = [];
    // 存档页 / 记忆页的筛选数据：按 chatKey 合并进组。
    var unreadMap = {}, memMap = {}, lastMap = {};
    try {
      (state.chats || []).forEach(function (c) {
        if (!c || !c.key) return;
        unreadMap[c.key] = Number(c.unread) || 0;
        lastMap[c.key] = String(c.lastText || '');
      });
      (state.memoryFiles || []).forEach(function (f) {
        if (f && f.chatKey) memMap[f.chatKey] = f;
      });
    } catch (e) { /* 数据未就绪：按 0 处理 */ }
    var memBusy = {};
    try { memBusy = (state && state.consolidating) || {}; } catch (e) { memBusy = {}; }
    function memState(k) {
      var f = memMap[k] || {};
      return {
        has: Number(f.impressionCount) > 0 || Number(f.memberCount) > 0,
        busy: !!(f.consolidating || memBusy[k])
      };
    }
    S().forEach(function (s) {
      var k = s && s.chatKey; if (!k) return;
      var g = map[k];
      if (!g) {
        var m = memState(k);
        g = map[k] = { key: k, kind: kindOf(k), name: chatDisplayName(k), total: 0, active: 0, running: 0, waiting: 0, error: 0, unread: unreadMap[k] || 0, memHas: m.has, memBusy: m.busy, archiveLast: lastMap[k] || '', last: '', newest: -1, newestId: null, newestStatus: '' };
        out.push(g);
      }
      g.total++;
      if (isLive(s)) g.active++;
      if (s.status === 'running') g.running++;
      else if (s.status === 'waiting') g.waiting++;
      else if (s.status === 'error') g.error++;
      var t = Number(s.startedAt) || 0;
      if (t > g.newest) {
        g.newest = t; g.newestId = s.id;
        // 2026-11-28：记下**最新一次**会话的状态。失败筛选按它判断，避免
        // 一条很久以前失败、后来一直正常的会话永远把聊天挂在“出错”里。
        g.newestStatus = String(s.status || '');
        g.last = String(s.trigger || s.triggerSummary || '').replace(/\s+/g, ' ').trim().slice(0, 42);
      }
    });
    // 花名册兜底：有会话记录的群已经建过条目（map 命中直接跳过），
    // 只补"最近没有会话"的群 —— 它们在会话滚动窗口里已经没有记录了。
    var known = null;
    try { known = (state && state.knownChats) || null; } catch (e) { known = null; }
    if (known && known.length) {
      for (var i = 0; i < known.length; i++) {
        var kc = known[i]; var k = kc && kc.chatKey;
        if (!k || map[k]) continue;
        var m = memState(k);
        out.push(map[k] = {
          key: k, kind: kindOf(k), name: chatDisplayName(k),
          total: 0, active: 0, running: 0, waiting: 0, error: 0,
          unread: unreadMap[k] || 0, memHas: m.has, memBusy: m.busy, archiveLast: lastMap[k] || '', last: lastMap[k] || '',
          newest: Number(kc.lastSessionAt) || 0, newestId: null,
          knownOnly: true
        });
      }
    }
    // 2026-11-26：存档 / 记忆里可能有的会话，从来没有产生过 session（没有触发过机器人），
    //   只靠 knownChats 会漏掉它们。把 state.chats / state.memoryFiles 的键补进来，
    //   否则“只看未读 / 有印象”等筛选连目标都看不到。
    var addOnly = function (k) {
      if (!k || map[k]) return;
      var m = memState(k);
      out.push(map[k] = {
        key: k, kind: kindOf(k), name: chatDisplayName(k),
        total: 0, active: 0, running: 0, waiting: 0, error: 0,
        unread: unreadMap[k] || 0, memHas: m.has, memBusy: m.busy,
        archiveLast: lastMap[k] || '', last: lastMap[k] || '', newest: 0, newestId: null, knownOnly: true
      });
    };
    try {
      (state.chats || []).forEach(function (c) { if (c) addOnly(c.key); });
      (state.memoryFiles || []).forEach(function (f) { if (f) addOnly(f.chatKey); });
    } catch (e) { /* 数据未就绪：忽略 */ }
    out.sort(function (a, b) { return b.newest - a.newest; });
    return out;
  }
  function sessionsOf(key) {
    return S().filter(function (s) { return s && s.chatKey === key; })
      .sort(function (a, b) { return (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0); });
  }

  /** 左栏按状态筛选时，右栏要展开的那一条（2026-11-26）。
   *  原来固定展开最新一条：点「失败」群后，最新一条可能是运行中/等待，
   *  用户看到的和筛选条件对不上。现在优先选最新一条同状态会话；找不到再退回最新。 */
  function sessionForFilter(list, status) {
    var arr = Array.isArray(list) ? list : [];
    if (!arr.length) return null;
    var want = String(status || 'all');
    if (want === 'running' || want === 'waiting' || want === 'error') {
      var hit = arr.find(function (s) { return s && s.status === want; });
      if (hit) return hit;
    }
    return arr[0];
  }

  // ── 左栏 ───────────────────────────────────────────────────────────────
  var W_SEARCH = null, W_LIST = null, W_ACTS = null;
  // R114：左栏骨架的常驻节点引用（fillLeft 增量 reconcile 用，见 fillLeft 注释）。
  // 它们全是 W_LIST 的直接子节点 —— 特别是「页面」.bp-sec 必须保持 first-child：
  // style.css 有 #cc-left > .bp-sec:first-child 的上间距覆写（约 8092 行）。
  var W_SEC_PAGE = null, W_NAVS = null, W_SEC_G = null, W_SEC_P = null;
  var W_ROWS_G = null, W_ROWS_P = null, W_EMPTY = null;
  var W_CC_IND = null;   // 会话行的滑动蓝条（和设置 / 侧栏选中条同一套手感）
  var W_CC_NAV_IND = null;   // 顶部「会话 / 存档 / 记忆」页导航的滑动蓝条
  var ccFilterIndReady = false;   // 筛选 chip 的滑动胶囊是否已完成首次定位
  var splitterResizeHandler = null;   // 窗口 resize 监听：deactivate 时必须摘掉，避免叠加

  /** 左栏拖宽（2026-11-26）：桌面端聊天名/最后一句经常被省略，
   *  固定 286px 不够用；拖一次就记住。双击分隔条复位。 */
  function initSplitter() {
    if (!LIST || !DETAIL) return;
    // 上一次 activate 留下的 resize 监听先摘掉；否则每次开关全屏页都会多一条，
    // 而且旧闭包捕获的是已经被 remove 掉的旧 LIST。
    if (splitterResizeHandler) {
      window.removeEventListener('resize', splitterResizeHandler);
      splitterResizeHandler = null;
    }
    if (document.getElementById('cc-splitter')) return;
    var host = LIST.parentElement;
    if (!host) return;
    var sp = document.createElement('div');
    sp.id = 'cc-splitter';
    sp.className = 'cc-splitter';
    sp.title = '拖动调整左栏宽度，双击复位';
    sp.setAttribute('role', 'separator');
    sp.setAttribute('aria-orientation', 'vertical');
    sp.setAttribute('aria-label', '调整左栏宽度');
    host.classList.add('has-cc-splitter');
    host.insertBefore(sp, LIST.nextSibling);

    var MIN = 220, MAX = 460, DEFAULT = 286;
    function maxNow() { return Math.max(MIN + 40, Math.min(MAX, innerWidth - 360)); }
    // 用户**偏好**宽度：窗口变窄时只把显示宽度夹小，不覆盖偏好；窗口再变大时恢复。
    // 旧实现 resize 时 apply(当前宽度)，一次缩窗就会把 400 永久夹成 220。
    var preferredW = DEFAULT;
    try { preferredW = Number(localStorage.getItem('ccLeftWidth')) || DEFAULT; } catch (e) { preferredW = DEFAULT; }
    function apply(w, remember = false) {
      var width = Math.max(MIN, Math.min(maxNow(), Math.round(Number(w) || DEFAULT)));
      LIST.style.width = width + 'px';
      LIST.style.flex = '0 0 ' + width + 'px';
      sp.setAttribute('aria-valuemin', String(MIN));
      sp.setAttribute('aria-valuemax', String(maxNow()));
      sp.setAttribute('aria-valuenow', String(width));
      if (remember) preferredW = width;
      return width;
    }
    apply(preferredW);

    sp.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;
      e.preventDefault();
      var startX = e.clientX;
      var startW = LIST.getBoundingClientRect().width;
      try { sp.setPointerCapture(e.pointerId); } catch (e2) { /* ignore */ }
      document.body.classList.add('cc-resizing');
      function move(ev) { apply(startW + ev.clientX - startX); }
      var done = false;
      function up() {
        if (done) return;
        done = true;
        sp.removeEventListener('pointermove', move);
        sp.removeEventListener('pointerup', up);
        sp.removeEventListener('pointercancel', up);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
        document.body.classList.remove('cc-resizing');
        var w = apply(LIST.getBoundingClientRect().width, true);
        try { localStorage.setItem('ccLeftWidth', String(w)); } catch (e3) { /* ignore */ }
      }
      sp.addEventListener('pointermove', move);
      sp.addEventListener('pointerup', up, { once: true });
      sp.addEventListener('pointercancel', up, { once: true });
      // 指针在窗口外松开 / 指针捕获丢失时，窗口级 up 兜底，避免 body 永远卡在 cc-resizing。
      window.addEventListener('pointerup', up, { once: true });
      window.addEventListener('pointercancel', up, { once: true });
    });
    sp.addEventListener('dblclick', function () {
      var w = apply(DEFAULT, true);
      try { localStorage.setItem('ccLeftWidth', String(w)); } catch (e) { /* ignore */ }
    });
    splitterResizeHandler = function () {
      // 全屏页隐藏/未布局时 getBoundingClientRect 宽 0，绝不能拿它当新偏好。
      if (!LIST.getClientRects().length) return;
      apply(preferredW);
      // 左栏宽度变化后筛选 chip 可能换行，滑动胶囊 / 蓝条重新量一次。
      try { syncCcInd(false); syncCcFilterInd(false); } catch (e) { /* 未初始化时忽略 */ }
    };
    window.addEventListener('resize', splitterResizeHandler);
  }

  /** 关闭全屏页时把分隔条和它的 resize 监听一起收掉；下次 activate 重新按偏好宽度建。 */
  function disposeSplitter() {
    if (splitterResizeHandler) {
      window.removeEventListener('resize', splitterResizeHandler);
      splitterResizeHandler = null;
    }
    // 拖拽中关闭全屏页：指针 up 可能永远不会落到旧分隔条上，别把整页
    // 卡在 resize 光标 / 禁止选中状态。
    try { document.body.classList.remove('cc-resizing'); } catch { /* ignore */ }
    var sp = document.getElementById('cc-splitter');
    if (!sp) return;
    var host = sp.parentElement;
    try { sp.remove(); } catch { /* ignore */ }
    if (host) host.classList.remove('has-cc-splitter');
  }

  function buildStatic() {
    if (W_SEARCH) return;
    W_SEARCH = document.createElement('div');
    W_SEARCH.id = 'cc-search-wrap';
    W_SEARCH.setAttribute('data-cc', '1');
    W_SEARCH.innerHTML =
      '<div class="bp-search" id="cc-search">' +
        '<svg class="bp-mag" viewBox="0 0 1040 1040" aria-hidden="true"><path d="' + ICON_MAG + '"/></svg>' +
        '<input id="cc-q" type="text" placeholder="搜索群 / 好友（Ctrl+K）" maxlength="50" autocomplete="off" aria-label="搜索会话（也匹配最近一条消息）" title="搜索群 / 好友，也匹配最近一条消息（快捷键 Ctrl+K / /）">' +
        '<button class="bp-clear" id="cc-clear" type="button" title="清空" aria-label="清空">' +
          '<svg viewBox="0 0 20 20"><path d="' + ICON_X + '" fill="currentColor" stroke="none"/></svg></button>' +
      '</div>' +
      '<div class="cc-filter" id="cc-filter" role="group" aria-label="筛选聊天">' +
        '<span class="cc-filter-set" data-cc-set="sessions">' +
          '<button type="button" class="filter-chip on" data-cc-status="all" title="显示全部聊天">全部</button>' +
          '<button type="button" class="filter-chip" data-cc-status="running" title="显示有运行中会话的聊天">运行中</button>' +
          '<button type="button" class="filter-chip" data-cc-status="waiting" title="当前没有运行中会话、有等待中会话的聊天">等待中</button>' +
          '<button type="button" class="filter-chip" data-cc-status="error" title="最近一次处理出错，且当前没有运行/等待会话的聊天">出错</button>' +
        '</span>' +
        '<span class="cc-filter-set" data-cc-set="chats" hidden>' +
          '<button type="button" class="filter-chip on" data-cc-chat="all">全部</button>' +
          '<button type="button" class="filter-chip" data-cc-chat="unread">只看未读</button>' +
        '</span>' +
        '<span class="cc-filter-set" data-cc-set="memory" hidden>' +
          '<button type="button" class="filter-chip on" data-cc-mem="all">全部</button>' +
          '<button type="button" class="filter-chip" data-cc-mem="has">有印象</button>' +
          '<button type="button" class="filter-chip" data-cc-mem="busy">整理中</button>' +
        '</span>' +
      '</div>';

    W_LIST = document.createElement('div');
    W_LIST.id = 'cc-left';
    W_LIST.setAttribute('data-cc', '1');

    // R114：左栏骨架**一次建成**，之后 fillLeft 只做增量 reconcile（见 fillLeft 注释）。
    // 全部是 W_LIST 直接子节点：行容器是裸 div（CSS 全按类选，无结构依赖），
    // 两个 .bp-sec 头与 .bp-empty 常驻、只切 hidden，nav 三项常驻、只切 .on。
    W_SEC_PAGE = document.createElement('div');
    W_SEC_PAGE.className = 'bp-sec';
    W_SEC_PAGE.textContent = '换个角度看';
    W_LIST.appendChild(W_SEC_PAGE);
    W_NAVS = {};
    // 萌新化：三个导航各挂一句「这一页是干什么的」—— 裸名词对小白是黑话
    [['sessions', '会话', ICON_SESSIONS, '会话＝机器人最近怎么应答的（每次触发一条记录）'],
     ['chats', '存档', ICON_CHATS, '存档＝这个群聊过的所有消息'],
     ['memory', '记忆', ICON_MEMORY, '记忆＝机器人记住的群友特点']].forEach(function (p) {
      var n = document.createElement('div');
      n.className = 'bp-nav';
      n.setAttribute('role', 'button');
      n.tabIndex = 0;
      n.dataset.goto = p[0];
      n.title = p[3];
      n.innerHTML = '<span class="bp-radio"></span>' +
        '<svg class="bp-nav-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="' + p[2] + '" stroke-linejoin="round" stroke-linecap="round"/></svg>' +
        '<span class="bp-nav-t">' + p[1] + '</span>';
      W_NAVS[p[0]] = n;
      W_LIST.appendChild(n);
    });
    W_SEC_G = document.createElement('div');
    W_SEC_G.className = 'bp-sec';
    W_SEC_G.innerHTML = '群聊<span class="cc-cnt" id="cc-cnt"></span>';
    W_LIST.appendChild(W_SEC_G);
    W_ROWS_G = document.createElement('div');
    W_ROWS_G.id = 'cc-rows-g';
    W_LIST.appendChild(W_ROWS_G);
    W_SEC_P = document.createElement('div');
    W_SEC_P.className = 'bp-sec';
    W_SEC_P.textContent = '私聊';
    W_LIST.appendChild(W_SEC_P);
    W_ROWS_P = document.createElement('div');
    W_ROWS_P.id = 'cc-rows-p';
    W_LIST.appendChild(W_ROWS_P);
    W_EMPTY = document.createElement('div');
    W_EMPTY.className = 'bp-empty';
    W_EMPTY.textContent = '还没有聊天记录——机器人加入群聊后会自动出现在这里';
    W_LIST.appendChild(W_EMPTY);
    // 会话行 / 页导航的选中蓝条不再由每行 ::before 弹一下，改成单独一条滑动指示器。
    W_CC_IND = document.createElement('span');
    W_CC_IND.className = 'cc-ind';
    W_CC_IND.setAttribute('aria-hidden', 'true');
    W_LIST.appendChild(W_CC_IND);
    W_CC_NAV_IND = document.createElement('span');
    W_CC_NAV_IND.className = 'cc-ind cc-nav-ind';
    W_CC_NAV_IND.setAttribute('aria-hidden', 'true');
    W_LIST.appendChild(W_CC_NAV_IND);

    W_ACTS = document.createElement('div');
    W_ACTS.id = 'cc-actions';
    W_ACTS.setAttribute('data-cc', '1');
    W_ACTS.innerHTML =
      '<div class="bp-sec">快捷操作</div>' +
      '<button class="bp-act" type="button" data-cc-act="broadcast" title="给选中的群/私聊批量发送一条消息">' +
        '<svg viewBox="0 0 24 24"><path d="' + ICON_MEGA + '"/></svg><span>给多个群发同一条消息</span></button>' +
      '<button class="bp-act bp-act--danger" type="button" data-cc-act="clear" title="清空全部已结束的会话记录（运行中/等待中的会保留）">' +
        '<svg viewBox="0 0 24 24"><path d="' + ICON_BROOM + '"/></svg><span>清理已结束的记录（进行中的会保留）</span></button>';

    LIST.insertBefore(W_ACTS, LIST.firstChild);
    LIST.insertBefore(W_LIST, W_ACTS);
    LIST.insertBefore(W_SEARCH, W_LIST);

    // 逐条会话行与分页提示不展示：新的左栏列的是「聊天对象」，不是「会话」
    var items = document.getElementById('session-items');
    var more = document.getElementById('session-more');
    var head = LIST.querySelector('.list-head');
    if (items) items.classList.add('cc-hide');
    if (more) more.classList.add('cc-hide');
    if (head) head.classList.add('cc-hide');

    // 事件：全部委托到三个容器上（内部会整体重绘，不能逐个绑定）
    W_SEARCH.addEventListener('input', function (e) {
      if (e.target && e.target.id === 'cc-q') {
        st.q = String(e.target.value || '').trim().toLowerCase();
        var c = document.getElementById('cc-clear');
        if (c) c.dataset.show = st.q ? '1' : '0';
        fillLeft();
      }
    });
    W_SEARCH.addEventListener('click', function (e) {
      var chip = e.target.closest && e.target.closest('[data-cc-status],[data-cc-chat],[data-cc-mem]');
      if (chip) {
        if (chip.dataset.ccStatus !== undefined) st.status = chip.dataset.ccStatus || 'all';
        else if (chip.dataset.ccChat !== undefined) st.chatFilter = chip.dataset.ccChat || 'all';
        else if (chip.dataset.ccMem !== undefined) st.memFilter = chip.dataset.ccMem || 'all';
        fillLeft();
        return;
      }
      if (!e.target.closest || !e.target.closest('#cc-clear')) return;
      var q = document.getElementById('cc-q');
      if (q) { q.value = ''; q.focus(); }
      // 2026-11-26 终审（P3）：清空后必须把 × 收起来。旧实现只清 value，按钮
      //   仍带着 data-show="1" 留在输入框里（要再敲一个字符才消失）。
      var cbtn = document.getElementById('cc-clear');
      if (cbtn) cbtn.dataset.show = '0';
      st.q = '';
      fillLeft();
    });
    // 2026-11-26：搜索框键盘闭环（Esc 清空 / Enter 打开第一个结果）。
    // 之前只能鼠标点 ×、点行；键盘用户按 Esc/Enter 毫无反应。
    W_SEARCH.addEventListener('keydown', function (e) {
      if (!e.target || e.target.id !== 'cc-q') return;
      if (e.key === 'Escape') {
        e.preventDefault();
        var qi = document.getElementById('cc-q');
        if (qi) qi.value = '';
        var cb = document.getElementById('cc-clear');
        if (cb) cb.dataset.show = '0';
        st.q = '';
        fillLeft();
        return;
      }
      if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
      if (!st.q) return;                       // 空搜索按 Enter 不动作
      var first = W_LIST.querySelector('#cc-rows-g .bp-row, #cc-rows-p .bp-row');
      if (first) { e.preventDefault(); first.click(); }
    });
    W_LIST.addEventListener('click', function (e) {
      var row = e.target.closest && e.target.closest('.bp-row');
      if (row) { pickChat(row.dataset.chat); return; }
      var nav = e.target.closest && e.target.closest('.bp-nav');
      if (nav) gotoPage(nav.dataset.goto);
    });
    // 2026-10-23 修复：这些行是 role="button" + tabindex="0"（见下方 bp-nav 与 chatRow），
    //   但此前只挂了 click 委托 —— 键盘 Tab 能聚焦到会话行，按回车/空格毫无反应，
    //   全项目也没有 Enter→click 的兜底（grep 过所有 key === 'Enter'）。
    //   只接管「焦点正好落在行本身」的情况：焦点在行内按钮/输入框上时不抢，
    //   否则会和行内控件自己的键盘行为打架。直接 t.click() 复用上面那条委托。
    W_LIST.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      var t = e.target;
      if (!t || !t.classList) return;
      // 焦点必须在行本身（不是行内的按钮/文字），否则会和行内控件抢键
      var isRow = t.classList.contains('bp-row') || t.classList.contains('bp-nav');
      if (!isRow) return;
      e.preventDefault();
      t.click();
    });
    W_ACTS.addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('[data-cc-act]');
      if (!b) return;
      var id = b.dataset.ccAct === 'broadcast' ? 'session-broadcast-btn' : 'session-clear-btn';
      var orig = document.getElementById(id);
      if (orig) orig.click();               // 复用原有逻辑与确认弹窗，不另写一份
    });
  }

  function chatRow(g) {
    // 花名册里"近期没有会话"的群：没有 total/last 可显示，明确标出来，
    // 免得用户以为 0 个会话是数据丢了（这正是这个兜底要修的观感问题）。
    var pill = g.knownOnly
      ? '<span class="cc-pill cc-gray">无近期会话</span>'
      : g.active
        ? '<span class="cc-pill cc-running">' + g.active + ' 个进行中</span>'
        : '<span class="cc-pill cc-gray">' + g.total + ' 次处理</span>';
    return '<div class="bp-row chat-row' + (g.key === st.chat ? ' on' : '') + '" data-chat="' + esc2(g.key) + '" role="button" tabindex="0">' +
      avHtml(g.key, g.name) +
      '<span class="bp-rl"><span class="bp-rt">' + esc2(g.name) + '</span>' +
      '<span class="bp-ri">' + esc2(g.last || (g.knownOnly ? '—' : '—')) + '</span></span>' +
      pill + '</div>';
  }

  /**
   * 左栏渲染：**增量 reconcile**，不再整体 innerHTML 重建。
   *
   * 背景（2026-10-14 用户复现）：这里原来是 `W_LIST.innerHTML = <整串 HTML>`，
   * 而它被包在 renderSessionList 外面（见文件末 wrap）——会话页每次刷新
   * （SSE session-update/start/end、轮询 loadSessions、状态轮询）都会把
   * 导航 + 全部聊天行推倒重画：容器滚动位置清零（整列跳一下）、悬停/选中态闪、
   * 头像 img 重新加载。群越活跃闪得越频繁，用户报「有新对话出现会话选择界面
   * 就会刷新导致页面闪烁」。
   *
   * 现在骨架常驻（buildStatic 建），本函数只做 reconcile：
   *   · nav：只切 .on class；
   *   · 聊天行：按 data-chat 复用节点；data-sig 内容指纹没变就完全不动 DOM，
   *     变了只重建那一行；新增行只插一个节点；消失的行移除；
   *   · 章节头 / 空态提示：常驻，只切 hidden。
   * 容器不换、节点复用 → 滚动位置、悬停态天然保住；只有真正变化的行才重画。
   */
  /**
   * 大屏页顶部标题/副标题跟着左栏子页切换（2026-11-26）。
   *
   * 原来 14-chrome 进入 chat 模式时写死「会话选择 / 左栏选会话 · 右栏看完整过程」，
   * 但左栏还能切「存档 / 记忆」：存档右栏是消息记录、记忆右栏是群友印象，
   * 继续写「看完整过程」会让用户以为没切成功，也让屏幕阅读器读到错误页名。
   */
  function syncBigpageHead(mode) {
    var bp = document.getElementById('bigpage');
    if (!bp || bp.hidden || !bp.classList.contains('mode-chat')) return;
    var META = {
      sessions: ['会话选择', '左栏选聊天对象 · 右栏看每次处理'],
      chats: ['存档', '左栏选聊天对象 · 右栏看消息记录'],
      memory: ['记忆', '左栏选聊天对象 · 右栏看群友印象']
    };
    var meta = META[mode];
    if (!meta) return;
    var t = document.getElementById('bp-title');
    if (t && t.textContent !== meta[0]) t.textContent = meta[0];
    var c = document.getElementById('bp-crumb');
    if (c && c.textContent !== meta[1]) c.textContent = meta[1];
  }
  try { window.__ccSyncBigpageHead = function () { syncBigpageHead(tabNow()); }; } catch (e) { /* 忽略 */ }

  /** 左侧选中蓝条：不在每行 ::before 上弹，改成单独一条按 transform 滑动。
   *  会话行和顶部页导航（会话 / 存档 / 记忆）各一条，与设置左栏
   *  .settings-menu-ind / 二级导航 .sn-ind 同一套手感。 */
  function placeCcInd(ind, act, animate) {
    if (!ind) return;
    if (!act) { ind.style.opacity = '0'; return; }
    // 用 layout offset 而不是 getBoundingClientRect：左栏入场动画会给行
    // translateX(-25px)，按 rect 取左缘会把蓝条定到 -23px（等动画结束行已
    // 回位，条还留在左边外面）。offset 不受 transform 影响。
    var ox = 0, oy = 0, node = act;
    while (node && node !== W_LIST) {
      ox += node.offsetLeft;
      oy += node.offsetTop;
      node = node.offsetParent;
    }
    var y = oy + Math.max(0, (act.offsetHeight - 24) / 2);
    ind.style.left = ox + 'px';   // 对齐行的左缘（含栏内边距）
    var wasHidden = ind.style.opacity !== '1';
    ind.style.opacity = '1';
    if (!animate || wasHidden) {
      ind.classList.add('no-anim');
      ind.style.transform = 'translateY(' + y + 'px)';
      void ind.offsetHeight;
      ind.classList.remove('no-anim');
    } else {
      ind.style.transform = 'translateY(' + y + 'px)';
    }
  }
  function syncCcInd(animate) {
    if (!W_LIST) return;
    if (!W_CC_IND || !W_CC_IND.isConnected) {
      W_CC_IND = document.createElement('span');
      W_CC_IND.className = 'cc-ind';
      W_CC_IND.setAttribute('aria-hidden', 'true');
      W_LIST.appendChild(W_CC_IND);
    }
    if (!W_CC_NAV_IND || !W_CC_NAV_IND.isConnected) {
      W_CC_NAV_IND = document.createElement('span');
      W_CC_NAV_IND.className = 'cc-ind cc-nav-ind';
      W_CC_NAV_IND.setAttribute('aria-hidden', 'true');
      W_LIST.appendChild(W_CC_NAV_IND);
    }
    placeCcInd(W_CC_IND, W_LIST.querySelector('.bp-row.on'), animate);
    placeCcInd(W_CC_NAV_IND, W_LIST.querySelector('.bp-nav.on'), animate);
  }

  /** 筛选 chip 的滑动胶囊：和模块页 .mod-flt 一样，当前选中 chip 的底色
   *  由一条独立指示器滑过去；chip 自身只保留边框 / 文本颜色。 */
  function syncCcFilterInd(animate) {
    var bar = document.getElementById('cc-filter');
    if (!bar) return;
    var ind = bar.querySelector('.cc-flt-ind');
    if (!ind) {
      ind = document.createElement('span');
      ind.className = 'cc-flt-ind';
      ind.setAttribute('aria-hidden', 'true');
      bar.appendChild(ind);
    }
    var chip = bar.querySelector('.cc-filter-set:not([hidden]) .filter-chip.on');
    if (!chip) { ind.style.opacity = '0'; return; }
    var ox = 0, oy = 0, node = chip;
    while (node && node !== bar) {
      ox += node.offsetLeft;
      oy += node.offsetTop;
      node = node.offsetParent;
    }
    ind.style.width = chip.offsetWidth + 'px';
    ind.style.opacity = '1';
    if (!animate || !ccFilterIndReady) {
      ind.classList.add('no-anim');
      ind.style.transform = 'translate(' + ox + 'px,' + oy + 'px)';
      void ind.offsetHeight;
      ind.classList.remove('no-anim');
    } else {
      ind.style.transform = 'translate(' + ox + 'px,' + oy + 'px)';
    }
    ccFilterIndReady = true;
  }

  function fillLeft() {
    if (!W_LIST || !W_ROWS_G || !W_ROWS_P) return;
    var prevCcChat = ccLastChat;
    // R118：左栏滚动锚定——与右栏 ② 同一套补偿。新聊天行插到最顶 / 行重排
    // （"最近有会话的排前面"）会把下面的内容整体推下去，正在翻找旧聊天的
    // 用户被弹回顶部。滚动容器是 #session-list（.list-pane，overflow-y:auto）。
    // 不在顶部（scrollTop>4）才按新增高度补回去；在顶部则保持 0。
    var listTop0 = LIST.scrollTop, listH0 = LIST.scrollHeight;
    // #session-count 是 02-sse-sessions.js 会写的既有节点：保证它在「群聊」头的
    // 计数槽里。它随 deactivate 被还回列表头，再激活时这里搬回来 —— 节点本身
    // 一直在 DOM 里，不像旧实现要靠"先摘出来再挂回"躲 innerHTML 重建。
    var cnt0 = document.getElementById('session-count');
    if (cnt0 && cnt0.parentElement && cnt0.parentElement.id !== 'cc-cnt') {
      var slot0 = document.getElementById('cc-cnt');
      if (slot0) slot0.appendChild(cnt0);
    }

    var gs = chatGroups();
    var q = st.q;
    var mode = tabNow();
    // 顶部标题/副标题跟随当前子页（存档/记忆不能继续显示“看完整过程”）
    try { syncBigpageHead(mode); } catch (e) { /* 忽略 */ }
    var flt = document.getElementById('cc-filter');
    if (flt) {
      flt.querySelectorAll('[data-cc-set]').forEach(function (s) {
        s.hidden = s.dataset.ccSet !== mode;
      });
      flt.querySelectorAll('[data-cc-status]').forEach(function (b) {
        var on = (b.dataset.ccStatus || 'all') === (st.status || 'all');
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      flt.querySelectorAll('[data-cc-chat]').forEach(function (b) {
        var on = (b.dataset.ccChat || 'all') === (st.chatFilter || 'all');
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      flt.querySelectorAll('[data-cc-mem]').forEach(function (b) {
        var on = (b.dataset.ccMem || 'all') === (st.memFilter || 'all');
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }
    var hit = function (g) {
      if (mode === 'sessions') {
        var status = st.status || 'all';
        // 2026-11-28：按优先级做互斥分类（运行中 > 等待中 > 出错），避免一个聊天
        //   同时出现在多个分类里、计数加起来超过“全部”。出错只认**最新一次**
        //   会话，历史失败不会被永久算进来。
        if (status === 'running' && !(g.running > 0)) return false;
        if (status === 'waiting' && (g.running > 0 || !(g.waiting > 0))) return false;
        if (status === 'error' && (g.running > 0 || g.waiting > 0 || g.newestStatus !== 'error')) return false;
      } else if (mode === 'chats') {
        if ((st.chatFilter || 'all') === 'unread' && !(g.unread > 0)) return false;
      } else if (mode === 'memory') {
        var mf = st.memFilter || 'all';
        if (mf === 'has' && !g.memHas) return false;
        if (mf === 'busy' && !g.memBusy) return false;
      }
      if (!q) return true;
      var hay = g.name + ' ' + (mode === 'chats' ? (g.archiveLast || g.last) : g.last) + ' ' + g.key;
      return hay.toLowerCase().indexOf(q) >= 0;
    };
    var g1 = gs.filter(function (g) { return g.kind === 'g' && hit(g); });
    var g2 = gs.filter(function (g) { return g.kind === 'p' && hit(g); });

    var now = tabNow();
    Object.keys(W_NAVS).forEach(function (k) { W_NAVS[k].classList.toggle('on', k === now); });

    W_SEC_G.hidden = !g1.length;
    W_SEC_P.hidden = !g2.length;
    // 空态分流：有搜索词/筛选 = 没匹配；否则 = 真的还没有聊天记录
    var filtering = !!q
      || (mode === 'sessions' && (st.status || 'all') !== 'all')
      || (mode === 'chats' && (st.chatFilter || 'all') !== 'all')
      || (mode === 'memory' && (st.memFilter || 'all') !== 'all');
    W_EMPTY.textContent = filtering ? '没有匹配的聊天' : '还没有聊天记录——机器人加入群聊后会自动出现在这里';
    W_EMPTY.hidden = (g1.length + g2.length) > 0;
    // 2026-12-09：筛选栏右侧的「共 N 个聊天 / 匹配 …」计数标签已移除。
    // 它在会话 / 存档 / 记忆三种模式下长度不同（会话 4 个 chip + 长计数会换行），
    // 把筛选栏从一行挤成两行，下面的列表整体上下跳。筛选结果本身已经用
    // 空态文案解释，不需要再放一行会变长的总数。

    reconcileRows(W_ROWS_G, g1);
    reconcileRows(W_ROWS_P, g2);

    // R118：左栏滚动恢复（补偿新增/重排行的高度，见函数开头的说明）。
    // ccLastChat !== st.chat = 刚切换聊天对象 → 不恢复（另一份列表的位置）。
    if (ccLastChat === st.chat && listTop0 > 4) {
      var listDelta = LIST.scrollHeight - listH0;
      LIST.scrollTop = listTop0 + (listDelta > 0 ? listDelta : 0);
    }
    syncCcInd(!!prevCcChat);
    syncCcFilterInd(ccFilterIndReady);
    ccLastChat = st.chat;   // R118：记账：这份列表已经渲染过了
  }

  /** 把 desired（chatGroups 的过滤结果）同步进 container：复用 / 更新 / 插入 / 移除。 */
  function reconcileRows(container, desired) {
    var want = {};
    desired.forEach(function (g) { want[g.key] = g; });
    // 1) 移除不再出现的行（被搜索词过滤掉 / 该聊天没会话了）
    var old = container.querySelectorAll('.bp-row');
    for (var i = old.length - 1; i >= 0; i--) {
      var k = old[i].getAttribute('data-chat');
      if (!want[k]) old[i].remove();
    }
    // 2) 顺序 + 内容。全量走一遍，但只是移动/比对节点，不重建 DOM。
    var prev = null;
    desired.forEach(function (g) {
      var el = findRow(container, g.key);
      if (!el) {
        el = makeRow(g);
      } else if (el.getAttribute('data-sig') !== rowSig(g)) {
        updateRow(el, g);   // R115：就地更新，别整块换节点 —— 见 updateRow 注释
      }
      el.classList.toggle('on', g.key === st.chat);
      if (prev) { if (prev.nextElementSibling !== el) prev.after(el); }
      else if (container.firstElementChild !== el) container.insertBefore(el, container.firstElementChild);
      prev = el;
    });
  }

  function findRow(container, key) {
    var kids = container.children;
    for (var j = 0; j < kids.length; j++) {
      if (kids[j].getAttribute && kids[j].getAttribute('data-chat') === key) return kids[j];
    }
    return null;
  }

  /** 行内容指纹：名称 / 最近消息 / 进行中数 / 总会话数任一变化 → 重画这一行。
   *  不含选中态（选中只切 class，不值得重建节点）。 */
  function rowSig(g) {
    return [g.key, g.name, g.last, g.active, g.total].join('\u0001');
  }

  function makeRow(g) {
    var d = document.createElement('div');
    d.innerHTML = chatRow(g);
    var row = d.firstElementChild;
    row.setAttribute('data-sig', rowSig(g));
    return row;
  }

  /**
   * 行内容**就地更新**：只改变化的文字与状态胶囊，头像 img 节点绝不碰。
   *
   * 为什么不能整块 replaceWith（2026-10-14 用户复现「只要有新对话就闪一下」）：
   * 聊天行的头像是**真实 QQ 网络头像**（p.qlogo.cn / q1.qlogo.cn，见 avHtml）。
   * 整块换节点 = 重新创建 <img> = 重新拉一次头像 —— 哪怕走 HTTP 缓存也有
   * 一帧空白→显图的过程，新会话到来时那一行就"闪"一下。群越活跃闪得越烦。
   * 结构（头像/名字/最近消息/胶囊）里只有文字会变，逐项 textContent 补丁即可。
   */
  function updateRow(el, g) {
    var rt = el.querySelector('.bp-rt');
    if (rt && rt.textContent !== g.name) rt.textContent = g.name;
    var ri = el.querySelector('.bp-ri');
    var last = g.last || '—';
    if (ri && ri.textContent !== last) ri.textContent = last;
    var pill = el.querySelector('.cc-pill');
    var wantActive = !!g.active;
    var wantText = wantActive ? (g.active + ' 个进行中') : (g.total + ' 次处理');
    if (pill && (pill.textContent !== wantText || pill.classList.contains('cc-running') !== wantActive)) {
      pill.className = 'cc-pill ' + (wantActive ? 'cc-running' : 'cc-gray');
      pill.textContent = wantText;
    }
    el.setAttribute('data-sig', rowSig(g));
  }

  /** 左栏顶部「页面」：会话 / 存档 / 记忆。
   *
   *  ⚠️ 2026-10-09（r26）这里原来是 `switchTab(name)` 就完事 —— 用户报「点了没反应」。
   *  根因：`.bigpage` 是 `position:fixed; inset:0; z-index:60` 的全屏遮罩，切底层
   *  `#view-chats` / `#view-memory` 在遮罩底下发生，肉眼完全看不见。
   *  （实测：点「存档」后 state.tab='chats'、#view-chats 已 active、但 bigpage 仍开着、
   *    右栏还是那张会话卡 —— 等于什么都没发生。顺带还埋下原型 v23 那个 bug：
   *    关掉全屏页会落在「存档」页，返回不回原页。）
   *
   *  照原型 v22/v23 的定论改：**点非当前页 = 就地换右栏视图，全屏页不关**；
   *  点当前页什么都不做；底层的落点仍然同步切（左栏选中态 / 一级高亮靠它），
   *  但由 `sync()` 里的 `bpPrevSub` 在关闭时还原 —— 于是「返回」真的回到打开前那一页。 */
  /** 2026-12-09 晚：右栏详情不再整块 6px 上浮（用户反馈“上跳”）。
   *  2026-12-10：和卡片/左栏同一套长滑入 —— 25px / 340ms / 轻微过冲，
   *  不透明度始终 1。
   *  标记 __qaKeep，别被 settleEntranceAnimations 提前 finish。 */
  function animateRightPaneIn() {
    try {
      var det = document.querySelector('#session-detail');
      if (!det) return;
      if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true) return;
      var a = qaAnimateOnce(
        det,
        [{ transform: 'translateX(25px)' }, { transform: 'none' }],
        { duration: 340, easing: 'cubic-bezier(.22, 1.16, .36, 1)' }
      );
      if (a) a.__qaKeep = true;
    } catch (e) { /* 不支持 WAAPI 就硬切 */ }
  }

  /** 2026-12-09 晚：会话右栏的会话卡改成逐卡横向入场（不再整块 6px 上浮）。
   *  2026-12-10：按用户“还是没有左边丝滑”反馈，直接照抄左栏 qaSideCascade：
   *  位移 25px / 340ms + 轻微过冲，淡入 0→1 / 130ms；每张 20ms 错峰，封顶 160ms。
   *  ⚠️ 先写内联 opacity/transform 起始态，再挂 WAAPI —— 否则卡片可能先以全亮
   *  画一帧、动画才接管，看起来就是闪一下。动画结束/失败清掉内联，回到 CSS。
   *  同一节点只入场一次（__qaEntered），异步补渲染不会把它拉回 0 再闪。
   *  两段动画都打 __qaKeep，settle 不会提前推到终态。 */
  /** 2026-12-11 修（P0）：逐卡入场的清理必须按卡绑定。
   *  旧实现 `for (var el = cards[i])` 的 finish 回调共享同一个 `el` 变量 ——
   *  一批卡片只有最后一张会被清掉内联 opacity:0，展开在首屏的选中卡留在
   *  透明态，右栏就只剩「该聊天的 N 次处理」标题、下面整块空白。
   *  另外动画被取消 / 页面隐藏 / finish 不触发时也不能把内联起始态留死：
   *  finish、cancel、超时、visibilitychange 四条路都要清理；清理时如果
   *  动画还没结束就主动 cancel（fill:backwards 会继续把 opacity 压在 0）。
   *  只给视口内、至少有一边尺寸的卡做动画，最多 12 张。 */
  function animateCcCards(root) {
    if (!root) return 0;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true) return 0;
    if (document.visibilityState === 'hidden') return 0;
    // 根节点不可见（display:none / 还没挂进文档）时 rect 全是 0，
    // 不能把它当成“视口内”。切换页面时也不该预先压成透明。
    if (typeof root.getClientRects === 'function' && root.getClientRects().length === 0) return 0;
    var cards = root.querySelectorAll('.bp-card');
    // 只给视口内的卡片做动画：一次切聊天可能有 50 张卡，全部同时上
    // opacity/transform 在软件渲染下是实打实的逐帧混合；下面滚着的卡片
    // 也看不见。最多 12 张，剩余的直接静态出现。
    var vh = window.innerHeight || 0;
    var animated = 0;
    // 每张卡的硬清理回调；页面隐藏时一次性全跑，避免定时器被节流后
    // 回来看到一排透明卡。
    var cleanups = [];
    var hideHandler = null;
    function detachCleanup(fn) {
      var i = cleanups.indexOf(fn);
      if (i >= 0) cleanups.splice(i, 1);
      if (!cleanups.length && hideHandler) {
        try { document.removeEventListener('visibilitychange', hideHandler); } catch (e) { /* ignore */ }
        hideHandler = null;
      }
    }
    function armHide() {
      if (hideHandler) return;
      hideHandler = function () {
        if (document.visibilityState !== 'hidden') return;
        var list = cleanups.slice();
        for (var i = 0; i < list.length; i++) {
          try { list[i](); } catch (e) { /* ignore */ }
        }
      };
      try { document.addEventListener('visibilitychange', hideHandler); } catch (e) { /* ignore */ }
    }
    function startOne(el, delay) {
      el.__qaEntered = true;
      // 预置起始态：动画接管前那一帧也是“透明 + 右移”，不会先亮一下。
      el.style.opacity = '0';
      el.style.transform = 'translateX(25px)';
      var slide = null;
      var fade = null;
      var timer = 0;
      var settled = false;
      function clearInline() {
        try { el.style.opacity = ''; el.style.transform = ''; } catch (e) { /* 已销毁 */ }
      }
      function softDone() {
        // 任一动画正常结束就清内联；另一段（位移）可以继续播完。
        if (settled) return;
        settled = true;
        if (timer) { clearTimeout(timer); timer = 0; }
        detachCleanup(hardDone);
        clearInline();
      }
      function hardDone() {
        // 取消 / 超时 / 页面隐藏：先 cancel 再把内联清掉。只清内联不够 ——
        // fill:backwards 的动画在延迟或暂停阶段仍会继续压住 opacity。
        if (settled) return;
        settled = true;
        if (timer) { clearTimeout(timer); timer = 0; }
        detachCleanup(hardDone);
        try { if (slide) slide.cancel(); } catch (e) { /* ignore */ }
        try { if (fade) fade.cancel(); } catch (e) { /* ignore */ }
        clearInline();
      }
      cleanups.push(hardDone);
      armHide();
      try {
        slide = qaAnimateOnce(
          el,
          [{ transform: 'translateX(25px)' }, { transform: 'none' }],
          {
            duration: 340,
            delay: delay,
            easing: 'cubic-bezier(.22, 1.16, .36, 1)',
            fill: 'backwards'
          },
          '__qaSlide'
        );
        fade = qaAnimateOnce(
          el,
          [{ opacity: 0 }, { opacity: 1 }],
          {
            duration: 130,
            delay: delay,
            easing: 'cubic-bezier(.33, 1, .68, 1)',
            fill: 'backwards'
          },
          '__qaFade'
        );
        if (slide) slide.__qaKeep = true;
        if (fade) fade.__qaKeep = true;
        if (slide) slide.addEventListener('finish', softDone, { once: true });
        if (fade) fade.addEventListener('finish', softDone, { once: true });
        if (slide) slide.addEventListener('cancel', hardDone, { once: true });
        if (fade) fade.addEventListener('cancel', hardDone, { once: true });
        if (!slide || !fade) softDone();
      } catch (e) {
        hardDone();   // WAAPI 不可用 / 动画构造异常：立刻硬切
      }
      // 最后的安全网：位移 340ms + 错峰最长 160ms，再留 650ms 余量。
      // 页面隐藏时定时器可能被节流，visibilitychange 会先一步执行 hardDone。
      if (!settled) timer = setTimeout(hardDone, delay + 650);
    }
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      if (!card || card.__qaEntered) continue;
      if (animated >= 12) break;
      var rect = null;
      try { rect = card.getBoundingClientRect(); } catch (e) { rect = null; }
      // display:none / 未布局的卡 rect 全 0；不能把它当视口内压成透明。
      if (!rect || (!rect.width && !rect.height)) continue;
      if (rect.bottom < -40 || rect.top > vh + 40) continue;
      var delay = Math.min(animated * 20, 160);
      animated += 1;
      startOne(card, delay);
    }
    return animated;
  }

  function gotoPage(name) {
    if (!name) return;
    if (name === tabNow()) {
      // 萌新化：点当前页不跳转，但给一句轻提示说明「已经在这一页了」。
      // 主界面没有轻量 toast，用 09-dialogs.js 的统一非阻塞对话框 qaAlert
      // （项目里替代原生 alert 的那一套）；提示失败不拦"什么都不做"的本意。
      try {
        qaAlert('已经在当前页面了（' + ({ sessions: '会话', chats: '存档', memory: '记忆' }[name] || name) + '）');
      } catch (e) { /* 忽略 */ }
      return;        // 原型 v22：点当前页不做事（也不退出）
    }
    try { switchTab(name); } catch (e) { /* 忽略 */ }
    try { autoPick(); } catch (e) { /* 忽略 */ }
    applyRight(true);
    fillLeft();
    animateRightPaneIn();
  }

  /** 左栏点一个「聊天对象」。三个页面各自落到不同的详情：
   *   会话 → 选中该聊天的最近一条会话（右栏展开它）
   *   存档 → 选中该聊天的消息存档（04-archive-usage.js 的全局 selectChat）
   *   记忆 → 选中该聊天的群友印象（05-memory-settings.js 的 loadMemoryDetail）
   *
   *  ⚠️ 这个名字（pickChat）是刻意的：`selectChat` 是 04-archive-usage.js 的**全局函数名**，
   *     本 IIFE 里再定义同名的会把全局那个遮住，只能靠 `window.selectChat` 取回 ——
   *     改名叫 pickChat，两个都不容易混。 */
  function pickChat(key) {
    if (!key) return;
    var prevChat = st.chat;
    var m = tabNow();
    // 2026-11-26 终审（P3）：共享左栏把存档 / 记忆两个数据源都并进来了，行不再是
    //   “当前页一定打不开”的死行 —— 两个详情接口对没有数据的会话都会返回空结构：
    //     · 存档：GET /api/chats/:key/messages 返回 messages:[]（不会 404）；
    //     · 记忆：GET /api/memory-files/:key 返回空结构，「添加印象 / 整理」照常可用。
    //   旧实现在这里先拦一道「没有消息存档 / 没有群友印象」，冷加载（数据还没到）
    //   时更是对本来有数据的群也误报。现在改为直接打开空详情，由页面自己显示空态。
    st.chat = key;
    ccUserPickAt = Date.now();                 // R122-B：点左栏聊天也是用户接管
    // 2026-11-25 修（P2）：切到没有会话的聊天时清掉旧 currentSessionId。
    //   否则下一次 loadSessions 刷新旧会话详情时，applyRightInner 会按 curS.chatKey
    //   把 st.chat 改回上一个聊天，用户刚点的聊天又被拉走。
    if (m === 'sessions' && !sessionsOf(key).length) {
      try { state.currentSessionId = null; } catch (e) { /* ignore */ }
      try { state.sessionDetail = null; } catch (e) { /* ignore */ }
    }
    if (m === 'chats') {
      // 空存档是合法状态（04 会渲染「暂无消息」+ 工具栏）；不再用 hasArchive 拦点击。
      try { window.selectChat(key); } catch (e) { /* 忽略 */ }
      animateRightPaneIn();
    } else if (m === 'memory') {
      try {
        state.currentMemoryChatKey = key;
        if (typeof loadMemoryDetail === 'function') loadMemoryDetail(key);
      } catch (e) { /* 忽略 */ }
      animateRightPaneIn();
    } else {
      // R208（切聊天对象右栏闪一下的根治）：**先同步换骨架，再拉详情**。
      // 旧顺序是「先 selectSession（未 await）→ 再 applyRight(true)」：
      //   ① 02 的 selectSession 同步跑 renderSessionList → 15 号包裹层用新群数据
      //      patch 旧骨架、删掉旧详情节点；紧接着 applyRightInner 又 DETAIL.innerHTML=''
      //      全量重建 —— 同一帧把右栏改两遍；
      //   ② 重建后选中卡卡体是空的 → 末尾 healEmptyBody 再发一次 selectSession，
      //      于是两个 /api/sessions/:id 请求、两个 200ms hintTimer、两个 promise 兜底；
      //   ③ 详情 >200ms 时 hintTimer 直接 `detail.innerHTML = '加载中…'` 把 #cc-cards
      //      整块冲掉（空白帧），setTimeout(0) 检查早跑完了，只能等 promise 落地
      //      restoreSkeleton → applyRight(true) 二次全量重建（闪 + 动画重播）。
      // 新顺序：applyRight(true) 在 ccSwitchingChat 窗口内一次性建好新群骨架 +
      // 选中卡「加载中…」占位（绝不复用旧群详情节点），fillLeft 同步左栏选中态，
      // 最后才 selectSession 拉详情 —— 详情由 renderSessionDetail 包裹层原地填进
      // 已建好的卡体，骨架不再重建、不出现空白帧、不整体重播入场动画。
      // 慢加载的占位由 02 的 __ccPlaceDetailHint 钩子写进同一个卡体，详见其注释。
      var list = sessionsOf(key);
      var pick = sessionForFilter(list, st.status);
      var selId = pick ? pick.id : null;
      // R209：覆盖「重建 → selectSession → renderSessionList → refreshCards →
      // 详情回填」整条链路（本机详情通常几十毫秒，1.5s 足够兜住慢接口）。
      ccSwitchSealUntil = Date.now() + 1500;
      ccSwitchingChat = (prevChat !== key) ? key : null;
      try { applyRight(true); } finally { ccSwitchingChat = null; }
      fillLeft();
      // 2026-12-09 晚：切换左侧聊天对象时，右侧会话卡逐张从右侧滑入；
      // 不再让整个 #cc-cards 做 6px 上浮（用户反馈像“上跳”）。
      if (prevChat !== key) {
        try { animateCcCards(document.querySelector('#cc-cards')); } catch (e) { /* 忽略 */ }
      }
      if (selId && typeof selectSession === 'function') {
        ccFromUserClick = selId;                // R122-B：这也是用户发起的选择
        selectSession(selId);                   // 最新一条默认展开
      }
      return;
    }
    applyRight(true);
    fillLeft();
  }

  function hasArchive(key) {
    try { return (state.chats || []).some(function (c) { return c && c.key === key; }); } catch (e) { return false; }
  }
  function hasMemory(key) {
    try { return (state.memoryFiles || []).some(function (f) { return f && f.chatKey === key; }); } catch (e) { return false; }
  }

  /** 从「会话」切到「存档 / 记忆」时，把当前这行的聊天对象顺手选中 —— 别让右栏空着
   *  （原型进存档/记忆页也是带着当前聊天对象进去的）。只在数据到齐后才做，
   *  调用点见文件末尾对 loadChats / loadMemoryView 的包裹。 */
  function autoPick() {
    var m = tabNow();
    if (m === 'sessions') return;
    var key = st.chat;
    if (!key) return;
    var cur = m === 'chats' ? currentKey('chats') : currentKey('memory');
    if (cur === key) return;
    if (m === 'chats' ? hasArchive(key) : hasMemory(key)) pickChat(key);
  }

  function currentKey(m) {
    try { return m === 'chats' ? (state.currentChatKey || null) : (state.currentMemoryChatKey || null); }
    catch (e) { return null; }
  }

  // ── 右栏：离屏暂存区 + 「借出 / 还回」登记 ─────────────────────────────
  //
  // 本页右栏在三种页面下装的东西不一样（原型 bpRightRender 也是这么分的）：
  //   会话 → 状态条 + 会话卡（卡体里塞 02-sse-sessions.js 渲染的节点）
  //   存档 → 04-archive-usage.js 的 #chat-detail（真正的消息存档面板）
  //   记忆 → 05-memory-settings.js 的 #memory-detail（真正的群友印象面板）
  //
  // 后两者**不重画**，直接把真机那两个面板搬进来 —— 数据、工具栏、删除按钮、
  // 滚动加载全是现成的，一行都不用抄（抄一份必然与 04/05 分叉）。
  // 搬出去的东西要能原样放回：借出时记下原宿主与后继兄弟节点，关闭 / 切页时还回。

  var HOLD = document.createElement('div');    // 离屏暂存：会话模式下 02 的节点
  var borrowed = {};                           // id -> { el, parent, next }
  var AUX_PANES = { chats: 'chat-detail', memory: 'memory-detail' };   // 页面 → 要借的真机面板
  var AUX_IDS = ['chat-detail', 'memory-detail'];

  /** 借出某块面板。已借出过的直接返回**对象引用** ——
   *  ⚠️ 不能只靠 `getElementById`：面板已经搬进右栏，之后每次 `DETAIL.innerHTML = ''`
   *     都会把它摘出文档，此时它已不在 document 里，getElementById 会返回 null，
   *     再想挂回去就找不到对象了（下一句 appendChild 就没东西可挂）。 */
  function borrow(id) {
    var rec = borrowed[id];
    var el = rec ? rec.el : document.getElementById(id);
    if (!el) return null;
    if (!rec) borrowed[id] = { el: el, parent: el.parentNode, next: el.nextSibling };
    return el;
  }
  function giveBack(id) {
    var rec = borrowed[id];
    if (!rec) return;
    delete borrowed[id];
    var el = rec.el, p = rec.parent;
    if (!el || !p) return;
    if (el.parentNode === p && el.previousSibling === rec.next) return;   // 已在原位，别动（动一下会重置它的滚动位置）
    if (rec.next && rec.next.parentNode === p) p.insertBefore(el, rec.next);
    else p.appendChild(el);
  }
  function giveBackAll() { Object.keys(borrowed).forEach(giveBack); }

  /** 收集 02-sse-sessions.js 渲染在 #session-detail 里的节点。
   *  一定要在 `DETAIL.innerHTML = ''` 之前调用 —— 否则它们被连根销毁。
   *  （排除本层自建节点与借来的存档 / 记忆面板。） */
  function collectSessionNodes() {
    var out = [];
    var body = DETAIL.querySelector('#cc-cards .bs-cb');
    if (body) {
      Array.prototype.slice.call(body.childNodes).forEach(function (n) { out.push(n); });
      return out;
    }
    Array.prototype.slice.call(DETAIL.childNodes).forEach(function (n) {
      if (n.nodeType === 1) {
        if (n.hasAttribute('data-cc')) return;                    // 本层自建（头部 / 卡片 / 宿主）
        if (AUX_IDS.indexOf(n.id) >= 0) return;                   // 借来的 04 / 05 面板
      }
      out.push(n);
    });
    return out;
  }
  /** 切到存档 / 记忆前，把 02 的节点挪进离屏暂存区（切回会话时原样取回） */
  function stashSessionNodes() {
    // R208：记下这批节点属于哪个聊天对象 —— 切回会话页时按 ccHeldChat 校验，
    // 期间换了群就不能把它们挂到新群的选中卡上。
    // ⚠️ 没有新节点可暂存时**不能**改 ccHeldChat：在存档 / 记忆页里再点一次
    // applyRightAux 时 DETAIL 里只有借来的面板，collectSessionNodes 返回空，
    // 若此时把归属改写成新群，HOLD 里原有的旧群节点就会被误认成新群的。
    var got = collectSessionNodes();
    if (!got.length) return;
    // 旧归属的残留节点先清掉，避免 HOLD 里混着两个聊天对象的详情
    if (HOLD.firstChild && ccHeldChat !== st.chat) dropHeldNodes();
    ccHeldChat = st.chat;
    got.forEach(function (n) { HOLD.appendChild(n); });
  }
  /** 暂存区里的 02 节点 */
  function heldNodes() { return Array.prototype.slice.call(HOLD.childNodes); }

  // ── 右栏 ───────────────────────────────────────────────────────────────
  function chatHeadHtml() {
    var name = chatDisplayName(st.chat);
    // 萌新化：第二行不再直出原始 chatKey（group:123456789 这种），改成人话
    var keyText = String(st.chat || '');
    var mg = /^group:(\d+)$/.exec(keyText);
    var mp = /^private:(\d+)$/.exec(keyText);
    if (mg) keyText = '群号 ' + mg[1];
    else if (mp) keyText = 'QQ ' + mp[1];
    // R191：结构改为「头像 + dh-main（主标题在上、群号副行在下）」——与
    // 存档 / 记忆页的 .detail-header.is-chat 完全同构（原来群号跟标题挤同一行）。
    return avHtml(st.chat, name, 'chat-av') +
      '<div class="dh-main">' +
      '<span class="chat-head-t">' + esc2(name) + '</span>' +
      '<span class="chat-head-s">' + esc2(keyText) + '</span>' +
      '</div>';
  }

  function cardHead(s) {
    var when = '';
    try { when = typeof fmtClock === 'function' ? fmtClock(s.startedAt) : ''; } catch (e) { when = ''; }
    // 萌新化：「N 轮」对小白是黑话，挂一句人话 title。left 从此含 HTML，
    // 动态片段（when / d）改为各自 esc2 后直拼，不再整体 esc2。
    var left = (when ? esc2(when) + ' · ' : '') +
      '<span title="模型『思考→行动』了多少轮">' + (s.rounds || 0) + ' 轮</span>';
    var d = dur(s);
    if (d) left += ' · 用时 ' + esc2(d);          // 还没跑完的会话不写「用时」——宁可不出，也不出不成立的数
    var u = s.usage || {};
    var cache = '';
    try { cache = typeof fmtCacheRate === 'function' ? fmtCacheRate(u) : ''; } catch (e) { cache = ''; }
    // 2026-11-29 BUGHUNT-Z5 P3：这里显示的是 usage.totalTokens（输入+输出），
    //   旧文案写成"输入"，与详情页"…总"（02-sse-sessions.js）自相矛盾。
    var stat = u.totalTokens
      ? '<span class="sess-stat">' +
        '<span class="sess-tok" title="这次会话消耗的 token 总量（输入+输出，模型计费单位，约 1 token ≈ 1 个汉字）">总 ' + (typeof fmtTokens === 'function' ? fmtTokens(u.totalTokens) : u.totalTokens) + '</span>' +
        (cache ? '<span class="sess-cache" title="这部分内容命中了模型缓存，重读时更快、更便宜">' + esc2(cache) + '</span>' : '') +
        '</span>'
      : '';
    return '<span class="bp-ct">' + left + '</span>' +
      '<span class="sess-right">' + stat +
      '<span class="cc-pill cc-' + esc2(s.status || 'done') + '">' + esc2(statusText(s)) + '</span>' +
      '<svg class="bp-chev" viewBox="0 0 12 8"><path d="M2 6l4-4 4 4"/></svg></span>';
  }

  // ── 卡内动作条：重试 / 中止 ──────────────────────────────────────────────
  // 2026-11-16：动作按钮已按用户要求挪进详情头 h2（02 的 renderSessionDetail 里），
  // 跟「JSON 模式 / 删除」排一行。本层不再在卡片底部补动作条 —— cardActsButtons /
  // syncCardActs 整套移除，避免同一会话出现两处「重试 / 中止」。

  /** 长期持有的 .session-status 引用 —— 见 ensureHead() 注释里「坑 2」。
   *  ⚠️ 必须是模块级 var，不能省；本文件顶有 'use strict'，
   *     少了它 rehomeStatus 里的 `SS = SS || …` 会直接抛 ReferenceError，
   *     被 applyRight 的 try/catch 吞掉后右栏整块不渲染（真踩过）。 */
  var SS = null;

  /** 把 .session-status 搬进右栏状态条 */
  function rehomeStatus(bar) {
    if (!bar) return;
    SS = SS || document.querySelector('.session-status');
    if (!SS) return;
    if (SS.parentElement !== bar) bar.appendChild(SS);
  }

  var warned = false;
  function applyRight(force) {
    if (!BIG.classList.contains('mode-chat') || BIG.hidden) return;
    try {
      if (tabNow() === 'sessions') applyRightInner(force);
      else applyRightAux(tabNow());
    } catch (e) {
      // ⚠️ 不能静默吞：本层自己的编程错误（strict mode 下少个 var 声明就是 ReferenceError）
      //    被吞掉后，外部表现和"根本没写这个功能"完全一样 —— r25 的右栏空白就是这么来的。
      if (!warned) { warned = true; try { console.warn('[chat-chrome] 右栏渲染失败：', e); } catch (e2) { /* 忽略 */ } }
    }
  }

  /** 右栏头部（状态条 + 会话头 + 分区标题），挂在 #session-detail 最前。
   *
   *  ⚠️ 两个坑，别改：
   *  1) #session-detail 会被 02-sse-sessions.js 整块 `innerHTML = …` 重写
   *     （selectSession 的「加载中…」、加载失败、删除会话三条路都会）。
   *     所以头部每次都由本函数**重建**，而不是"建一次就一直用"。
   *  2) .session-status（里面还有 #pause-btn）也活在那次重写里 —— 但它**不能被重建**
   *     （重建等于换掉 01-boot / 00-core 认的那个节点，状态就再也不更新了）。
   *     这里用一个**长期持有的引用 SS** 拿着它：即使被 innerHTML 摘出文档，
   *     对象依然在，下一轮 appendChild 就能挂回去。
   *     （第一版靠 querySelector 找它，切一次聊天状态卡就永久消失 —— 别改回去。）
   *
   *  3) 状态条在三种页面下都留在右栏顶部。原型里「记忆」页的页头也是一条
   *     `.bs-hint.chat-status`（一行按钮）—— 本页底下那颗 .session-status 是
   *     00-core / 01-boot 认的实时状态与暂停键，它必须始终挂在文档里（r24 的教训），
   *     所以不做"只在会话页显示"这种优化。 */
  function ensureHead(m) {
    var head = DETAIL.querySelector('#cc-right-head');
    if (!head) {
      head = document.createElement('div');
      head.id = 'cc-right-head';
      head.setAttribute('data-cc', '1');
      DETAIL.insertBefore(head, DETAIL.firstChild);
    }
    var bar = head.querySelector('.chat-status');
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'bs-hint chat-status';
      bar.setAttribute('data-cc', '1');
      head.insertBefore(bar, head.firstChild);
    }
    rehomeStatus(bar);

    // 会话头 + 分区标题：跟着 st.chat 每次刷新。
    // ⚠️ 只在「会话」页加 —— 存档 / 记忆 的右栏是 04/05 自己的面板，
    //    它们自带 `.detail-header > h2`（聊天名）与整排按钮，再加一层就是重复标题。
    var old = head.querySelector('.chat-head');
    if (old) old.remove();
    var oldSec = head.querySelector('.chat-sec');
    if (oldSec) oldSec.remove();
    if (st.chat && m === 'sessions') {
      var ch = document.createElement('div');
      ch.className = 'chat-head';
      ch.setAttribute('data-cc', '1');
      ch.innerHTML = chatHeadHtml();
      head.appendChild(ch);
      var sec = document.createElement('div');
      sec.className = 'bp-sec chat-sec';
      sec.setAttribute('data-cc', '1');
      sec.textContent = '该聊天的 ' + sessionsOf(st.chat).length + ' 次处理 · 按时间倒序';
      head.appendChild(sec);
    }
    return head;
  }

  // ── 卡体「消息流」：把 02 渲染的 .tool-card-flow 压成原型 .tool-step 单行 ─────────────
  // 原型（QQAgent-主界面原型-v2.html 2677 行）里一次工具调用只占一行：
  //   <div class="tool-step"><b>工具</b> memory_recall · 检索「头像 / 身份卡」相关记忆 → 命中 2 条</div>
  // 真机 02 渲染的是**整张 JSON 卡**。入参原文是这个控制台最有用的东西，不能丢 ——
  // 所以单行摘要照原型，原文收进 .ts-raw 由右侧小按钮展开。
  // ⚠️ 02-sse-sessions.js 一个字符不动：这是 DOM 级后处理，用 data-ts 做幂等标记
  //    （每轮轮询 02 都会重写 #session-detail，节点是新的对象，但 02 的 HTML 里没有
  //     data-ts，所以每批只按一次）。幂等**只能**认 data-ts 属性，别改成用 class 判定 ——
  //    class 会被样式/主题改动牵动，属性不会。
  //    2026-10-21：原先这里还会 add 一个 `.ts-on`，但全仓既没有它的样式也没有任何读取方
  //    （样式走 .tool-card-flow / .tool-error，展开态走 .ts-open），已删。
  var TS_RES_MAX = 46;      // 结果摘要最长字数
  var TS_ARG_MAX = 70;      // 入参摘要最长字数

  // 萌新化：工具名汉化小映射 —— 消息流里优先显示中文名，未收录的仍显示原始 id。
  // id 照 src/tools.js 的内置工具逐个核对补全（真实 id 是 memory_query，
  // 不存在 memory_recall）；中文名与 00-core.js 的 TOOL_META 保持同一套说法。
  var TOOL_NAME_CN = {
    send_message: '发消息',
    send_to: '发给指定聊天',
    send_poke: '戳一戳',
    get_recent_messages: '翻聊天记录',
    read_forward: '展开转发消息',
    get_active_members: '看活跃群友',
    get_chats: '看有哪些聊天',
    get_message_detail: '看消息详情',
    get_message_images: '看图片',
    memory_append: '记一条印象',
    memory_query: '查记忆',
    memory_remove: '删记忆',
    web_search: '联网搜索',
    web_fetch: '抓网页',
    send_image: '发网图',
    search_images: '搜图',
    report_feedback: '汇报反馈',
    finish: '结束本次'
  };

  function tsText(el) { return el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : ''; }
  function tsClip(s, n) {
    s = String(s == null ? '' : s);
    return s.length > n ? s.slice(0, n).replace(/\s+$/, '') + '…' : s;
  }
  /** 02 的 .tool-args 是 `JSON.stringify(args, null, 1)` 的原文 → 压成单行摘要。
   *  单键取「值」，多键取 `k=v, k=v` —— 与原型 `memory_recall · 检索「头像」` 的读法一致。 */
  function tsArgs(el) {
    var raw = tsText(el);
    if (!raw) return '';
    var o = null;
    try { o = JSON.parse(raw); } catch (e) { o = null; }
    if (!o || typeof o !== 'object') return tsClip(raw, TS_ARG_MAX);
    var keys = Object.keys(o);
    if (!keys.length) return '';
    var val = function (v) { return (v && typeof v === 'object') ? JSON.stringify(v) : String(v); };
    if (keys.length === 1) return tsClip(val(o[keys[0]]), TS_ARG_MAX);
    return tsClip(keys.map(function (k) { return k + '=' + tsClip(val(o[k]), 40); }).join(', '), TS_ARG_MAX);
  }

  function skinTool(tool) {
    if (!tool || tool.getAttribute('data-ts') === '1') return;
    var head = tool.querySelector('.tool-head');
    var argsEl = tool.querySelector('.tool-args');
    var resEl = tool.querySelector('.tool-result');
    if (!head && !argsEl && !resEl) return;              // 不是 02 那张卡，别动

    var name = tsText(tool.querySelector('.tool-name-flow'));
    var nameShow = TOOL_NAME_CN[name] || name;   // 萌新化：有汉化名优先显示，没有才露原始 id
    var aTxt = tsArgs(argsEl);
    var rTxt = tsClip(tsText(resEl), TS_RES_MAX);
    // 无入参无结果的那种（toolImages：`.tool-head` 里多一句「→ N 张图片已注入」）
    if (!aTxt && !rTxt) aTxt = tsClip(tsText(head).slice(name.length).replace(/^[\s·→]+/, ''), TS_ARG_MAX);
    var isErr = tool.classList.contains('tool-error') || (resEl && resEl.classList.contains('is-error'));

    var line = document.createElement('div');
    line.className = 'ts-line';
    line.innerHTML = '<b>工具</b>' +
      '<span class="ts-sum">' + esc2(nameShow) +
        (aTxt ? ' <span class="ts-arrow">·</span> ' + esc2(aTxt) : '') +
        (rTxt ? ' <span class="ts-arrow">→</span> ' + esc2(rTxt) : '') +
      '</span>' +
      // 原文里没什么可藏的（只有工具名）就不给按钮，免得点了没东西
      ((argsEl || resEl)
        ? '<button class="ts-more" type="button" title="查看原始调用参数 / 返回全文" aria-expanded="false">' +
            // 大括号图标：一眼看出"这是 JSON 原文"
            '<svg viewBox="0 0 12 12" aria-hidden="true">' +
              '<path d="M4.6 1.6C3.5 1.6 3.1 2.1 3.1 3.1v1.4c0 .8-.5 1.2-1.2 1.5.7.3 1.2.7 1.2 1.5v1.4c0 1 .4 1.5 1.5 1.5"/>' +
              '<path d="M7.4 1.6c1.1 0 1.5.5 1.5 1.5v1.4c0 .8.5 1.2 1.2 1.5-.7.3-1.2.7-1.2 1.5v1.4c0 1-.4 1.5-1.5 1.5"/>' +
            '</svg>' +
          '</button>'
        : '');
    tool.appendChild(line);
    if (argsEl || resEl) {
      var rawBox = document.createElement('div');
      rawBox.className = 'ts-raw';
      rawBox.hidden = true;
      [head, argsEl, resEl].forEach(function (n) { if (n) rawBox.appendChild(n); });
      tool.appendChild(rawBox);
      // ⚠️ 2026-11-20 复审（P2）：key 用「会话 id + 该工具在同容器里的序号」。
      //    旧实现拼的是工具名 + 入参 + **结果全文**：
      //      · 两个群各调用一次同名工具会共用 key，展开一条另一条也跟着展开；
      //      · 结果在跑完时变化 → key 变了，用户正读的原文当场合上；
      //      · 长结果（get_recent_messages / web_fetch）会把整段文本常驻在 key 里。
      var card = tool.closest('.bp-card');
      var tsSid = card ? String(card.dataset.sid || '') : '';
      var tsIdx = tool.parentNode ? Array.prototype.indexOf.call(tool.parentNode.children, tool) : 0;
      var tkey = tsSid + '#' + tsIdx;
      rawBox.setAttribute('data-ts-key', tkey);
      if (tsOpenKeys[tkey]) {
        rawBox.hidden = false;
        tool.classList.add('ts-open');
        var moreBtn = line.querySelector('.ts-more');
        if (moreBtn) moreBtn.setAttribute('aria-expanded', 'true');
      }
    } else if (head) {
      head.remove();                                     // 摘要已经把这句话说完了
    }
    if (isErr) tool.classList.add('tool-error');
    tool.setAttribute('data-ts', '1');
  }

  /** 对一棵子树里所有还没改造过的工具卡做一遍（幂等） */
  function skinTools(root) {
    if (!root) return;
    var list = root.querySelectorAll('.tool-card-flow:not([data-ts])');
    for (var i = 0; i < list.length; i++) skinTool(list[i]);
  }

  /** 2026-12-11：卡头格式化兜底。fmtTokens / fmtCacheRate / statusText 等
   *  任一环节对脏数据抛错，都不能让整张卡消失；卡本身仍要可见。 */
  function cardHeadSafe(s) {
    try {
      return cardHead(s);
    } catch (e) {
      try { console.error('[chat-chrome] 会话卡头渲染失败：', s && s.id, e); } catch (e2) { /* ignore */ }
      var sid = '';
      try { sid = (s && s.id != null) ? String(s.id) : ''; } catch (e3) { sid = ''; }
      return '<span class="bp-ct">' + esc2(sid ? '会话 ' + sid : '会话') +
        '</span><span class="sess-right"><span class="cc-pill cc-error">头信息异常</span>' +
        '<svg class="bp-chev" viewBox="0 0 12 8"><path d="M2 6l4-4 4 4"/></svg></span>';
    }
  }

  /** 2026-12-11：单卡构建失败时的可见兜底。明确标成异常卡，不伪装成正常卡，
   *  也绝不把整批 / 整栏留成空白。 */
  function buildFallbackCard(s, selId) {
    var sid = '';
    try { sid = (s && s.id != null) ? String(s.id) : ''; } catch (e) { sid = ''; }
    var isSel = selId != null && selId !== '' && sid !== '' && sid === String(selId);
    var card = document.createElement('div');
    card.className = 'bp-card cc-card-error' + (isSel ? '' : ' collapsed');
    card.setAttribute('data-cc', '1');
    card.dataset.sid = sid;
    var btn = document.createElement('button');
    btn.className = 'bp-ch';
    btn.type = 'button';
    btn.dataset.ccFold = sid;
    var label = sid ? '会话 ' + sid + ' · 卡片渲染失败' : '会话卡片渲染失败';
    btn.innerHTML = '<span class="bp-ct">' + esc2(label) + '</span>' +
      '<span class="sess-right"><span class="cc-pill cc-error">异常</span>' +
      '<svg class="bp-chev" viewBox="0 0 12 8"><path d="M2 6l4-4 4 4"/></svg></span>';
    btn.setAttribute('data-head', btn.innerHTML);
    card.appendChild(btn);
    if (isSel) {
      var body = document.createElement('div');
      body.className = 'bs-cb';
      var note = document.createElement('div');
      note.className = 'empty-hint cc-card-error-hint';
      note.textContent = '这张会话卡渲染失败（会话 ' + sid + '）。请刷新或重新进入会话选择；'
        + '若反复出现，请把控制台错误发给开发者。';
      body.appendChild(note);
      card.appendChild(body);
    }
    return card;
  }

  /** 2026-12-11：单卡构建 / 挂载兜底。旧代码在 forEach 里直接 appendChild，
   *  任意一张抛错就中断整轮 —— 此时 DETAIL.innerHTML 已清空、头部已挂上，
   *  于是“该聊天的 N 次处理”下面一张卡都没有。 */
  function buildCardSafe(s, selId, nodes) {
    try {
      return buildCard(s, selId, nodes);
    } catch (e) {
      try { console.error('[chat-chrome] 会话卡渲染失败：', s && s.id, e); } catch (e2) { /* ignore */ }
      try {
        return buildFallbackCard(s, selId);
      } catch (e3) {
        try { console.error('[chat-chrome] 会话卡兜底也失败：', s && s.id, e3); } catch (e4) { /* ignore */ }
        return null;
      }
    }
  }
  function appendCardSafe(container, s, selId, nodes) {
    var node = buildCardSafe(s, selId, nodes);
    if (!node || !container) return false;
    try {
      container.appendChild(node);
      return true;
    } catch (e) {
      try { console.error('[chat-chrome] 会话卡挂载失败：', s && s.id, e); } catch (e2) { /* ignore */ }
      return false;
    }
  }

  /** R126：建一张会话卡（卡头 + 选中卡的卡体）。抽出来给首屏与滚底补卡共用。
   *  selId = 当前选中会话 id（只有它带卡体）；nodes = 02 渲染出来要搬进卡体的节点。 */
  function buildCard(s, selId, nodes) {
    var card = document.createElement('div');
    card.className = 'bp-card' + (s.id === selId ? '' : ' collapsed');
    card.setAttribute('data-cc', '1');
    card.dataset.sid = s.id;
    var btn = document.createElement('button');
    btn.className = 'bp-ch';
    btn.type = 'button';
    btn.dataset.ccFold = s.id;
    var headHtml = cardHeadSafe(s);
    btn.innerHTML = headHtml;
    btn.setAttribute('data-head', headHtml);   // R115：给 refreshCards 的签名比对用
    card.appendChild(btn);
    if (s.id === selId) {
      var body = document.createElement('div');
      body.className = 'bs-cb';
      (nodes || []).forEach(function (n) { body.appendChild(n); });
      card.appendChild(body);
    }
    // 2026-11-16：卡片底部动作条已移除 ——「重试 / 中止」改在详情头 h2 里渲染。
    return card;
  }

  /** R126：分页提示条（「向下滚动加载更多（还有 N 条）」）。全部显示完返回 null。 */
  function moreHintEl(total) {
    var rest = total - ccShown;
    if (rest <= 0) return null;
    var em = document.createElement('div');
    em.className = 'bp-more';
    em.id = 'cc-more';
    em.textContent = '向下滚动加载更多（还有 ' + rest + ' 条）';
    return em;
  }

  /** R126：滚到底补下一批会话卡（右栏分页的加载路径）。
   *  与首屏同一套 buildCard；补进来的卡若在「用户手动展开」账本上，
   *  顺手恢复展开态（restoreExpanded，keepBodies 传空 —— 重建时暂存的
   *  卡体早没了，走「加载中…」+ 后台重拉那条路）。 */
  function loadMoreCards() {
    if (!active || tabNow() !== 'sessions') return;
    var cards = DETAIL.querySelector('#cc-cards');
    if (!cards || !st.chat) return;
    var list = sessionsOf(st.chat);
    if (ccShown >= list.length) return;
    var from = ccShown;
    ccShown = Math.min(list.length, ccShown + CC_CARD_PAGE);
    var frag = document.createDocumentFragment();
    var existingSid = {};
    cards.querySelectorAll('.bp-card[data-sid]').forEach(function (c) { existingSid[String(c.dataset.sid)] = 1; });
    list.slice(from, ccShown).forEach(function (s) {
      // 2026-11-25 修（P2）：窗口被新会话挤出时旧卡可能还没删；补卡前先按
      //   现有 DOM 去重，否则同一个会话会出现两张卡。
      if (existingSid[String(s.id)]) return;
      // 2026-12-11：逐卡兜底 —— 一条脏数据不能让这一批补卡全丢。
      if (appendCardSafe(frag, s, null, null)) existingSid[String(s.id)] = 1;
    });
    var oldHint = document.getElementById('cc-more');
    if (oldHint) oldHint.remove();
    cards.appendChild(frag);
    var hint = moreHintEl(list.length);
    if (hint) cards.appendChild(hint);
    var selId = null;
    try { selId = state.currentSessionId || null; } catch (e) { selId = null; }
    if (!list.some(function (s) { return s.id === selId; })) selId = list.length ? list[0].id : null;
    restoreExpanded(cards, list, selId, {});
  }

  /** R121/R122-C1：把用户手动展开过的卡还回去（卡体内容 + 展开态）。
   *
   *  遍历账本 ccUserExpanded 而不是 keepBodies —— 慢接口 >200ms 的占位清空
   *  （02 的 hintTimer）会把展开卡体连内容一起销毁，那时 keepBodies 里没有
   *  这张卡，只按 keepBodies 恢复就会永远把它留在折叠态（账还在、卡已亡）。
   *  现在按账本逐张恢复：keepBodies 有 → 原卡体挂回；没有 → 建「加载中…」
   *  占位盒 + 后台重拉 /api/sessions/:sid，回来后按参数定位填回同一张卡
   *  （renderSessionDetail 包裹层 sel = arguments[0].id，不抢当前选择）。
   *  R126：抽成函数 —— 滚底补卡（loadMoreCards）也要走同一套恢复。 */
  function restoreExpanded(cards, list, selId, keepBodies) {
    var inList = {};
    list.forEach(function (s) { inList[s.id] = 1; });
    Object.keys(ccUserExpanded).forEach(function (sid) {
      // 按 dataset.sid 遍历比对，避免 sid 含引号 / 反斜杠时拼属性选择器抛 SyntaxError
      // 中断整轮恢复（与 placeDetailHint 的写法一致）。
      var c = null;
      var allCards = cards.querySelectorAll('.bp-card[data-sid]');
      for (var ci = 0; ci < allCards.length; ci++) {
        if (allCards[ci].dataset.sid === String(sid)) { c = allCards[ci]; break; }
      }
      if (!c || sid === selId) return;         // 已不存在（被清/删）/ 选中卡走正常路径
      c.classList.remove('collapsed');
      var old = c.querySelector('.bs-cb');
      // 2026-11-19 修（第二轮 P2）：loadMoreCards 只追加新卡不重建旧卡，用户正读的
      // 展开卡体真实挂在 DOM 上 —— 原来无条件删掉再靠调用方传入的 keepBodies 恢复，
      // 而滚底路径传的是 {} → kept 恒 undefined，展开卡闪成「加载中…」+ 冗余重拉，
      // 重拉失败分支为空则永久停在「加载中…」。改为删之前就地保留：调用方传来的
      // 卡体优先，没有就把 DOM 上的真实卡体自己收进 keepBodies —— 挂回的就是它，
      // 零闪烁、零请求，两个调用方共用一套语义。
      if (old) { if (!keepBodies[sid]) keepBodies[sid] = old; old.remove(); }
      var kept = keepBodies[sid];
      if (kept) { c.appendChild(kept); return; }
      c.appendChild(loadingBody());
      if (typeof api === 'function') {
        api('/api/sessions/' + encodeURIComponent(sid)).then(function (s) {
          if (!active || tabNow() !== 'sessions' || !s || !s.id) return;
          try {
            // 卡还在、还展开着才填 —— 用户中途收起过就别打扰
            // 同样按 dataset.sid 比对，避免 sid 含特殊字符时抛 SyntaxError（外层已有 try）
            var cc = null;
            var allCc = DETAIL.querySelectorAll('#cc-cards .bp-card[data-sid]');
            for (var cci = 0; cci < allCc.length; cci++) {
              if (allCc[cci].dataset.sid === String(sid)) { cc = allCc[cci]; break; }
            }
            if (cc && !cc.classList.contains('collapsed')) window.renderSessionDetail(s);
          } catch (e) { /* 忽略：最差是停在「加载中…」 */ }
        }, function () { /* 拉取失败就停在「加载中…」，用户可重点卡头重试 */ });
      }
    });
    // 销账：不在新列表里的会话（清理过的/删了的），账目不留 stale
    Object.keys(ccUserExpanded).forEach(function (sid) { if (!inList[sid]) delete ccUserExpanded[sid]; });
  }

  // R193：选中卡卡体空置自愈 —— 占位提示被过滤后、或 02 指纹去重跳过渲染时，
  // 展开的选中卡卡体会真的空着。挂「加载中…」并静默补拉详情。⚠️ 要绕过 R188
  // 的 selectSession 同会话短路：先把 state.sessionDetail 清掉再调；同时置
  // ccFromUserClick —— 这是"补内容"不是"切会话"，别让 R122-B 的接管窗口把它跳过。
  // 5s 节流：接口持续失败时不要无限重试（失败 → 重建 → 再自愈的循环）。
  // 2026-11-05 审查修复（P1）：原来的 lastBodyHeal = now 写在「卡体是否有内容」
  //   判断之前，而本函数在 applyRightInner() 每次渲染末尾都会被调用 —— 正常
  //   渲染（卡体有内容）不断刷新节流窗口，真正空卡体时反而被挡 5 秒，R193
  //   等于没修。现在只在**确实要自愈**时计时，并按会话分键（A 的失败不挡 B）。
  var lastBodyHeal = Object.create(null);
  function healEmptyBody(sel) {
    if (!sel) return;
    var cards = DETAIL.querySelector('#cc-cards');
    // 按值比对而不是把 sel 拼进属性选择器：session id 里出现引号/反斜杠时，
    // querySelector 会直接抛 SyntaxError，右栏整块渲染中断。
    var card = null;
    if (cards) {
      var all = cards.querySelectorAll('.bp-card[data-sid]');
      for (var i = 0; i < all.length; i++) {
        if (all[i].dataset.sid === String(sel)) { card = all[i]; break; }
      }
    }
    var body = card && card.querySelector('.bs-cb');
    if (!body) return;
    // 已经有真详情 → 什么都不用补。
    if (body.querySelector('.detail-header')) return;
    // 空卡体先挂「加载中…」，这一步**不受下面 5s 补拉节流限制**：会话页每轮
    // SSE / 轮询都会整块重建，选中卡的新卡体是空的；若节流把占位也挡掉，卡体
    // 就只剩 21px 的 padding —— 用户看到的「默认展开、里面什么都没有，那一条
    // 却变宽」。重试接口可以等 5 秒，但界面不能空着脸等。
    if (!body.firstChild) body.appendChild(loadingHint());
    var key = String(sel);
    var now = Date.now();
    if (now - (lastBodyHeal[key] || 0) < 5000) return;
    lastBodyHeal[key] = now;
    var loading = body.querySelector('[data-cc-hint="loading"]');
    if (typeof selectSession !== 'function') {
      try { body.removeChild(loading); } catch (e) { /* 忽略 */ }
      return;
    }
    try { state.sessionDetail = null; } catch (e) { /* 忽略 */ }
    ccFromUserClick = sel;
    var p = selectSession(sel);
    // 成功时 02 会把卡体整块换成真详情（占位随旧节点一起被清掉）；失败时
    // __ccPlaceDetailHint 会把占位改写成「加载失败…」。两种情况都不要在这里
    // 主动删占位 —— 否则失败 / 指纹去重跳过时又回到 21px 空白。
    if (p && typeof p.then === 'function') {
      var clearLoading = function () {
        try {
          if (loading && loading.parentNode === body && body.querySelector('.detail-header')) {
            body.removeChild(loading);
          }
        } catch (e) { /* 忽略 */ }
      };
      p.then(clearLoading, clearLoading);
    }
  }

  /* 2026-12-08：会话卡卡体展开 / 收起动画（max-height keyframes 见
     06-stage.css）。卡体里是完整详情，动画期间用 contain: layout paint
     隔离内部布局，只让外层卡高度变化，避免软件渲染下逐帧重排卡顿。 */
  function qaCardAnimOpen(card) {
    var body = card.querySelector('.bs-cb');
    if (!body) return;
    var h = Math.round(body.getBoundingClientRect().height);
    if (!h) return;
    // 还在「加载中…」占位时给内容回来留一点空间，避免真详情落地再跳一下
    if (!body.querySelector('.detail-header')) h = Math.max(h, 360);
    if (h > 1600) return;              // 超长卡体：直接展开
    body.style.setProperty('--qa-card-h', h + 'px');
    card.classList.add('qa-card-opening');
    clearTimeout(card.__qaCardTimer);
    card.__qaCardTimer = setTimeout(function () {
      card.classList.remove('qa-card-opening');
      body.style.removeProperty('--qa-card-h');
      card.__qaCardTimer = 0;
    }, 300);
  }
  function qaCardAnimClose(card) {
    var body = card.querySelector('.bs-cb');
    if (!body) return false;
    var h = Math.round(body.getBoundingClientRect().height);
    if (!h || h > 1600) return false;  // 超长卡体：直接收
    body.style.setProperty('--qa-card-h', h + 'px');
    card.classList.add('qa-card-closing');
    clearTimeout(card.__qaCardTimer);
    card.__qaCardTimer = setTimeout(function () {
      card.classList.remove('qa-card-closing');
      body.style.removeProperty('--qa-card-h');
      card.classList.add('collapsed');
      card.__qaCardTimer = 0;
    }, 220);
    return true;
  }

  function applyRightInner() {
    var chatAtEntry = st.chat;   // R122-P2-6：记入口时的聊天对象，末尾只有切换过才重刷左栏
    var switching = !!ccSwitchingChat;  // R208：显式切聊天对象的同步窗口
    // R126：全量重建 = 分页归零重来（首屏 50 张，滚底再补）。
    // 2026-12-11：至少 1 张；非空列表绝不允许 slice(0, 0) 一张卡都不建。
    ccShown = Math.max(1, CC_CARD_PAGE);
    // R209：清空 DETAIL 之前先量下「上一张展开卡体」的高度。切群时详情结构
    // 基本一致（卡头 + 系统提示 + 本次输入），把它带到新骨架的占位上，首帧
    // 就占住最终版面，真详情回来只在原地换字，下面 8 张卡不会被整体推下去。
    var switchPrevBodyPx = 0;
    if (switching) {
      try {
        var prevBody = DETAIL.querySelector('#cc-cards .bp-card[data-sid]:not(.collapsed) .bs-cb');
        if (prevBody && typeof prevBody.getBoundingClientRect === 'function') {
          var pr = prevBody.getBoundingClientRect();
          if (pr && pr.height > 0) switchPrevBodyPx = Math.round(pr.height);
        }
      } catch (e) { switchPrevBodyPx = 0; }
    }
    // R118/R119：右栏滚动锚定（详见文件头 captureScrollAnchor 注释）。
    // 入口③（R122-C3 精化）：骨架健在 = DETAIL 内容完好、scrollTop 是实时
    // 有效位置 → force 重抓（每次重建前把锚点推到最新）；骨架没了 = 已被
    // 02 的占位/重建清空，此刻抓只能抓到 0 → 非强制，沿用 ①/② 的好锚点。
    if (DETAIL.querySelector('#cc-cards')) captureScrollAnchor(true); else captureScrollAnchor();
    var groups = chatGroups();
    // 当前会话决定右栏是谁 —— 左栏选中态必须跟着它走。
    // 若反过来只看"最新会话的聊天"，会出现「左栏选中张同学、右栏却是 AI 工具交流群的内容」
    // 这种左右不一致（本层踩过）。所以只要 state.currentSessionId 有主，就以它为准。
    var cur = null;
    try { cur = state.currentSessionId || null; } catch (e) { cur = null; }
    var curS = cur ? S().filter(function (s) { return s.id === cur; })[0] : null;
    // R208：切聊天对象的同步窗口里不能用全局 currentSessionId 把 st.chat 改回旧群
    // —— 此刻它还没被新群的 selectSession 更新（后者排在本函数之后）。跳过覆盖后，
    // selId 会由下面的 list 兜底落到新群最新一条，与 pickChat 传给 selectSession 的一致。
    if (!switching && curS && curS.chatKey && groups.some(function (g) { return g.key === curS.chatKey; })) {
      st.chat = curS.chatKey;
    } else if (!st.chat || !groups.some(function (g) { return g.key === st.chat; })) {
      st.chat = groups.length ? groups[0].key : null;
    }
    var list = st.chat ? sessionsOf(st.chat) : [];
    var selId = null;
    try { selId = state.currentSessionId || null; } catch (e) { selId = null; }
    if (!list.some(function (s) { return s.id === selId; })) selId = list.length ? list[0].id : null;
    // R126：选中会话若落在首屏之外（重开页面时正读着一条旧会话），把分页窗口
    //    扩到包含它 —— 否则它的卡不在首屏，02 渲染出来的详情节点没人接。
    if (selId) {
      for (var si = 0; si < list.length; si++) {
        if (list[si].id === selId) { if (si >= ccShown) ccShown = si + 1; break; }
      }
    }

    // ① R121/R122：把「用户手动展开、且不是本次选中」的卡体摘进离帧容器。
    //    重建会 `DETAIL.innerHTML = ''`，不先摘出来，这些卡连内容一起没了；
    //    而按 r37/旧设计它们会被折叠收起——正是用户反馈的
    //    「手动展开的为什么会自动收起」。
    //    ⚠️ R122：必须在 collectSessionNodes **之前**跑 ——
    //    collectSessionNodes 取「#cc-cards 里第一个 .bs-cb」的子节点当选中卡
    //    内容，而用户展开的卡也有卡体；若它在 DOM 里排在选中卡前面（会话按
    //    时间倒序，完全可能），握走的就是它的节点 → 选中卡与它的内容整体
    //    调包。先摘走，querySelector 必然只剩选中卡的卡体可命中。
    while (ccBodyHold.firstChild) ccBodyHold.removeChild(ccBodyHold.firstChild);
    var keepBodies = {};
    try {
      DETAIL.querySelectorAll('#cc-cards .bp-card[data-sid]').forEach(function (c) {
        if (c.classList.contains('collapsed')) return;
        var sid = c.dataset.sid;
        if (!sid || sid === selId || !ccUserExpanded[sid]) return;
        var b = c.querySelector('.bs-cb');
        if (b) { ccBodyHold.appendChild(b); keepBodies[sid] = b; }
      });
    } catch (e) { /* 快照失败不致命：最差是这张卡照旧被收起 */ }

    // ② 把 02 渲染出来的节点从旧卡体（或直接从 #session-detail）里摘出来；
    //    若它们正躺在离屏暂存区（上一轮从存档 / 记忆切回来），就从那儿取回。
    //    ⚠️ R208：切聊天对象时这些节点**全部属于旧群** —— 一个都不复用，否则
    //    buildCard 会把上一个群的详情塞进新群选中卡，用户先看到旧内容一闪。
    //    HOLD 里的暂存节点同样按 ccHeldChat 校验，换了群就地丢弃。
    var nodes = [];
    if (!switching) {
      nodes = collectSessionNodes();
      if (!nodes.length && ccHeldChat === st.chat) nodes = heldNodes();
    }
    if (switching || ccHeldChat !== st.chat) {
      if (HOLD.firstChild) dropHeldNodes();
    }
    // R193（2026-11-04）：空态占位不是会话内容 —— 「← 选择左侧会话查看完整过程」
    // （index.html 初始态 / 删除会话后）、「加载中…」（selectSession 延迟占位）混进
    // nodes 会被 buildCard 塞进选中卡卡体，表现为「点开卡头底下空无一物、只剩提示」
    // （用户截图反馈）。且 R188 的同会话短路让这张卡不再触发重渲染，提示就永久
    // 留在卡体里。过滤掉占位；过滤后为空 → 末尾 healEmptyBody 自愈补拉。
    nodes = nodes.filter(function (n) {
      return !(n && n.nodeType === 1 && n.classList && n.classList.contains('empty-hint'));
    });

    // ②′ 从「存档 / 记忆」切回「会话」时，必须先把借出去的面板还回原页 ——
    //     否则下面那句 `DETAIL.innerHTML = ''` 会把面板从文档里摘掉、又没人放回去，
    //     真机的存档 / 记忆 页就永久空白了（探针踩到过：#memory-detail 变 null）。
    Object.keys(AUX_PANES).forEach(function (k) { giveBack(AUX_PANES[k]); });

    // ③ 重建骨架：先清空（顺手把头部也清了），再把头部挂回最前
    // ⚠️ R118/R119：`innerHTML = ''` 会把 DETAIL（.detail-pane，右栏的滚动容器，
    //    overflow-y:auto）的 scrollTop 清零。新会话卡按时间倒序插在最顶，
    //    用户正在下面读旧卡片时视野被整个弹回顶部。锚点在清空前就已抓好
    //    （文件头三个入口），重建完成后按高度差补偿恢复。用户本来就在顶部
    //    （scrollTop≈0）则不恢复：新卡出现在顶部即所见（聊天式跟随）。
    DETAIL.innerHTML = '';
    ensureHead('sessions');

    // ④ 会话卡（最新在上，当前会话默认展开，卡体里放 02 渲染的内容）
    //    R126：只建前 ccShown 张 —— 全量一次性建 DOM 是这个页面打开卡顿的
    //    根因（4115 条会话 ≈ 1s 主线程阻塞，见 CC_CARD_PAGE 注释）；之外的卡
    //    由 loadMoreCards 滚底补，不在打开路径上。
    var cards = document.createElement('div');
    cards.id = 'cc-cards';
    cards.setAttribute('data-cc', '1');
    // 2026-12-11（P0）：逐卡 try/catch + 整轮兜底。旧实现直接
    // `cards.appendChild(buildCard(...))`：任意一张 cardHead/buildCard 抛错，
    // 整个 forEach 立刻中断；而 DETAIL.innerHTML 已经清空、ensureHead 已把
    // 「该聊天的 N 次处理 · 按时间倒序」挂上 —— 用户看到的就是标题下整块空白。
    var renderedCards = 0;
    var firstCount = list.length ? Math.min(ccShown, list.length) : 0;
    try {
      list.slice(0, firstCount).forEach(function (s) {
        if (appendCardSafe(cards, s, selId, nodes)) renderedCards += 1;
      });
    } catch (e) {
      try { console.error('[chat-chrome] 会话卡批量渲染中断：', e); } catch (e2) { /* ignore */ }
    }
    if (list.length && !renderedCards) {
      // 连兜底卡都没挂上（极端 DOM 异常）：至少要告诉用户“不是没有记录”，
      // 不能只留一个说“有 N 次处理”的标题。
      var failedAll = document.createElement('div');
      failedAll.className = 'bp-empty cc-cards-failed';
      failedAll.textContent = '会话卡渲染失败，未能显示这 ' + list.length
        + ' 条处理记录；请刷新或重新进入会话选择。';
      cards.appendChild(failedAll);
      try { console.warn('[chat-chrome] 会话卡全部渲染失败：', list.length); } catch (e) { /* ignore */ }
    }
    if (!st.chat) {
      // 零会话白板：整个应用一条会话都没有 —— 给萌新一条「怎么让这里出现内容」的路
      var em0 = document.createElement('div');
      em0.className = 'bp-empty';
      em0.textContent = '这里会记录机器人的每次应答。把机器人拉进群、@ 它说句话，记录就会出现在左侧';
      cards.appendChild(em0);
    } else if (!list.length) {
      var em = document.createElement('div');
      em.className = 'bp-empty';
      em.textContent = '这个聊天还没有会话记录——有人 @ 它或触发关键词时，这里会产生新记录';
      cards.appendChild(em);
    }
    var moreEl = moreHintEl(list.length);
    if (moreEl) cards.appendChild(moreEl);
    DETAIL.appendChild(cards);

    // R208：切聊天对象时，选中卡卡体只放「加载中…」占位：
    //   ① 绝不挂旧群详情节点（上面 nodes 已置空）；
    //   ② 末尾 healEmptyBody 看见 firstChild 就不再发第二次 selectSession
    //      （两个请求 / 两个 hintTimer / 二次重建的源头）；
    //   ③ 新详情回来由 renderSessionDetail 包裹层原地填进这张卡体，骨架不重建。
    //   占位只写进卡体，绝不碰 DETAIL.innerHTML —— #cc-cards / 会话头始终在文档里。
    if (switching && selId) {
      var selCard0 = null;
      var cards0 = cards.querySelectorAll('.bp-card[data-sid]');
      for (var ci = 0; ci < cards0.length; ci++) {
        if (cards0[ci].dataset.sid === String(selId)) { selCard0 = cards0[ci]; break; }
      }
      var body0 = selCard0 && selCard0.querySelector('.bs-cb');
      if (body0 && !body0.firstChild) {
        var hint0 = loadingHint();
        // R209：占位沿用上一张展开卡体的高度（06-stage.css 的 .empty-hint
        // 原本只有 24px padding，内联 min-height 优先级更高）。夹在
        // 160~900px：极短 / 极长的旧详情都不至于把版面撑歪。
        if (switchPrevBodyPx >= 160) {
          hint0.style.minHeight = Math.min(switchPrevBodyPx, 900) + 'px';
          hint0.dataset.ccHold = String(switchPrevBodyPx);
        }
        body0.appendChild(hint0);
      }
      if (selCard0) selCard0.classList.remove('collapsed');
    }

    // ⑤ 卡体里的工具卡：压成原型 .tool-step 单行 + 「查看原文」按钮
    //    （节点可能刚从 HOLD 取回、上一轮已经改造过 —— skinTools 是幂等的）
    skinTools(cards);

    // ⑤′ 运行中的卡自动展开（r37）：重建后按 runSeen 账本补一次迁移检测 ——
    //     首次见到活跃会话时这里负责掀开；已有账目的卡不会重复动作。
    autoFoldTick();

    // R121/R122-C1：把用户手动展开的卡还回去（卡体内容 + 展开态）。
    // R122-C1（P1-3「账在卡亡」自愈）：遍历账本 ccUserExpanded 而不是
    // keepBodies —— 慢接口 >200ms 的占位清空（02 的 hintTimer）会把展开卡体
    // 连内容一起销毁，那时 keepBodies 里没有这张卡，旧代码就永远把它留在
    // 折叠态（账还在、卡已亡）。现在按账本逐张恢复：keepBodies 有 → 原卡体
    // 挂回；没有 → 建「加载中…」占位盒 + 后台重拉 /api/sessions/:sid，回来
    // 后按参数定位填回同一张卡（renderSessionDetail 包裹层 sel = arguments
    // [0].id，不抢当前选择）。放在 autoFoldTick 之后——它只按状态迁移动作，
    // 被恢复的卡不受影响；放在滚动恢复之前——卡体挂回会改高度，那一截得算
    // 进锚点补偿。
    restoreExpanded(cards, list, selId, keepBodies);

    // R118/R119：滚动锚定恢复（说明见文件头 captureScrollAnchor）。放在
    // autoFoldTick 之后——它掀开/收起卡体会改高度，那一截得算进高度差补偿。
    restoreScrollAnchor();

    // ⑥ 卡片：点卡头 = 切到那条会话（= 展开它）／点已展开的卡头 = 收起
    cards.addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('[data-cc-fold]');
      if (!b) return;
      var card = b.closest('.bp-card');
      if (!card) return;
      if (card.__qaCardTimer) {
        // 动画中又点了：先把当前动画收尾，再按实际状态处理这次点击。
        // 展开中点 = 立刻转收起；收起中点 = 立刻转展开，不吞点击。
        clearTimeout(card.__qaCardTimer);
        card.__qaCardTimer = 0;
        var wasClosing = card.classList.contains('qa-card-closing');
        card.classList.remove('qa-card-opening', 'qa-card-closing');
        var ab = card.querySelector('.bs-cb');
        if (ab) ab.style.removeProperty('--qa-card-h');
        if (wasClosing) card.classList.add('collapsed');
      }
      if (card.classList.contains('collapsed')) {
        // R117：**点击即展开**（同步，绝不等 /api/sessions/:id 回来）。
        // R116 把展开保证挪进了 renderSessionDetail 包裹层，而包裹层要等详情
        // 接口拉完 + 渲染完才跑（大会话服务端 structuredClone + 网络 + 前端渲染，
        // 几百毫秒起）——用户眼里就是"点了愣一会才弹出来"（2026-10-14 用户复现，
        // 点已中止会话卡的卡头）。展开是纯选择语义，点下去就该立刻发生；
        // 内容随后由包裹层 wantExpand/fresh 分支填（那边也会兜底再摘一次）。
        // 卡体没有就先从离帧暂存区捞回被手风琴收起的旧卡体（R122-C5，内容
        // 现成、无需重拉），再没有才建「加载中…」占位盒：展开立刻有内容区，
        // 「别的卡收回卡体并折叠」的新选中态语义也提前保持一致。
        card.classList.remove('collapsed');
        ccUserExpanded[card.dataset.sid] = true;   // R121：用户手动展开 → 记账
        ccUserPickAt = Date.now();                 // R122-B：用户接管，暂停自动跟随
        var body0 = card.querySelector('.bs-cb');
        var parked = null;
        if (!body0) { parked = pullParkedBody(card.dataset.sid); card.appendChild(parked || loadingBody()); }
        // R121：手风琴——用户点了这张，别的展开卡收起（这是用户动作，明确意图）。
        // 原来只在"新建卡体"时才收，导致点已有卡体的卡时多张同时展开、状态不确定；
        // 现在无论卡体是否已存在都收，语义确定。
        // R122-C5：收起的卡体 park 进离帧容器而不是销毁 —— 用户马上又点开它时
        // 能从暂存区原样捞回（上面那行），不用重拉详情、不闪「加载中…」。
        cards.querySelectorAll('.bp-card[data-sid]').forEach(function (c) {
          if (c !== card) {
            var b2 = c.querySelector('.bs-cb');
            if (b2) { b2.dataset.ccOwner = c.dataset.sid; ccBodyHold.appendChild(b2); }
            c.classList.add('collapsed');
            delete ccUserExpanded[c.dataset.sid];   // R121：被手风琴收起的卡销账
          }
        });
        // R188：卡体内容现成（就在 DOM 里 / 刚从暂存区捞回）且该卡本来就是
        // 当前选中会话时，**不走 selectSession** —— 那会全量拉详情 + 整块重渲染
        // （大会话几百毫秒级主线程阻塞），反复点同一张卡头（展开→收起→再展开）
        // 就是被这个拖卡的。展开态已由上面的 class 切换同步保证；运行中的会话
        // 内容由 SSE / loadSessions 轮询照常刷新。只有「换了一条会话」或
        // 「占位盒还在等内容」才走正式选中。
        qaCardAnimOpen(card);   // 卡体高度展开动画（max-height keyframes）
        var needSelect = !(String(state.currentSessionId || '') === String(card.dataset.sid || '') && (body0 || parked));
        if (needSelect) {
          ccFromUserClick = card.dataset.sid;      // R122-B：标记这次 selectSession 是用户发起
          if (typeof selectSession === 'function') selectSession(card.dataset.sid);
        }
      } else {
        ccSwitchSealUntil = 0;               // R209：用户接管，立刻停止首帧收口
        // R121：用户手动收起 = 销账（并取消这条会话的"待展开"意图，否则连点两下
        // 时晚到的详情渲染会凭 ccPendingExpand 又把卡抢开）。
        delete ccUserExpanded[card.dataset.sid];
        if (ccPendingExpand === card.dataset.sid) ccPendingExpand = null;
        if (qaCardAnimClose(card)) return;   // 200ms 收起（contain 隔离详情布局）
        card.classList.add('collapsed');
      }
    });

    // R193：选中卡卡体空置自愈（占位被过滤 / 无内容可搬时补拉详情）
    if (selId) healEmptyBody(selId);

    // R209：本同步回合的**最后一道**不变量 —— autoFoldTick / restoreExpanded /
    // healEmptyBody 之后再收口，保证「浏览器画这一帧」时选中卡已经是展开态且有
    // 卡体。异步详情回来时 renderSessionDetail 包裹层只换卡体内容，不再掀开卡片。
    ccSealSelected(cards, selId, switching ? 'rebuild:switch' : 'rebuild');

    // R208：全量重建出来的节点会重播 .collapsible[open] > * 的 pageIn 入场动画，
    // 直接推到终态（切聊天对象 / SSE 自动跟随都不该"整体淡入一次"）。
    settleEntranceAnimations(cards);

    // R122-P2-6：只有 st.chat 被兜底改过（切换了聊天对象）才需要重刷左栏
    // 选中态；没变就别跑 —— 同一个 tick 里 renderSessionList 包裹层已经跑过
    // 一次 fillLeft + refreshCards，双 fillLeft 白跑一轮 reconcile。
    if (st.chat !== chatAtEntry) fillLeft();
  }

  /** 右栏 = 「存档」/「记忆」页（原型 bpRightRender 的后两个分支）。
   *
   *  做法与「会话」页一致：**搬真机的面板进来**，而不是照原型重画一份。
   *   · 存档 → 04-archive-usage.js 的 #chat-detail（消息存档表 + 唤醒/标记已读/
   *            清空/选择删除/手动发测试消息整排工具栏）
   *   · 记忆 → 05-memory-settings.js 的 #memory-detail（群友印象卡 + 拉取群成员 /
   *            添加印象 / 整理本群记忆）
   *  这样 04 / 05 的渲染、事件、轮询全部原样生效，本层只负责"搬到右栏"这件事。 */
  function applyRightAux(m) {
    var paneId = AUX_PANES[m];
    if (!paneId) return;

    // ① 会话页的节点先离屏暂存（切回会话时原样取回），另一块面板先还回原处
    stashSessionNodes();
    Object.keys(AUX_PANES).forEach(function (k) { if (AUX_PANES[k] !== paneId) giveBack(AUX_PANES[k]); });

    // ② 左栏选中态：跟着该页当前选中的聊天对象走（首次进入则沿用 st.chat）
    var groups = chatGroups();
    var link = currentKey(m);
    if (link && groups.some(function (g) { return g.key === link; })) {
      st.chat = link;
    } else if (!st.chat || !groups.some(function (g) { return g.key === st.chat; })) {
      st.chat = groups.length ? groups[0].key : null;
    }

    // ③ 骨架：清空（头部与两块面板一起被摘出文档）→ 建头 → 把面板挂回去。
    //    ⚠️ 借出过的面板对象引用还在（borrowed 里），appendChild 就能回到文档。
    DETAIL.innerHTML = '';
    ensureHead(m);
    var pane = borrow(paneId);
    if (pane) {
      if (pane.parentElement !== DETAIL) {
        pane.classList.add('cc-aux-pane');
        DETAIL.appendChild(pane);
      }
      // 面板自带 detail-header（聊天名 + 工具栏），所以右栏不再加第二层标题
    }
    fillLeft();
  }

  /** 轮询刷新：卡头文字就地更新（签名守卫）+ R122 增量补卡/删卡/排序。
   *  原来新会话只能等全量重建（自动跟随触发）才在右栏出现 —— 短会话、或被
   *  R122-B 暂停了自动跟随时，右栏列表是旧的（左右栏计数不一致）。现在每次
   *  刷新都把 #cc-cards 同步成 sessionsOf(st.chat) 的真实内容：缺的卡按
   *  startedAt 倒序插入（新建卡一律折叠、无卡体，选中卡走既有渲染路径），
   *  消失的卡移除。插入/移除会改高度 → 用和左栏同款的滚动补偿保住阅读位置。 */
  function refreshCards() {
    var cards = DETAIL.querySelector('#cc-cards');
    if (!cards || !st.chat) return;
    var list = sessionsOf(st.chat);
    // R209：刷新里也要认得「哪张是选中卡」。02 的 renderSessionList 会在
    // selectSession 里同步调到这里，补卡用的是 buildCard(s, null, null)（一律
    // 折叠、无卡体），正是「先全折叠、下一拍才掀开第一张」的第二个来源。
    var selNow = null;
    try { selNow = state.currentSessionId || null; } catch (e) { selNow = null; }
    if (!list.some(function (s) { return String(s.id) === String(selNow); })) {
      selNow = list.length ? list[0].id : null;
    }
    // 2026-11-25 修（P2）：选中会话若因顶部新增会话被挤出分页窗口，先把窗口
    //   扩到包含它，否则下面的“删除窗口外卡”会把选中卡连同详情一起删掉，
    //   而 currentSessionId 仍指向它，连占位提示都不会出现。
    var selIdx = list.findIndex(function (s) { return String(s.id) === String(selNow); });
    if (selIdx >= ccShown) ccShown = selIdx + 1;
    var map = {};
    list.forEach(function (s) { map[s.id] = s; });
    // R122：右栏滚动锚定（补卡插顶会把下面内容推下去）
    var top0 = DETAIL.scrollTop, h0 = DETAIL.scrollHeight;
    // ① 卡头就地更新（R115 签名守卫，内容没变不碰 DOM）
    cards.querySelectorAll('.bp-card[data-sid]').forEach(function (card) {
      var s = map[card.dataset.sid];
      var btn = card.querySelector('.bp-ch');
      if (s && btn) {
        var h = '';
        try {
          h = cardHead(s);
          card.__qaHeadErr = false;
        } catch (e) {
          // 单张卡头失败只跳过这张；不能让轮询刷新把后面的卡也中断。
          if (!card.__qaHeadErr) {
            card.__qaHeadErr = true;
            try { console.error('[chat-chrome] 会话卡头刷新失败：', s.id, e); } catch (e2) { /* ignore */ }
          }
          return;
        }
        if (btn.getAttribute('data-head') !== h) {
          btn.innerHTML = h;
          btn.setAttribute('data-head', h);
        }
      }
    });
    // ①′（2026-11-16 移除）「重试 / 中止」已移入详情头 h2，由 02 的
    //     renderSessionDetail 随状态变化重绘，这里不再同步卡片底部动作条。
    // ② 删卡：列表里没有的（会话被删除 / 清空已结束）；同时删掉落在分页窗口
    //    之外的卡 —— 否则窗口被新会话挤出时旧卡留在 DOM，滚到底补卡会出现重复。
    //    2026-11-25 修（P2）。
    var winIds = {};
    list.slice(0, ccShown).forEach(function (s) { winIds[String(s.id)] = 1; });
    cards.querySelectorAll('.bp-card[data-sid]').forEach(function (card) {
      if (!map[card.dataset.sid] || !winIds[String(card.dataset.sid)]) card.remove();
    });
    // ③ 补卡 + 排序：缺的卡建出来（结构同 applyRightInner：卡头 + data-head 签名），
    //    然后整体按 list 顺序重排（只移动节点，不重建 → 展开态/卡体原生保留）
    //    R126：只在分页窗口内补 —— 不然轮询一次就把 4115 张卡全补回来，分页白做。
    var existing = {};
    cards.querySelectorAll('.bp-card[data-sid]').forEach(function (c) { existing[c.dataset.sid] = c; });
    var win = list.slice(0, ccShown);
    win.forEach(function (s) {
      if (existing[s.id]) return;
      // 2026-12-11：补卡也走逐卡兜底，一张坏数据不能中断整轮补卡。
      var node = buildCardSafe(s, null, null);
      if (node) existing[s.id] = node;
    });
    var prev = null;
    win.forEach(function (s) {
      var el = existing[s.id];
      if (!el) return;                       // 这张卡构建/兜底都失败：跳过，别把 null 塞进 DOM
      if (prev) { if (prev.nextElementSibling !== el) prev.after(el); }
      else {
        var firstCard = cards.querySelector('.bp-card');
        if (firstCard !== el) cards.insertBefore(el, firstCard || null);
      }
      prev = el;
    });
    // ④ 空态提示：常驻节点只切 hidden（同左栏 W_EMPTY 的处理）
    // 2026-11-25 修（P2）：.cc-deleted-hint 也是 .bp-empty，不能被通用空态
    //   逻辑一起 hidden 掉，否则“选择左侧会话”只闪一个轮询周期。
    var em = cards.querySelector('.bp-empty:not(.cc-deleted-hint)');
    if (em) em.hidden = list.length > 0;
    // R126：分页提示条跟着真实条数走（删会话/清空会让「还有 N 条」失真；
    //    窗口被新会话挤出时也要能补出提示条）
    var hintEl = document.getElementById('cc-more');
    var restN = list.length - ccShown;
    if (restN > 0) {
      if (hintEl) hintEl.textContent = '向下滚动加载更多（还有 ' + restN + ' 条）';
      else cards.appendChild(moreHintEl(list.length));
    } else if (hintEl) hintEl.remove();
    // 2026-11-25 修（P2）：选中的会话被删除后，旧实现只剩全折叠的卡头、没有
    //   任何提示（"已删除"写进了即将被删的卡体）。这里在列表非空但无有效选中时
    //   给一个常驻占位；有选中时自动移除。
    var hintNode = cards.querySelector('.cc-deleted-hint');
    var curSel = null;
    try { curSel = state.currentSessionId || null; } catch (e) { curSel = null; }
    var hasSel = !!(curSel && list.some(function (s) { return String(s.id) === String(curSel); }));
    if (!hasSel && list.length) {
      if (!hintNode) {
        hintNode = document.createElement('div');
        hintNode.className = 'bp-empty cc-deleted-hint';
        cards.appendChild(hintNode);
      }
      hintNode.hidden = false;
      hintNode.textContent = '选择左侧会话查看完整过程';
    } else if (hintNode) {
      hintNode.remove();
    }
    autoFoldTick();
    // R209：只在切群窗口内收口。窗口外用户手动收起选中卡是受尊重的（R121），
    // 不能被每轮轮询强行掀开；窗口内则必须保证首帧不留「全折叠」状态。
    if (Date.now() < ccSwitchSealUntil) ccSealSelected(cards, selNow, 'refresh');
    // R122：滚动恢复（补偿新增/删除卡的高度，见函数开头的说明）
    if (top0 > 4) {
      var d = DETAIL.scrollHeight - h0;
      DETAIL.scrollTop = top0 + (d > 0 ? d : 0);
    }
  }

  // ── r37：会话卡随运行状态自动展开 / 收起 ─────────────────────────────────
  //  用户拍板：「运行中的展开，运行结束之后自动收起」。
  //  · 活跃（isLive = running / waiting，等待下一轮也算还没跑完）→ 展开卡体看实时输出；
  //  · 跑到终态（已发言 / 未回复 / 出错 / 中止）→ 自动收起。
  //  ⚠️ 只在**状态迁移**时动作（runSeen 记住每个会话上一次的活跃态）：
  //    用户手动收起运行中的卡、或手动展开已结束的卡，轮询一律不跟用户抢 ——
  //    没有迁移就什么都不做。
  //  ⚠️ runSeen 是模块级长期账本，**不能**在 applyRightInner 重建卡时清零：
  //    重建会把非选中卡一律折叠，若清零账本，每次重建都会把「运行中但非选中」的卡
  //    重新 selectSession 一遍，把用户手动选中的别的会话顶掉（r37 探针踩过）。
  var runSeen = {};
  // 用户手动展开过的「工具原文」：key = 工具名 + 入参 + 结果的内容指纹。
  // 只用于跨重渲染恢复展开态；上限 300 条，超了整份清掉（长会话防内存增长）。
  var tsOpenKeys = {};
  function autoFoldTick() {
    if (!st.chat) return;
    var map = {};
    sessionsOf(st.chat).forEach(function (s) { map[s.id] = s; });
    DETAIL.querySelectorAll('.bp-card[data-sid]').forEach(function (card) {
      var s = map[card.dataset.sid];
      if (!s) return;
      var act = isLive(s) ? 'active' : 'over';
      var prev = runSeen[s.id];
      if (prev === act) return;              // 无迁移：不动（尊重用户手动折叠/展开）
      if (act === 'active') {
        if (!card.classList.contains('collapsed')) { runSeen[s.id] = act; return; }
        // ⚠️ 2026-11-20 复审（P0）：账本必须在 selectSession **之前**推进。
        //    02 的 selectSession 会同步 renderSessionList → refreshCards →
        //    autoFoldTick 重入；账本还没写的话，嵌套那轮看到 prev=undefined 会再调
        //    selectSession —— 无限递归 + 上千个并发详情请求。
        runSeen[s.id] = act;
        if (card.querySelector('.bs-cb')) {
          card.classList.remove('collapsed');       // 有卡体 → 直接掀开
        } else if (typeof selectSession === 'function') {
          // 被「用户接管」暂停窗口跳过（返回 null）时，本次状态迁移就算处理过了：
          // 不每轮重试。否则窗口一过就会突然把用户正在读的会话换走，与 02 的
          // 自动跟随"只发一次"语义也不一致。下一次真实状态迁移会重新触发。
          selectSession(s.id);
        }
        return;
      }
      runSeen[s.id] = act;
      // 活跃 → 终态：自动收起。⚠️ R121：用户手动展开过的卡不自动收 ——
      // 用户点开来看的，跑完了也留着（「手动展开的为什么会自动收起」）。
      if (prev === 'active') {
        if (!ccUserExpanded[s.id]) card.classList.add('collapsed');
      }
    });
  }

  // ── 生效 / 复位 ─────────────────────────────────────────────────────────
  var active = false;

  function activate() {
    if (active) return;
    active = true;
    ccSwitchSealUntil = Date.now() + 1500;   // R209：首次打开同样要守住首帧
    buildStatic();
  initSplitter();
    // 头像兜底：img 加载失败时把首字揭开。左栏绑 W_LIST、右栏绑 DETAIL ——
    // 两个都是长期容器（W_LIST 内部整体重绘、DETAIL 换 innerHTML），
    // delegation 只绑一次就够，不能逐个 img 绑。
    bindAvatarFallback(W_LIST);
    bindAvatarFallback(DETAIL);
    // R126：右栏会话卡分页的滚底加载（02 同款 loader，幂等 —— 重复调用只更新回调）。
    // 不挂的话首屏 50 张之外的会话永远补不进来。
    if (typeof attachScrollLoader === 'function') {
      // key='cards'：同一个 #session-detail 还挂着 02 的存档消息分页回调（key='archive'）。
      attachScrollLoader('session-detail', function () { loadMoreCards(); }, 'cards');
    }
    fillLeft();
    applyRight(true);                 // 右栏按当前页面分派：见 applyRight / applyRightAux
    // 原型：进页面就是「最新一条默认展开」，不是空着让用户先点一下。
    // ⚠️ 只在「会话」页做 —— 存档 / 记忆 的默认选中要等后端数据（state.chats /
    //    state.memoryFiles）到齐，由 autoPick() 负责，见文件末尾对 loadChats /
    //    loadMemoryView 的包裹。
    if (tabNow() === 'sessions') {
      var sel = null;
      try { sel = state.currentSessionId || null; } catch (e) { sel = null; }
      var list = st.chat ? sessionsOf(st.chat) : [];
      if (!sel && list.length && typeof selectSession === 'function') selectSession(list[0].id);
    } else {
      autoPick();
    }
  }

  function deactivate() {
    if (!active) return;
    active = false;
    // 2026-11-20 修（P2）：搜索词只存在 st.q 里，而 buildStatic() 重建的输入框
    // 没有 value —— 不清掉的话，关掉全屏页再进来就是"空输入框 + 仍按旧词过滤"，
    // 清空按钮也不显示（data-show 默认 0），只能再打一个字才恢复。
    st.q = '';
    st.status = 'all';
    st.chatFilter = 'all';
    st.memFilter = 'all';
    // ⚠️ 借来的 #chat-detail / #memory-detail 必须先还回 #view-chats / #view-memory：
    //    它们是**真机那两个页面的正式面板**，留在右栏里会让用户切回存档页时看到空白。
    giveBackAll();
    // 分隔条必须跟左栏一起收掉：留着它会让下次 initSplitter 提前 return，
    // 旧监听还绑在已 remove 的旧 LIST 上（拖动没反应），窗口 resize 监听也会叠加。
    disposeSplitter();
    // 还回原位：把 .session-status 放回列表头，隐藏的节点恢复显示
    var ss = document.querySelector('.session-status');
    var head = LIST.querySelector('.list-head');
    if (ss && head) head.appendChild(ss);
    var cnt = document.getElementById('session-count');
    var lhRow = head && head.querySelector('.lh-row');
    if (cnt && lhRow) lhRow.insertBefore(cnt, lhRow.firstChild);
    ['#cc-search-wrap', '#cc-left', '#cc-actions'].forEach(function (sel) {
      var el = document.querySelector(sel);
      if (el) el.remove();
    });
    W_SEARCH = W_LIST = W_ACTS = null;
    W_SEC_PAGE = null; W_NAVS = null; W_SEC_G = null; W_SEC_P = null;
    W_ROWS_G = null; W_ROWS_P = null; W_EMPTY = null;
    var items = document.getElementById('session-items');
    var more = document.getElementById('session-more');
    if (items) items.classList.remove('cc-hide');
    if (more) more.classList.remove('cc-hide');
    if (head) head.classList.remove('cc-hide');
  }

  // 打开全屏页前的落点 —— 关闭时还原（原型 v23）。
  // 不还原的话：「会话选择」里点一下「存档」再点返回，主界面会停在存档页，
  // 看起来像"退不出去"（原型用户实测报过同一个 bug）。
  var bpPrevSub = null, bpWasOpen = false, bpWasChat = false;

  function sync() {
    var open = !BIG.hidden;                                        // 全屏页可见（chat / setup 都算）
    var chatOn = open && BIG.classList.contains('mode-chat');
    var wasOpen = bpWasOpen;
    var wasChat = bpWasChat;
    bpWasOpen = open;      // 先落状态：下面还原里的 switchTab 会再次触发本函数，别重复还原
    bpWasChat = chatOn;
    if (open && !wasOpen) {
      bpPrevSub = tabNow();
    } else if (!open && wasOpen) {
      var back = bpPrevSub; bpPrevSub = null;
      // ⚠️ 2026-11-20：程序化跳转（全屏页里点「去设置 / 去连接」、就绪圆点）
      //    会先把 tab 切走，再关全屏页；这里若还按 bpPrevSub 还原，就会把
      //    刚跳过去的那一页顶掉。14-chrome 在 closeBigPage 前打了短时标记。
      var supTs = 0;
      try { supTs = Number(window.__ccSuppressBpRestore) || 0; window.__ccSuppressBpRestore = 0; } catch (e) { /* 忽略 */ }
      var suppressed = supTs && (Date.now() - supTs < 1500);
      if (!suppressed && back && back !== tabNow()) { try { switchTab(back); } catch (e) { /* 忽略 */ } }
    }
    if (chatOn) activate(); else deactivate();
    if (chatOn) applyRight(true);
    // 打开「会话选择」全屏页：左栏导航 + 会话行按 PCL CE 的方式逐项弹入。
    // sync 只由 hidden / class 变化触发，不会在 SSE 刷列表时重播。
    if (chatOn && !wasChat && W_LIST && typeof qaSideCascade === 'function') {
      try { qaSideCascade(W_LIST, '.bp-nav, .bp-row', { step: 20, maxDelay: 140, limit: 12 }); } catch (e) { /* 忽略 */ }
    }
  }

  // 大屏页开关（hidden 属性）与两个 mode class 的变化都盯住
  try {
    new MutationObserver(function () { sync(); }).observe(BIG, {
      attributes: true, attributeFilter: ['hidden', 'class']
    });
  } catch (e) { /* 忽略 */ }

  // .session-status 被搬出 / 回挂时把它再搬回右栏状态条
  try {
    new MutationObserver(function () {
      if (!active) return;
      var bar = DETAIL.querySelector('.chat-status');
      if (bar) rehomeStatus(bar);
    }).observe(LIST, { childList: true, subtree: true });
  } catch (e) { /* 忽略 */ }

  /** 包裹一个**异步**全局函数：它 resolve 之后再跑 after（数据到齐才能做的事）。
   *  与同步包裹同一套思路，只是把回调挂到 promise 上。 */
  function wrapAsync(name, after) {
    var f = window[name];
    if (typeof f !== 'function') return;
    window[name] = function () {
      var p = f.apply(this, arguments);
      var run = function () { if (!active) return; try { after(); } catch (e) { /* 忽略 */ } };
      try { Promise.resolve(p).then(run, run); } catch (e) { run(); }
      return p;
    };
  }

  // 包裹全局函数（不改 02 / 04 / 05 一个字符）
  (function wrap() {
    var rl = window.renderSessionList;
    if (typeof rl === 'function') {
      window.renderSessionList = function () {
        var r = rl.apply(this, arguments);
        if (active) {
          try {
            fillLeft();
            // 2026-11-20 修（P2）：全屏页打开时首个 loadSessions 还没回来 →
            // st.chat 为空、右栏是白板；而 refreshCards 在 !st.chat 时直接返回，
            // 列表到达后没有任何路径再建右栏（只能手动点一张卡）。
            if (!st.chat) applyRight(true);
            else refreshCards();
          } catch (e) { /* 忽略 */ }
        }
        return r;
      };
    }
    var rd = window.renderSessionDetail;
    if (typeof rd === 'function') {
      window.renderSessionDetail = function () {
        var m = tabNow();
        // R114：02 的 renderSessionDetail 会 `detail.innerHTML = 整串` 覆盖
        // #session-detail —— 而 #session-detail 就是本层 DETAIL（装着 #cc-cards
        // 骨架 + 头部）。旧路径一发现 #cc-cards 没了就 applyRight(true) 把整个
        // 选择器（左栏 + 全部卡片）推倒重建 → 满屏闪，正是用户报的
        // 「有新对话出现会话选择界面就会刷新导致页面闪烁」的右半部分。
        //
        // 新路径（会话页 + 骨架健在）：调用前把 DETAIL 里的本层节点（全带
        // data-cc）摘进离屏 HOLD，02 的整块覆盖就只清掉它自己上一轮的节点；
        // 调用后把 02 的新节点收进**当前会话**的卡体、骨架按原顺序挂回 ——
        // 只换当前卡的内容，别的卡片不动、滚动位置不丢。
        // 任何意外（没激活 / 骨架没了 / 没有当前会话 / 抛错）回退旧的全量重建。
        if (!active) return rd.apply(this, arguments);
        if (m !== 'sessions') {
          var rAux = rd.apply(this, arguments);
          try { applyRightAux(m); } catch (e) { /* 忽略 */ }
          return rAux;
        }
        var cards = DETAIL.querySelector('#cc-cards');
        var sel = null;
        try {
          // R122：优先按「本次渲染的会话」定位卡片。历史上所有调用方传的
          // 都是当前选中会话（loadSessionDetail 有 currentSessionId 守卫、
          // 合批渲染传的也是它），结果不变；按参数定位后才能为「非选中卡」
          // 补内容 —— P1-3 的卡体重填自愈靠这个（见 applyRightInner 末尾）。
          sel = (arguments[0] && arguments[0].id) || state.currentSessionId || null;
        } catch (e) { sel = null; }
        // 按值比对定位选中卡（P3）：session id 含引号 / 反斜杠时，拼
        // `[data-sid="'+sel+'"]` 选择器会抛 SyntaxError 中断整个右栏更新 ——
        // 与文件上方 placeDetailHint 的写法一致，改用 dataset.sid 逐张比对。
        var selCard = null;
        try {
          if (cards && sel) {
            var _all = cards.querySelectorAll('.bp-card[data-sid]');
            for (var _i = 0; _i < _all.length; _i++) {
              if (_all[_i].dataset.sid === String(sel)) { selCard = _all[_i]; break; }
            }
          }
        } catch (e) { selCard = null; }   // 异常回落全量重建路径，不影响其它渲染
        if (!cards || !selCard) {
          // R119（入口①）：回退 = 全量重建。但先别急着让 02 渲染 —— 它的
          // `detail.innerHTML = 整串` 会把 DETAIL 连骨架一起清掉、scrollTop
          // 归零。锚点必须在它动手**之前**抓（R118 就是抓晚了才没挡住：
          // 抓到的是已经归零的 0）。这条路径正是「新会话到达 + 自动跟随」
          // 的主路径：新会话的卡还不存在 → selCard 为 null → 走这里。
          captureScrollAnchor();
          var rFull = rd.apply(this, arguments);
          try { applyRight(true); } catch (e) { /* 忽略 */ }
          return rFull;
        }
        // ① 记滚动快照 —— 必须在把骨架摘进 HOLD **之前**读！
        //    R120（2026-10-14 用户复现「展开卡片后直接弹到最上面」）：旧代码先
        //    `HOLD.appendChild(#cc-cards)` 再读 scrollTop —— 整个滚动内容被摘走，
        //    DETAIL 的 scrollHeight 塌掉、scrollTop 被浏览器钳成 0，快照记下的
        //    是 0；重建后 snaps 把 scrollTop"恢复"成 0 → 每次选中卡重渲染
        //    （点开折叠卡 / SSE patch / 自动跟随）都弹回顶部。运行中的会话被
        //    「贴底跟随」分支掩盖着没发现，读历史卡必现。快照先行，摘骨架随后。
        var snaps = [DETAIL, selCard.querySelector('.bs-cb')].filter(Boolean).map(function (el) {
          return { el: el, top: el.scrollTop, bottom: el.scrollHeight - el.scrollTop - el.clientHeight < 48 };
        });
        // ② 摘骨架进 HOLD（保持顺序，回头原样挂回）
        var chrome = Array.prototype.slice.call(DETAIL.childNodes).filter(function (n) {
          return n.nodeType === 1 && n.hasAttribute('data-cc');
        });
        chrome.forEach(function (n) { HOLD.appendChild(n); });
        // ②′ 卡体还没有真正渲染过详情（新建 / 只有「加载中…」占位）时，先把
        //     02 的指纹清掉：它可能被 SSE 抢先渲染锁成同一份内容，这次调用会
        //     直接 return，新建的卡体就只剩 21px 空白（用户报「默认展开什么
        //     都没有，那一条却变宽」）。清一次指纹只多渲染这一帧，不影响轮询去重。
        var preBody = selCard.querySelector('.bs-cb');
        var preRendered = !!(preBody && preBody.querySelector('.detail-header'));
        if (!preRendered && typeof window.__ccResetDetailFp === 'function') {
          try { window.__ccResetDetailFp(); } catch (e) { /* 忽略 */ }
        }
        // ③ 02 渲染（DETAIL 此刻是空的 → 它的 innerHTML 覆盖只清自己的旧节点）
        var r = null, err = null;
        try { r = rd.apply(this, arguments); } catch (e) { err = e; }
        // ④ 无论成败，先把骨架还回 DETAIL；02 真的渲染了才换卡体内容
        //    （fresh 为空 = 02 指纹未变提前返回 / 或渲染中途抛错 → 保持原样）
        try {
          var fresh = Array.prototype.slice.call(DETAIL.childNodes);
          chrome.forEach(function (n) { DETAIL.appendChild(n); });
          // R116：选中卡的卡体与展开态**与 02 是否重渲染无关**。
          // 旧代码（R114）把"建卡体 / 去 collapsed"整段放在 if (fresh.length) 里 ——
          // 而 02 的 renderSessionDetail 有指纹去重（lastDetailFp）：运行中的会话
          // SSE patch 可能刚渲染过一模一样的内容（id/status/rounds/消息数全同），
          // 点击触发的这次渲染被去重跳过（fresh 为空）→ 展开逻辑整段跳过 →
          // 用户点折叠卡"毫无反应"（2026-10-14 16:41 复现：会话卡点了展开不开）。
          // 展开是**选择语义**，不是渲染结果，必须无条件保证。
          var body = selCard.querySelector('.bs-cb');
          var madeBody = !body;
          if (madeBody) {
            body = document.createElement('div');
            body.className = 'bs-cb';
            selCard.appendChild(body);
            // 别的卡收回卡体并折叠（语义同 applyRightInner：只有选中卡有卡体）。
            // ⚠️ R121：用户手动展开过的卡除外——内容留下、展开态保留。
            cards.querySelectorAll('.bp-card[data-sid]').forEach(function (c) {
              if (c !== selCard && !ccUserExpanded[c.dataset.sid]) {
                var b = c.querySelector('.bs-cb'); if (b) b.remove(); c.classList.add('collapsed');
              }
            });
          }
          // wantExpand：用户主动选中过这个会话 → 必须展开；
          // madeBody：该卡第一次拿到内容 → 也展开（与旧全量重建语义一致）。
          // 其余情况（SSE/轮询刷新且用户手动收过）→ 尊重用户，不动折叠态。
          var wantExpand = ccPendingExpand === sel;
          if (wantExpand) ccPendingExpand = null;
          if (wantExpand || madeBody) selCard.classList.remove('collapsed');
          if (fresh.length) {
            while (body.firstChild) body.removeChild(body.firstChild);   // 旧内容作废（02 已整块重渲染）
            fresh.forEach(function (n) { body.appendChild(n); });
            skinTools(body);      // 工具卡单行化（幂等）
          } else if (madeBody) {
            healEmptyBody(sel);   // R193：02 指纹去重跳过渲染时新建的卡体是空的 —— 自愈
          }
          // R122-P2-8：autoFoldTick 移出 fresh 门 —— 02 指纹未变提前返回
          // （fresh 为空）时也要做运行态迁移检测，否则「跑完自动展开/收起」
          // 要等下一次事件才补上。
          autoFoldTick();         // 运行态自动展开/收起（只在状态迁移时动作）
          // R208：R114 的「骨架摘进 HOLD → 原样挂回」会让 Chromium 重新起步
          // 后代的 pageIn 入场动画（02 读 scrollHeight 时发生过一次样式重算）。
          // 把有限次动画直接推到终态：切群 / 轮询刷新都不再"淡入一下"。
          // 用户手动开合 <details> 不经过本包裹层，折叠面板的开合淡入照旧。
          settleEntranceAnimations(DETAIL);
          // 滚动恢复：贴底跟随 / 原样保留（02 在空 DETAIL 上算出的 scrollTop 不可信）
          var run = false;
          try { var s0 = S().filter(function (x) { return x.id === sel; })[0]; run = !!(s0 && isLive(s0)); } catch (e) { run = false; }
          snaps.forEach(function (sn) { sn.el.scrollTop = (run && sn.bottom) ? sn.el.scrollHeight : sn.top; });
        } catch (e2) {
          try { applyRight(true); } catch (e3) { /* 忽略 */ }
        }
        if (err) throw err;
        return r;
      };
    }
    var sc = window.selectSession;
    if (typeof sc === 'function') {
      window.selectSession = function () {
        // R122-B：暂停窗口内的「系统选择」直接跳过 —— 用户正在读某会话，
        // 不让新会话把选择抢走（视图/左栏高亮/选区内容都不动）。放行两种情况：
        // ① 用户自己点出来的（ccFromUserClick 刚被点击处理置上）；
        // ② 选回当前已选中的会话（无切换，无干扰）。
        // 被跳过时新会话卡照常由 refreshCards 增量补进列表（R122-P0-2）。
        var fromUser = ccFromUserClick === arguments[0];
        ccFromUserClick = null;
        if (!fromUser && arguments[0] && arguments[0] !== state.currentSessionId &&
            Date.now() - ccUserPickAt < CC_PAUSE_MS) {
          return null;
        }
        // R119（入口②）：selectSession 有两条会把 DETAIL 清空的路 —— 02 的
        // 延迟占位（详情 >200ms 才落「加载中…」）与失败时的直写。锚点在
        // sc.apply 之前抓（force=true：用户的新动作，永远重新抓），晚到的
        // 重建才补得回用户的位置。
        captureScrollAnchor(true);
        // R116：记录"用户主动选中"这个动作。
        // 02 的 renderSessionDetail 有 lastDetailFp 指纹去重，若内容与 SSE 抢先渲染的
        // 一致会整体跳过（本层 newNodes 为空）——但"展开了哪个卡"必须由点击意图决定，
        // 不能因为详情内容没变就顺手跳过，否则点了没反应。展开态与渲染解耦。
        ccPendingExpand = arguments[0];
        var r = sc.apply(this, arguments);
        if (active) {
          // 02 会把 #session-detail 直接写成「加载中…」（把本层的骨架一起冲掉），
          // 这里立刻把骨架补回去，别让右栏闪一下空白
          setTimeout(function () {
            if (!active || tabNow() !== 'sessions') return;
            try { if (!DETAIL.querySelector('#cc-cards')) applyRight(true); } catch (e) { /* 忽略 */ }
          }, 0);
          // R117：慢接口 / 失败两条路也要兜底。详情 >200ms 时 02 的延迟占位
          // （selectSession 里的 hintTimer）会把 #cc-cards 整块冲掉；失败时 02
          // 直接写「加载失败」——两种情况骨架都没了。等 promise 落地后再查一次，
          // 缺骨架就 applyRight(true) 重建，右栏不会停在裸文本状态。
          if (r && typeof r.then === 'function') {
            var restoreSkeleton = function () {
              if (!active || tabNow() !== 'sessions') return;
              try { if (!DETAIL.querySelector('#cc-cards')) applyRight(true); } catch (e) { /* 忽略 */ }
            };
            r.then(restoreSkeleton, restoreSkeleton);
          }
        }
        return r;
      };
    }
    // 「存档 / 记忆」页的数据是异步来的：到齐之后再自动选中当前聊天对象，
    // 否则刚切过去时 state.chats / state.memoryFiles 还是空的，右栏会停在
    // 「← 选择左侧会话查看消息存档」——看着又像"点了没反应"。
    wrapAsync('loadChats', function () { if (tabNow() === 'chats') { fillLeft(); autoPick(); } });
    wrapAsync('loadMemoryView', function () { if (tabNow() === 'memory') { fillLeft(); autoPick(); } });
    wrapAsync('renderChatList', function () { if (tabNow() === 'chats') fillLeft(); });
    wrapAsync('renderMemoryList', function () { if (tabNow() === 'memory') fillLeft(); });
  })();

  // 工具卡「查看原文」按钮：委托在 #session-detail 上 —— 它是长期容器，
  // 02 每次 `innerHTML = …` 重写的是它的**子节点**，容器本身和这个监听器都活着。
  // 点击不会误触卡头折叠：卡片折叠委托查的是 [data-cc-fold]，.ts-more 命不中。
  DETAIL.addEventListener('click', function (e) {
    var b = e.target && e.target.closest && e.target.closest('.ts-more');
    if (!b) return;
    var card = b.closest('.tool-card-flow');
    var raw = card && card.querySelector('.ts-raw');
    if (!raw) return;
    var show = raw.hidden;
    raw.hidden = !show;
    b.setAttribute('aria-expanded', show ? 'true' : 'false');
    card.classList.toggle('ts-open', show);
    // 记住展开态，跨重渲染恢复（见 skinTool 里的 data-ts-key）
    var tkey = raw.getAttribute('data-ts-key');
    if (tkey) {
      if (show) {
        tsOpenKeys[tkey] = 1;
        if (Object.keys(tsOpenKeys).length > 300) tsOpenKeys = {};
      } else {
        delete tsOpenKeys[tkey];
      }
    }
  });

  // （2026-11-16 移除）卡片底部动作条的重试 / 中止委托整段删除 ——
  // 按钮已挪进详情头 h2，由 02 的 renderSessionDetail 在节点上直接绑定事件。

  sync();
})();
