// 〔页签切换 / 启动〕——M9 拆分第 12 段（末段）
'use strict';
// 2026-11-27：时钟回拨安全的窗口判据（等价于 src/elapsed.js 的 withinWindow）。
// ⚠️ classic script 共享全局词法环境，顶层 const 同名会 SyntaxError（收敛复核 P1），
//    故用 window 属性幂等定义，调用处一律写 window.__elapsedWithin(...)。
if (typeof window !== 'undefined' && typeof window.__elapsedWithin !== 'function') {
  window.__elapsedWithin = (at, ms, t) => { const d = (t === undefined ? Date.now() : t) - Number(at); return Number.isFinite(d) && d >= 0 && d < ms; };
}


/* ── 全局防连点（2026-11-16 审查修复，问题7）──────────────────────────────
   2026-10-23 加的那道 400ms 全局点击守卫原本装在 bindSettingsEvents() 里，
   而它只有 renderSettings() 才会被调用 —— 启动固定进「会话」页，用户从
   自检 / 连接页直接打开「添加提供商」弹窗时那道守卫**根本不存在**，
   连点「确定」会发出两次 POST /api/providers，创建出两条重复 provider。
   现在挪到启动期**无条件**安装一次（本文件最后加载、解析即执行，早于任何点击）。
   ⚠️ 幂等：window.__clickGuard 标记保证只装一次；同一按钮 400ms 内的第二次
      点击直接吞掉（捕获阶段，先于业务处理器）。项目里没有依赖双击的交互。
   ⚠️ 这只是兜底的第一层：创建型按钮自己还要 disabled + aria-busy
      （见 08-modals.js 的 #pa-confirm），两层一起才安全。 */
if (!window.__clickGuard) {
  window.__clickGuard = true;
  document.addEventListener('click', (e) => {
    const b = e.target && e.target.closest ? e.target.closest('button') : null;
    if (!b) return;
    // 幂等切换控件不套 400ms 防连点：用户会“点开再点关”。创建型按钮才需要防重复。
    if (b.matches('[aria-pressed], [role="switch"], .bp-ch, [data-allow-repeat]')) return;
    const now = Date.now();
    if (b.__lastClick && window.__elapsedWithin(b.__lastClick, 400, now)) {
      e.stopPropagation();
      e.preventDefault();
    } else {
      b.__lastClick = now;
    }
  }, true);
}

/** R90：一次性清掉 R51「自由拖动排布」的遗留。
 *  12-layout.js 已整文件删除，但用户机器上可能还存着：
 *   ① config.ui.layout（列宽 / 页签顺序 / 浮层位置）
 *   ② 元素行内样式里的 --pane-w（分隔条拖动写进去的）
 *  不清理的话这些存档永远不会再被读，但会一直躺在配置文件里。
 *  只在确实存过 layout 时才 POST，避免每次启动都白写一次盘。 */
function clearLegacyLayout() {
  document.querySelectorAll('[style*="--pane-w"]').forEach((el) => {
    try { el.style.removeProperty('--pane-w'); } catch { /* 忽略 */ }
  });
  const c = state.config || (state.config = {});
  const ui = c.ui || {};
  const had = ui.layout && typeof ui.layout === 'object';
  if (!had) return;                       // 从没存过 → 不白写一次盘
  c.ui = { ...ui, layout: { panes: {}, tabOrder: [], float: {} } };
  return api('/api/config', { method: 'POST', body: JSON.stringify({ ui: c.ui }) }).catch(() => {});
}
// ── 标签页切换 ──
// ⚠️ 必须统一走 switchTab：曾经这里把切换逻辑 inline 复制了一份，
//    结果漏了 usage 分支 —— 点「用量」页签只切了视图、从不加载内容，
//    页面永远空白（轮询走的是"只更新数值"路径，骨架从未建立也救不回来）。
//    两条路径各维护一份必然再次分叉，所以这里只准调 switchTab。
$$('.tab').forEach((tab) => {
  tab.addEventListener('click', () => switchTab(tab.dataset.tab));
});

// ── 原生 <select> → 自绘下拉（主题风格 + 展开过渡动画）──
// 初始 DOM 里的和之后任何渲染塞进来的都会被自动接管（见 00-core.js 的说明）。
startSelectEnhancer();

