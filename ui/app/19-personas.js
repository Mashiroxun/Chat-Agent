// 〔已安装的人设〕—— 左栏「下载 → 已安装 → 人设」
'use strict';
/* ══════════════════════════════════════════════════════════════
   为什么单独开一页（2026-10-22）：
     人设落在 config.customPersonas，但在此之前**没有任何界面列出它们** ——
     市场页只给市场条目打「已应用」徽标；设置页只有一个「选择人设」弹窗，
     而那个弹窗的语义是"挑一个填进角色设定"，不是"看看我装了哪些"。
     于是用户装了几个、装的是什么、怎么切走、怎么删，全都看不见。
     技能和插件在「已安装」段各有一页，人设是同一类东西却没有 —— 这是
     信息架构的缺口，不是样式问题。

   与技能 / 插件页的关键差别：
     那两个是**开关型**（每个独立启用/关闭）；人设是**单选型**（同一时间只有
     一个 roleText 生效）。所以这里没有开关，只有「使用中」标记 + 「使用」按钮。
   ══════════════════════════════════════════════════════════════ */

var PERSONA_SRC = {
  builtin: { label: '内置', tip: '随应用一起提供的人设' },
  market: { label: '市场', tip: '从人设市场装的' },
  custom: { label: '自定义', tip: '自己在设置页写的' }
};

/* 状态筛选（与插件页的 MODULE_FILTER 同款三档）。
   人设只有"使用中 / 未使用"两种状态，所以没有插件页那两档
   （依赖未就绪 / 加载失败 —— 人设是纯文本，不存在加载失败）。
   放模块级：切走再回来保留筛选，跟插件页行为一致。 */
var personasFilter = 'all';   // all | on | off

/* 切换进行中的闸门。
   全局人设是单选，但连点两个开关会发两个 POST —— 后端 updateConfig 虽然是同步
   读-改-写、最终值以最后一次为准，前端两次 renderPersonasPage 交错却会让用户
   看到"两个都亮过一下"的中间态。串行化最省事：上一次没回来就忽略新的点击。 */
var personasSwitching = false;

/** 人设市场 17 的试用/还原锁（跨文件；未加载时按空闲处理）。 */
function personaTrialBusy() {
  return (typeof personaApplyInFlight !== 'undefined' && personaApplyInFlight)
    || (typeof personaUndoInFlight !== 'undefined' && personaUndoInFlight);
}

/* 最近一次把人设列表渲染到了哪个容器。
   2026-10-22：会话设置（全屏页）的右栏也要渲染同一套列表，容器不再是固定的
   #personas-page。所有"操作完重画"的路径（开关 / 删除 / 筛选）都调无参的
   renderPersonasPage()，靠这个变量找回家 —— 否则在会话设置里点一下开关，
   重画会画到后台那个隐藏的人设页上，眼前这份纹丝不动。 */
var personasHost = null;

/* 加载代次：主页面与「会话设置」右栏会同时调 loadPersonasPage；删除/切换后
   又立即重拉。没有代次时晚到的旧 /api/persona-templates 会把已删除条目写回。
   只允许最新一次加载写 state/DOM。 */
var personasLoadSeq = 0;

function personaHostEl() {
  // 只认"还在 DOM 里且真的可见"的那个容器。会话设置是全屏页，关掉之后
  // #bp-setup-scroll 仍然挂在 DOM 上、只是被隐藏 —— 不判可见性的话，
  // 回到人设页点开关会重画到那个看不见的右栏里，眼前纹丝不动。
  if (personasHost && document.body.contains(personasHost) && personasHost.getClientRects().length) {
    return personasHost;
  }
  return document.getElementById('personas-page');
}

/** 当前生效的人设正文（config.persona.roleText）。 */
function personaCurrentText() {
  return String((typeof state !== 'undefined' && state.config && state.config.persona && state.config.persona.roleText) || '').trim();
}

/** 是否就是当前生效的那一个。判据与设置页「选择人设」一致：比正文，不比名字。 */
/**
 * 当前生效的人设 id —— **第一个**正文匹配的模板。
 *
 * config 里只存 roleText，没有"当前用的是哪个模板"的字段，所以只能靠正文反查。
 * ⚠️ 2026-10-22：判据从"每张卡各自比正文"改成"全局只认第一个匹配的 id"。
 *    原因是全局人设**同时只能有一个**：用户如果把同一个 .txt 导入两次，
 *    两个人设正文完全相同，按正文比对会让两张卡同时显示「使用中」、两个开关
 *    同时打开 —— 看起来像能同时启用两个。改成只认第一个 id 后，无论重复多少份，
 *    最多只有一个亮。
 *    顺序取自 state.personaTemplates 的插入顺序（内置在前、自定义按数组序），稳定。
 */
function personaCurrentId() {
  const cur = personaCurrentText();
  if (!cur) return '';
  const tpl = (typeof state !== 'undefined' && state.personaTemplates) || {};
  for (const [id, p] of Object.entries(tpl)) {
    if (String((p && p.text) || '').trim() === cur) return id;
  }
  return '';
}

/** 这个 id 是不是当前生效的那一个。全局人设是单选，所以至多一个 id 返回 true。 */
function personaIsCurrent(id) {
  return !!id && id === personaCurrentId();
}

/**
 * 把 state.personaTemplates 摊成列表。
 * custom_N 里的 N 就是 customPersonas 的下标 —— 靠它区分"从市场装的"和"自己写的"：
 * GET /api/persona-templates 只回 id/name/text/builtin，不回 source。
 */
