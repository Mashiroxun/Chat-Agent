// 〔启动引导 / OOBE〕—— M9 拆分第 19 段
'use strict';
// 2026-11-27：时钟回拨安全的窗口判据（等价于 src/elapsed.js 的 withinWindow）。
// ⚠️ classic script 共享全局词法环境，顶层 const 同名会 SyntaxError（收敛复核 P1），
//    故用 window 属性幂等定义，调用处一律写 window.__elapsedWithin(...)。
if (typeof window !== 'undefined' && typeof window.__elapsedWithin !== 'function') {
  window.__elapsedWithin = (at, ms, t) => { const d = (t === undefined ? Date.now() : t) - Number(at); return Number.isFinite(d) && d >= 0 && d < ms; };
}


/* ══════════════════════════════════════════════════════════════════════
   启动引导（OOBE，Out-Of-Box Experience）

   解决的问题：群友多次反馈新手不知道从哪下手 ——
     "重写软件引导刻不容缓" / "来个新手指引" / "oobe也确实应该有引导"。
   旧方案（r84，2026-10-10）是"配置没配好就 switchTab('settings') 后
   return"，被「每次点开都在设置界面，我要的是直接进会话」否决后整段移除，
   只剩右下角横幅 + 顶栏 4 个就绪圆点——对**从没配过的新用户**仍然不够：
   圆点不会说话，横幅只在 OneBot 未连接时出现。

   本实现的四条设计约束（都从上面的历史教训来）：
     ① 不拦截、不跳转 —— 全屏遮罩可随时关掉，关掉照常进会话页；
     ② 不烦人 —— 只在「从没看过引导」或「引导改版」时自动弹一次；
         "跳过"与"开始使用"都会写 config.onboarding.seen；
     ③ 步骤状态与实时数据同源 —— 完成态口径与就绪圆点/体检（assessReadiness）
         逐条一致，打开期间每 2s 跟随底层状态刷新（OneBot 可能刚连上）；
     ④ 保留手动入口 —— 设置页侧栏「使用引导」，想回来看随时能看。

   触发判定：config.onboarding 缺字段 / seen=false / version 低于本文件
   ONBOARDING_VERSION → 下次启动自动展示。
   ══════════════════════════════════════════════════════════════════════ */

// 引导内容版本号。改版（增删步骤、改文案结构）时 +1，老用户升级后会重新看一版。
// v2（2026-10-26）：步骤文案拆成"主行动行 + 补充说明行"两层 —— 目标是让 0 接触的
// 萌新也能读懂（术语就地翻译、说明"能不能跳过"、"没反应怎么查"），字数不是第一目标。
const ONBOARDING_VERSION = 2;

