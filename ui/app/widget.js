// 桌面悬浮小窗的页面脚本（只服务 ui/widget.html，与主界面的 ui/app/*.js 零共享）。
//
// 职责边界（刻意收窄）：
//   · 只读：GET /api/config（拿主题与刷新间隔）+ 轮询 GET /api/status；
//   · 不发任何写请求 —— 置顶/穿透/尺寸/关闭/打开主界面全在主进程的右键菜单里，
//     页面与主进程之间不架 IPC 桥（少一个桥就少一类"渲染进程指哪打哪"的面）。
//   · 所有 DOM 查询都做空值兜底：卡片在窗口极小/显示异常时也不该整页抛白。
'use strict';
// 2026-11-27：时钟回拨安全的窗口判据（等价于 src/elapsed.js 的 withinWindow）。
// ⚠️ classic script 共享全局词法环境，顶层 const 同名会 SyntaxError（收敛复核 P1），
//    故用 window 属性幂等定义，调用处一律写 window.__elapsedWithin(...)。
if (typeof window !== 'undefined' && typeof window.__elapsedWithin !== 'function') {
  window.__elapsedWithin = (at, ms, t) => { const d = (t === undefined ? Date.now() : t) - Number(at); return Number.isFinite(d) && d >= 0 && d < ms; };
}