function personaInstalledList() {
  const tpl = (typeof state !== 'undefined' && state.personaTemplates) || {};
  const customs = (typeof state !== 'undefined' && Array.isArray(state.config && state.config.customPersonas))
    ? state.config.customPersonas : [];
  const out = [];
  for (const [id, p] of Object.entries(tpl)) {
    const builtin = !!p.builtin;
    let source = 'builtin';
    let author = '';
    if (!builtin) {
      const m = /^custom_(\d+)$/.exec(id);
      const rec = m ? customs[Number(m[1])] : null;
      source = (rec && (rec.sourceId || rec.marketId)) ? 'market' : 'custom';
      author = String((rec && rec.author) || '');
    }
    out.push({ id, name: String(p.name || id), text: String(p.text || ''), builtin, source, author });
  }
  // 使用中的排最前 → 内置在前 → 按名字
  out.sort((a, b) =>
    (personaIsCurrent(b.id) ? 1 : 0) - (personaIsCurrent(a.id) ? 1 : 0)
    || (b.builtin ? 1 : 0) - (a.builtin ? 1 : 0)
    || a.name.localeCompare(b.name, 'zh'));
  return out;
}

/* ══════════════════════════════════════════════════════════════
   渲染
   ══════════════════════════════════════════════════════════════ */

/**
 * 人设页的「?」说明弹窗（2026-10-27）。
 *
 * 这段内容原来是人设页顶部一条常驻 <details>（"人设是纯文本 —— 换的是它怎么说话"）。
 * 与技能 / 插件页统一：说明是"要查才看"的参考资料，页面只留标题 + 计数 + 卡片。
 * 弹窗外壳复用 openHelpModalShell()（06-settings-render.js），Esc / 遮罩 / 焦点陷阱
 * 三件事只有那一处实现。
 *
 * 页面上的黄色警告**没有**搬进来：那些是"你现在切换会不生效"的状态提示，跟所在
 * 会话/插件配置有关，属于当下事实，不属于说明。
 */
function openPersonaHelpModal() {
  const { body } = openHelpModalShell('人设');
  body.innerHTML = `
    <div class="help-sec">
      <div class="help-sec-t">人设是纯文本 —— 换的是它怎么说话，不改能力</div>
      <div class="hint help-sec-b">
        人设只决定<b>语气、身份和说话方式</b>，不会改变它能做什么：技能和插件照旧，装了什么就有什么。<br />
        <b>同一时间只有一个生效</b>：打开某张卡的开关就切过去，关掉会回落到内置默认。<br />
        来源分三种：<b>内置</b>（随应用提供）、<b>市场</b>（从「人设下载」装的）、<b>自定义</b>（自己写的，可以删）。
      </div>
    </div>
    <div class="help-sec-t">生效优先级（从高到低）</div>
    <div class="hint" style="margin:4px 0 0">
      <b>主人专属人设</b> → <b>会话独立人设</b> → <b>全局人设</b>（就是这一页选的） → <b>内置默认</b><br />
      前两层不在这页改：主人专属由「主人识别」插件提供，会话独立人设在该会话的设置里改。
      命中前两层时，这一页的切换对它们不生效 —— 页面上会单独标出来。
    </div>`;
}

/**
 * 会话设置右栏里的“切换/使用/删除人设”重画时，必须沿用当前宿主与 compact 模式。
 * 2026-11-23 修（P2）：旧代码直接 renderPersonasPage()，会把右栏画成完整页版式，
 * 并继承主页面的筛选（刚启用的人设在“未使用”档下直接消失）。
 */
function rerenderPersonasAfterChange(keepScroll = false) {
  const box = personasHost || personaHostEl();
  if (!box) return;
  const compact = box.id !== 'personas-page';
  renderPersonasPage({ box, compact, keepScroll });
}