/** 步骤定义。done/status 每次渲染现算 —— 引导开着的时候用户可能刚配好一项。 */
function onboardingSteps() {
  const cfg = state.config || {};
  const st = state.status || {};
  const api = cfg.api || {};
  const urlOk = !!String(api.baseUrl || '').trim();
  const modelOk = !!String(api.model || '').trim();
  // 白名单口径与就绪圆点（01-boot.js updateReadinessDots）逐条一致：
  // 有群 / 有好友 / 或显式开了"白名单为空时响应所有人"都算配过。
  const allowOk = !!((cfg.allow?.groups?.length || cfg.allow?.private?.length || cfg.allowAllWhenEmpty));
  const obOk = !!st.onebot?.connected;
  // 人设步骤的"完成"口径（2026-10-18 修）：**用现成模板（含内置默认的小鲸鱼）
  // 不算自定义** —— 刚装完时 persona.roleText 就是内置文本，旧判定会把它标成
  // 「已自定义」还打勾，既误导又让"四步全绿"失去意义。
  // 模板列表没加载时保守判"未自定义"，不误报。
  const roleText = String(cfg.persona?.roleText || '').trim();
  const tplList = Object.values(state.personaTemplates || {});
  const tplHit = tplList.find((p) => String(p.text ?? '').trim() === roleText);
  const personaOk = tplList.length > 0 ? (!!roleText && !tplHit) : false;
  const personaStatus = tplHit ? `使用「${tplHit.name}」` : (personaOk ? '已自定义' : '使用默认人设');
  // 第 5 步（验证）的完成判据：机器人真的在群里发过话 —— state.sessions 里
  // 有 sent（已发送到 QQ 的条目）。四步全绿只说明"配置齐了"，不说明"能说话"：
  // 左栏「自动回复」被关 / 群没进白名单 / 协议端掉线时，配置再全群里也没动静。
  // ⚠️（2026-10-24 修）这两行曾被合并 0.4.9 的补丁连带删掉，而第 5 步的
  //    done / status 仍在用它们 → 引导一渲染就 ReferenceError: repliedCount
  //    is not defined。补回来，别再去删。
  const repliedCount = (state.sessions || []).filter((s) =>
    (Number(s.sentCount) || 0) > 0 || (Array.isArray(s.sent) && s.sent.length > 0)).length;
  const preOk = urlOk && modelOk && obOk && allowOk;
  return [
    {
      id: 'model', required: true,
      title: '配一个 AI 模型',
      desc: '先给它装个「大脑」：填模型服务的地址和钥匙，再挑一个模型。',
      hint: '地址就是 Base URL（https:// 开头的一串）；钥匙就是 API Key（一串以 sk- 开头的密码）。都没有的话：去 DeepSeek 官网注册申请，按量计费 —— 用多少扣多少，不用不花钱。',
      done: urlOk && modelOk,
      status: !urlOk ? '还没填接口地址' : (!modelOk ? '还没选模型' : `已选 ${api.model}`),
      jump: { tab: 'settings', section: 'api' },
      // 2026-10-18：点「去配置」直接把「模型管理」弹窗弹出来 —— 只跳到设置页
      // 还不够，萌新会在页面上找不到「模型管理」这颗按钮（用户反馈原话：
      // "省的有些萌新脑子不好连按钮都找不到"）。弹窗里「＋ 添加提供商」就是
      // 最短路径，关掉弹窗后人还在设置页对应分区，不会迷路。
      open: 'openModelManageModal'
    },
    {
      id: 'qq', required: true,
      title: '把机器人接上 QQ',
      // 2026-10-20：这句原来写「到「连接与启动」页启动 SnowLuma」，但按钮跳的是
      // SnowLuma 页（jump.tab = 'snowluma'）—— 说的和做的不是一个地方，萌新会在
      // 设置页里找「连接与启动」然后回不来。文案跟着**跳转目标**走。
      // 2026-10-23（协议端解耦）：本软件不再自带、也不再启动协议端。流程变成
      // 「装一个协议端 → 启动它并登录机器人 QQ → 回连接页看是否连上」，
      // 因此这里改成三步、并把"去哪儿装"说清楚（连接页有两张卡：SnowLuma / NapCat）。
      desc: '让一个 QQ 号登录成机器人 —— ⚠️ 请专门注册个小号，别用你日常在用的 QQ：机器人会以这个号的身份在群里发言。',
      hint: '点「去连接」后按提示三步走：① 装一个「协议端」（SnowLuma 或 NapCat，二选一；作用是让程序能像 QQ 一样收发消息）；② 用它登录那个小号；③ 回连接页看到「机器人工作中」就成了。',
      done: obOk,
      status: obOk ? `已连接（${st.onebot?.self?.nickname || '机器人 QQ'}）` : (st.onebot?.diagnosis || '机器人还没连上'),
      jump: { tab: 'connection' }
    },
    {
      id: 'allow', required: true,
      title: '设定响应范围',
      desc: '告诉它「只听谁的」：把要它说话的群或好友加进来，其他地方它不插嘴。',
      hint: '这个名单就是「白名单」。空着的时候它谁都不回，是故意的 —— 防止它在陌生的群里乱说话，不是坏了。',
      done: allowOk,
      status: allowOk ? `${(cfg.allow?.groups || []).length} 个群 / ${(cfg.allow?.private || []).length} 个好友` : '白名单还是空的',
      jump: { tab: 'settings', section: 'allow' }
    },
    {
      id: 'persona', required: false,
      title: '给它一个性格（可选）',
      desc: '决定它说话的语气。默认是「小鲸鱼」—— 口语化、像个普通群友。',
      hint: '想换成别的风格（正经、毒舌、扮演某个角色），点「去配置」进「人设与记忆」改。不改也能正常用。',
      done: personaOk,
      status: personaStatus,
      jump: { tab: 'settings', section: 'persona' },
      // 同模型步骤：直接弹「人设设置」编辑器，省掉在设置页找「⚙ 编辑人设」。
      open: 'openGlobalPersonaModal'
    },
    {
      // 2026-10-23：第 5 步「验证」—— 四步全绿 ≠ 能在群里说话。
      // 2026-10-26 修排查口径：旧文案让人去查「响应档位是否停在仅艾特」—— 但 1 档
      // （仅艾特）本来就是"被 @ 才回"，@ 了不回跟它没关系（见 vendor/tier-slider.js：
      // 指令禁言也把档位临时固定在 1 档，照样响应 @）。这条会带偏萌新，换成三个
      // 在界面上看得见、且真的会导致"@ 了不回"的原因。
      id: 'verify', required: false,
      title: '去群里 @ 它一下，看它回不回',
      desc: '把它拉进一个群，@ 它说句话 —— 它回了，就说明全部装好了。',
      hint: '没反应先查三处：① 左栏「快捷开关」里的「自动回复」是不是关着；② 这个群有没有加进白名单；③ 回「连接」页看机器人还在不在线。',
      done: repliedCount > 0,
      status: !preOk
        ? '先完成上面的必选步骤'
        : (repliedCount > 0 ? `机器人已应答 ${repliedCount} 次` : '还没有应答记录'),
      jump: { tab: 'chats' }
    }
  ];
}