// ── 启动 ──
(async function init() {
  // 主题：先按本地偏好应用（index.html 的内联脚本已做过一次，这里同步按钮图标），
  // 再用后端配置覆盖（若用户换了设备，以后端为准）。
  // R76：bootLoop 之前的一切都不许抛 —— 启动链上任何一段抛错都会让 loading 壳
  // 永远挂着（appReady 永远 false，看门狗反复重载也每轮撞同一个错），
  // 群友反馈的"卡在加载界面"里有这一份。全部兜底，保证一定能走到 bootLoop。
  try { applyTheme(getThemePref()); } catch { /* 主题失败不影响启动 */ }
  try {
    const mq = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)');
    // 仅在"跟随系统"时响应系统主题变化
    mq?.addEventListener?.('change', () => { if (getThemePref() === 'system') applyTheme('system'); });
  } catch { /* 老浏览器不支持 addEventListener，忽略 */ }

  // 启动 loading：先等 HTTP 服务可用（页面可能先于服务打开）
  setLoadingStatus('正在启动 QQ Agent 服务…');
  await bootLoop();
  runUpdateCheck();                                 // 启动时静默查一次（失败不打扰）
  setInterval(() => runUpdateCheck(), 3600_000);    // 之后每小时查一次

  // 2026-12-12（首启）：原来这里连着拉了**两次** /api/config —— 一次给主题/外观（cfg0）、
  // 一次给 state.config（cfg）。同一个接口、同一个响应，两次串行 await 全落在
  // "loading 遮罩已经撤掉、界面内容还没到"的那段窗口里。合并成一次。
  // （不是重试策略：两个 try 各自的 catch 都只是"用本地的"，没有互补语义。）
  let bootCfg = null;
  try { bootCfg = await api('/api/config'); } catch { /* 接口不可用就用本地的 */ }

  // 主题：以后端配置为准（跨设备同步），仅当后端确实存过才覆盖本地
  try {
    const t = bootCfg?.ui?.theme;
    if (THEME_VALUES.includes(t)) applyTheme(t);
    else if (bootCfg && !('ui' in bootCfg)) { /* 后端还没这个字段，保持本地值 */ }
    // 外观个性化（R40）：强调色/底色/不透明度/背景图/整窗不透明度。
    // ⚠️ 必须在首屏就应用一次 —— 否则"设了半透明"重启后要等用户点进设置页才生效。
    applyUiCustom(bootCfg?.ui || {});
  } catch { /* 接口不可用就用本地的 */ }

  // 启动落点：**固定进「会话」页**（state.tab 默认 'sessions'）。
  //
  // ⚠️ 2026-10-10（r84）这里原先有一段"首启引导"：模型或白名单没配好就
  //    `switchTab('settings')` 后 `return`，把用户直接抛去设置页。
  //    用户反馈「每次点开都在设置界面，我要的是直接进会话」，故移除该跳转。
  //
  //    为什么不是简单地把 switchTab 换成 'chats' 就完事：原分支 `return` 掉了
  //    下面三行初始化（loadSessions / loadMemoryView / initSessionScrollLoader），
  //    只留 connectSSE + refreshStatus + startStatusPoller。若只换页签不补初始化，
  //    首启进会话页会是**空的**（会话列表不拉、滚动加载不挂）。
  //    所以这里改成：无论配置是否齐全，都走同一条完整初始化路径。
  //
  //    "还没配好"的提示改由右下角横幅（renderBanner）+ 顶栏 4 个就绪圆点承担，
  //    它们本来就在实时反映状态，且点击可直达对应页，不需要强制跳转了。
  try {
    state.config = state.config || bootCfg;
    // 2026-11-24 修（第五轮 P3）：列表轮询在 02-sse 模块加载时即启动，此刻 /api/config
    //   还没拉到，refreshIntervalMs() 恒落兑底 15000 —— 配置里的「界面刷新间隔」重启后
    //   不生效，直到本次会话再保存一次设置。配置就绪后重启一次轮询以让间隔生效
    //   （startListPoller 自身先 clearInterval，幂等安全）。
    try { if (typeof startListPoller === 'function') startListPoller(); } catch { /* ignore */ }
    // R90：清掉 R51「自由拖动排布」的历史存档（config.ui.layout）与残留内联 --pane-w。
    // ⚠️（2026-10-17 N3 复核）这一处**刻意保持静默**（只 warn 不提示用户）：
    //    clearLegacyLayout 是"清掉历史遗留排布存档"的乐观清理，失败了也不会
    //    造成任何功能问题（下次启动还会再试一次）。启动路径上弹框打断用户才是更差的选择。
    try { clearLegacyLayout(); } catch (e) { console.warn('[layout] 清理旧排布失败：', e?.message ?? e); }
  } catch { /* 按默认流程走 */ }
  refreshStatus();
  startStatusPoller();
  connectSSE();
  loadSessions();
  loadMemoryView();
  initSessionScrollLoader();
})();