function renderPersonasPage(opts) {
  const o = opts || {};
  const box = o.box || personaHostEl();
  if (!box) return;
  personasHost = box;
  // compact：会话设置右栏那种窄容器 —— 去掉底部尾注（那块是"全局概览"，
  // 属于人设页的收尾，塞进右栏只会把卡片往下推）。
  const compact = !!o.compact;
  // keepScroll：切换人设 / 删除后重画时保住滚动位置。列表内容几乎没变
  //（只换一个开关状态），弹回顶部会让用户重新找刚才那一张。
  // 筛选变化**不**传这个 —— 那时内容整个变了，回顶部才是对的。
  const keepScroll = !!o.keepScroll;
  const prevTop = keepScroll ? box.scrollTop : 0;
  const all = personaInstalledList();
  const cur = all.find((x) => personaIsCurrent(x.id));
  const onCount = cur ? 1 : 0;
  // 筛选后的列表；统计（页头那个 X / N、筛选条的数字）一律按全量算，
  // 否则"使用中 1"在切到「未使用」档后会变成 0，看着像状态丢了。
  // 2026-10-23：筛选状态是模块级变量，主页「下载→已安装→人设」与会话设置右栏**共用**。
  // 群友反馈「会话设置里的人设选择：人设库有 5 个，只显示 4 个，也不能往下滑」，
  // 根因就是这次共用：右栏只想给本会话挑一个人设，却继承了主页面留下的「未使用」筛选
  // —— 正在用的那 1 个被过滤掉，剩 4 个（2 行）不足一屏，于是既看不到第 5 个、也没有
  // 滚动条，看上去像被裁掉了。
  // 实测（无头浏览器 + CDP 量真实布局）：#bp-setup-scroll（.bp-scroll）的
  // overflow-y:auto 与 flex 高度链都正常，8 张卡时 scrollHeight 878 > clientHeight 621、
  // scrollTop 能滚到底 —— 容器本身没有问题，纯粹是筛选把条目藏了。
  // 修法：compact（会话设置右栏）不参与全局筛选，永远按「全部」渲染；筛选条也不显示。
  const effFilter = compact ? 'all' : personasFilter;
  const list = all.filter((x) => {
    if (effFilter === 'on') return personaIsCurrent(x.id);
    if (effFilter === 'off') return !personaIsCurrent(x.id);
    return true;
  });
  // 两个"覆盖全局"的隐形层，必须在**切换的地方**报出来 —— 设置页已经报过，
  // 但用户是在这一页按开关的。不报的话，他切完发现那几个会话/主人那边行为没变，
  // 只会觉得"这个开关坏了"。判定口径与 06-settings-render.js 的摘要卡完全一致：
  //   ① personaByChat：personaForChat 逐会话合并，优先级高于全局
  //   ② owner-identity 插件：主人发言时 persona = ownerPersona || personaForChat(...)
  const perChat = (state.config && state.config.personaByChat) || {};
  const perChatActive = Object.values(perChat)
    .filter((v) => v && (v.roleText || v.participation || v.customRules || v.systemPromptOverride)).length;
  const ownerCfg = ((state.config && state.config.skills) || {})['owner-identity'] || {};
  const ownerOn = ownerCfg.personaEnabled === true && !!String(ownerCfg.personaRoleText || '').trim();
  // 第三个隐形层：覆盖了系统提示词、但没留 {roleText} 占位符。
  // buildSystemPrompt 的 override 分支是「整段替换」再 replaceAll('{roleText}', ...)，
  // 所以占位符不在 = 人设正文根本没有注入点 —— 在这页怎么切都没反应，
  // 而且界面上一切正常（开关会动、卡片会换），最难自查的一种。
  const overrideText = String((state.config && state.config.persona && state.config.persona.systemPromptOverride) || '').trim();
  const overrideNoRole = !!overrideText && overrideText.indexOf('{roleText}') < 0;

  // 2026-10-22 第三版：与插件卡**同构**。
  //   上一版虽然用了 .mcard，但把操作放成了底部一整行文字钮，于是：
  //   ① .mcard-state 的 margin-left:auto 把「使用中」推到卡片最右，和名称之间
  //      拉开一大段（插件卡的「生效中」是紧跟版本号的）；
  //   ② 多一条分隔线 + 一行按钮，卡片比插件卡高一截。
  //   用户一眼就看出"样式不一样"。现在改成插件卡那套：右侧图标（预览 + 开关），
  //   删除放右下角，卡片高度和插件卡完全一致。
  // 2026-10-23：第四处破相 —— 「全局人设 · 所有会话共用」当时独占卡片第 4 行，
  //   于是"使用中"的人设卡比同页其他人设卡、比插件卡高一截（用户截图对比
  //   记忆系统插件卡后指出"卡片大小不一致"）。已改为 .mcard-dir 行内后缀标签
  //   （.ps-global-tag，hover 看完整解释），结构回到"标题 + 简介（固定两行）
  //   + 元信息单行"三件套。**教训：这套卡片的等高是硬约定，任何"觉得重要就
  //   再加一行"都会破相 —— 新信息一律并入既有行或收进 hover。**
  //   开关语义：开 = 用这个人设，关 = 回落到内置默认（人设是单选，没有"都关掉"）。
  // 齿轮：编辑自定义人设。造型与插件卡那颗完全一致（06-settings-render.js 的 GEAR_SVG）。
  const GEAR_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true">'
    + '<circle cx="12" cy="12" r="3.2"/>'
    + '<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/>'
    + '</svg>';
  const EYE_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true">'
    + '<path d="M1.8 12S5.4 5.6 12 5.6 22.2 12 22.2 12 18.6 18.4 12 18.4 1.8 12 1.8 12z"/>'
    + '<circle cx="12" cy="12" r="3.1"/>'
    + '</svg>';
  const TRASH_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true">'
    + '<path d="M3 6h18"/>'
    + '<path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/>'
    + '<path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>'
    + '<path d="M10 11v6"/><path d="M14 11v6"/>'
    + '</svg>';
  const cards = list.map((x) => {
    const isCur = personaIsCurrent(x.id);
    // 描述取正文前 120 字。**先剥掉 Markdown 标记**：人设卡正文普遍以
    // "# 角色卡：… ## 一、你是谁" 开头，原样塞进小卡会满屏 # 和 **，
    // 而这里要的是"一眼看出这是谁"，不是原文。
    const desc = String(x.text)
      .replace(/^[ \t]*#{1,6}[ \t]*/gm, '')   // 行首标题井号
      .replace(/\*\*|__/g, '')                // 粗体标记
      .replace(/^[ \t]*[-*+][ \t]+/gm, '')    // 行首列表符号
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);
    return `
      <div class="mcard mcard-big persona-card${isCur ? ' mcard-on' : ''}"
           data-ps-card="${esc(x.id)}" role="button" tabindex="0"
           title="${isCur ? '正在使用这个人设 · 点击预览' : '点击预览'}">
        <div class="mcard-info">
          <div class="mcard-title-line">
            <span class="mcard-name">${esc(x.name)}</span>
            <span class="skill-card__ver" title="${esc(PERSONA_SRC[x.source].tip)}">${esc(PERSONA_SRC[x.source].label)}</span>
            <span class="mcard-state">${isCur ? '使用中' : ''}</span>
          </div>
          <div class="mcard-desc">${esc(desc || '（正文为空）')}</div>
          <div class="mcard-dir">≡ ${esc(personaFmtLen(x.text.length))}</div>
          ${isCur ? `<div class="ps-global-note" title="这是**全局**人设：所有没单独配置人设的会话都用它。单独配过的那几个不受影响，页头会提示数量。">全局人设 · 所有会话共用</div>` : ''}
        </div>
        <div class="mcard-acts">
          <button class="mcard-gear" type="button" data-ps-preview="${esc(x.id)}" title="预览正文" aria-label="预览 ${esc(x.name)}">${EYE_SVG}</button>
          ${x.builtin ? '' : `<button class="mcard-gear" type="button" data-ps-edit="${esc(x.id)}" title="编辑这个人设（改名称 / 正文 / 附加规则）" aria-label="编辑 ${esc(x.name)}">${GEAR_SVG}</button>`}
          <label class="mcard-sw" title="${isCur ? '正在使用 —— 关闭会回落到内置默认人设' : '使用这个人设'}">
            <input type="checkbox" class="sw" data-ps-use-sw="${esc(x.id)}" ${isCur ? 'checked' : ''} />
          </label>
        </div>
        ${x.builtin ? '' : `<button class="mcard-del" type="button" data-ps-del="${esc(x.id)}" title="删除这个人设" aria-label="删除 ${esc(x.name)}">${TRASH_SVG}</button>`}
      </div>`;
  }).join('');

  // 外层容器照抄插件页：.usage-wrap（max-width 940 居中）→ .usage-head → 网格。
  // 这不是"抄着好看"—— 插件页就是这套，容器不同则卡片宽度、左边距、滚动行为全变，
  // 同一套 .mcard 会长成两个样子。
  // 状态筛选条：与插件页 .mod-filters 同款写法（选中态用主题强调色内联，
  // 不新增一次性 CSS）。人设只有"使用中 / 未使用"两态，所以是三档不是四档。
  const filterBar = `<div class="mod-filters mod-filters--status" role="group" aria-label="按状态筛选">`
    + '<span class="mod-flt-label">状态</span>'
    + '<span class="mod-flt-ind" aria-hidden="true"></span>'
    + [
        { id: 'all', label: '全部', n: all.length },
        { id: 'on', label: '使用中', n: onCount },
        { id: 'off', label: '未使用', n: all.length - onCount }
      ].map((f) => `<button type="button" class="mod-flt${f.id === personasFilter ? ' on' : ''}" data-ps-filter="${f.id}" aria-pressed="${f.id === personasFilter ? 'true' : 'false'}">${f.label}<span class="mod-flt-n">${f.n}</span></button>`).join('')
    // 2026-10-23：显式标出"当前显示几个 / 一共几个"。
    // 反馈来源：用户说「人设库里有 5 个，只显示 4 个，还不能往下滑」。
    // 实测（无头浏览器量真实布局）：.usage-pane 的滚动本身正常 —— 8 张卡时
    // scrollHeight 878 > clientHeight 621，scrollTop 能滚到底。真正会"少一个"
    // 的是筛选：切到「未使用」后，正在用的那 1 个被过滤掉，剩 4 个不足一屏，
    // 于是既看不到第 5 个、也没有滚动条，看上去像"被裁掉了"。
    // 这行字让"筛选导致的减少"和"渲染丢失"一眼可辨。
    + `<span class="hint" style="margin-left:auto;white-space:nowrap">当前显示 ${list.length} / 共 ${all.length}${
        list.length < all.length ? `（已按「${personasFilter === 'on' ? '使用中' : '未使用'}」筛选）` : ''}</span>`
    + '</div>';

  // 尾注：与技能页（共注册 N 个工具）/ 插件页（共提供 N 个能力）同一套版式。
  // 人设没有"能力/工具"这种可枚举的东西，最有用的是**体量**：正文会整段注入
  // 系统提示词，字数直接换算成 token —— 用户能一眼看出哪一类人设"重"。
  // 统计一律按全量 all，不随筛选变。
  const bySrc = { builtin: [], market: [], custom: [] };
  for (const x of all) bySrc[x.source].push(x);
  const sumLen = (arr) => arr.reduce((s, x) => s + x.text.length, 0);
  const footer = all.length ? `
      <h3 class="usage-h3">这 ${all.length} 个人设合计 ${esc(personaFmtLen(sumLen(all)))}</h3>
      <div class="hint" style="margin-bottom:6px">人设正文会<b>整段注入系统提示词</b> —— 字越多占的 token 越多；短了又撑不起性格，按需取舍。</div>
      <div class="tool-meta" style="gap:6px">${Object.entries(bySrc)
        .filter(([, arr]) => arr.length)
        .map(([k, arr]) => `<span class="tool-dep" title="${esc(PERSONA_SRC[k].tip)}">${esc(PERSONA_SRC[k].label)} ${arr.length} 个 · ${esc(personaFmtLen(sumLen(arr)))}</span>`)
        .join('')}</div>` : '';

  box.innerHTML = `
    <div class="usage-wrap">
      <div class="usage-head">
        <h2>人设<button class="h2-help" type="button" data-ps-help
              aria-label="人设说明：怎么生效、有哪些来源、优先级怎么排"
              title="人设怎么生效、有哪些来源、优先级怎么排">?</button></h2>
        <div class="usage-days">
          <span class="uc-tag" title="共 ${all.length} 个人设，其中 ${onCount} 个正在使用">${onCount} / ${all.length} 使用中</span>
          <button class="btn btn-small" type="button" data-ps-gomarket title="去人设市场装新的">去市场</button>
          <button class="btn btn-small" type="button" data-ps-add title="自己写一个人设（也可以把 .txt 拖进弹窗）">＋ 添加人设</button>
          <button class="btn btn-small" type="button" data-ps-refresh title="重新读取人设列表">刷新</button>
        </div>
      </div>
      <div class="hint" style="margin-bottom:10px">
        ${cur
          ? `现在用的是「<b>${esc(cur.name)}</b>」。右侧开关打开即切换，不用重启。`
          : '当前还没有应用任何人设，用的是内置默认。'}
      </div>
      <!-- 说明原先是一条常驻的 <details>（2026-10-09 r30 版），2026-10-27 收进页头「?」：
           与技能 / 插件页统一 —— 说明是"要查才看"的参考资料，页面只留标题 + 计数 + 卡片。
           条件性的黄色警告（独立人设 / 主人专属 / 提示词占位符）仍留在页面上：
           它们是"你现在切换会不生效"的状态提示，不是说明。 -->
      ${perChatActive ? `<div class="hint" style="color:var(--orange);margin:0 0 12px">⚠️ 有 <b>${perChatActive}</b> 个会话配了独立人设（优先级高于全局）—— 在这里切换对它们<b>不生效</b>，要改得去那个会话的设置里改。</div>` : ''}
      ${ownerOn ? '<div class="hint" style="color:var(--orange);margin:0 0 12px">⚠️ 主人识别插件已启用「主人专属人设」—— 主人发言时优先用它，这里的切换对主人<b>不生效</b>。</div>' : ''}
      ${overrideNoRole ? '<div class="hint" style="color:var(--orange);margin:0 0 12px">⚠️ 你覆盖了<b>系统提示词</b>，但里面没有 <code>{roleText}</code> 占位符 —— 人设正文没有注入点，<b>在这里切换不会有任何效果</b>。去「设置 → 人设与记忆」把占位符加回去。</div>' : ''}
      ${compact ? '' : filterBar}
      <div class="ps-grid">${cards || `<div class="empty-hint" style="grid-column:1/-1">${
        all.length ? '这一档里没有条目。' : '还没有任何人设 —— 去「人设下载」装一个，或点上面「＋ 添加人设」自己写一个。'
      }</div>`}</div>
      ${compact ? '' : footer}
    </div>`;
  // 2026-12-08：筛选指示条落位（重建后 / 首次渲染），下一帧再补一次。
  syncModFilterIndicators(box);
  ensureModFilterIndicatorObserver();
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => { try { syncModFilterIndicators(box); } catch { /* ignore */ } });
  }
  if (keepScroll) box.scrollTop = prevTop;
  // 2026-12-08：首次进入人设页时卡片可能是在异步取完数据后才建的 ——
  // 和技能 / 插件页一样，切页窗口内补播一次错峰淡入。
  if (!compact && typeof window.__qaModuleCardsEnter === 'function') {
    try { window.__qaModuleCardsEnter(box); } catch (e) { /* 忽略 */ }
  }
}