/** 是否需要自动展示：从没看过 / 看过但引导改版了。 */
function onboardingNeedsShow(cfg) {
  const ob = cfg?.onboarding;
  if (!ob || typeof ob !== 'object') return true;                  // 老配置升级：缺字段
  if (ob.seen !== true) return true;                               // 看过但没确认过（点了"去配置"）
  return Number(ob.version || 0) < ONBOARDING_VERSION;             // 引导内容改版
}

/** 写"已看过"。失败不抛 —— 顶多少弹一次，不能堵住用户关引导的手。 */
async function markOnboardingSeen() {
  // 用户明确退出引导（跳过/完成/Esc）→ 守候也撤掉，不再自动弹回
  obPendingStep = null;
  stopPendingWatch();
  const patch = { onboarding: { seen: true, version: ONBOARDING_VERSION } };
  try {
    await api('/api/config', { method: 'POST', body: JSON.stringify(patch) });
  } catch { /* 后端没写进去也让本次会话的内置标记跟上，避免同一会话内逻辑分叉 */ }
  if (state.config) state.config.onboarding = { seen: true, version: ONBOARDING_VERSION };
}

/**
 * 「去配置」后的守候轮询：每 2s 看一次目标步骤配好没有，配好就自动接回引导。
 *
 * 为什么需要：萌新点「去配置」跳去设置页，配完那一步后**不知道该干嘛了** ——
 * 旧行为是引导彻底消失，要么自己摸回设置页、要么每次重启再看一遍。现在配好
 * 2 秒内引导自己弹回来（该步打勾 + 高亮闪一下），接着走下一步。
 * 只认 onboardingSteps() 的完成口径，不会误弹；「Esc / 开始使用」
 * 走 markOnboardingSeen，会把守候撤掉，不再回来。
 * 另外还有 10 分钟上限（OB_PENDING_MAX_MS）：用户点了「去配置」就跑去忙别的、
 * 该项始终没配好时，定时器不能整会话常驻。
 */
