// 〔信息架构 · 照原型 v2〕—— 一级 5 项 / 左栏每页一份 / 全屏页
'use strict';
/* ══════════════════════════════════════════════════════════════
 原型 v2 与 0.4.5 的差别只在「外壳」，不在数据：
   · 9 个页面（sessions/chats/memory/usage/skills/plugins/harness/connection/
     settings）两边同名，16 个渲染器一行不用改；
   · 差的是一级入口（9 平铺 → 5 平铺）、左栏（无 → 每页一份）、
     会话首页（列表+聊天 → PCL 启动页）+ 聊天进全屏页。

 本段是唯一的新增逻辑层，做法是**包裹**而不是改写：
   · switchTab 是全局函数声明（00-core.js），这里换成 wrapper →
     每次切页后同步顶栏高亮 / 左栏 / 全屏页，00-core 本体零改动；
   · 二级导航项复用 .tab 契约：带 data-tab 即可被 switchTab 认知，
     但**不加 .tab 类**，避免吃到顶栏胶囊样式与 $$('.tab') 的 active 覆盖。
 ══════════════════════════════════════════════════════════════ */
(function () {
  var $ = function (s) { return document.querySelector(s); };
  var $$ = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)); };

  /* ── 信息架构表（与 index.html 顶栏 6 项一一对应）───────────────── */
  var GROUPS = [
    { key: 'sessions', label: '会话', home: 'sessions', subs: ['sessions', 'chats', 'memory'] },
    { key: 'usage',    label: '用量', home: 'usage',    subs: ['usage'] },
    // r91：导航栏「拓展」改名为「下载」；2026-11-13 按用户意见改回「扩展」（更贴合"市场 + 已装管理"）。
    // r97：左栏**只留两个市场页**，撤掉 r94 加的「已安装（技能 / 插件）」那段。
    //   起因：r95 把"本机技能/插件的开关"整块搬进了「会话设置 → 扩展」（用户当时给的
    //   参照是 PCL「版本设置 → Mod 管理」）；同一件事在「下载」页左栏再列一遍就成了
    //   重复入口 —— 用户报「下载界面的这玩意是不是有点多余」。
    //   ⚠️ R102 复盘 r97：当时只想着"别重复"，却把「管已装的」入口撤到了**看不见**的
    //   地方 —— 它只剩「会话设置 → 扩展」一条路，而进会话设置要先点会话、再点齿轮，
    //   绝大多数用户走不到（用户反馈原话：「有不少人反馈说找不到插件的位置，就是
    //   不知道在哪个界面开关插件」）。市场的绿「已安装」钮又是个 disabled 的死按钮：
    //   点不动，也不告诉你去哪开。
    //   现在分工改成：**下载页左栏 = 一段「市场」（装新的）+ 一段「已安装」（管已装的）**，
    //   后者直接落到带开关的 #view-skills / #view-plugins；市场卡片上那颗绿钮同时
    //   改成可点的「管理」，点了跳过去并高亮那一张卡（见 16-market.js）。
    // subs 仍含 skills/plugins —— groupOfTab 靠它把 switchTab('skills'/'plugins')
    //   归到本组（否则顶栏高亮会掉回「会话」）。这两个页仍存在，只是入口在别处：
    //   ① 会话设置 → 扩展 → 右栏「打开完整管理页」 ② 设置 → 扩展 的同名按钮。
    { key: 'ext',      label: '扩展', home: 'skillmarket',
      subs: ['skills', 'plugins', 'personas', 'skillmarket', 'pluginmarket', 'personamarket'],
      navSubs: ['skillmarket', 'pluginmarket', 'personamarket', 'skills', 'plugins', 'personas'] },
    // 2026-10-18：harness ↔ 连接页对调。萌新点「工具」绝大多数是去看
    // 机器人连上没有 / 该怎么装协议端，harness（自检 + 对话审查）是进阶排查
    // 工具 —— home 决定点一级入口先进哪个页，subs 顺序决定左栏排列，两处一起换。
    // 2026-10-23：页签 snowluma → connection（协议端改由用户自装，这一页只报连接）。
    // 2026-10-24：桌宠并进本组（原为独立一级入口「data-top=pet」）。顶栏 6 项 → 5 项，
    //   左栏 2 项 → 3 项：连接 / 自检 / 桌宠。桌宠与另两项同为"机器人跑不跑得起来 /
    //   长什么样"的杂务，放在一级平铺反而挤掉了常用入口。
    { key: 'ops',      label: '工具', home: 'connection', subs: ['connection', 'harness', 'desktop-pet'] },
    // 壁纸页（内置壁纸模块（src/wallpaper））。
    // 2026-10-23：从「设置」组的二级页改成**独立一级入口**（放在设置右边）。
    //   原因：settings 组的左栏渲染被 syncChrome 关掉了（settings 用自己那份
    //   #settings-sidebar 分区菜单），所以 wallpaper 虽然写在 subs 里，
    //   左栏永远不会画出「壁纸」这一项 —— 整页等于没有入口，用户报「切换不了壁纸」。
    //   提成一级之后：顶栏点「壁纸」直接进页，左栏也不需要（见 syncChrome 的 is-none）。
    { key: 'wallpaper', label: '壁纸', home: 'wallpaper', subs: ['wallpaper'] },
    // 2026-10-24：原「桌宠」独立分组已撤 —— desktop-pet 并进 ops 组（见上面那条注释）。
    //   groupOfTab 找不到归属会回退成「会话」组，顶栏高亮会掉到会话上，所以这里必须登记。
    { key: 'settings', label: '设置', home: 'settings', subs: ['settings'] }
  ];
  var SUB_LABEL = {
    sessions: '会话', chats: '存档', memory: '记忆', usage: '用量', skills: '技能',
    plugins: '插件', skillmarket: '技能下载', pluginmarket: '插件下载', personamarket: '人设下载',
    // 2026-10-22：「已安装」段的第三项。技能/插件管开关，人设管"用哪一个"，
    // 三者是同一层的东西，所以都挂在「已安装」下而不是另开一段。
    personas: '人设',
    // 2026-10-20：曾改成 '自检'（页内三个模块叫「自检系统 / 对话审查 / 自动修复」，
    // 取「自检」当页签名）。
    // 2026-10-21 改回 'harness'：内置化后该页是**工具链工作台**（自检 / 对话审查 /
    // 自动修复 / 锻造 / 工单 五块），「自检」已盖不住页内内容 —— 再叫自检，点进去
    // 看到的却是一整排工单/锻造，名不副实。旁边 SnowLuma 本来就是英文名，一致。
    // 2026-10-23 萌新化再改「自检」：左栏是小白第一眼看到的地方，英文 harness
    //   等于没有指引；页内多模块由子页签自己呈现，入口名只负责"看病查问题"。
    //   hover 说明走 navItemHtml 里给 harness 加的 title（结构上没有副标题位）。
    harness: '自检', connection: '连接', settings: '设置',
    // 2026-10-24：桌宠并进「工具」左栏，需要左栏能显示的名字（此前它在一级入口，
    //   顶栏按钮自带文字，这一项从未被用过）。
    'desktop-pet': '桌宠'
  };
  var SUB_ICON = {
    // r108：与「会话选择」全屏页「页面」三项的图标对齐同一套设计（会话=双气泡 /
    //   存档=归档箱 / 记忆=数据库圆柱），避免同一概念在两侧长成两副样子。
    sessions: 'M5 4 h5 a2 2 0 0 1 2 2 v3 a2 2 0 0 1 -2 2 h-5 a2 2 0 0 1 -2 -2 v-3 a2 2 0 0 1 2 -2 z M14 13 h5 a2 2 0 0 1 2 2 v3 a2 2 0 0 1 -2 2 h-5 a2 2 0 0 1 -2 -2 v-3 a2 2 0 0 1 2 -2 z',
    chats: 'M2 4h20v4H2z M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8 M10 12h4',
    memory: 'M12 3c4.97 0 9 1.34 9 3s-4.03 3-9 3-9-1.34-9-3 4.03-3 9-3z M3 6v12c0 1.66 4.03 3 9 3s9-1.34 9-3V6 M3 12c0 1.66 4.03 3 9 3s9-1.34 9-3',
    skills: 'M12 3l2.2 5.4L20 10l-5.8 1.6L12 17l-2.2-5.4L4 10l5.8-1.6z',
    plugins: 'M10 4h4v3a2 2 0 1 0 4 0h2v6h-3a2 2 0 1 0 0 4h3v3H7v-3a2 2 0 1 0 0-4H4V7h3a2 2 0 1 0 3 0z',
    // 市场：下载箭头入库（r91 改名为「下载」子页）
    skillmarket: 'M12 4v10M8 10l4 4 4-4M5 18h14',
    pluginmarket: 'M12 4v10M8 10l4 4 4-4M5 18h14',
    // r113：人设市场**不能沿用上面那枚下载箭头** —— 技能/插件/人设三个并列时，
    //   同一个图标出现三次等于没有区分度，用户会以为是同一个页面。
    //   换成一枚人形（头 + 肩），与"人设"字面对上，也和左栏「人设与记忆」段的图标不同路。
    personamarket: 'M12 10.6a3.3 3.3 0 1 0 0-6.6 3.3 3.3 0 0 0 0 6.6zM4.8 19.5c.9-3.2 3.7-5 7.2-5s6.3 1.8 7.2 5',
    // 2026-10-22：「已安装的人设」。刻意不用 personamarket 那枚单人形 ——
    //   两者在左栏上下紧挨着，同一个图标等于没有区分度。改成「人形 + 右侧三条
    //   列表线」：左边是"这一个人"，右边是"一串"，对上"人设库"的语义。
    personas: 'M9 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM3 19c.8-2.8 3.2-4.4 6-4.4s5.2 1.6 6 4.4M17 7h4M17 11h4M17 15h4',
    harness: 'M12 3v4M12 17v4M3 12h4M17 12h4M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6',
    // 壁纸（内置壁纸模块（src/wallpaper））：相框 + 里面一座山，标准"图片/壁纸"语义。
    wallpaper: 'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z M7.5 10.2a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2z M3 16.5l4.8-4.3a1.6 1.6 0 0 1 2.1 0L15 17M13.2 14.6l2.6-2.3a1.6 1.6 0 0 1 2.1 0L21 15.5',
    // 桌宠（desktop-pet 插件）：与 index.html 顶栏那枚「猫头」同一套路径。
    'desktop-pet': 'M4 11l1.4-6 4.6 3h4l4.6-3L20 11v3a6 6 0 0 1-6 6h-4a6 6 0 0 1-6-6z M9.2 14h.01M14.8 14h.01',
    connection: 'M12 3v18M4 7l16 10M20 7L4 17',
    /* r96：与顶栏导航「设置」项（index.html #tabs 的 data-top="settings"）**同一枚**图标。
       它是两段 path（内圆 + 齿轮外圈）；此前「打开完整设置页」只抄了第一段内圆，
       15px 下渲染成 4.4px 的小圈，看着像个列表圆点，与上面 ✦ 技能 / 插件 的真图标不是一路。 */
    settings: 'M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z M19.4 14.5a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.11a1.7 1.7 0 0 0-1.11-1.56 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.11a1.7 1.7 0 0 0 1.56-1.11 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34H9a1.7 1.7 0 0 0 1.03-1.56V3a2 2 0 1 1 4 0v.11a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87V9a1.7 1.7 0 0 0 1.56 1.03H21a2 2 0 1 1 0 4h-.11a1.7 1.7 0 0 0-1.56 1.03z'
  };
  /* 「用量」是单页，左栏照 PCL 做成本页分块的导航。
     ⚠️ 2026-10-09（r29）：「锚点滚动」改成「同页切换」——
        三块原本同时铺在同一个滚动区里（实测 #usage-page 内容 974px / 视口 826px），
        点左栏只是把滚动条推 148px，画面里的三张图一张没少，用户报「这仨显得很没用」。
        现在点哪一项就只显示哪一块，左栏才是真的导航。
        dim 取值必须与 04-archive-usage.js 里 [data-block] 的三个值逐字一致。 */
  var USAGE_ANCHORS = [
    { dim: 'days',   label: '按天',   icon: 'M4 19V5M4 19h16M8 16v-5M12 16V8M16 16v-3' },
    { dim: 'chats',  label: '按会话', icon: 'M4 5h16v11H8l-4 4z' },
    { dim: 'models', label: '按模型', icon: 'M4 7h16M4 12h10M4 17h7' },
    // 2026-10-19：插件维度（token 归因）。dim 必须与 04-archive-usage.js 里
    // [data-block="plugins"] 与 style.css 的 data-udim 选择器逐字一致。
    { dim: 'plugins', label: '按插件', icon: 'M4 8h7v7H4zM13 4h7v7h-7zM13 13h7v7h-7zM4 17h7v3H4z' }
  ];
  var usageDim = 'days';     // 用户选中的维度（对齐原型 usageAnchor 默认 usage-day）
  /* ══════════ 全屏页 · 会话设置（真·按会话）══════════
     ⚠️ 2026-10-09（r33）：这一页原先的做法是把 #settings-form **整体借过来**、
        只显示全局的前三个分区（人设与记忆 / 聊天 / 工具与技能）。实测后果：
          · 它和导航栏「设置」是**同一份内容**（同一个 DOM 节点被 appendChild 搬走），
            用户原话「一个放全局设置，一个放对话的设置，二者不要重复」；
          · 左栏「当前会话」一直显示「未选择会话」—— 它根本没绑定任何会话。
        现在改成**真·按会话**：只放"能按单个会话覆盖"的项
        （白名单归属 / 人设覆盖 / 响应档位 / 指令禁言 / 群成员屏蔽），
        全局默认值仍只属于导航栏「设置」页，两页不再有重复内容。
     ⚠️ 全局页那边**一个字符没动**（用户 r33 拍板）：设置→人设的「分会话按钮
        网格」、设置→聊天→活跃设置里的分群档位，是"跨会话批量管理"的入口，
        语义上属于全局页，保留。 */

  var setupChat = '';        // 当前正在配置的会话 chatKey（'' = 还没选）

  /* ── r95：这一页左栏的「视图」────────────────────────────────────
     'chat'  = 按会话的设置（默认，r33 起的正文）
     'skill' / 'plugin' = 本机已安装的技能 / 插件（卡片 + 开关）
     用户原话：「技能、插件这俩玩意能不能放到『会话设置』里面去」——
     PCL 的对应关系是「启动页『版本设置』 → 左栏『Mod 管理』 → 列表」，
     所以入口做在左栏、列表出在右栏（同一页切换，不跳页）。 */
  var setupView = 'chat';
  // 打开「会话设置」全屏页时，左栏也按 PCL CE 的方式逐项弹入。
  // 800ms 内的重建按已过去时间续播，之后的重建（SSE / 搜索）不再播。
  var setupNavEnterAt = 0;

  /* 左栏「扩展」两项右侧的计数：本机已装几个 / 几个生效。
     取 state.skills（/api/skills 那一份），与「下载 → 技能 / 插件」页同源。
     ⚠️ kind 为 null（自定义根目录）归入**技能**，与 renderModulePage 的归类逐字一致 ——
        不然左栏说「技能 3 个」、点进去却列了 4 张卡。 */
  function extStatOf(kind) {
    var st = { total: 0, on: 0 };
    // 人设的数据源是 /api/persona-templates（state.personaTemplates），
    // 与技能/插件的 /api/skills 不是同一份 —— 统计口径交给 19-personas.js 的
    // personaStatOf()，免得这里再算一遍、两边慢慢漂开。
    if (kind === 'persona') {
      try {
        if (typeof personaStatOf === 'function') return personaStatOf();
      } catch (e) { /* 未加载 → 显示 0 个 */ }
      return st;
    }
    try {
      var all = (typeof state !== 'undefined' && state.skills) || [];
      for (var i = 0; i < all.length; i++) {
        var s = all[i] || {};
        var k = s.kind == null ? 'skill' : s.kind;
        if (k !== kind) continue;
        st.total++;
        if (s.loaded && s.enabled && s.active) st.on++;
      }
    } catch (e) { /* state 还没就绪 → 显示 0 个，别抛 */ }
    return st;
  }
  /* 左栏那一条：图标与「下载」页左栏用的是同一份 SUB_ICON，认起来是一回事。
     aria-current 与 .on 同源（r86 的教训：视觉高亮读屏读不到）。
     2026-12-10 复核：这里是「筛选/切换类型」，不是页面跳转，故用 aria-current="true"；
     真正的页面级导航（navItemHtml）用 aria-current="page"。两者按角色区分，不强行统一。 */
  function extEntryHtml(kind, label, icon) {
    var st = extStatOf(kind);
    var on = setupView === kind;
    return '<button class="bp-act' + (on ? ' on' : '') + '" type="button" data-setup-ext="' + kind + '"' +
      (on ? ' aria-current="true"' : '') +
      ' title="' + label + '：本机已装 ' + st.total + ' 个，' + st.on + ' 个生效（点开管理开关）">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + icon +
      '" stroke-linejoin="round" stroke-linecap="round"/></svg>' +
      '<span>' + label + '</span>' +
      // 人设是单选，"生效"这个词对不上 —— 用"使用中"。技能/插件保持"生效"。
      '<span class="su-ext-n">' + st.total + ' 个 · ' + st.on + (kind === 'persona' ? ' 使用中' : ' 生效') + '</span></button>';
  }
  /* 进「技能 / 插件」时补拉一次 /api/skills。
     用户完全可能从没点过导航栏「下载」页 —— 那时 state.skills 还是空的，
     左栏会写「技能 0 个 · 0 生效」、右栏一张卡都没有，看着像"东西被我弄丢了"。
     ⚠️ 只在这一页仍停在同一个视图时回写：拉取期间用户可能已经改点会话或关页，
        不能把画面抢回来。extLoading 保证一次访问只拉一遍
        （renderSetupPane 会在筛选/开关后反复重渲染，次次都拉就成轮询了）。 */
  var extLoading = '';
  function refreshSetupExt(kind) {
    if (typeof loadSkillsStatus !== 'function') return;
    if (extLoading === kind) return;
    extLoading = kind;
    loadSkillsStatus().then(function () {
      if (!bigpage || bigpage.hidden || setupView !== kind) { extLoading = ''; return; }
      renderSetupNav();     // 左栏那两条的计数也要跟着更新
      // ⚠️ extLoading 要等这次重画**结束**再放开：renderSetupPane 内部又会调
      //    refreshSetupExt —— 提前清空就成了"渲染→拉取→渲染→拉取"的轮询。
      renderSetupPane();
      extLoading = '';
    }).catch(function () { extLoading = ''; });
  }

  /* 标题条右侧那句话随视图换（'chat' 用 r33 的原话）。 */
  function setSetupCrumb(view) {
    var el = $('#bp-crumb');
    if (!el) return;
    el.textContent = view === 'skill' ? '本机已安装的技能 · 开关全局生效'
      : view === 'plugin' ? '本机已安装的插件 · 开关全局生效'
        : view === 'persona' ? '本机已安装的人设 · 全局生效，同一时间只有一个'
          : '只对选中的这一个会话生效 · 账号级设置在顶栏「设置」里';
  }

  function escH(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function cfgNow() {
    try { return (typeof state !== 'undefined' && state.config) || {}; } catch (e) { return {}; }
  }
  /* 'group:123' → { kind:'group', id:'123' } */
  function splitKey(chatKey) {
    var p = String(chatKey || '').split(':');
    return { kind: p[0] || '', id: p[1] || '' };
  }
  /* 会话群名 / 私聊备注名（拿不到返回空串）。state.chats 由 /api/chats 灌入。 */
  function chatNameOfKey(chatKey) {
    try {
      var list = (typeof state !== 'undefined' && state.chats) || [];
      for (var i = 0; i < list.length; i++) {
        if (list[i] && list[i].key === chatKey) return String(list[i].chatName || '').trim();
      }
    } catch (e) { /* ignore */ }
    return '';
  }
  /* 左栏用：只要名字（拿不到才退回「群 123」）。左栏只有 216px，带上群号必被截断。 */
  function chatShortLabel(chatKey) {
    var nm = chatNameOfKey(chatKey), k = splitKey(chatKey);
    if (nm) return nm;
    if (k.kind === 'group') return '群 ' + k.id;
    if (k.kind === 'private') return '私聊 ' + k.id;
    return String(chatKey || '');
  }
  /* 右栏标题用：名字（群号） / 群 群号 —— 既好认又能核对身份。 */
  function chatLabel(chatKey) {
    var nm = chatNameOfKey(chatKey), k = splitKey(chatKey);
    if (k.kind === 'group') return nm ? (nm + '（' + k.id + '）') : ('群 ' + k.id);
    if (k.kind === 'private') return nm ? (nm + '（' + k.id + '）') : ('私聊 ' + k.id);
    return String(chatKey || '');
  }
  /* ── 白名单键归一化（r60）─────────────────────────────────────────
     后端权威格式是**裸号**（src/app.js allowed() 直接 includes(String(id))，
     设置页表单、跨会话发送工具同样按裸号比对）。此前 setupChatList 用精确
     字符串去重、setAllowState 还写入带前缀的 chatKey —— 裸号与 group:号
     在左栏里各渲染一行，就是用户看到的"两个相同的群"。读取时一律归一化、
     写入时一律落裸号，两端格式从此不再分叉。 */
  function bareIdOf(entry) {
    var m = String(entry).match(/^(?:group|private):(.+)$/);
    return m ? m[1] : String(entry);
  }
  /* 白名单 → 规范 chatKey 集合（'group:123' / 'private:456'）。 */
  function allowMapOf() {
    var c = cfgNow(), map = {};
    ((c.allow || {}).groups || []).forEach(function (x) { map['group:' + bareIdOf(x)] = true; });
    ((c.allow || {}).private || []).forEach(function (x) { map['private:' + bareIdOf(x)] = true; });
    return map;
  }
  /* 可配置的会话清单：白名单(群 ∪ 私聊) 在前，state.chats 里其余的补在后面
     （标记 inAllow=false —— 用户可能在会话列表里看到一个还没加白名单的群）。 */
  function setupChatList() {
    var seen = {}, out = [];
    Object.keys(allowMapOf()).forEach(function (k) { if (k && !seen[k]) { seen[k] = 1; out.push({ key: k, inAllow: true }); } });
    try {
      (((typeof state !== 'undefined' && state.chats) || [])).forEach(function (ch) {
        if (ch && ch.key && !seen[ch.key]) { seen[ch.key] = 1; out.push({ key: ch.key, inAllow: false }); }
      });
    } catch (e) { /* ignore */ }
    return out;
  }
  /* 该会话的人设覆盖（后端 personaForChat 认两种键：纯 id 与 chatKey，这里也两种都查）。 */
  function personaConfOf(chatKey) {
    var c = cfgNow(), k = splitKey(chatKey), map = c.personaByChat || {};
    return map[String(k.id)] || map[String(chatKey)] || {};
  }
  function hasPersonaOwn(chatKey) {
    var p = personaConfOf(chatKey);
    return Boolean(p.roleText || p.participation || p.customRules || p.systemPromptOverride);
  }
  /* 该群单独档位（滑条位置 0~100）；没有单独设置返回 null。
     ⚠️ 后端只有 store.unifiedTier === false 时才看 groupSliderPos（src/config.js:718）。 */
  function groupSliderOf(chatKey) {
    var c = cfgNow(), k = splitKey(chatKey);
    var m = (c.store || {}).groupSliderPos || {};
    var v = m[String(k.id)];
    if (v === undefined || v === null) v = m[String(chatKey)];
    var n = Number(v);
    return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : null;
  }
  var TIER_TEXT = { 1: '仅艾特', 2: '+关键词', 3: '+随机', 4: '全响应' };
  /* 该会话当前**实际生效**的档位摘要（含来源：本群单独 / 跟随全局）。 */
  function effectiveTierOf(chatKey) {
    var c = cfgNow(), st = c.store || {};
    var k = splitKey(chatKey);
    var unified = st.unifiedTier !== false;      // 默认统一
    var own = (!unified && k.kind === 'group') ? groupSliderOf(chatKey) : null;
    var pos = own !== null ? own : (Number.isFinite(Number(st.contextSliderPos)) ? Number(st.contextSliderPos) : 100);
    var t;
    try { t = (typeof sliderToTier === 'function' ? sliderToTier(pos) : { tier: 4, randomPercent: 100 }); }
    catch (e) { t = { tier: 4, randomPercent: 100 }; }
    // 峰谷开启时全局档位其实是两个点，全局摘要这里只做参考值，实际以活跃设置里的为准
    return { own: own !== null, pos: pos, tier: t.tier, randomPercent: t.randomPercent,
      unified: unified, peakOn: (st.peakSchedule || {}).enabled === true };
  }
  /* 指令禁言：该群是否处于禁言期（后端 commandMuteTier 同口径，仅群聊有意义）。 */
  function muteStateOf(chatKey) {
    var c = cfgNow(), k = splitKey(chatKey);
    var cm = c.commandMute || {};
    if (k.kind !== 'group' || !k.id) return { applicable: false };
    var until = Number((cm.active || {})[String(k.id)]);
    if (!Number.isFinite(until)) return { applicable: true, muted: false };
    if (until === 0) return { applicable: true, muted: true, manual: true };
    if (Date.now() < until) return { applicable: true, muted: true, until: until };
    return { applicable: true, muted: false, expired: true, until: until };
  }
  function blockedCountOf(chatKey) {
    var c = cfgNow(), k = splitKey(chatKey);
    var m = (c.blocklist || {})[String(k.id)] || (c.blocklist || {})[String(chatKey)] || [];
    return Array.isArray(m) ? m.length : 0;
  }
  // 2026-11-25 修复 #26：su-allow 点下到后端返回前的在途目标值（null = 无在途）。
  // 这段窗口里每条 chat-update 都会触发 renderSetupPane，按尚未更新的 state.config
  // 把复选框画回旧值 → 用户以为没生效再点一次，造成反向二次提交。
  // 2026-11-25 复审：pending 必须带会话 key —— 全局单值时，A 群在途期间切到 B 群
  // 会把 B 群的 #su-allow 也画成 A 的目标值，直到回包才纠正（视觉闪烁）。
  // 2026-11-25 修（P2）：改成按 chatKey 索引的 Map —— 全局单值时，A、B 两个
  // 白名单开关同时在途，A 先回包就清掉整槽，B 的勾选被旧 config 画回，用户
  // 再点一次造成反向提交。每 key 独立记录/清理，互不干扰。
  // 值带 seq（请求序号）：同一会话快速连点两次时，只有"最后一次"的回包才清槽，
  // 先到的旧回包不能抹掉仍在途的新请求保护。
  var suAllowPending = new Map(); // chatKey -> { value: checked, seq: number }
  var suAllowSeq = 0;             // 单调递增的请求序号
  var suAllowChain = Promise.resolve(); // 串行队列：白名单保存一个接一个，基于最新 config
  /* 统一的 patch 提交口：POST /api/config 回 `{config}`，回写 state.config 供重渲染。 */
  function suSave(patch) {
    return api('/api/config', { method: 'POST', body: JSON.stringify(patch) }).then(function (r) {
      if (r && r.config) { try { state.config = r.config; } catch (e) { /* ignore */ } }
      return r;
    });
  }
  function suAlert(msg) {
    try { if (typeof qaAlert === 'function') { qaAlert(msg); return; } } catch (e) { /* ignore */ }
    console.warn('[setup] ' + msg);
  }

  function groupOfTab(name) {
    for (var i = 0; i < GROUPS.length; i++) {
      if (GROUPS[i].subs.indexOf(name) >= 0) return GROUPS[i];
    }
    return GROUPS[0];
  }

  var sidebar = $('#sidebar');
  var sideLaunch = $('#side-launch');
  var sideNav = $('#side-nav');
  var panes = {
    chats: $('#chat-list'),
    memory: $('#memory-list'),
    settings: $('#settings-sidebar')
    // r36：#settings-community 已迁到设置页页脚（index.html #settings-foot），不再由外壳同步
  };

  /* ══════════ 侧栏宽度 ══════════
     启动页 300 / 导航页 176 / 存档·记忆（要列群聊）268 / 设置 196。
     用户拖过分隔条后 --pane-w 落在 #sidebar 行内样式上，此后**统一覆盖**各页默认值 ——
     否则「拖宽了启动页、切到设置又缩回去」会让人以为拖动没生效。 */
  function syncSidebarWidth(name, group) {
    if (!sidebar) return;
    var cls = 'is-launch';
    if (name === 'sessions') cls = 'is-launch';
    else if (name === 'chats' || name === 'memory') cls = 'is-wide';
    else if (group.key === 'settings') cls = 'is-set';
    // 壁纸页是整页布局（左壁纸库、右预览，自己带两栏），再挂一条 176px 左栏
    // 只会白白吃掉一块宽度 → 整条侧栏收起。is-none 的样式见 style.css
    // 「每页一份的固定宽度」那一节。
    else if (group.key === 'wallpaper') cls = 'is-none';
    // 2026-10-24：桌宠不再是"整页单页一级"（已并进 ops 组左栏），这里不再特例 ——
    //   它和技能/插件页一样走 is-nav，左栏 176px，面板自己缩。
    else cls = 'is-nav';
    sidebar.classList.remove('is-launch', 'is-nav', 'is-wide', 'is-set', 'is-none');
    sidebar.classList.add(cls);
  }

  /* ══════════ 用量页的「统计维度」切换 ══════════
     后端 stats.mode：'today' | '24h' | 'days' | 'all'（src/app.js 的 rangeWindow）。
     只有 'days' 时按天那块才有内容 —— 04-archive-usage.js:881 会把它整块 display:none。
     stats 参数：传本次**将要渲染**的那份统计（切时间范围时用，避免拿上一次的 mode 判断）；
              不传则取 state.usageRenderArgs（04 每次渲染都会写）。 */
  function usageModeOf(stats) {
    if (stats && stats.mode) return stats.mode;
    try {
      if (typeof state === 'undefined') return null;
      var a = state.usageRenderArgs;
      return (a && a.stats && a.stats.mode) || null;
    } catch (e) { return null; }
  }
  function usageOff(stats) {
    var m = usageModeOf(stats);
    // P1-01（2026-11-14）：'all' 时后端同样返回完整 days —— 按天块可达。
    // 曾经把 'all' 跟「今日/24h」一起置灰降级，导致「全部」范围趋势不可达且切不回。
    return !!m && m !== 'days' && m !== 'all';      // 「今日 / 24 小时」→ 按天没有内容
  }
  /* 「今日」范围下按天没内容 → 降级显示「按会话」。
     ⚠️ 只降级**显示**，不动 usageDim：用户切回「近 7 天 / 近 30 天」时「按天」要自己亮回来。 */
  function usageDimNow(stats) {
    return (usageDim === 'days' && usageOff(stats)) ? 'chats' : usageDim;
  }

  /* 把「一次只显示一块」写进 DOM（页面 + 左栏选中/置灰一起刷，两处永远同步）。
     ⚠️ 这里**只**写 #usage-page 上的 data-udim，绝不写内联 display ——
        updateUsagePage 每次都会给按天块写内联 style.display（按 mode 决定），
        内联优先级高于一切选择器，我们写的那份会被它当场顶掉，
        表现为「切到按会话后按天又自己冒出来」。可见性交给 style.css 第 14 节
        的属性选择器 + !important 决定，那边才是唯一权威。 */
  function applyUsageDim(stats) {
    var cur = usageDimNow(stats);
    var off = usageOff(stats);
    var box = $('#usage-page');
    if (box) box.dataset.udim = cur;
    $$('#side-nav [data-usage-dim]').forEach(function (el) {
      var isDay = el.dataset.usageDim === 'days';
      el.classList.toggle('on', el.dataset.usageDim === cur);
      el.classList.toggle('is-off', isDay && off);
      if (isDay && off) el.setAttribute('aria-disabled', 'true');
      else el.removeAttribute('aria-disabled');
    });
    // 用量左栏常驻，切维度只改 .on：让悬浮选中条滑过去。
    if (sideNav && sideNav.querySelector('[data-usage-dim]')) {
      try { moveSideNavInd(true); } catch (e) { /* 初始渲染前忽略 */ }
    }
  }

  /* ══════════ 左栏二级导航 ══════════ */
  // 左栏结构上没有副标题位，hover 说明走原生 title 属性（不动 DOM 结构与既有 class）。
  // 2026-10-23：harness（自检）先加；2026-10-24：桌宠并进左栏时补同款。
  var SUB_TITLE = {
    harness: '给机器人看病、查问题',
    'desktop-pet': '桌面上的 Live2D 小伙伴：今日用量卡片、开发工单'
  };
  function navItemHtml(sub, active) {
    const subTitle = SUB_TITLE[sub] ? ' title="' + SUB_TITLE[sub] + '"' : '';
    return '<button class="sn-item' + (active ? ' on' : '') + '" type="button" data-sub="' + sub + '"' +
      // ⚠️（2026-10-10 r86 修 P2）当前二级页要能被读屏识别。视觉靠 .on / .sn-bar，
      //    但对屏幕阅读器来说「一排长得一样的按钮」等于没有导航状态。
      (active ? ' aria-current="page"' : '') +
      ' role="button" tabindex="0"' + subTitle + '>' +
      '<span class="sn-bar"></span>' +
      '<svg class="sn-logo" viewBox="0 0 24 24" aria-hidden="true"><path d="' + (SUB_ICON[sub] || '') +
      '" stroke-linejoin="round" stroke-linecap="round"/></svg>' +
      '<span class="sn-t">' + SUB_LABEL[sub] + '</span></button>';
  }

  /** 左栏「组内切子项」只需挪高亮，不必整块重建。
   *  2026-12-07 初版只覆盖 ext 组，同日复查补上 sessions（会话 / 存档 / 记忆）与
   *  ops（连接 / 自检 / 桌宠）—— 这两组左栏条目同样固定（GROUPS[k].navSubs || subs），
   *  切子项时文字、图标、顺序一字未变，唯一变化是哪项带 .on + aria-current。此前
   *  每次都整块 innerHTML 重建 + qaSideCascade 重播弹入 → 整栏闪一下、hover 态丢失、
   *  焦点重建、白烧 DOM。现在凡是「现有 DOM 的 data-sub 序列 === 目标序列」就原地
   *  改高亮并返回 true。
   *  跨组切换 / 首次渲染 / 结构被外部改动时序列不匹配 → 返回 false，照常重建 + 播
   *  弹入，保留原有切页动画。usage 左栏用 data-usage-dim、由 applyUsageDim 就地更新，
   *  没有 data-sub，不会命中这里。 */
  function updateNavHighlightOnly(name, group) {
    if (!sideNav || !group) return false;
    var want = group.navSubs || group.subs || [];
    // 单元素组（壁纸 / 设置）没有「切子项」一说，不为它短路，免得挡住各自的入场逻辑。
    if (want.length < 2) return false;
    var els = sideNav.querySelectorAll('.sn-item[data-sub]');
    if (els.length !== want.length) return false;
    for (var i = 0; i < want.length; i++) {
      if (els[i].getAttribute('data-sub') !== want[i]) return false;
    }
    Array.prototype.forEach.call(els, function (el) {
      var on = el.getAttribute('data-sub') === name;
      el.classList.toggle('on', on);
      if (on) el.setAttribute('aria-current', 'page');
      else el.removeAttribute('aria-current');
    });
    return true;
  }

  /* 左栏滑动选中条：同一分区内切子项时，.sn-item 不重建，只有 .on 变了；
     用一个悬浮的 3px 条从上一项滑到新项（PCL CE 的选中条手感）。 */
  function ensureSideNavInd() {
    if (!sideNav) return null;
    var ind = sideNav.querySelector('.sn-ind');
    if (!ind) {
      ind = document.createElement('span');
      ind.className = 'sn-ind';
      ind.setAttribute('aria-hidden', 'true');
      sideNav.appendChild(ind);
    }
    sideNav.classList.add('has-ind');
    return ind;
  }
  function moveSideNavInd(animate) {
    var ind = ensureSideNavInd();
    if (!ind) return;
    var act = sideNav.querySelector('.sn-item.on');
    if (!act) { ind.style.opacity = '0'; return; }
    ind.style.opacity = '1';
    var y = act.offsetTop + 6;
    var h = Math.max(0, act.offsetHeight - 12);
    if (!animate) {
      ind.classList.add('no-anim');
      ind.style.transform = 'translateY(' + y + 'px)';
      ind.style.height = h + 'px';
      // 读 getComputedStyle 而非 offsetHeight：两者都强制样式落地，但 offsetHeight
      // 会逼浏览器算完整布局，getComputedStyle(transform) 只算这一个元素的样式。
      try { void getComputedStyle(ind).transform; } catch (e) { /* 忽略 */ }
      ind.classList.remove('no-anim');
    } else {
      ind.style.transform = 'translateY(' + y + 'px)';
      ind.style.height = h + 'px';
    }
  }

  /** 渲染二级导航。2026-11-20：整块 innerHTML 重建会销毁被聚焦的按钮 → 焦点掉回
   *  body（键盘用户每翻一页都要从头 Tab）。重建前记住焦点在不在导航里，重建后
   *  把它还给当前项。 */
  function renderSideNav(name, group) {
    if (!sideNav) return;
    var hadFocus = sideNav.contains(document.activeElement);
    // 2026-12-07：固定结构组内切子项（会话/存档/记忆、连接/自检/桌宠、扩展六项）
    // 只挪高亮，不重建 DOM、不重播弹入动画。
    // 短路失败（首次渲染 / 跨组切回 / 结构被改）时照常走下面的整块重建。
    if (updateNavHighlightOnly(name, group)) {
      moveSideNavInd(true);
      if (hadFocus) {
        try { sideNav.querySelector('.sn-item.on')?.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
      }
      return;
    }
    renderSideNavInner(name, group);
    ensureSideNavInd();
    moveSideNavInd(false);
    if (hadFocus) {
      try { sideNav.querySelector('.sn-item.on')?.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
    }
    // 每次切页左栏都像 PCL CE 的 MyPageLeft 一样逐项从左侧弹入。
    // 只在导航可见时播；SSE 不会走这里（只有 syncChrome 调用），不会闪。
    if (!sideNav.hidden && typeof qaSideCascade === 'function') {
      try { qaSideCascade(sideNav, '.sn-item', { step: 24, maxDelay: 150, limit: 12 }); } catch (e) { /* 忽略 */ }
    }
  }

  function renderSideNavInner(name, group) {
    if (!sideNav) return;
    if (group.key === 'usage') {
      var cur = usageDimNow();
      // 「今日」下按天没有内容 → 该置灰不可点，不能做成"点了没反应"的哑按钮（r26 的教训）
      var offDay = usageOff();
      var h = '<div class="sn-sec">统计维度</div>';
      USAGE_ANCHORS.forEach(function (a) {
        var isOff = offDay && a.dim === 'days';
        h += '<button class="sn-item' + (a.dim === cur ? ' on' : '') + (isOff ? ' is-off' : '') +
          '" type="button" data-usage-dim="' + a.dim + '"' + (isOff ? ' aria-disabled="true"' : '') +
          // aria-current 与视觉的 .on 同源（r86 修 P2）
          (a.dim === cur ? ' aria-current="true"' : '') +
          ' role="button" tabindex="0">' +
          '<span class="sn-bar"></span>' +
          '<svg class="sn-logo" viewBox="0 0 24 24" aria-hidden="true"><path d="' + a.icon + '" stroke-linejoin="round" stroke-linecap="round"/></svg>' +
          '<span class="sn-t">' + a.label + '</span></button>';
      });
      sideNav.innerHTML = h;
      return;
    }
    if (group.key === 'sessions') {
      // 存档 / 记忆 与「会话」同属一级，但首页被启动块占满 —— 给它们补一份
      // 「消息记录」导航，否则这两个页在界面上没有任何入口（只有会话设置里的跳转）。
      sideNav.innerHTML = '<div class="sn-sec">消息记录</div>' +
        GROUPS[0].subs.map(function (s) { return navItemHtml(s, s === name); }).join('');
      return;
    }
    // R102：「下载」页左栏分两段 ——「市场」（装新的）/「已安装」（管已装的）。
    //   写法与上面 usage / sessions 两个 case 一致（一个 .sn-sec 小标题 + 若干 .sn-item）。
    //   两段的条目合起来与 GROUPS 里 ext.navSubs **逐项对应**，要增减条目两处一起改。
    //   ⚠️ 这一段顺带修掉了「点进技能 / 插件页后左栏两条都不高亮」——
    //      此前这两个二级页在左栏根本没有对应按钮，.sn-item.on 无处可挂。
    if (group.key === 'ext') {
      var extSeg = function (title, list) {
        return '<div class="sn-sec">' + title + '</div>' +
          list.map(function (s) { return navItemHtml(s, s === name); }).join('');
      };
      sideNav.innerHTML = extSeg('市场', ['skillmarket', 'pluginmarket', 'personamarket']) +
                          extSeg('已安装', ['skills', 'plugins', 'personas']);
      return;
    }
    // r91：左栏渲染 navSubs（默认回退到 subs），而不是 subs —— 二级页可以"存在但不出现在左栏"。
    //   r94 曾在这里加过一层 navSections（按段渲染 + .sn-sec 小标题），只给「下载」组用；
    //   r97 撤掉那段后已无调用方，遂一并删除，免得留个没人用的分支。
    //   R102：上面 ext 那段就是"按段渲染"的正式版 —— 只给「下载」组用，其余组仍是一整段。
    var navSubs = group.navSubs || group.subs;
    sideNav.innerHTML = navSubs.map(function (s) { return navItemHtml(s, s === name); }).join('');
  }

  /* ══════════ 全屏页 ══════════ */
  var bigpage = $('#bigpage');
  var bpMode = '';                       // '' | 'chat' | 'setup'

  function bpWindowBtns() {
    var d = window.qqaDesktop;
    var minB = $('#bp-min'), maxB = $('#bp-max');
    // ⚠️ 2026-10-09（r25）：没有桌面壳时**只不绑事件，不再隐藏**。
    //    原先的 else 分支写 `minB.hidden = true`，于是用浏览器打开控制台 /
    //    预览页（无 window.qqaDesktop）时全屏页右上角只剩一颗 ✕ ——
    //    与真机、与原型都不一致（原型在浏览器里也画着最小化），用户会报"按钮消失了"。
    //    而且隐藏依赖本文件成功执行：脚本报错 / 渲染进程冻结都会停在隐藏态。
    //    现在：看得见由 HTML 保证，点得动由这里保证。
    if (minB && d && d.minimize) minB.addEventListener('click', function () { d.minimize(); });
    if (maxB && d && d.toggleMaximize) maxB.addEventListener('click', function () { d.toggleMaximize(); });
    // ⚠️ 关闭必须**无条件**绑定。早期写法把 #bp-x 和 min/max 一起塞进 if (d) 里，
    //    于是没有 window.qqaDesktop 时全屏页关不掉（返回键能用，只坏在这一条路径）。
    //    r54：三颗按钮同权（硬规矩 17）—— min/max 都作用于**真实窗口**，
    //    ✕ 却只关遮罩回主界面，用户报「点 x 没有关闭」。有桥时改调 d.close()
    //    （与主顶栏 #win-close-btn 同款）；关全屏页仍由 ← 返回键 / Esc 承担。
    //    无桥（浏览器 / 预览）才退回 closeBigPage，预览里 ✕ 依旧点得动。
    //    ⚠️ 2026-11-16 审查（问题4）：行为**保持**上面这套（✕ = 关窗口），改的是文案 ——
    //    index.html 里它的 title/aria-label 已从「关闭本页（返回）」改成
    //    「关闭窗口（最小化到托盘）」，因为旧文案承诺的是"返回"，用户点下去却整个窗口
    //    缩进托盘。为什么不干脆让它只 closeBigPage：全屏页上主顶栏是 visibility:hidden，
    //    这三颗是**唯一**的窗口控制（← 与 Esc 已经完整承担"返回"），把 ✕ 也改成关页
    //    等于让"返回"重复一遍、同时把"关窗口"这条能力从这一屏彻底拿掉 ——
    //    那正是 r54 用户报「点 x 没有关闭」的原始诉求。文案与行为一致即可。
    $('#bp-x') && $('#bp-x').addEventListener('click', function () {
      if (d && typeof d.close === 'function') { d.close(); return; }
      closeBigPage();
    });
  }

  /* ── 左栏：会话选择（= 这一页到底在配置谁）────────────────────── */
  // 2026-10-15：头像方块与 15-chat-chrome.js 的会话列表同风格（真实头像 + 首字
  // 兜底；error 用捕获委托揭兜底 —— CSP 禁内联 onerror，见 15 的 bindAvatarFallback）。
  // 2026-11-05：私聊改走 /api/avatar 本地缓存端点（R185 同款），群头像仍走 gh。
  // chatKey 形如 group:123456 / private:654321（冒号分隔），与 qqAvatarUrl 的正则一致。
  function setupAvatarHtml(key, label) {
    var m = /^(group|private):(\d{5,12})$/.exec(String(key || ''));
    // 2026-11-23 修（P3）：firstGrapheme 专项修复的遗漏点——charAt(0) 会把 emoji
    // 这个 2 单元代理对劈成一半显示成方块，改用按可见字符取首字的全局函数。
    var fb = escH(firstGrapheme(String(label || '?'), '?'));
    var url = m ? (m[1] === 'group'
      ? 'https://p.qlogo.cn/gh/' + m[2] + '/' + m[2] + '/100'
      : withConsoleToken('/api/avatar/' + m[2] + '?s=100')) : '';
    if (!url) return '<span class="bp-av"><span class="av-l">' + fb + '</span></span>';
    return '<span class="bp-av" data-avk="' + escH(key) + '">' +
      '<img class="av-img" src="' + url + '" alt="" loading="lazy" referrerpolicy="no-referrer" />' +
      '<span class="av-l av-fb" hidden>' + fb + '</span></span>';
  }
  /* ── R131：左栏搜索词 ──────────────────────────────────────────────
     setupQRaw = 用户输入原文（回填 input 的 value，保留大小写与空格）；
     setupQ = 归一化（trim + 小写）后用于匹配，口径同 15-chat-chrome.js 的 st.q。
     只过滤会话清单，「扩展 / 全部设置」两段不参与。 */
  var setupQ = '', setupQRaw = '';

  /* 一次扫描 state.sessions 按 chatKey 汇总：总数 / 进行中数 / 最近一条摘要。
     口径与 15-chat-chrome.js 的 chatGroups 逐字一致（进行中 = running | waiting，
     摘要取 startedAt 最新一条的 trigger，42 字截断）—— 两页左栏显示同一个数。 */
  function sessionStatsByChat() {
    var map = {};
    try {
      var arr = (typeof state !== 'undefined' && state.sessions) || [];
      for (var i = 0; i < arr.length; i++) {
        var s = arr[i];
        if (!s || !s.chatKey) continue;
        var g = map[s.chatKey];
        if (!g) g = map[s.chatKey] = { total: 0, active: 0, last: '', newest: -1 };
        g.total++;
        if (s.status === 'running' || s.status === 'waiting') g.active++;
        var t = Number(s.startedAt) || 0;
        if (t > g.newest) {
          g.newest = t;
          g.last = String(s.trigger || s.triggerSummary || '').replace(/\s+/g, ' ').trim().slice(0, 42);
        }
      }
    } catch (e) { /* state 还没就绪 → 全 0，别抛 */ }
    return map;
  }

  /* 搜索命中：名称 / chatKey / 最近摘要（同 15-chat-chrome.js fillLeft 里的 hit）。 */
  function setupHit(it, stats, q) {
    if (!q) return true;
    var g = stats[it.key];
    var hay = chatShortLabel(it.key) + ' ' + it.key + ' ' + (g ? g.last : '');
    return hay.toLowerCase().indexOf(q) >= 0;
  }

  /* 一行会话 = 与「会话选择」页左栏 chatRow 同款排布（R131：用户要求两页一致）：
     [头像] [名称 + 最近会话摘要] [计数胶囊]。
     本页专属的两枚标记不破坏主排布：「未加白名单」折进摘要行末；
     「已设人设」仍是右侧第二颗胶囊（r95 语义保留）。 */
  function setupChatRowHtml(it, stats) {
    var g = stats[it.key] || { total: 0, active: 0, last: '' };
    var pill = g.active
      ? '<span class="cc-pill cc-running">' + g.active + ' 个进行中</span>'
      : '<span class="cc-pill cc-gray">' + g.total + ' 个会话</span>';
    var sub = g.last;
    if (!it.inAllow) sub = (sub ? sub + ' · ' : '') + '未加白名单';
    if (!sub) sub = '—';
    var rowOn = it.key === setupChat && setupView === 'chat';
    return '<div class="bp-row chat-row' + (rowOn ? ' on' : '') + '"' +
      (rowOn ? ' aria-current="true"' : '') +
      ' type="button" role="button" tabindex="0" data-setup-chat="' + escH(it.key) + '" title="' +
      escH(chatLabel(it.key)) + '">' +
      setupAvatarHtml(it.key, chatShortLabel(it.key)) +
      '<span class="bp-rl"><span class="bp-rt">' + escH(chatShortLabel(it.key)) + '</span>' +
      '<span class="bp-ri">' + escH(sub) + '</span></span>' +
      pill +
      (hasPersonaOwn(it.key) ? '<span class="cc-pill cc-gray">已设人设</span>' : '') +
      '</div>';
  }

  /* 会话清单段 = 分区头（含计数与 + 钮）+ 行容器（含空态）。搜索时只重渲染这一段。 */
  function setupChatSegHtml(list) {
    var stats = sessionStatsByChat();
    var shown = list.filter(function (it) { return setupHit(it, stats, setupQ); });
    var h = '<div class="bp-sec bp-sec-row"><span>选择会话</span>' +
      '<span class="cc-cnt" id="bp-cnt">' + (list.length ? list.length + ' 个' : '') + '</span>' +
      // r60：+ 添加会话（用户要求在这一页直接加群聊/私聊）—— 弹窗见 openAddChatModal
      '<button class="bp-add" id="bp-add-chat" type="button" title="添加群聊 / 私聊" aria-label="添加群聊 / 私聊">' +
      '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M5 1.2v7.6M1.2 5h7.6"/></svg></button></div>';
    if (!list.length) {
      // 白名单与会话列表都空：指条路（设置 → 聊天）
      h += '<div class="su-empty">白名单为空 —— 先去「设置 → 聊天与权限」把群 / 好友加进来。</div>';
    } else {
      h += '<div id="bp-rows">' +
        (shown.length
          ? shown.map(function (it) { return setupChatRowHtml(it, stats); }).join('')
          : '<div class="bp-empty">没有匹配的会话</div>') +
        '</div>';
    }
    return h;
  }

  /* 搜索框两枚图标 —— 与 15-chat-chrome.js 左栏搜索框逐字符相同
     （那边的常量在它自己的 IIFE 里，跨不过来说明显式复制一份）。 */
  var ICON_MAG = 'M675.9168 242.816C556.3008 123.2 362.4448 123.2 242.8288 242.816 123.2128 362.432 123.2128 556.288 ' +
    '242.8288 675.904 362.4448 795.52 556.3008 795.52 675.9168 675.904 795.5328 556.288 795.5328 362.432 675.9168 ' +
    '242.816L675.9168 242.816ZM1000.7168 892.48C1030.6048 922.368 1030.6048 970.816 1000.7168 1000.704 ' +
    '970.8288 1030.656 922.3808 1030.656 892.4288 1000.704L730.0608 838.336C728.1408 836.416 727.4368 833.92 ' +
    '725.7728 831.872 546.3168 960.448 295.7568 945.408 134.5408 784.192-44.8512 604.8-44.8512 313.92 ' +
    '134.5408 134.528 313.9328-44.864 604.8128-44.864 784.2048 134.528 945.4208 295.744 960.4608 546.304 ' +
    '831.8848 725.76 833.9328 727.424 836.4288 728.128 838.3488 730.048L1000.7168 892.48Z';
  var ICON_X = 'M2,0 L0,2 8,10 0,18 2,20 10,12 18,20 20,18 12,10 20,2 18,0 10,8 2,0Z';

  function renderSetupNav() {
    var left = $('#bp-setup-left');
    if (!left) return;
    // 2026-11-25 修复 #25：整块 innerHTML 重建会销毁聚焦中的 #bp-q（打字每键、
    // 技能/插件/人设异步回来都会走到这里），焦点与光标掉回 body。照 renderSideNav
    // 的做法：重建前记焦点与选区，重建后还给同一个元素（优先 #bp-q）。
    var ae = document.activeElement;
    var focusSel = '';
    var selStart = -1, selEnd = -1;
    if (ae && left.contains(ae)) {
      if (ae.id) focusSel = '#' + ae.id;
      else if (ae.dataset && ae.dataset.sub) focusSel = '[data-sub="' + ae.dataset.sub + '"]';
      else if (ae.dataset && ae.dataset.setupExt) focusSel = '[data-setup-ext="' + ae.dataset.setupExt + '"]';
      else if (ae.dataset && ae.dataset.setupAll) focusSel = '[data-setup-all="' + ae.dataset.setupAll + '"]';
      if (ae.tagName === 'INPUT' && typeof ae.selectionStart === 'number') {
        selStart = ae.selectionStart;
        selEnd = ae.selectionEnd;
      }
    }
    var list = setupChatList();
    // R131：搜索框 —— 与「会话选择」页左栏同款（.bp-search + sticky 挡板，
    // 样式见 style.css 的 #bp-setup-left .bp-search-wrap 两条）。
    var h = '<div class="bp-search-wrap" id="bp-q-wrap">' +
      '<div class="bp-search">' +
      '<svg class="bp-mag" viewBox="0 0 1040 1040" aria-hidden="true"><path d="' + ICON_MAG + '"/></svg>' +
      '<input id="bp-q" type="text" placeholder="搜索会话" maxlength="50" autocomplete="off" aria-label="搜索会话" value="' + escH(setupQRaw) + '">' +
      '<button class="bp-clear" id="bp-q-clear" type="button" title="清空" aria-label="清空" data-show="' + (setupQ ? '1' : '0') + '">' +
      '<svg viewBox="0 0 20 20"><path d="' + ICON_X + '" fill="currentColor" stroke="none"/></svg></button>' +
      '</div></div>';
    // ── 段顺序：扩展 → 会话清单 → 全部设置 ──────────────────────────────
    // 2026-10-22：**「扩展」从会话清单下方挪到上方**。会话选择页左栏是
    // 「页面导航在上、会话清单在下」，而这边原来反过来（清单在上、扩展在下），
    // 两个左栏同一屏看过去结构不一致 —— 用户拿两张截图指出后统一到"导航在上"。
    // 「全部设置」仍留在最底：它是次要出口，不该压在日常要点的东西上面。
    //
    // r95：本机已安装的技能 / 插件 —— 带开关的列表就出在右栏（PCL「版本设置 → Mod 管理」）。
    // 2026-10-22：加「人设」。技能/插件管的是开关，人设管的是"用哪一个"，
    // 三者都是"本机已装的东西"，所以同列在「扩展」段。
    h += '<div class="bp-sec">扩展</div>' +
      extEntryHtml('skill', '技能', SUB_ICON.skills) +
      extEntryHtml('plugin', '插件', SUB_ICON.plugins) +
      extEntryHtml('persona', '人设', SUB_ICON.personas);
    h += setupChatSegHtml(list);
    h += '<div class="bp-sec">全部设置</div>' +
      '<button class="bp-act" type="button" data-setup-all="1">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + SUB_ICON.settings +
      '" stroke-linejoin="round" stroke-linecap="round"/></svg>' +
      '<span>打开完整设置页</span></button>';
    // 2026-12-09 晚：重建整条左栏会丢 scrollTop —— 会话多、列表需要滚动时，
    // 一次搜索 / 计数刷新 / 切扩展入口就会把列表甩回顶部（“莫名其妙上跳”）。
    var prevLeftTop = left.scrollTop;
    left.innerHTML = h;
    left.scrollTop = prevLeftTop;
    // 2026-11-25 修复 #25：把焦点还给重建前的元素；#bp-q 还额外恢复光标位置。
    if (focusSel) {
      try {
        var again = left.querySelector(focusSel);
        if (again) {
          again.focus({ preventScroll: true });
          if (selStart >= 0 && again.setSelectionRange) again.setSelectionRange(selStart, selEnd);
        }
      } catch (e) { /* 旧环境或选择器不匹配：忽略，不让焦点逻辑拖累渲染 */ }
    }
    // PCL CE MyPageLeft 式入场：只播扩展入口 / 会话行 / 全部设置按钮。
    // 搜索框与分组标题不动，避免打字时整栏乱晃。
    if (setupNavEnterAt) {
      var elapsed = performance.now() - setupNavEnterAt;
      if (elapsed < 800 && typeof qaSideCascade === 'function') {
        try { qaSideCascade(left, '.bp-act, .bp-row', { elapsed: elapsed, step: 20, maxDelay: 140, limit: 12 }); } catch (e) { /* 忽略 */ }
      } else {
        setupNavEnterAt = 0;
      }
    }
    syncSetupInd(false);
  }

  /** 只同步左栏选中态，不重建 DOM。
   *  2026-12-09 晚：点会话行原本会 renderSetupNav() 整条重建 —— innerHTML 一换，
   *  左栏 scrollTop 归零（会话多时列表跳回顶部），打开后 800ms 内还会把级联入场
   *  从头再播一遍。现在点会话只移动 .on / aria-current，内容与滚动位置都不动。 */
  function syncSetupNavSelection() {
    var left = $('#bp-setup-left');
    if (!left) return;
    var rows = left.querySelectorAll('[data-setup-chat]');
    for (var i = 0; i < rows.length; i++) {
      var on = setupView === 'chat' && rows[i].dataset.setupChat === setupChat;
      rows[i].classList.toggle('on', on);
      if (on) rows[i].setAttribute('aria-current', 'true');
      else rows[i].removeAttribute('aria-current');
    }
    var exts = left.querySelectorAll('[data-setup-ext]');
    for (var j = 0; j < exts.length; j++) {
      var eon = setupView === exts[j].dataset.setupExt;
      exts[j].classList.toggle('on', eon);
      if (eon) exts[j].setAttribute('aria-current', 'true');
      else exts[j].removeAttribute('aria-current');
    }
    syncSetupInd(true);
  }

  /** 会话设置左栏的选中蓝条：和会话选择 / 设置左栏同款的滑动条。
   *  选中项可能是技能 / 插件 / 人设条目，也可能是某条会话行，所以用
   *  `.bp-act.on, .bp-row.on` 一起找；renderSetupNav 的 innerHTML 会把它
   *  冲掉，ensure 时重新挂。 */
  function syncSetupInd(animate) {
    var left = $('#bp-setup-left');
    if (!left) return;
    var ind = left.querySelector('.setup-ind');
    if (!ind) {
      ind = document.createElement('span');
      ind.className = 'setup-ind';
      ind.setAttribute('aria-hidden', 'true');
      left.appendChild(ind);
    }
    var act = left.querySelector('.bp-act.on, .bp-row.on');
    if (!act) { ind.style.opacity = '0'; return; }
    var ox = 0, oy = 0, node = act;
    while (node && node !== left) {
      ox += node.offsetLeft;
      oy += node.offsetTop;
      node = node.offsetParent;
    }
    var y = oy + Math.max(0, (act.offsetHeight - 24) / 2);
    ind.style.left = ox + 'px';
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

  /* 打字时的轻量刷新（R131）：只换行容器，搜索框本身不重建 —— 焦点与光标不丢。
     #bp-rows 不存在（清单全空、连行容器都没建）时退回全量重画。 */
  function applySetupFilter() {
    var rows = $('#bp-rows');
    if (!rows) { renderSetupNav(); return; }
    var stats = sessionStatsByChat();
    var shown = setupChatList().filter(function (it) { return setupHit(it, stats, setupQ); });
    rows.innerHTML = shown.length
      ? shown.map(function (it) { return setupChatRowHtml(it, stats); }).join('')
      : '<div class="bp-empty">没有匹配的会话</div>';
    syncSetupInd(false);
  }

  /* ── 右栏：本会话的专属设置 ─────────────────────────────────────
     只放"能按单个会话覆盖"的项。每一项的写入都直接 POST /api/config 的对应
     子树，保存后回写 state.config 并就地重渲染（不整页重拉）。 */
  /* 2026-12-10：会话设置右栏与会话选择右栏统一。
     旧版是 opacity 0 + translateY(10px)、16ms 一张、带回弹；用户反馈
     “点会话设置像往上跳 / 先空一帧”。现在直接照抄左栏 qaSideCascade：
     位移 25px / 340ms + 轻微过冲，淡入 0→1 / 130ms；每张 20ms 错峰，封顶 160ms。
     ⚠️ 先写内联 opacity/transform 起始态，再挂 WAAPI —— 否则卡片可能先以全亮
     画一帧、动画才接管，看起来就是闪一下。同一节点只入场一次（__qaEntered）。
     只给视口内最多 12 张做，避免 1000px 面板里 50 张卡一起混合。 */
  function animateSetupPane() {
    var box = $('#bp-setup-scroll');
    if (!box) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true) return;
    // 2026-12-12 修：右栏曾整片空白 —— 这里给每张卡预置 opacity:0，
    // 只靠两段动画的 finish 清内联；一旦动画被 qaAnimateOnce 的 prev.cancel()
    // 掐掉、或页面隐藏导致定时器/动画被节流，finish 永不到来，卡片永久透明。
    // 与会话选择页（15-chat-chrome）同口径：settled 标志 + finish/cancel/超时/
    // visibilitychange 四路清理，任何一条到达都把内联样式清掉。
    if (typeof box.getClientRects === 'function' && box.getClientRects().length === 0) return;
    var cards = box.querySelectorAll('.su-card');
    if (!cards.length) cards = box.querySelectorAll('.mcard');
    var vh = window.innerHeight || 0;
    var animated = 0;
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
        for (var i = 0; i < list.length; i++) { try { list[i](); } catch (e) { /* ignore */ } }
      };
      try { document.addEventListener('visibilitychange', hideHandler); } catch (e) { /* ignore */ }
    }
    function startOne(el, delay) {
      el.__qaEntered = true;
      el.style.opacity = '0';
      el.style.transform = 'translateX(25px)';
      var slide = null, fade = null, timer = 0, settled = false;
      function clearInline() {
        try { el.style.opacity = ''; el.style.transform = ''; } catch (e) { /* 已销毁 */ }
      }
      function softDone() {
        if (settled) return;
        settled = true;
        if (timer) { clearTimeout(timer); timer = 0; }
        detachCleanup(hardDone);
        clearInline();
      }
      function hardDone() {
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
        slide = qaAnimateOnce(el,
          [{ transform: 'translateX(25px)' }, { transform: 'none' }],
          { duration: 340, delay: delay, easing: 'cubic-bezier(.22, 1.16, .36, 1)', fill: 'backwards' },
          '__qaSlide');
        fade = qaAnimateOnce(el,
          [{ opacity: 0 }, { opacity: 1 }],
          { duration: 130, delay: delay, easing: 'cubic-bezier(.33, 1, .68, 1)', fill: 'backwards' },
          '__qaFade');
        if (slide) slide.__qaKeep = true;
        if (fade) fade.__qaKeep = true;
        if (slide) slide.addEventListener('finish', softDone, { once: true });
        if (fade) fade.addEventListener('finish', softDone, { once: true });
        if (slide) slide.addEventListener('cancel', hardDone, { once: true });
        if (fade) fade.addEventListener('cancel', hardDone, { once: true });
        if (!slide || !fade) softDone();
      } catch (e) { hardDone(); }
      // 安全网：位移 340ms + 错峰最长 160ms，再留 650ms 余量。
      if (!settled) timer = setTimeout(hardDone, delay + 650);
    }
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      if (!card) continue;
      // 自愈：老版本留下的"永久透明"卡（__qaEntered 已置位、动画 finish 没到，
      // style.opacity 仍是 '0'）——重新渲染命中这里时强制清掉内联，直接可见。
      if (card.__qaEntered && card.style.opacity === '0') {
        card.style.opacity = '';
        card.style.transform = '';
      }
      if (card.__qaEntered) continue;
      if (animated >= 12) break;
      var rect = null;
      try { rect = card.getBoundingClientRect(); } catch (e) { rect = null; }
      // display:none / 未布局的卡 rect 全 0，不能当视口内压成透明。
      if (!rect || (!rect.width && !rect.height)) continue;
      if (rect.bottom < -40 || rect.top > vh + 40) continue;
      var delay = Math.min(animated * 20, 160);
      animated += 1;
      startOne(card, delay);
    }
  }

  function renderSetupPane() {
    var box = $('#bp-setup-scroll');
    if (!box) return;
    // r95：左栏点了「技能 / 插件」→ 右栏借这块滚动区渲染本机列表。
    // 渲染复用「下载 → 技能 / 插件」那一套（renderModulePage），compact 模式：
    //   只出「标题 + 计数 + 状态筛选 + 卡片」，不出「去市场 / ＋添加 / 刷新」——
    //   那几颗钮带全局唯一 id，而 #view-skills / #view-plugins 一直挂在 DOM 里，
    //   再来一份同 id 的 DOM 会让 $() 只认先出现的那一个，另一份变成哑按钮。
    if (setupView !== 'chat') {
      box.dataset.setupKey = '';   // 从扩展页切回会话时，右栏从顶部开始
      setSetupCrumb(setupView);
      // 人设走另一套渲染：数据源是 /api/persona-templates，不是 /api/skills，
      // 而且它没有 renderModulePage 那套卡片（人设是单选、不是开关型模块）。
      // 复用 19-personas.js 的 loadPersonasPage，传 box 指到右栏、compact 去掉尾注。
      if (setupView === 'persona') {
        if (typeof loadPersonasPage === 'function') {
          // 数据回来后左栏那一条的计数（N 个 · 1 使用中）也要跟着更新
          Promise.resolve(loadPersonasPage({ box: box, compact: true }))
            .then(function () { if (setupView === 'persona') renderSetupNav(); })
            .catch(function () { /* 失败时右栏自己会显示错误态 */ });
        } else {
          box.innerHTML = '<div class="su-empty-lg">人设列表加载失败：loadPersonasPage 不可用。</div>';
        }
        return;
      }
      if (typeof renderModulePage === 'function') renderModulePage(setupView, box, { compact: true });
      else box.innerHTML = '<div class="su-empty-lg">本地管理页加载失败：renderModulePage 不可用。</div>';
      refreshSetupExt(setupView);
      return;
    }
    setSetupCrumb('');
    var key = setupChat;
    if (!key) {
      box.innerHTML = '<div class="su-empty-lg">← 左侧选一个会话，这里显示它的专属设置</div>';
      return;
    }
    var c = cfgNow();
    var k = splitKey(key);
    var isGroup = k.kind === 'group';
    var inAllow = !!allowMapOf()[key];   // r60：归一化比对（裸号白名单 vs 带前缀 chatKey）

    // 2026-11-29 BUGHUNT-Z5 F1（P2）：开关此前只反映"在不在白名单"，与后端
    // isChatAllowed 的真实判定（deny + allowAllWhenEmpty）不一致 —— 出现"显示未勾选
    // 却全在回话""勾上一个把其它所有群静默踢出""deny 命中却仍显示已勾选"。
    // 这里按后端口径算出**实际是否参与**，单独显示，开关仍只表示白名单成员态。
    var allowArr = ((c.allow || {})[isGroup ? 'groups' : 'private'] || []).map(bareIdOf);
    var denyArr = ((c.deny || {})[isGroup ? 'groups' : 'private'] || []).map(bareIdOf);
    var isDenied = denyArr.indexOf(String(k.id)) >= 0;
    var allowAll = c.allowAllWhenEmpty === true;
    var effective = !isDenied && (allowArr.length > 0 ? inAllow : allowAll);
    var effWhy = isDenied ? '（在拒绝名单中）'
      : (allowArr.length > 0
        ? (inAllow ? '' : '（不在白名单内，其它会话有名单时不参与）')
        : (allowAll ? '（白名单为空，已按"允许所有会话"放行）' : '（白名单为空且未开启"允许所有会话"）'));

    // ① 白名单
    var allowCard =
      '<section class="su-card">' +
      '<h3>参与白名单</h3>' +
      '<div class="checkbox-row"><input type="checkbox" class="sw" id="su-allow"' + (inAllow ? ' checked' : '') + ' />' +
      '<label for="su-allow">把这个会话加入白名单</label></div>' +
      '<div class="hint" id="su-allow-effective" data-eff="' + (effective ? '1' : '0') + '">当前实际状态：<b>' +
      (effective ? '会参与' : '不会参与') + '</b>' + effWhy + '</div>' +
      '<div class="hint">白名单一旦有会话，其它未加入的会话就不再自动参与（即使"允许所有会话"开着）。该总开关在「设置 → 聊天与权限」。</div>' +
      '</section>';

    // ② 人设覆盖
    var pc = personaConfOf(key);
    var own = hasPersonaOwn(key);
    var LBL = { low: '安静型', medium: '普通群友', high: '活跃型' };
    var gPart = (c.persona || {}).participation || 'medium';
    var partNow = pc.participation
      ? escH(LBL[pc.participation] || pc.participation) + ' <span class="su-tag">本会话单独</span>'
      : escH(LBL[gPart] || gPart) + ' <span class="su-tag su-tag-off">跟随全局</span>';
    var roleNow = pc.roleText
      ? escH(String(pc.roleText).slice(0, 60)) + (String(pc.roleText).length > 60 ? '…' : '')
      : '<span class="su-none">跟随全局人设</span>';
    var extras = [];
    if (pc.customRules) extras.push('附加规则');
    if (pc.systemPromptOverride) extras.push('系统提示覆盖');
    var personaCard =
      '<section class="su-card">' +
      '<h3>人设覆盖</h3>' +
      (own ? '<div class="hint" style="margin-bottom:8px">本会话已单独设置人设（左栏那颗圆点就是它）。</div>'
           : '<div class="hint" style="margin-bottom:8px">本会话没有独立人设，当前跟随全局。</div>') +
      '<div class="su-kv"><span class="su-k">参与度</span><span class="su-v">' + partNow + '</span></div>' +
      '<div class="su-kv"><span class="su-k">角色设定</span><span class="su-v">' + roleNow + '</span></div>' +
      (extras.length ? '<div class="su-kv"><span class="su-k">另含</span><span class="su-v">' + escH(extras.join(' / ')) + '</span></div>' : '') +
      '<div class="su-acts">' +
      '<button class="btn btn-small" id="su-persona-edit">✎ 编辑本会话人设</button>' +
      (own ? '<button class="btn btn-small" id="su-persona-clear">清除独立人设（回到跟随全局）</button>' : '') +
      '</div></section>';

    // ③ 响应档位（仅群聊；私聊永远跟随全局，后端 storeConfigForChat 里写死了）
    //    r35 起只做「看状态 + 就地入口」：编辑（拖档位 / 峰谷 / 清除单独设置）
    //    统一收进「活跃设置」弹窗 —— 原先这里的下拉框与弹窗滑条改的是同一份
    //    groupSliderPos[群号]，两套控件两种交互，正是用户指出的重复。
    var eff = effectiveTierOf(key);
    var tierCard = '';
    if (isGroup) {
      var tagNow = eff.own
        ? ' <span class="su-tag">本群单独</span>'
        : ' <span class="su-tag su-tag-off">跟随全局</span>';
      var modeHint = eff.unified
        ? '现在是「统一档位」模式：全部群聊共用一个档位。要改成按群单独拖（含峰谷 / 指令禁言），打开下面的「活跃设置」。'
        : (eff.peakOn
          ? '⚠️ 峰谷切换开着：本群档位按「高峰 / 低谷」两个点走 —— 拖动与两点都在下面的「活跃设置」里调。'
          : '要单独拖动本群档位（或清除单独设置），用下面的「活跃设置」。');
      tierCard =
        '<section class="su-card">' +
        '<h3>响应档位</h3>' +
        '<div class="su-kv"><span class="su-k">当前生效</span><span class="su-v">' +
        eff.tier + ' 档 · ' + escH(TIER_TEXT[eff.tier] || '') + tagNow +
        '</span></div>' +
        '<div class="hint">' + modeHint + '</div>' +
        '<div class="su-acts"><button class="btn btn-small" id="su-active-config">⚡ 活跃设置（档位 / 峰谷 / 全部群）</button></div>' +
        '</section>';
    }

    // ④ 指令禁言（仅群聊）
    var mut = muteStateOf(key);
    var muteCard = '';
    if (isGroup && mut.applicable) {
      var mTxt, mCls;
      if (mut.muted && mut.manual) { mTxt = '已禁言 —— 直到手动解除'; mCls = 'su-tag'; }
      else if (mut.muted) {
        var mins = Math.max(1, Math.round((mut.until - Date.now()) / 60000));
        mTxt = '已禁言 —— 约 ' + mins + ' 分钟后自动解除'; mCls = 'su-tag';
      } else { mTxt = '未禁言'; mCls = 'su-tag-off'; }
      muteCard =
        '<section class="su-card">' +
        '<h3>指令禁言</h3>' +
        '<div class="su-kv"><span class="su-k">状态</span><span class="su-v">' + escH(mTxt) +
        ' <span class="su-tag ' + mCls + '">' + (mut.muted ? '生效中' : '正常') + '</span></span></div>' +
        '<div class="hint">群成员发指令（默认 <code>/安静</code>）可临时把本群压到 1 档仅艾特。' +
        '指令与时长在「活跃设置」弹窗里改（上面响应档位卡的 ⚡ 按钮）。</div>' +
        (mut.muted ? '<div class="su-acts"><button class="btn btn-small" id="su-mute-clear">解除本群禁言</button></div>' : '') +
        '</section>';
    }

    // ⑤ 群成员屏蔽名单（仅群聊）
    var blockCard = '';
    if (isGroup) {
      var n = blockedCountOf(key);
      blockCard =
        '<section class="su-card">' +
        '<h3>群成员屏蔽名单</h3>' +
        '<div class="su-kv"><span class="su-k">已屏蔽</span><span class="su-v">' +
        n + ' 人' + (n ? '' : ' <span class="su-tag su-tag-off">名单为空</span>') + '</span></div>' +
        '<div class="hint">被屏蔽成员的消息不存档、不触发回复、不进提示词背景。名单按群单独保存。</div>' +
        '<div class="su-acts"><button class="btn btn-small" id="su-blocklist">管理屏蔽名单</button></div>' +
        '</section>';
    }

    var head =
      '<div class="su-head">' +
      '<div class="su-name" title="' + escH(chatLabel(key)) + '">' + escH(chatLabel(key)) + '</div>' +
      '<div class="su-meta">' + escH(key) + ' · ' + (isGroup ? '群聊' : '私聊') +
      ' · ' + (inAllow ? '在白名单' : '未加白名单') + '</div>' +
      '</div>';

    // 2026-11-23 修（P2）：chat-update 每条消息都会触发重画，旧实现直接 innerHTML
    // 把用户的滚动位置和焦点冲掉，正在拨的开关会被画回旧值。重画前存、重画后还原。
    // 2026-12-09 晚：只在**同一个会话**重画时保留滚动位置；切到别的会话仍从顶部
    // 开始，否则新会话会莫名其妙停在上一份设置的中间。
    const prevTop = (box.dataset.setupKey === key) ? box.scrollTop : 0;
    const activeEl = document.activeElement;
    const activeId = activeEl && box.contains(activeEl) ? String(activeEl.id || '') : '';
    box.innerHTML = head + allowCard + personaCard + tierCard + muteCard + blockCard;
    box.scrollTop = prevTop;
    box.dataset.setupKey = key;
    if (activeId) {
      const again = document.getElementById(activeId);
      try { again?.focus({ preventScroll: true }); } catch { /* 旧环境 */ }
    }
    // 2026-11-25 修复 #26：在途 su-allow 按用户刚点的目标值校正 checked，
    // 不被旧 state.config 画回去（成功回包会清掉 pending，正常重画不受影响）。
    if (suAllowPending.has(key)) {
      var allowInput = box.querySelector('#su-allow');
      if (allowInput) allowInput.checked = suAllowPending.get(key).value;
    }
  }

  /* ── 会话设置：事件委托（绑在长期容器上，内容随 innerHTML 重建不丢）── */
  var suPane = $('#bp-setup-scroll');
  var suLeft = $('#bp-setup-left');
  suLeft && suLeft.addEventListener('click', function (e) {
    if (e.target.closest && e.target.closest('#bp-add-chat')) {
      openAddChatModal();
      return;
    }
    // R131：搜索框的清空钮（×）
    if (e.target.closest && e.target.closest('#bp-q-clear')) {
      var qi = $('#bp-q');
      if (qi) { qi.value = ''; qi.focus(); }
      setupQ = ''; setupQRaw = '';
      var qc = $('#bp-q-clear');
      if (qc) qc.dataset.show = '0';
      applySetupFilter();
      return;
    }
    // r95：「技能 / 插件」两条 —— 点开 = 右栏换成那一类的本机列表；
    // 再点一次同一条（或改点任一会话）退回按会话的设置。
    var ex = e.target.closest && e.target.closest('[data-setup-ext]');
    if (ex) {
      var want = ex.dataset.setupExt;
      setupView = (setupView === want) ? 'chat' : want;
      // 同上：切扩展入口只移动选中态，不重建左栏（避免滚动跳顶 / 级联重播）。
      syncSetupNavSelection();
      renderSetupPane();
      animateSetupPane();
      return;
    }
    var b = e.target.closest && e.target.closest('[data-setup-chat]');
    if (b) {
      setupChat = b.dataset.setupChat;
      setupView = 'chat';
      // 2026-12-09 晚：点会话只换右栏内容 + 移动左栏选中态，**不再重建整条左栏**。
      // 重建 left.innerHTML 会把左栏 scrollTop 归零（会话多时列表直接跳回顶部），
      // 在打开后的 800ms 入场窗口内还会把级联动画从头再播一遍（闪烁）。
      syncSetupNavSelection();
      renderSetupPane();
      animateSetupPane();
    }
  });
  // R131：搜索输入 —— 只重画清单段（搜索框不重建，打字不丢焦点）
  suLeft && suLeft.addEventListener('input', function (e) {
    if (!e.target || e.target.id !== 'bp-q') return;
    setupQRaw = String(e.target.value || '');
    setupQ = setupQRaw.trim().toLowerCase();
    var qc2 = $('#bp-q-clear');
    if (qc2) qc2.dataset.show = setupQ ? '1' : '0';
    applySetupFilter();
  });
  // 2026-10-23 修复：会话行（setupChatRowHtml 里是 role="button" + tabindex="0"）此前
  //   只有 click 委托 —— 键盘能 Tab 到、按回车没反应，等于键盘用户进不去任何会话。
  //   焦点必须在行本身；直接 click() 复用上面那条委托的全部分支。
  suLeft && suLeft.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    var t = e.target;
    if (!t || !t.classList || !t.classList.contains('bp-row')) return;
    e.preventDefault();
    t.click();
  });
  // 头像加载失败 → 揭开首字兜底（捕获：error 不冒泡；容器长期存在，绑一次即可）
  suLeft && suLeft.addEventListener('error', function (e) {    var im = e.target;
    if (!im || im.tagName !== 'IMG' || !im.classList.contains('av-img')) return;
    var box = im.parentNode;
    var fb = box && box.querySelector('.av-fb');
    im.style.display = 'none';
    if (fb) fb.hidden = false;
  }, true);

  /* 2026-12-09 晚：打开「会话设置」时就预取群 / 好友列表，
     这样点 + 再切群聊 / 私聊时命中缓存、没有接口等待。TTL 2 分钟，
     过期后重新预取；失败静默，弹窗自己的加载会再试并显示错误。 */
  var addChatListCache = { group: null, private: null, at: 0, pending: false };
  var addChatPrefetchSeq = 0;
  // 时钟回拨安全：回拨后差值为负，不能把旧缓存永久当成“刚拉过”。
  function addChatCacheFresh() {
    if (!addChatListCache.at) return false;
    if (typeof window.__elapsedWithin === 'function') {
      return window.__elapsedWithin(addChatListCache.at, 120000);
    }
    var d = Date.now() - addChatListCache.at;
    return d >= 0 && d < 120000;
  }
  function prefetchAddChatLists() {
    var now = Date.now();
    if (addChatCacheFresh()) return;
    var gen = ++addChatPrefetchSeq;
    addChatListCache.at = now;
    addChatListCache.pending = true;
    var grab = function (isP) {
      var ep = isP ? '/api/onebot/friends' : '/api/onebot/groups';
      var key = isP ? 'friends' : 'groups';
      return api(ep, { timeoutMs: 10000 }).then(function (d) {
        return ((d && d[key]) || []).map(function (g) {
          return { id: String(g.id), name: String(g.name || g.id) };
        }).filter(function (g) { return /^\d+$/.test(g.id); });
      }).catch(function () { return null; });
    };
    var stamp = now;
    Promise.all([grab(false), grab(true)]).then(function (res) {
      // 更新的一次预取可能已经接管（上一个请求挂超过 2 分钟时）；
      // 旧请求不能把 pending 清掉，也不能写数据。
      if (addChatPrefetchSeq !== gen) return;
      addChatListCache.pending = false;
      // 预取期间弹窗可能已经拉了更新的一份并回写了缓存；这时旧的预取结果
      // 不能再把新数据盖回去。
      if (addChatListCache.at !== stamp) return;
      if (res[0]) addChatListCache.group = res[0];
      if (res[1]) addChatListCache.private = res[1];
    });
  }

  /* ── 「+ 添加会话」弹窗（r60；r62 加「拉取群聊」）─────────────────
     照「活跃设置」弹窗同款外壳（modelModalShell，遮罩层号 910 —— 现由
     style.css 0.5 段的 --z-model-modal-overlay 统一给值，盖过 #bigpage 的 60）：
     类型用两个并排按钮（群聊 / 私聊）+ 纯数字 ID，落白名单裸号。
     r62：调 GET /api/onebot/groups（私聊走 /api/onebot/friends）把机器人已加入的
     列表拉下来，选一个即回填 ID。2026-12-09 晚起改为**打开 / 切类型时自动拉取**，
     右侧按钮只作为「刷新」；机器人没连上时后端返 502，这里显示一行提示，
     手动填号照旧可用。
     保存 = POST /api/config {allow:{groups|private:{__replace__:[...]}}}
     （数组必须整体替换，deepMerge 对数组是覆盖不是拼接）。 */
  function openAddChatModal() {
    // 2026-11-28：+ 连点会叠出两个「添加会话」弹窗（各自有输入框和拉取状态），
    // 确定其中一个后另一个还压在上面。已有同款弹窗就直接返回。
    if (document.querySelector('.model-modal-overlay:not(.closing) #bp-add-id')) return;
    var overlay = modelModalShell({
      head: '添加会话',
      body:
        '<div class="field"><label>类型</label>' +
        '<div class="seg seg--full" id="bp-add-kind" role="group" aria-label="会话类型">' +
        '<button type="button" data-kind="group" class="on" aria-pressed="true">群聊</button>' +
        '<button type="button" data-kind="private" aria-pressed="false">私聊</button>' +
        '</div></div>' +
        '<div class="field"><label id="bp-add-id-label">群号</label>' +
        '<div class="bp-add-row">' +
        '<input type="text" id="bp-add-id" inputmode="numeric" placeholder="只填数字，如 123456789" />' +
        '<button class="btn btn-small" id="bp-add-pull" type="button" title="重新拉取列表">刷新</button>' +
        '</div></div>' +
        '<div id="bp-add-pick"></div>' +
        '<div class="hint">打开后会自动拉取机器人已加入的群 / 好友，也可以手动填号。' +
        '添加后自动加入白名单；多选时会选中第一个新会话。会话名称会在机器人收到该会话的消息后自动带出。</div>',
      foot:
        '<button class="btn" id="bp-add-cancel" type="button">取消</button>' +
        '<button class="btn btn-primary" id="bp-add-ok" type="button">添加</button>'
    });
    var kindGroup = overlay.querySelector('#bp-add-kind');
    var kindBtns = kindGroup.querySelectorAll('button[data-kind]');
    var addKind = 'group';   // 'group' | 'private'（两个按钮代替原来的下拉）
    var idLabel = overlay.querySelector('#bp-add-id-label');
    var idIn = overlay.querySelector('#bp-add-id');
    var pullBtn = overlay.querySelector('#bp-add-pull');
    var pickBox = overlay.querySelector('#bp-add-pick');
    var pullSeq = 0;   // 拉取请求序号：切类型 / 重新拉取时作废旧请求，避免旧结果盖新列表
    // 2026-12-09 晚：群 / 好友列表在弹窗打开期间缓存。打开时并行预取另一类，
    // 切类型命中缓存就同步渲染，不再等接口 300ms（用户反馈“切下面明显延迟”）。
    // 页面级预取超过 2 分钟就不再当作新鲜数据：群/好友可能已经变了，
    // 让弹窗自己重新拉，避免打开后看到旧列表。
    var cacheFresh = !addChatListCache.pending && addChatCacheFresh();
    var pickCache = {
      group: cacheFresh ? addChatListCache.group : null,
      private: cacheFresh ? addChatListCache.private : null
    };
    // 同一类型的刷新 / 预取可能并发：只让最后一次请求写缓存，避免旧响应
    // 在刷新之后又把 cache 盖回旧列表。
    var pickFetchSeq = { group: 0, private: 0 };
    // 卡片列表：点一行 = 选中/取消选中，可多选；已添加的行只展示、不可选。
    // 手动输入框仍用于单个号；「添加」会把选中的 + 手动填的一起加进去。
    function selectedIds() {
      return Array.from(pickBox.querySelectorAll('.bp-add-item.on'))
        .map(function (r) { return r.dataset.id; })
        .filter(Boolean);
    }
    function allowSetNow(field) {
      var out = {};
      (((cfgNow().allow || {})[field]) || []).map(bareIdOf).map(String).forEach(function (x) { out[x] = 1; });
      return out;
    }
    function updatePickCount() {
      var rows = pickBox.querySelectorAll('.bp-add-item');
      var total = rows.length;
      var added = pickBox.querySelectorAll('.bp-add-item.is-added').length;
      var sel = selectedIds();
      var n = sel.length;
      var manual = String(idIn.value || '').trim();
      // 2026-11-28 修（P2）：手动填的号如果已在白名单里，不能算进“添加 N 个” ——
      //   保存路径会把它过滤掉，旧计数会让按钮显示 3 个、实际只加 2 个。
      var fieldNow = isPrivate() ? 'private' : 'groups';
      var wlNow = allowSetNow(fieldNow);
      var extra = (/^\d{4,}$/.test(manual) && sel.indexOf(manual) < 0 && !wlNow[manual]) ? 1 : 0;
      var meta = pickBox.querySelector('#bp-add-pick-meta');
      if (meta) {
        meta.textContent = (total && added === total)
          ? '都在白名单里了'
          : (n ? ('共 ' + total + ' 个 · 已选 ' + n + ' 个') : ('共 ' + total + ' 个 · 点一行选中，可多选'));
      }
      var clear = pickBox.querySelector('#bp-add-clear');
      if (clear) clear.disabled = n === 0;
      if (okBtn) okBtn.textContent = (n + extra) ? ('添加 ' + (n + extra) + ' 个') : '添加';
    }
    function togglePickRow(row) {
      if (!row || row.dataset.added === '1') return;
      var on = !row.classList.contains('on');
      row.classList.toggle('on', on);
      row.setAttribute('aria-selected', on ? 'true' : 'false');
      updatePickCount();
    }
    function clearPickSelection() {
      pickBox.querySelectorAll('.bp-add-item.on').forEach(function (r) {
        r.classList.remove('on');
        r.setAttribute('aria-selected', 'false');
      });
      updatePickCount();
    }
    pickBox.addEventListener('click', function (e) {
      if (e.target.closest && e.target.closest('#bp-add-clear')) { clearPickSelection(); return; }
      togglePickRow(e.target.closest && e.target.closest('.bp-add-item'));
    });
    pickBox.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
      var row = e.target.closest && e.target.closest('.bp-add-item');
      if (!row) return;
      e.preventDefault();
      togglePickRow(row);
    });
    // 手动填号也计入「添加 N 个」；不清空多选
    idIn.addEventListener('input', updatePickCount);
    function isPrivate() { return addKind === 'private'; }
    function pullLabel() { return '刷新'; }
    function setAddChatKind(next) {
      addKind = next === 'private' ? 'private' : 'group';
      for (var i = 0; i < kindBtns.length; i++) {
        var b = kindBtns[i];
        var on = b.dataset.kind === addKind;
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      }
      pullSeq += 1;   // 作废还在路上的拉取结果
      idLabel.textContent = isPrivate() ? 'QQ 号' : '群号';
      idIn.placeholder = isPrivate() ? '只填数字，如 10001' : '只填数字，如 123456789';
      // 2026-12-09 晚：**不要在这里把列表清空**。清空会让 pick 区从 385px
      // 瞬间塌成一行提示、弹窗高度从 693px 掉到 329px，新列表回来再弹回去
      // —— 用户看到的就是切群聊 / 私聊时整块闪一下。现在保留旧列表占位，
      // 只把旧类型的选择态清掉；新数据回来直接整体替换（高度基本不变）。
      pickBox.querySelectorAll('.bp-add-item.on').forEach(function (r) {
        r.classList.remove('on');
        r.setAttribute('aria-selected', 'false');
      });
      idIn.value = '';   // 群号和 QQ 号不能串用，切类型就清空
      updatePickCount();
      qaBtnBusy(pullBtn, false);
      pullBtn.textContent = pullLabel();
      // 切类型后自动拉取新类型的列表（群 ↔ 好友），不用再点按钮。
      loadPickList();
    }
    kindGroup.addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('button[data-kind]');
      if (!b) return;
      var next = b.dataset.kind === 'private' ? 'private' : 'group';
      if (next === addKind) return;   // 点当前类型不重复清空输入
      setAddChatKind(next);
    });
    // 2026-12-09 晚：列表改成**打开弹窗 / 切类型时自动拉取**，用户不用先点一下。
    // 右侧按钮保留为「刷新群聊 / 刷新好友」，只在想重试或刷新时点。
    function loadPickList(force) {
      var isP = isPrivate();
      var type = isP ? 'private' : 'group';
      var preloaded = force ? null : pickCache[type];
      var seq = ++pullSeq;
      var fetchGen = ++pickFetchSeq[type];
      var ep = isP ? '/api/onebot/friends' : '/api/onebot/groups';
      var key = isP ? 'friends' : 'groups';
      var unit = isP ? '好友' : '群';
      var field = isP ? 'private' : 'groups';
      if (!preloaded) {
        // 2026-12-12（P2-8）：原来把文案换成「拉取中…」，数据回来再换回 pullLabel()。
        // 改走 01-base.css 的加载态契约（原文案 + spinner）；复位处仍显式重写
        // pullLabel()，不依赖 qaBtnBusy 记下的旧文案（切类型时它可能是上一类的）。
        qaBtnBusy(pullBtn, true);
        // 拉取期间旧列表仍占着高度（避免弹窗塌缩闪烁），但不能让用户点到
        // 上一类型的行 —— 先关掉命中与读屏，数据回来再恢复。
        pickBox.style.pointerEvents = 'none';
        pickBox.setAttribute('aria-busy', 'true');
        // 首次 / 切类型后列表是空的：给一行“正在拉取”，避免弹窗中间空一块。
        // 已有列表（点刷新）时保留旧行，等新数据回来再整体替换。
        if (!pickBox.children.length) {
          pickBox.innerHTML = '<div class="hint">正在拉取' + unit + '列表…</div>';
        }
      } else {
        // 命中预取缓存：直接换列表，不显示“拉取中…”，按钮保持「刷新」。
        qaBtnBusy(pullBtn, false); pullBtn.textContent = pullLabel();
        pickBox.style.pointerEvents = '';
        pickBox.removeAttribute('aria-busy');
      }
      (preloaded ? Promise.resolve(null) : api(ep, { timeoutMs: 10000 })).then(function (d) {
        var list = preloaded || ((d && d[key]) || []).map(function (g) {
          return { id: String(g.id), name: String(g.name || g.id) };
        }).filter(function (g) { return /^\d+$/.test(g.id); });
        if (!preloaded && pickFetchSeq[type] === fetchGen) {
          pickCache[type] = list;
          addChatListCache[type] = list;   // 回写页面级缓存，重开弹窗不再读旧列表
          addChatListCache.at = Date.now();
        }
        // 拉取期间切了类型 / 又点了拉取：结果仍可进缓存，但不能盖当前列表
        if (seq !== pullSeq || isPrivate() !== isP) return;
        if (!list.length) {
          pickBox.innerHTML = '<div class="hint" style="color:var(--orange)">没有拉到任何' + unit +
            '（机器人上报的' + unit + '列表是空的）。</div>';
          updatePickCount();
          return;
        }
        // 2026-11-28：原生 select 在下拉里只能看到“名字 · 号”，长群名被截成一条，
        // 群一多就要在系统下拉里滚，选起来很难受。改成和会话页同款的卡片行：
        // 头像 + 群名 + 群号 + “已添加”胶囊，列表自己滚动。
        var seen = {}, wl = [];
        (((cfgNow().allow || {})[field]) || []).map(bareIdOf).map(String).forEach(function (x) {
          if (!seen[x]) { seen[x] = 1; wl.push(x); }
        });
        var items = list.map(function (g) {
          return { id: g.id, name: g.name, has: wl.indexOf(g.id) >= 0 };
        });
        // 2026-11-28（P3）：重新拉取时保留已经勾选的行，旧实现会把多选直接清空。
        var keepSel = selectedIds();
        items.forEach(function (g) { g.pick = !g.has && keepSel.indexOf(g.id) >= 0; });
        items.sort(function (a, b) { return (a.has ? 1 : 0) - (b.has ? 1 : 0); });
        var rows = items.map(function (g) {
          var key = (isP ? 'private:' : 'group:') + g.id;
          var url = '';
          try {
            // 预览模式没有 /api/avatar 后端；私聊头像别去请求，免得 404 触发全局错误提示。
            var isPreview = (typeof state !== 'undefined' && state && state.preview);
            if (typeof qqAvatarUrl === 'function' && !(isP && isPreview)) url = qqAvatarUrl(key, 100);
          } catch { /* 头像只是装饰，生成失败就退回首字 */ }
          var fb = (typeof firstGrapheme === 'function') ? firstGrapheme(g.name, '?') : String(g.name || '?').slice(0, 1);
          var av = url
            ? '<span class="bp-av"><img class="av-img" src="' + escH(url) + '" alt="" loading="lazy" referrerpolicy="no-referrer" /><span class="av-fb" hidden>' + escH(fb) + '</span></span>'
            : '<span class="bp-av"><span class="av-l">' + escH(fb) + '</span></span>';
          return '<div class="bp-row bp-add-item' + (g.has ? ' is-added' : '') + (g.pick ? ' on' : '') + '"' +
            ' data-id="' + escH(g.id) + '" data-added="' + (g.has ? '1' : '0') + '"' +
            ' role="option" aria-selected="' + (g.pick ? 'true' : 'false') + '" aria-disabled="' + (g.has ? 'true' : 'false') + '"' +
            ' tabindex="' + (g.has ? '-1' : '0') + '"' + (g.has ? ' title="已在白名单里"' : '') + '>' +
            av +
            '<span class="bp-rl"><span class="bp-rt">' + escH(g.name) + '</span>' +
            '<span class="bp-ri">' + (isP ? 'QQ ' : '群号 ') + escH(g.id) + '</span></span>' +
            (g.has ? '<span class="cc-pill cc-gray">已添加</span>' : '<span class="bp-add-mark" aria-hidden="true">✓</span>') +
            '</div>';
        }).join('');
        pickBox.innerHTML =
          '<div class="bp-add-pick-head"><span>' + unit + '列表</span>' +
          '<span class="bp-add-pick-meta" id="bp-add-pick-meta"></span>' +
          '<button class="bp-add-clear" id="bp-add-clear" type="button" disabled>清空</button></div>' +
          '<div class="bp-add-pick-list" role="listbox" aria-multiselectable="true" aria-label="' + unit + '列表">' + rows + '</div>';
        updatePickCount();
        if (typeof bindArchiveAvatarFallback === 'function') {
          try { bindArchiveAvatarFallback(pickBox.querySelector('.bp-add-pick-list')); } catch { /* 装饰失败不影响选择 */ }
        }
        try { pickBox.scrollIntoView({ block: 'nearest' }); } catch { /* 旧 Chromium 不支持参数时忽略 */ }
      }).catch(function (err) {
        if (seq !== pullSeq || isPrivate() !== isP) return;
        var msg = (err && err.message) ? err.message : String(err);
        pickBox.innerHTML = '<div class="hint" style="color:var(--red)">拉取失败：' + escH(msg) +
          '<br />机器人可能没连上 OneBot（没上报' + unit + '列表）。手动填号一样能添加。</div>';
        updatePickCount();
      }).then(function () {
        if (seq !== pullSeq) return;
        qaBtnBusy(pullBtn, false); pullBtn.textContent = pullLabel();
        pickBox.style.pointerEvents = '';
        pickBox.removeAttribute('aria-busy');
      }).catch(function () { /* r108：兜底自检 unhandledRejection —— 按钮状态在 then 内已恢复 */ });
    }
    // 打开弹窗时顺手把另一类也拉下来；切 tab 命中缓存就即时显示。
    function prefetchPickList(isP) {
      var type = isP ? 'private' : 'group';
      if (pickCache[type]) return;
      var ep = isP ? '/api/onebot/friends' : '/api/onebot/groups';
      var key = isP ? 'friends' : 'groups';
      var gen = ++pickFetchSeq[type];
      api(ep, { timeoutMs: 10000 }).then(function (d) {
        if (pickFetchSeq[type] !== gen) return;
        var list = ((d && d[key]) || []).map(function (g) {
          return { id: String(g.id), name: String(g.name || g.id) };
        }).filter(function (g) { return /^\d+$/.test(g.id); });
        pickCache[type] = list;
        addChatListCache[type] = list;
        addChatListCache.at = Date.now();
      }).catch(function () { /* 切过去时再走正式加载并显示错误 */ });
    }
    pullBtn.addEventListener('click', function () { loadPickList(true); });
    overlay.querySelector('#bp-add-cancel').addEventListener('click', function () { closeModelModal(overlay); });
    var okBtn = overlay.querySelector('#bp-add-ok');
    okBtn.addEventListener('click', function () {
      var manual = String(idIn.value || '').trim();
      if (manual && !/^\d{4,}$/.test(manual)) {
        qaFieldError(idIn, '请输入正确的数字 ID（群号 / QQ 号，只填数字，至少 4 位）');
        return;
      }
      var kind = addKind;
      var field = kind === 'private' ? 'private' : 'groups';   // 白名单字段名（后端 allow.groups/private）
      // 手动填的 + 列表里勾选的，一起加；重复的只留一份
      var wanted = [];
      if (manual) wanted.push(manual);
      selectedIds().forEach(function (id) { if (wanted.indexOf(id) < 0) wanted.push(id); });
      if (!wanted.length) {
        suAlert('请先选一个' + (kind === 'private' ? '好友' : '群聊') + '，或手动填号');
        return;
      }
      // 2026-11-28 修（P2）：旧实现用点击瞬间的 cfgNow() 快照拼 __replace__ 整体覆盖，
      //   且不走 setAllowState 的串行队列。① state.config 未加载（接口失败）时 cur=[]
      //   会把服务器上原有白名单全删；② 与别处的白名单写入并发时后到者覆盖前者。
      //   改为：进同一条串行队列，轮到执行时才读最新配置。
      okBtn.disabled = true;
      // scan-ignore-next-line: unhandled-promise —— rejection 由下面的 job.catch 接住
      var job = suAllowChain.then(function () {
        return ensureAllowConfig().then(function (c) {
          var cur = [], seenA = {};
          (((c.allow || {})[field]) || []).map(bareIdOf).map(String).forEach(function (x) {
            if (!seenA[x]) { seenA[x] = 1; cur.push(x); }
          });
          var addThese = wanted.filter(function (id) { return cur.indexOf(id) < 0; });
          if (!addThese.length) return null;
          var patch = { allow: {} };
          patch.allow[field] = { __replace__: cur.concat(addThese) };
          return suSave(patch).then(function (r) {
            setupChat = kind + ':' + addThese[0];   // chatKey 前缀是 group/private，不是字段名 groups
            return r || true;
          });
        });
      });
      suAllowChain = job.catch(function () { /* 失败由下面的 job.catch 提示；队列必须继续 */ });
      job.then(function (saved) {
        if (!saved) {
          okBtn.disabled = false;
          suAlert('选中的' + (kind === 'private' ? 'QQ 号' : '群号') + '都已在列表里了');
          return;
        }
        closeModelModal(overlay);
        renderSetupNav();
        renderSetupPane();
      }).catch(function (err) {
        okBtn.disabled = false;
        suAlert('保存失败：' + (err && err.message ? err.message : err));
      });
    });
    idIn.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); okBtn.click(); } });
    // 打开即拉取，默认展示机器人已加入的群；用户不用先点「拉取」。
    loadPickList();
    // 同时预取另一类（好友），切「私聊」时不用等接口。
    prefetchPickList(true);
  }
  suPane && suPane.addEventListener('change', function (e) {
    var t = e.target;
    if (!t || !t.id) return;
    if (t.id === 'su-allow') {
      var on = t.checked;
      // Z5 F1：白名单从空变非空会让"允许所有会话"失效 —— 其它未加入的群会静默
      // 被排除。用户勾第一个群时明确提示一次，避免"我什么都没改，别的群不回话了"。
      try {
        var _c = cfgNow();
        var _kind2 = splitKey(setupChat).kind;
        var _arr = ((_c.allow || {})[_kind2 === 'group' ? 'groups' : 'private'] || []);
        if (on && _c.allowAllWhenEmpty === true && _arr.length === 0) {
          suAlert('注意：一旦有会话进入白名单，"允许所有会话"就不再对其它会话生效 —— 其它未加入的会话将不再自动参与。');
        }
      } catch { /* 提示失败不影响保存 */ }
      // 2026-11-25 修复 #26：记下在途目标值（带会话 key），期间 SSE 重画不再闪回旧值
      var pendingKey = setupChat;
      var mySeq = ++suAllowSeq;
      suAllowPending.set(pendingKey, { value: on, seq: mySeq });
      setAllowState(on, pendingKey).then(function () {
        // 只清自己那一次请求：若期间同会话又点了新的一次（seq 更大），不能把它的保护删掉
        var cur = suAllowPending.get(pendingKey);
        if (cur && cur.seq === mySeq) suAllowPending.delete(pendingKey);
        renderSetupNav(); renderSetupPane();
      })
        .catch(function (err) {
          var cur2 = suAllowPending.get(pendingKey);
          if (cur2 && cur2.seq === mySeq) suAllowPending.delete(pendingKey);
          t.checked = !on;
          suAlert('保存失败：' + (err && err.message ? err.message : err));
          // 在途期间可能已被重画过（t 已脱离 DOM），按后端真实 config 再画一次回到旧值
          renderSetupPane();
        });
    }
    // r35：#su-tier 下拉框已移除 —— 档位编辑统一走「活跃设置」弹窗（su-active-config）
  });
  suPane && suPane.addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !t.id) return;
    if (t.id === 'su-persona-edit') {
      // 复用全局页那套「会话人设」弹窗（自己 POST 落盘），不在这里重写一份保存逻辑
      try { if (typeof openPerChatPersonaModal === 'function') openPerChatPersonaModal(setupChat); }
      catch (err) { suAlert('打开人设弹窗失败：' + (err && err.message ? err.message : err)); }
    } else if (t.id === 'su-persona-clear') {
      clearPersonaOwn().then(function () { renderSetupNav(); renderSetupPane(); })
        .catch(function (err) { suAlert('清除失败：' + (err && err.message ? err.message : err)); });
    } else if (t.id === 'su-active-config') {
      // r35：带上当前群 —— 弹窗分群模式下直接聚焦它，不用再在群列表里点一次
      try {
        if (typeof openActiveConfigModal === 'function') {
          var fk = splitKey(setupChat);
          openActiveConfigModal({ focusGid: fk && fk.kind === 'group' ? fk.id : '' });
        }
      }
      catch (err) { suAlert('打开失败：' + (err && err.message ? err.message : err)); }
    } else if (t.id === 'su-mute-clear') {
      clearMute().then(function () { renderSetupPane(); })
        .catch(function (err) { suAlert('解除失败：' + (err && err.message ? err.message : err)); });
    } else if (t.id === 'su-blocklist') {
      try { if (typeof openBlocklistModal === 'function') openBlocklistModal(); }
      catch (err) { suAlert('打开失败：' + (err && err.message ? err.message : err)); }
    }
  });

  /* ── 会话设置的三个写操作（都用 __replace__ 整体替换，否则 deepMerge 删不掉旧键）── */
  // 2026-12-06：白名单是 __replace__ 整体覆盖，不能拿"配置没加载"的空 allow 当
  // 权威快照 —— 那会把服务器上其它群全删掉。缺 allow 时先现拉一次 /api/config。
  function allowConfigReady(c) {
    return !!(c && c.allow && typeof c.allow === 'object' && !Array.isArray(c.allow)
      && Array.isArray(c.allow.groups) && Array.isArray(c.allow.private));
  }
  function ensureAllowConfig() {
    var c = cfgNow();
    if (allowConfigReady(c)) return Promise.resolve(c);
    return api('/api/config').then(function (fresh) {
      if (!allowConfigReady(fresh)) {
        throw new Error('配置未加载完成，暂不能修改白名单；请刷新页面后重试');
      }
      try { if (typeof state !== 'undefined') state.config = fresh; } catch { /* 只读环境忽略 */ }
      return fresh;
    });
  }
  function setAllowState(on, chatKeyAtClick) {
    // 2026-11-25 修（P2 lost-update）：原实现在点击瞬间读 cfgNow() 算出整个
    // allow 数组再 __replace__ 整体覆盖。两会话切换、A 未回包时 B 基于旧 config
    // 提交 → 后到者覆盖前者：界面显示 A 已开、重进却变关。改为串行队列，每个
    // 操作轮到执行时才读**最新** state.config 重算，后一个基于前一个的结果，
    // 不再丢失。chatKey 用点击时的快照，不受执行时 setupChat 已变的影响。
    var k = splitKey(chatKeyAtClick || setupChat);
    // scan-ignore-next-line: unhandled-promise —— 这条链的 rejection 由下面同一 promise 的 job.catch 接住
    var job = suAllowChain.then(function () {
      var c = cfgNow();   // 执行时读最新配置（前一次 suSave 成功后已回写 state.config）
      return (allowConfigReady(c) ? Promise.resolve(c) : ensureAllowConfig()).then(function (c2) {
        // ensureAllowConfig 已保证 allow.groups / allow.private 是数组。
        var field = k.kind === 'private' ? 'private' : 'groups';
        // r60：读出来归一化成裸号（顺带清历史遗留的带前缀键），写回也落裸号 ——
        // 后端 allowed() 只认裸号，写入 group:xxx 等于没加白名单。
        var seenA = {}, arr = [];
        (((c2.allow || {})[field]) || []).map(bareIdOf).map(String).forEach(function (x) {
          if (!seenA[x]) { seenA[x] = 1; arr.push(x); }
        });
        arr = arr.filter(function (x) { return x !== String(k.id); });
        if (on) arr.push(String(k.id));
        var patch = { allow: {} };
        patch.allow[field] = { __replace__: arr };
        return suSave(patch);
      });
    });
    // 失败不阻塞队列里后续请求
    suAllowChain = job.catch(function () { /* 失败由 job 的调用方提示；队列必须继续 */ });
    return job;
  }
  // r35：setGroupTier() 已随档位下拉框一并移除 —— 档位写入由「活跃设置」弹窗
  // 的保存逻辑负责（09-community.js openActiveConfigModal 的 #ac-save）。
  function clearMute() {
    var c = cfgNow(), k = splitKey(setupChat);
    var next = {};
    Object.keys((c.commandMute || {}).active || {}).forEach(function (g) {
      if (g !== k.id) next[g] = c.commandMute.active[g];
    });
    return suSave({ commandMute: { active: { __replace__: next } } });
  }
  function clearPersonaOwn() {
    var c = cfgNow(), k = splitKey(setupChat);
    var next = {};
    Object.keys(c.personaByChat || {}).forEach(function (g) {
      if (g !== k.id && g !== setupChat) next[g] = c.personaByChat[g];
    });
    return suSave({ personaByChat: { __replace__: next } });
  }

  /** 2026-12-06：从「会话选择 / 会话设置」两颗小按钮进入全屏页时，先让按钮
   *  真正按下 100ms 再切页。旧实现 click 里直接 openBigPage：页面瞬间铺满，
   *  :active 的 scale(.97) 还没画出来就被盖住，用户感觉“点了没动画”。
   *  只延迟这一下，不改全屏页本身的开关逻辑；重复点击直接忽略。 */
  function openBigPageFromMini(btn, mode) {
    if (!btn) { openBigPage(mode); return; }
    if (btn.dataset.navOpening === '1') return;
    btn.dataset.navOpening = '1';
    btn.classList.add('is-nav-press');
    // 2026-12-06（用户反馈「点了卡顿一下才出现」）：原来硬等 100ms 才调
    //   openBigPage，超过了"点击即时响应"的感知阈值，观感就是点了没反应。
    //   现在只让按下态画一帧（rAF ≈16ms）就切页；按下态的移除延到入场动画
    //   （180ms）之后再收 —— 视觉上仍是「先按后换」，但页面立刻开始出现。
    var finish = function () {
      btn.classList.remove('is-nav-press');
      delete btn.dataset.navOpening;
    };
    var go = function () {
      openBigPage(mode);
      setTimeout(finish, 180);
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(go);
    else go();
  }

  function openBigPage(mode) {
    if (!bigpage) return;
    /* 2026-11-16 审查修复（问题3）：金句勾选模式与全屏页**互斥**。
       全屏页（z-index:60）压在主顶栏之上，而勾选模式下唯一能提交的
       #quote-confirm-btn 就在顶栏里 —— 两条流程一叠加，用户勾完金句既点不到、
       也 Tab 不到确认按钮，只能自己想到"先去关掉那个全屏页"。
       从根上不让它们同时存在：勾选模式期间禁止打开全屏页，并明确告诉用户退路。 */
    try {
      if (typeof state !== 'undefined' && state.quoteMode) {
        if (typeof showNoticeModal === 'function') {
          showNoticeModal('金句勾选进行中',
            '现在正在勾选要上传的金句，无法打开会话选择 / 会话设置页。\n\n'
            + '请先点顶栏右侧的「取消」退出勾选（或先点「确认金句」把已勾选的传上去），再打开这一页。');
        }
        return;
      }
    } catch (e) { /* 状态不可读时不阻塞正常打开 */ }
    bpMode = mode === 'setup' ? 'setup' : 'chat';
    bigpage.hidden = false;
    // 2026-10-23 修复（回归）：这里原先是 remove/add `bp-in` 类做淡入 —— 但 `.bp-in`
    // 是批量价格弹窗的输入框类（见 04-usage.css 的 `.bp-in { width: 74px; padding: 4px 6px }`），
    // 类名撞车后全屏页被压成 **74px 宽**（用户截图：点「会话选择」只剩左栏一条，
    // 右侧露出会话首页的更新报告）。
    // 2026-12-09 晚：**不再给整页 .bp-body 播 6px 上浮**。
    //   用户实测反馈：点「会话设置」整页会先往下 6px、再往上跳一下，看起来像
    //   布局跳动/闪烁；再叠加右栏数据面板的入场更明显。全屏页现在直接出现，
    //   标题条与内容同帧就位；不碰 class，也不触发 15-chat-chrome 的
    //   class MutationObserver。
    bigpage.classList.remove('bp-in');
    bigpage.classList.toggle('mode-chat', bpMode === 'chat');
    bigpage.classList.toggle('mode-setup', bpMode === 'setup');
    var chat = $('#bp-mode-chat'), setup = $('#bp-mode-setup');
    if (chat) chat.hidden = bpMode !== 'chat';
    if (setup) setup.hidden = bpMode !== 'setup';

    if (bpMode === 'chat') {
      $('#bp-title') && ($('#bp-title').textContent = '会话选择');
      $('#bp-crumb') && ($('#bp-crumb').textContent = '左栏选会话 · 右栏看完整过程');
      // 15-chat-chrome 负责把标题改成当前子页（会话/存档/记忆）；14 先给一个兜底文案。
      try { window.__ccSyncBigpageHead?.(); } catch { /* 15 未加载时忽略 */ }
    } else {
      $('#bp-title') && ($('#bp-title').textContent = '会话设置');
      setSetupCrumb('');
      // r95：每次打开这一页都回到「按会话」—— 上次停在「技能」不留着，
      //      这一页的默认身份仍是"这个会话的设置"。
      setupView = 'chat';
      // ⚠️ r33 起**不再借用** #settings-form：这一页有自己的按会话内容（renderSetupPane），
      //     #settings-form 留在 #view-settings 原地，导航栏「设置」页随时可用、两页互不干扰。
      //     首选会话：上次选过的沿用，否则白名单第一个（都由左栏列表里切换）。
      var list = setupChatList();
      var keys = list.map(function (x) { return x.key; });
      if (keys.indexOf(setupChat) < 0) setupChat = keys[0] || '';
      setupNavEnterAt = performance.now();
      renderSetupNav();
      renderSetupPane();
      // 预取群 / 好友列表，点「+ 添加会话」后切类型不用等接口。
      try { prefetchAddChatLists(); } catch (e) { /* 预取失败不影响页面 */ }
    }
  }

  function closeBigPage(cb) {
    if (!bigpage) { if (typeof cb === 'function') cb(); return; }
    if (!bigpage.hidden) {
      bigpage.hidden = true;
      bigpage.classList.remove('mode-chat', 'mode-setup', 'qa-bp-closing');
      bpMode = '';
      // 2026-12-09 晚：返回时也不再让主界面从 6px 上方“掉下来再上浮”。
      // 用户反馈的“莫名其妙的上跳”在打开和返回两个方向都会出现；全屏页与
      // 主界面现在都是直接切换，位移交给各页自己的列表动画，不再动整页。
    }
    if (typeof cb === 'function') cb();
  }

  /* r95：关掉全屏页 → 切到指定的一级页。**两步之间必须隔一拍。**
     15-chat-chrome.js 的 sync() 挂在 #bigpage 的 hidden / class 变化上（MutationObserver），
     它会在微任务里把 tab 还原成"打开全屏页之前那一页"（那个文件里的 bpPrevSub）。
     同一 tick 里紧跟的 switchTab 会被它当场顶掉 —— 实测（r95）：
       ·「打开完整设置页」点完停在会话首页，设置页根本没进去；
       · 新加的「打开完整管理页」同理。
     放进 setTimeout（宏任务，永远排在 MutationObserver 的微任务之后）就落到它后面，
     落点才是我们要的那一页。 */
  function closeBigPageThen(tab) {
    closeBigPage();
    setTimeout(function () {
      try { if (typeof switchTab === 'function') switchTab(tab); } catch (e) { /* 忽略 */ }
    }, 0);
  }
  // 06-settings-render.js 的「打开完整管理页」要走同一条路径（跨文件的私有函数只能这么给）
  window.closeBigPageThen = closeBigPageThen;
  /* 2026-11-16：10-feedback.js 的「进入金句勾选模式」需要在进入前把全屏页收掉
     （勾选模式与全屏页互斥，理由见 openBigPage 顶部的守卫）。closeBigPage 在本
     IIFE 里是私有的，只能挂到 window 上给那一条路径用；调用方都已做类型判断。 */
  window.closeBigPage = closeBigPage;

  /* 2026-10-23 修复：给 02-sse-sessions.js 的 chat-update 一个刷新「会话设置」右栏的入口。
     群内发 /安静 改的是禁言态，右栏卡片不重绘就会一直显示「未禁言」——
     用户以为指令没生效（02:90-93 的注释就是为这件事写的，但那段判断引用的是
     setupChat / renderSetupPane，两者都是本 IIFE 私有的，typeof 恒为 undefined，
     所以从来没有真的执行过）。

     内部自己判「当前是不是会话设置模式、有没有选中会话」，不在该状态时是空操作，
     调用方不需要知道这些细节。 */
  window.refreshSetupPane = function () {
    try {
      if (!bigpage || bigpage.hidden) return;
      if (!bigpage.classList.contains('mode-setup')) return;
      if (setupView !== 'chat' || !setupChat) return;
      renderSetupPane();
    } catch (e) { /* 右栏渲染失败不该拖累 SSE 回调 */ }
  };

  bigpage && $('#bp-back') && $('#bp-back').addEventListener('click', closeBigPage);
  bpWindowBtns();
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && bigpage && !bigpage.hidden) {
      // ⚠️ 2026-11-20 修（P2）：Esc 在输入框里是"取消输入 / 清空搜索"，
      //    旧实现不区分焦点位置 —— 在左栏搜索框里按 Esc 会直接把整个全屏页关掉，
      //    输入的内容也一起丢了。搜索框里就地清空；其它可编辑控件里直接让路。
      var t = e.target;
      if (t && t.id === 'cc-q' && typeof t.value === 'string') {
        t.value = '';
        try { t.dispatchEvent(new Event('input', { bubbles: true })); } catch (e2) { /* 忽略 */ }
        e.preventDefault();
        return;
      }
      if (t && t.id === 'bp-q' && typeof t.value === 'string') {
        t.value = '';
        try { t.dispatchEvent(new Event('input', { bubbles: true })); } catch (e2) { /* 忽略 */ }
        e.preventDefault();
        return;
      }
      // 只有真正会抢 Esc 的才让路：下拉（SELECT）、输入法组字中、以及
      // contenteditable。INPUT/TEXTAREA 里的 Esc 仍应关闭全屏页 —— 这两个页面的
      // 文本字段都是即时保存的，旧版行为就是关页（2026-11-20 复审 P2）。
      if (t && (t.tagName === 'SELECT' || e.isComposing || t.isContentEditable)) return;
      // 设置页里 Esc 有别的用途（收起下拉等），只在没有别的处理器消费时关页。
      if (e.defaultPrevented) return;
      closeBigPage();
    }
  });
  bigpage && bigpage.addEventListener('click', function (e) {
    // ⚠️ 会话设置页的按会话交互（选会话 / 各块按钮）由 suPane / suLeft 上的
    //    委托处理，这里只管「打开完整设置页」这一条跨页跳转。
    if (e.target.closest && e.target.closest('[data-setup-all]')) {
      // r95：原先是 closeBigPage() + switchTab('settings') 同一 tick 连做 ——
      //      15-chat-chrome.js 的 sync() 随后把 tab 还原回"打开前那一页"，
      //      设置页根本进不去（实测停在会话首页）。改走隔一拍的版本。
      closeBigPageThen('settings');
    }
  });

  /* ══════════ 左栏交互 ══════════ */
  // 「开始对话」：r51 —— 机器人未运行时，这个按钮是 PCL 隐喻里的「启动游戏」：
  // 拉起机器人用的 QQ（协议端由用户自己装、自己启动，2026-10-23 起不再托管），
  // 进度写在副标题上，而不是直接跳会话界面。已连接时才保持旧行为（进全屏会话页并选中第一个）。
  // 启动节奏与设置页 quick-start-btn 保持一致。
  $('#launch-btn') && $('#launch-btn').addEventListener('click', async function () {
    var btn = this;
    if (btn.dataset.starting === '1') return;   // 启动中防重复点击
    // 2026-11-19 修（第二轮 P2）：锁必须在任何 await 之前置位。原来到「确认要启动」
    // 那步才上锁 —— 第一次点击停在 /api/status 的 await 上时锁还没挂上，快速双击的
    // 第二次已通过检查 → 两条并行启动链（两次 launch + 两个 5 分钟等待循环互相
    // 覆盖副标题，finally 被提前执行删掉 starting 标记）。现在进入函数即上锁，
    // 所有早退分支（已连接进会话 / 没找到 QQ / 协议端未运行）都走 finally 解锁。
    btn.dataset.starting = '1';
    var sub = $('#launch-sub');
    var setSub = function (t) { if (sub) sub.textContent = t; };
    var enterChat = function () {
      openBigPage('chat');
      try {
        var list = $('#session-items');
        var first = list && list.querySelector('.session-item, [data-chat], [data-session]');
        var hasSel = list && list.querySelector('.active, .on, .sel');
        if (first && !hasSel && typeof first.click === 'function') first.click();
      } catch (e) { /* 选择失败就让用户自己在左栏点 */ }
    };

    try {
      delete btn.dataset.launchMsg;             // 清掉上一轮的粘性提示

      // 先看机器人是否已在线：在线 → 这就是「开始对话」，保持旧行为
      var st = null;
      try { st = await api('/api/status'); } catch (e) { /* 探不到下面再试一次 */ }
      if (!st) {
        // 一次状态读取失败（后端忙 / socket 抖动）不代表 QQ 没装：
        // 旧实现会直接说「没找到可用的 QQ」，把人引去重装。先重试一次。
        try { st = await api('/api/status'); } catch (e) { /* 仍失败 */ }
      }
      if (!st) {
        setSub('读取状态失败（后台没有应答）—— 稍等几秒再点一次；若一直这样，看 工具 → 连接');
        return;
      }
      if (st.onebot && st.onebot.connected) { enterChat(); return; }

      var qqReady = !!(st.qqPortable && st.qqPortable.ready);
      var qqRunning = !!(st && st.qqPortable && st.qqPortable.running);
      var protoUp = !!(st && st.protocol && st.protocol.portOpen);
      // r90：ready=false = 便携副本没装且本机也没检测到 QQ —— 旧的"去点一键安装"
      //   指引在这时候必然失败（没源可复制）。改成让人去装 QQ / 重新检测。
      // 2026-10-23：「连接与启动」分区已改名「连接 QQ」，指路文案跟着改口。
      if (!qqReady) { setSub('没找到可用的 QQ：先装一个新版 QQ（QQNT），然后到 设置 → 账号 → 连接 QQ 重试'); return; }

      btn.classList.add('is-starting');

      if (!qqRunning) {
        setSub('启动 QQ 中…（不会自动弹窗，稍候需登录）');
        var r1 = await api('/api/qq-portable/launch', { method: 'POST', body: '{}' });
        if (!r1 || (!r1.ok && !r1.alreadyRunning)) {
          throw new Error('QQ 启动失败' + (r1 && r1.error ? '：' + r1.error : ''));
        }
        await new Promise(function (r) { setTimeout(r, 3000); });
      }
      // 协议端不归我们启动：没在跑就直接说清楚，别让用户对着"等待"干等 5 分钟。
      if (!protoUp) {
        var st2 = null;
        try { st2 = await api('/api/status'); } catch (e) { /* 探不到按未运行处理 */ }
        protoUp = !!(st2 && st2.protocol && st2.protocol.portOpen);
      }
      if (!protoUp) {
        btn.dataset.launchMsg = 'QQ 已启动，但协议端没在运行 —— 到 工具 → 连接 页按指引启动 SnowLuma 或 NapCat';
        setSub(btn.dataset.launchMsg);
        return;
      }
      setSub('等待机器人上线…（首次登录要扫码，可能要一两分钟）');
      // ⚠️（2026-10-17）旧实现只等 **30 秒** 就报「连接超时」—— 而这 30 秒里用户
      //   很可能还没扫码登录（首次登录本来就要一两分钟）。小白看到"超时"就以为失败，
      //   回去再点一次，越点越乱。现在：最多等 5 分钟，每 ~16 秒把"在等什么、
      //   现在该做什么"写清楚。
      //   ⚠️ 与设置页 quick-start-btn 的等待节奏保持一致（两处是同一套启动链）。
      var WAIT_STEP = 2000;
      var WAIT_MAX = 5 * 60 * 1000;
      var connected = false;
      for (var waited = 0; waited < WAIT_MAX; waited += WAIT_STEP) {
        await new Promise(function (r) { setTimeout(r, WAIT_STEP); });
        var s2 = await api('/api/status').catch(function () { return null; });
        if (s2 && s2.onebot && s2.onebot.connected) { connected = true; break; }
        if (waited % 16000 < WAIT_STEP) {
          setSub(waited < 20000
            ? '等待机器人上线…（QQ 还没登录的话，把 QQ 窗口调出来扫码）'
            : '还在等机器人上线（已 ' + Math.round(waited / 1000) + ' 秒）—— 登录完成会自动连上，不用再点');
        }
      }
      if (connected) {
        // 粘性提示：refreshStatus 的重渲染会用 launchMsg 重建副标题（syncIdentity），
        // 否则「✓ 已连接」一闪就被会话名盖掉
        btn.dataset.launchMsg = '✓ 已连接，机器人运行中 —— 再点一次进入会话';
        setSub(btn.dataset.launchMsg);
        try { if (typeof refreshStatus === 'function') refreshStatus(); } catch (e) { /* ignore */ }
      } else {
        btn.dataset.launchMsg = '还没连上：多半是机器人 QQ 没登录 —— 登录后会自动连上；状态见 工具 → 连接';
        setSub(btn.dataset.launchMsg);
      }
    } catch (e) {
      setSub('启动失败：' + (e && e.message ? e.message : e));
    } finally {
      delete btn.dataset.starting;
      btn.classList.remove('is-starting');
    }
  });
  $('#view-btn') && $('#view-btn').addEventListener('click', function () { openBigPageFromMini(this, 'chat'); });
  $('#cfg-btn') && $('#cfg-btn').addEventListener('click', function () { openBigPageFromMini(this, 'setup'); });

  $('#avatar-refresh') && $('#avatar-refresh').addEventListener('click', function () {
    // 点刷新：图标转一圈作为“正在读状态”的即时反馈（只转 520ms，不常驻）。
    var ico = this.querySelector('svg');
    if (ico && !(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true)) {
      try {
        if (ico.__qaSpin) ico.__qaSpin.cancel();
        ico.__qaSpin = ico.animate(
          [{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }],
          { duration: 520, easing: 'cubic-bezier(.33, 1, .68, 1)' }
        );
        ico.__qaSpin.addEventListener('finish', function () {
          try { ico.__qaSpin.cancel(); } catch (e) { /* 已销毁 */ }
          ico.__qaSpin = null;
        }, { once: true });
      } catch (e) { /* WAAPI 不可用则保持静态 */ }
    }
    try { if (typeof refreshStatus === 'function') refreshStatus(); } catch (e) { /* ignore */ }
    syncIdentity();
  });

  // 二级导航点击（每次渲染后重新绑定 —— 内容是 innerHTML 重建的）
  sideNav && sideNav.addEventListener('click', function (e) {
    var el = e.target.closest && e.target.closest('[data-sub],[data-usage-dim]');
    if (!el) return;
    if (el.dataset.sub && typeof switchTab === 'function') {
      if (typeof state !== 'undefined' && state.tab === el.dataset.sub) return;
      // 子页切换只换内容，不播整页 4px 位移（否则右侧会像“跳一下”）。
      switchTab(el.dataset.sub, { animate: false });
      return;
    }
    if (el.dataset.usageDim) {
      // 「今日」下按天没内容：不作无声跳转，也不改用户的选择
      if (el.getAttribute('aria-disabled') === 'true') return;
      usageDim = el.dataset.usageDim;
      applyUsageDim();
      var ubox = $('#usage-page');
      if (ubox) ubox.scrollTop = 0;      // 换了块就回到顶部（原型切块也是从头上看）
      // 三张图的测量宽度取决于容器当时可不可见（隐藏的块 clientWidth = 0）→
      // 切完必须让 04 原地重画一次。走的还是它那套「折叠/换指标」用的重绘，不重新请求接口。
      var args = (typeof state !== 'undefined' && state.usageRenderArgs) || null;
      if (args) { try { updateUsagePage(args.stats, args.st, args.prices); } catch (err) { /* ignore */ } }
      // 2026-12-07：维度切换不再给整块 [data-block] 加淡入（大列表会看成闪一下）；
      // 左栏 .sn-ind 的滑动 + 图表自身的条形 / 折线动画已经够表达切换。
    }
  });

  // 一级导航：点一级 → 进它的默认二级页。
  $$('#tabs .nav-item').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var wasBig = !!(bigpage && !bigpage.hidden);
      if (wasBig) {
        // 关闭动画要 160ms，切页在同一拍发生；先标记跳过 15 号的 bpPrevSub 还原，
        // 否则动画结束时会把刚切过去的页顶回打开全屏页之前那页。
        try { window.__ccSuppressBpRestore = Date.now(); } catch (e) { /* 忽略 */ }
        closeBigPage();
      }
      var g = null;
      for (var i = 0; i < GROUPS.length; i++) if (GROUPS[i].key === btn.dataset.top) g = GROUPS[i];
      // 已经在这一页时不再重复走 loadSettings / loadUsageView / 重渲染：
      // 连续点当前页签原本会反复重拉数据、重播入场，是顶部栏“点了没变化但卡”的来源。
      if (g && !wasBig && typeof state !== 'undefined' && state.tab === g.home) return;
      if (g && typeof switchTab === 'function') switchTab(g.home);
    });
  });

  // 会话首页的提示条（可关，记住选择）
  var HINT_KEY = 'qa.stageHintClosed';
  (function () {
    var box = $('#stage-hint');
    if (!box) return;
    var closed = false;
    try { closed = localStorage.getItem(HINT_KEY) === '1'; } catch (e) { /* 隐私模式 */ }
    if (closed) box.hidden = true;
    $('#stage-hint-close') && $('#stage-hint-close').addEventListener('click', function () {
      try { localStorage.setItem(HINT_KEY, '1'); } catch (e) { /* ignore */ }
      var reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
      if (reduce || typeof box.animate !== 'function') { box.hidden = true; return; }
      // 先淡出再隐藏，避免提示条“啪”地消失（高度只有一行，动画很便宜）。
      // 2026-12-09：改走 qaAnimateOnce —— 140ms 内连点两次关闭钮时，旧的会先取消，
      // 不会出现两段淡出叠着跑、finish 回调触发两次。
      try {
        var out = qaAnimateOnce(
          box,
          [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-4px)' }],
          { duration: 140, easing: 'cubic-bezier(.22, 1, .36, 1)' }
        );
        if (!out) { box.hidden = true; return; }
        out.addEventListener('finish', function () { box.hidden = true; }, { once: true });
        setTimeout(function () { if (!box.hidden) box.hidden = true; }, 260);
      } catch (e) { box.hidden = true; }
    });
  })();

  /* ══════════ 会话首页的「更新报告」（r99-C）══════════
     用户诉求：「这个地方我希望可以放更新报告方便用户查看」。
     内容走**本地数据**（下面这个数组），不接线上更新检查 —— 离线也看得见，
     注意：这是打包进 JS 的常量，改完必须重新打包才生效，只刷新界面读到的还是旧内容。

     ⚠️ 要改内容只改 STAGE_CHANGELOG：**新的放最前面**，数组第 1 条会带「最新」标记。
        字段：version 版本号（建议与 resources/app/package.json 的 version 对齐）
              date    日期 YYYY-MM-DD
              items   这次改了什么，一条一行，写给用户看（别写内部术语）
        数组清空 → 整块不渲染，.stage-empty 回到原来的居中布局。
     ⚠️ 卡片由本段自己 insertBefore 进 .stage-empty，**不动 index.html**。

     r106：① 位置从「视觉中心」改到「页面底部」（CSS 那边 margin 由 auto 0 改成 auto 0 0）；
           ② 卡片右上角加 × —— 关掉后把**当前最新那一版的 version** 写进 localStorage
              （qa.stageReportClosed）；下次启动版本号对得上就整块不渲染。
              换了新版本（改 STAGE_CHANGELOG 第 1 条的 version）→ 对不上 → 自动再出现一次。
              所以「按版本记住」的维护约定是：**要重新推给所有人，必须把 version 改成新号**；
              只改 items 而不动 version，已经关掉过的用户不会再看到。
              version 与 date 都为空的条目退化成「只在本次会话内关闭」，不写盘。

     r108：用户「更新报告的内容也更新一下」—— 0.4.7 这一版前后做了 30 多轮（R76~R108），
           而原 items 只覆盖到 R95~R100 那一段，明显过时（例：完全没有 R102 插件入口、
           R106 卡片可关闭、R107 设置页切换动画）。本轮把**整版**面向用户的改动汇总
           重写成下面 8 条：稳定性 / 全 App 动效 / 各界面左栏统一 / 插件入口 / 滚动性能 /
           输入框焦点 / 设置页切换动画 / 这张卡片自身。口径一律「用户能感知到什么」，
           不写内部术语（不写「左栏左右留白对齐」这类实现说法）。
           ⚠️ r108 只改了 items、version 没动；**0.4.8 发布时（r109）version 已顶到新号 0.4.8、
              date 同步刷新** —— 已经点过 × 的 0.4.7 用户会重新看到这版内容。 */
  var REPORT_KEY = 'qa.stageReportClosed';
  /* r109（2026-10-17）：本版所有改动 —— 含半夜从「洛版修复版」移植进来的那批、
     用量页崩溃、SnowLuma 注入链路五项、崩溃/卡死加固、记忆索引瘦身、默认开关固化 ——
     **统一归到 0.4.8.5，不另起新版本号**（用户明确要求"别乱升"）。
     原 0.4.8.6 条目已并入 0.4.8.5 的 items，date 同步改成 2026-10-17。
     ⚠️ 副作用（知情即可）：version 是「重新推给已关闭用户」的唯一开关，不升号 =
     点过 × 且存的正是 0.4.8.5 的人不会再看到。本机实测存的关闭标记是 0.4.7 → 不受影响。

     r133（2026-10-18）：0.4.8.6 **正式启用**（用户这次明确要求升到 0.4.8.6）。
     上一版被并进 0.4.8.5 的那批内容仍留在 0.4.8.5 条目里不动，不重复搬。
     本条只放 2026-10-18 当天的改动：使用引导（OOBE）、错误本地化真正接上、
     Ctrl+V 一族、模型管理时序、默认人设重写、系统提示瘦身、就绪圆点缩写、
     市场装扩展警告、以及悬停出两个提示窗口的修复。
     ⚠️ 升号后，点过 × 且存的正是 0.4.8.5 的用户会**重新看到一次**这版报告 —— 符合预期。

     r134（2026-10-19）：**不升版本号，把当天全部改动并入 0.4.8.6 的 items**（用户要求
     「把今天所有的更新都写到 0.4.8.6 的更新报告里」）。当天做了：API 协议下拉
     （openai / responses / anthropic / google / mistral）、全局 LLM 代理、
     用量按插件归因、扩展安装预检与三档回执、扩展卡片熔断/调用性/警告徽章
     + 自动适配、就绪度体检卡复活、启动 24 分钟硬预算、横幅直达按钮、SnowLuma 刷新保交互态、
     工具集粘滞窗、表情收藏链路修复、多人同时 @ 漏回。date 同步改成 2026-10-19。
     ⚠️ version 仍是 0.4.8.6：点过 × 且存的正是 0.4.8.6 的用户不会重新看到本次追加。

     r135（2026-10-19 下午）：补当天后半天三项（提示词缓存结构优化 / 调用明细补账本 /
     四个统计维度版式统一），并合并重复条目 5 组（收藏与短名两条 → 1、提供商添加后两条 → 1、
     使用引导两条 → 1、界面小瑕疵两条 → 1、更新报告自身两条 → 1）；「多人同时 @」那条
     并入「被 @ 未发言时不能提前结束」的保险。版本号仍 0.4.8.6。

     r141（2026-10-20）：0.4.8.7 **正式启用** —— 用户要求「把今天所有的改动都放在更新报告上，
     版本为 0.4.8.7」。原打算另起的 0.4.8.8（小窗贴边收起 / 背景不透明度 / 卡片内菜单）
     已整段并入本条，package.json 的 version 同步为 0.4.8.7。
     本条覆盖 2026-10-20 当天全部 16 轮改动：注入链路两轮专项审查、界面状态机、
     新手自救卡、全站文案与入口校正、市场页可用性、SnowLuma 首屏三步化、
     「测试连通性」恒 401、全站鉴权头复查、桌面悬浮小窗、下载页签卡顿、
     「API 协议」保存不住、「保存不住」全站复查、发网图与安全开关入口、
     冷启动设置页崩溃、市场超时与缓存、小窗贴边收起与不透明度、当日改动回归审查。
     ⚠️ 升号后，点过 × 且存的正是 0.4.8.6 的用户会**重新看到一次**这版报告 —— 符合预期。

     r143（2026-10-21）：0.4.8.8 **只修安装包、不动应用代码**，于是暴露了老做法的问题 ——
     bump_versions() 是把第 1 条的 version 直接改成新号，不改内容，结果 0.4.8.7 那一整版
     （小窗贴边收起 / 背景不透明度 / 安全开关…）被挂上了 0.4.8.8 的版本号，用户看到的
     就是「0.4.8.8 = 小窗那一堆」，而真正的 0.4.8.7 条目在列表里消失了。
     本轮把原第 1 条还原成 0.4.8.7 / 2026-10-20，另**新插**一条 0.4.8.8 只写安装包修复。
     ⚠️ 维护约定：凡是「应用代码没变、只是重打包」的版本，都要新插一条，不要改第 1 条的号。

     r144（2026-10-21 下午）：用户「全面审查一下今天所有的修复，并且更新一下软件首页的
     更新报告，尽量把重复的内容合并一下」。当天下午第二轮做的是**分层记忆插件**的修复
     （15:53~16:24，`plugins/mem-layered/*`），它不在 08:18 那一版 items 里 —— 本轮补齐，
     并顺手把整条 0.4.8.8 对齐到 CHANGELOG.md 的 14 个条目：
       · 新增 6 条：记忆检索塌缩 / 记忆权重被重置 / API Key 换不掉 / 单账号硬约束 /
         三处白花的钱 / 雪茹日志两处
       · 合并 2 组：「ffmpeg 没进包」并入「安装包」（本来讲的是同一件事的两个侧面）；
         「设置页能看到记忆 4 个阈值」并入记忆检索那条（同属当天记忆相关改动）
       · 6 条 → 11 条，语义不丢、重复不重
     ⚠️ version 仍 0.4.8.8（沿用 r134 / r135 的既有做法：同一天追加不升号）。
        副作用知情即可：点过 × 且存的正是 0.4.8.8 的用户不会再看到本次追加。

     r145（2026-10-22）：用户「把所有更新都简化之后写到软件主页的 0.4.8.8 更新报告里」。
     0.4.8.8 条目 r144 之后又做了三大块，本轮全部并入、统一简化成口语化条目：
       ① 体验与编排（21:05–22:20）：被 @ 认不出自己 → 身份锚点三件套 + @ 判定行；
          finish 被拦截后仍结束会话 → 补 `&& !result.isError`；「承诺发表情却没发」
          → 同批发送 + 容量档；收藏支持 tags/usage。
       ② 工程化（22:40–23:59）：self-fix 批准令牌生命周期修复；harness 四模块内置化
          （self-doctor/self-fix/extension-forge/dev-orders → src/harness，core 类型）；
          fix 开关入口、左栏「工具」二级页签名回 harness；speech-to-text 探测不再乐观
          放行（缓存振荡）+ 本次基线重算（模块从拒载恢复加载）。
       ③ 安全与语义（10-22 体检后）：密钥端点伪造同源一律 403；502 改 400/404；
          拒发透传 usage errors；ffmpeg 随包解析。
     ⚠️ version 仍 0.4.8.8（用户点名写进 0.4.8.8，不另起版本号）；date 同步 2026-10-22。
        副作用知情即可：点过 × 且存的正是 0.4.8.8 的用户不会重新看到本次追加。 */
  /* r146（2026-10-23 首发 0.4.9；2026-10-24 修订为 **0.4.9.0**）：产品名「洛版 v0.4.9.0」。
     本版内容 = 0.4.9 合并进来的桌宠 / 壁纸两个改版 + 合并损失的修复 + 桌宠页与连接页重做
     + 桌宠加载链路修复。条目按「新增 / 修复 / 优化」开头，渲染层据此分组；同一件事只留一条。 */
  /* r147（2026-10-26）：0.4.9.1 —— 0.4.9.0 安装包（10-24 14:46）之后落地的全部改动：
     桌宠「直接对话」整套（含对话收文件、回复落档）、thinking 工具循环 400 修复、
     用量卡与顶栏同源、「接收整包」拖放化、工单窗「返回聊天」与拖动，
     以及安装包中文文件名乱码 + 漏带 13 个文件的修复。详见 CHANGELOG.md 的 0.4.9.1 节。 */
  /* r148（2026-10-27）：用户「东西归类到 0.4.9.1 里」—— 10-27 当天全部改动（R125~R136，
     见 CHANGELOG.md 未发布节）并入 0.4.9.1 条目、不升版本号（沿用 r134 / r144 先例）：
       · 连接页五轮重做（R127~R131）合成一条「连接页整体重做」，演进过程不展开；
       · R125 无窗口启动 / R126 一键接入 / R133 真实头像 / R134+R136 按钮修复 /
         R135 识图模型判定 / R136 滑动开关与自检误报清零，各成条目。
     date 同步改成 2026-10-27。
     ⚠️ version 仍 0.4.9.1：本机点过 × 且存了 0.4.9.1 的用户不会重新看到本次追加；
        免安装 zip 的接收者 data 全新、必然看到。 */
  /* r149（2026-10-28）：用户「把更新的东西放到首页更新报告上边去，就是 0.4.9.1 上边」——
     起初新插了一条 0.4.9.2；随后用户更正「不要升版本号，全并到 0.4.9.1，这个包还没分发，
     还有东西要改」→ 那两个条目已**整条并入 0.4.9.1 的 items**，0.4.9.2 / 0.4.9.3 不再存在，
     package.json 与 electron/main.js 的弹窗标题一起退回 0.4.9.1。
     内容 = CHANGELOG 未发布节的 R126（适配进度条）/ R127（自检页模型设置填了不生效）/
     R128（升级草稿显示待安装）/ R129（复查：超时预算、秒表、并发写草稿）/ R130（清理重复副本）。
     并入口径：新条目统一插在 items 数组最前，渲染层按「新增 / 修复 / 优化」前缀分组时，
     各组内仍保持数组顺序 → 新内容自然排在各组最上面。
     跨版本才成立的说法（如「上一版那条修复其实没生效」）已改写掉：包里只有一个版本，
     用户没看过中间态，留着只会让人困惑。技术细节留在 CHANGELOG 的 R130 里。
     口径同既有条目：只说用户能感知到什么，不写「chatCompletionWithRetry」这类内部名词。
     ⚠️ 不升号的老问题仍在：本机点过 × 且存的正是 0.4.9.1 的人不会再看到追加内容
        （清掉 localStorage 的 qa.stageReportClosed 即可重看）；免安装 zip 的接收者
        data 是全新的，必然看到。 */

  /* r150（2026-10-28 晚）：用户「把下午所有的修复都打到首页的更新报告上边去，
     删除重复的，版本还是 0.4.9.1」。
     做法：以 CHANGELOG 未发布节的 R131~R141（当天全部改动）为准，把 0.4.9.1 的
     items 前段整体重排（不是简单追加）——
       · 补 6 条当天做过但漏写的：切兼容模式重启期间的提示被轮询冲红 + 按钮能连点、
         状态条「桌宠显示中 / 桌面窗口未连接」两个绿点同屏、存档页一次拉全量 +
         甩裸 HTTP 状态码、表情详情失效回调累积、路径穿越检查漏检单反斜杠、
         已卸载升级目标的检查档位不一致；
       · 并 5 组重复：「草稿被两个请求同时改」与「被两个模型同时改」是同一个锁、
         「分发后桌宠不出现」与「关掉桌宠不还原」是同一条判定链、两条 L0 禁改清单、
         「升级草稿待安装」与「继续修改后装成第二个副本」、火绒拦杀与 GPU 判定；
       · 拆 1 条讲两件事的（丢弃草稿 / 超时被误报成未启用）；
       · 35 条 → 38 条（原有语义一条没丢）。
     date 同步 2026-10-28（同版本号内改日期不影响 × 的关闭记忆，记忆只认 version）。
     ⚠️ 维护约定：以后追加当天改动，**先按语义找已有条目合并**再去末尾加新的，
        否则这一版会重新变成一堵几十条的灰字墙。

     r151（2026-11-04 晚）：用户「把今天更新的东西写更新报告上去 0.4.9.2」。
     0.4.9.2 原 items 覆盖到 R183 前后（启动组合 / /help / 引导 / 桌宠 / 设置搜索等），
     本轮把当天后半段 R184~R204 汇总成 8 条插在数组最前（渲染层按「新增/修复/优化」
     前缀分组，同组内新内容自然排最上）：
       · 页头 / 列表 / 卡片统一（R190/191/194/203）、滚动条与维度切换不跳位
         （R197~R200）、会话卡空卡体与点按卡顿（R187/188/193）、半像素文字与
         问号居中（R184/192）、用量页同排控制条与「?」收纳说明（R195/196）、
         两处搜索框（R201/202）、击穿归因聚合折叠（R204）、头像本地缓存与
         动效 / 滚动性能（R182/183/185/186）。
       · R189 是本机 Windows 动画开关（系统设置），不是软件改动，不写进面向
         所有用户的报告。
       · 与已有条目按语义去重：设置搜索已有「能搜到什么」，本次只写「搜框本身
         看得清、提示不截断」；/help、引导、状态栏等已覆盖的不重复。
     ⚠️ version 仍 0.4.9.2、date 仍 2026-11-04（package.json / version.json 已是此号）：
        点过 × 且存的正是 0.4.9.2 的用户不会重新看到本次追加（清 localStorage 的
        qa.stageReportClosed 可重看）；免安装 zip 的接收者 data 全新，必然看到。
     ⚠️ 以上说明只适用于 0.4.9.2 那一条。0.4.9.3（2026-11-11）已独立成条，
        版本号变化会让按 version 记忆的关闭状态失效，所有人会再看一次。

     2026-11-11 晚（同版本内追加，date 故意不动）：
       0.4.9.3 推到 GitHub 之后又做了两轮修复（外部反馈包 11 条 / 故障注入），
       按上面的维护约定「先按语义找已有条目合并」处理，不新砌一面墙：
         · 点表情那条并入：表情目录读不到时的 5 分钟失败冷却与「改用编号」提示、
           msg_reactions 先截断后过滤导致有效表情被丢；
         · 群公告那条并入：协议端把系统消息包在对象里时不再误报「没有」；
         · 动作回执那条并入：引用纯图片消息时也带上 mid；
         · 只新加 3 条独立主题：表情收藏同步可诊断 + 异常降频、
           本机回环开关与状态接口版本号、headless 与桌面版数据目录统一。
       缓存预热那轮只是实测 + 补契约测试（没有用户可见改动），发版体检的版本
       一致性检查也是内部工具，都不写进面向用户的报告。
       没改 date：改了会让点过 × 的用户再被弹一次；本版刚推送、CDN 还在缓存期，
       绝大多数用户本来就没看过这一条。
       注意渲染层分组顺序是「新增 → 优化 → 修复」：6 条新增会排在最前，
       「看图不再评价」虽然最重要，但按规则落在修复组内第一位。

     2026-11-11 晚二次追加（真机日志审查）：又找到 1 条确凿会影响真实对话的
       bug —— 服务端偶尔回「只支持文本输入」时，image-compat 认不出这种措辞，
       整轮对话直接 400 失败（11-06/07 共 20 次真实请求）。
       现有 11 条没有语义贴合的，所以只新加 1 条独立主题，仍是 12 条、date 不动。

     2026-11-11 三次更正（用户指出「这不是多模态模型吗」后实测）：
       上面那条曾把根因写成「纯文本模型」，是错的。官方定义 + 真实端点实测都
       证明 sensenova-6.8-flash-lite 是原生多模态模型（合法 PNG 返回 200）。
       已改掉条目里的错误断言与「换一个能看图的模型」这类误导建议；
       代码注释 / 中文报错 / 模型能力表同步更正。降级逻辑保留为兜底，
       它只在服务端已经明确拒绝之后才摘媒体，不会主动关掉看图。
       条目数、date 都不动。

     2026-11-11 晚四次追加（插件安装界面重做 + 闸门报数修正）：
       这一轮改的是「从市场点安装之后」整段界面（三步横幅 / 确认区吸底 /
       市场三态 / 批量结果常驻 / 阻断态独立布局），外加闸门阻断数的算法。
       两条都是用户能直接看见的，所以必须进报告 —— 前几轮那些内部健壮性
       （时钟回拨、契约测试、缓存预热实测）仍然不写。
       一条以「优化」开头（stageReportClassify 里非"新增/修复/安全"一律落优化组，
       这一组之前是空的），一条「修复」。
       12 条 → 14 条；date 依旧不动，避免点过 × 的人被重复弹
       （本版刚推、CDN 还在缓存期，多数人本来没看过这一条）。

     2026-11-19 发版前收口：0.4.9.5 尚未打包装箱，把第十二～十六轮审查 /
       缓存 / 静态层修复全部并入本版（不升版本号）。新增 10 条修复
       （准入闸多轮绕过、市场下载链接伪协议、多 API 图片能力判断、数据/权限边界、
       连接与引导、导入/迁移与媒体边角、消息标记/聊天逻辑、发布包、启动失败定位；其中准入闸含注释绕过与 re-export/裸包名/
       无空格两类）+ 3 条优化（缓存命中率、默认人设长度、不确定时的说法）；窗口标题 / 市场超时 / SRI 并入市场
       那条。date 仍用 11-18：首包尚未分发，不需要靠改 date 触发重看。

     2026-11-23（0.4.9.6）：全面代码审查 + 修复 + 二次审查的结果归类到本版。
       本轮 32 项修复与二次审查抓出的 8 条"修复引入的回归"已提炼成上面的面向用户
       话术（只写用户能感知的现象，不写内部实现）。version 顶到 0.4.9.6 —— 按
       1420-1432 的约定，换版本号是"重新推给已关掉报告的用户"的唯一开关。

     2026-11-27：把 11-24 之后九轮审查里**此前漏写进首页**的修复补到 0.4.9.6，
       仍不升版本号（package.json 还是 0.4.9.6，发版节奏不归这里管）。
       ⚠️ 关闭标记从 2026-11-05 起是 version|date —— 所以这里把 date 推到 11-27，
       点过 × 的人会重新看到一次；只加 items 不动 date 是没用的。
       口径仍按用户能感知的现象写，不写内部术语。

     2026-12-04（0.4.9.7）：0.4.9.6 发布后收到的两条群友反馈收口（拍一拍自回环、
       致命异常叠框），以及这轮自查出的用量/桌宠/更新等修复。⚠️ 0.4.9.6 已经是
       历史版本：本版报告**从 0.4.9.7 重新起账**，只列 0.4.9.7 的改动；0.4.9.6
       的 210 条原样留在下一块，不再并进当前版本。

     2026-12-04 晚（仍是 0.4.9.7）：对 UI 交互流程清单做了一轮对账与补修，追加
       8 条到本版（数据导入覆盖策略自证、修复提案默认全展开、桌宠显示双入口统一、
       送去修复承接诊断、安装期锁草稿、拉模型反馈落到当前层、导入进度与同名提示、
       关闭路径统一）。date 未动：0.4.9.7 首包仍在分发窗口内，且这些修复与首包
       属同一批次，不需要靠改 date 让已看过的人重看一次。

     2026-12-04 深夜（仍是 0.4.9.7）：转去查后端与 Electron 侧，追加 9 条
       （插件面板令牌越权、主动话题期间吞消息、长回复分片失败仍收尾、pause 强转、
       capture 回拍打到真实群、遥测累计被清零、densify 同步死代码、空请求清壁纸、
       记忆读失败缓存缺人）。同属 0.4.9.7 批次，date 仍不动。

     2026-12-05 下午（仍是 0.4.9.7）：沿调用链复查，加上「插件市场下载 → 锻造台
       自动适配」整条链路的复查，追加 4 条到本版（插件安全闸的拆名绕过、多段提醒
       反复重发、市场装完仍显示「安装」、自动适配续段被接口拒掉；测试数据目录隔离
       是内部改动，不单列）。同属 0.4.9.7 批次，version 与 date 都不动 —— 不升版本号。
       当天晚上自查后把前两条的措辞按实测更正（安全闸那条补上「拿走全局对象」的判定
       与对少数第三方代码的影响；提醒那条原先写的「超时提醒等两分钟再补发」是一直
       就有的行为，改成只说这次真正改掉的「发送去重被关掉」的情形）。

      2026-12-06（仍是 0.4.9.7）：对后端、UI、Electron、路由、harness、插件、技能
        做了一次全模块深度体检，本轮只把**用户能感知到**的修复追加到本版：插件安全闸
        的几类伪装绕过、第三方扩展的原始 QQ 权限与内部能力收口、模型 Key 不能被插件
        读取、设置页密钥框 / 多标签保存 / 重置冻结 / 前缀缓存保活单保存链、自检修复
        工单的目标与权限边界、插件面板令牌、协议端目录与导入包校验、媒体与语音路径、
        分层记忆重建与更新锁、壁纸与白名单、桌宠 / 人设 / 市场超时、群发停止、提醒
        与图片边界、内置技能边界、Electron 目录与更新助手边界。version 与 date 不动
        （仍属 0.4.9.7 批次）；卡片关闭标记含条目数 + 首末条长度指纹，追加后会重新
        出现一次，点过 × 的用户也能看到这次补充。 */
  var STAGE_CHANGELOG = [
    {
      "version": "0.4.9.7",
      "date": "2026-12-13",
      "items": [
        "新增 多账号支持：主账号之外可以再加独立账号，每个号有独立的数据目录、端口和协议端，人设、群、记忆、聊天记录互不串；切号用首页左上角头像牌堆，仍然只有一个窗口、一个托盘图标",
        "新增 设置 → 账号：一个页面管理所有账号（添加 / 切换 / 启动 / 停止 / 重命名 / 移除 / 随程序启动），下半部分是当前账号的连接设置；原来的「连接 QQ」独立菜单已并入这里",
        "修复 子账号连上 OneBot 后一直显示「QQ 未登录」、头像只显示首字：状态接口把 QQ 号和昵称放在 onebot.self 下，旧代码读错了字段；现在头像、昵称和在线状态都会正确出现",
        "修复 账号列表文件被占用 / 改坏时会被当成空表，下一次改名或添加可能把其它账号抹掉；现在读失败绝不写盘，损坏文件先备份再恢复，显式清空后也不会被旧 data-2 复活",
        "修复 点「+」反复只添加同一个正在运行的空壳账号；运行中但还没登录的账号切回主号后从牌堆消失；单账号时徽章会闪一下",
        "修复 停止 / 移除 / 切号同时操作时的竞态：正在停止或移除的账号会显示过渡态并禁用按钮，切号失败会明确提示；停止未确认成功时不会先把 data-N 改名隔离",
        "修复 账号页改连接地址 / 令牌时页头闪「已保存」但重启回旧值；现在连接设置有独立保存链，「保存并重连」会等旧保存落地后再用新值重连",
        "修复 会话选择右栏标题写着「该聊天的 N 次处理」但下面整块空白：入场动画的 finish 回调共用了同一个变量，只有最后一张卡会清掉 opacity:0；现在每张卡独立清理，单卡渲染失败也不会中断整批",
        "安全 主窗口可能被导航到另一个账号的控制台并拿到那个账号的令牌；账号窗口的 30x 面板重定向、外链和面板 iframe 身份也一并收紧 / 补登记",
        "修复 切号快路径不更新当前账号 / 任务栏，子账号窗口销毁后托盘还指向它，最小化窗口切回来不还原；账号窗口关闭按钮现在明确写「回到主账号」",
        "优化 默认单账号：没有添加过账号时只启动主账号，不创建后台 worker，也不会扫描 / 复活已移除的隔离目录；设置 → 账号显示 1 / 10",
        "优化 设置信息架构和文案：菜单改成「模型与搜索 / 账号 / 聊天与权限 / 性格与记忆 / 能力与工具 / 界面与应用」，页头明确「当前账号设置」，壁纸页等旧路径文案同步",
        "修复 账号窗口调不透明度会污染主窗口的分层状态，主窗口后续可能只画第一帧；现在每个窗口独立记录",
        "修复 退出时先让每个后台账号优雅落盘，再强杀兜底；停止 / 退出预算从 1.2 / 2.5 秒提高到 5 / 8 秒，worker 自身 15 秒硬超时",
        "修复 重新生成控制台令牌后可能骗你「已写入」：磁盘其实没写成功时照样提示旧令牌已作废、新文件已保存，重启却发现令牌回退。现在明确告诉你是配置没写成、令牌文件没写成，还是两处都失败，并给出排查方向",
        "修复 群里别人说的话偶尔被当成机器人自己说的而吞掉：同一段文字既来自群友又碰巧和机器人要回的内容相同时，机器人会误判成「我已经回过了」而不再回复。现在只有真正由机器人发出的消息才算数",
        "优化 切换账号明显更快：后台那些没在看的账号窗口不再每十几秒全速刷新状态栏和会话列表，切回来时按当前页签补一次；切号瞬间连发的三次刷新也合并成一次，不再排队等三轮全量检查",
        "修复 用量页成本可能算高好几倍：手动把缓存命中单价填成 0（走中转站时常见）会被当成「没填」，按输入全价计费。现在 0 就是 0，成本只按你填的算",
        "安全 关掉的扩展仍能被调用：在设置里停用表情包等扩展后，它的面板按钮照样能改数据，界面却显示已关闭。现在停用后这些操作会被真正拒绝",
        "修复 协议端停止后马上重启可能没起来：点停止后界面继续显示「运行中」约三秒，这期间点启动会被当成「已经在跑」而假成功，机器人只能干等着重连。现在停止成功就立刻更新状态",
        "修复 自动修复工单可能永远卡在回滚：要改的配置文件带 BOM（记事本常见格式）时，前面的检查全过、文件也真写进去了，最后一步却判「无法解析」并回滚，工单反复失败。现在能正确读取这种格式",
        "优化 多屏下桌宠看屏幕更靠谱：接了外接显示器时，选「屏幕 2」可能截到另一块屏或误报「没有录屏权限」。现在编号对不上时给明确提示，不再误导成权限问题",
        "修复 屏蔽名单弹窗说明里写着「右键成员即可全局屏蔽」，但界面根本没有右键功能，只有名字旁的按钮可用。现在文案与实际操作一致",
        "修复 会话设置右栏可能整片空白：切会话时卡片先隐藏再淡入，动画被打断就永远停在透明状态，只剩标题和最后一张卡。现在动画无论正常结束、被打断还是页面切到后台都会恢复显示",
        "修复 修改日志级别时传入特殊值可能让磁盘日志悄悄全部停止记录，而界面还显示修改成功。现在只接受四个合法级别，其它值会明确报错",
        "修复 技能 / 插件市场翻到很下面时，安装或确认草稿后整页会跳回前几十张：分批渲染只先铺了首批卡片，旧位置被夹回顶部。现在这类重画会先补足到原位置再继续加载",
        "修复 一个群正在整理记忆时，另一个群的「整理本群记忆」按钮会被错误地锁住或提前解锁，甚至能重复提交。现在实时进度只操作当前正在看的会话",
        "修复 导入或回滚存档可能丢数据：消息本地编号会被复用；回滚时文件被占用会把导入后新收到的话和新写的印象一起覆盖；回滚清单没写成也照样改目标。现在冲突编号会重分配，读不到就保留现场，清单落盘成功后才动文件，翻页也不会再重复上一页",
        "修复 导入累计统计后回滚，会把导入之后新增的用量一起抹掉；现在只撤销本次导入的增量（10 + 导入 20 + 新增 5，回滚后是 15）",
        "修复 修复工单落地后你自己又改了文件，回滚时遇到文件被占用会用旧快照覆盖手改；现在内容无法核实就跳过并明确提示",
        "修复 两个标签页同时保存设置时，慢的那个可能把新配置覆盖回旧值；现在先读完请求再比较版本，冲突会明确提示，不再用旧快照回滚别人的改动",
        "修复 提醒在取消 / 暂停 / 停止之后仍可能被发出去；现在每个等待步骤结束都会重新检查状态。协议端返回空回执时也不再当成发送成功",
        "修复 单次唤醒的模型请求上限可能被重试、备选模型或升额重试绕过；现在每次真正请求前都统一扣额度，到上限就停",
        "修复 桌宠切换机器人账号后仍显示上一个号的回复；删除桌宠回复后刷新又出现；发送期间新写的草稿会被清空。现在缓存按身份隔离，删除后立即失效，发送只清发送时那份",
        "修复 插件统计 / 表情库 / 隐藏名单 / 桌宠状态遇到一次临时文件占用，就会被空值覆盖或退回旧备份；现在读失败保留原文件，下次重试",
        "修复 日程里的「明天25:00」「每月32号」会被悄悄改成别的时间，「两小时三十分钟后」只算 30 分钟；现在越界时间明确拒绝，多小时和分钟会累加，短月份没有 29/30/31 号时会跳到下一个有该日的月份",
        "修复 关键词回复部分分片失败仍提示全部发送并进入冷却；计算器带多层括号的负号幂（如 -sqrt(((16)))^2）算错；超大低熵图片压缩后仍超尺寸",
        "修复 选择或清除背景图时先删旧图再保存配置，保存失败会留下破图；现在保存成功后才清理旧文件",
        "修复 移除账号时如果隔离目录改不回去，界面只写日志、不告诉你数据在哪；帮助面板图片渲染失败改发文字版时，部分分片失败仍报完成。现在都会明确提示隔离路径或部分送达",
        "修复 多开两个机器人时，第二个可能被接到第一个的协议端上：同一条消息被处理两遍，点一次「一键接入」还会把第一个机器人踢下线。现在每个实例只连自己的协议端和控制台，连不上就提示去改端口，不会再误操作另一个实例",
        "优化 说话和用表情更自然：同一个人短时间内反复拍一拍只记下来，不会每次都回一句；有备注的收藏表情优先用，同一张一天最多出现 2~3 次；人设不再套「先陈述一句、再补一句」的固定套路",
        "修复 系统开启「减少动态效果」后，部分加载转圈会停在某个角度不动，看着像界面死机：现在加载中的圈仍会慢慢转（2 秒一圈），其它花哨动画照旧按系统偏好关掉",
        "优化 界面配色回到原来的亮蓝：顶栏和主按钮统一成原来的亮蓝 + 白字，悬停蒙层、版本徽章、选中文字、输入框边框、卡片小字都按同一套重新调过；强调色分成填充 / 文字 / 选中条三种角色，淡色底上的文字单独配色，不再发灰看不清",
        "优化 界面更照顾键盘和读屏：启动遮罩期间 Tab 不会跑到遮罩后面、只在遮罩和窗口按钮之间循环；表单标签自动关联到输入框，必填项和填错的地方会明确标出来并念给读屏听；拖拽排序柄可以直接用上下方向键移动并播报位置；准备状态圆点、关闭按钮都会说明自己真正做什么",
        "修复 添加模型 / 提供商时填错一项会同一条错误弹两遍：现在只在出错的输入框旁边提示一次，状态行不再重复；群发拉取列表期间按钮立即显示加载态，最长等 10 秒，连点不会叠出两个弹窗",
        "修复 头像、表情等图片加载失败时（QQ 图片超时很常见）会弹一条红色「界面错误」：现在这类失败只记调试日志，不再用红条打断使用",
        "修复 切模型 / 换端点后缓存预热还在拿旧模型的输入去预热，命中率对不上：现在模型或端点一变就丢掉旧缓存，重新按新模型预热",
        "修复 OpenCode 的 Claude 模型缓存命中一直是 0：它走的 OpenAI 兼容端点只写不读缓存；现在改走原生 Anthropic 端点并在系统提示上标记缓存，实测第二次能正常读到前缀，同时不再传这个模型已弃用的参数",
        "优化 会话选择、会话设置、设置页首次渲染的入场动画统一成左栏那套：卡片从右侧 25px 滑入、轻微过冲、逐张错峰 20ms，不再「先空一帧」或「往上跳」；只给屏幕里看得见的卡片播，长列表不白费性能",
        "优化 会话选择 / 存档 / 记忆的筛选 chip 和模块页一样改成滑动胶囊：选中底色由一条独立的指示器滑到新 chip，不再瞬间换底；切换会话 / 存档 / 记忆时也会重新对齐",
        "优化 左侧选中蓝条统一成滑动条：会话选择的聊天行、顶部「会话 / 存档 / 记忆」、会话设置左栏的会话 / 技能 / 插件都不再每行自己弹一下，同一条蓝条按 180ms 从上一项滑到新项，和设置左栏 / 二级导航同一套手感；切页 / 筛选后位置重新对齐",
        "优化 会话选择右栏不再整体上浮 6px：切聊天时会话卡逐张从右侧 10px 滑入（35% 淡入、14ms 一张，只给视口内卡片做），切存档 / 记忆的详情改为横向 10px 轻推；右栏容器不再位移，不再有上跳",
        "优化 群发消息弹窗不再把群聊 / 私聊混在一张长列表里：顶部两个按钮切换（带数量），目标改成和添加会话同款的卡片行（头像 + 名称 + 群号/QQ），两份列表都即时显示、勾选跨类型保留、各自记住滚动位置；全选只作用于当前类型，全不选清空全部；切类型时弹窗高度不变，异步拉取期间连点群发也不会叠出两个弹窗",
        "优化 添加会话弹窗：类型改成两个并排按钮（群聊 / 私聊），不再用下拉；打开弹窗 / 切换类型时会自动拉取机器人已加入的群或好友列表，不用先点「拉取」，右侧按钮只保留「刷新」；切换类型时保留列表占位、弹窗高度不塌不跳，切到私聊时 ID 标签 / 输入提示也一起变成「QQ 号」；打开会话设置时就会预取群 / 好友列表，切类型基本即时（命中缓存）",
        "修复 会话设置里点任意会话 / 技能 / 插件时，右栏会整块闪一下再上跳 6px：右栏有 1000px 以上高度，旧实现从透明淡入并整体上浮。现在改成插件页那套逐张卡片入场：每张卡片从透明 + 10px 下方升起，16ms 一张、200ms 播完，带一点回弹；整块面板和标题不再一起位移",
        "修复 切换左侧聊天时右侧内容会上下偏移 2px：群名里带 kaomoji（✧⁺⸜(●˙▾˙●)⸝⁺✧ 之类）时，标题行高会从 21px 变成 23px，下面整排卡片跟着移动。现在标题固定行高并可单行省略（完整名字看悬停提示），切谁都不再偏移",
        "修复 会话设置左栏会话一多，点其中一个会话时列表会甩回顶部：旧实现每次都把整条左栏重建一遍，滚动位置被清零；现在只移动选中高亮，左栏列表与滚动位置都不动",
        "修复 打开 / 关闭会话设置时整页会先下沉 6px 再上跳：现在全屏页直接出现，关闭返回时主界面也不再整页上浮；左栏保留原来的逐项弹出（错峰淡入 + 25px 滑入）；切不同会话时右栏从顶部开始，只有同一会话刷新才保留滚动位置",
        "修复 关闭弹窗 / 新手引导时偶尔没有淡出、直接消失：遮罩内部的勾选框、表格行、折叠面板结束动画时，事件会冒泡到遮罩上，把退场动画提前掐断（有时按 Esc 关闭，遮罩连一帧淡出都没有）。现在只认遮罩自己的退场动画；弹窗遮罩的淡出也从 180ms 收到 110ms，整屏混合帧更少，关闭更利落",
        "修复 连续点同一个顶部页签时整页会反复跳 2px：旧逻辑每次重复点都强制重播一遍页面入场动画，还要同步重排一次；现在重复点当前页签只保留按钮自己的按下反馈，画面不再抖",
        "修复 提示消息超过 3 条时，最早一条被挤掉、下面几条会瞬间跳一格：以前只有手动点掉 / 自动消失走平滑补位，溢出删除是硬移除。现在两条路径统一 180ms 平滑上移，连续弹提示也不会一跳一跳",
        "修复 启动完成时整屏加载遮罩还在淡出的 250ms 里挡住点击：界面看起来已经可用，点按钮却没反应。现在遮罩立即放行点击，只让中间的加载卡片淡出 160ms，能操作的时间提前约 0.2 秒",
        "修复 自绘下拉菜单的 6 个问题：空 select（0 个选项）仍能点开一个 10px 空菜单；原生 option disabled 被当成普通项仍能选中；点菜单内部 / 禁用项会被全局 click 当成点外面提前收起；代码异步填 options 后触发条标签不刷新（一直显示未选择并保持禁用外观）；贴近视口右缘时菜单整块伸出屏幕；Tab 到别的控件时菜单仍挂在页面上。现在空 / 禁用项拒绝交互，菜单内点击不再误关，MutationObserver 自动同步标签，横向放不下时向左收口，焦点离开下拉或菜单就收起",
        "优化 下拉菜单的可访问性：触发条补 aria-haspopup=listbox / aria-expanded，菜单补 role=listbox，选项补 role=option / aria-selected；展开和收起同步 aria-expanded，方向键 / Home / End 跳过 disabled 选项",
        "修复 第一次打开用量页时会闪一下灰白骨架：本地接口通常 15~30ms 就返回，旧实现先把整页骨架画出来、再在同一两帧内换成正式页，实测骨架只亮了 17ms。现在骨架延后 90ms 再画，接口快就完全看不到骨架；接口慢时仍会显示占位，不会黑屏",
        "修复 空下拉框的样式不统一：没有可选项 / 还没选中时，.sel-head 只剩一条 28px 的空框（有值时是 35px），桌宠「屏幕陪伴」里「已有 API 配置 / AI 模型」两个空下拉并排看着像坏了。现在空标签统一显示弱化的「未选择」，高度也与有值状态一致",
        "优化 风格统一：用量页卡片 / 主面板圆角从 14px 收到 10px，和设置 / 技能 / 插件 / 市场 / 连接的卡片一致；会话选择 / 存档 / 记忆左栏的筛选 chip 从 22px 提到 26px，和技能 / 插件 / 人设页的筛选条同一档（字号 11.5、左右 10px）",
        "修复 会话选择 / 存档 / 记忆切换时左栏列表上下跳：筛选栏右侧的「共 N 个聊天 / 匹配 …」在三种模式下长度不同，会话模式还会把它挤到第二行，筛栏高度一变下面的列表就整体上下移动。现在删掉这个计数标签，筛选栏固定 32px，三种模式的列表起点一致；筛选结果为空时仍由空态文案说明",
        "修复 帮助弹窗在快速连点 / 重复触发时会一层层叠出多个遮罩：关闭只能关最上面一层，Esc 也只关一层。现在 openHelpModalShell 同一时间只保留一个，打开新的会先关旧的；顺手去掉技能 / 插件页两个「?」共用同一个 id 的问题（改用 data 属性，各页独立绑定）",
        "修复 OpenCode 的 deepseek-v4.1-flash 频繁出现「缓存 0%」：原来所有群 / 私聊共用一个 x-opencode-session，OpenCode Go 又按会话粘缓存分片，两个群各 15k 的前缀会在同一分片里互相驱逐（日志实测 98% / 0% / 99% / 0% 交替）。现在每个聊天对象按 chatKey 派生一个稳定会话 ID（进程重启后仍是同一个），调用前预热 / 形状预热也带同一个 ID；没有会话的辅助请求继续用独立兜底 ID，不再污染群缓存分片",
        "优化 全站折叠区展开 / 收起补上高度动画：更新报告的「历史版本」、连接页四个折叠区（协议端日志 / 端点令牌 / 应用日志 / 诊断）、用量「数值表」、桌宠「最近观察记录」、自检「改前 / 改后原文」等原来都是原生 details，点开高度瞬间到位（有的连内容都是直接出现）。现在统一 220ms 展开、180ms 收起，和会话详情那套折叠手感一致；超过 860px 的超长内容仍直接开合，避免软件渲染下逐帧重排整屏",
        "优化 技能 / 插件 / 人设卡标题不再被版本徽章挤成 5 个字：版本 / 来源徽章原来和名称、状态挤在同一行，半宽卡的信息区只有 172px，名称只剩约 70px（「知识库（梗库）」显示成「知识库（…」）。现在徽章固定到信息区右下角（目录行右侧），标题行只留名称和状态，所有卡名都能完整显示",
        "优化 记忆列表的群名不再只剩 3 个字：每行常驻的红色「删除」把名称挤到 45px（「战地五【9158】…」只显示「战地…」）。现在删除改为指针悬停 / 键盘聚焦时才浮出，并压在计数胶囊的位置上，不再参与行内排版；群名宽度回到 100px 以上，同时降低误点删除的概率",
        "修复 桌宠「角色库」为空时，下面会多出一条空凹槽：空的提示条（#dp-model-note）仍然画背景和 1px 描边，看着像一块没加载完的框。现在所有空的 .dp-inline-note 都不占位",
        "优化 设置左栏快捷开关行、弹窗右上角关闭按钮的悬停底色不再硬切：两处原来只有文字 / 阴影过渡，背景色是瞬间出现；现在补 150ms 过渡，鼠标扫过时和全站其它行一致",
        "修复 会话选择里切换左侧聊天对象 / 会话·存档·记忆时右侧内容直接换掉：现在右侧卡列表 / 详情 6px 上浮 180ms（和进入全屏页、返回同一套 incoming），左栏和会话头不动；这两个主动画标记 __qaKeep，不会被 renderSessionDetail 的 settle 提前结束",
        "修复 会话选择 / 会话设置点返回没有动画：原来整页瞬间消失；现在隐藏全屏页后，主界面内容从 6px 下方上浮到原位（180ms，和进入全屏页时 .bp-body 的上浮是同一套 incoming 动画），不再让全屏页整页下滑；顶部页签切走时也会等关闭后再切页，不会被还原回旧页",
        "修复 会话选择里的会话卡展开没有动画：原来点卡头后卡体是瞬间出现 / 消失；现在卡体高度 280ms 展开，收起 200ms（用 contain 隔离详情内部布局，只让外层卡高度变化，避免收起时逐帧重排卡顿）；收起时箭头立即转回；超长卡体（> 1600px）直接开合；收起结束不会再多跳 21px（height 和 padding-bottom 一起收到 0）",
        "修复 会话详情里的「系统提示 / 本次输入 / 推理过程」展开没有动画：原生 details 高度瞬间切换，只有内容淡入；现在点开后 300ms 高度展开、收起 300ms 收回，收起时箭头立即转回；超长 JSON 自动跳过高度动画，避免逐帧重排卡顿",
        "修复 顶层页签切换时下方会闪一下：之前给内容块加的 150ms 透明度淡入在软件渲染下会看成整块变暗再亮；现在顶层页签只保留原来的 2px 位移和组件自身动画（技能 / 插件 / 人设卡片仍 14ms 错峰淡入，起始透明度 35%，不再空一帧；设置页首次渲染的整页阶梯也改成 3px 轻移）；工具组左侧子页（连接 / 自检 / 桌宠）保留 45% 起始的柔和淡入，用量页保留图表数据入场、大面板改 4px 轻移",
        "修复 技能 / 插件 / 人设页切回来时卡片像没有动画：上一轮把「前 8 张淡入、后面直接出现」改成所有卡片 3px 轻托起，结果几乎看不出变化。现在所有卡片按 14ms 顺序错峰淡入（最多错开 126ms），从顶部「扩展」页签或左侧子页切进来都会播一次；页面本身不位移，顶部不跳，长列表也不会半截实半截虚",
        "修复 会话选择右栏最新一条默认展开时卡体有时是空白：详情接口慢一点、列表又刚好整块重建时，「加载中…」占位会被 5 秒补拉节流挡掉，卡体只剩下 21px 空白，看起来像那一条卡莫名变宽。现在空卡体每轮重建都会先显示「加载中…」，详情被指纹去重跳过时也会强制补渲一次，接口失败则保留「加载失败…」，不再出现默认展开却什么都没有的情况",
        "修复 会话选择右栏没在正中：右栏和左侧聊天列表并排，却被按整页宽度套了固定左边距，结果偏右、左右留白 340/41；现在恢复 auto 居中，在列表右侧剩余空间里左右对称",
        "修复 会话详情右栏「该聊天的 N 次处理」小标题比上下卡片右缩 7px：标题复用了左栏列表的 7px 边距，右栏卡片从内容列 0 开始，现在标题与卡片左边缘对齐",
        "优化 键盘操作不再掉焦点：技能 / 插件 / 人设的筛选与开关、自检页签、用量时间范围在重建后都会把焦点还给新选中的控件，不再掉回页面空白",
        "优化 连接 / 自检 / 桌宠补动画：连接页折叠详情展开 150ms 轻入场；自检切子页签时内容和说明行淡入；桌宠进入时状态条 / 错误条 / 保存条跟随入场，状态值只有真正变化时才淡入（轮询不变不闪）",
        "优化 连接 / 自检 / 桌宠三页统一：内容列同宽同起点、页头标题顶端对齐；桌宠去掉外层大卡，副标题与标题同行，分段选择器换成和自检一样的下划线页签",
        "优化 技能 / 插件 / 人设页筛选条：状态 / 来源各带标签，按钮改成胶囊，状态用实心强调色、来源用浅色描边，计数改成小号数字，两个蓝色主按钮不再抢视线；选中底色改成滑动指示条，切换时 180ms 从旧按钮滑到新按钮，不再只是瞬间换背景色",
        "修复 技能 / 插件 / 人设卡片开关看不到滑动：请求一回来就重建列表，开关直接跳到终态；现在先让 180ms 滑动跑完再重建，请求中也不再变暗",
        "修复 存档 / 记忆 / 设置 / 壁纸 / 连接 / 桌宠 / 市场页的居中列偏 0.5px：窗口宽度是奇数时整块内容落在半像素上、文字和边框发虚，现在全部吸到整数 x，和技能 / 插件页对齐",
        "修复 按天 / 按会话切换时中间分栏线和「4 天 / 4 个会话」小标签横移 1px：按天的栅格没把外框 2px 算进比例，两条分栏线现在落在同一像素",
        "优化 用量页居中列吸到整像素：窗口宽度是奇数时整页会落在半像素上、跟别的页对不齐，现在顶部速览和主内容都对齐到整数 x",
        "修复 用量页右栏右边空一条：滚动条槽位改成常驻，四个视图内容到面板右侧都保持 24px，按天右栏补回分栏线那 1px；切维度 / 切范围时右栏不再左右漂或宽窄跳",
        "优化 用量页右栏滚动条位置：按会话 / 按模型 / 按插件时滚动条原来缩在面板 24px 内边距里，现在贴到面板最右侧，内容宽度不变；按天保持原位",
        "修复 能力与工具分类总开关打开时不再自动展开工具列表：总开关只控制整类启停，展开只由分类名 / 箭头控制",
        "修复 能力与工具分类总开关点了像没动画：以前点击瞬间重建分类块，开关直接跳到终态；现在先让开关自身 180ms 滑完，再同步子开关和依赖状态",
        "修复 能力与工具分类的点击语义：以前分类名和开关在同一个 label 里，点名称想展开会误触整类开关；现在分类名 / 箭头是独立展开按钮，右侧开关只负责整类启用，点名称只展开收起，单个工具开关也补了可读名称",
        "修复 被群友拍一拍时偶尔「一直检测到自己的戳戳、无限回复」：自己的回拍被当成了别人在拍，回一句、再拍回去，循环停不下来。现在只有真的拍到机器人才会唤醒回复，群友之间互拍只存档不接话；拿不到可靠身份时宁可跳过这一次，同一个群 60 秒内被拍太多次也只按刷屏处理，不再无限接话",
        "修复 程序内部报错时可能「无限弹窗」：上一个错误提示框还没点掉，后台定时任务又抛一次，就再叠一个（框里全是 node 内部堆栈，看着像「node 环境弹窗」）。现在只弹第一个，其余只记日志；另外系统里那个 0 字节的 Node「应用商店占位程序」不会再被当成真 Node 去启动协议端（运行它只会弹出应用商店页面）",
        "修复 用量页「总量」和「按天加起来」对不上：跨天手动重试的同一个会话会在两天各留一行，按天统计把旧的那行又算了一遍（实测总量 300、按天 400）。现在同一个会话只落在用量最大的那一天；账本里的工具调用计数也改用累计值，重试不会再把重试前的调用丢掉；切换 7 天 / 30 天范围时归属也不会变，不会因为复用快照又算一遍",
        "修复 两个群友都没有 QQ 号、名字里带 emoji / 空格 / 下划线时，可能共用同一份成员记忆，印象记到别人头上；现在不同名字分开存，旧的记忆文件仍能继续读；同一个人同时留下旧名和带哈希的新文件时，也会按内容合并，旧印象不会再被遮住，删掉的旧名副本也不会在重启后复活",
        "修复 补丁更新回滚失败时仍说「已自动还原」：现在会如实标出「部分文件未能还原，备份保留在 .update-old」，不再把半旧半新说成完好",
        "修复 多开（不同数据目录、共用安装目录）时，一个实例启动可能删掉另一个实例刚下载 / 解压的更新包；现在 24 小时内动过的更新暂存文件和下载包不会被当成垃圾清理",
        "修复 被撤回的消息、被屏蔽群友发的消息仍会进【本次唤醒】，甚至被屏蔽用户的 @ 还能把机器人叫出来；现在这两类消息在进入档位判定和提示词之前就被清掉，撤回内容不会再送给模型",
        "修复 协议端返回 HTTP 200 但内容不是 JSON（登录页 / 截断响应 / 代理页）时，发送被当成成功、聊天记录里多一条其实没发出去的话；现在解析失败就是失败，不再假记已发送",
        "修复 私聊里引用机器人自己刚说的话时，引用被当成「别的会话」丢掉，只剩一句 [引用消息]；现在机器人自己的私聊消息也算本会话，正文和图片编号都能带出来",
        "修复 图片 / 表情 / 视频 / 拍一拍发送失败时仍会吃掉每分钟发送配额，失败两次后正常文字也发不出去；现在所有出站动作失败都会退回配额",
        "安全 插件不能再借 `import { getBuiltinModule as g } from 'node:process'` 这类别名绕过高危模块闸去加载 child_process；插件闸与自动生成扩展的闸门同步拦截",
        "安全 声明 `qq_sticker` 权限的插件只能调「取收藏表情 / 取图片」两个只读接口，不能再借它发私聊、读别群历史或做群管理",
        "修复 多标签页同时改设置时，本标签页收到「配置已在另一个标签页被修改」后还会 3 秒自动重试，把对方刚保存的值覆盖掉；现在冲突会停手，等用户确认后再改",
        "修复 换控制台令牌 / 记群友备注等内部改配置后，本标签页的配置世代号没跟上，下一次保存会误报「另一个标签页已修改」；现在所有接口响应都会带回世代号并只增不减",
        "修复 点「开始对话」时若状态接口只是一次读取失败，会误报「没找到可用的 QQ」并让人去重装；现在会先重试一次，仍失败就明确说「读取状态失败」",
        "修复 聊天页左栏拖宽后，缩一次窗口或关掉全屏页再进，宽度会被永久夹小、拖动也没反应；现在记住偏好宽度，窗口变大时恢复，关闭时把分隔条和 resize 监听一起收掉",
        "修复 记忆整理时如果旧块文件正好被占用、读取失败，会被当成「没有旧块」而只写新内容，之前的印象永久丢失；现在读取失败会中止本轮整理、不推进进度，等下次重试",
        "修复 从旧版数据导入时，没有 QQ 号、名字带 emoji / 空格的群友仍会按旧规则合并到同一份文件；现在导入与新建记忆共用同一套文件名规则，不同的人分开存",
        "修复 一个群友整理失败会让全群每 30 分钟重跑一遍（成功的人也跟着重复调用模型）；现在只重试失败的那位，成功的在冷却期内跳过",
        "修复 删除成员记忆 / 删除整群记忆时，文件被占用删不掉却仍提示成功，重启后记忆又回来；现在会如实报错，成员仍留在列表里可重试",
        "修复 主模型请求已发出后超时，后续工具循环每一轮都还要再等一次完整超时；现在 60 秒内直接走备选模型，不再反复撞同一个坏端点",
        "修复 推理模型输出额度用完、工具调用参数被截断时，仍会执行一个参数损坏的调用（内容变成 {value:...}）；现在会按「输出被截断」处理，不执行坏的调用",
        "修复 网关用 HTTP 200 包着 503 / overloaded 错误返回时，被当成永久失败、不重试也不切备选；现在结构化 5xx / 429 会正常退避重试",
        "修复 同时压缩两张图或转两个 GIF 时，第二个会把「正在探测 ffmpeg」当成「没有 ffmpeg」而直接跳过压缩；现在并发调用共用同一次探测结果",
        "修复 纯色截图这类「字节很小、像素很大」的图会跳过缩放，仍按 2000×2000 发给模型；现在先读文件头尺寸，超过上限就缩放",
        "修复 注册表 PATH 里的 %ProgramFiles% 被错误展开成 x86 目录、%ProgramFiles(x86)% 反而匹配不到，装在 Program Files 下的 ffmpeg 重启后仍找不到",
        "修复 小红车装在便携版 / 非 C 盘 Steam 等非常规目录时，控制台壁纸页填了路径也只有壁纸库能用，主题跟随和聊天里的壁纸控制仍报「没找到」；现在三处共用同一个安装目录",
        "修复 用量页里「判官调用」和「重试前的旧用量」只算 token、成本却按 0 算（显示成「已归档会话」）；现在按会话实际模型和渠道补成正常行，成本不再少算",
        "修复 桌宠对话里模型报错时像「已读不回」：消息其实已经发出，但上游 500 / 断网时窗口把它当成成功、清空输入，一个字都不回。现在会明确显示「回复失败：原因」；失败提示也不会被 8 秒一次的刷新立刻擦掉，输入框照常清空避免重复发送",
        "修复 机器人换号后桌宠对话还在用旧号的会话：专属会话现在跟着当前登录的机器人 QQ 走，不会把新号说的话写进 private:<旧号>",
        "修复 桌宠对话附件里混有过期文件时，过期那个被静默丢掉：现在整批退回并列出具体文件名，让你重新选，不再出现「看着都带上了、实际少发一张」",
        "修复 更新可能装成旧版还报成功：现在应用完成会读回 package.json 核对目标版本，旧包 / 标错版本的包会被判失败并回滚，回滚备份也不会再被当成「更新成功」清掉",
        "修复 新版还在发布中时点一键更新偶尔又说「已是最新」：发布中的判断改为绕过 CDN 缓存读 version.json，和手动检查看到的结果一致",
        "修复 更新助手等待应用退出时可能空转烧 CPU：遇到无权结束的进程（EPERM）会按间隔正常等待，不再一秒几十万次空转",
        "修复 成员印象或唤醒摘录截断时可能劈开 emoji，变成半个乱码字符、甚至让模型接口拒掉整轮请求；现在按完整字符截断",
        "修复 接收整包数据时把策略切到「覆盖」，确认框却和「合并」长得一模一样，看不到自己选了什么；现在会写明「策略：覆盖（以包为准）」并用醒目样式，还逐个会话列出「本机多少条 → 将被包内多少条替换」，不会在不知情的情况下换掉本机消息",
        "修复 自动修复的提案只展开第一份改动，其余文件全折叠着，「批准并应用」就紧挨在下面——不看也能一口气批准所有文件；现在默认展开全部改动，按钮上标明「共几个文件、含几个核心文件」，多文件时必须勾选「已核对全部改动」才能批准",
        "修复 桌宠的「显示 / 隐藏」有两个开关却不是一个脾气：页头那个点了立刻生效，页内复选框勾了还要再点保存；现在两处行为一致，勾选即时生效，失败会把勾选退回去并说明原因",
        "修复 在对话审查里点「送去修复」时，如果自动修复开关是关的，跳过去只看到一句「开关是关的」，刚花一次模型调用拿到的诊断完全看不到；现在门槛页会先把带过来的诊断显示出来，按钮变成「开启并生成提案」，开启后自动接着生成，不用再点一次",
        "修复 正在安装扩展时，从下方草稿列表点开别的草稿会把待装的包顶掉；现在安装期间草稿暂时不能切换，并给了「放弃这次安装」的出口（包还留在暂存区，随时能重新打开）",
        "修复 从「模型与密钥」里拉取模型、勾选加入后，提示写在了背后那一页，当前弹窗里还显示着旧模型，看着像「加了没生效」；现在加入成功会直接在当前弹窗里选中新模型并提示，不会再套一层「选择模型」",
        "修复 导入本地扩展时界面一直静止，大包只能干等；现在右下角有常驻进度提示。另外同名扩展不会被覆盖，而是并存装成 xxx_1——现在会把这件事说明白，免得以为覆盖失败或凭空多出一条",
        "修复 在「管理服务商」里点「关闭」后，退场刚结束又冒出一个「选择模型」弹窗；而按 Esc / 点 × 关掉却什么都不提示，主模型可能一直空着。现在四种关闭方式行为一致，多模型时只提示去哪里选，不再硬塞一个弹窗",
        "安全 插件自带的页面不能再借控制台自己的钥匙去读你的 API Key、改配置或重置数据：它发出去的请求里夹带的令牌会被剥掉，只有它自己的面板接口照常可用",
        "修复 机器人主动找你聊天的那几秒里，你在群里 @ 它会被当成「已读不回」永远不处理；现在这类消息会留给下一次正常唤醒，不再被顺手标成已读",
        "修复 一条长回复被拆成几段发送时，只要有一段失败，以前会当成「已经发完」直接收尾，群里只收到半截话；现在会再给模型一次补发机会（被禁言这类重试也没用的仍然直接结束）",
        "修复 暂停 / 恢复接口收到 \"false\" 这种字符串时会把机器人暂停（你以为是恢复）；现在只认真布尔值，其余直接报错，不会静默改掉运行状态",
        "修复 桌宠对话里如果群里恰好有一条「拍了拍机器人」的未读，以前会在真实群里凭空多出一次回拍；现在这类私密对话不会产生任何真实群动作",
        "修复 累计用量文件一时读不出来（被杀软 / 索引器占用）时，以前会把终身累计抹成「这一次」的量；现在读失败就跳过本次写入、原文件保留，并留下日志",
        "修复 清理消息编号之后再重试失败的会话，以前找不到原来的消息（那条修复实际没生效，还可能把错误的消息重新翻出来回一遍）；现在能按新编号正确定位",
        "修复 发一个空的壁纸保存请求会把壁纸关掉并记成「用户主动关闭」；现在非法请求直接报错、不动已有壁纸",
        "修复 某个群友的记忆文件一时被占用时，他会在记忆页和提示词里「消失」直到重启；现在读失败不会把缺人的结果缓存住，下次访问自动恢复。用量日快照写入失败也不再残留临时文件",
        "安全 插件可以用「换个写法拿到全局对象」（逗号表达式、条件判断、函数返回值等）配合「把名字拆开写」的方式绕过安全检查，偷偷读写文件或直接联网（例如把 process、getBuiltinModule 拆成两段字符串再拼起来）。现在装插件、自动生成扩展、自动修复补丁这三道检查都会先把拆开的名字还原回来再判断，只要把全局对象或进程对象整个「拿走」就一律拦下。正常写法的插件不受影响；极少数把 global、process 当普通变量名用的第三方代码会被拦下并说明原因，确认可信后可以放行",
        "安全 插件把 globalThis、process、fetch、exit 这些名字写成 `\\u0067` 这类转义（JS 里合法且等价）时，安全检查以前认不出来，能直接联网或退出程序；现在三道检查都会先还原标识符再判断，插件里直接调用 process.exit、或用解构拿 process.env 读密钥也会被拦下",
        "安全 插件不能再调用 process.kill 杀掉本机别的进程或自己；直接调用、方括号、解构、别名链写法都会被拦",
        "修复 导入扩展 zip 时文件数 / 体积上限不一致：自动生成扩展实际先被 100 文件 / 32MB 拦掉，声明的 600 文件 / 128MB 没生效；本地导入声明的 300 / 64MB 也被默认值拦掉。现在各入口按自己的上限执行，报错里的 MB 数也跟着实际上限走",
        "优化 启动时不再让系统体检挤在窗口出现之前同步跑完：会话多的时候，读几百个会话文件会明显拖慢首屏；现在先出界面，体检延后几秒在后台做，结果照常写回自检页",
        "优化 控制台页面刷新 / 切页时不再每次都从磁盘重读几十个 JS / CSS；静态资源加了缓存和 ETag，内容没变时浏览器直接复用，后端也不再返回整份文件",
        "优化 消息存档的落盘频率从每 300 毫秒最多一次放宽到每 1 秒一次，活跃群里减少反复整份重写大 JSON 对主线程的占用；正常退出前仍会强制落盘，不会丢刚收到的消息",
        "优化 自动清理重复的「损坏隔离副本」：同一份坏文件被反复隔离成多个 .corrupt-* 时，只保留最新一份内容相同的副本，不再让几十份相同文件长期占着数据目录",
        "优化 设置 → 外观与数据里新增「清理图片缓存」：只删 data/image-cache 下的缓存图片，不影响聊天记录、长期记忆和表情库；图片缓存较大时可一键释放空间，按钮旁会显示当前张数和占用体积",
        "优化 设置搜索没结果时不再直接消失，会提示「没有找到相关设置」并给出可试的关键词，Esc 直接清空；消息存档 / 记忆搜索框也增加了可见的一键清空按钮",
        "优化 数据管理新增「复制路径」，排查 / 备份时不用手动选中；会话列表空态增加「去连接 QQ / 配置白名单」两个快捷入口，首次使用不用自己找",
        "优化 用量页冷启动不再现场扫全部会话：启动后台先预热一份 7 天统计，第一次点「用量」直接命中缓存；会话解析改成更小的批次让步，启动期两次预热会共享同一趟，不再重复读盘；「按插件」统计也改成分批让步，默认按天视图不会拉它，切到按插件时才加载",
        "修复 较长的提醒分成几段发送时，只要有一段没发成功，之后就可能每两分钟把整条提醒重发一遍、直到重启才停。现在重试只补没送到的那一段，补齐后这条提醒就正常结束；若在配置文件里把「发送去重」关掉，发送「超时」（其实可能已经送到）的提醒也不会 20 秒后就原样再发一遍。提醒发不出去或需要等待的原因现在会写进应用日志，方便事后查",
        "修复 从市场安装扩展、在锻造台确认装好之后回到市场，刚装好的那一个仍显示「安装」；再点一次会重新下载、再让模型适配一遍，还会装成一份 xxx_1 的重复副本。现在每次进市场都会在后台核对一次本机已装列表，装好的直接显示「管理」，列表没变化时不会多刷新一次",
        "修复 扩展自动适配时间用尽、自动接着跑下一段的极少数情况下，会因为上一段有一步操作「没来得及执行」而被模型接口直接拒掉、整次适配报失败。现在没执行的操作会明确标注出来，下一段可以接着改",
        "修复 删除单条会话 / 清空已结束会话时，文件被占用删不掉却仍显示已删除，重启后条目又回来；第二次点还会假装成功。现在删除失败会明确报错并保留列表项，重试仍能定位，只有真正删掉才从列表消失",
        "修复 重连 / 慢启动时拿不到机器人自己的 QQ 号，自己刚发出去的消息回显会被当成群友消息再回复一轮；系统时间往回跳时入站去重还可能失效、同一消息重复入库。现在身份不可靠就不入库，去重窗口也改用抗回拨的时钟口径",
        "修复 两个草稿同时安装同一个扩展时，可能都判断「目录不存在」、交叉写进同一个目录还都报成功；现在先原子占位，第二个自动换成 xxx_1，不会混写",
        "安全 2026-12-06 又对整个程序做了一次全模块深度体检，补上了插件检查、更新、导入、协议端目录和设置保存里的多处边界问题；普通使用、内置功能和从市场正常安装的扩展不受影响，下面列出你能直接感知到的变化",
        "安全 插件安全检查补上几类伪装写法：用 Electron 自带的文件模块、把危险导入藏在特殊换行 / 注释 / 正则 / 字符串后面、在导入路径后加参数或换成反引号、伪造大小写的市场安装标记——这些以前能混过去，现在都会被拦下并说明原因",
        "安全 普通第三方扩展即使在清单里自己写「完整 QQ 权限」，也不能再直接拿到原始收发消息、跨群读存档的接口，也不能绕过界面直接调用记忆读写、模型请求、缓存快照、禁言、视频抽帧等内部能力；市场安装和内置扩展照旧可用",
        "安全 插件不能再借「改写模型请求 / 响应」的接口读取主模型 API Key，也不能伪造机器人要调用的工具；市场里的正常改写类插件不受影响",
        "修复 新建 / 编辑模型、搜索服务、OneBot 连接里的密钥框不再把 `******` 当成真实 Key：留空表示不修改，输入新值才替换，想清空有单独的「清除」按钮；以前打开表单点一次保存就可能把真 Key 覆盖成六个星号",
        "修复 设置页自动保存遇到另一个窗口刚改过配置时，不再用本页旧表单覆盖对方；后台刷新配置时，正在输入但还没保存的字段不会被清空；点「重置数据」后其他标签页会立即停止写入，旧配置不会写回",
        "修复 「前缀缓存保活」开关和设置页表单同时保存时会发两条请求、偶尔互相判成「另一个标签页已修改」、开关自己弹回去；现在只走一条保存链，改完就稳定生效",
        "修复 自检 / 自动修复切换工单时，点「批准 / 应用 / 验证」不会再看错对象、把 A 工单的操作落到 B 工单上；修复提案也不能再偷偷改插件权限、读 `config.json` 或聊天记录，回滚只删这次真正写过的文件，验证超时不会再算「通过」",
        "修复 插件页面只有在扩展已启用且加载成功时才显示入口；面板能用的接口收窄到「自己的面板 + 插件工具」，主进程会剥掉它夹带的控制台令牌，不能再顺手读 API Key、改配置或重置数据",
        "修复 打开协议端 / 便携版目录时不再接受网络共享路径和设备路径，避免 Windows 去连陌生共享、泄露登录凭据；导入扩展包先校验再落盘，坏包不会留下半截文件；锻造台适配 / 升级时会把第三方文件正文明确标成「不是指令」，降低提示词注入",
        "修复 视频 / 图片缓存、语音转文字、B 站下载的本地路径和网络地址重新收了白名单：只能读受控目录、只访问允许的地址，下载前先校验视频号；导出诊断包会脱敏昵称、带签名的链接和密码；节假日查询的天数也有了上限",
        "修复 重建分层记忆时会真正重建全部会话，不会只重建第一批；源文件一时读不到不会再把记忆库清空；正常的旧索引不会再被误当成损坏文件反复隔离；多开更新时两个实例不会互删对方的更新包，取消更新会先停掉解压",
        "修复 壁纸重新录制失败会自动恢复上一段视频；导入轮询超时 / 关页会停掉，不再后台空转；白名单还没加载好时不会拿空配置覆盖服务器上的旧名单",
        "修复 桌宠、已装人设、人设市场、扩展市场的请求都加了超时和「旧响应不覆盖新状态」保护；群发中途点停止会立即停下，不会继续发给下一个目标，被停掉的发送也不会再被当成成功",
        "修复 空白的提醒条目不会再让整条提醒调度停摆；图片尺寸头损坏时不再让看图崩溃；重复的坏索引副本会自动限量，不再长期占着数据目录",
        "修复 内置技能的一批边界问题：切换安全模式后不再命中旧的安全图缓存、日程的「每隔一天 / 每隔一周 / 下周 / 上周」日期和重复触发更准确（「每隔一天」不再变成每天）、日程文件写失败不会丢原文件、关键词回复只会 @ 触发者、知识梗内容会清洗后再给模型、图片生成限制响应大小并去掉签名参数、计算器限制超长输入",
        "修复 Electron 端打开目录、更新助手、桌宠窗口和启动失败日志的边界：只打开真实存在的目录、只处理校验过的更新暂存、桌宠不再继承系统代理、启动失败只记一行可排查的日志",
        "修复 一键连接时协议端启动后马上退出，会每 1.6 秒重拉一次、48 秒内连拉 30 次；同一接入步骤也会每 900ms 重复登录 / 注入最多 30 次。现在启动只试一次（启动后先等十几秒让它就绪），同一接入阶段最多三次、整轮最多四次，失败后明确停下并说明原因",
        "修复 主窗口加载失败后，浏览器的错误页也会被当成「加载成功」把重试次数清零，结果每 2 秒自动重载、永远停不下来；现在错误页不再清零，连续失败到上限就停手",
        "修复 界面无响应时，「界面没有响应」提示框每 10 分钟又叠一个；上一只框没点掉就不会再弹",
        "修复 网络断开且还有未保存内容时，「需要刷新界面」确认框每 5 分钟再叠一个；点过「稍后」后本页不再自动重复弹",
        "修复 机器人自己的消息在协议端字段为空 / self_id 为 0 时又被当成群友消息，自己跟自己聊起来；现在自己的回显、私聊自聊、同一 mid 的 self 留档、刚发出的同文消息都会被丢弃",
        "修复 拍一拍 / 撤回 / 禁言通知在断线重连后被协议端重放时重复处理：拍一拍重复唤醒、撤回重复触发反撤回、禁言时长越滚越长；现在按会话 + 事件去重",
        "修复 模型或工具失败后自动重跑整轮时，前面已经拍过一拍、点过表情、设过提醒、转发过消息的会再做一遍；现在这一轮做过对外动作就不再自动重试，失败会话的手动重试也会被拦住（重启后仍有效）",
        "修复 同一会话里同一个视频链接 10 分钟内被重复转发、重复下载，第二次还会出现「下载失败」提示；现在按会话 + 平台 + 视频 id 只处理一次，失败会释放以便重试",
        "修复 随机图没配冷却时间时，同一会话两个并发请求会同时下载、同时发两张图；现在按会话占位 120 秒，同一会话同时只发一张",
        "修复 图片生成 / 下载 / 发送共用 120 秒工具护栏时，生成刚超时后台还在下载并发送，模型又重试一次，群里出现两张图；现在总预算压到 100 秒，到点主动收工",
        "修复 0 字节的 node.exe / index.mjs（应用商店占位或下载不完整）被当成可用程序，启动协议端只会弹商店页或立刻退出；现在 0 字节一律拒绝并提示重新下载",
        "修复 功能一览和关键词自动回复在同一轮都被触发时，用户会连续收到两条重复回复；现在同一轮只让先发出的那个说话",
        "修复 自动保存失败提示框每 9 秒叠一层；失败后的自动重试从固定 3 秒改为 3→6→…→60 秒退避，后端长时间不可用也不再刷请求",
        "修复 每小时检查更新时，同一个「发现新版本」浮窗被销毁重建、每小时闪一次；同版本已显示时直接复用",
        "修复 界面加载被主动取消（重载 / 改址）也被当成失败去重试，自己触发自己；现在这类取消不计入自动重试",
        "修复 窗口重建或退出后，迟到的加载重试 / 崩溃重载定时器还会打到旧窗口，可能触发「未捕获错误」弹窗；现在旧窗口的事件和定时器会被丢弃",
        "修复 桌宠启动到一半失败时会留下定时器 / IPC，再次打开可能重复注册；现在失败会完整回收，重开不会叠加",
        "修复 更新助手在结果文件已存在时可能重复执行替换；现在有独占锁和 pending / result 校验，同一轮只应用一次",
        "修复 自动修复报告导出 Word 时，如果模型服务只支持 Markdown 或暂时不可用，以前会把一段 JSON 存成 .docx，用户拿到打不开的文件还以为导出成功；现在会明确提示改用「导出 Markdown」，不再生成损坏文件",
        "修复 AI 收藏表情时，如果图片只有本地路径且转存失败，以前仍会显示「收藏成功」，实际上留下一张发不出去的坏表情；现在会明确报错让你重试，重新收藏同一个表情也会自动补上图片",
        "新增 表情库每天自动留一份备份：主文件被写坏或整文件变成 0 时，会自动从最近 7 天内的备份恢复备注、标签、使用次数和表情清单，不再直接清空重建；坏文件仍会保留一份用于排查",
        "新增 主窗口防倒卖水印：铺在界面最底层，重复显示「倒卖死妈，请支持原作者」，只从空白背景透出，按钮 / 卡片 / 弹窗都在水印上层、不会被水印盖住；低透明度、不挡点击，截图和录屏也会带上；设置壁纸 / 本地背景图后自动隐藏，不挡你的壁纸",
        "优化 补齐一批自绘控件的按下反馈：市场「安装 / 管理」、筛选条、设置下拉、帮助问号、用量条形行、更新报告折叠、自检子导航、大页面窗控等，点下去会有缩放 / 变淡 / 下沉动画；「会话选择 / 会话设置」这两颗跳转按钮会先画一帧按下态（约 16ms）再切页，全屏页内容同时 180ms 上滑（只位移、不整页淡入），设置页选中竖条 180ms 滑动到位，换分区不再重建侧栏，不再“点一下页面瞬间换掉”；另加全局 `pointerdown` 兜底，任何可点区域都有按下反馈；拖动手柄和表格外框不是点击控件，保持原样",
        "优化 动效打磨：主按钮 / 小跳转按钮 / 顶栏页签悬停轻抬，按下更快（70ms），松手 200ms 轻微回弹；主页面切换从 260ms 改为 180ms 入场，全屏页 180ms、会话设置换分区 160ms，整体更跟手",
        "优化 设置页左栏改成 PCL CE 式手感：进入设置时菜单项从左侧 25px 处一项接一项「弹」进来（每项错开 22ms，位移 340ms，收尾轻微过冲）；悬停底色从 80% 放大到 100% 弹出，按下缩到 98%；选中竖条 180ms 滑到新项，切换分区时不再生硬。同一套手感已推广到主舞台二级导航（用量 / 扩展 / 工具 / 连接 / 桌宠）、「会话选择」与「会话设置」全屏页左栏：跨分区切页 / 打开时逐项弹入，同一分区内切子项只挪高亮、不重播；悬停底色 80%→100%，选中蓝条从中心长出；存档 / 记忆页左侧会话行也同步获得悬停弹出与选中蓝条",
        "优化 动效性能：本机是软件光栅化，页面切换 / 全屏页不再做整页透明度和缩放，只保留 2~6px 位移；选中竖条从 top/height 改为 transform（不再逐帧重排），全局按下反馈不再缩放整行 / 大卡片；设置左栏入场从 500ms 缩到 340ms、错峰从 28ms 缩到 22ms，悬停底色 200→170ms、选中蓝条 240→180ms；设置切分区只让卡片 140ms 错峰淡入、不再移动表单外框，并自动回到分区顶部",
        "优化 顶部栏连点：点当前已激活的页签不再重复拉数据 / 重渲染；切到其他页签不再每次强制同步回流，快速连点更稳，不再出现「点了没变化但卡一下」",
        "修复 左侧栏切换「技能下载 / 插件下载 / 人设下载 / 已安装」时右侧会跳一下：子页切换不再播整页 4px 位移，只换内容；顶部一级页签仍保留入场动画",
        "修复 插件权限清单的检查可能被一个「./」前缀绕过：路径写成 `./plugins/x/plugin.json` 时，新增高危权限、改入口、改插件 id 的拦截会全部失效；现在路径先归一化再判定",
        "修复 自检与自动修复的几个边界：清单带 BOM、或插件入口写成 `dist/index.js` 时，会被误判成「改了插件入口」而拒绝，或者干脆跳过加载冒烟；node 路径不对、被杀软拦住时也不再被当成「入口挂起」判失败",
        "修复 正常插件可能因为一句提示文案被拒：`if (process)`、`Boolean(process)`、名字叫 process 的函数参数，都被当成「偷取全局对象」；现在这些只读真值的写法放行，`@electron/remote/main` 这类子路径则补进了黑名单",
        "修复 密钥框会把以 6 个星号开头的真实令牌剥掉前 6 位（OneBot 令牌可以是任意字符串），保存后连不上还没有提示；现在只有「整串都是星号」才当作占位。另外修复工单回滚时若某个文件被再次修改，只跳过它、其余照常还原，不再整笔拒绝",
        "修复 点「会话选择」「会话设置」会先卡一下才出现：之前为了先播按下动画，硬等了 100 毫秒才切页；现在按下立刻切、按下态照旧可见，页面不再有那段空白停顿",
        "修复 插件只要在帮助文案里写一句「不要 import node:fs」这类示例，装完就会被判「导入了高危 Node 模块」而加载失败；现在只有真正写在代码里的导入才拦，文案里的示例不再误伤（真的读写文件、退出进程仍然会被拦下）",
        "修复 电脑正忙时（杀软在扫盘、同时开着很多程序），自检里的正则搜索可能把正常的关键词误判成「会卡死进程」并拒绝执行；现在超时会再确认一次，只有确实每次都卡住才拦",
        "修复 清理消息编号之后，正在等待或运行中的会话可能记着错误的触发消息，重试时把别的消息翻出来再回一遍；现在编号重排不再就地改，重试能准确定位原来的那几条",
        "修复 消息上限设成有限值时（老配置默认 2000），积压的未读消息可能被当成旧消息裁掉——既不会回复也找不回来；现在优先保留未读，先裁已读的旧记录",
        "修复 存档连续写失败（磁盘满 / 被长期占用）超过约两分钟时，那批消息可能在退出时被漏掉、或被内存淘汰后从磁盘读到旧内容而消失；现在放弃自动重试后仍会在退出前最后写一次",
        "优化 市场界面动效：左侧栏的选中条改为滑动跟随，同一分区内切技能 / 插件 / 人设市场时 180ms 滑到新项；选中项图标轻弹一下；右侧首屏卡片 170ms 错峰淡入，同一份市场 / 人设数据只铺一次，重复回包不再重播动画、不再闪一下；市场卡片悬停时左侧字母块轻微放大并歪一点，长列表更有手感",
        "优化 其他左侧栏切换动画：连接 / 自检 / 桌宠 / 存档 / 记忆的内容块做 150ms 淡入上移；只动内容块，不整页位移",
        "优化 顶栏一级页签切换：白色选中胶囊不再瞬间消失 / 出现，而是 200ms 从上一个页签滑到新页签；窗口缩放或字体变化后会自动重新对齐，不挡点击、读屏仍能读出当前页",
        "优化 会话首页与零碎交互：从头像、「开始对话」到两个小按钮依次弹入；点头像旁的刷新时图标转一圈；登录后的 QQ 头像第一次加载会淡入，不再从默认企鹅「啪」地换成照片；关闭首页提示条、搜索框冒出清空按钮时也有淡入淡出；「开始对话」启动等待时按钮底部有一条 2px 高光扫过，不再只靠整体变暗",
        "优化 提示与浮层：底部轻提示消失时，剩下的会 180ms 平滑补位，不再往上跳一格；消息右键菜单、设置搜索下拉、更新报告里旧版本的展开都有 120~150ms 的落位淡入；机器人上线 / 掉线时，左侧状态圆点会轻弹一下，不再只是颜色瞬间切换",
        "优化 用量页排版：内容区放宽，趋势图和右侧读数都更舒展；趋势图拔高到 300，底部不再空一大截；按模型 / 按插件时右侧读数不会再撑出大卡；顶部「今日」与「搜索」改成左右分布，页头更清爽",
        "优化 用量页切换手感：指标 / 时间范围改成两段胶囊，选中蓝块会滑动；切范围不再把整块看板压到 72% 透明度，改成「· 更新中…」轻轻呼吸；缓存命中率中间数字跟圆环一起滚到新值，数值表展开也有淡入",
        "修复 用量页在「按天」和「按会话 / 按模型 / 按插件」之间来回切时右侧闪一下：隐藏的面板第一次显示 / 切回时会把整块淡入动画从透明重播，列表越大越像闪；现在两块面板都保持不透明，只保留左栏选中条滑动和图表数据自己的动画",
        "修复 用量页顶部迷你趋势线的最右端：蓝线现在完整铺到卡片最右边，不再提前收住；去掉了线尾的描边动画——那条动画的最后一帧偶尔重画不到末端，才会出现「右侧一小段先出现又消失」；末端会被裁掉一半的圆点也一并去掉",
        "修复 用量页切到「今日」时顶部估算成本卡片会变矮：今日没有按天趋势，迷你曲线整块被隐藏，Hero 跟着缩了 45px；现在保留曲线的高度，四个时间范围的顶部卡片一样大",
        "修复 重启软件后第一次点「今日」会卡一下：今日统计此前没有提前加载，第一次点击要等后端汇总；现在进入用量页时会和近 7 天并行预热今日数据，之后点今日通常直接命中缓存",
        "修复 用量页点「全部」时趋势图偶尔闪一下：切范围会把整张折线图重建，旧的面积淡入 / 线条描边 / 圆点渐显在「全部」这种密集数据下会先消失再浮现；现在图表重建即终态，面积、折线、圆点都不再重播入场",
        "优化 细节动效：用量页 KPI 副标题 / 「N 天」标签数值变化时轻淡入，可点击表格行悬停有平滑底色，手动「重算中…」按钮轻呼吸；市场安装完成 / 待确认按钮状态切换时轻弹一下",
        "优化 其他界面动效：连接「检测中…」和自检「扫描中…」按钮轻呼吸，全屏页左栏选中图标轻弹，自检页签下划线颜色平滑过渡",
        "修复 插件 / 已安装模块页切进来时卡片只让前 8 张淡入、后几张直接出现，像展开到一半；当时先改成所有卡片统一 3px 轻托起、不再整块透明（12-08 已恢复为全部卡片错峰淡入，见最新条目）",
        "优化 能力与工具分类展开：分类列表改成原地 0fr↔1fr 高度过渡、箭头旋转，不再整块重建；右侧提示词预览在桌面宽度吸顶，展开多个分类时不用滚回顶部",
        "优化 记忆页切页不再整块重建：从别的页面切回「记忆」时，左边会话列表不再整块重画、选中高亮不再闪一下；记忆内容、整理状态和详情照常更新",
        "优化 左侧菜单切子项不再重播弹入动画：在「会话 / 存档 / 记忆」「连接 / 自检 / 桌宠」「技能下载 / 插件下载 / 人设下载 / 已安装三项」之间切换时，左栏只更新选中项，不再整栏重建、一项项弹进来；跨到别的分区仍保留原来的入场动画",
        "修复 技能 / 插件页切进来时顶部会跳一下：原来标题、按钮和两排筛选会被整块重画最多三次，再叠上页面入场位移，顶部肉眼可见抖一下；现在数据没变就一次都不重画，工具列表后台加载完也不再抢着重画，搜索、筛选和拖动排序照常好用"
      ]
    },
    {
      "version": "0.4.9.6",
      "date": "2026-11-29",
      "items": [
        "新增 技能 / 插件页搜索框：按名称、id、说明、目录、工具名和加载错误搜索，和「生效 / 已关 / 加载失败」「内置 / 第三方」筛选同时生效",
        "优化 首页更新报告改为默认全部展开，不用再点一下才看到本版改了什么",
        "修复 系统时间往回跳（自动校时 / 手动改表）后，部分功能会安静地停住：群友印象一直写不进去、前缀缓存不再落盘、表情档位和清单不再更新、壁纸导入轮询空转；现在时间异常时也会继续正常工作",
        "修复 壁纸页点「刷新」或返回设置后，上一份壁纸列表偶尔又闪回来，把刚看的页面盖掉",
        "修复 在设置页拨「前缀缓存保活」后，左侧快捷开关还停在旧状态，要等重开设置才跟手",
        "修复 开发工单页遇到一次超慢请求后，旧状态可能盖掉新进度、界面停在旧内容；现在超时会自动重开轮询",
        "修复 配了多个模型账号时，轮换偶尔会连续两次用同一个账号、另一个闲着；现在会严格轮流",
        "修复 搜索词或网页正文正好在截断位置是 emoji 时，会出现半个乱码字符",
        "修复 新版刚推送、安装包还在上传时点「一键更新」只提示「已是最新」，让人以为更新坏了；现在会明确说「新版本正在发布中」并给出「去下载」手动安装入口",
        "修复 应用内更新失败后重启回旧版却什么都不提示；现在会弹窗说明失败原因，部分文件没还原时会提示保留 .update-old 备份",
        "修复 聊天存档被写成一片空白后，机器人从此再也存不进新消息、重启就丢历史；现在会隔离坏存档并自动新建一份继续记录",
        "修复 图片缓存索引损坏后整个图片缓存永久停用、每次看图都报错；现在会隔离坏索引并自动重建",
        "修复 记忆整理遇到限流或模型故障时，每条新消息都重跑一整轮整理，把请求额度打满、主对话也跟着卡；现在失败后 30 分钟再试，遇到限流立即收手",
        "安全 插件自带面板不再继承控制台权限，无法读取主模型 Key、改配置或重置数据；第三方插件也不能再调用内置的自动修复 / 开发工单等内部能力",
        "修复 手动重试失败的会话时，恢复出来的那批消息可能又被挤掉、永远不再回复",
        "修复 整理聊天记录编号后，会话的重试快照没跟着更新，可能回复错对象或重复回复",
        "修复 机器人判断\"是不是在回复我\"时只看触发消息的前 400 字，被回复的那条常被漏掉",
        "修复 你 @ 机器人时如果那段话太长被截断，机器人看不到 @ 的内容；现在会直接带上那条摘要",
        "修复 群发消息中途窗口被关掉后，\"发送中\"状态卡死，关闭按钮和 Esc 都失效",
        "修复 导出数据包时个别文件读不出来会生成一个空文件，看起来导出成功实际数据丢失",
        "优化 自动识别协议端时只检查前 6 个端口，账号多时可能选错端点",
        "优化 一次取图超过 20 张时不再静默丢弃，会告知实际取了几张",
        "修复 长回复某段发送失败后重试，已发出的前几段又会重发一遍（这个上一轮的修复其实没生效，这次真的修好了）",
        "修复 磁盘写不进去时界面照样提示「已保存」，重启才发现设置全还原；现在会明确告诉你没写进磁盘",
        "修复 提醒内容与刚发过的话相同时，那条提醒被悄悄跳过却标记成「已提醒」，从此再也不响",
        "修复 人设市场加载出错后，页面卡在「正在连接」、刷新按钮也点了没反应，只能重启",
        "修复 会话正在运行时点「唤醒」毫无反应，现在会告诉你在忙",
        "修复 人设「使用」连点第二次没有任何提示",
        "修复 发布到市场失败（被网关拦截等）却提示「上传完成，待审核」",
        "修复 关掉技能/换人设后重启又变回去，现在写入失败会提示",
        "修复 删除群友印象失败仍然报「已删除」，重启后印象又全部回来",
        "修复 机器人明明发过言却对你说「我最近没发过言」",
        "修复 被屏蔽的群友的历史消息仍会被塞进上下文",
        "优化 群友印象较多时，提示词里注明「以上为节选 / 另有 N 条未列出」，机器人不会误以为只知道这些",
        "优化 会话列表超出条数时给出真实总数；附件超过上限时告知有几个没接收",
        "修复 暂停机器人、提交连接密码时，若服务端返回异常页面会被误判为成功（以为暂停了其实还在回复）",
        "修复 清空聊天记录、标记已读、撤回消息、删除消息在极端情况下没落盘，重启后状态回退",
        "修复 主模型偶尔失败后，机器人可能从第 4 轮起彻底不说话（每轮都白试主模型、把请求预算烧光）；现在会记住刚才是哪个模型不通，直接用能用的那个",
        "修复 未读消息积压很多时，明确 @ 机器人也可能被永远忽略；现在判定范围和取消息范围一致了",
        "修复 记忆整理只保留最早的一段，下午和晚上的对话记不进去；现在优先保留最近的",
        "修复 记忆整理超时后仍能继续编辑，手写内容会被随后的整理整份覆盖；现在会拦住并提示先刷新",
        "修复 群里重名时印象可能记到另一个人头上；现在同名多人不再自动合并",
        "修复 群友印象没带 QQ 号时名字被替换成数字；现在保持原名",
        "修复 长回复某段发送失败后重试，已发出的前几段会再发一遍（刷屏）；现在不会重复",
        "修复 撤回一条消息后原样重发会被当成重复静默丢掉；现在撤回后可正常重发",
        "修复 引用或 @ 信息异常时整条回复发不出、还会锁住发送配额一分钟；现在不再连累后续消息",
        "修复 上下文太长时明明有更大窗口的备用模型却一次都不试；现在会试，裁剪也能多救一轮",
        "修复 单条特别长的工具结果无法裁剪导致整轮失败；现在能截短",
        "修复 长消息按字节切分会把组合表情、国旗切成两半；现在不切碎",
        "修复 会话设置的「参与」开关显示的状态和实际是否回话对不上；现在直接显示当前实际状态，并提示加入白名单会影响其它会话",
        "修复 会话卡片把 token 总量标成「输入」与详情页对不上；存档底部「已显示全部」容易误读为总数",
        "安全 自动修复生成的新扩展里用 node:https、process[\"exit\"] 这类写法能绕过危险检查：现在两道安全闸用同一套规则，危险补丁一律拦下",
        "修复 自动修复工单批准后基文件被改动，补丁会套错行还显示验证通过：现在基文件一变就退回重新提案",
        "修复 多文件扩展的自动修复一直验证失败、工单反复重来也过不去：现在会把未改动的配套文件一起带上验证",
        "修复 扩展升级备份落到错误目录、回滚时找不到上次版本：现在备份与回滚用同一处已校验的目录名",
        "优化 开发工单新一轮对话不再受上一轮「工具快用完、请收尾」提醒影响，也不再把跨轮截图覆盖掉；读超长单行会明确提示没读完",
        "修复 升级扩展时目录里带符号链接或 con/nul 这类名字会让程序卡住或报怪错：现在链接会跳过、非法目录名直接拒绝",
        "优化 体检报告在数据目录被重定向时不再写错位置、扫不到会话却报「全绿」；自动修复落地改成先写临时文件再替换，断电不会留下半截源码",
        "修复 桌宠在宿主拿不到空闲时长时会静默停止自动陪伴，道具交接在缩放为 0 时也可能停在旧位置；开发模型弹窗文案多一个右括号的问题一并修好",
        "修复 改备注后机器人最长半小时仍用旧名称呼，同一人在上下文里冒出新旧两个名字。现在改完立即刷新记忆里的显示名",
        "修复 测试版更新判断反了会把更旧的预发布版当成新版本装回来，造成版本降级。现在按正确的版本先后判断",
        "修复 机器人照着存档把整条「[图片]」「[引用 张三：你好]」剥成裸字发进群。现在自己的归档标记原样保留",
        "修复 拍一拍超时重试会让对方被拍两下。现在超时不重发，只有明确失败时才换一种方式补发",
        "修复 添加会话时可能把已有白名单整份清空：配置没加载好就点添加、或同时改白名单，原来会删掉服务器上的旧名单。现在轮到执行时才读最新配置",
        "修复 连点「+」会叠出两个「添加会话」弹窗，关掉一个另一个还压着；手动填的号已经在白名单里时按钮计数也会多算。现在不会重复打开，计数也按实际新增算",
        "优化 添加会话与「选择群 / 好友」改成可滚动头像卡片行：长群名不再被截断，可多选，重新拉取不会清掉已勾选项",
        "修复 用「选择群 / 好友」改白名单时会悄悄删掉机器人退过的群、预加群等存量项，或提示「已保存」但实际没存上；协议端给的空号 / 非数字号也会写进白名单，弹窗打开失败会留下关不掉的遮罩，清空确认连点还会叠框。现在存量项保留、非法号过滤、立即落盘，失败也能重试",
        "修复 会话筛选分类错乱：一条很久以前失败、后来正常的会话会一直挂在「出错」，同一聊天还会算进多个分类、数字加起来超过「全部」。现在按最新一次状态互斥分类",
        "修复 设重复提醒时「每周 20:00」被当成周二、「每两周 / 每隔一周」变成已过期的一次性提醒而永不触发。现在都能按正确时间重复提醒",
        "修复 不同群的消息可能编号相同，以前会让另一条消息几分钟内被当成重复吞掉，引用或转发时还会串出别的群内容。现在按会话区分，不再误判",
        "修复 群名片特别长（60 字以上）的用户 @ 机器人时，机器人假装没看见、不回复。现在长名片也能正确识别",
        "修复 把同一个人的两条记忆合并后，原来的印象会被旧快照覆盖、整份丢失。现在按最新内容整理，合并后记忆仍在",
        "修复 主动开话题或手动喊机器人时若正忙，3 秒后的重试会把唤醒方式丢掉，那句话再也说不出来。现在重试仍记得原来的唤醒方式",
        "修复 网络根本连不上时发图片或表情，会被误当成「已发出」，重试又被去重拦下，看起来像丢图。现在连接超时会正常走补发",
        "修复 长提醒分片中途失败重试时，已发出的部分会再发一遍。现在重试不会重复已发的内容",
        "修复 热重载插件后机器人工具大批消失、要重启才恢复。现在热重载不再误删新注册的工具",
        "修复 导入插件时选中超大或层级很深的目录会让程序卡死甚至内存耗尽。现在遍历到上限就立即拒绝",
        "修复 改了模型价格后用量成本可能三小时都不变：远程价表同一批模型改价、或改了全局单价/官方表开关，成本缓存都识别不到变化。现在一改价就按新价格重算",
        "修复 群里发「2 * 3 * 4」这类带空格的乘法会被吞成「2  4」：现在空格写法和 2*3*4 一样完整保留，真正的动作神态标记仍会清理",
        "修复 搜索结果页里出现一个异常的数字编码就会让整次搜索失败：现在坏编码原样跳过，正常结果照常显示",
        "修复 机器人整理群友记忆时，如果模型只回了一串空白，会把原有印象整份清空：现在这种异常结果直接保留原印象",
        "修复 超长消息或长印象截断到一半的 emoji 会变成乱码：现在按完整字符截断，长文本和记忆段都不再出现半个表情",
        "修复 配置里留空或写成 null 的延迟/概率/优先级被当成 0：可能导致消息立刻触发、主动开话题永久关闭、插件顺序突然提前。现在留空按默认值，填 0 才按 0 生效",
        "修复 体检工单自动刷新卡死后重启会叠出第二路轮询：旧请求迟到时不再打断新链，避免页面越刷越卡",
        "修复 计算器遇到「1,2」这类输入会算出莫名其妙的结果，随机图插件也没把图片位置告诉调用方；现在两者都按正常结果返回",
        "优化 后台统计与日志的几处边角：日志过大时截断不再写坏文件、用量先复制再落盘、同步等待改成不卡界面的退避、缓存不再每条消息都写盘、视频探测缺工具时不会每次重试",
        "修复 控制台和桌宠窗口重载时偶发把新窗口当成旧窗口处理导致界面卡死，壁纸场景窗口导入失败不再拖垮整个程序，桌宠页面资源改动后能真正生效",
        "修复 会话详情偶尔加载失败、时间显示空白、会话列表越用越卡等前端边角",
        "修复 发进群的内容被静默改写丢字：消息里出现数学乘法（2*3*4）或加粗标记（**真的**）时，以前会被当成「动作神态词」整段吞掉。现在只清真正的神态标记，正常内容原样发出",
        "修复 GIF/动态 WebP 图片的压缩完全失效：以前对动图压缩必然失败且悄无声息，最大能把 20MB 原图塞进请求体。现在会压成一张正常大小的图",
        "修复 多窗口同时开控制台时设置互相回滚：A 页保存的设置会被 B 页用旧配置悄悄改回去。现在 B 页会拉到最新配置",
        "修复 体检里的「模型逐个审」一直返回「审完 0 条」：这个功能在上一轮加固后悄悄失效了，一次模型都没调过。现在恢复正常",
        "修复 搜图 0 条时乱猜原因，还会建议用户「关掉内容安全过滤」——而真实原因可能只是标签没收录或被质量标签滤掉。现在如实说「大概率是内容分级过滤」，并明确提示不要关闭内容安全保护",
        "修复 被屏蔽的群友没真正消失：翻历史消息、打包转发聊天记录这两个入口以前能绕过屏蔽名单，把屏蔽者的发言读出来、转发出去。现在与其它入口同样过滤",
        "修复 看图工具把网页当图片喂给模型：图床返回 200 但内容是防盗链页时，以前会拼成 data:text/html 发给视觉模型，轻则模型看乱码、重则整轮请求报错。现在按文件内容识别，不是真图片就拒收",
        "修复 整包安装扩展会和「锻造适配」打架：草稿正在跑几分钟的适配时同时安装整包，会装进去适配到一半的半成品，甚至把正在写的草稿整个删掉。现在与锻造页同一把锁，忙的项明确提示稍后",
        "修复 「主动开话题」概率填 0 不生效：以前填 0 会被当成 25%，机器人照样时不时搭话。现在填 0 就是彻底关闭",
        "修复 桌宠出错后永久打不开：窗口创建阶段一旦报错，桌宠再也无法启动，控制台点「重新打开」还会假装成功（实际什么都没发生）。现在报错如实收尾，重试能真正拉起来",
        "安全 签发「自动修复」票据、删除扩展模块这两步现在要求控制台凭据，与其它敏感操作同一口径",
        "修复 一批模型名（如 xxx:free 结尾的免费变体）被误拆导致成本算成 0 的问题",
        "修复 提醒可以设到几年后永远不触发、一直占着列表：现在最远只能设到一年内",
        "修复 一条超长的粘贴/转发消息能撑爆上下文导致整轮报错：现在单条过长会自动截断并注明",
        "修复 随包的图片压缩工具损坏时静默失败且无任何日志：现在会明确告警",
        "修复 非中文系统的电脑上「关闭便携 QQ」会误报失败：现在会复核进程是否真的退出",
        "修复 更新下载到一半被中断后，残留的临时文件不会被清理：现在启动时会自动回收",
        "修复 更新包缺少校验和时要等用户退出应用之后才被拒绝（回滚重启、全程无解释）：现在下载阶段就直接拒绝",
        "修复 体检页工单轮询的「自动复活」保险从来没生效过：链路真停摆时只能靠手动刷新页面。现在看门狗能真正拉起，请求挂死超过 90 秒也会自愈",
        "修复 配置文件被写坏（数组字段变成字符串）时设置页直接白屏：现在坏掉的覆盖会被忽略，保住默认结构",
        "修复 插件能力徽章不刷新：改了工具开关、出了新警告后进入模块页，页面显示的还是旧徽章",
        "修复 搜索结果里中文标题显示 &#20013; 这类乱码、同一链接重复出现、「真的搜不到」被误报成「引擎改版」",
        "修复 局域网共享路径（UNC）的表情包发送兜底失效、OneBot 规范的 async 应答被误判失败、记忆印象里的换行被用来伪造别人的印象行等几处边角",
        "修复 会话页的「等待中」倒计时在列表不可见时仍每秒空转，长开控制台白白耗电",
        "优化 打包与发版脚本的三处边角：补丁复制文件状态解析、通配符转义、压缩失败时的临时目录清理",
        "修复 清除 HTTP 令牌后请求仍带着旧令牌：现在清空就是真的清空，不再偷偷回落到另一个令牌",
        "修复 跨服务商使用专用模型时，可能把主服务商的密钥发到第三方服务器；现在绝不混用密钥",
        "修复 社区屏蔽名单在服务器只回部分结果时会被整份替换，已屏蔽的骚扰号被悄悄解除；现在只增不减",
        "修复 反馈和金句上传遇到网络返回异常页面时会提示「已上传」并删掉草稿，实际什么都没传上去；现在只在确认成功后才提示",
        "修复 金句上传会把本机图片的完整路径发出去，现在只传文件名或图片内容",
        "修复 工具返回内容超出上限时只加了句提示、内容照原样发给模型，现在会真正截断",
        "修复 扩展修好后重新启用仍被熔断停用几分钟、找不到自救入口；现在重新启用即恢复",
        "修复 扩展重新加载失败时后台任务被启动两次的问题",
        "修复 远程价格表返回空内容时把本地已有价格清空、且不再重试的问题",
        "修复 远程价格覆盖后丢掉峰谷时段与图片计费规则、成本算少的问题",
        "修复 模型名大小写不同时自定义价格不生效、两处成本显示不一致的问题",
        "修复 远程价格表里出现特殊键名时被当成有效价格条目的问题",
        "修复 屏幕捕捉在显示编号匹配失败时按序号猜屏幕，多屏热插拔后可能给模型看错屏幕",
        "修复 解压更新包时遇到指向自身的符号链接会无限递归，导致安全检查拿到不完整的清单",
        "修复 设提醒时「一个半小时后」被排到半小时后、「两周后」被排到今天：中文数量词识别漏了几种写法，现在都能算对",
        "修复 重复的日程在暂停、禁言或离线期间每天堆积一条提醒，恢复后一次性连发；现在推进日程时会先撤掉旧提醒",
        "修复 群里问「你是QQ群机器人吗」或写「apiKey: 填你的密钥」这类正常内容时，回复被误判成泄密而静默不发。现在只拦真正的密钥",
        "修复 机器人追问「确认要发言吗」之后，接下来的正常回复还可能被当成补发内容反复审查，最坏被拦下不说话。现在审查范围限定在该轮",
        "修复 安装标识写盘失败时每次启动都算一个新实例，导致用量和版本统计虚高。现在写不进去就跳过这次上报",
        "修复 打开外部链接失败时会在日志里记成致命错误、污染崩溃排查现场；现在如实记一条普通失败",
        "修复 内嵌网页里的框架能绕过外链白名单加载任意站点，现在一律拦住",
        "修复 窗口状态文件里写了字符串 false 时每次启动都被最大化，现在按真假值正确识别",
        "修复 合并转发里的图片看不到了：协议端用常见的字符串格式回传转发消息时，里面的图片、表情会被整段丢掉，机器人完全看不到。现在两种格式都能正确识别，图片和表情都保留",
        "修复 转发消息可能一次塞进几百张图：以前只限制文字条数、不限制图片数，一条转发就能让机器人排队下载几百张图、占满缓存。现在图片数量也设了上限",
        "修复 图片链接返回的其实是网页时被当成图片：有些图床会返回 200 但内容是一张网页，之前会被缓存下来发给视觉模型。现在按文件内容识别，不是真图片就拒收",
        "修复 图片缓存读一次失败就全废：文件被杀毒软件短暂占用一次后，程序会认定索引损坏、之后所有缓存图都读不出来，只能退回已过期的直链。现在会自动重试恢复",
        "修复 导入或回滚聊天记录后，机器人最长半小时还在用旧记忆回答问题。现在导入完成立即生效",
        "修复 改了模型、关了某些工具后，启动时预热的内容还是旧的，预热白做、第一次对话变慢。现在预热前会重新核对当前设置；半分钟内换模型也会重新预热",
        "修复 插件显示「生效中」实际却没生效：只声明了能力却没实现的插件会被当成依赖满足。现在如实判定，缺能力会在插件页显示清楚",
        "修复 热更新插件后默认实现被偷偷换掉：重新加载会让另一个插件顶到第一位，行为突然变化。现在保持原来的顺序",
        "修复 更新程序时可能误判「程序已退出」，在程序还开着的时候替换文件导致损坏。现在会正确区分「没权限查看」和「真的退出了」",
        "修复 停止协议端时谎报成功：结束命令返回成功就当作停掉了，其实进程可能还活着。现在会再确认一次进程是否真的退出",
        "修复 关闭便携 QQ 时界面卡住最长 15 秒：等待结束命令时把整个界面堵住了。现在改成不阻塞的等待方式",
        "修复 更新解压时卡在「正在解压」不动：解压工具挂起后一直等不到结果、也无法取消。现在加了超时，并且可以取消",
        "修复 打开目录失败会让程序崩溃：资源管理器启动出错时没人接住错误，还会告诉界面「打开成功」。现在会如实报错",
        "修复 主人 @机器人时专属人设不生效：插件读错了记号的字段，导致叫机器人时没切换到对主人的说话方式。现在恢复正常",
        "修复 群名片里伪造主人标记能混进权威身份：有人把名字改成带主人 QQ 号的样子，就会被当成主人。现在名字里的假身份标记一律清除，只认系统判定",
        "修复 全部响应模式下被「拍一拍」打断后历史记录少一半：一条拍一拍会让机器人只带 20 条历史，而同批被 @ 却带 40 条，前后矛盾。现在统一按全部响应处理",
        "修复 系统提示超长裁剪后仍然超预算、自定义提示词里的名字被错误替换成整段角色设定、以及带下划线的密钥标记没清干净被写进配置等几处边角",
        "优化 让前缀缓存保活的说明和实际设置一致：界面以前写「默认关闭、不确定别开」，实际却是开启且会后台联网，现在如实说明，可随时关闭",
        "修复 电脑时间被校准、或系统恢复到旧时间后，一批功能会永久卡住的问题：按钮点了没反应、桌宠和悬浮小窗失灵、登录向导停在\"密码错误\"、被禁言的群机器人一直装聋、程序甚至打不开。现在这些地方遇到异常时间都会自动恢复，不再静默停摆",
        "修复 用量与缓存命中率报表不再误报：上游偶尔不返回缓存数据时不再被算成\"完全没命中\"；命中率归因也不再拿无关记录编造数字，体检结果更可信",
        "优化 缓存命中率更稳：控制\"群友印象\"刷新频率，减少记忆内容变化导致的重复计算；聊天断线后第 2 次请求仍能稳定复用缓存",
        "修复 一次唤醒里\"轮次快用完\"的提醒连弹 3 次、挤占正文的问题，现在只提醒一次",
        "修复 设置里的几类令牌不再明文发给页面：模型、机器人、Webhook 等独立令牌字段只保留「是否已设置」标记，控制台令牌仍照常显示",
        "修复 中文输入法选完候选词后那一下回车被当成确认：对话框不会误提交，桌宠和开发工单的聊天也不会误发送",
        "修复 两个标签页接连改设置时，旧页面拿着过期配置把新改动整份回滚的问题",
        "修复 壁纸目录名带方括号、花括号、#、@ 等字符时预览打不开、动态壁纸导入失败",
        "修复 电脑时间被自动校准后工具开关可能长期不生效；扩展反复热更新后旧能力残留的问题一并修好",
        "修复 扩展连续失败被暂时停用后，早先发起的旧调用成功又把停用状态悄悄解除",
        "修复 部分设置接口收到异常格式的数据时报服务器错误、把内部错误详情显示出来，或把奇怪字段写进配置文件",
        "修复 用中转站调用 DeepSeek 模型时思考参数没发对，以及价格表把布尔值当成价格显示",
        "修复 OneBot 连接短暂断开重连后在线时长被重新计时的问题",
        "修复 特殊写法的本机地址可能绕过安全拦截、访问到内部服务",
        "修复 恶意压缩包里中文或 GBK 编码的文件名解析错误导致安装失败；会话索引也不再可能读到会话目录以外的文件",
        "修复 市场服务返回非标准错误内容时不再反复重试；退出登录的账号不再留在列表里",
        "修复 桌宠在电脑时间回拨后不再自动说话；长驻运行的用量统计跨天与缓存累积口径一并校正",
        "修复 记忆搜索在未指定会话时不再跨群翻找；记忆片段缓存遇到时钟回拨也不会长期停在旧内容",
        "优化 自检工具遇到恶意的灾难性正则不再把界面卡死；发版选基线和重命名文件漏删旧文件的问题一并修好",
        "修复 连接页连续快速点白名单开关会丢掉最后一次设置；保存中按 Esc 不再把弹窗卡死",
        "修复 界面卡死后会自动退出的问题：界面无响应时弹出的提示框以前超时会直接把程序关掉，正在进行的群聊记录可能来不及保存。现在提示会自动消失、程序继续运行，并真正尝试恢复界面",
        "修复 后端短暂重启后界面不再实时更新：服务临时返回错误时，会话、记忆、日志、壁纸的实时推送会永久停住，只能手动刷新页面。现在会自动退避重连",
        "优化 隐私更干净：更新说明、预览数据和开发文档里残留的真实号码与昵称已全部换成示例值，一个不留",
        "修复 杀毒软件占用文件时群友印象被清空：记忆文件读失败（文件被占用/无权限）以前会被当成空内容回写，把之前的印象整份抹掉。现在读失败就只读保护，原内容原样保留",
        "修复 取消收藏的表情又自己回来：表情同步的清理开关以前会被随后的磁盘合并整份撤销，删掉的表情仍在列表里、还在往群里发。现在清理会真正生效",
        "修复 跨域跳转时贷款凭据可能外泄：从短链接跳到第三方站点时，登录 Cookie 因为是首字母大写写法没被剥掉，会随跳转带出去。现在按大小写不敏感处理",
        "修复 小屏幕上窗口关不掉：换了小分辨率或高缩放的屏幕后，窗口被撑得比屏幕还大，右上角的关闭按钮够不着。现在窗口尺寸会按屏幕夹住",
        "修复 手动换壁纸被旧结果覆盖：拉取壁纸和用户点选恰好发生在同一瞬间时，过期的远端结果会把刚选好的壁纸改回去。现在用序号守卫，不再看毫秒",
        "修复 令牌换一把后插件面板失效：在浏览器里重新生成控制台令牌后，已经打开的插件面板还带着旧令牌，里面所有请求都报未授权。现在面板会实时读取新令牌",
        "修复 emoji 开头的昵称头像显示成方块：会话设置里头像首字会把 emoji 劈成两半，现在按完整字符取",
        "修复 重置数据后旧群列表可能复活：重置进行中若还有会话在收尾，退出时可能把刚清掉的群列表写回来。现在重置后不再注册新会话",
        "修复 解除群屏蔽过几分钟又被挡回来：不用管理密钥解除屏蔽时，刚写下的豁免会被随后的同步立刻抵消。现在只有真正重新拉黑的号码才清豁免",
        "修复 扩展改写中途刷新页面把草稿锁死：长任务期间刷新页面，草稿会被锁到程序重启，再操作一直提示\"正在处理\"。现在锁有超时兜底，异常占用会自动释放",
        "修复 用量统计的部分边角：小额度分类调用开思考时不再把额度抬得过高而触发报错；24 小时滚动窗口的统计口径也更严谨",
        "修复 桌宠状态写盘失败界面看不见：配置文件被占用导致保存失败时，界面一直显示\"无错误\"。现在会把落盘失败明确显示出来，且只在真正保存成功后才记时间",
        "优化 发版门禁补上内容检查：打包前的安全检查以前只查文件名、不查文件内容，含真实号码的包也能通过。现在会扫描包内文字，手机号、邮箱、真实群号一律拦截；同时修正了几处检查规则，减少误报",
        "修复 补丁包不再夹带测试文件：测试样例里可能有示例号码，以前改动过的测试文件会被打进补丁一起发布。现在补丁只含真正要分发的代码，并补齐了中文文件名的编码设置",
        "优化 看门狗自愈更连贯：放弃自愈后不再每十分钟重复弹同一个框，静默期结束会真正重试；托盘、双击等在窗口重建间隙唤出主界面也不会再意外退出",
        "修复 界面有时候会莫名其妙变大变宽：误按缩放快捷键或触控板捏合会把整个页面放大，会话卡片跟着变大、看着像布局坏了，而且会一直保持。现在页面缩放锁定为 100%，不会再被误触改变",
        "修复 整包导入后点「回滚」会抹掉真实消息：导入之后群里继续收发的新消息，以前会被回滚一起清掉，或连整个会话文件都删掉。现在回滚只撤销导入的内容，导入后真实产生的消息完整保留",
        "修复 用量统计几处算错：常驻软件跨零点后最长 3 小时显示昨天的数字；老会话的调用次数少算；自定义价格写对了却不生效；同一会话跨天重试被重复计费。现在都按正确口径统计",
        "修复 设置保存偶尔丢最后一笔输入：打字还没落盘就切走分页时，补存失败会让那一下改动消失。现在补存成功才切换分页；清空密钥后点「显示」也不会把旧 Key 悄悄填回来",
        "修复 群友印象与存档的几处数据问题：文件被占用时不再用空内容覆盖；换模型/改配置后工具开关不再最长 90 秒才生效；记忆不会因为同轮重复注入同一条旧事而白烧 token",
        "修复 开发工单与扩展锻台的几处卡壳：请求失败后「继续修改」的闸门清单不再凭空消失；双击「放弃升级」不再报错盖掉成功状态；状态连不上时不再误报「插件未启用」；导出报告期间不能再误删工单",
        "修复 勾选模型弹窗切厂商或搜索时勾选被清空、拖入文件后关窗不提示未保存、选新提供商后仍按旧提供商拉模型等界面问题",
        "优化 存档大群不再周期性卡顿：群详情每 15 秒全量重建上万个节点的毛病改掉了，消息没变时跳过重建；断网加载失败后恢复也不再永久停在错误提示",
        "优化 发版与安装包更可靠：整包导出文件名不再同分钟互相覆盖；打包超限会明确声明缺了什么；发版检查补上内容级隐私扫描；内置模块与设置页的几处边角一并加固",
        "修复 扩展安全检查的一处绕过：在模板字符串里用特殊写法藏起注释，能让危险模块导入躲过审查。现在这类写法一律拦住，装扩展前的安全检查更可靠",
        "修复 恶意壁纸可能偷看本机文件：创意工坊壁纸的预览图路径做了严格限制，不能再指向壁纸目录以外的地方",
        "修复 开发工单能翻到审批票据的问题：搜索、查找、列目录三条路径都挡住了内部审批数据，模型不会再读到不该看的票",
        "修复 群里发链接的几个小毛病：中文分号分隔的两条链接现在都能识别；链接后面跟中文注释或括号不会再拼进网址、导致同一个视频转发两遍",
        "修复 拖入文件后打不开附件的问题：桌宠对话窗与控制台的拖放取路径改在正确的一侧处理，不再误报\"版本不支持\"",
        "修复 换 Key、清 Key 与负号 QQ 号记忆的几处边角：掩码不会被当成真 Key 保存；负号账号绑定的待办能正常提醒",
        "优化 安装包可以正常打出来了：此前内部工作目录被误打进包、隐私检查误把第三方示例当作个人信息、以及压缩工具选错，都会让发版卡住；现在一键打包直接通过",
        "修复 导入扩展包失败时会把已有草稿一起清空：现在导入被安全拦下（例如包里含可执行脚本）时，你之前写好的草稿内容原样保留",
        "修复 打开会话详情时「系统提示」和「本次输入」两栏有时消失：现在详情慢慢加载时不会先用空内容占住位置，两栏都能正常显示",
        "修复 系统时间被校准后的一批静默失灵：扩展连续失败后长时间不恢复、机器人迟迟不主动发言、批量检查提前停不下来、聊天存档短暂读不出来后一直不重试——现在时间往回调也不会卡住"
      ]
    },
    {
      "version": "0.4.9.5",
      "date": "2026-11-20",
      "items": [
        "修复 覆盖安装后双击没反应的问题有了兜底：启动自检判「版本不一致」时不再一律拒绝启动，只有更新源比本体还新才当成半覆盖拦截；本地版本信息与本体对齐",
        "修复 一次杀毒软件占用文件就能让整群聊天记录消失：读取存档失败（文件被占用/无权限）以前会被当成「新会话」返回空内容，下一条消息到达时整份覆盖原文件。现在会先做一次短退避重读，仍失败就拒绝写入并明确告警，历史原样保留；会话归档写入失败会中止并换槽，不会留下半份归档",
        "修复 今日用量被清零：用量文件读取失败时以前当成「新的一天」用空账覆盖，当天累计直接归零。现在读不出来就跳过本次结算，账本不受影响",
        "修复 群友印象与图片缓存被空内容覆盖：记忆文件、图片索引读取失败时不再用空对象回写，原文件保持不动；损坏的索引改名留证而不是每次启动重扫；消息仓写失败会退避重入队，读失败锁定并隔离孤儿消息，绝不整份覆盖主文件",
        "修复 账本两处会丢账：追加记录前先确认文件以换行结尾（崩溃留下的半行不再连带吞掉下一条）；同一会话重试后即使总 token 不变，调用次数与工具计数变多也会更新那行",
        "修复 双开导致群里重复回复：启动较慢时（冷启动 + 安全软件扫描）以前会把「活着的锁」误判成残留并接管，两个核心同时连协议端。现在只有「进程比锁更新」才算残留；心跳也改成原子替换，另一个实例不会读到空锁就删掉",
        "修复 暂停之后会话永久不可重试：点「暂停」中断的会话以前被记成「出错」，之后再点重试又会变成「已中止」，从此再也点不动。现在暂停按「已中止」收尾，重试链路正常",
        "修复 桌宠「直接对话」在并发已满时假失败：提示「稍等一下再发」，但消息其实已经入库，几秒后还会被真实发送器跑一遍。现在没真正跑起来就把这条消息收回，不会再出现「重复回答」或「发到 QQ」",
        "修复 手动重试会在群里发两遍：重试时按时间窗把消息翻回未读，会把「运行期间已经被回复过」的消息也算进去。现在只恢复该会话当初的触发批（按消息 id 精确恢复）",
        "修复 同一条会话的消息可能倒序入库：引用、语音、合并转发需要等待协议端返回，期间后到的普通消息会先入库，历史顺序与「最近 N 条」都会失真。现在同一会话的事件按顺序串行处理",
        "修复 桌宠透明窗口「只显示第一帧就冻结」：默认 100% 不透明度时不再反复调用系统层设置（那条调用会让透明窗口失去逐像素透明），启动与状态同步都不再触发",
        "修复 关窗即退出被悬浮窗挡住：关掉主窗口后悬浮窗还开着，退出事件根本不触发，机器人继续在群里说话而用户以为已经关了。现在按设置显式退出",
        "修复 自愈重启会丢一次消息：自动重启走的是硬退出，待写存档与窗口位置全被跳过。现在退出前先落盘",
        "修复 工单详情会串台：快速点两条工单时，先点的详情后返回会覆盖后点的，面板显示 A 的改动、按钮实际操作 B（删除时还会删错快照）。现在按代际号丢弃过期响应，连点丢弃草稿也不会再发两次",
        "修复 插件设置里的嵌套密钥明文外泄：账号池里每个账号的 Key 这类非顶层字段以前会原样出现在接口响应里。现在读侧统一打码，写侧把「六个星号」还原成原值，不会把 Key 覆盖成星号",
        "修复 插件面板的数据通道补上令牌校验：@data 以前只校验来源、不带令牌的请求一律放行，本机其它进程可以直接下载开发工单对话、自动修复补丁与插件私有存储。面板 iframe 由主进程注入令牌，使用无感",
        "修复 生成扩展的闸门被两种常见写法绕过：`const { env } = process` 与 `process['getBuiltinModule']` 现在与点号写法同等拦截；自动修复侧的同一张规则表已同步",
        "修复 扩展准入闸还能被注释绕过：在 `import` / `require` 的 token 之间插一段注释（例如 `import/*x*/{readFileSync}/*x*/from/*x*/…`）以前能装进来，现在先做字符串感知的注释剥离再判定；反引号说明符、`process['getBuiltinModule']`、`module.require`、动态 `require`/`import`、`\\u`/`\\x` 转义说明符也一并拦住",
        "修复 扩展准入闸的更多绕过：re-export（`export * / {x} from`）、裸包名依赖、无空格 `import`/`require` 现在都会追到实际被引入的文件再判定拦截；此前只按点号/空白写法匹配，等价写法可以把危险模块带进来",
        "修复 技能市场下载链接可能被 `javascript:` 伪协议利用：市场返回的 `downloadUrl` 现在先断言只允许 http/https，再进 `href`；同时补上市场列表请求 15 秒超时、控制台窗口标题版本号、`curve-sim` 第三方脚本的完整性校验",
        "修复 接多种 API 时的图片输入判断：探测图从 1×1 改成 64×64（避免被尺寸校验误拒）；鉴权/限流/内容审核/模型名错误不再被误判成「不支持图片」，明确 text-only 才判 no-vision；本地无 Key 端点也能扫描，Anthropic/Google 无 Key 时不再发空鉴权头、额外路由头全协议透传；识图模型挂在别的提供商下时按它自己的探测结果判定；模型配置弹窗恢复「检测图片输入」按钮",
        "修复 诊断助手的只读工具能读出审批票据：自动修复与扩展工坊的票据目录不再允许读取，只读工具不能再把「人工确认」绕过去",
        "修复 几处数据与权限边界：表情文件读取改为允许式白名单 + 真实魔数校验（私钥/凭据/非图片一律拒收）；记忆注入的昵称、活跃话题与梗库内容做控制字符/伪段头清洗并加不可信分隔；壁纸导入路径越界检查；`/api/composition` 不再回传本机模块目录；模型错误体里的内网地址/凭据/邮箱统一脱敏",
        "修复 连接与引导的几处边角：协议端 401 时令牌轮换真正有人接；关闭/停止后被在途轮询复活连接的情况已堵住；接入向导输错密码后的 30 秒退避可被正确密码立即纠正",
        "修复 导入/迁移与媒体边角：导入/迁移遇到空值或写失败不再报「成功」；记忆重置写失败会如实上报；日程写盘失败会回滚并报错、tick 写盘前按 id 合并（不再出现重启后消失/幽灵提醒/旧数据覆盖）；关键词回复发送失败不再吞掉冷却；桌宠对话标识写盘失败会告警；视频读取预算不再把 .part 半截文件算进去；表情隐藏名单坏文件会留证（不再让已删表情自己回来）；抖音下载清理与畸形 GIF 不再让整轮失败",
        "修复 自定义更新源地址与 IPv6 判定：更新检查的地址走统一校验（不再能指向内网）；更新包解压的符号链接逃逸也纳入检查；`fe80::8.8.8.8` 以及 NAT64 内嵌 IPv4 的写法不再被当成公网放行",
        "修复 导入的两处账目问题：同一个包重复导入会让遥测累计永久翻倍，现在按「来源 + 数据快照」去重；记忆重置原来操作的是已废弃的数据布局，等于空跑，导致导入后该群长期记忆停更",
        "修复 用量页「调用明细」工具计数双算：被「保留会话文件数」裁掉的会话，其工具调用次数会经「对账补差」和「逐会话补回」两条渠道各加一次（实测 web_search 5 次被算成 8~9 次）。现在统一只走逐会话补回，每个被裁会话只算一次",
        "修复 跨零点会话的搜索次数双算：会话文件按「开始日」归日、账本按「结束日」归日，跨越午夜且带搜索的会话会在逐日对账时两头各补一次，窗口总量凭空翻倍。现在按窗口级预算封顶：宁可少补、绝不双补",
        "修复 「最近 24 小时」口径吞窗口外的量：窗口开始之前的账本记录会被整条补回，窗口起点所在的那一天还按整天对账，24 小时数字凭空多出大半天。现在逐条按记录时刻过滤、半天包含的日子跳过对账，且该范围不再走按日快照路径",
        "修复 被 Skill 否决的工具调用虚增计数：before-tool 否决的调用没有真正执行，却仍计入搜索次数与调用明细、写进会话存档，把用量页的工具/搜索计数撑大。现在三处一致跳过，模型仍能从工具结果里看到否决原因",
        "修复 自动修复与扩展升级的落地安全：重复点「通过并落地」不再把「改动前」的备份覆盖成「改动后」；升级备份改成临时目录完成后再落名，失败不会留下半份备份被回滚选中；回滚中途失败的恢复分支原来恒不执行，现在会真正复原",
        "修复 补丁更新中途失败会弄丢文件：先备份改名、再复制新文件的顺序下，复制失败会让该文件既不在安装目录、也不在回滚账本里（下次启动直接报缺文件）。现在先在账本里登记再复制",
        "优化 缓存不再无限长：图片缓存会清理「有文件、没索引」的孤儿，文件名加长避免万级缓存下撞名；头像缓存加 256MB 总量上限；视频缓存会清掉中断下载留下的 .part 残片，时长探测也不再因为随包只有 ffmpeg 而退化成「取前 7 秒」",
        "优化 表情与触发判定更准：收藏表情支持带 # 的消息号（提示词里就是这么写的，以前必然找不到）；转发聊天记录里的「@机器人」不再算叫你；表情库同步默认不再物理删除本地条目（协议端「没给满」不等于「已经到底」）",
        "优化 换了小屏幕之后窗口不再比桌面还大：恢复窗口尺寸时按最大屏可用区夹住，右上角的关闭按钮不会再够不着；多屏截图在系统不返回屏幕标识时也能按顺序兜底",
        "优化 设置页跳转不再「左栏动了右栏没动」：搜索直达、健康卡「去设置」统一走同一条切换链路，不再被「自动保存在途」的守卫挡掉；开发工单的轮询在离开工具页后停止",
        "优化 几处看得见的小毛病：昵称以 emoji 开头时头像首字不再显示成方块；壁纸底色不透明度可以调到 0，选完壁纸不会被改回 30%；会话列表不再因为「新来一条」被硬截到 400 条而整块消失；壁纸拉取不再覆盖刚选好的那张；草稿图只允许 http/https；身份卡、安装与试用并发时不再串台",
        "优化 状态轮询与看门狗：状态轮询链在反复保存设置后不再越积越多；看门狗在「放弃自愈」后改为静默 10 分钟再继续探测，页面再次僵死仍有人管",
        "优化 群聊缓存命中率：记忆段改成只增不减的粘性集合（固定 15 人上限，避免窗口缩小时踢掉老成员），并在 5 分钟窗口内冻结文本（可用 `memory.stickyTtlSec` 调整），只在窗口到点或记忆内容真正变化时刷新；两个群同时聊天时预热桶按群隔离、档位也按群记录。繁忙群此前约 19% 的调用会掉到 70–80%，现在这类翻转应大幅减少，且每轮提示词不会因为多留人而明显变长。极端情况下可在 `config.json` 里设 `memory.stickyPrompt=false` 退回旧行为",
        "优化 新装默认人设就能聊得更像人：旧角色卡把回复长度写死成「默认一句话 1~10 字」「能一个字说清就不写整句」，模型稍弱就会执行成每条只回几个字、遇事只回「？」「干嘛」「咋了」，一个会话往往只发一条。现在改成按场景取长度（多数 1~15 字，接梗/解释/回应多人可到 20~40 字），明确「？」「干嘛」只在真的无语或被拍时用，想补一句可以在同一次 send_message 里连发 2~3 条，也不再鼓励为了演「漏接」故意不接。已经存过旧人设的配置会按句子自动升级，用户自己改过的句子不动",
        "修复 纯文字消息被当成「带图」：系统为防伪造会剥掉消息开头的方括号标记，结果把平台自己的「[图片]」「[拍一拍]」也剥了，模型只能靠编号猜，出现过「本人吗→我是啊」「啥子→你发个图给我看看」这种接不上的回复。现在图片/语音/视频/拍一拍标记改为按真实消息类型重新生成，群友自己写的方括号仍然会被剥掉；过去状态里也写明「编号=消息id、[图片]=真有图」",
        "优化 搜不到不再当成「对方在编」：模型以前会对没搜到的东西下结论（「这名字听着就假」「编都编圆了」），被反驳后又立刻改口、还补细节，看起来很没逻辑。现在只允许说「我这边没搜到，可能关键词不对」；查到相反证据就直接认，但只复述证据里有的，不补细节",
        "修复 解压后双击没反应：之前的完整包用了 `--exclude=data-*` 这类通配打包，把 `src/data-dir.js` 和 undici 的 `data-url.js` 一起删了，主进程一启动就加载失败；而启动链最外层只写日志、不弹窗，所以看起来像双击没反应。现在改成白名单式打包（`scripts/make-zip.mjs`），打包后自动跑两遍完整性检查、不过就不产出；启动失败也会弹一个明确的错误框，告诉你用完整包重新解压并去看 data/logs。覆盖安装也会兜一层：启动时检测 `resources/app.asar` 残留（它会让 Electron 忽略新解压的代码），并核对两次事故里被误删的关键文件；最稳妥的做法仍是先彻底退出程序、别点旧文件夹里的快捷方式，再把新包解压到干净目录、只把旧的 data 拷过去",
        "修复 启动失败不再两眼一抹黑：程序会在 data/boot.log 留一行启动记录（时间、exe 路径、架构、Electron 版本、自检结果）——没有这个文件，说明 exe 根本没被系统放起来（杀软/SmartScreen/32 位/Win7）；安装目录不可写（Program Files、只读盘、杀软受控文件夹）会直接弹窗让你换普通文件夹；旧版本还在托盘时会提示先退出旧版本，不会再看起来像「双击没反应」",
        "说明 发版与自检加固：内置模块指纹基线重新对齐（改过代码没重算基线的模块会被信任闸拒绝加载）；发版前体检补上「测试目录被清空」的兜底，输出里重复的「门禁 C/门禁 D」前缀也修掉了；另有控制台注入并发、保活/图片生成定时器回收、记忆索引键归一化等纯内部加固，详见 CHANGELOG",
        "修复 设置改完立刻切分页可能丢最后一笔输入：一次保存还没结束时又改了设置、随即切换分页，后一笔会被排到当前保存之后，等它落盘时表单已经换成新分页，旧值无处可读。现在在途保存期间会先把新改动记下来，当前保存一结束立刻补存，确认读完旧表单后才重建分页；保存失败时也不会切走，等重试成功再切",
        "修复 清除 API Key 可能清错服务商：在「模型与密钥」里把模型目录切到另一家后，「清除」仍按打开弹窗时的旧服务商去删，新 Key 没清掉、旧服务商的 Key 反而被删（随后全部 401）。现在与显示/保存共用当前选中的服务商；「隐藏」也不再请求后端，后端不可用时明文不会留在屏幕上",
        "修复 市场安装失败后按钮卡在「安装中…」：安装/校验要几十秒，期间搜索或换分类会把列表重建，失败时改的是已经被替换掉的旧按钮。现在会按最新列表把按钮恢复成可重试；回到市场页也会重新对齐暂存区草稿，不会一直显示「待确认」",
        "修复 会话选择页里的跳转被「返回原页」顶回：在全屏会话页点「去设置 / 去连接 / 就绪圆点」时会先切页再关全屏页，关闭逻辑又把页签还原回会话。现在这次程序化跳转会跳过还原；删除会话也不会再清掉你在请求期间刚点开的另一条会话",
        "修复 会话页的几处状态残留：关闭全屏页再进来时搜索框看着是空的、列表却还按上次关键词过滤；右栏在会话列表晚到时一直停在「还没有记录」；工具卡「查看原文」每轮刷新都会自己合上。现在搜索词随关闭清空、列表到达后右栏自动补建、展开态按「会话 + 序号」记住",
        "修复 人设与预览串台：在会话设置右栏删除/编辑人设后列表不刷新，之后的使用开关还会画到后台隐藏的人设页上；关闭人设预览后，晚到的请求会把浮层重新弹到当前页面。现在操作后重画到当前可见的列表，关闭预览会作废在途请求",
        "修复 取消人机验证后上传一直卡住：验证实例没有销毁，下一次验证只入队不弹窗，整场都停在「请完成人机验证…」。现在取消后会先销毁实例再服务下一个；上传弹窗在验证等待期间被关掉时，也不会再静默把模块传上去",
        "修复 自检与自动修复的几处串台：对话审查在询问期间重新扫描或切页，发送按钮会永久停在「分析中…」、输入框草稿也会丢；「批准并应用」在换票据和写盘之间切到另一条工单时，会出现「票据是 A、写入按 B」；「让模型适配」后上一轮的「我已知悉」勾选仍然生效。现在按钮按最新节点恢复、草稿进页面状态、一次动作锁定一个工单且忙时不能切换，适配后需重新确认新增的闸门项",
        "修复 壁纸与记忆的几处丢状态：重新录制动态壁纸失败会把当前壁纸永久降级成静态图；刷新壁纸页或机器人在别处换壁纸会冲掉手打了一半的目录/白名单；拉取群成员时切群，A 群的成员表会画进 B 群；编辑印象/备注连点会叠出两份弹窗，保存读到的是下层。现在失败会回滚、未保存输入会保留、成员请求按群校验、弹窗只读自己那份",
        "修复 桌宠与用量页的显示竞态：开发工单窗的失败提示不到 2 秒就被轮询的「待命」盖掉；桌宠对话窗的旧快照会把刚发出去的消息冲掉；用量页插件统计的旧范围超时后会把新范围的表格替换成错误文案，百分比数字在连续渲染时会「先到终值又掉回中间值」。现在错误保留 8 秒、快照带代次号、失败分支同样校验范围、数字补间加代次",
        "修复 Esc 一次关两层与输入法误提交：设置里展开下拉时按 Esc 会先关掉整个弹窗；白名单「选择群」上压着确认框时 Esc 会把选择器一起关掉；技能设置改了一半按 Esc 会直接丢弃。现在 Esc 只关最上面那一层，技能设置有未保存改动会先确认；各处「回车提交」也补了输入法组字判断，用回车选候选词不会误发",
        "修复 运行中会话自动展开可能卡死界面：一条非选中的运行中会话触发自动展开时，会同步引发列表刷新并再次进入自动展开，形成递归（极端情况下上千个并发详情请求）。现在先把「已处理」记下来再触发选中；被「用户接管」的 60 秒窗口跳过时也不再反复重试抢走你正在读的会话"
      ]
    },
    {
      "version": "0.4.9.4",
      "date": "2026-11-15",
      "items": [
        "新增 安装出问题时不再让你干瞪眼：覆盖安装后双击没反应、闪一下白屏这类「装坏了」，多半是新旧文件混装、运行库没进包或关键文件被截断——以前界面上什么都不出，只能去翻日志碰运气。现在启动第一步先做安装完整性自检，发现缺依赖、版本错配、文件异常会弹出明确的提示框，告诉你怎么彻底退出重装、怎么保留数据覆盖安装；万一启动逻辑本身加载失败，同样给你一句看得懂的原因",
        "优化 用量与成本页整体重做：顶部一个超大成本数字，旁边排开模型调用、输入 Token、搜索次数、缓存命中率（环形）四个关键读数；下面按天趋势、按会话、按模型、按插件四块统一成同一副版式，右栏常驻「当前视图」结论卡和成本诊断卡（峰时成本占比、成本集中在哪个模型一眼看懂）；页头「?」收着全部计算口径说明",
        "修复 自动更新的一串坑：下载到一半网络断了会一直傻等，现在检测到停滞自动重试；没有校验和的更新包直接拒绝安装，不再「闭眼装」；中途取消或断电留下的半截安装标记会自动识别清理，不用手动删文件；安装成功之前，用于回滚的备份不会被提前清掉；万一装失败回滚，这次更新新增的文件也会一并收回，不留垃圾",
        "修复 更新进度说没就没：更新按钮会被页面的定时刷新整块冲掉，点着点着按钮就消失了；设置页重渲染后下载进度也丢。现在两者都固定住了，更新期间状态一直看得见",
        "修复 被安全软件误伤后永远回不到显卡加速：渲染进程被安全软件拦杀时，软件会自动切到兼容的软件渲染模式保命——但这个降级一旦写进配置就没有回头路，哪怕后来一切正常，也永远用不上硬件加速（实测有一台机器就这么挂了 8 天）。现在连续 3 次健康启动（启动后一分钟内没有任何崩溃）会自动恢复硬件加速；同时记录这台机器见过的崩溃历史，真有问题的机器不会被「恢复→崩→再恢复」来回折腾。另外正常退出时渲染进程的关闭也不再被误计为崩溃",
        "修复 搜索与抓网页的次数大量漏记：日度汇总漏算搜索数的补差条件，历史会话文件又被滚动清理，两边一叠加——实测「近 7 天」只记到 14 次、实际 48 次（漏了七成），「近 30 天 / 全部」漏得更多，而且新装用户第二天就会开始漏。现在快照、归档、工具账本三个数据源取最大值、只增不减，跨零点的长会话也能正确归到发生的日子；升级时旧账就地补齐，已经记下的数不会被改小——而且只补计数、成本一分不动，不会出现「历史成本自己变小」",
        "修复 成本被低估还装得像模像样：模型不在价格表里时单价按 0 算，几天的 0 叠出一个「看似正常」的小数字（比如 ¥3.14），很容易当成账单依据。现在只要有用量但查不到单价，页面会明说有多大比例没算进成本、去哪里补价，不再装作算清了；中转站等自定义渠道的模型也不会再被静默套上官方价格——渠道加模型的组合按你自己的价算",
        "修复 模型名写法不同就套错价：同一个模型在价格匹配、视觉文档、前端价格镜像等五处的名字归一化规则原来各算各的，模型名里带斜杠、空格、中文渠道名、全角半角混写时可能查不到价（按 0 算）或静默匹配到别的模型。现在五处收敛成同一套规则：全角半角、多余空白都归一，前缀匹配有边界——glm-5 不会再抢先命中 glm-50 的价（模型名带版本号小数点的区分清楚了）",
        "优化 改了价格，统计跟着变：以前每天的成本在生成日报时就把当时的单价固化进磁盘，之后改自定义单价、刷新价格表都不联动，要等好几天甚至永远不生效。现在价格指纹参与日报判据，改价后下一次刷新就按新价重算；历史日按当时的价格诚实标注「已锁价」，不会悄悄追溯改账",
        "优化 左栏「下载」入口改名「扩展」：这一页其实是「市场 + 已装管理」，叫「下载」名不副实；自检页、安装引导、失败提示里的「去下载 → 已安装找插件」等全站指引文案一并跟随，不会再照着旧名字找错地方",
        "优化 窗口可以缩得更窄：最小宽度从 960 降到 900——原先最小宽度比窄窗紧凑版式的触发点还宽，紧凑布局在桌面上永远出不来；默认窗口大小不变，日常使用无感",
        "优化 暗色主题的灰色小字看得清了：次级文字的颜色在背景上对比度只有约 3.5:1（可读性标准是 4.5:1），标签、说明、计量这类灰字一直偏糊。现在提到 5.2:1 达标，仍是中性蓝灰、层级关系不变；顺带把全站 10 像素的最小字号统一升到 11 像素——软件渲染下 10px 笔画发糊，徽标、标签、说明文字都更清晰",
        "优化 大页面快速滚动更顺滑：全局滚动监听里有一处「每滚一下就把整份 DOM 翻一遍找展开的下拉菜单」的判断，自检页这类大页面快速滚动时是看得见的主线程开销。现在改成开关变量的即时判断，绝大多数滚动帧直接返回；有菜单展开时收起行为和原来一致",
        "修复 升级可能把 21 天用量历史塌缩成 3 天：如果新版用「版本号变了就清空重算」的方式迁移账本，实测会不可恢复地丢掉 18 天，而且空掉的日子永远补不回来。现在改成原地转换：先备份旧账（.v1.bak），逐日换算不删任何一天，失败自动退回旧格式，重复启动也不会重复转换",
        "修复 切换聊天对象时右栏闪一下：右栏的「加载中…」占位和错误提示以前会直接覆盖整个右栏骨架——中间有一帧只剩裸文字，数据到了再整块重建一次。现在占位只写进当前选中会话卡的卡体里，骨架、会话头、其它卡片、滚动位置全都不动；重挂后的入场动画也直接呈现终态，不再淡入一遍",
        "修复 切时间范围时数据台整页闪烁：原来每次切换都换骨架屏、重播全部入场动画（大数字淡入、折线重描）。现在每个范围的数据都有缓存（来回切换秒出），页面原地更新数值层——只有真实变化的部分会动，其余纹丝不动",
        "优化 图表切换全程连贯动画：切范围、切指标时，三张条形图原位伸缩、名次变化时行与行上下滑动归位（不是闪现重排）；顶部成本、调用、Token、搜索四个大数字统一滚动到新值；右栏诊断卡同样是数字滚动加占比条过渡，不再整卡重建。开了「减少动态效果」的系统设置时全部直达终态",
        "修复 条形图长度显示错误：按会话、按模型的条宽和入场缩放原来双重叠加——第二条起实际长度只有真实值的平方（50% 的条显示成 25%），越往后错得越狠；插件排行没这个问题，同一页两种脾气。现在统一按真实宽度渲染",
        "修复 刷新失败时旧数据伪装成实时：点「刷新」后端没响应时，页面继续显示旧数字和旧时间戳，一个字都不提。现在点击立刻进入「重算中…」状态，失败会在页面顶部挂一条非阻断提示（写明当前看到的是几点的旧数据，带重试按钮）；自动轮询连续失败也会把「数据更新于」改写成过期警示——任何一次成功都自动恢复",
        "修复 右栏结论与图表口径脱节：切到「成本」或「Token」指标后，同屏出现三种口径的百分比（图表按新指标、右栏结论还在说调用次数）。现在峰值、合计、占比、日均全部跟着当前指标走，永远同一本账",
        "修复 「全部」范围看不到按天趋势：以前只有「近 7 天 / 近 30 天」才显示按天块，「全部」的数据明明有完整按天记录却被整块藏掉，左栏「按天」还跟着置灰切不回来。现在「全部」同样可达",
        "修复 用量页几处边角：区间内一次调用都没有时，缓存命中率不再显示红色的 0.0%（像缓存坏掉了），改显灰色的「—」；命中率说明文字太长被截断，现在完整换行显示；窄窗口下归因面板与主区改为上下堆叠，不再挤破版；快速切换范围时，慢一步的插件统计回包不会再把新范围的数据顶掉",
        "优化 视觉细节归位：按天与按会话两个视图的竖向分栏线统一成同一条、上下端点贯穿面板边缘（原来偏移且长短不一）；数据台与顶部大卡的着色调淡了一半，不再抢数据的视线",
        "说明 发布流程上了三道门禁：打包前强制跑完全部自动化测试——改坏了测试、或打出去的包不是最新代码，都出不了厂；安装包缺运行依赖直接阻断打包——收到的包不会再因为缺文件而打不开；再配合启动自检，「覆盖安装打不开」的几个根因全部有兜底。另外跑测试前强制隔离数据目录，测试不再碰真实用量数据",
        "修复 更新失败时不再甩一句看不懂的话：补丁版本对不上、而发布方又还没传完整包时，以前直接把「补丁基线（0.4.9.3）与当前安装（0.4.9.4）不符」抛到界面上——既不知道发生了什么，也不知道下一步做什么。现在换成「这个版本无法用补丁升级（发布方尚未上传完整安装包），请点下方『去下载』手动安装，或稍后重试」，技术细节只留在日志里给排查用",
        "优化 刚发完版点「检查更新」不会再看半天旧版本号：更新信息走的是 CDN，它对主分支有约 12 小时缓存，发完版立刻点检查常常还是「已是最新」，容易让人以为没发出去。现在手动检查会绕开这层缓存拿最新的；后台的自动检查仍然走缓存，不额外费流量",
        "修复 更新源没推进时不再假装「已是最新」：如果服务器上的版本信息比你现在装的还旧（最常见的原因是发版时忘了同步它），以前界面只说「已是最新」，完全看不出真正原因。现在会明确写「更新源版本（x）低于当前安装（y）：服务器上的版本信息尚未推进，因此不会提示更新」",
        "说明 发布流程再上一道门禁：新增一步发版一致性校验，版本号、更新源、对外发布的版本对不上就拦住不让发——以前这类问题发出去之后才会变成「明明发了新版，用户却说收不到」；同时要求发版前先确认远端标签齐全，避免补丁基线悄悄退回上一版",
        "说明 以后的小版本更新会更快更小：发布流程改成「推一次版本标签，自动生成只含改动文件的增量补丁」——日常修复通常 1~2MB，不再每次下近百 MB 的完整包；补丁带逐文件指纹和基线校验，对不上自动回退完整包，绝不半装"
      ]
    },
    {
      "version": "0.4.9.3",
      "date": "2026-11-11",
      "items": [
        "修复 会话页左栏的群聊有时会消失：群列表之前是从最近的会话记录里现场推导的，而会话记录按「保留最近 120 条」滚动清理——群聊活跃的时段，几个小时就能把安静群的老记录全部挤出去，于是群里没新会话的话，这个群就从列表里消失了（重进界面、重启都会踩到）。现在给出现过的群建了一份持久名册：不管会话记录滚到哪去，聊过的群都留在列表里；最近没有会话的群排在后面并标出来，点开也不会报错",
        "优化 群聊历史窗口的缓存断点更稀：聊天窗口缩到 40 条后，历史块的锚定间隔没有跟着重定标，导致跨块比以前频繁、每次都整块全价重算（就是命中率时不时掉到 86% 左右的那个坑）。现在用三个群的真实消息回放重新定标了间隔；第一版步子迈大了（历史块涨到快 20k token），已回落到峰值 167 行、均值 16k 左右——保底 40 条不变，跨块重算量比修复前降约 6%",
        "优化 缓存命中率不再被思考档位翻转打穿：实测 DeepSeek 的缓存按「思考开关」分账——轻对话档（开思考）与复杂任务档（不干预）各记一本账，群聊里轻档占绝大多数，偶发的复杂请求每次都要全价重算（见过单次命中跌到 11%）。现在复杂档也显式声明思考强度（约等于平台默认），两档合并成一本账，翻转不再有冷启动。仅对 DeepSeek 系端点生效，其他厂商因默认强度不同暂不跟进",
        "新增 思考量按消息轻重自动分配：拍一拍、接一句短话这类轻松场景只给一点点思考，@ 提问、复杂任务才放开完整思考。说话本身不受影响，烧在思考上的 token 明显变少（实测常规对话降四成左右）；设置里可以一键关掉这个分配",
        "修复 偶发「缓存命中率暴跌到 13%」：提示词里有一句随每轮思考档位变化的小字标注，被放在了本该逐字节稳定的位置——档位一翻转，它后面的大段上下文就要全部重算。现在这句改为固定描述，命中率回到 96% 以上，不再出现深坑",
        "优化 被拍一拍时又想戳回去又想说话，一次完成：以前它先戳一下、等结果、再开口，白白多跑一轮请求（界面上能看到 token 翻倍）。现在戳和说在同一次回复里一起做，说完直接收尾",
        "优化 多群同时活跃时切换更省：几个群的角色卡统一成最新版，群与群之间切换时能复用的上下文变多——切换瞬间的缓存利用率从 74% 提到约 86%。提醒：以后如果给某个群单独设人设，角色卡有了差异，切换时的命中率会略有回落，属正常现象",
        "优化 自检日志不再「狼来了」：跨群切换时不会再刷「6/10 段内容变化、断点推到最前」的假告警——这类对比现在只在同一个群的相邻请求之间进行，真有变化时告警行会标明是哪个群",
        "修复 模型配置里切换服务商后，API Key 显示串台：弹窗里的「显示」读密钥用的是打开弹窗那一刻的旧服务商，切换模型后点「显示」看到的还是上一家的 Key；更糟的是显示过的明文会被当成你新输入的 Key 提交——连通性测试立刻报「key 不对」，直接保存还会把旧 Key 写进新服务商。现在「显示」实时跟随当前选中的服务商，已显示的旧 Key 也不会再被当成新输入提交",
        "修复 配了专用图片/视频模型后，读到图或视频必失败：以前只会把专用模型的**模型名**发往主模型的**接口地址**——名字和地址对不上号，服务商直接报错，整轮会话失败。现在会自动按模型名找到它所属的服务商，把接口地址、密钥、协议一起切过去；专用模型就配在主服务商上时行为不变",
        "优化 聊天上下文读取窗口从 80 条收窄到 40 条：单次输入更省，40 条足够接上群里正在聊的话题；私聊同样生效",
        "修复 看到图就忍不住评价画面：以前群里一发图，它多半会复述图里有什么、再补一个比喻或打个分，一眼就是机器。现在默认不看图——只有有人 @ 它、问了图里的东西、或者配文明显在等回应时才看；看完也可以只点个表情、或者干脆什么都不做。「看了就得说两句」这条从行为里划掉了",
        "新增 能给消息点表情：看到有意思的图、截图、成绩单这类「没什么可说、但又想表示看到了」的内容，可以给那条消息点个表情（赞、笑、无语这些），不发言、不插话。这填的正是以前只能二选一的空档——要么硬憋一句评价，要么彻底沉默。顺带修好两处：协议端读不到表情目录时不再每次都干等十几秒（会直接给出能用的编号，也不会再挨个换名字重试），查一条消息被点了哪些表情时，不会因为前几条无效就漏掉后面的有效表情",
        "新增 能撤回自己刚发的消息：说错话、发重了、发出去就后悔，可以撤回。只能撤自己的，撤别人的会被直接拒绝；撤完会提醒它对方可能已经看到，别以为撤了就没事",
        "新增 能给群友的名片点赞：关系近、刚聊得开心时随手赞一个。同一个人一天最多一次，换个群也不会重复打扰",
        "新增 能看群里的荣誉榜和今日打卡：龙王、话痨榜、群聊之火这些现成话题，以及今天谁签到了。冷清的小群没有数据时会明说「没有」，不会对着空榜单硬编",
        "新增 能看群公告和群进出通知：群规、谁申请进群、谁退群了都能查。以前有人问「群规是啥」「刚才谁进群了」，它只能靠猜或者干脆装没看见。协议端把通知包在一层对象里返回时也能正确读出来，不会明明有消息却回一句「没有」",
        "新增 能把聊天记录合并转发：说一句「把刚才那段转给他」，它会打包成一张聊天记录卡片发出去，而不是把内容重新复述一遍。跨会话转发仍然要走白名单开关",
        "修复 分不清「谁对谁做了什么」：拍一拍、@ 了谁、引用的是哪一条，现在都会明确回执。以前它拍完别人，看到自己动作的回显会当成「有人在拍我」，再对着自己的动作回应一遍；发图时 @ 了个不在群里的号，也照样以为叫到了人；引用的是纯图片消息时也会带上消息编号，不再出现「引用了却找不到原文」",
        "修复 表情收藏同步不过来、还查不到原因：日志以前只留一个「请求 500」的数字，分不清是收藏真的空、还是协议端压根没实现那个接口，失败时更是一个字都不写。现在会记下返回体的形状（不记任何表情内容）并说明可能原因；连续失败自动降频，不再每十分钟白打一次，手动刷新和刚收藏新表情仍能立刻重试，恢复后也会记一笔",
        "修复 本机自己访问自己被安全策略一律拦下：默认仍然拦着（防网页把请求打进内网），但设置里打开「允许本机回环」后，127.0.0.1 与 localhost 会放行，局域网地址照旧拦。状态接口也补上了版本号，外部工具查版本不用再靠猜",
        "修复 不打开界面启动时读的是另一份旧配置：以前无界面模式和桌面版把配置、日志、缓存写进不同目录，改了设置像没改、换台机器装好也对不上账。现在两条路径统一，看到的始终是同一份数据",
        "修复 群里发图之后整轮对话直接失败：服务商偶尔会退回一句「只支持文本输入」的英文 400，旧代码认不出这类拒绝，机器人这一轮一句话都发不出来，连缓存保活都被带图请求连累。现在能认出来，自动摘掉图片和视频重发一次（并叮嘱它别假装看过图），文字部分照常回；万一还是失败，报错也换成能看懂的中文，提示先排查视频输入和图片格式，不会让你误以为得换个模型",
        "优化 装扩展这一步终于像「装东西」了：以前从市场点「安装」，跳过去是一整页造扩展的界面——顶上一句「用一句话描述你要什么」，确认按钮压在整屏代码下面，装不了的时候还让你去点一个根本不存在的输入框。现在从安装进来只做三件事：顶部告诉你正在装什么、到第几步，中间是适配进度，底部「确认安装」一直贴在眼前。装过的插件在市场里会显示「待确认」，点它直接回到那份草稿，不用重新下载；批量贴口令时结果清单也不再一闪而过，哪个失败了、为什么，都留在屏幕上",
        "修复 闸门报「5 项阻断」，其实只有 1 个问题：另外 4 项是「因为结构没过所以没检查」，界面上却各占一张长得一样的卡片，把真正要修的那条淹了。现在只算真要修的项数，被跳过的合成一行说明。装不了的时候也不再让一个灰掉的「确认安装」占着最显眼的位置，改成整块红字写清还差几项，点一下就让模型接着修",
        "修复 安装包装完双击没反应：之前几个版本的安装包漏掉了运行必需的文件（解析配置和网络请求要用的），装完程序根本起不来，界面上什么都不提示。现在补齐了，并且打包时加了自动检查——缺文件当场拦住，不会再发半成品",
        "优化 下载和项目主页入口改到 GitHub：以前「去下载」把你送去官方版官网，那边下到的安装包和社区版不配套。现在直接指向社区版的仓库发布页，一键更新失败时手动下载也能拿到对的那份",
        "新增 启动时先自检运行文件：会核对程序依赖的关键文件是否齐全，装坏了、被安全软件删了，会直接告诉你缺什么、怎么修，而不是白屏闪一下就没"
      ]
    },
    {
      "version": "0.4.9.2",
      "date": "2026-11-05",
      "items": [
        "优化 界面统一：会话选择、存档、记忆三页页头改成同一副样式（真实头像＋名称＋群号/QQ 副行），记忆页左栏与存档页列表同款；计数胶囊、空态提示、时间显示口径全站归一；自检页「前缀缓存哨兵」也换成同款卡片。页头文字改用整数像素，软件渲染下不再发虚、不再差半个像素",
        "优化 头像全部走本地缓存：存档、记忆、会话、侧栏、连接页的私聊头像统一由软件缓存（群头像仍走群接口），首次拉取后跨重启复用，不再每张都等 DNS/TLS。缓存会校验图片真伪，坏档自动丢弃重拉，不会一直破图；拉不到时回落到首字或默认企鹅",
        "修复 滚动条出现时页面内容左右跳：各界面预先留好滚动槽，并改成左右对称留槽，位置与以前完全一致；按天/按会话/按模型/按插件切换时，标题行也不再上下跳 6 像素",
        "修复 会话卡空卡体与点按卡顿：空态占位不再被当成会话内容塞进卡体，真没内容会自动补拉详情；反复点同一张卡头不再整块重渲染；补拉失败也能自动恢复，不会永久停在「加载中…」。顺带修好打开「会话选择」时顶栏闪一下",
        "优化 用量页首屏更紧凑：图表指标、时间范围、刷新收到页头同一排；新增「?」把四个区块的说明与计算口径收进弹窗，页面只留图表和结论行。弹窗连点不会叠加",
        "修复 两处搜索框：会话选择页与设置页的提示文字不再被截断，完整说明放进悬停提示；设置页搜索框补了清楚的边框、底色与聚焦高亮",
        "优化 自检页「击穿归因」不再刷屏：同一原因反复触发时合并成一组显示「共 N 次」，改前/改后原文默认折叠，超过 4 类可展开；只取最近 60 次聚合，长历史不再拖慢页面",
        "优化 性能与 CPU：切回会话页/存档页数据没变就不重画（滚动位置与悬停行保留）；两处常驻呼吸动画改用缩放与透明度；桌宠视线跟随从 50ms 放宽到 100ms、位置不变不发；群聊状态事件 120ms 合并一次；顶栏刷新改成先给上次结果、后台更新（735ms → 0.2ms）。桌宠默认改为关闭，已开着的不受影响",
        "修复 指令一览（/help）重启后不可用、日志说「触碰了高危能力」：内置插件的安全指纹没跟源码更新，已重算并全量核对（21 个插件全部一致）",
        "修复 模型报错又冒英文 JSON：补上「内容审核」这类错误的翻译，说明不是配置或网络问题，并给出换说法/换渠道的建议",
        "优化 看图反应更像人：有文字时先接文字、图只作配图；不许给图里角色安性格或打分；被 @ 时回一个字或一张表情也算完成",
        "修复 人设改动不跟版本更新：内置人设模板修正后，你那份副本会在启动时按句子同步，自己改过的句子不动",
        "修复 市场左上角偏蓝色块：去掉那层氛围光，只保留右下角极淡的一层",
        "新增 底层「启动组合」装配：消息仓、会话仓、编排器、提示词等 20 个组件可在 overrides/ 里替换，删目录重启即恢复；覆盖层清单支持开关、排序、依赖校验，非法项明确报错并写日志。不装覆盖层时行为与 0.4.9.1 一致，界面一个像素没改。覆盖层里是原生代码，信任等级等同直接改源码，只放自己写的或信得过的",
        "说明 源码做了一次大扫除与分区：177 个接口从 5000 多行拆成 12 个域文件，1400 行用量统计独立；顺手清掉分区时抄进来的 908 个无用引用和一批历史残留。对外行为不变（接口逐条比对、308 个测试通过），分区中漏改的按需加载路径也已修复",
        "优化 设置页更好找：搜索能直达安全开关、思考强度/工具轮数、前缀缓存、开机自启与托盘；搜「日志」「自检」会跳到工具页并高亮。安全开关单独成块并常驻显示当前状态，回复节奏把思考强度、工具轮数、并发、发网图四个值直接印在页面上",
        "优化 /help 排版：两列对齐改成按内容自然堆叠（整图高度降 23%，不再被 6000px 裁掉）；顶部区分技能与插件并标色，技能在前、插件在后",
        "修复 使用引导滚动卡顿：引导层关掉毛玻璃（其他弹窗早就关了），滚动恢复流畅",
        "修复 更新检查一直失败：更新源仓库已转公开，并把国内可达的镜像配进默认地址；启动静默检查与手动「检查更新」都能正常返回「已是最新」。发版后镜像约有 12 小时缓存，提示可能延迟半天",
        "修复 侧栏机器人头像拉不到时显示破图：补上失败回落，露出默认企鹅",
        "优化 全站字号与圆角有了统一刻度：字号原先散成 29 种（含 11.5 / 12.5 / 10.5 这类半像素值），收敛到 10 / 11 / 12 / 14 / 16 五档；圆角原先 20 多种，收敛到 6 / 10 / 999 三档。以前同级元素总差半个像素、圆角差 1～2 像素，看着\"到处都差一点\"却说不出差在哪。正文 11.5→12、12.5→12，小标题 13→14，个别按钮文字会略大一点，整体更齐整",
        "说明 样式表做了拆分：原来是单个 10601 行、441KB 的 style.css，改一处要在 57 万字符里翻。现在按功能切成七份（基础 / 外壳 / 工作区 / 用量 / 对话框 / 主舞台 / 连接页），最大的一份 140KB。切分严格按原文件行序连续进行，拼接后与原文件逐字节一致（2864 个规则块不多不少），界面一个像素没变"
      ]
    },
    {
      "version": "0.4.9.1",
      "date": "2026-10-28",
      "items": [
        "修复 机器人看图之后回复特别慢（有时候要 9 秒以上）：发出去的一次请求被撑到 **244 万字符**。原因是判断\"这张图要不要压一下\"时依赖的工具（ffprobe）根本没随包发出来，这个判断**从来没有生效过**，所有图都退化成\"原图超过 4MB 才压\"——于是 1~4MB 的图整段跳过压缩，转成文字编码后变成 200~330 万字符直接塞进请求。现在改用自带的 ffmpeg 读图片尺寸，并把压缩门槛降到 512KB；实测同一批图从 265万/333万/177万 字符降到 **37万/37万/8.6万**，最大的那张 11MB 从 1508 万降到 43.6 万。小图（512KB 以下）依然一点不折腾，实测 0 毫秒直接放行",
        "修复 在网盘/杀毒软件刚好占着配置文件的那一瞬间启动，你原来的 API Key、群白名单、人设会被**整份换成出厂设置** —— 因为\"读不出来\"被当成了\"文件损坏\"，备份改名后回落默认值，5 分钟一次的云端同步又把默认值写回磁盘。现在只有文件**真的损坏**才备份重建；只是这一次读不出来时，会先用默认配置把软件跑起来，但**整个会话都不写盘**，磁盘上那份原样留着、重启即恢复。保存时也会如实说\"已生效但没写进磁盘\"，不再假装成功",
        "修复 把包发给别人、或换一台电脑装好之后，桌面上根本找不到桌宠：以前只要软件被迫退回「软件渲染」（显卡加速用不了，或有安全软件拦杀显卡进程），桌宠就会被**静默跳过**，只在桌宠页里留一句提示 —— 拿到包的人不会去翻那一页，桌面上就是缺了这个功能。现在启动的第一秒就会判断「这台机器只能软件渲染、而你开着桌宠」，自动切到能让桌宠显示的模式，**本次启动直接生效，不需要重启、也不需要点任何按钮**；反过来，如果你本来就把桌宠关了，它不会为桌宠改动任何设置（安全选项保持原样），而在桌宠页关掉桌宠之后，先前为它让出的那一项会自动还回来（你手动点过「开启兼容模式」的不会被悄悄改回去）",
        "修复 兼容模式下桌宠明明启动了却一个像素都看不到、桌面上怎么找都没有，而桌宠页只会说「请通过 QQ Agent 桌面程序打开桌宠」，让人以为软件坏了：软件渲染时多给了 --disable-gpu，Chromium 的强制软件合成让透明窗口拿不到呈现面（窗口可见、置顶、内容也都正常，就是不上屏）。现在这条路上不再压 GPU，桌宠能正常显示；万一某台机器上还是被跳过，页面会照实说明原因，并给一个「开启兼容模式并重启」按钮，点一下就能恢复",
        "修复 别人的电脑上装了火绒 / 360 / 电脑管家时，软件会卡在启动画面反复闪白进不去：这类安全软件会拦杀沙箱化的渲染进程，以前只会崩了重载、重载再崩，最多 5 次后放弃。现在连崩 3 次就自动判定「本机沙箱不可用」，关闭渲染沙箱并重启，之后每次启动都直接生效 —— 拿到包的人不用做任何操作。另外显卡驱动有问题的机器上「自动退回软件渲染」这层安全网**从来没生效过**（判断崩的是哪个进程时名字写错了，永远对不上），现在能正常触发，同样连崩 3 次自动退软件模式",
        "修复 开了桌宠之后软件点开就崩溃、进不去：桌宠是 Live2D，起窗口就要 WebGL 上下文，而这台机器只能软件渲染（显卡加速已关），两者撞在一起会让渲染进程直接崩掉 —— 不只是桌宠不显示，主界面和悬浮小窗会一起挂。现在两道保险：桌宠只在真正拿得到 WebGL 时才起窗，条件不满足就跳过并在日志里写明原因，最坏也只是「桌宠不出现」而不会「软件打不开」；用无沙箱方式启动时则自动给 WebGL 接上软件后端（SwiftShader），Live2D 能正常出模型",
        "修复 壁纸页点「浏览…」挑好文件夹之后，输入框一个字都不填、也没有任何报错（桌面桥里同名的方法定义了两份，实际返回的字段名和页面读的不一致）：现在选完就直接填上",
        "修复 桌宠页有时会永远停在「读取中」，之后再也不会自己刷新；插件市场点「安装」遇到上游慢，会永久卡在「安装中…」且按钮点不动了。现在这些请求都有超时，到点明确报错并让你重试",
        "修复 另一个窗口正在改这份草稿时点「丢弃」，界面显示已放弃、草稿其实还在（下次进页面又冒出来）：现在会保留状态并说明原因，不再假装丢掉了",
        "修复 自动修复与扩展锻造台偶尔只是一次超时，却被说成\"插件未启用\"，还引导你去启用一个本来就开着的插件：现在如实说明是\"读不到状态\"，并给你重试",
        "修复 切换兼容模式后重启的那十几秒里，界面会把「正在重启，请稍候…」冲成红色的「读取桌宠状态失败」，按钮还恢复成可点 —— 连点两下就是两个重启请求。现在这十几秒里不轮询、不重绘、按钮锁住，并留了 90 秒兜底（万一重启被安全软件拦下，也不会把按钮永远锁死）",
        "修复 桌宠页状态条会出现「桌宠 显示中」和「桌面窗口 未连接」两个绿点同屏 —— 前者原来只看配置里的开关。现在分成「显示中 / 已开启·等待加载 / 已隐藏」，按窗口是不是真的加载出来了判断",
        "修复 打开存档会一次性把整段聊天记录全拉下来（不传条数就等于\"不限\"），长会话会明显卡一下；另外几处出错时直接甩一串英文的「HTTP 500」。现在默认只取最近 2000 条（存档页自己翻页不受影响），报错改成看得懂的中文",
        "修复 同一份扩展草稿能被两个请求同时改写：同时开两个窗口、刷新一下页面，或者在「自创扩展」页点适配的同时又在「升级扩展」页点对话升级 —— 界面上的按钮明明已经灰掉了，绕过去一样能发，最后谁最后写算谁的、改动静默消失。现在前后端一起拦：后到的那个请求会直接收到「这个草稿正在被适配处理中」，不会再出现\"装进去的东西和检查结论不是同一份\"",
        "修复 表情包里从聊天里收藏的动图，点开详情只剩一张静止的图：转码只给本机已有的动图做了视频版，网络来源的漏了，页面又判不出它本来是动图。现在网络动图也会生成视频版，详情里能正常播放（仍然走视频解码，不会再把界面拖崩）；万一转码失败，也会退回静态首帧而不是一片黑",
        "修复 表情包详情在\"视频和首帧都还没生成好\"的时候是一个破图图标（首次安装、刚启动时最容易撞见）：现在会显示占位提示，不再是坏图",
        "修复 收藏表情时图片只写了一半（磁盘满、进程被杀），会留下一个打不开的坏文件，而且因为\"文件存在\"永远不会重新下载 —— 面板上是破图、发出去是坏图，只能手动删。现在改成写完整后再原子替换，半截文件一律当没有、下次自动重修",
        "修复 用脚本或备份工具改过表情库（stickers.json）之后，只要让机器人备注 / 收藏一张表情，你改的那批就被旧快照整份盖回去了。现在这三条写入路径也会先合并磁盘上的外部改动再落盘 —— 外部新增的一条都不会丢",
        "修复 表情包详情反复开关之后，遇到一次图片链接过期，会一次性冒出十几条「图片加载失败」：每打开一次就多挂一个失效回调、从来不摘。现在每次只保留当前这一个",
        "优化 两个扩展的清单用了同一个 id 时，后加载的会静默顶掉前一个（\"我装了两个，怎么有一个不生效\"）。现在启动日志会明确指出是哪两个目录撞了，改目录名即可",
        "修复 起草 / 升级扩展时，给模型看的「好扩展长什么样」的示例文件丢了：文件搬了家，读取还指着旧位置，失败又被静默忽略 —— 结果不会报错，只是生成出来的扩展质量悄悄下降。现在两处都找，实测能读到示例",
        "修复 「自动修复」本来能改掉约束自己的代码：那条「绝对不许改」的清单在模块搬家后还指着旧位置，等于形同虚设；而且清单比对只认一种写法，前面加个 ./ 、换成大写、用反斜杠，都能绕过去。现在锚定到实际位置（闸门、体检、加载器这几处模型改不到），比对前也先统一路径写法",
        "修复 自动修复 / 锻造台改扩展文件时，那道拦住\"写到扩展目录外面\"的检查，用 Windows 的反斜杠写法就能绕过去（判断里多写了一个反斜杠，实际永远对不上）。现在两种斜杠都拦，正常文件名不会误伤",
        "修复 已装插件的升级草稿显示「待安装」，点下去还会装成第二个副本：暂存区里那些「给已装插件做修改」的草稿，状态原来写的是「待安装」，看着像要装个新的；更坑的是点「确认安装」真的会装成第二个副本（比如 sq-self-2），原插件一点没变 —— 「继续修改」一轮之后再点安装也一样。现在显示「⬆ 更新 sq-self」和「待更新」，点下去是先备份原版再覆盖，装坏了还能回滚；原扩展已经被卸载的，统一按全新安装对待（以前列表、点开、点下去三处说法各不相同）",
        "修复 原扩展已经卸载、只留下升级草稿时，检查标准还按\"改的是第三方扩展\"从宽放行 —— 现在这种情况和界面口径一致，按全新安装的严格标准来",
        "修复 升级 / 起草这类长任务会被界面提前放弃：升级这边后端最长要跑十几分钟（首轮加最多两轮自动修复），而界面四分钟就断开报「升级失败」—— 那次失败是假的，后端还在改草稿，你一重试就变成两个请求同时改同一份。现在前后端的等待时间已经对齐",
        "修复 启动时报「扩展加载失败：扩展锻造台」红卡：软件里同时躺着两份锻造台（一份是早期搬家时留下的旧副本），旧的那份每次启动都被校验拦下、报一次错，然后被新的顶掉。旧副本已清走，这张红卡不再出现（真出问题时仍会照常报，不是把提示关掉了）",
        "修复 自检页「模型设置」填了却不生效：以前勾上「使用独立配置」、把地址和模型填好，保存后界面也说切换成功，实际对话排查仍在用全局模型（费用还记在全局渠道名下）；现在会真的用你填的那一套。顺带说清楚一件事：这套配置同时决定「模型逐个审」「自动修复的提案」「锻造台的起草 / 适配 / 升级」和「开发工单」用哪个模型，填错会一起受影响",
        "修复 自检页「对话排查 → 生成修复提案」点不动：对话区每收到一次回答就局部重绘，按钮只在整页渲染时绑过一次事件，结果第一次问答后所有「🛠 生成修复提案」都成了死按钮（点了没反应），等于断掉了「排查 → 自动修复」的主链路；现在改成事件委托，重绘后照样可点",
        "修复 自检页永久删除开发会话的确认框没标红：删除是不可恢复的，确认键却用普通主色（同文件的删除审计、回滚备份都标红了），容易误点酿成数据丢失；现在统一标红并写明「确认删除」",
        "修复 接收整包「检查并登台」误导：登台后按钮被永久禁用并写成「已登台」，但之后改勾选既登不了台、又会被安装静默跳过 —— 看着登台了实际没装进去；现在按钮可「重新检查并登台」，改了勾选会提示重新过闸，且一个都不勾就点会提示「请至少勾选一个扩展」",
        "修复 技能 / 插件页筛选条的数字对不上：「全部 / 生效 / 已关 / 加载失败」和「不限来源 / 内置 / 第三方」两排数字以前各数各的、永远是整页总量，点了某一档后另一排的数字跟下面实际列出的卡片对不上 —— 现在每排数字都跟着另一排的选中档走，数字 = 卡片数；顺带补上漏掉的第 4 种状态「依赖未就绪」的档位（以前这种条目只算进「全部」，点遍三档都找不到它），没有这种情况时不占位置",
        "优化 插件自己的存储文件（表情库备注、标签、各项配置）从\"直接覆盖写\"改成原子写：以前写盘那一瞬间打开插件面板会读到半截文件而白屏，写到一半崩溃则下次整个存储被当成空的、一把清空。读坏了也会先留一份备份再继续，不再无声抹掉",
        "优化 「升级扩展」列表清爽了，启动也少做几份无用功：系统自检、自动修复、扩展锻造台、开发工单这四样是软件自带、不该出现也升不了级 —— 以前它们混在可升级列表里（选中还会做出一份改了也不生效的草稿），启动时还会被重复初始化两次（先按普通扩展装一遍、再被内置版本覆盖）。现在不再出现在列表里，也不再重复初始化",
        "优化 进度条上的「已用秒数」：适配和升级同时进行时，两条的秒表不再互相把对方停掉（以前后开始的那条会把先开始的停住，秒数就定住不动了）",
        "优化 技能 / 插件列表的默认排序：生效中的排前面、已关闭（含加载失败）的排后面 —— 打开页面先看到能用的；自己拖过顺序的仍按拖动的来",
        "优化 出厂默认开启的技能调整为三个：知识库（梗库）、指令一览面板、回忆工具默认开启，计算器 / 文生图 / 二次元配图 / 日程表 / 关键词自动回复保持默认关闭 —— 全新安装开箱即是这样；已在用的机器不受影响（按你自己的开关状态走）",
        "新增 自动适配看得到进度了：给扩展做适配（含设置页扩展卡片上的「🔧 自动适配」）不再是一行「正在适配…」干等 —— 现在能看到五步走到哪（读包 → 过闸门 → 模型改代码 → 重跑闸门 → 出对比）、当前在改哪个文件、已经改了几处、总共用了多久；模型停下来想改法的那几十秒，秒表照走，不用怀疑它卡死",
        "新增 桌宠直接对话：双击桌宠就能和它聊天 ——「私聊 · 主人」一条专属会话，走的是群里那套真实流水线（同一份人设、记忆、表情包策略和用量预算），但回复只回到窗口里、绝不会发到 QQ 群；你说的话和它的回复重启后都还在（想改回双击开开发工单，去桌宠页或右键菜单里设）",
        "新增 对话窗能收文件了：点输入框旁的 ＋ 选文件，或把文件直接拖进窗口 —— 图片它能看懂（自动收进缓存，和群里收图同一条路），文本直接读进消息（太大截断并注明），exe / zip 这类发不出去的会明说「附件未发送」，一条消息最多带 8 个",
        "修复 桌宠对话重启后「只剩你说的话，回复全消失」：它的回复以前只存在内存里，重启就没了；现在和真实发出的消息走同一条落档链路，重启后完整还原（修复前丢的那些找不回，从此不再丢）",
        "修复 开着 thinking 模式时工具调用第二轮必报 400：新协议要求把模型的思考原文随历史带回，以前整段丢掉 —— 群聊、控制台、开发工单、存档回读全链路都补上了",
        "修复 桌宠「对话」点进「开发工单」就回不去：工单窗头上现在有「返回聊天」按钮，两边随便切",
        "修复 开发工单窗拖不动：三张浮窗里就它没有拖动区，现在按住窗头就能挪（按钮照常能点）；单击弹的用量卡片保持「点一下就收」，不加拖动",
        "修复 桌宠「今日用量」卡片和顶栏数字对不上：以前两边口径不同、卡片还读的是最多 3 小时前的缓存；现在和顶栏逐字段同源，5 秒刷新是真实时",
        "优化 「接收整包」不用再手抄路径：自检 → 打包 / 接收 里，把别人发来的整包 .zip 拖进去或点「选择 zip 文件」就行；手填路径收成一条折叠退路",
        "修复 安装包两个硬伤：中文文件名不再装出来是乱码（使用说明.txt、桌宠默认模型目录「DS鼠控版」）；补齐漏带的 13 个文件（桌宠对话整套与测试）—— 这也是版本号定为 0.4.9.1 的原因",
        "新增 协议端无窗口启动：不用再让黑色命令行窗口常驻桌面了 —— 在「工具 → 连接」的协议端卡里点「启动」就行，启动 / 登录 / 报错的日志直接显示在同一页里；停止也在这里点，退出软件时它拉起的进程一起收走（协议端还是你自己装的那份，它的文件一个不碰）",
        "新增 一键接入：装好协议端后点一次「一键连接」就能把机器人 QQ 挂上 —— 软件自动走完启动 → 登录 → 注入，密码优先用启动日志里的初始密码自动登录并记住；需要你本人出手的（几个号里选一个、同意条款、改密码）会停下来明说，不会替你乱来；密码填错会等半分钟再试，不会把控制台锁死",
        "连接页整体重做：换成和全站同一套版式 —— 页头状态胶囊 + 一张状态卡（结论、机器人身份、在线时长、收发端口四格）+ 协议端独立成卡（启动 / 停止 / 打开控制台 / 随软件自动启动）+ 四个折叠收纳技术细节；没装协议端时有三步图文引导（下载 → 解压 → 选目录），选目录直接弹系统文件夹选择框，选完自动往下走",
        "连接页头像换成机器人的真实 QQ 头像（加载不到时退回原来的彩色首字，不会变成空白圆）",
        "修复 发图被拒「当前模型不支持图片输入」：主模型纯文字但配了识图模型时，图片会自动交给识图模型处理，不再被误拦；设置页的提示也会说清「识图模型可处理图片」，不再误导你重新配置",
        "修复 连接页一串「点了没反应」：填了密码点连接没动静（密码其实没提交出去）、网页版「打开控制台」复制出来是空的、「帮我找」点一下跑两遍提示还互相顶、没指定目录时「打开控制台」不再出现一个打不开的死链；「随软件自动启动」也换成了和设置页一样的滑动开关",
        "修复 没装 Node 的电脑上点「启动协议端」没反应、甚至弹出第二个软件窗口：以前兜底时误用了软件自己的主程序去跑协议端；现在只认协议端目录自带的 node 或系统里装的 Node.js，都没有时明确告诉你去哪下",
        "优化 协议端目录识别：解压多套一层同名文件夹会自动下钻、老版本只有 index.js 也能启动、路径带空格或中文不受影响；「帮我找」在装好但还没登录过的时候也能找到目录，下完解压就能直接点启动",
        "优化 自检页不再刷一屏假警告：以前「硬编码的绝对路径」一口气报 15 条，逐条核过全是把「环境变量兜底」「第三方软件位置探测」当成了硬编码；判定已修正 —— 以后这条警告再出现就值得认真看了",
        "修复 机器人偶发「说怪话」的两处根源：想分多条发送的 JSON 数组里引号没转义，整串原文直接进了群 —— 现在能自动修复并按原意拆成多条发送；把换行写成字面 \\n 的也会还原成真实换行，不再把「\\n」两个字发到群里",
        "修复 壁纸「重启就消失」的两个真实隐患：控制台端口被占漂移后，壁纸选择等本地状态会整库清空（现在启动优先沿用上次端口，不再漂）；壁纸库目录名是中文时整条链路被拒（预览恒 404、兜底状态还会被误删）—— 现在中文目录正常用",
        "优化 插件 / 技能卡片防误触：只有右侧滑块开关能启停插件，点名字、简介不再切换（手机操控云电脑时容易误开误关）；插件设置弹窗和扩展弹层改成「点空白不再关闭」，填了一半的配置不会因为点到旁边就全丢，关闭只走 × / 取消 / 保存 / Esc",
        "新增 自检页「模型设置」补齐两个缺了几个月的按钮：「⟳ 拉取模型」拉到列表后弹窗选择、单击回填；「连接检测」发一次最小请求，显示 ✅/❌ + 耗时 + 回复摘要；顺带修好模型管理页「拉取模型列表」在这类 Key 配置下恒 401 的问题",
        "修复 打开自检报「扩展加载失败：self-doctor」红卡：内置插件改过代码后随包基线没同步，安全闸按占名顶替拦下 —— 基线已重算，分发 zip 内的基线也一并替换，收包人不会再撞上这张卡",
        "修复 收包人 bug 清单里的三个 P0：① 机器人偶尔「思考完不说话」白白烧 token —— 空输出现在也会兜一轮逼它表态；② 推理模型把输出额度花完在思考上、正文为空 —— 自动放大输出上限重试一次；③ GIF 在识图路线只给模型看第一帧 —— 现在用随包 ffmpeg 均匀抽 3 帧，动图能看懂了",
        "修复 收包人清单里的其余几项：插件改了 lib 文件后热重载假失败；表情库被外部脚本改动会被内存盖回（现在写盘前先合并磁盘改动）；配了 token 的脚本 POST 被 403 拒收；「工具被排除」一次体检刷七八条警告（聚合成一条）",
        "优化 界面手感：技能设置 / 插件面板弹窗补上开合动画（不再是「砰」地出现消失）；拉取模型、连接检测这类等待型按钮加了加载转圈，不再让人以为点空了",
        "优化 自检扫出的 14 处「静默吞异常 / 未处理 Promise」清零：该吞的补上为什么吞的注释，该接的补上兜底 —— 都在桌宠渲染与壁纸链路，属于隐患清理",
        "优化 自检页瘦身：体检单只剩一张结论卡（计数与元信息收进卡内），下面挂「查看详细」按钮点开弹窗看全部问题 —— 技术详情、忽略 / 恢复都收进弹窗，不用再滚一屏",
        "新增 体检详情里的问题卡直接附明细：「会话报错」列出具体是哪些会话、报了什么错；「缓存未命中偏高 / 系统提示漂移」直接附上最近的漂移记录（时间 + 会话 + 变更段）—— 不用再按提示去别处找",
        "修复 自检页一批「切个页签回来就点不动」的按钮：哨兵区的刷新量表 / 哨兵分析 / 送去修复，以及模型审阅卡的「让模型自检」和结论过滤 —— 以前只有第一次进页面时绑得上事件"
      ]
    },
    {
      "version": "0.4.9.0",
      "date": "2026-10-24",
      "items": [
        "新增桌宠：桌面右下角住进一个 Live2D 小伙伴（入口：工具 → 桌宠）。单击它弹「今日用量」卡片（花费 / 调用 / 输入输出 / 缓存命中率 / 会话数），双击开开发工单对话窗；置顶、鼠标穿透、大小、透明度、待机动作与表情都能调",
        "新增自己的桌宠角色：桌宠页可导入 Cubism 4 模型，动作组和表情会自动读出来（随包默认角色就是 DS鼠控版，8 个动作组 / 44 个表情；换成自己的模型也一样，动作和表情会自动读出来）。⚠️ 导入前先完整退出应用（含托盘），否则运行中每 5 秒的状态落盘会把新模型覆盖掉",
        "新增壁纸管家：设置 → 外观与数据 → 界面背景 里点「🎨 打开壁纸库」，能换壁纸、调效果（亮度 / 对比 / 饱和 / 模糊）、一键关掉；装了 Wallpaper Engine 还能翻创意工坊的库、换小红车壁纸、控制播放与暂停，也能把当前壁纸设成软件自己的背景",
        "修复 GIF 永远按图片发：勾了「视频输入」也没用 —— 转码要用的 ffmpeg 只在系统 PATH 里找，而包里明明带着一份。现在先找随包那份，实测 96×72 的 1 秒 GIF 能转成 24 帧视频",
        "修复读不出视频时长 / 分辨率：没有 ffprobe 时改用 ffmpeg 自己报的元数据兜底，不再直接放弃",
        "修复更新检查「假装已是最新」：服务器上的版本号没跟着发版更新时，界面以前照样显示「已是最新」，和真的最新分不开；现在会明说「更新源还没推进，所以不会提示更新」",
        "修复桌宠在别人机器上打不开：它之前不在随包清单里，收包的人会被安全闸拦下、显示「触碰了高危能力」；现在已随包登记，换台机器也能直接用",
        "修复自检命令：以前那两条命令指向开发目录，在发行包里必然报错；现在直接跑 tests 下的用例（67 个，含新增的 6 个）",
        "修复群禁言插件的文件指纹与清单对不上（已重算），以及信任清单里还留着一个早就删掉的插件名（已清掉，避免占名绕过安全闸）",
        "修复发布包漏文件：以前包里的内容可能和安装目录对不上（这次就漏了桌宠和壁纸整整两批文件，同版本号却是两份内容）。现在打包后逐文件比对，589 个文件与安装目录一一对应",
        "优化 安装目录名：改为「洛版v0.4.9.0」，和设置页显示的版本号对齐；已有配置、记忆、聊天记录、表情库原样保留",
        "桌面悬浮小窗换了默认档：现在默认就开着，默认「真·透明 + 背景 50%」—— 卡片浮在桌面上、直接看得见桌面（贴边自动收起仍是默认开，拖到屏幕边上会收成一条细缝、鼠标移近即展开）。改的只是默认值，已经用过的老配置保持原样不变",
        "「桌宠」从一级入口挪进了「工具」左栏（和「连接 / 自检」并列）：一级导航从 6 项回到 5 项。桌宠窗口右键菜单里的「打开控制台」、双击角色仍能直接进这一页",
        "修掉「一进自检页就白屏」：体检单的「忽略 / 恢复」那段（已忽略区 + 每条问题上的忽略按钮）在合并时被连带删掉，只剩两处引用，打开就报 ReferenceError。已按原样补回，忽略清单落盘在后端、重启后仍生效",
        "修掉「解禁了机器人还装聋」：禁言复检的几个关键件（60 秒复检间隔常量、强制刷新成员列表的 no_cache、复检翻案与宽限期）也在同一轮合并里丢了，导致复检永远读到旧值、解禁通知一丢就永久装聋。测试从 4 红变成全绿（67/67）",
        "修掉「桌宠一直显示正在加载」：桌面上的角色明明已经出来了，控制台卡片却永远停在「正在加载」、预览也生不出来。根因是主进程取不到桌宠服务（后端有三个访问器没导出），角色反向上报的「已加载」落进了空对象；现在动作预览、表情预览、屏幕观察、单击用量卡片、双击工单全部恢复",
        "另外补回两处被上游旧版整份盖掉的本地改动：桌面悬浮小窗的圆角处理（关掉真透明、改用毛玻璃档时，窗口四角会露出一块深色弧片），和启动失败提示条的「详情」折叠（修好之后首屏只显示一句人话，英文堆栈折在详情里，不再直接甩给用户）",
        "桌宠页重新做了一遍界面：以前那套样式引用的颜色变量在整体换肤时就被删了 —— 边框、圆角、底色全失效，所以这页看着和别的页面格格不入。现在和「连接 / 自检」页同一套版式：顶部的状态信息收成一条细横条（插件 / 桌面窗口 / 当前角色 / 桌宠，正常时不吵、出问题才多一行说明），分区改成带标题线的面板，页内导航滚动时自动高亮，导入角色、找回位置这些按钮都归到各自面板的右上角；所有勾选项也换成了和设置页一样的滑动开关",
        "连接页：连不上时页头就有「重新检测」按钮了（以前唯一的测试按钮藏在折叠的端点设置里，装好协议端只能干等）。状态区改成「一句话结论 + 三行事实 + 折叠的诊断详情」，每种状态直接说下一步该查什么；右边那句和标题重复的\"没检测到协议端\"换成了检测时间。「装一个协议端」没连上时自动展开、连上后自动收起；两张卡的第 1 步统一成「从官方仓库获取并安装」，都直接给出官网地址；协议端装完要人工把 QQ 接进来，所以两张卡下面都直接给出了控制台地址（SnowLuma 5099 / NapCat 6099），带一键打开和复制"
      ]
    },
    {
      "version": "0.4.8.9",
      "date": "2026-10-22",
      "items": [
        "表情包会自己收图了：以前只有你亲口说「收藏这个」它才收 —— 24 小时群里过了 70 张图，只进了 5 张。现在刷到合适的图 / 表情会主动收下来，「先看图确认」也不再是必做步骤；「确实」「乐了」这种三五个字的短回应，也会顺手配一张",
        "短回应终于等得到那张表情了：「发完就收尾」的省 token 机制会直接掐掉第二轮，表情永远排在不存在的下一轮。现在只对短回应（不超过 10 字）或刚有人发图的情况松一次口 —— 单独给它一轮把表情补上，同一个群 5 分钟最多一次，其余照旧立刻收尾（宽限一次约多花 19K token，所以卡得很紧）",
        "人设预览终于像个正常窗口了：以前点「预览」弹出的是浏览器默认样式的一坨 —— 关闭键是个小灰块、正文是挤在一起的等宽小字。现在是一张正经的浮层卡片，看得清、能滚动，按 Esc 或点外面就关",
        "新增「下载 → 已安装 → 人设」一页：装过的人设终于能看全了。之前装完就找不回来 —— 看不到有哪些、也切不走删不掉；现在能预览、能切换、能删，还能改",
        "人设页和技能 / 插件页长得一样了：同一套网格卡片、同样的说明折叠条和筛选，切过去不用重新适应",
        "会话设置里也能管人设：左栏「扩展」多了第三项。这里看到的是全局人设，卡片上会写明「全局人设 · 所有会话共用」",
        "人设卡上能直接改了：自定义人设右上角有齿轮，改名称、正文、附加规则都在一个弹窗里，支持把 .txt 拖进去。内置人设改不了（正文写在程序里）",
        "人设同时只能用一个：开一个会自动关掉另一个，并明确告诉你「某某已自动关闭」—— 以前两个开关能同时亮着，看着像能同时启用",
        "换人设会把它自己的附加规则一起带过去：以前只换了角色设定，上一个人设的「管理员附加规则」会残留下来，两套设定串在一起",
        "切换不生效时会说清原因：分会话单独配过人设的、开了主人专属人设的、覆盖了系统提示词却没留占位符的 —— 这三种情况以前切了没反应，现在页面顶部会直接点出来",
        "插件和技能页能按来源筛了：内置的、自己后来装的，一眼分开",
        "点「下载」不再卡一下：市场页每次切回来都整页重建几百张卡，现在数据没变就不重建，切页几乎瞬间",
        "装完插件不用重新往下翻了：列表不再被弹回顶部，你正在看的位置保持不动",
        "SnowLuma 的日志不再自己往下跑：以前每 15 秒刷新一次就把你拽到最底下，正在读的那一行瞬间不见；现在刷新只更新内容，位置不动"
      ]
    },
    {
      "version": "0.4.8.8",
      "date": "2026-10-22",
      "items": [
        "修掉「机器人明明记得，问它却检索不出来」：分层记忆的词表被硬卡在 2 万词，而被挤掉的恰好是中文里最常用的实词 —— 群友天天聊的东西全在裁剪名单里，检索自然搜不着。三处根因一起改：短词剪枝不再误伤中文、超上限时优先淘汰「区分不出内容」的词、群号和日期这类每个块都带的碎片不再占词表位置。词表从 2 万回到 2.7 万，中文单字从 0 回到 2126，同一批问题的检索从 0/5 命中变成 5/5。另外设置页现在能看到记忆整理相关的 4 个阈值了（以前只写在代码里，界面上找不到）",
        "修掉「重建一次记忆索引，机器人对老熟人的印象就全没了」：块目录名和内部记录用的键格式不一样（一个下划线、一个冒号），重建脚本按目录名传进去时查不到旧记录 —— 熟悉度、提及次数、关系强度全部静默退回初始值，还不报错。现在两种格式都认，实测 52 个块的权重逐块还原",
        "修掉「模型配置里换了 API Key 却不生效」：同一个弹窗里「清除」写的是提供商槽位、「保存」却写到顶层字段，而运行时的优先级是槽位高于顶层 —— 于是清得掉、换不掉，界面显示新 Key、请求还在用旧的（一直 401）。现在保存也写槽位，改完重启生效",
        "修掉回复整句被方括号包住：上下文里 [图片] [表情] [引用…] 这些系统标记太密集，小模型会照猫画虎把自己的整句也包一层；现在提示词里立了规矩，发送前还有一道兜底 —— 只剥「整条恰好是一对方括号」且不超过 60 字的那种，句中括号和 CQ 码一律不动",
        "修掉合并转发的聊天记录点开是空的：QQ NT 里转发消息的 id 常是负数，以前把负数直接丢给协议端会被当成另一个 id 去拉、报「payload 为空」；现在先取原消息、从转发段里抠出它自带的 id 再拉，正负都能用。引用别人的转发时也不会再撞一句看不懂的报错 —— 以前引用块里显示成英文的 [forward]，模型以为还有条转发没展开、回头去拉那条引用消息、必然失败；现在引用里直接写明「合并转发聊天记录」并把那条转发的编号带在引用块里（`[引用 #1234567890 名字：…]`），想看全就展开这个号；真拉错了也会直说「这条不是转发」，展开后转发里的图会一起给出来（最多 4 张），不会只剩一排 [图片]",
        "修掉设置页弹窗「点了没反应」：白名单里挑完群点确定，界面没动静、群里也没加上 —— 弹窗背后的提示节点会随设置页重渲染消失，旧代码往一个已经不存在的元素写文字，抛错后整段流程就断了；现在提示写不进去就直接跳过，目标输入框也会在点击那一刻重新确认，真找不到就明说「回白名单页签再点一次」",
        "修掉「两个号同时被注入也不管」：以前「只给一个号装注入」只是说明里的一句话，真检测到第二个号也被注入时不会有任何动作；现在会立刻处理，并说清楚是哪个号抢了端口、该保留哪一个",
        "省下三处白花的钱：① 系统提示里每轮都会变的那几句不再顶掉前缀缓存，命中率从 79–86% 回到 92% 档；② 启动预热不再重复发一遍、白占上游并发位；③ 发完语音 / 图片 / 跨会话消息后不再多跑一轮收尾，每句省约 19K token",
        "雪茹的两处日志问题：日志总量收到 256 MB、只留 3 天，不再越跑越占盘；设置里填的目录实际不存在时，日志里会直接说明白，不再只是静默不记",
        "修掉安装包的三个问题：① 超 4 MB 的图要先压缩，以前在新装的机器上这一步会静默失败（既发不出去也不报错）—— 现在 ffmpeg 随包分发，装完即可用，不用自己另外装；② 不再多带一份安装器备份，装完的目录更干净；③ 打包前自动体检（依赖是否齐全、该随包的文件在不在、有没有残留的备份 / 崩溃转储 / 锁文件）。代价是安装包从 166.8 MB 涨到 186.3 MB",
        "20 日那个 0.4.8.7 安装包打在上面几处修复落盘之前，装过旧包的覆盖安装即可补齐",
        "被 @ 不再装没听见：机器人以前经常认不出群里 @ 的是自己（群名片、QQ 号、角色名对不上就直接跳过）。现在系统提示里同时给出这三个锚点，每条被 @ 的消息还会标注「这一条 @ 了你本人」；同时修掉一个硬伤 —— 被点名时它若想直接结束对话，以前会拦下一次却仍然结束、群里什么都不回，现在拦下后会真的再走一轮（同一句话实测：以前静默，现在正常回复）",
        "「嘴上说了发表情、实际只发了文字」修好了：以前提示它先发文字、再单独发表情，而分两轮会被「发完就收尾」的逻辑砍掉第二句；现在文字和表情放进同一次调用里一起发",
        "发表情频率按库存自适应：库里 0 张就不再承诺发表情（空库时提示词会明说别答应）；1–3 张每 3–5 轮 1 张、4–9 张 2 张、10 张以上才按你的配置档 —— 不会再出现素材只有一两张却被反复点名去发",
        "收藏表情能带标签和用途了：收藏时顺手填 note / tags / usage 三样，之后挑选时按标签挑得更准；重复收藏会覆盖旧标签，已收藏的不会自动补",
        "自动修复不再「改到一半死透」：以前一个工单的批准票只能用一次 —— 应用失败或回滚后再申请必然被拒，而提交又要求先验证通过，工单直接卡死。现在验证失败 / 回滚后会自动重新发批准票，暂存区保留可以重跑；提案在批准之后又被改动也会明确提示，而不是静默失败",
        "四个开发类工具搬进软件本体：系统自检 / 自动修复 / 扩展锻造 / 开发工单不再是「插件」，不在插件列表里显示、也不会被误卸载或误禁用。代价是这四个模块改完不再即时生效，需要重启应用；左栏「工具」二级页签名也改回 harness（这一页已经是自检 / 对话审查 / 自动修复 / 锻造 / 工单五块的工作台，叫「自检」名不副实）",
        "自动修复的开关找到了：内置化之后开关不在插件页，「自检 → 自动修复」页的未启用状态里现在直接给「开启自动修复」按钮，写活配置、不用重启；页面里那些「去插件页找它」的过时指路也全部改掉了",
        "视频抽帧 / 视频理解修好：安装包里明明带了 ffmpeg，插件却只在系统 PATH 里找，于是一直报「未找到 ffmpeg」。现在优先用随包的 ffmpeg.exe，装完即可用，不用自己另外装",
        "语音消息不再「时好时坏」：探测期间的状态以前会被乐观放行，每 60 秒翻转一次，系统提示里的「语音消息」段跟着反复增删 —— 这一项实测占掉全天约 28% 的缓存 miss（约 15 万 token）。现在探测期间一律显示不可用，状态稳定；要真正用上语音转文字，还需在设置里填模型文件路径",
        "密钥读取不再「同源就能读」：以前伪造一个同来源的请求头，就能把控制台密码明文读出来。现在密钥类接口一律拒绝（除非在配置里显式打开），配置接口里的 Key 也已脱敏；实测无凭据 / 伪造同源 / 跨源三种来源全部被拒",
        "接口报错不再冒充 502：模型没配 Base URL、人格市场传了不存在的 id，以前都返回 502（看着像服务端坏了），现在返回 400 / 404 并说明原因",
        "被 QQ 拒发的消息现在记进用量账本：以前拒发的消息在应用日志和用量统计里都看不到（错误计数恒为 0），只能翻协议端日志；现在按调用计数记进去",
        "本版发布前做了 774 项全量体检（代码 / 加载 / 基线 / 数据 / 日志 / 外部服务 / 安全），发布包也做了泄漏扫描 —— 密钥、群聊记录、协议端凭据均确认未随包分发；从 10-21 的记忆检索与安装包修复，到今天的被 @ 回复、表情策略、自动修复与内置化，全部并入 0.4.8.8 这一条"
      ]
    },
    {
      "version": "0.4.8.7",
      "date": "2026-10-20",
      "items": [
        "新增「卡住了？自助排查」卡片：卡在「机器人连接中」满 20 秒就自动出现，按现场分四种情况 —— 没指定机器人的号 / 指定的号没登录 / 注入装好了但网关没起来 / 网关没跑 —— 每种给一句话说明和一个能直接点的按钮，点一下就把那个号接上，或者只重启网关",
        "新增「🛡 安全开关」（工具与技能页）：浏览域名白名单（锁定后只允许访问名单里的站）、允许图片下载走内网地址、额外放行的主机 —— 这三项以前只有配置文件里有，界面上根本找不到；域名写成「https://xxx/路径」会自动裁成主机名",
        "新增「允许机器人发送网图」勾选框（设置 → 聊天 →「📨 信息发送配置」）：它是发图与搜图的安全总开关，和「工具与技能」里的工具开关不是一回事；总开关关着时那两张工具卡上会直接提示还差这一步，不用等调用失败才知道",
        "新增桌面悬浮小窗：桌面右下角一张小卡片，显示今日调用 / 估算成本 / 总 Token / 缓存命中率 + 机器人连接状态；可拖动、三档尺寸、可置顶、可鼠标穿透，右键菜单改成卡片内自绘的深色菜单，不再是系统白底菜单",
        "新增「贴边自动收起」：小窗拖到屏幕任意一条边 6px 内就收成一条细缝，鼠标移近整卡弹回原位、移开又滑回去（和 QQ 一个手感）；重启后仍是收起状态",
        "新增「背景不透明度」滑条：30%~100%，默认 100% 就是原来的深色小卡；调到 100% 以下变成半透明磨砂，拖动时卡片半秒内跟着变色，设置页和小窗右键菜单里都能调",
        "SnowLuma 页重新排过：首屏按钮从 18 个降到 8 个，控制台地址 / 密码 / 重置密码 / 连接排查 / 三块日志全部收进两个折叠区（出问题才需要展开）；节点名和按钮全换成动作句 ——「单独启动 QQ」改成「启动机器人的 QQ」、「切换到此账号」改成「就用这个号」、「仅保存」改成「先记下」、「取消注入」改成「停止接入」",
        "设置页的静默保存终于有反馈了：页头右侧出现 2.4 秒后淡出的「✓ 已保存 08:58」，失败时是红色「保存失败，正在重试…」，不弹框、不占位",
        "技能页从别的页签点「下载」不再空一下：有缓存时直接出完整页、不再先画骨架再重画，只有接口真慢（超过 120ms）才补骨架",
        "市场页等待超过 6 秒会把副标题改成「线路较慢，仍在等…（最长约 2 分钟）」，不再让人以为卡死",
        "市场列表加了本机缓存（内存 5 分钟 + 磁盘 24 小时）：再次进市场页多数情况立刻出内容，后台再悄悄换新；只有点「刷新」才强制重拉",
        "「仅保存」的提示说清当前状态：下次启动生效、现在仍按原来的号跑，要立刻切过去请点「就用这个号」",
        "「本机 QQ」模式的说明改成能兑现的话：只向这个号装注入、不会主动注入别的号，请确认它是机器人专用号；顺手删掉页面下方重复的第二处承诺",
        "修掉「连着个人号却显示一切正常」：以前只看“连上了没”，多号在场时谁抢到端口就是谁；现在用真实登录号与设置对账，连错号会橙色告警，并自动把抢占端口的号卸掉（卸不掉就明确让你重启那个 QQ）",
        "修掉切号时配置被提前写脏：填一个格式对但没登录的号点切换，接口报错但设置里已经记成它，之后每轮自动注入都空转；现在目标确认存在才落配置",
        "修掉「点了停止接入却照样被注回去」：网关没跑、登录失败、当前没有已注入进程这三条路径以前都不记「已暂停」，QQ 一重登又被注入",
        "修掉同一个 QQ 被连续注入两次：注入标记刷新慢于接口返回，旧判据会让同一进程被连续载入，轻则重建会话、重则丢消息",
        "修掉「重置控制台密码说成功其实没成」：停网关失败仍会删配置文件、随后新密码并没写进去，界面却报「✓ 已重置，密码：xxx」；现在端口没释放就中止，重置后先用新密码真登一次才报成功",
        "修掉切号后要等十几秒才连上：网关的令牌按 QQ 号分文件存，切号后旧令牌必然被拒；现在切号成功即按目标号对齐令牌并立刻重连",
        "修掉「被临时锁定」被说成密码错：连错 5 次网关会锁 15 分钟，以前和“密码被拒”共用一套话术、还劝你去重置（重置会重启网关、断开注入）；现在单独说明并劝你别重置",
        "修掉令牌过期被报成「进程表是空的（QQ 还没登录）」：鉴权失败的响应被当成正常数据用了，错误分支永不触发；现在一律按读取失败上报",
        "修掉网关快速重启后要等 30 秒才恢复：端口“关→开”这条变化在已连接时被吞掉，恢复只能等连接超时；现在一发现就立刻重连并补一次自动接入",
        "修掉「测试连通性」恒报 401：那个请求根本没带鉴权信息，Key 对不对都回 401；同时修掉在弹窗里挑别家模型时、服务端仍按主提供商协议去请求的问题",
        "修掉非 OpenAI 协议的「能不能看图」永远探测不出来：探测请求被写死成 OpenAI 形态，Claude / Gemini 一律 404 判成“未知”，看图工具因此被永久关掉；现在按各家自己的协议发",
        "修掉启动后 2 秒内设置页必崩一次（右下角红条「Cannot read properties of null」）：首次进设置页时状态还没到、页面读了个空值；现在状态未知时显示「正在读取机器人连接状态…」，不再误报“机器人没连上”",
        "修掉「API 协议选了保存不住」：保存一直是成功的，是保存后整页重建时下拉被缓存里的旧值回填；现在以刚写入的值为准",
        "修掉一批「保存不住」的同类问题（全站复查 9 处）：滑条松手后回弹、开关关掉又自己亮、输入框自动保存把刚打的字冲掉这类时序问题",
        "修掉 17 处「指到不存在页面」的提示：「设置 → 插件」「设置 → 模型价格」这些入口早就没了，模型报错和插件提示却一直往那儿指；现在全部指到真实位置",
        "修掉「发网图」的报错指错地方：它说去「设置页聊天设置 → 发网图」打开，而那个开关界面上根本没有；现在文案和真实入口一致",
        "修掉市场页「有时候加载不出来」：前端 15 秒就放弃而后端还在正常拉（现在前后端一并放宽到约 2 分钟）；响应体没读完时不再被当成“市场是空的”（以前会显示「共 0 个」）",
        "修掉「输入完 QQ 号连按两下回车会切两次号」：回车是第二个入口，绕过了按钮置灰；连着切两次会让同一个 QQ 被注入两遍、会话重建、可能丢消息",
        "修掉市场页每次进来都要重新拉一遍列表：上次留下的缓存时间戳被当成“刚拉的”，一进内存就过期；现在切页签不再白等一分半",
        "修掉装完插件点「刷新」还显示旧列表：刷新时若正好有条请求在途，界面会复用那条旧结果；现在刷新会作废在途请求",
        "修掉小窗「贴边收起又自己弹回来」：拖到边上松手时光标还停在判定区里，0.1 秒就被判成“鼠标移近”；现在收起后要先见到光标离开才允许悬停展开",
        "修掉小窗「鼠标移开不收回」：悬停展开的卡片现在鼠标移开就滑回细缝；从细缝拖出来的、菜单点开的则不会自己收走"
      ]
    },
    {
      "version": "0.4.8.6",
      "date": "2026-10-19",
      "items": [
        "连续对话更省也更稳：系统提示里每轮都会变的那几句（当前场景、时间、上一条消息等）挪到了大段固定内容之后，前面的人设、插件与工具说明不再被它顶掉，能一直命中缓存；实测每轮被全价重算的部分缩到原来的二十分之一以内，聊得越久省得越明显",
        "修掉「调用明细只算最近几个小时」：弹窗写着「近 7 天」，实际只扫了最近 120 个会话文件（活跃时仅够几小时）—— 现在工具调用次数也会按天记进账本，被裁掉的老会话照样计入合计，近 7 天 / 近 30 天不再只剩今天",
        "四个统计维度（按天 / 按会话 / 按模型 / 按插件）版式统一：都是「标题 + 右侧计量 → 一行说明 → 一句结论 → 图表 → 折叠数值表 → 口径说明」，切换维度不再像换了一套设计；每块还会用一句话点出结论，比如「用量集中在哪一天」「主力是哪个模型」",
        "新增「API 协议」选择：添加或编辑模型提供商时，可以直接选 OpenAI Chat Completions / OpenAI Responses / Anthropic / Google / Mistral 五种协议，不用再靠中转站猜格式；地址留空会自动填上官方端点，测试连通性和实际对话走的是同一套协议",
        "新增网络代理：接入国外模型 API 时可以在设置里填本机代理（支持 http://），对话、拉模型列表、测连通性统一走代理；填了不支持的 socks5 会明确提示，不会装作已经生效",
        "新增「按插件」用量统计：能看清每个插件 / 技能到底花了多少 token —— 支持按「区间总消耗 / 每次固定开销 / 调用次数」三种方式排行，也能看到每次对话新进来的正文（聊天记录、人设等）占了多少",
        "新增扩展安装前体检与装完回执：清单 JSON 写坏、要求比本机更新的版本、声明的入口文件没打进包里 —— 这三类「装完一定不能用」的包现在会在安装前直接拦下，磁盘上不会留下垃圾目录；装完的提示也分成「已生效 / 已加载但当前关闭 / 加载失败」三档，不再一律说成功",
        "扩展卡片多了几种状态提示，以及一个「🔧 自动适配」按钮：「已熔断」表示工具连续失败被临时停用（几分钟后自动恢复）、「工具被关」表示工具全部进不了模型列表、「⚠️ 有警告」指放错目录或没写引导语这类「装了却没人调用」的问题；加载失败或反复出错时可以一键送进升级工作台，模型按你本机环境改好、你确认后才覆盖安装，原版自动备份、可回滚",
        "设置页的「就绪度体检」回来了：没填接口地址、没选模型、白名单空着时，设置页顶部会主动列出缺什么、点一下直达对应位置；全部就绪后自动收起，不打扰老用户",
        "启动等待改成按 24 分钟硬时间算：以前按轮数估算，遇到端口直接拒绝的情况 4 分钟就放弃，和「后台仍在重试」的提示对不上",
        "「OneBot 未连接」的横幅上多了「打开 SnowLuma 页」按钮：以前只有一行字，想处理还得去顶栏悬停找入口",
        "SnowLuma 页每 15 秒自动刷新时，不再吃掉你手上正在做的事：注入目标的 QQ 号打一半不会被重置、展开的账号列表不会自己收起、密码的显示状态和折叠块状态都会保留，光标也不丢",
        "插件装多了以后聊天不再突然变慢变贵：工具列表的频繁抖动会在 90 秒内折叠成一次变化，不会每次都把提示词缓存整段作废（实测一天抖 7 次，每次多付 1.5~2 万 token）；你自己手动开关插件仍然立刻生效",
        "修掉两类「插件明明开着，模型却调不到工具」：收藏表情的工具实际名字和提示词里写的不一致，模型每次调用都报「未知工具」（顺带补上了收藏引导，以前策略里只字未提）；带前缀的工具用短名调用现在也能自动兜底匹配",
        "修掉「好几个群友同时 @ 会漏回一个，有时还 @ 错人」：被 @、被点名、被引用提问现在按硬召唤处理，优先级高于人设里「少而精 / 挑着接」的风格要求，点名的每一条都必须回应；多人同时叫时要分别回给每个人，各自带上对方的 QQ 号；另外加了一道保险 —— 被 @ 且还没开口时，不能直接「结束本轮」混过去",
        "新增「使用引导」：第一次打开软件会自动弹出四步上手引导（配模型 / 连 QQ / 选会话 / 定人设），每步带实时完成状态 —— 配好一步就自动变绿，不用猜还差什么；随时能关掉，关掉照常进会话，不拦路也不强制跳设置页",
        "引导里点「去配置」会直接把对应的配置窗口弹出来（模型管理 / 人设编辑），省得在设置页里找不到那颗按钮；设置页侧栏留了「使用引导」入口，想回来看随时能看",
        "表情库里的表情可以自己改备注和标签了：点开表情详情直接编辑、保存，不用再让机器人在聊天里替你改",
        "修掉「Ctrl+V 时灵时不灵」：人设编辑、模型管理、社区口令粘贴都有这个毛病 —— 根因是粘贴前焦点停在只读的选择框上，按键被系统静默吞掉；现在粘完会把焦点交还给可编辑框",
        "编辑人设 / 模型这类弹窗，点窗外不再直接关闭了（误触丢内容太伤），右上角 ×、取消、Esc 照常能关",
        "配好提供商后不用再自己收尾：加完、拉完模型会自动刷新列表（不再显示「还没有提供商」），只有一个模型时直接帮你选上、多个才让你挑，新手引导也不会再卡在这一步不变绿",
        "模型报错终于说人话了：限流、Key 无效、余额不足、服务商故障、模型不存在、接口地址填错，都会给一张中文卡片讲清「发生了什么 + 该怎么办」—— 以前这些提示规则写好了却从没被调用过，你看到的始终是一串英文原文",
        "修掉「机器人思考了但没回话」：模型偶尔会把要说的话当成没加引号的参数塞进发送工具，导致整轮作废、群友什么都没收到 —— 现在会把这段话捞回来再发，实在救不回来才报错，不会凭空发错内容",
        "修掉「查看收藏的表情」打不开：插件自带的页面被安全策略挡掉了",
        "修掉添加提供商后模型名被存成一串编号：名字缺失时不再拿编号顶替",
        "默认人设「小鲸鱼」整体重写：群友反馈旧版怼人太厉害，这次降了攻击性、篇幅也砍了一半；存过旧版全文的老配置会静默换成新版，但你自己改过的人设一个字都不动",
        "修掉切换人设后被系统提示「压回去」：系统提示里写死的角色扮演已经全部搬进人设卡，切谁的卡就是谁，不会再左右脑互搏",
        "修掉「使用引导」的两处小毛病：用现成模板（含内置默认的小鲸鱼）不再被误判成「已自定义」；再次打开时步骤区也不会一片空白",
        "会话记录里能一眼看出错在哪了：模型报错会连同中文解释一起写进摘要，重启软件、从磁盘重建列表也不会丢",
        "顶栏四个就绪圆点会说话了：没就绪的会在旁边补一个红色缩写（⚠QQ / ⚠SL / ⚠OB / ⚠配置），不用把鼠标挪上去也知道缺哪一项；用你自己登录的那份 QQ、或挂外部 OneBot 的情况，不再误亮红灯",
        "「工具」入口默认先进 SnowLuma：新手点「工具」绝大多数是去启动 / 登录机器人 QQ，自检和对话审查属于进阶排查，顺序调过来了",
        "设置页顶部那两行说明不再天天占地方：第一次照旧完整显示，点「知道了」就收成一行，之后一直保持",
        "扩展页不再把「正在加载」显示成「一件都没装」",
        "内置插件 / 技能的默认顺序按重要性排了：以前按文件夹字母序，把账号池、前缀缓存这类核心项顶在最前面反而看不出重点；你自己拖过的顺序仍然优先",
        "市场页装扩展前加了常驻提醒：插件越多 token 用量越高、缓存命中率越低；本版已自带用量优化，不要再装同类的用量优化插件 —— 两者会冲突，导致都不生效",
        "修掉鼠标悬停在按钮上冒出两个提示窗口的问题：一个是软件自己的气泡、一个是系统的淡黄色小框；根因是提示文字挂在了外层容器上，而且状态刷新会把它重新写回去",
        "修掉几处界面小瑕疵：消息存档页和记忆页左栏多出来的一圈细边框（右缘一条竖线 + 上下圆角），设置里较长的标题被挤成两行",
        "更新报告本身也重排了：条目按「新增 / 优化 / 修复」分组、引号里的关键词加粗、旧版本收起成一行点开再展开；标题栏滚动时吸在顶部，条目再多也知道在看哪一版",
        "表情库顶部按钮换成图标：「重新载入」四个字挤在统计后面太占地方",
        "Windows 下任务栏 / 桌面图标优先用 .ico，显示更清晰",
        "退出时的兜底更稳：单实例提示失败也不会卡住退出"
      ]
    },
    {
      "version": "0.4.8.5",
      "date": "2026-10-17",
      "items": [
        "自动注入的核心死锁修好了：注入成功过一次后，协议端一重启就再也不自动恢复，机器人永久掉线、界面却只显示「取消注入」—— 现在会自己重连重注入，不用重启软件",
        "「连不上」不再被当成「密码错了」：以前会白等 15 分钟、还劝你去重置密码；现在能分清是连不上还是真被拒，直接给出下一步",
        "自动注入失败后想手动注入：SnowLuma 日志里现在直接给出控制台地址、密码和三步操作；密码读不到时也不再整块消失，会给「重试」",
        "控制台里密码、配置等 7 个接口集体「读取失败」已修：根因是一处鉴权判断写错，最强的那个凭据从头到尾没被读到过",
        "密码框那团「糊掉的色块」已修：提示文字被密码遮蔽样式糊住了 —— 只有真密码才该遮蔽",
        "修掉几处会让软件自己退出或假死的问题：连接卡在半路时主进程崩溃、请求协议端没有超时、并发登录撞上「错 5 次锁 15 分钟」",
        "开箱可用：全新安装默认自动拉起协议端；启动时不再 30 秒就误报「连接超时」，等待窗口更合理",
        "记忆系统瘦身：索引里八成是重复抄写的块 id、落盘还带缩进 —— 同样的两份索引 3.6MB → 1MB，整个记忆目录 4.9MB → 2.3MB；召回门槛一个没动，命中率不受影响",
        "升级残留自动清理：旧版记忆插件覆盖安装后会留在磁盘上，和新记忆系统打架（重复注入、检索到旧数据）—— 现在启动时自动识别并清理",
        "用量页不再崩溃（一处空数据解引用）；「清空已结束会话不影响用量历史」这句提示以前是假的，现在按天汇总真的保住了，只有逐次明细会随文件消失",
        "聊天记录保存更快：以前每来一条消息就把整个会话文件重写一遍，聊得越久越卡",
        "界面某一块出错不再整页卡死：前端加了全局兜底，单个脚本异常不会拖垮其它功能",
        "还有一批稳定性修复：删了人设后残留旧人设、启动项重复、锁冲突被误报成「启动失败」、退出清理卡住会超时兜底、磁盘写满提前提示、日志不再明文记密钥",
        "插件和技能会真正「记住」你的选择：你关掉的，重装、升级或重置之后也不会自己跳回开启；你开着的，也照样是开着的（默认关闭 6 个 / 默认开启 8 个，可在设置里逐项确认）",
        "拍一拍更准了：修掉机器人被拍时文案写错、喊它没反应的问题；群友名字以「我」开头时也不会再认错成在拍自己",
        "修掉群被移出白名单后机器人仍在该群发言：以前设的提醒到点不再发，聊到一半被移出也不会再回复",
        "修掉「活跃设置」里的禁言指令不生效：禁言期间机器人不再条条都回，冷场也不会主动开话题",
        "修掉切换人设不成功：保存新人设不再被旧设置覆盖，写好的「管理员附加规则」也不会再被悄悄抹掉",
        "新增 QQ 版本核对：启动时自动比对 QQ 版本和协议端是否匹配，不一致会明说下一步怎么办，不再只报「登录被拒」让人干猜",
        "表情更积极了：默认积极程度提到最高档，回应「表情包发送概率太低」的反馈",
        "会话选择页新增左栏搜索：搜会话更快，样式与主界面左栏统一",
        "修掉让机器人翻旧记录时拿到重复内容的问题",
        "修掉从 GitHub 下载的插件带多层文件夹装不上的问题（会自动找到真正的插件目录）",
        "修掉只配置了群白名单时、机器人可能给陌生私聊发消息的越权问题",
        "峰谷计价配置不全时按最保守的档位计费，不再误按最贵的档位",
        "指令禁言后，状态卡片会立刻刷新，不用猜指令到底生没生效",
        "人设摘要卡现在会提示「分会话独立人设 / 主人专属人设」这两个会盖过全局人设的隐形层，切换不生效有据可查"
      ]
    },
    {
      "version": "0.4.8.4",
      "date": "2026-10-15",
      "items": [
        "表情包独立成插件了：插件页新增「表情系统」卡片，开关和设置（积极程度、提示词里列举的数量、收藏上限等）都收在这一张卡里",
        "新增「表情库」界面：在「表情系统」设置里点「查看收藏的表情」就能打开 —— 可以搜 id / 备注 / 标签，按「用过 / 有备注 / 本地转存」筛选，点开看大图和完整备注",
        "表情可以删了：不想要的表情能让机器人干脆删掉（删掉后不再出现在表情列表和提示词里，也不会再被发出去）；删错了随时恢复，备注和使用次数都还在",
        "「分层记忆（增强版）」更名为「记忆系统」，并改为随包内置 —— 插件页里显示的新名字就是它",
        "注入全自动了：登录机器人 QQ 后自动完成注入并连上，不用再进控制台手动点「进程注入」",
        "只注入机器人那份 QQ：可填机器人 QQ 号或从已登录 QQ 里点选；不填也能自动识别，个人 QQ 不受影响",
        "机器人 QQ 号自动记住：首次注入成功后下次直接用，不用重复填",
        "控制台密码不用管了：自动接管 SnowLuma 控制台密码；忘记密码点「重置并接管」一键找回",
        "新增「取消注入 / 重新注入」：取消后重启也不会自动注入，点「重新注入」随时恢复",
        "登录后连接更快：修掉了登录后要空等一轮重试才连上的问题",
        "修复：人设市场拉不到列表、下载人设失败的问题",
        "「选择会话」列表与全屏会话选择页风格统一，带头像显示",
        "连续对话时回复更快：前缀缓存保活默认开启",
        "SnowLuma 升级到 1.14.22",
        "界面文字修正：修掉一批显示成 **星号** 的加粗标记、缺字与重复文案"
      ]
    },
    {
      "version": "0.4.8.3",
      "date": "2026-10-14",
      "items": [
        "启动卡住不再无解：超过 45 秒连不上后端，会弹出「启动失败」卡片，写明原因和实时日志，并带「重新加载界面 / 打开日志目录 / 复制错误详情」三个按钮，方便定位",
        "后台持续重试：失败卡片弹出后程序仍在后台轮询，后端一旦恢复（慢机器建完索引、OneBot 连上、网络抖动恢复）会自动继续，不用手动刷新",
        "分清两类故障：现在能区分「端口根本没起来（被杀软拦了 / 端口被占）」和「服务在跑但还没就绪」，提示和排查方向不再混为一谈",
        "「重新加载界面」按钮加了 6 秒冷却，防止手抖连点把刚起来的页面又刷掉",
        "启动日志更详细：控制台服务每步耗时（端口监听 / 技能加载 / SnowLuma 拉起 / OneBot 首连）都会记下来，卡在哪一步一目了然",
        "修复：整理群记忆期间，记忆页左侧列表点不动的问题（列表被每秒整体重建，点击经常落空）",
        "修复：从没整理过记忆的群在记忆页里找不到、也就没法整理 —— 现在聊过的会话都会出现在记忆页，点开就能「整理本群记忆」",
        "「OneBot 连接」说明补充：长时间连不上时，点 SnowLuma 节点里的控制台链接打开 WebUI 手动注入一次即可"
      ]
    },
    {
      "version": "0.4.8.2",
      "date": "2026-10-14",
      "items": [
        "会话列表不再自己乱跳：你手动点开某条会话或往上翻记录时，自动滚动会先让一让，不会硬把你拽回底部",
        "追最新消息时右栏只更新有变化的那几张卡片，不再整块重刷，滚动位置也不会被顶回去",
        "已经展开的会话卡片不会被自动收起，切走再切回来仍然保持展开",
        "修掉了会话卡内容偶尔「张冠李戴」（A 会话的卡片显示成 B 会话的内容）的问题",
        "设置页切换分区时不再闪一下"
      ]
    },
    {
      "version": "0.4.8.1",
      "date": "2026-10-14",
      "items": [
        "修掉了一批会导致闪退、窗口自己消失、任务栏闪烁、卡住不动的问题",
        "全 App 的动效统一成一套：按压、悬停、切页、弹窗、列表逐个入场都有明确手感",
        "各个界面的左栏统一成一套：左右留白、分隔线、选中卡片、首个选项卡的位置全都对齐，每行开头多余的蓝点也去掉了",
        "插件更好找了：下载页左栏拆成「市场 / 已安装」，装完的插件卡片上直接点「管理」就能跳过去开关",
        "下载页滑动浏览插件不再卡顿",
        "键盘 Tab 切到输入框时能看到焦点框了",
        "设置页切换分区时有了弹出动画",
        "「更新报告」这张卡片可以关掉，关掉后这个版本不再弹出来"
      ]
    }
  ];

  /* ── 更新报告的分组（纯函数，便于回归）──────────────────────────────
     2026-11-29：最新一版攒到 200+ 条。分组只做扫读辅助；
     **默认全部展开** —— 用户明确要求不要「点一下才看得全」。 */
  /* STAGE_REPORT_HELPERS_BEGIN */
  function stageReportClassify(text) {
    if (/^新增/.test(text)) return 'add';
    // 「安全 …」是安全加固条目，和修复同属「出过的问题已堵上」，别落到「优化」里
    if (/^(修掉|修复|安全)/.test(text)) return 'fix';
    return 'opt';
  }
  var STAGE_REPORT_GROUPS = [
    { id: 'add', label: '新增' },
    { id: 'opt', label: '优化' },
    { id: 'fix', label: '修复' }
  ];
  function stageReportGroups(items) {
    var buckets = { add: [], opt: [], fix: [] };
    var all = items || [];
    for (var i = 0; i < all.length; i++) {
      if (!all[i]) continue;
      buckets[stageReportClassify(all[i])].push(all[i]);
    }
    var groups = [];
    for (var g = 0; g < STAGE_REPORT_GROUPS.length; g++) {
      var list = buckets[STAGE_REPORT_GROUPS[g].id];
      if (!list.length) continue;
      groups.push({ id: STAGE_REPORT_GROUPS[g].id, label: STAGE_REPORT_GROUPS[g].label, items: list });
    }
    return groups;
  }
  /* STAGE_REPORT_HELPERS_END */

  function renderStageReport() {
    var host = document.querySelector('#view-sessions .stage-empty');
    if (!host || !STAGE_CHANGELOG || !STAGE_CHANGELOG.length) return;
    var escHtml = (typeof esc === 'function') ? esc : function (s) { return String(s == null ? '' : s); };

    /* r134（2026-10-18）：卡片重排 —— 之前 30 多条混排成一堵灰字墙，扫不出重点：
       ① 条目按开头动词自动归入「新增 / 优化 / 修复」三组（渲染层分类，
         STAGE_CHANGELOG 不用贴标签；分不进前两类的都算优化，例如
         「默认人设…」「Windows 下…」「表情更积极了」—— 分组是扫读辅助，不求完美）；
       ② 引号「」里的短词（问题名 / 功能名）加粗当扫读锚点，超过 24 字的引号
         多半是整句话，不动；
       ③ 旧版本（第 2 版起）默认折叠成一行版本号，点版本行展开 —— 99% 的用户
         只看最新一版，不该被迫滚过五个旧版本；展开状态只活在本次会话
         （报告本身是常驻卡片，展开与否不落盘）。
       ④ 2026-10-23：没完成启动引导的用户（config.onboarding.seen !== true，
         读法照 18-onboarding.js 的 onboardingNeedsShow），**最新一版**也默认折成
         一行「本版改了 N 项改进，点击展开」—— 萌新的首页不该一上来就被十几条
         改进砸脸；已完成引导的老用户仍默认展开（与 r134 行为一致）。 */
    function emHtml(text) {
      return escHtml(text).replace(/「([^「」]{1,24})」/g, '「<strong>$1</strong>」');
    }

    var rows = [];
    for (var i = 0; i < STAGE_CHANGELOG.length; i++) {
      var e = STAGE_CHANGELOG[i];
      if (!e) continue;
      var items = [];
      for (var j = 0; j < (e.items || []).length; j++) if (e.items[j]) items.push(e.items[j]);
      if (!e.version && !items.length) continue;
      rows.push({ version: e.version, date: e.date, items: items });
    }
    if (!rows.length) return;

    // r106：用户点 × 关掉之后，同版本不再出现（换了新版本自动再出现一次）。
    // 2026-11-05：stamp 从「只认 version」改成「version|date」—— 同版本号内
    //   更新报告内容（改 date）时也重新出现一次，否则点过 × 的用户永远看不到
    //   这次合并精简后的新条目。发版频率低，多弹一次可接受；两者都空则不记忆。
    // 2026-12-04：同一天内追加内容（本版先后补了两批修复）时 date 改不动 ——
    //   今天还是今天，只加 items 的人就永远看不到。给 stamp 再加一段**内容指纹**
    //   （条目数 + 首末条长度）：内容一变就重新出现一次；条目没变则照旧不再打扰。
    //   用长度而不是 slice 文本，避免把中文/emoji 切成孤立代理。
    var stamp = String(rows[0].version || rows[0].date || '');
    if (rows[0].version && rows[0].date) {
      var firstLen = String(rows[0].items[0] || '').length;
      var lastLen = String(rows[0].items[rows[0].items.length - 1] || '').length;
      var fingerprint = rows[0].items.length + ':' + firstLen + ':' + lastLen;
      stamp = rows[0].version + '|' + rows[0].date + '|' + fingerprint;
    }
    if (stamp) {
      var closed = '';
      try { closed = localStorage.getItem(REPORT_KEY) || ''; } catch (e) { /* 隐私模式 */ }
      if (closed === stamp) return;
    }

    var h = '<div class="sr-head"><span class="sr-title">更新报告</span>' +
            '<span class="sr-sub">本版改了什么</span>' +
            '<button class="sr-x" id="stage-report-close" type="button"' +
            ' title="关闭更新报告（这个版本之后不再弹出）" aria-label="关闭更新报告（这个版本之后不再弹出）">' +
            '<svg viewBox="0 0 20 20" aria-hidden="true">' +
            '<path d="M2,0 L0,2 8,10 0,18 2,20 10,12 18,20 20,18 12,10 20,2 18,0 10,8 2,0Z"' +
            ' fill="currentColor" stroke="none" /></svg></button></div>';
    var latestHtml = '';
    var historyHtml = '';
    var historyCount = 0;
    for (var k = 0; k < rows.length; k++) {
      var r = rows[k];
      var foldable = k > 0;
      var sec = '<section class="sr-ver' + (foldable ? ' sr-ver--old' : '') + '">' +
           '<div class="sr-vh' + (foldable ? ' sr-vh--toggle" role="button" tabindex="0" aria-expanded="false' : '') + '">';
      if (foldable) sec += '<svg class="sr-caret" viewBox="0 0 10 10" aria-hidden="true"><path d="M3,1 L8,5 3,9Z" fill="currentColor" stroke="none"/></svg>';
      sec += '<span class="sr-vn">' + escHtml(r.version ? ('v' + r.version) : '') + '</span>' +
           '<span class="sr-vd">' + escHtml(r.date || '') + '</span>';
      if (foldable) sec += '<span class="sr-count" data-n="' + r.items.length + '">' + r.items.length + ' 条改动 · 点击展开</span>';
      sec += (k === 0 ? '<span class="sr-badge">最新</span>' : '') + '</div>';
      if (r.items.length) {
        var grouped = stageReportGroups(r.items);
        sec += '<div class="sr-body"' + (foldable ? ' hidden' : '') + '>';
        for (var g = 0; g < grouped.length; g++) {
          var grp = grouped[g];
          sec += '<div class="sr-group"><span class="sr-tag sr-tag--' + grp.id + '">' + grp.label + '</span><ul class="sr-list">';
          for (var n = 0; n < grp.items.length; n++) sec += '<li>' + emHtml(grp.items[n]) + '</li>';
          sec += '</ul></div>';
        }
        sec += '</div>';
      }
      sec += '</section>';
      if (k === 0) latestHtml += sec;
      else { historyHtml += sec; historyCount += 1; }
    }
    // 2026-11-26：更新报告默认只展开最新版；旧版本收进一个折叠区，
    // 空舞台不再被十几个版本标题占满（需要时仍可展开查看）。
    h += latestHtml;
    if (historyCount) {
      // 2026-12-12 性能修复：历史版本有 1400+ DOM 节点，一次性全建好塞进折叠区，
      // 会让「切回会话页」时整棵子树重新布局（实测切 sessions 20ms、其它页 2ms，
      // 首次启动最明显）。改成懒渲染：初始只放一行 summary，展开时才生成节点。
      h += '<details class="sr-history" data-lazy-history="1"><summary>历史版本（' + historyCount + ' 个）</summary>'
        + '</details>';
      // 把内容暂存到闭包变量，展开时注入（见下方 toggle 监听）。
      var pendingHistoryHtml = historyHtml;
    }

    var box = document.createElement('div');
    box.className = 'stage-report';
    box.id = 'stage-report';
    box.setAttribute('role', 'region');
    box.setAttribute('aria-label', '更新报告');
    box.innerHTML = h;

    var note = host.querySelector('.stage-note');
    if (note) host.insertBefore(box, note); else host.appendChild(box);
    host.classList.add('has-report');

    // r134c：吸顶条的渐隐只在「真的滚动过」时出现（is-scrolled 开关）。
    // 停在顶部时第一条目不该被 ::after 渐变罩暗半截；滚回顶上就恢复。
    // 监听滚动容器自己即可，passive 不抢滚动性能。
    box.addEventListener('scroll', function () {
      box.classList.toggle('is-scrolled', box.scrollTop > 2);
    }, { passive: true });

    // 2026-12-12：历史版本懒渲染 —— 首次展开 <details> 时才把 1400+ 节点注入 DOM。
    var histEl = box.querySelector('[data-lazy-history]');
    if (histEl && pendingHistoryHtml) {
      histEl.addEventListener('toggle', function () {
        if (!histEl.open || !pendingHistoryHtml) return;
        histEl.insertAdjacentHTML('beforeend', pendingHistoryHtml);
        pendingHistoryHtml = '';
        // 新注入的版本行也要能独立展开（下面那段绑定在初次渲染时已跑过，覆盖不到它们）。
        var inner = histEl.querySelectorAll('.sr-vh--toggle');
        for (var q = 0; q < inner.length; q++) {
          (function (vh) {
            function tg() {
              var body = vh.parentNode.querySelector('.sr-body');
              if (!body) return;
              var willHide = !body.hidden;
              body.hidden = willHide;
              vh.setAttribute('aria-expanded', String(!willHide));
              vh.classList.toggle('is-open', !willHide);
              var cnt = vh.querySelector('.sr-count');
              if (cnt) cnt.textContent = cnt.getAttribute('data-n') + ' 条改动 · ' + (willHide ? '点击展开' : '点击收起');
            }
            vh.addEventListener('click', tg);
            vh.addEventListener('keydown', function (ev) {
              if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); tg(); }
            });
          })(inner[q]);
        }
      }, { once: true });
    }

    // r134：旧版本折叠 —— 点版本行展开 / 收起；Enter / 空格同样可操作（role=button）。
    var toggles = box.querySelectorAll('.sr-vh--toggle');
    for (var t = 0; t < toggles.length; t++) {
      (function (vh) {
        function toggle() {
          var body = vh.parentNode.querySelector('.sr-body');
          if (!body) return;
          var willHide = !body.hidden;   // 当前展开 → 这次点了就是收起
          body.hidden = willHide;
          vh.setAttribute('aria-expanded', String(!willHide));
          vh.classList.toggle('is-open', !willHide);
          var cnt = vh.querySelector('.sr-count');
          if (cnt) cnt.textContent = cnt.getAttribute('data-n') + ' 条改动 · ' + (willHide ? '点击展开' : '点击收起');
        }
        vh.addEventListener('click', toggle);
        vh.addEventListener('keydown', function (ev) {
          if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); toggle(); }
        });
      })(toggles[t]);
    }

    // r106：× 关掉 —— 连同 has-report 一起摘掉，让 .stage-note 回到原来的居中布局
    // （与「数组清空 → 不渲染卡片」走同一条路径，不留半截状态）。
    var xb = box.querySelector('#stage-report-close');
    if (xb) xb.addEventListener('click', function () {
      if (box.parentNode) box.parentNode.removeChild(box);
      host.classList.remove('has-report');
      if (stamp) { try { localStorage.setItem(REPORT_KEY, stamp); } catch (e) { /* ignore */ } }
    });
  }
  renderStageReport();

  /* ══════════ 身份区同步 ══════════
     真机的连接状态由 01-boot.js 的 refreshStatus() 写进 #onebot-dot / #onebot-label，
     这里只做「搬运」：包装 refreshStatus，让它跑完后再镜像一次，不新增轮询。 */
  // R80（BUG-14）：写前比较缓存。旧逻辑每次 refreshStatus（本地配置 15s 一轮）
  // 都无条件写 innerHTML / 重设 img.src —— 值没变也整块重建 DOM；头像更惨：
  // src 重设 = 重新走一次 CDN 加载，表现为头像周期性闪烁/闪白。
  // 现在记住「上次写进去的值 + 当时的元素引用」，签名没变就整个跳过；
  // 元素引用也进签名 —— 万一边上别的地方把这块 DOM 重建了，不会被缓存骗过去。
  var lastIdent = null;
  function syncIdentity() {
    var st = (typeof state !== 'undefined' && state.status) || {};
    var ob = st.onebot || {};
    // ⚠️ 只信 state.status.onebot.connected，绝不"读顶栏 #onebot-label 的文字"兜底：
    //    未连接时 01-boot.js 写进去的是后端诊断原文，例如
    //    「协议端未运行或未监听 WS 端口」—— 里面含子串「运行」，
    //    按关键字匹配就会把「未运行」误判成「已连接」。实测过：后端明明
    //    connected:false，身份区却显示「在线 · 已连接 OneBot」，与右下角
    //    那条「还没连上」的提示自相矛盾。state.status 是唯一权威来源。
    var on = !!ob.connected;
    // 2026-10-23（P1-3）：后端持续无响应时（01-boot.js 的 statusFailStreak 判定），
    // state.status 是**过期数据** —— 身份卡再写"在线 · 已连接 OneBot"就是撒谎，
    // 而旧实现里这一刻界面一切如常，用户根本看不出后端已经挂了。
    // 副标题改口径 + 圆点转灰；名字保留（是旧值，但比抹掉更认得出是谁）。
    // syncIdentity 由 wrapRefreshStatus 的 .then 每次触发（refreshStatus 内部吞错、
    // promise 恒 resolve），所以 stale 置位后的下一轮轮询就会走到这里。
    var stale = !!(typeof state !== 'undefined' && state.statusStale);

    // 昵称与头像都跟随「当前登录 QQ」（照原型 syncIdentity 的语义）：
    // 后端 /api/status 的 onebot.self = { userId, nickname }（src/routes.js:588）。
    var self = ob.self || st.self || null;
    var uin = String((self && self.userId) || ob.selfId || ob.self_id || '').trim();
    var nick = String((self && self.nickname) || ob.nickname || ob.nick || '').trim();
    var name = nick || (uin ? 'QQ ' + uin : '');

    var elName = $('#ident-name');
    // 拿不到 QQ 号才算「未登录」；此时若 OneBot 其实连着，只说「已连接」，
    // 不再出现「未登录 / 已连接 OneBot」这种自相矛盾的两行。
    var nameText = name || (on ? '已连接' : '未登录');
    var elSub = $('#ident-sub');
    // 2026-11-19 修（第二轮 P2）：stale 变量原来声明后全程无引用 —— 后端失联时
    // state.status.onebot.connected 仍停留在上次读到的 true，身份卡继续亮绿点写
    // 「在线 · 已连接 OneBot」，与失联提示自相矛盾（正是 2192-2200 注释声称
    // 已修的老 bug 重现）。现在 stale 优先：圆点转橙（dot-wait，与 01-boot 的
    // 「等连接」同色）、副标题写「状态未知 · 后端失联」，名字保留旧值。
    var shownOn = on && !stale;
    var subHtml = '<span class="dot ' + (stale ? 'dot-wait' : (shownOn ? 'dot-on' : 'dot-off')) + '"></span>' +
      (stale ? '状态未知 · 后端失联' : (shownOn ? '在线 · 已连接 OneBot' : '未连接 OneBot'));

    // 头像：优先用后端给的地址；没有就按 QQ 号走本地缓存端点（2026-11-05 起，
    // 与记忆 / 存档 / 会话页统一，不再每次重绘都直连 q1.qlogo.cn）；
    // 两者都拿不到 → 保持默认企鹅（.avatar-default）。
    // ⚠️ /api/avatar 只认 5~12 位纯数字，脏 uin 不拼 URL，免得 404 反复打接口。
    var img = $('#sidebar-avatar');
    var box = img && img.parentNode;                    // .avatar
    // 2026-11-05 回归防护：/api/avatar 拉不到时回的是 404（旧 CDN 直链对无效号
    //   给的是 200 默认企鹅图），没有兜底就会留一张破图。失败时摘掉 src 与
    //   .logged-in，露出常显的 #avatar-default。⚠️ 用 flag 一次性绑定 ——
    //   历史 bug「表情包详情每打开一次就多挂一个失效回调」就是这么来的；
    //   #sidebar-avatar 是 index.html 常驻元素，不需要每次重绘重绑。
    //   CSP 禁内联 onerror，必须 addEventListener。
    if (img && !img.__sidebarAvFallbackBound) {
      img.__sidebarAvFallbackBound = true;
      img.addEventListener('error', function () {
        try {
          img.removeAttribute('src');
          if (img.parentNode) img.parentNode.classList.remove('logged-in');
        } catch (e) { /* 忽略 */ }
      });
      // 真实头像第一次换上时淡入 + 轻微放大，避免默认企鹅“啪”地换成照片。
      // 只在图片真正解码完成且 .avatar 仍处于登录态时播；加载失败走上面的 error。
      img.addEventListener('load', function () {
        try {
          if (!img.naturalWidth || !img.parentNode
              || !img.parentNode.classList.contains('logged-in')) return;
          if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true) return;
          // 2026-12-09：改走 qaAnimateOnce —— 后端给的 avatar URL 若带变动参数，
          // syncIdentity 的签名短路拦不住，src 会连着重设、load 连着触发，
          // 旧实现每触发一次就叠一段淡入。统一入口会先取消上一段。
          qaAnimateOnce(
            img,
            [
              { opacity: 0, transform: 'scale(.94)' },
              { opacity: 1, transform: 'none' }
            ],
            { duration: 200, easing: 'cubic-bezier(.22, 1, .36, 1)' }
          );
        } catch (e) { /* WAAPI 不可用则直接显示 */ }
      });
    }
    var url = String(ob.avatar || ob.avatarUrl || ob.face || '').trim();
    if (!url && /^\d{5,12}$/.test(String(uin || ''))) url = withConsoleToken('/api/avatar/' + uin + '?s=640');
    var avatarUsable = /^(https?:|data:|\/)/.test(url);

    // 「开始对话」副标题：有会话就显示第一个会话名，否则提示还没会话。
    // r51：① 启动链进行中（starting）副标题是进度条，跳过重建；
    //      ② 启动结束的结论（launchMsg，已连接/超时）要粘住——refreshStatus 的
    //        重渲染不能把它盖回会话名，用户下次点击时才清除。
    var sub = $('#launch-sub');
    var lb = $('#launch-btn');
    var launchVal = null;   // null = 这次不该写（没元素 / 进度条中）
    if (sub && lb) {
      if (lb.dataset.starting === '1') { launchVal = null; }
      else if (lb.dataset.launchMsg) { launchVal = lb.dataset.launchMsg; }
      else {
        var items = $$('#session-items .session-item');
        var first = items[0];
        // 2026-10-23 修复：取「会话名」而不是整个条目的 textContent，并且不再 slice(0, 18)。
        //   旧写法有两处问题：① textContent 会把群名、时间、状态、统计连成一串，
        //   截 18 字常常切在半个词上；② 硬切之后 CSS 的 text-overflow:ellipsis
        //   永远不会触发（实测 scrollWidth === clientWidth），于是显示成
        //   「战地五【9158】刻晴真爱粉交流群（」这种断在半句的残句。
        //   现在只取名字，溢出交给 #launch-sub 的省略号。
        var nameEl = first && first.querySelector('.session-chat');
        var txt = nameEl
          ? String(nameEl.getAttribute('title') || nameEl.textContent || '').trim()
          : (first ? String(first.getAttribute('title') || first.textContent || '').trim() : '');
        launchVal = txt || (items.length ? '进入会话列表' : '还没有会话');
      }
    }

    // 签名：值 + 元素引用。全都没变 → 这次刷新没有任何可写的，直接返回。
    var prevOnline = lastIdent ? lastIdent.online : null;
    if (lastIdent
      && lastIdent.elName === elName && lastIdent.elSub === elSub && lastIdent.img === img
      && lastIdent.nameText === nameText && lastIdent.subHtml === subHtml
      && lastIdent.avatarUrl === url && lastIdent.avatarUsable === avatarUsable
      && lastIdent.launchVal === launchVal) return;
    lastIdent = { elName: elName, elSub: elSub, img: img, nameText: nameText, subHtml: subHtml, avatarUrl: url, avatarUsable: avatarUsable, launchVal: launchVal, online: shownOn };

    if (elName) elName.textContent = nameText;
    if (elSub) {
      elSub.innerHTML = subHtml;
      // 在线状态真正变化时（首次拿到状态不算）给圆点一个 260ms 轻弹：
      // 上线 / 掉线 / 状态未知都不会再“颜色啪地一换”。
      if (prevOnline !== null && prevOnline !== shownOn) {
        var dotEl = elSub.querySelector('.dot');
        if (dotEl && !(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true)) {
          try {
            // 2026-12-09：改走 qaAnimateOnce。注意 elSub.innerHTML 每次重写都会换掉
            // .dot 节点，旧实现叠在同一节点上的多段弹跳不会互相取消；
            // 统一入口保证同一个节点同一时刻只有一段。
            qaAnimateOnce(
              dotEl,
              [
                { transform: 'scale(.65)' },
                { transform: 'scale(1.18)' },
                { transform: 'scale(1)' }
              ],
              { duration: 260, easing: 'cubic-bezier(.34, 1.3, .64, 1)' }
            );
          } catch (e) { /* WAAPI 不可用则保持静态 */ }
        }
      }
    }
    if (img) {
      // 头像 CDN 不需要、也不该把本机 origin 当 referer 带出去。
      img.referrerPolicy = 'no-referrer';
      if (avatarUsable) {
        img.src = url;
        box && box.classList.add('logged-in');
      } else {
        img.removeAttribute('src');
        box && box.classList.remove('logged-in');
      }
    }
    if (sub && launchVal !== null) sub.textContent = launchVal;
  }

  function wrapRefreshStatus() {
    if (typeof refreshStatus !== 'function') return;
    var raw = refreshStatus;
    refreshStatus = function () {
      var p = raw.apply(this, arguments);
      try { Promise.resolve(p).then(syncIdentity, syncIdentity); } catch (e) { syncIdentity(); }
      return p;
    };
  }

  /* ══════════ 主同步（switchTab 之后调用）══════════ */
  /* 顶栏一级页签的滑动白胶囊：JS 按当前 .active 的位置/宽度更新，
     切换页签时从上一颗滑到下一颗；初始定位不播动画。 */
  var topIndPrimed = false;
  var lastSideLaunchOn = false;
  // 2026-12-12 性能优化：顶栏切换卡顿的元凶是这里 —— 每次切页都读 4 个
  // offset* 属性 + getComputedStyle（CPU profile 里独占 ~48% 样本）。而这些坐标
  // 只依赖按钮布局，切换页签时按钮本身不动，变的只是"哪个 active"。
  // 因此按按钮缓存坐标：只在首次 / resize / 导航结构变化时量一次，切换时直接取缓存。
  var topIndCache = { sig: '', rects: {} };
  function measureTopInd(tabs) {
    var rects = {}, sig = '';
    var items = tabs.querySelectorAll('.nav-item');
    for (var i = 0; i < items.length; i++) {
      var b = items[i];
      var key = b.dataset.top || b.dataset.tab || String(i);
      var r = { left: b.offsetLeft, top: b.offsetTop, w: b.offsetWidth, h: b.offsetHeight };
      rects[key] = r;
      sig += key + ':' + r.left + ',' + r.w + '|';
    }
    topIndCache = { sig: sig, rects: rects };
    return rects;
  }
  function syncTopIndicator(animate) {
    var tabs = $('#tabs');
    if (!tabs) return;
    var ind = tabs.querySelector('.top-tab-ind');
    if (!ind) {
      ind = document.createElement('span');
      ind.className = 'top-tab-ind';
      ind.setAttribute('aria-hidden', 'true');
      tabs.insertBefore(ind, tabs.firstChild);
      tabs.classList.add('has-top-ind');
    }
    var active = tabs.querySelector('.nav-item.active');
    if (!active) { ind.style.opacity = '0'; return; }
    ind.style.opacity = '1';
    var key = active.dataset.top || active.dataset.tab || '';
    // sig 为空 = 外部（resize / 字体加载）判定了尺寸变化，强制重测。
    if (!topIndCache.sig) measureTopInd(tabs);
    var rect = topIndCache.rects[key];
    if (!rect) {
      // 缓存未命中（首次 / 导航结构变了）：批量量一次，之后切换走缓存。
      measureTopInd(tabs);
      rect = topIndCache.rects[key];
    }
    if (!rect) return;
    var left = rect.left, top = rect.top, w = rect.w, h = rect.h;
    var apply = function () {
      ind.style.transform = 'translateX(' + left + 'px)';
      ind.style.width = w + 'px';
      // top/height 恒为 0/32，CSS 早已不对它们做过渡；写它们只是白触发 layout。
      // 初始定位一次即可，切换时不再重写。
      if (!topIndPrimed) { ind.style.top = top + 'px'; ind.style.height = h + 'px'; }
    };
    // 2026-12-09 审查修复：摘 no-anim 的方式从「单次 rAF」改成「读一次计算样式再摘」。
    //   · 旧实现用 requestAnimationFrame 摘 no-anim。本项目自己在 01-boot.js 记录过
    //     「窗口被遮挡 / 最小化时 Chromium 会完全停发 rAF」—— 窗口隐藏期间那个回调
    //     不会执行，no-anim（transition:none）就一直挂着。
    //   · 更常见的是竞态：同一帧内若又走了一次 animate=true 分支，它先 remove('no-anim')
    //     再 apply()，胶囊没有"起始态"可过渡 → 瞬移而不是滑动。
    //   现在两段式：先写值 → 读一次 getComputedStyle 强制样式落地 → 再摘 class。
    //   读计算样式只作用于这一个元素，不触发整页布局。
    if (!animate) {
      ind.classList.add('no-anim');
      apply();
      try { void getComputedStyle(ind).transform; } catch (e) { /* 忽略 */ }
      ind.classList.remove('no-anim');
    } else {
      ind.classList.remove('no-anim');
      apply();
    }
  }

  function syncChrome(name) {
    var g = groupOfTab(name);
    // 顶栏一级高亮
    // ⚠️（2026-10-23 晚）壁纸页已收回「设置 → 外观与数据」，顶栏不再有 data-top="wallpaper"
    //    这颗按钮（见 index.html 该处注释）。但 GROUPS 里仍然保留 wallpaper 分组 ——
    //    showNav / panes.settings 那些判断都靠 g.key 区分，归到 settings 组会把设置页内容
    //    一起亮出来。所以这里单独做一次「归属映射」：进壁纸页时高亮设置，
    //    否则会出现"切进壁纸页、顶栏一个都不亮"的迷路感。
    var topKey = g.key === 'wallpaper' ? 'settings' : g.key;
    $$('#tabs .nav-item').forEach(function (b) {
      var on = b.dataset.top === topKey;
      b.classList.toggle('active', on);
      // ⚠️（2026-10-10 r86 修 P2）一级导航同样要能"读"出选中态 ——
      //    此前只有 .active 这个视觉类，读屏用户听到的是一排无差别的按钮。
      if (on) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    });
    // 顶栏白胶囊跟随当前一级页签；首次定位不播，切页时滑动。
    try { syncTopIndicator(topIndPrimed); topIndPrimed = true; } catch (e) { /* 非致命 */ }
    // 离开「会话」一级就别把全屏页留在屏幕上（用户点了别的页签 = 明确要去别处）
    if (bigpage && !bigpage.hidden && g.key !== 'sessions') {
      // ⚠️ 2026-11-20 修（P1）：15-chat-chrome 的 sync() 挂在全屏页的 hidden 上，
      //    它会在微任务里用 bpPrevSub 把 tab "还原"回打开全屏页之前那页 ——
      //    于是这里刚切到设置/连接，转头又被顶回会话页（用户看到"闪一下"）。
      //    打一个短时标记，让 15 跳过这一次还原（见 15 的同名判断）。
      try { window.__ccSuppressBpRestore = Date.now(); } catch (e2) { /* 忽略 */ }
      closeBigPage();
    }

    var isLaunch = name === 'sessions';
    sideLaunch && (sideLaunch.hidden = !isLaunch);
    // 从别的页切回会话首页：左下角头像 / 开始对话 / 两个小按钮按 PCL 左栏手感
    // 依次弹入一次；停留在本页时的状态刷新不会重播。
    if (isLaunch && sideLaunch && !lastSideLaunchOn
        && typeof qaSideCascade === 'function') {
      try { qaSideCascade(sideLaunch, '.idwrap, .side-actions', { step: 32, maxDelay: 120, limit: 6 }); } catch (e) { /* 忽略 */ }
    }
    lastSideLaunchOn = isLaunch;
    // 左栏中间那块：启动页是启动块、设置页是设置分区菜单，其余页是「二级导航」。
    // ⚠️ 存档 / 记忆 也必须显示二级导航 —— 它们与「会话」同属一级，若这里一并隐掉，
    //    用户就没有任何途径在这三页之间来回切（原型在 存档/记忆 页的左栏同时列
    //    「消息记录」导航与群聊列表；本实现把列表交给该页自己的 .list-pane 承担）。
    // 壁纸页同设置页：左栏不挂二级导航（它没有二级页，整页自己带两栏）。
    // 桌宠 2026-10-24 起也走二级导航（ops 组第三项），所以这条判断里不再有 pet。
    var showNav = !isLaunch && g.key !== 'settings' && g.key !== 'wallpaper';
    sideNav && (sideNav.hidden = !showNav);

    // 每页一份的列表栏
    var settingsWasHidden = panes.settings ? panes.settings.hidden : true;
    panes.chats && (panes.chats.hidden = name !== 'chats');
    panes.memory && (panes.memory.hidden = name !== 'memory');
    panes.settings && (panes.settings.hidden = g.key !== 'settings');
    // 从别的页切回设置：左栏若已有上次的菜单，立刻从 -25px 开始入场，
    // 不等 loadSettings 的 /api/config 回包；回包后的重建会按已过去时间续播。
    if (g.key !== 'settings' && typeof settingsSideEnterAt !== 'undefined') settingsSideEnterAt = 0;
    if (settingsWasHidden && g.key === 'settings' && panes.settings
        && panes.settings.querySelector('.settings-menu-item')
        && typeof animateSettingsSidebarIn === 'function'
        && typeof settingsSideEnterAt !== 'undefined' && settingsSideEnterAt) {
      try { animateSettingsSidebarIn(panes.settings, performance.now() - settingsSideEnterAt); } catch (e) { /* 忽略 */ }
    }
    // r36：社区块已从左栏迁到设置页内容区底部（#view-settings > .settings-foot），
    // 随 view 显隐，这里不再管。

    syncSidebarWidth(name, g);
    // 存档 / 记忆 的左栏里要同时有「消息记录」导航（列在列表栏上方）
    if (!sideNav.hidden) renderSideNav(name, g);
    if (bigpage && !bigpage.hidden && bpMode === 'setup') { renderSetupNav(); renderSetupPane(); }
    syncIdentity();
  }

  // 包裹 switchTab：00-core.js 本体不动，切页后补一次外壳同步。
  if (typeof switchTab === 'function') {
    var rawSwitch = switchTab;
    switchTab = function (name) {
      // 进入设置页时给左栏发一张「播放入场」的欠条：真正的播放由首次
      // renderSettingsSidebar 兑现（那时 DOM 已建好、左栏也已由 syncChrome 显示）。
      var prevTab = (typeof state !== 'undefined' && state.tab) || '';
      if (name === 'settings' && prevTab !== 'settings' && typeof beginSettingsSideEnter === 'function') {
        try { beginSettingsSideEnter(); } catch (e) { /* 动画失败不影响切页 */ }
      }
      var r = rawSwitch.apply(this, arguments);
      // ⚠️（2026-10-17 N3 复核）**刻意静默**：syncChrome 只负责外壳高亮/左栏这类
      //    纯视觉同步，失败时页面本身已经切过去了 —— 再弹一个提示框反而更打断。
      //    保留 console.warn 作为线索即可。
      try { syncChrome(name); } catch (e) { console.warn('[chrome] 同步失败：', e && e.message); }
      return r;
    };
  }

  /* 包一层 renderSettings（06-settings-render.js 的全局函数，与 switchTab 同一种做法）：
     「会话设置」页的「编辑本会话人设」复用全局页的 openPerChatPersonaModal，那个弹窗
     保存后只调 renderSettings() 刷全局页 —— 不包这一层，改完人设回到全屏页摘要还是旧的。 */
  if (typeof renderSettings === 'function') {
    var rawRenderSettings = renderSettings;
    renderSettings = function () {
      var r = rawRenderSettings.apply(this, arguments);
      try { if (bigpage && !bigpage.hidden && bpMode === 'setup') renderSetupPane(); } catch (e) { /* ignore */ }
      return r;
    };
  }

  /* 包一层 updateUsagePage（04-archive-usage.js 的全局函数，与 switchTab 同一种做法）：
     它每次都会重画三张图，而图表的宽度是量容器得来的 —— 隐藏的块 clientWidth 是 0，
     会把图拉成整页宽。所以**先**把维度可见性定下来，**再**让它去量、去画。 */
  if (typeof updateUsagePage === 'function') {
    var rawUpdateUsage = updateUsagePage;
    updateUsagePage = function (stats) {
      applyUsageDim(stats);
      return rawUpdateUsage.apply(this, arguments);
    };
  }

  wrapRefreshStatus();

  // 首屏同步：DOM 就绪即可（脚本是 defer，元素已解析完）。
  syncChrome((typeof state !== 'undefined' && state.tab) || 'sessions');
  // 窗口 / 字体 / 导航项宽度变化后重新对齐顶栏白胶囊（不播动画）。
  // 尺寸变了 → 缓存的按钮坐标作废，重测一次再定位。
  window.addEventListener('resize', function () {
    topIndCache.sig = '';
    try { syncTopIndicator(false); } catch (e) { /* 忽略 */ }
  });
  try {
    if (typeof ResizeObserver === 'function' && $('#tabs')) {
      new ResizeObserver(function () {
        topIndCache.sig = '';
        try { syncTopIndicator(false); } catch (e) { /* 忽略 */ }
      }).observe($('#tabs'));
    }
  } catch (e) { /* 旧环境忽略 */ }
  // 2026-11-16 审查修复：身份同步每 3s 做多次 querySelector + 一次全列表查询，
  // 窗口隐藏时跳过（恢复可见时立即补一次，避免身份区停在旧状态）。
  setInterval(() => { if (!document.hidden) syncIdentity(); }, 3000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { try { syncIdentity(); } catch { /* 忽略 */ } }
  });
  // 首屏后补一次：此时 status 可能已由 11-init 拉到
  setTimeout(syncIdentity, 1500);
})();