/* ══════════════════════════════════════════════════════════════
   加载
   ══════════════════════════════════════════════════════════════ */
/**
 * 拉人设模板 + 相关 config 字段，写回 state。**不碰任何 DOM。**
 * 人设页（#personas-page）和会话设置右栏（#bp-setup-scroll）共用它 ——
 * 两边各自只负责渲染，数据这一份逻辑不要写两遍。
 */
async function refreshPersonaData(seq = personasLoadSeq) {
  const [tplData, cfg] = await Promise.all([
    api('/api/persona-templates', { timeoutMs: 15000 }),
    api('/api/config', { timeoutMs: 10000 })
  ]);
  if (seq !== personasLoadSeq) return null;
  const map = {};
  for (const t of ((tplData && tplData.templates) || [])) {
    // customRules 必须带上：personaForChat 是**逐字段合并**（roleText / customRules /
    // systemPromptOverride / participation），切换时只写 roleText 会让上一个人设的
    // 附加规则残留下来，两套设定串味。设置页的「选择人设」就是同步它的。
    map[t.id] = { name: t.name, text: t.text, builtin: !!t.builtin, customRules: t.customRules || '' };
  }
  state.personaTemplates = map;
  // GET /api/config 回的是**脱敏后的 config 本体**（不是 {config} 包一层）。
  // 只摘需要的字段回填，不整体覆盖 state.config —— sanitizeConfig 会把 apiKey
  // 等换成掩码，整包覆盖会让别处读到假值。
  // personaByChat / skills 是页头那两条覆盖警告要用的，一并带上。
  if (cfg && typeof cfg === 'object') {
    state.config = state.config || {};
    if (cfg.persona) state.config.persona = cfg.persona;
    if (Array.isArray(cfg.customPersonas)) state.config.customPersonas = cfg.customPersonas;
    if (cfg.personaByChat) state.config.personaByChat = cfg.personaByChat;
    if (cfg.skills) state.config.skills = cfg.skills;
  }
  return map;
}