const OB_PENDING_MAX_MS = 10 * 60 * 1000;

function startPendingWatch() {
  if (obPendingTimer) return;
  obPendingSince = Date.now();
  obPendingTimer = setInterval(() => {
    if (!obPendingStep) { stopPendingWatch(); return; }
    // 上限兜底（2026-11-16 审查修复）：用户点「去配置」后完全可能跑去忙别的、
    // 这一项始终没配好。旧实现只靠 markOnboardingSeen 撤除，定时器会整会话常驻；
    // 之后该项被别的入口顺手配好时，引导会在他做别的事时突然弹出来打断操作。
    if (!window.__elapsedWithin(obPendingSince, OB_PENDING_MAX_MS)) {
      obPendingStep = null;
      stopPendingWatch();
      return;
    }
    const step = onboardingSteps().find((s) => s.id === obPendingStep);
    if (step && step.done) {
      obHighlight = obPendingStep;
      obPendingStep = null;
      stopPendingWatch();
      openOnboarding();
    }
  }, 2000);
}
function stopPendingWatch() {
  if (obPendingTimer) { clearInterval(obPendingTimer); obPendingTimer = null; }
  obPendingSince = 0;
}

let obOverlay = null;
let obTimer = null;
let obKeyHandler = null;
let obLastFocus = null;   // 2026-11-16：打开前的焦点元素，关闭时归还
let obLastSig = null;   // 步骤状态签名：一字不变就不碰 DOM（焦点/悬停态不闪）
let obPendingStep = null;   // 「去配置」之后守候的步骤 id：配好就自动接回引导
let obPendingTimer = null;
let obPendingSince = 0;     // 守候开始时刻（毫秒），用于 10 分钟上限兜底
let obHighlight = null;     // 刚配好的步骤：回到引导时高亮一下，让用户知道为什么又弹出来了