(function () {
  const $ = (id) => document.getElementById(id);

  /* 2026-12-09 动画审查（第二轮 P2）：本窗口**刻意不加载** 00-core.js（见文件头
     「与主界面的 ui/app/*.js 零共享」），所以主界面那个 window.qaAnimateOnce 在这里
     不存在。这里就地实现一份等价物：保存引用 + 重入 cancel + finish 清引用。
     ⚠️ 不要改成直接调 qaAnimateOnce —— 那会 ReferenceError，被外层 try/catch 吞掉后
     抖动反馈静默失效。 */
  const animateOnce = (el, frames, options, key = '__qaAnim') => {
    if (!el || typeof el.animate !== 'function') return null;
    const prev = el[key];
    if (prev) { try { prev.cancel(); } catch { /* 已结束 */ } }
    const a = el.animate(frames, options);
    el[key] = a;
    a.addEventListener('finish', () => { if (el[key] === a) el[key] = null; }, { once: true });
    return a;
  };

  /* 与主界面同一个暗号：真实令牌由主进程 installConsoleRequestAuth 在
     webRequest 里换成进程私有凭据（只对 mainWindow / widgetWindow 的
     webContents 生效）。server.token 为空时后端直接放行，本值无人校验。 */
  const CONSOLE_MARKER = 'qq-agent-console';

  const MIN_MS = 1000;   // 与主进程 WIDGET 夹取范围一致
  const MAX_MS = 60000;

  let refreshMs = 2500;
  let timer = null;
  let inFlight = false;
  let prefsInFlight = false;
  let failStreak = 0;
  let lastOkAt = 0;

  // ── 格式化（口径与主界面 00-core.js 的 fmtTokShort / fmtYuan 一致）──
  const fmtTokShort = (n) => {
    const v = Number(n) || 0;
    const abs = Math.abs(v);
    if (abs < 1000) return String(Math.round(v));
    if (abs < 1e6) return `${(v / 1e3).toFixed(1)}k`;
    if (abs < 1e9) return `${(v / 1e6).toFixed(2)}M`;
    return `${(v / 1e9).toFixed(2)}G`;
  };
  const fmtYuan = (n) => {
    const v = Number(n) || 0;
    if (v === 0) return '¥0';
    if (Math.abs(v) < 1) return `¥${v.toFixed(4)}`;
    return `¥${v.toFixed(2)}`;
  };
  const pad2 = (n) => String(n).padStart(2, '0');
  const hhmm = (ts) => { const d = new Date(ts); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };

  /** 文本写入（节点不存在就静默跳过 —— 见文件头兜底约定）。 */
  const setText = (id, text) => { const n = $(id); if (n) n.textContent = text; };
  const show = (id, on) => { const n = $(id); if (n) n.hidden = !on; };

  /** 给元素加/去一个类（节点不存在就跳过）。 */
  const toggleClass = (id, cls, on) => { const n = $(id); if (n) n.classList.toggle(cls, on); };

  function applyTheme(pref) {
    let actual = pref;
    if (pref === 'system') {
      try {
        actual = (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) ? 'light' : 'dark';
      } catch { actual = 'dark'; }
    }
    // 小窗只认 dark/light 两个实体值（主界面的 '?' 整活主题不进桌面卡片）
    document.documentElement.setAttribute('data-theme', actual === 'light' ? 'light' : 'dark');
  }

  /**
   * 拉一次配置：只取三项 —— 主题、刷新间隔、背景不透明度。
   * GET /api/config 是只读接口，无来源信息也放行（后端 originAllowed 的口径），
   * 浏览器里直接开 /widget.html 也能正常工作。
   * 不透明度也要周期性重拉（见 pollOnce）：用户在设置里拖滑条，小窗不该
   * 等到重启才变 —— mica 背板由主进程管，卡片 alpha 由这里管。
   */
  let lastPrefsAt = 0;
  async function loadPrefs(force = false) {
    const now = Date.now();
    // R140：3000 → 1000。这个去重原本只是"别被 2.5s 轮询打得太密"的保险，
    // 但它同时会吃掉主进程 widget:prefs-changed 推送带来的那次补拉 ——
    // 用户拖完设置页滑条，推送到了、去重还没过期，卡片继续不更新。
    // 主进程现在只在配置真的变了才推，1000ms 已经足够挡掉重复请求。
    if (prefsInFlight) return;
    if (!force && window.__elapsedWithin(lastPrefsAt, 1000, now)) return;   // 1s 内不重复拉（2026-11-27 时钟回拨安全）
    lastPrefsAt = now;
    prefsInFlight = true;
    try {
      const res = await fetch('/api/config', {
        headers: { 'x-console-token': CONSOLE_MARKER },
        signal: AbortSignal.timeout(7000)
      });
      if (!res.ok) return;
      const cfg = await res.json();
      applyTheme(cfg?.ui?.theme || 'dark');
      ws = cfg?.widget || {};            // 自绘菜单的勾选态以这里的真值为准
      const ms = Number(cfg?.widget?.refreshMs);
      if (Number.isFinite(ms) && ms >= MIN_MS) {
        const next = Math.min(MAX_MS, Math.round(ms));
        if (next !== refreshMs) { refreshMs = next; startPolling(); }
      }
      // 背景不透明度：与主进程 widgetOpacityPct 同口径夹取（30~100），
      // 默认 50 = 半透明卡片（配置里没写/乱写时用这个，别退回不透明）。
      const rawOpa = Number(cfg?.widget?.opacity);
      const pct = Number.isFinite(rawOpa) && rawOpa > 0
        ? Math.min(100, Math.max(30, Math.round(rawOpa))) : 50;
      document.documentElement.style.setProperty('--card-alpha', (pct / 100).toFixed(2));
      // 圆角来源切换（2026-10-23）：透明窗口的圆角归页面画（12px，默认值），
      // 不透明窗口的圆角归 Win11 DWM 画（系统 8px），页面必须让出直角 → 挂 .wd。
      // 两套圆弧同时存在就会在角上露出一片窗口底色 —— 见 electron/main.js
      // createWidgetWindow 与 widget.html 里 --wcard-radius 的注释。
      // 这里只切类，不碰别的样式。
      document.documentElement.classList.toggle('wd', !cfg?.widget?.transparent);
    } catch { /* 拿不到就用默认值，不阻塞状态轮询 */ }
    finally { prefsInFlight = false; }
  }

  function renderStatus(s) {
    // 先记时间：页脚要显示"上次更新到这个点"，赋值晚于拼接会让首次渲染
    // 永远不带时间（只有第二轮才补上，且显示的是上一轮的时刻）。
    lastOkAt = Date.now();
    const dot = $('w-dot');
    if (dot) {
      dot.className = 'wdot ' + (s.onebot?.connected ? 'ok' : (s.protocol?.portOpen ? 'wait' : 'bad'));
    }
    // 标题：已上线优先；暂停次之（暂停是用户主动状态，不该被"没连上"盖住）；
    // 否则透出后端诊断原文（它已经是"人话 + 下一步"的口径）。
    let title;
    if (s.paused) title = '机器人已暂停';
    else if (s.onebot?.connected) title = '机器人已上线';
    else title = s.onebot?.diagnosis || '机器人没连上';
    setText('w-title', title);

    // 当前模型（右上角，超长省略）：一眼知道在跑哪个模型
    const model = String(s.orchestrator?.model || '').trim();
    if (model) {
      setText('w-model', model);
      show('w-model', true);
      const m = $('w-model');
      if (m) m.title = model;
    } else {
      show('w-model', false);
    }

    const u = s.usage || {};
    setText('w-runs', String(Number(u.runs) || 0));
    setText('w-tokens', fmtTokShort(u.totalTokens));
    // 成本三态（与顶栏"没有匹配价格就不显示 ¥0"同一意图，但小窗不能留个洞）：
    //   ① 没匹配到价格 → "未计价"（弱化 + 悬停解释去哪填）；
    //   ② 有价且 >0    → 正常金额；
    //   ③ 有价但为 0   → ¥0（真实花费就是 0，不是"没配"）。
    // ⚠️ matched 的口径（src/model-prices.js resolveModelPrice）：命中时是
    //    模型 id 字符串，没命中的是 **null**（source='unmatched'）—— 不是 false，
    //    所以判空用 !c.matched，写 === false 会漏掉真实数据。
    const c = s.cost || {};
    const costVal = Number(c.cost) || 0;
    if (!c.matched) {
      setText('w-cost', '未计价');
      toggleClass('w-cost', 'na', true);
      const el = $('w-cost');
      if (el) el.title = '当前模型没匹配到价格：在「设置 → 模型与搜索」填单价后，这里会显示估算成本';
    } else {
      setText('w-cost', fmtYuan(costVal));
      toggleClass('w-cost', 'na', false);
      const el = $('w-cost');
      if (el) el.title = '';
    }
    // 缓存命中率：数字 + 进度条双通道（扫一眼就知道高不高），分档着色
    // （≥50% 绿 / ≥20% 橙 / <20% 红）。今天没有计费调用时显示 —、条走空。
    const rate = Number(s.cacheHitRate) || 0;
    const hitEl = $('w-hit');
    const bar = $('w-hit-bar');
    if (rate > 0) {
      const pct = Math.round(rate * 100);
      setText('w-hit', `${pct}%`);
      if (hitEl) hitEl.title = '输入 token 里命中前缀缓存的比例（今日）';
      if (bar) {
        bar.style.width = `${pct}%`;
        bar.className = pct >= 50 ? 'hi' : (pct >= 20 ? 'mid' : 'lo');
      }
    } else {
      setText('w-hit', '—');
      if (hitEl) hitEl.title = '今天还没有产生计费调用，暂无命中率';
      if (bar) { bar.style.width = '0%'; bar.className = ''; }
    }

    setText('w-search', `搜索 ${Number(s.webSearchCount ?? u.webSearchCount) || 0} 次`);
    // 2026-10-23：原「接入已停止」（注入暂停）随协议端解耦删除；小窗不再有这类附加状态。
    setText('w-extra', '');
    show('w-extra', false);
    if (lastOkAt) { setText('w-time', hhmm(lastOkAt)); show('w-time', true); }

    failStreak = 0;
  }

  function renderStale() {
    const dot = $('w-dot');
    if (dot) dot.className = 'wdot bad';
    setText('w-title', '连接中…');
    setText('w-search', lastOkAt ? '更新失败' : '正在连接控制台…');
    show('w-extra', false);
    if (lastOkAt) { setText('w-time', `上次 ${hhmm(lastOkAt)}`); show('w-time', true); }
  }

  /* ── 右键菜单：卡片内自绘（原生菜单改不了样式，统一成软件自己的风格）──
     动作只有一个出口：window.qqaWidget 桥（electron/widget-preload.cjs）。
     桥不存在（外壳旧 / preload 失败）时整块置灰 + 提示重启，不静默失效。 */
  let ws = {};
  const bridge = () => (window.qqaWidget && typeof window.qqaWidget.apply === 'function') ? window.qqaWidget : null;
  const menuEl = () => $('w-menu');
  const menuOpen = () => { const m = menuEl(); return !!m && !m.hidden; };

  function renderMenu() {
    const m = menuEl();
    if (!m) return;
    const off = !bridge();
    m.classList.toggle('off', off);
    const hint = $('w-menu-hint');
    if (hint) hint.hidden = !off;
    /* 2026-11-16 审查修复（问题9）：`.wmenu.off` 只靠 CSS 的
       `pointer-events: none` 置灰 —— 那**只挡鼠标不挡键盘**：每行仍带
       tabindex="0"、keydown 照样进 activateRow，而 applyWidget / widgetCommand
       在无桥时静默 return。键盘用户 Tab 到菜单项按 Enter 毫无反应，分不清是
       自己没按对还是应用坏了；读屏软件也不认为这些项被禁用（提示只写在
       #w-menu-hint 里，与菜单项没有关联）。
       现在把「禁用」同时写进 aria 状态 + 摘掉 Tab 停留点：
       鼠标（pointer-events）、键盘（tabindex/-1）、读屏（aria-disabled）三路一致。 */
    const setRowEnabled = (el, enabled) => {
      if (!el) return;
      if (enabled) {
        el.removeAttribute('aria-disabled');
        el.setAttribute('tabindex', '0');
      } else {
        el.setAttribute('aria-disabled', 'true');
        el.setAttribute('tabindex', '-1');
      }
    };
    m.querySelectorAll('[role="menuitem"]').forEach((el) => setRowEnabled(el, !off));
    m.querySelectorAll('[data-size]').forEach((el) => setRowEnabled(el, !off));
    // 不透明度滑条同样经桥落盘，桥不在时一并禁用（否则拖了也不会有任何变化）
    const opaEl = $('w-menu-opa');
    if (opaEl) opaEl.disabled = off;
    const setOn = (sel, on) => { const n = m.querySelector(sel); if (n) n.classList.toggle('on', !!on); };
    setOn('[data-toggle="alwaysOnTop"]', ws.alwaysOnTop !== false);
    setOn('[data-toggle="clickThrough"]', !!ws.clickThrough);
    setOn('[data-toggle="edgeHide"]', ws.edgeHide !== false);
    const size = ['s', 'm', 'l'].includes(ws.size) ? ws.size : 'm';
    m.querySelectorAll('[data-size]').forEach((b) => {
      b.classList.toggle('cur', b.getAttribute('data-size') === size);
    });
    const raw = Number(ws.opacity);
    const opa = Number.isFinite(raw) && raw > 0 ? Math.min(100, Math.max(30, Math.round(raw))) : 50;
    const r = $('w-menu-opa');
    if (r) r.value = String(opa);
    const rv = $('w-menu-opa-val');
    if (rv) rv.textContent = `${opa}%`;
  }

  // 开/关去重的时间戳：右键同时走 contextmenu 与 mousedown 两条路径，
  // 只算一次（否则"开了又立刻关"= 点了没反应）。
  let menuToggleAt = 0;
  /** 窗口是不是"基本在屏幕外"（贴边收起态：只剩一条缝）。
   *  这种时候弹菜单用户是看不见的 —— 先把它展开，下次右键才是菜单。 */
  function mostlyOffScreen() {
    try {
      const scr = window.screen || {};
      const sw = scr.availWidth || scr.width || 0;
      const sh = scr.availHeight || scr.height || 0;
      if (!sw || !sh) return false;
      // 2026-11-29 修（审查 P2）：screenX/Y 是**桌面全局**坐标，availWidth/Height
      // 是窗口**所在屏幕自己的**尺寸 —— 多显示器上副屏原点非 0（如 1920、-1080），
      // 直接比会把完整可见的窗口误判成"基本在屏幕外"，右键菜单在副屏上永远
      // 打不开（主屏原点恒 0,0 不受影响）。先把全局坐标平移回当前屏的局部坐标
      //（availLeft/Top 是该屏在桌面上的原点）再套 40px 阈值。
      const lx = (window.screenX || 0) - (scr.availLeft || 0);
      const ly = (window.screenY || 0) - (scr.availTop || 0);
      return (lx + window.innerWidth < 40) || (ly + window.innerHeight < 40)
        || (lx > sw - 40) || (ly > sh - 40);
    } catch { return false; }
  }

  function openMenu() { const m = menuEl(); if (!m) return; renderMenu(); m.hidden = false; }
  // 2026-11-25 修（逐行补审 P2）：右键关菜单时不能清掉去重时间戳。
  // 一次右键会先后触发 mousedown(button=2) 与 contextmenu 两个监听：
  // 第一个 closeMenu() 若把 menuToggleAt 清零，第二个就会绕过 300ms 去重，
  // 把刚关掉的菜单又打开 —— 用户右键再也关不掉。
  // keepDebounce=true 用于"右键关闭"路径（保留时间戳挡住同伴事件）；
  // 点菜单项 / Escape / 移出窗boundary仍传 false，清零以便用户马上能再右键开。
  function closeMenu(keepDebounce = false) {
    const m = menuEl();
    if (m) m.hidden = true;
    if (!keepDebounce) menuToggleAt = 0;
  }

  /** 经桥改设置。失败不抛给页面（下次轮询会用真值覆盖回来）。 */
  async function applyWidget(patch) {
    const b = bridge();
    if (!b) return;
    try {
      await b.apply(patch);
      Object.assign(ws, patch);        // 乐观更新：勾选态立刻跟上手指
      renderMenu();
      loadPrefs(true);                 // 再与主进程真值对齐一次
    } catch { /* 桥不可用时菜单已置灰 */ }
  }

  async function widgetCommand(name) {
    const b = bridge();
    if (!b) return;
    try { await b.command(name); } catch { /* 忽略 */ }
  }

  function bindMenu() {
    const m = menuEl();
    if (!m) return;
    // 右键开/关菜单（再右键一次收起）。
    // 两条触发路径并存：整卡是 -webkit-app-region:drag，个别机器上 contextmenu
    // 会被拖拽区吃掉，mousedown(button=2) 兜住这种情况；300ms 去重防止
    // "两条都到 → 开了又立刻关"变成"点了没反应"。
    const toggleMenu = () => {
      const now = Date.now();
      if (window.__elapsedWithin(menuToggleAt, 300, now)) return;
      menuToggleAt = now;
      if (menuOpen()) { closeMenu(true); return; }   // 2026-11-25：保留去重，挡住同伴的 contextmenu/mousedown
      // 收起态（只剩一条缝）时右键 = 先展开：菜单开在屏幕外等于没有
      if (mostlyOffScreen()) { widgetCommand('expand'); return; }
      openMenu();
    };
    document.addEventListener('contextmenu', (e) => { e.preventDefault(); toggleMenu(); });
    document.addEventListener('mousedown', (e) => {
      if (e.button !== 2) return;
      e.preventDefault();
      toggleMenu();
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });
    // 鼠标移出小窗即收起：卡片太小，没有"点空白处关闭"的地方
    document.addEventListener('mouseleave', () => closeMenu());
    // 2026-11-16 审查修复：菜单项补键盘可达——click 与 Enter/Space 走同一逻辑。
    /* 桥不可用时给**可见反馈**，不再静默 return（问题9）。
       这是键盘（keydown）与鼠标（click）共用的唯一守卫 —— 不再依赖 CSS 的
       pointer-events（那只挡鼠标）。反馈写到常驻提示行，并把这一行轻轻抖一下，
       让"这次操作被吃掉了"有个明确的视觉证据。 */
    const ensureBridge = (el) => {
      if (bridge()) return true;
      const hint = $('w-menu-hint');
      if (hint) { hint.textContent = '菜单不可用：请重启 QQ Agent'; hint.hidden = false; }
      try {
        const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        // 2026-12-09 动画审查（第二轮 P2）：改走 animateOnce（本窗口自带的等价实现）。
        // 悬浮窗菜单项被快速连点时，旧实现每次都新建一段抖动且互不取消，会叠出好几层位移。
        if (!reduce && el) {
          animateOnce(el, [
            { transform: 'translateX(0)' },
            { transform: 'translateX(-3px)' },
            { transform: 'translateX(3px)' },
            { transform: 'translateX(0)' }
          ], { duration: 180, easing: 'ease-in-out' });
        }
      } catch { /* 不支持 WAAPI 时只靠提示文案 */ }
      return false;
    };
    const activateRow = (row) => {
      if (!ensureBridge(row)) return;
      const cmd = row.getAttribute('data-cmd');
      if (cmd === 'open-console') { widgetCommand('open-console'); closeMenu(); return; }
      if (cmd === 'close') { applyWidget({ enabled: false }); closeMenu(); return; }
      const t = row.getAttribute('data-toggle');
      if (t) {
        // alwaysOnTop / edgeHide 默认开（配置里没写就是开），另两项默认关
        const cur = (t === 'alwaysOnTop' || t === 'edgeHide') ? ws[t] !== false : !!ws[t];
        applyWidget({ [t]: !cur });
      }
    };
    m.addEventListener('click', (e) => {
      const row = e.target && e.target.closest ? e.target.closest('.wrow[role="menuitem"]') : null;
      if (row) activateRow(row);
    });
    m.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
      const row = e.target && e.target.closest ? e.target.closest('.wrow[role="menuitem"]') : null;
      if (!row) return;
      e.preventDefault();
      activateRow(row);
    });
    const opa = $('w-menu-opa');
    if (opa) {
      opa.addEventListener('input', () => {
        const v = $('w-menu-opa-val');
        if (v) v.textContent = `${opa.value}%`;
      });
      // change（松手）才落盘：拖动过程中的 input 只更新数字，别每帧写配置
      opa.addEventListener('change', () => {
        if (!ensureBridge(opa)) return;
        applyWidget({ opacity: Number(opa.value) });
      });
    }
    // 尺寸「小 / 中 / 大」：真实可点的按钮，桥不在时同样给反馈而不是静默无功
    m.querySelectorAll('[data-size]').forEach((b) => {
      b.addEventListener('click', () => {
        if (!ensureBridge(b)) return;
        applyWidget({ size: b.getAttribute('data-size') });
      });
    });
  }

  async function pollOnce() {
    if (inFlight) return;          // 上一轮还没回（服务卡住时不要叠请求）
    inFlight = true;
    try {
      const res = await fetch('/api/status', {
        headers: { 'x-console-token': CONSOLE_MARKER },
        // 状态接口必须有自己的超时：否则一次半死连接会让 inFlight 永久为 true，
        // 之后每个 tick 都被挡掉，卡片停在旧数字上只能重启窗口。
        signal: AbortSignal.timeout(6000)
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      renderStatus(await res.json());
      // 状态正常时就近刷新一次配置（内部 3s 去重）：设置里改了主题 /
      // 刷新间隔 / 背景透明度，小窗不用重启就能跟上
      loadPrefs();
    } catch {
      failStreak += 1;
      if (failStreak >= 2) renderStale();   // 单次抖动不打扰，连续两次才改口径
    } finally {
      inFlight = false;
    }
  }

  function startPolling() {
    if (timer) clearInterval(timer);
    timer = setInterval(pollOnce, refreshMs);
  }

  // 主题跟随系统（pref=system 时）：系统深浅色切换要能反应到卡片上
  try {
    const mq = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)');
    if (mq && typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', () => loadPrefs(true));   // 系统深浅色切换：强制重拉
    }
  } catch { /* 老内核没有该 API，忽略 */ }

  (async function boot() {
    bindMenu();
    // R140：主进程改了 widget 配置会主动推 widget:prefs-changed（旧外壳没有
    // 这个桥时这里静默跳过，退回"2.5 秒轮询 + 1 秒去重"的兜底链路）。
    // 不放进 loadPrefs 的 try 里：桥注册失败只是少一条快路，不影响其它启动。
    try {
      const w = window.qqaWidget;
      if (w && typeof w.onPrefsChanged === 'function') {
        w.onPrefsChanged(() => { loadPrefs(true); });
      }
    } catch { /* 老外壳：忽略 */ }
    await loadPrefs();
    await pollOnce();
    startPolling();
  })();
})();