/** 人设统计（供会话设置左栏那一条用）：共几个、几个在用。 */
function personaStatOf() {
  const list = personaInstalledList();
  return { total: list.length, on: personaCurrentId() ? 1 : 0 };
}

async function loadPersonasPage(opts) {
  const force = !!(opts && opts.force);
  // ⚠️ 2026-11-20 修（P1）：默认宿主原来写死 #personas-page —— 在「会话设置」右栏
  //    （compact 渲染）里删除/编辑完，操作后的 loadPersonasPage({force:true}) 会
  //    把 personasHost 改回后台那个**隐藏**的人设页，且 compact 也丢了：
  //    右栏那张卡不消失、后续开关全部画到看不见的页面上。
  //    默认改为「当前可见的宿主」，compact 随宿主推断（右栏 = 非页面容器）。
  const box = (opts && opts.box) || personaHostEl();
  if (!box) return;
  const compact = (opts && opts.compact != null) ? !!opts.compact : (box.id !== 'personas-page');
  const seq = ++personasLoadSeq;
  personasHost = box;
  bindPersonasPage(box);

  const hasCache = Object.keys((typeof state !== 'undefined' && state.personaTemplates) || {}).length > 0;
  if (!hasCache) {
    box.innerHTML = '<div class="mk-empty"><span class="mk-spin"></span>正在读取人设…</div>';
  } else if (!force) {
    renderPersonasPage({ box: box, compact: compact });   // 有缓存先出页，后台再对齐
  }

  try {
    const map = await refreshPersonaData(seq);
    if (map === null || seq !== personasLoadSeq) return;
  } catch (e) {
    if (seq !== personasLoadSeq) return;
    if (!hasCache) {
      box.innerHTML = `<div class="mk-empty mk-err">读取人设失败：${esc(e && e.message ? e.message : e)}` +
        '<br><button class="btn" type="button" data-ps-refresh>重试</button></div>';
      return;
    }
  }
  // 人设页：切走就别重画了；会话设置右栏（box 不是 #personas-page）不看 state.tab
  if (seq !== personasLoadSeq) return;
  if (box.id === 'personas-page' && state.tab !== 'personas') return;
  renderPersonasPage({ box: box, compact: compact });
}

/* ══════════════════════════════════════════════════════════════
   交互
   ══════════════════════════════════════════════════════════════ */