/** 只重绘步骤状态区（不重建卡片）—— 按钮焦点不闪、动画不重放。 */
function refreshOnboarding() {
  if (!obOverlay) return;
  const steps = onboardingSteps();
  const allDone = steps.every((s) => s.done || !s.required);
  const sig = JSON.stringify(steps.map((s) => [s.id, s.done, s.status]));
  const box = obOverlay.querySelector('#ob-steps');
  if (box && sig !== obLastSig) {
    obLastSig = sig;
    // 焦点保护：重建前焦点若在某一步的「去配置」上，重建后还回去 ——
    // 否则整区 innerHTML 重建会把焦点打回 body，之后 Ctrl+V 全部静默失效
    // （2026-10-18 同族问题，见 closeModelModal 的三重兜底注释）。
    const focusedIdx = document.activeElement?.classList?.contains('ob-step-go')
      ? document.activeElement.dataset.jump : null;
    box.innerHTML = steps.map((s, i) => `
      <div class="ob-step${s.done ? ' done' : ''}" data-step="${s.id}">
        <span class="ob-step-dot" aria-hidden="true">${s.done ? '✓' : i + 1}</span>
        <div class="ob-step-body">
          <div class="ob-step-title">${esc(s.title)}${s.required ? '' : '<span class="ob-step-opt">可选</span>'}</div>
          <div class="ob-step-desc">${esc(s.desc)}</div>
          ${s.hint ? `<div class="ob-step-hint">${esc(s.hint)}</div>` : ''}
          <div class="ob-step-status${s.done ? ' ok' : ''}">${esc(s.status)}</div>
        </div>
        ${s.done ? '' : `<button class="btn btn-small ob-step-go" data-jump="${i}" type="button">去配置 →</button>`}
      </div>`).join('');
    box.querySelectorAll('.ob-step-go').forEach((btn) => {
      btn.addEventListener('click', () => {
        const step = steps[Number(btn.dataset.jump)];
        // 「去配置」= 接受引导并去行动：**不标 seen** —— 关掉引导、跳去目标页，
        // 并挂上守候：该步骤一旦配好（2s 内发现），自动把引导弹回来接着走。
        obPendingStep = step.id;
        startPendingWatch();
        // keepPending：关窗是为了去配这一步，守候必须留着（见 closeOnboarding）
        closeOnboarding({ keepPending: true });
        onboardingJump(step.jump);
        // 2026-10-18：带 open 的步骤（模型 / 人设）跳完再把对应弹窗盖上来 ——
        // 只跳到设置页还不够，萌新会在页面里找不到「模型管理」「⚙ 编辑人设」
        // 那颗按钮。延迟 340ms：等页签切换动画和引导退场都落定，视觉上不打架。
        if (step.open) {
          setTimeout(() => {
            const fn = window[step.open];
            if (typeof fn !== 'function') return;
            try { fn(); } catch (e) { console.warn('[onboarding] 打开配置弹窗失败：', e?.message ?? e); }
          }, 340);
        }
      });
    });
    if (focusedIdx != null) {
      // 原步骤可能刚变绿（按钮消失）→ 顺延到第一个还存在的「去配置」
      const back = box.querySelector(`.ob-step-go[data-jump="${focusedIdx}"]`)
        || box.querySelector('.ob-step-go');
      try { back?.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  }
  const foot = obOverlay.querySelector('#ob-done-btn');
  if (foot) {
    foot.textContent = allDone ? '🎉 全部就绪，开始使用' : '开始使用';
    foot.classList.toggle('btn-primary', allDone);
  }
}

/** 跳转到步骤目标。settings 需要同时落到指定分区（与健康卡"去设置"同模式）。 */
function onboardingJump(jump) {
  if (!jump) return;
  if (jump.tab === 'settings') {
    if (state.tab !== 'settings') {
      // switchTab 内部按 state.settingsSection 渲染，不必再手动重绘（避免入场动画重播）
      state.settingsSection = jump.section || 'api';
      switchTab('settings');
    } else if (typeof switchSettingsSection === 'function') {
      // ⚠️ 2026-11-20 修（P2）：同页跳分区原来直接 renderSettings()，会被
      //    "自动保存在途"守卫挡下（左栏高亮新分区、右栏还是旧的），
      //    而且丢掉了 flushSettingsSaves —— 防抖窗口里的输入直接被回滚。
      //    统一走 06 的 switchSettingsSection（先 flush、再 bypass 守卫）。
      switchSettingsSection(jump.section || 'api');
    } else {
      state.settingsSection = jump.section || 'api';
      renderSettingsSidebar();
      renderSettings();
    }
  } else {
    switchTab(jump.tab);
  }
}

/**
 * 打开引导。已开着时只刷新状态（手动入口重复点击不叠层）。
 * 自动路径由 onboardingAutoLaunch 调用（仅启动时一次）。
 */
function openOnboarding() {
  // 2026-11-24 修（P3）：已开着时也要消费 obHighlight。原先早退直接 return，
  //   从「去配置」守候回来的高亮不闪，且 obHighlight 残留到下次主动打开时误闪一次。
  if (obOverlay) {
    obLastSig = null;
    refreshOnboarding();
    if (obHighlight) {
      const el = obOverlay.querySelector(`.ob-step[data-step="${obHighlight}"]`);
      if (el) { el.classList.add('just-done'); setTimeout(() => el.classList.remove('just-done'), 2400); }
      obHighlight = null;
    }
    return;
  }
  // 2026-11-16 审查修复：引导是全屏 aria-modal，但此前既不接管焦点、
  // 全局焦点陷阱（08-modals.js:183/205）又因引导在场整体让路 → 焦点管理真空。
  // 记录触发前焦点，关闭时归还；打开后把焦点移入对话框首个按钮。
  obLastFocus = document.activeElement;
  const overlay = document.createElement('div');
  overlay.className = 'ob-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', '使用引导');
  overlay.innerHTML = `
    <div class="ob-card">
      <div class="ob-head">
        <div class="ob-logo" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="26" height="26"><path d="M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M5 20a7 7 0 0 1 14 0" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </div>
        <div>
          <div class="ob-title">欢迎使用 QQ Agent</div>
          <div class="ob-sub">这个软件让一个 QQ 号在群里当 AI 群友，自动接话；AI 能力来自你自己开通的模型服务。按下面 5 步走，每步点「去配置」。</div>
        </div>
      </div>
      <div class="ob-steps" id="ob-steps"></div>
      <!-- P3：原「我先自己看看」与「开始使用」文案不同但 handler 完全相同（都标记看过并关闭），
           两个入口语义重复、徒增认知负担 —— 合并为单一「开始使用」按钮。
           .ob-foot 原本靠 justify-content:space-between 把两个按钮分列两端，
           只剩一个按钮后需居中，否则它会被顶到最左侧留下大片空位。 -->
      <div class="ob-foot" style="justify-content:center">
        <button class="btn btn-primary" id="ob-done-btn" type="button">开始使用</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  obOverlay = overlay;
  // ⚠️ 2026-10-18 修「再次点使用引导时步骤区空白」：obLastSig 是跨实例的签名缓存，
  //    新建的 overlay 里 #ob-steps 是空 div —— 若签名与上次关闭时相同（用户还没配
  //    任何东西，状态没变），refreshOnboarding 会以为"没变化"跳过渲染，于是引导只剩
  //    标题和底部按钮。每次新建弹层都必须让签名失效，强制重绘一次。
  obLastSig = null;

  overlay.querySelector('#ob-done-btn').addEventListener('click', () => {
    // 单一入口：标记看过（以后不再自动弹）并关闭引导。
    markOnboardingSeen();
    closeOnboarding();
  });

  // 2026-11-16 审查修复：引导层自己做焦点管理（全局陷阱在引导在场时让路）。
  // Esc = 跳过；Tab/Shift+Tab 在对话框内首尾相接，不让焦点跑到背景主界面。
  obKeyHandler = (e) => {
    if (e.key === 'Escape') {
      if (e.defaultPrevented) return;   // 页面里的自绘下拉已消费
      e.preventDefault();
      e.stopPropagation();
      markOnboardingSeen();
      closeOnboarding();
      return;
    }
    if (e.key !== 'Tab') return;
    const focusables = [...overlay.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
      .filter((el) => el.offsetParent !== null || el === document.activeElement);
    if (!focusables.length) { e.preventDefault(); return; }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const cur = document.activeElement;
    if (!overlay.contains(cur)) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus({ preventScroll: true });
    } else if (e.shiftKey && cur === first) {
      e.preventDefault();
      last.focus({ preventScroll: true });
    } else if (!e.shiftKey && cur === last) {
      e.preventDefault();
      first.focus({ preventScroll: true });
    }
  };
  document.addEventListener('keydown', obKeyHandler, true);

  refreshOnboarding();
  // 焦点移入对话框：优先「开始使用」主按钮，其次首个可聚焦元素。
  try {
    (overlay.querySelector('#ob-done-btn') || overlay.querySelector('button') || overlay).focus({ preventScroll: true });
  } catch { /* 忽略极老环境 */ }
  // 从「去配置」守候回来的：给刚配好的步骤闪一下高亮，用户立刻明白为什么引导又出现了
  if (obHighlight) {
    const el = overlay.querySelector(`.ob-step[data-step="${obHighlight}"]`);
    if (el) {
      el.classList.add('just-done');
      setTimeout(() => el.classList.remove('just-done'), 2400);
    }
    obHighlight = null;
  }
  // 引导开着的时候底层状态可能变化（OneBot 刚好连上 / 用户在别的窗口配好了）——
  // 2s 一刷，只重绘状态区，不碰按钮焦点。
  obTimer = setInterval(refreshOnboarding, 2000);
}

/** 关闭引导（只做清理）。"标不标 seen"由各按钮自己决定后调用方自行处理。 */
function closeOnboarding({ keepPending = false } = {}) {
  // 关窗即撤销「去配置」守候 —— 唯一例外就是「去配置」本身（keepPending=true，
  // 关窗跳走正是为了去配那一步，守候要留着）。这样任何将来新增的关闭入口
  // 都自动带上撤销语义，不会留下常驻定时器。
  if (!keepPending) stopPendingWatch();
  if (obTimer) { clearInterval(obTimer); obTimer = null; }
  if (obKeyHandler) {
    document.removeEventListener('keydown', obKeyHandler, true);
    obKeyHandler = null;
  }
  if (!obOverlay) return;
  const el = obOverlay;
  obOverlay = null;
  el.classList.add('closing');
  const finish = () => el.remove();
  // 2026-12-09 动画审查（第二轮 N1）：animationend 会冒泡。引导遮罩内部若有有限时长
  // 子动画（勾选框 checkPop、列表行 itemIn 等）结束，会冒泡到 el 上把 finish() 提前
  // 触发 → 遮罩淡出被砍。改为只认遮罩自己的退场动画，并去掉 once（冒泡事件会把
  // once 监听器消耗掉，真正的退场动画结束时就没人在听了）。
  const onObAnimEnd = (e) => {
    if (e.target !== el) return;
    el.removeEventListener('animationend', onObAnimEnd);
    finish();
  };
  el.addEventListener('animationend', onObAnimEnd);
  setTimeout(finish, 300);   // 兜底：动画被 reduced-motion 压掉时也能收掉
  // 2026-11-16：焦点归还到触发前的元素，避免落在 body 上导致键盘用户丢失位置。
  try {
    if (obLastFocus && document.contains(obLastFocus)) obLastFocus.focus({ preventScroll: true });
  } catch { /* 忽略 */ }
  obLastFocus = null;
}

/**
 * 自动展示入口（启动时一次）。
 *
 * ⚠️ 时序：本文件与 11-init.js 同为 defer、按文档序执行 —— 11-init 的 init()
 *    在本文件之前就起步了，但它要等 bootLoop + /api/config 回来才写
 *    state.config。这里轮询等待（最长 ~10s），**不阻塞启动链**：
 *     拿不到 config（启动异常）→ 不弹，交给横幅 + 就绪圆点，那也是它们的本职。
 */
(async function onboardingAutoLaunch() {
  for (let i = 0; i < 50; i++) {
    if (state.config) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!state.config) return;
  if (onboardingNeedsShow(state.config)) openOnboarding();
})();

// 手动入口（设置页侧栏「使用引导」按钮）挂全局，供 06-settings-render.js 调用。
window.openOnboarding = openOnboarding;

/**
 * 「该步骤已处理」信号 —— 由配置弹窗在关闭时调用（2026-10-18）。
 *
 * 为什么需要：守候轮询只认"状态达成"，而**可选步骤**（人设）会出现"处理过但
 * 状态没变"的情况 —— 用户选回原版默认人设保存，roleText 与模板一致 → 判定
 * 仍是未自定义 → 守候永远不触发，保存完引导也不回来（用户反馈）。
 * 对可选步骤，"打开并关闭了配置弹窗"本身就是处理完毕的信号。
 *
 * 仅在守候的正是该步骤时生效；手动打开弹窗（不在引导流程里）不受影响。
 */
window.qaOnboardingStepTouched = (stepId) => {
  if (!stepId || obPendingStep !== stepId) return;
  obHighlight = stepId;
  obPendingStep = null;
  stopPendingWatch();
  openOnboarding();
};