function bindPersonasPage(host) {
  const box = host || personaHostEl();
  if (!box || box.dataset.psBound === '1') return;
  box.dataset.psBound = '1';
  // 容器本身不会被 innerHTML 替换（只换它的子节点），所以委托绑一次就够
  box.addEventListener('click', (e) => {
    // 状态筛选（全部 / 使用中 / 未使用）
    const flt = e.target.closest('[data-ps-filter]');
    if (flt) {
      // 2026-11-25 修（P2）：compact（会话设置右栏）不参与筛选 —— 否则无参
      //   renderPersonasPage() 会把完整页版式画进窄栏，并污染全局 personasFilter。
      if (box.id !== 'personas-page') return;
      if (personasFilter !== flt.dataset.psFilter) {
        const wantId = flt.dataset.psFilter;
        const from = captureModFilterIndicator(box, 'status');
        personasFilter = wantId;
        renderPersonasPage();
        syncModFilterIndicators(box, from);
        // 整页重建会换掉筛选按钮；把焦点还给新选中的那颗。
        const next = [...box.querySelectorAll('[data-ps-filter]')].find((x) => x.dataset.psFilter === wantId);
        next?.focus({ preventScroll: true });
      }
      return;
    }
    if (e.target.closest('[data-ps-refresh]')) { loadPersonasPage({ force: true }); return; }
    // 与插件页头部同款的另两颗钮：去市场装新的 / 自己写一个
    if (e.target.closest('[data-ps-gomarket]')) { switchTab('personamarket'); return; }
    if (e.target.closest('[data-ps-add]')) { personaAddNew(); return; }
    if (e.target.closest('[data-ps-help]')) { openPersonaHelpModal(); return; }
    const prev = e.target.closest('[data-ps-preview]');
    if (prev) { personaPreviewInstalled(prev.dataset.psPreview, prev); return; }
    const ed = e.target.closest('[data-ps-edit]');
    if (ed) { personaEditInstalled(ed.dataset.psEdit); return; }
    const del = e.target.closest('[data-ps-del]');
    if (del) { personaDeleteInstalled(del.dataset.psDel); return; }
    // 开关区域交给 change 处理，别再冒泡成"点卡片开预览"
    if (e.target.closest('.mcard-sw')) return;
    // 点卡片空白处 = 预览。上面几类都已拦掉，走到这里的都不是控件。
    const cardEl = e.target.closest('[data-ps-card]');
    if (cardEl) { personaPreviewInstalled(cardEl.dataset.psCard, cardEl); return; }
  });
  // 使用开关：开 = 换成它，关 = 回落到内置默认（见 personaToggleUse 注释）
  box.addEventListener('change', (e) => {
    const sw = e.target.closest && e.target.closest('[data-ps-use-sw]');
    if (sw) personaToggleUse(sw.dataset.psUseSw, sw.checked);
  });
  // 卡片是 role=button + tabindex=0（照 .mcard 的既有约定），键盘也要能开
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const cardEl = e.target.closest && e.target.closest('[data-ps-card]');
    // 只在卡片本身聚焦时接管；焦点在里面的按钮/开关上时交给浏览器自己处理
    if (cardEl && e.target === cardEl) {
      e.preventDefault();
      personaPreviewInstalled(cardEl.dataset.psCard, cardEl);
    }
  });
}

/**
 * 「＋ 添加人设」：复用设置页那个新建弹窗（支持把 .txt/.md 拖进去自动读取）。
 *
 * ⚠️ 四个选择器都刻意指向**不存在**的元素：
 *    弹窗默认会把新内容填回设置页的「角色设定 / 附加规则」文本框并派发 input
 *    触发自动保存 —— 如果用户刚从设置页切过来、那里还开着正在编辑的内容，
 *    就会把人家写了一半的东西覆盖掉。这页本来也没有编辑器可填，直接指向空气；
 *    弹窗内部对 null 都有保护，不会报错。
 *    提示也走不到页面上（hintSel 是空的），所以成功反馈由 onDone 里的 toast 负责。
 */
/**
 * 「齿轮」：编辑这条自定义人设（名称 / 正文 / 附加规则）。
 *
 * 复用设置页那个新建弹窗的编辑模式（传 editId）—— 同一套字段、同一套拖文件读取，
 * 不另写一个只差三个输入框的弹窗。
 * ⚠️ 四个选择器同样指向不存在的元素：这页没有"角色设定"编辑器可填，
 *    不能让编辑结果灌进设置页那边正在写的东西里（与 personaAddNew 同一个理由）。
 * ⚠️ 只对自定义人设开放：内置人设的正文写死在 src/personas.js，后端也只认 custom_N。
 */
function personaEditInstalled(id) {
  const tpl = state.personaTemplates && state.personaTemplates[id];
  if (!tpl) return;
  if (tpl.builtin) { personaToast('内置人设不能改，可以「＋ 添加人设」另存一份再改', 'warn'); return; }
  openPersonaCreateModal({
    editId: id,
    roleSel: '#ps-no-editor',
    rulesSel: '#ps-no-editor',
    pickSel: '#ps-no-editor',
    hintSel: '#ps-no-editor',
    onDone: () => {
      personaToast(`「${tpl.name}」已保存`, 'ok');
      loadPersonasPage({ force: true });
    }
  });
}

function personaAddNew() {
  openPersonaCreateModal({
    roleSel: '#ps-no-editor',
    rulesSel: '#ps-no-editor',
    pickSel: '#ps-no-editor',
    hintSel: '#ps-no-editor',
    onDone: () => {
      personaToast('人设已添加', 'ok');
      loadPersonasPage({ force: true });
    }
  });
}

/** 预览：正文已经在本地，不用再请求；浮层与市场页共用同一个单例。 */
function personaPreviewInstalled(id, trigger) {
  const tpl = state.personaTemplates && state.personaTemplates[id];
  if (!tpl) return;
  const isCur = personaIsCurrent(id);
  openPersonaPreview({
    title: tpl.name || id,
    text: tpl.text || '',
    author: '',
    trigger,
    // 使用中的那个不用再给「使用」，否则按钮点下去什么都不会变
    action: isCur ? null : { label: '使用这个人设', onClick: () => personaUseInstalled(id, null) }
  });
}

/**
 * 把人设模板应用成「当前全局人设」的 patch。
 *
 * ⚠️ customRules 只在模板**自带**规则时才写。这是 2026-10-16 修过的坑：
 *   内置人设没有 rules，无条件 `customRules: ''` 会把用户手写的「管理员附加规则」
 *   静默抹掉；反过来，切换时**完全不写**又会让上一个人设的规则残留
 *   （personaForChat 是逐字段合并，roleText 换了、customRules 还留着旧的）。
 *   与设置页「选择人设」同口径：有才覆盖，没有就保留用户的值。
 */
function personaApplyPatch(tpl) {
  const patch = { persona: { roleText: String(tpl.text || '') } };
  const rules = String(tpl.customRules || '').trim();
  if (rules) patch.persona.customRules = rules;
  return patch;
}

async function personaUseInstalled(id, btn) {
  // 2026-11-29（S2-6）：与卡片开关同族 —— 上一次切换未回来时静默 return，
  //   用户点别的卡毫无反应、按钮也没被禁用。给提示并把列表画回真实状态。
  if (personasSwitching || personaTrialBusy()) {
    personaToast('上一次切换还在处理中，请稍候再点', 'warn');
    rerenderPersonasAfterChange();
    return;
  }
  const tpl = state.personaTemplates && state.personaTemplates[id];
  if (!tpl) return;
  const prevId = personaCurrentId();
  const prevName = ((state.personaTemplates && state.personaTemplates[prevId]) || {}).name;
  // 2026-12-12（P2-8）：原来把文案换成「切换中…」，失败再换回来 ——
  // 按钮自适应宽，换字两次都跳。改走 01-base.css 的加载态契约（原文案 + spinner）。
  if (btn) qaBtnBusy(btn, true);
  personasSwitching = true;
  try {
    // 只改 persona 下的字段（后端 updateConfig 是深合并 patch），刻意不动 botName ——
    // 名字是账号身份，@ 判定与存档称呼都依赖它。
    await api('/api/config', { method: 'POST', body: JSON.stringify(personaApplyPatch(tpl)), timeoutMs: 10000 });
    if (state.config && state.config.persona) {
      state.config.persona.roleText = tpl.text;
      if (tpl.customRules) state.config.persona.customRules = tpl.customRules;
    }
    // 2026-11-23 修（P2）：用户主动换人设后，市场上那条「↩ 还原试用人设」
    //   就过期了。不清掉的话点它会覆盖刚选的这一张。
    try {
      if (typeof personaTryBackup !== 'undefined' && personaTryBackup) {
        personaTryBackup = null;
        if (typeof syncPersonaTrialBar === 'function') syncPersonaTrialBar();
      }
    } catch { /* 忽略 */ }
    personaToast(
      prevId && prevId !== id
        ? `已换成「${tpl.name}」，「${prevName || '原人设'}」已自动关闭`
        : `已换成「${tpl.name}」`,
      'ok'
    );
    rerenderPersonasAfterChange(true);
  } catch (e) {
    personaToast(`切换失败：${e && e.message ? e.message : e}`, 'err');
    if (btn) qaBtnBusy(btn, false);
  } finally {
    personasSwitching = false;
  }
}

/**
 * 卡片右侧那颗「使用」开关。
 *
 * 开 = 换成这个人设；关 = **回落到内置默认**。
 * 为什么关不是"变成没人设"：人设是单选，roleText 必须有值 —— 留空的话
 * 机器人会带着一段空设定说话，比"用回默认"糟得多。内置默认取 xiaojingyu，
 * 与「选择人设」弹窗里删掉正在使用的人设时的回落口径完全一致。
 */
async function personaToggleUse(id, checked) {
  // 2026-12-07：先让开关自己的 180ms 滑动跑完，再重建人设列表。
  // 旧实现 POST 一回来就 rerenderPersonasAfterChange()，switch 节点被立刻替换，
  // 用户看到的是"啪"地跳过去（与技能 / 插件卡片开关同一类问题）。
  const toggleStartedAt = (typeof performance !== 'undefined' ? performance.now() : Date.now());
  // 2026-12-08：重建列表会换掉开关节点，键盘焦点会掉回 body；结束后还给新开关。
  const hadFocus = document.activeElement?.dataset?.psUseSw === id;
  const restoreSwitchFocus = () => {
    if (!hadFocus) return;
    const active = document.activeElement;
    // 用户在等待期间已经把焦点放到别处（且节点还在）→ 不抢回来。
    if (active && active !== document.body && active.isConnected) return;
    const visible = (el) => !!el && el.offsetParent !== null;
    const nextSwitch = [...document.querySelectorAll('[data-ps-use-sw]')].find((el) => el.dataset.psUseSw === id && visible(el));
    const fallback = [...document.querySelectorAll('[data-ps-filter].on')].find(visible);
    (nextSwitch || fallback)?.focus({ preventScroll: true });
  };
  // 2026-11-29 BUGHUNT-Z5 P3：连点被静默忽略、开关却已翻到新状态 —— UI 与实际
  //   不符。这里给提示并把开关画回真实状态，用户才知道"这次没生效"。
  if (personasSwitching || personaTrialBusy()) {
    personaToast('上一次切换还在处理中，请稍候再点', 'warn');
    rerenderPersonasAfterChange();
    restoreSwitchFocus();
    return;
  }
  const tpl = state.personaTemplates && state.personaTemplates[id];
  if (!tpl) return;
  const next = checked ? tpl : (state.personaTemplates && state.personaTemplates.xiaojingyu);
  if (!next) {
    personaToast('没有可回落的内置人设', 'err');
    rerenderPersonasAfterChange();          // 把开关画回去
    restoreSwitchFocus();
    return;
  }
  // 记下"原来是哪一个"，用来在提示里明说"它已经自动关了" —— 单选语义要讲出来，
  // 否则用户看到另一个开关自己弹回去，会以为点错了。
  const prevId = personaCurrentId();
  const prevName = ((state.personaTemplates && state.personaTemplates[prevId]) || {}).name;
  // 正文与当前人设完全相同的另一份（用户把同一个 txt 导了两次）：
  // 打开它不会改变 roleText，重画后亮的仍是第一个 —— 不解释的话用户只会看到
  // "开关自己弹回去了"。这里直接说清，不做无效 POST。
  if (checked && prevId && prevId !== id && String(tpl.text || '').trim() === personaCurrentText()) {
    personaToast(`「${tpl.name}」的正文和当前人设完全相同，切换不会有变化`, 'warn');
    rerenderPersonasAfterChange();
    restoreSwitchFocus();
    return;
  }
  personasSwitching = true;
  try {
    await api('/api/config', { method: 'POST', body: JSON.stringify(personaApplyPatch(next)), timeoutMs: 10000 });
    if (state.config && state.config.persona) {
      state.config.persona.roleText = next.text;
      if (next.customRules) state.config.persona.customRules = next.customRules;
    }
    personaToast(
      checked
        ? (prevId && prevId !== id
            ? `已换成「${tpl.name}」，「${prevName || '原人设'}」已自动关闭`
            : `已换成「${tpl.name}」`)
        : `已回落到「${next.name || '内置默认'}」`,
      'ok'
    );
    const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - toggleStartedAt;
    const remain = 200 - elapsed;
    if (remain > 0) await new Promise((resolve) => setTimeout(resolve, remain));
    rerenderPersonasAfterChange(true);
    restoreSwitchFocus();
  } catch (e) {
    personaToast(`切换失败：${e && e.message ? e.message : e}`, 'err');
    rerenderPersonasAfterChange();          // 失败要把开关状态画回去
    restoreSwitchFocus();
  } finally {
    personasSwitching = false;
  }
}

async function personaDeleteInstalled(id) {
  const tpl = state.personaTemplates && state.personaTemplates[id];
  if (!tpl) return;
  // 删除和切换共用 personasSwitching：确认框打开/删除请求在途时不允许再点开关，
  // 反之亦然，避免两个 /api/config 写入互相覆盖。
  if (personasSwitching || personaTrialBusy()) {
    personaToast('上一次切换/删除还在处理中，请稍候再试', 'warn');
    return;
  }
  personasSwitching = true;
  try {
    const ok = await qaConfirm({
      danger: true,
      title: '删除人设',
      message: `确定删除「${tpl.name}」？\n\n删除后不可恢复。如果它正在被使用，角色设定会回落到内置默认。`,
      confirmText: '删除',
      cancelText: '取消'
    });
    if (!ok) return;
    const isCurrent = personaIsCurrent(id);
    const fallback = state.personaTemplates && state.personaTemplates.xiaojingyu;
    if (isCurrent && !fallback) {
      personaToast('没有可回落的内置人设，删除已取消', 'err');
      return;
    }
    // 先把当前人设回落到内置默认，再删模板。回落失败时条目原样保留，
    // 不会出现“模板删了、roleText 还指着已删除正文”的半截状态。
    if (isCurrent) {
      try {
        await api('/api/config', {
          method: 'POST',
          body: JSON.stringify({ persona: { roleText: fallback.text, customRules: '' } }),
          timeoutMs: 10000
        });
        if (state.config?.persona) {
          state.config.persona.roleText = fallback.text;
          state.config.persona.customRules = '';
        }
      } catch (e) {
        personaToast(`删除已取消：切换到内置默认人设失败（${e?.message || e}），条目仍保留，可重试`, 'err');
        return;
      }
    }
    try {
      await api(`/api/persona-templates/${encodeURIComponent(id)}`, { method: 'DELETE', body: '{}', timeoutMs: 10000 });
    } catch (e) {
      // DELETE 超时/失败时服务端可能其实已经删了。先确认模板是否还在：
      // 仍在才恢复原 roleText；已删就按成功收尾，绝不能把 roleText 写回已删除正文。
      let stillExists = null;
      try {
        const d = await api('/api/persona-templates', { timeoutMs: 8000 });
        const list = Array.isArray(d?.templates) ? d.templates : null;
        if (list) stillExists = list.some((t) => t.id === id);
      } catch { /* 查询也失败：保持不确定，不盲目恢复 */ }
      if (stillExists === false) {
        await loadPersonasPage({ force: true });
        personaToast(`「${tpl.name}」已删除（请求响应超时，已确认模板不存在）`, 'ok');
        return;
      }
      if (stillExists === true) {
        if (!isCurrent) {
          personaToast(`删除失败：${e?.message || e}，条目仍保留，可重试`, 'err');
          return;
        }
        let restoreFailed = false;
        try {
          const restore = { persona: { roleText: tpl.text } };
          if (tpl.customRules) restore.persona.customRules = tpl.customRules;
          await api('/api/config', { method: 'POST', body: JSON.stringify(restore), timeoutMs: 10000 });
          if (state.config?.persona) {
            state.config.persona.roleText = tpl.text;
            if (tpl.customRules) state.config.persona.customRules = tpl.customRules;
          }
        } catch {
          restoreFailed = true;
        }
        personaToast(
          restoreFailed
            ? `删除失败：${e?.message || e}；已切换到内置默认，但原人设恢复失败，请重试或手动切换`
            : `删除失败：${e?.message || e}，条目仍保留，可重试`,
          'err'
        );
        return;
      }
      personaToast(`删除结果不确定：${e?.message || e}；当前已切换到内置默认，请刷新列表确认条目是否仍在`, 'err');
      return;
    }
    await loadPersonasPage({ force: true });
    personaToast(`「${tpl.name}」已删除`, 'ok');
  } finally {
    personasSwitching = false;
  }
}
