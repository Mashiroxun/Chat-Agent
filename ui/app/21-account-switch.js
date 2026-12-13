// 2026-12-11 账号切换：头像原地摊成牌堆（像扑克牌散开）
//
// 交互：
//   · 头像本身就是“当前账号卡”，其他账号卡平时藏在它后面，只露角标数字。
//   · 点头像 / 牌堆边缘 / 小徽章 → 所有账号头像就在头像原位错落摊开成一叠牌，
//     彼此部分重叠；末尾一张虚线 + 号卡用于新增。点牌切号，点 + 新增。
//   · 账号数达 10（主+9）时不再显示 + 卡。点空白处 / Esc 收拢。
//
// 动画时序：
//   · shown 与 visibilitychange 常在几十 ms 内先后到达；叠层卡落位动画的
//     class 挂载收口到 fireArrive()，只在 renderStack 重建完 layer 后执行。
//
// 边界：
//   · 只在桌面壳（qqaDesktop）里工作；浏览器直接打开时静默退出。
//   · 头像一律按账号 selfId 走 /api/avatar，不复用本窗口 sidebar（防串号）。
(function () {
  'use strict';

  var bridge = window.qqaDesktop;
  if (!bridge || typeof bridge.listAccounts !== 'function') return;

  var avwrap = document.querySelector('#sidebar .avwrap') || document.querySelector('.side-launch .avwrap');
  var avatar = avwrap && avwrap.querySelector('.avatar');
  if (!avwrap || !avatar) return;

  // ── 平时藏在头像后面的叠层（只露角标）─────────────────────────────────
  var stack = document.createElement('div');
  stack.className = 'qa-acc-stack';
  stack.setAttribute('aria-hidden', 'true');
  avwrap.insertBefore(stack, avwrap.firstChild);

  var badge = document.createElement('button');
  badge.type = 'button';
  badge.className = 'qa-acc-badge';
  badge.setAttribute('aria-label', '展开账号牌堆');
  badge.hidden = true;   // 首次 refresh 回来前先按单账号处理，别让徽章闪一下
  badge.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 9l5 5 5-5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  avwrap.appendChild(badge);

  avatar.setAttribute('role', 'button');
  avatar.setAttribute('tabindex', '0');
  avatar.setAttribute('aria-haspopup', 'menu');
  avatar.setAttribute('aria-expanded', 'false');
  avatar.setAttribute('aria-label', '展开账号牌堆');
  avatar.classList.add('qa-acc-front');

  var MAX_ACCOUNTS = 10;
  var accounts = [];
  var accountsLoad = 'loading';   // loading / ok / empty / error
  var backendCanAdd = null;       // bridge.canAddAccount() 的最近一次权威结果
  var canAddSeq = 0;
  var switchBusy = false;
  var registryStatus = null;      // {ok,missing,corrupt,backup,error}（新 preload 提供）
  var registryAlerted = false;
  var stackSig = '';
  var fan = null;          // 牌堆容器（挂 body，fixed 锚定头像位置）
  var fanOpen = false;
  var fanSig = '';
  var manageSig = '';
  var inflight = null;
  var forceWait = null;    // 合并同一轮切号连发的多个 force 重拉，避免串行三次全量探活
  var pollTimer = null;
  var arriveTimer = null;
  var layerTimer = null;
  var pendingArrive = false;
  // 2026-12-12 修（P3-18）：落位动画播放期间叠层被 SSE/轮询重建时，新 layer 本会
  // 从头重播动画（CSS animation 随元素创建重启，已实测），但旧代码无条件摘 class
  // 把它掐断、且 fireArrive 早已清 pendingArrive → 动画永久丢失。
  // 这里记"窗口内已补播次数"，允许至多一次自然重播；超过就照旧摘 class，
  // 避免高频推送时反复重播抖动（qoder 原方案 unschedule 掉的原因）。
  var arriveReplays = 0;
  var addBusy = false;
  var manageBusyCount = 0;
  var managePendingFocus = null;
  var lastFocus = null;

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function initialOf(name) {
    var raw = String(name || '?');
    var digit = /(\d+)\s*$/.exec(raw);
    if (digit) return digit[1];
    try {
      if (typeof firstGrapheme === 'function') return firstGrapheme(raw, '?');
    } catch (_) { /* fall through */ }
    return raw.slice(0, 1);
  }

  function stateLabel(state) {
    return ({
      online: '在线',
      running: '已启动，未连接 OneBot',
      starting: '启动中…',
      stopped: '已停止',
      error: '异常'
    })[state] || state || '未知';
  }

  function dotClass(state) {
    if (state === 'online') return 'dot-on';
    if (state === 'running' || state === 'starting') return 'dot-wait';
    if (state === 'error') return 'dot-off qa-acc-dot-err';
    return 'dot-off';
  }

  // 主账号显示 QQ 昵称（小鲸鱼）；子账号显示用户起的本地名（账号 2 / 小号），
  // 没有本地名才退回昵称。否则重命名后牌堆和管理页还是 QQ 昵称，看不出改没改。
  function accountDisplayName(a) {
    if (!a) return '';
    if (a.id === 'main') return a.nickname || a.name || '主账号';
    return a.name || a.nickname || a.id;
  }

  /**
   * 账号头像：一律按账号自己的 selfId 走 /api/avatar（缓存端点）。
   * 两个窗口各有独立身份（主窗口=主账号、子账号窗口=子账号），而 active
   * 标记来自主进程全局。若 active 复用本窗口 sidebar，会在切号瞬间串号。
   */
  function accountAvatar(account) {
    var uin = String(account.selfId || '').trim();
    if (/^\d{5,12}$/.test(uin) && typeof withConsoleToken === 'function') {
      try {
        return {
          html: '<img src="' + esc(withConsoleToken('/api/avatar/' + uin + '?s=100')) + '" alt=""'
            + ' data-av-fb="' + esc(initialOf(account.name)) + '">',
          image: true
        };
      } catch (_) { /* fall through */ }
    }
    return { html: esc(initialOf(account.name)), image: false };
  }

  // 头像加载失败兜底：error 不冒泡，用 document 捕获阶段一次性接管。
  document.addEventListener('error', function (event) {
    var img = event && event.target;
    if (!img || img.tagName !== 'IMG' || !img.hasAttribute('data-av-fb')) return;
    var fb = img.getAttribute('data-av-fb') || '?';
    var box = img.parentNode;
    try {
      if (box) box.classList.add('is-text');
      var span = document.createElement('span');
      span.textContent = fb;
      if (box) box.replaceChild(span, img);
    } catch (_) { /* 节点已移除则忽略 */ }
  }, true);

  // 落位动画只在叠层 DOM 稳定后挂 class：
  function fireArrive() {
    pendingArrive = false;
    clearTimeout(arriveTimer);
    clearTimeout(layerTimer);
    requestAnimationFrame(function () {
      avwrap.classList.add('qa-acc-arrive');
      layerTimer = setTimeout(function () {
        avwrap.classList.remove('qa-acc-arrive');
      }, 600);
    });
  }

  // ── 头像后面的叠层（收拢态只露角标）────────────────────────────────────
  // ⚠️ 必须和牌堆用同一套可见性过滤：否则单账号/空壳账号时，头像后面仍会
  //    露出一张带数字的空卡（用户看到“头像后面顶着个 2”就是这么来的）。
  function renderStack() {
    var shown = visibleAccounts();
    var others = shown.filter(function (a) { return !a.active; }).slice(0, 2);
    var sig = others.map(function (a) { return a.id + ':' + (a.selfId || '') + ':' + a.name; }).join('|')
      + '#' + shown.length;
    if (sig === stackSig) {
      if (pendingArrive) fireArrive();
      return;
    }
    stackSig = sig;
    // 2026-12-12 修（P3-18）：落位动画正在播时，SSE/轮询导致的叠层重建不摘 class
    // —— 新 layer 插入后会自带父级的 qa-acc-arrive、从 0 重播一次（已实测）。
    // 只在窗口内补播一次（arriveReplays < 1），之后照旧摘，防止高频推送反复重播抖动。
    var arriving = avwrap.classList.contains('qa-acc-arrive');
    if (arriving && arriveReplays < 1) {
      arriveReplays += 1;
      clearTimeout(layerTimer);
      // 重给一个 600ms 清理：让这次重播也能正常收尾，不永久挂 class。
      layerTimer = setTimeout(function () {
        avwrap.classList.remove('qa-acc-arrive');
      }, 600);
    } else {
      avwrap.classList.remove('qa-acc-arrive');
      clearTimeout(layerTimer);
    }
    stack.innerHTML = others.map(function (a, i) {
      var av = accountAvatar(a);
      return '<div class="qa-acc-layer' + (av.image ? '' : ' is-text') + '" style="--i:' + i + '">'
        + av.html + '</div>';
    }).join('');
    // 只有“另一张真实账号卡”才需要露角标/徽章；单账号时不显示任何多余装饰。
    var many = shown.length > 1;
    avwrap.classList.toggle('qa-acc-has-stack', many);
    badge.hidden = !many;
    badge.title = many ? ('展开账号牌堆（' + shown.length + ' 个）') : '';
    if (pendingArrive) fireArrive();
  }

  // ── 牌堆（在头像原位摊开）──────────────────────────────────────────────
  function ensureFan() {
    if (fan) return fan;
    fan = document.createElement('div');
    fan.className = 'qa-acc-fan';
    fan.setAttribute('role', 'menu');
    fan.setAttribute('aria-label', '账号牌堆');
    document.body.appendChild(fan);
    fan.addEventListener('click', onFanClick);
    return fan;
  }

  // 牌堆里实际露面哪些账号：
  //   · 主账号永远在；
  //   · 子账号只有真的接过 QQ（selfId 非空）才占牌位，或就是当前正在用的那个；
  //   · 没接 QQ 的空壳一律不显示 —— 那个位置让 + 号顶上。
  //     关键：不能用 state 判断，后台 worker 一起就是 running，但没连 OneBot
  //     时 selfId 仍是空，照样是只剩数字的残卡。
  function visibleAccounts() {
    return accounts.filter(function (a) {
      if (a.id === 'main') return true;
      // 接过 QQ（有 selfId / everOnline）或当前正在用的才算真账号。
      if (Boolean(a.selfId) || a.everOnline === true || a.active === true) return true;
      // 正在跑/启动/异常的子账号 = 用户刚点 + 拉起来、还没登录的账号。
      // 必须留在牌堆里，否则切回主号后这个账号就从界面上消失，再也点不回去
      // 配置 QQ；已停止且从未连过的空壳仍然不占牌位，等 + 复用。
      // 后台自启只拉起 everOnline 的账号，因此“从未登录但 running”只可能是
      // 用户主动新增的，不会出现以前那种残留空壳卡片。
      return a.state === 'running' || a.state === 'starting'
        || a.state === 'online' || a.state === 'error';
    });
  }

  // 账号过渡态：后端本轮会直接在 listAccounts 里给 busy/stopping/removing/starting，
  // 旧后端没有这些字段时退回 workerState 判断。
  function accountBusy(a) {
    if (!a) return false;
    return a.busy === true || a.removing === true || a.stopping === true
      || a.starting === true || a.state === 'starting';
  }

  function accountBusyText(a) {
    if (!a) return '处理中…';
    if (a.removing === true) return '移除中…';
    if (a.stopping === true) return '停止中…';
    if (a.starting === true || a.state === 'starting') return '启动中…';
    return '处理中…';
  }

  function accountUncertain(a) {
    return !!(a && a.probeError && !accountBusy(a));
  }

  // 还能不能点 +：本地只做兜底；后端 bridge.canAddAccount() 可用时以它为准
  //（含 startPromise / child / removing / stopping 条件，避免 UI 复制一份会漂移的逻辑）。
  function canAddMore() {
    if (typeof backendCanAdd === 'boolean') return backendCanAdd;
    if (accounts.length < MAX_ACCOUNTS) return true;
    for (var i = 0; i < accounts.length; i += 1) {
      var a = accounts[i];
      if (a.id === 'main' || a.everOnline === true || a.active === true) continue;
      if (accountBusy(a)) continue;
      if (a.state === 'stopped' || a.state === 'error') return true;
    }
    return false;
  }

  function updateAddAvailability() {
    var add = document.querySelector('#settings-form [data-acc-act="add"]');
    if (add) add.disabled = !canAddMore();
    var limit = document.getElementById('acc-manage-limit');
    if (limit) limit.textContent = accounts.length + ' / ' + MAX_ACCOUNTS;
    if (fanOpen) renderFan();
  }

  /** 取注册表健康状态：读失败/损坏时 listAccounts 只会有已加载条目，
   *  必须让用户看到“不是账号被删了”。旧 preload 没有该方法时静默跳过。 */
  async function refreshRegistryStatus() {
    if (!bridge || typeof bridge.registryStatus !== 'function') return;
    try {
      var s = await bridge.registryStatus();
      if (!s || typeof s !== 'object') return;
      registryStatus = s;
      updateSettingsScope();
      var bad = s.corrupt === true || (s.ok === false && s.missing !== true);
      var onSettings = false;
      try { onSettings = typeof state !== 'undefined' && state.tab === 'settings'; } catch { onSettings = false; }
      if (bad && !registryAlerted && onSettings && typeof window.qaToast === 'function') {
        registryAlerted = true;
        window.qaToast(s.corrupt
          ? '账号列表文件损坏，已备份并恢复；当前列表可能不全，请查看日志或备份'
          : '账号列表读取失败，当前只显示已加载账号，请稍后重试',
        { tone: 'warn', timeout: 6000 });
      }
    } catch { /* 状态查询失败不挡账号列表 */ }
  }

  function normalizeCanAddResult(res) {
    if (res && typeof res === 'object' && typeof res.canAdd === 'boolean') return res.canAdd;
    return !!res;
  }

  /** 渲染/点击前取一次后端权威上限。旧 preload 没有这个方法时静默保留本地兜底。 */
  async function refreshCanAdd() {
    if (!bridge || typeof bridge.canAddAccount !== 'function') return;
    var seq = ++canAddSeq;
    try {
      var ok = await bridge.canAddAccount();
      if (seq !== canAddSeq) return;
      backendCanAdd = normalizeCanAddResult(ok);
      updateAddAvailability();
    } catch { /* 查询失败保留本地兜底 */ }
  }

  function fanFingerprint() {
    return visibleAccounts().map(function (a) {
      return [a.id, a.name, a.selfId || '', a.state, a.active ? '1' : '0', a.nickname || '',
        a.busy ? '1' : '0', a.stopping ? '1' : '0', a.removing ? '1' : '0',
        a.starting ? '1' : '0', a.probeError ? '1' : '0'].join(':');
    }).join('|') + '#canAdd=' + (canAddMore() ? '1' : '0');
  }

  // ── 设置页：账号管理 ─────────────────────────────────────────────────
  function manageBtn(act, label, cls, disabled) {
    return '<button type="button" class="btn btn-small' + (cls ? ' ' + cls : '') + '"'
      + ' data-acc-act="' + act + '"' + (disabled ? ' disabled' : '') + '>'
      + esc(label) + '</button>';
  }

  function accountManageRow(a) {
    var av = accountAvatar(a);
    var isMain = a.id === 'main';
    var busy = accountBusy(a);
    var uncertain = accountUncertain(a);
    var live = a.state === 'running' || a.state === 'online';
    var stateText = busy ? accountBusyText(a)
      : (uncertain ? '状态读取失败' : stateLabel(a.state));
    var meta = stateText
      + (a.id !== 'main' && a.nickname && a.nickname !== a.name ? ' · ' + a.nickname : '')
      + (a.selfId ? ' · QQ ' + a.selfId : ' · QQ 未登录')
      + (a.profile === 0 ? ' · data' : (a.profile != null ? ' · data-' + a.profile : ''));
    if (a.paused) meta += ' · 已暂停';
    if (isMain) meta += ' · 固定主账号';
    var endpoints = '';
    if (a.wsUrl || a.httpUrl) {
      endpoints = (a.wsUrl ? 'WS ' + String(a.wsUrl).replace(/^wss?:\/\//i, '') : '')
        + (a.wsUrl && a.httpUrl ? ' · ' : '')
        + (a.httpUrl ? 'HTTP ' + String(a.httpUrl).replace(/^https?:\/\//i, '') : '')
        + (a.webuiPort ? ' · 协议端 WebUI ' + a.webuiPort : '');
    }
    var acts = '';
    if (busy) {
      // 停止/移除/启动过程中，所有动作都禁用，只显示过渡态文字。
      acts += manageBtn('busy', accountBusyText(a), '', true);
    } else if (isMain) {
      acts += manageBtn('connect', '接入 QQ');
    } else {
      if (!a.active) acts += manageBtn('switch', '切换');
      acts += '<label class="acc-manage-auto" title="QQ Agent 启动时自动拉起这个账号（登录过一次后生效）">'
        + '<input type="checkbox" data-acc-act="autostart"'
        + (a.autoStart === false ? '' : ' checked') + ' /> 自启</label>';
      if (uncertain) {
        // probeError ≠ 已死亡：保留“重试启动”，同时保留“停止”作为活进程的安全出口。
        acts += manageBtn('start', '重试');
        acts += manageBtn('stop', '停止');
      } else {
        acts += live ? manageBtn('stop', '停止') : manageBtn('start', '启动');
      }
      acts += manageBtn('connect', '接入 QQ');
      acts += manageBtn('rename', '改名');
      acts += manageBtn('remove', '移除', 'btn-danger');
    }
    return '<div class="acc-manage-row' + (a.active ? ' is-active' : '')
      + (busy ? ' is-busy-row' : '')
      + '" data-acc-manage-id="' + esc(a.id) + '"'
      + (busy ? ' aria-busy="true"' : '') + '>'
      + '<div class="acc-manage-av' + (av.image ? '' : ' is-text') + '">' + av.html + '</div>'
      + '<div class="acc-manage-main">'
      + '<div class="acc-manage-name"><span class="acc-manage-name-t">' + esc(accountDisplayName(a)) + '</span>'
      + (a.active ? '<span class="acc-manage-tag">当前</span>' : '')
      + (busy ? '<span class="acc-manage-tag is-busy">' + esc(accountBusyText(a)) + '</span>' : '')
      + (a.paused ? '<span class="acc-manage-tag is-pause">已暂停</span>' : '')
      + (uncertain ? '<span class="acc-manage-tag is-off">状态读取失败</span>' : '')
      + (!isMain && a.autoStart === false ? '<span class="acc-manage-tag is-off">不自启</span>' : '')
      + '</div>'
      + '<div class="acc-manage-meta"><span class="dot ' + (busy || uncertain ? 'dot-wait' : dotClass(a.state)) + '"></span>' + esc(meta) + '</div>'
      + (endpoints ? '<div class="acc-manage-proto">' + esc(endpoints) + '</div>' : '')
      + '</div>'
      + '<div class="acc-manage-actions">' + acts + '</div>'
      + '</div>';
  }

  function accountManageRowsHtml() {
    if (!accounts.length) {
      return '<div class="acc-manage-empty" role="status">' + (
        accountsLoad === 'error' ? '账号列表读取失败，正在自动重试…'
          : accountsLoad === 'empty' ? '账号列表为空：主账号还没就绪，请稍后重试。'
            : '正在读取账号…') + '</div>';
    }
    return accounts.map(accountManageRow).join('');
  }

  function accountManageSig() {
    // 有行时加载态不参与指纹：一次轮询失败不该把列表重建/抢焦点；
    // 空表时才用 loading/empty/error 驱动文案切换。
    return (accounts.length ? 'ok' : accountsLoad) + '|' + accounts.map(function (a) {
      return [a.id, a.name, a.nickname, a.state, a.active ? 1 : 0,
        a.autoStart === false ? 0 : 1, a.paused ? 1 : 0, a.selfId,
        a.profile, a.everOnline ? 1 : 0, a.wsUrl, a.httpUrl, a.webuiPort,
        accountBusy(a) ? 1 : 0, a.probeError ? 1 : 0].join(':');
    }).join('|');
  }

  function updateSettingsScope() {
    // banner 的“单账号/多账号/读取中”提示先更新：列表读取失败时 current 可能
    // 为空，但用户仍需要看到真实状态，不能停在“正在读取”。
    var bannerHint = document.getElementById('acc-connect-banner-hint');
    if (bannerHint) bannerHint.textContent = accountsBannerHint();
    var current = null;
    for (var i = 0; i < accounts.length; i += 1) {
      if (accounts[i].active) { current = accounts[i]; break; }
    }
    if (!current) {
      // 列表刚刷新/活动标记短暂缺失时不要保留上一个账号的标题；优先主账号。
      for (var mi = 0; mi < accounts.length; mi += 1) {
        if (accounts[mi].id === 'main') { current = accounts[mi]; break; }
      }
      if (!current && accounts.length) current = accounts[0];
    }
    if (!current) return;
    var label = accountDisplayName(current);
    var headSub = document.querySelector('#settings-form .set-head-sub');
    if (headSub) headSub.textContent = '当前账号：' + label + ' · 改动自动保存';
    var bannerName = document.getElementById('acc-connect-banner-name');
    if (bannerName) bannerName.textContent = label;
    // 账号窗口的 ✕ 是“回到主账号”，不是“缩到托盘”。标题栏文案必须跟着窗口身份走，
    // 否则账号 2 的用户点关闭会以为程序要退出/缩托盘，实际是切回主号。
    var closeBtn = document.getElementById('win-close-btn');
    if (closeBtn) {
      var sub = current.id !== 'main';
      var tip = sub ? '关闭账号窗口（回到主账号）' : '关闭（最小化到托盘）';
      closeBtn.setAttribute('title', tip);
      closeBtn.setAttribute('aria-label', sub ? '关闭账号窗口（回到主账号）' : '关闭窗口（最小化到托盘）');
    }
  }

  function updateAccountManageList() {
    updateSettingsScope();
    var box = document.getElementById('acc-manage-list');
    if (!box) return;
    var sig = accountManageSig();
    if (sig !== manageSig || !box.childElementCount) {
      // 5 秒轮询会反复进来：数据没变就不重建，否则用户正在键盘操作时
      // 每 5 秒失焦一次。真变了也尽量把焦点还给同一个按钮。
      var active = document.activeElement;
      var focusId = '';
      var focusAct = '';
      if (active && box.contains(active)) {
        var row = active.closest('[data-acc-manage-id]');
        focusId = row ? row.getAttribute('data-acc-manage-id') : '';
        focusAct = active.getAttribute('data-acc-act') || '';
      }
      box.innerHTML = accountManageRowsHtml();
      manageSig = sig;
      if (focusId && focusAct) {
        try {
          var back = box.querySelector(`[data-acc-manage-id="${CSS.escape(focusId)}"] [data-acc-act="${focusAct}"]`);
          if (back) back.focus({ preventScroll: true });
        } catch { /* 行被移除/选择器不支持：放弃还原 */ }
      }
    }
    updateAddAvailability();
  }

  function renderAccountsSection() {
    // 设置页只负责给出壳；真正的数据在 refresh() 回来后定向替换列表，
    // 不整页重渲染，避免吹掉设置页其它分区正在输入的内容。
    setTimeout(function () { refresh().then(updateAccountManageList); }, 0);
    var current = null;
    for (var ci = 0; ci < accounts.length; ci += 1) {
      if (accounts[ci].active) { current = accounts[ci]; break; }
    }
    if (!current) {
      for (var ci2 = 0; ci2 < accounts.length; ci2 += 1) {
        if (accounts[ci2].id === 'main') { current = accounts[ci2]; break; }
      }
      if (!current && accounts.length) current = accounts[0];
    }
    var currentLabel = current ? accountDisplayName(current) : '当前账号';
    return '<h3 id="settings-accounts">账号管理</h3>'
      + '<div class="acc-manage-tip">每个账号使用独立的数据目录（主账号 data、子账号 data-N）、端口和协议端。'
      + '移除账号只会把数据目录改名隔离（data-N.removed-时间戳），不会直接删除聊天记录和配置。</div>'
      + '<div id="acc-manage-list" class="acc-manage-list">' + accountManageRowsHtml() + '</div>'
      + '<div class="acc-manage-foot">'
      + '<button type="button" class="btn btn-small btn-primary" data-acc-act="add"'
      + (canAddMore() ? '' : ' disabled') + '>+ 添加账号</button>'
      + '<span id="acc-manage-limit" title="含主账号最多 10 个">'
      + accounts.length + ' / ' + MAX_ACCOUNTS + '</span>'
      + '</div>'
      + '<div class="acc-manage-tip acc-manage-tip-sub">多开建议每个号使用独立的 NapCat 实例；'
      + 'SnowLuma 需要为每个号单独改 OneBot 端口。点「接入 QQ」会切到该账号并回到本页的连接区。</div>'
      + '<div class="acc-connect-banner">下面的「连接 QQ」只配置当前账号：<b id="acc-connect-banner-name">'
      + esc(currentLabel) + '</b>。<span id="acc-connect-banner-hint">'
      + accountsBannerHint()
      + '</span></div>';
  }

  function findManagedAccount(id) {
    for (var i = 0; i < accounts.length; i += 1) {
      if (accounts[i].id === id) return accounts[i];
    }
    return null;
  }

  // 单账号 / 多账号 / 读取中/失败时，banner 的第二句必须跟着真实列表走。
  // 旧实现把 hasOther 写死在渲染入口：首帧 accounts 还是空数组时就误报
  // “现在只有主账号”，多开用户会看到一句闪一下的错话。
  function accountsHasOther() {
    for (var i = 0; i < accounts.length; i += 1) {
      if (accounts[i].id !== 'main') return true;
    }
    return false;
  }

  function accountsBannerHint() {
    if (registryStatus && registryStatus.corrupt) {
      return '账号列表文件损坏，已备份并恢复；当前列表可能不全，请查看日志或备份文件。';
    }
    if (registryStatus && registryStatus.ok === false && registryStatus.missing !== true) {
      return '账号列表读取失败（可能被其它程序占用），当前只显示已加载账号；请稍后重试。';
    }
    if (!accounts.length) {
      return accountsLoad === 'error' ? '账号列表读取失败，正在自动重试…'
        : accountsLoad === 'empty' ? '账号列表为空：主账号还没就绪，请稍后重试。'
          : '正在读取账号列表…';
    }
    return accountsHasOther()
      ? '要配置其它账号，点对应行的「接入 QQ」。'
      : '现在只有主账号；需要再加一个号时，点上方「+ 添加账号」。';
  }

  // 后端本轮新增的 reason（busy/read/corrupt/persist/not-found/stale…）统一翻译。
  // 旧后端的 reason 集合是子集，这里不会把未知 reason 当成功。
  function accountReasonText(reason, corrupt) {
    if (reason === 'read') {
      return corrupt
        ? '账号列表已损坏，已备份并恢复，请重试；若仍失败请查看日志'
        : '账号列表读取失败（可能被其它程序占用），请稍后重试';
    }
    return ({
      busy: '账号正在停止或移除，请稍后再试',
      stopping: '账号正在停止，请稍后再试',
      removing: '账号正在移除，请稍后再试',
      persist: '账号配置写入失败，请检查磁盘空间/权限',
      'not-found': '账号已不存在，列表即将刷新',
      main: '主账号不能执行这个操作',
      invalid: '名字不能为空（最多 24 个字）',
      data: '数据目录被占用，请稍后重试',
      start: '账号启动失败，请查看日志',
      window: '账号窗口打开失败，请重试',
      stale: '切换已被更新的操作取消',
      switch: '切换账号失败，请重试',
      forbidden: '当前窗口无权执行这个操作'
    })[reason] || '';
  }

  function showAccountFailure(reason, corrupt, fallback) {
    if (typeof window.qaToast !== 'function') return;
    var msg = accountReasonText(reason, corrupt) || fallback || '操作失败，请重试';
    window.qaToast(msg, { tone: 'warn', timeout: 3000 });
  }

  /** 切号：旧 preload 是 send（无返回），新 preload 是 invoke（返回 {ok,reason}）。
   *  两种都兼容；新契约下 busy/stopping/removing 失败会有明确 toast。 */
  async function requestAccountSwitch(id) {
    if (switchBusy) {
      showAccountFailure('busy', false, '正在切换账号，请稍候');
      return false;
    }
    switchBusy = true;
    try {
      var r = typeof bridge.switchAccount === 'function' ? bridge.switchAccount(id) : null;
      if (r && typeof r.then === 'function') r = await r;
      if (r === false || (r && r.ok === false)) {
        showAccountFailure(r && r.reason, r && r.corrupt, '切换账号失败，请重试');
        return false;
      }
      return true;
    } catch (e) {
      if (typeof window.qaToast === 'function') {
        window.qaToast('切换账号失败：' + ((e && e.message) || e), { tone: 'warn', timeout: 2800 });
      }
      return false;
    } finally {
      switchBusy = false;
    }
  }

  // 动作按钮在等待期间会 disabled（浏览器会把焦点甩到 body），列表刷新又会整块
  // innerHTML 重建。这里记住“用户刚点的是哪一行哪个动作”，等所有动作结束、
  // 新 DOM 稳定后把焦点还回去；用户自己点去别处时不抢。
  function restoreManageFocus() {
    var pending = managePendingFocus;
    if (!pending) return;
    // 用户已经离开设置页/切到别的分区：不要再把焦点拽回账号列表。
    try { if (typeof state !== 'undefined' && state.tab !== 'settings') { managePendingFocus = null; return; } } catch (_) { /* ignore */ }
    var active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement) {
      managePendingFocus = null;
      return;
    }
    managePendingFocus = null;
    var box = document.getElementById('acc-manage-list');
    var target = null;
    if (pending.id && box) {
      try {
        target = box.querySelector('[data-acc-manage-id="' + CSS.escape(pending.id) + '"]'
          + ' [data-acc-act="' + CSS.escape(pending.act) + '"]');
      } catch { target = null; }
    }
    // 行被移除（移除账号）或 + 新增：落回「+ 添加账号」，不要留在虚空里。
    if (!target) target = document.querySelector('#settings-form [data-acc-act="add"]');
    if (!target || target.disabled) return;
    try { target.focus({ preventScroll: true }); } catch (_) {
      try { target.focus(); } catch (__) { /* ignore */ }
    }
  }

  async function withManageBusy(btn, fn) {
    if (!btn || btn.disabled) return;
    manageBusyCount += 1;
    var row = btn.closest ? btn.closest('[data-acc-manage-id]') : null;
    managePendingFocus = {
      id: row ? (row.getAttribute('data-acc-manage-id') || '') : '',
      act: btn.getAttribute('data-acc-act') || ''
    };
    var isBtn = btn.classList && btn.classList.contains('btn');
    try {
      if (isBtn && typeof window.qaBtnBusy === 'function') window.qaBtnBusy(btn, true);
      else btn.disabled = true;
      return await fn();
    } finally {
      if (btn.isConnected) {
        if (isBtn && typeof window.qaBtnBusy === 'function') window.qaBtnBusy(btn, false);
        else btn.disabled = false;
      }
      manageBusyCount = Math.max(0, manageBusyCount - 1);
      if (manageBusyCount === 0) restoreManageFocus();
    }
  }

  async function onManageClick(event) {
    var btn = event.target.closest && event.target.closest('[data-acc-act]');
    if (!btn) return;
    var act = btn.getAttribute('data-acc-act');
    var row = btn.closest('[data-acc-manage-id]');
    var id = row && row.getAttribute('data-acc-manage-id');
    var account = id ? findManagedAccount(id) : null;

    if (act === 'add') {
      if (!canAddMore()) return;
      await withManageBusy(btn, async function () {
        try {
          // UI 不复制主进程的“空壳可复用/启动中/removing”复杂条件：
          // 渲染有本地兜底，真正点击前再问一次权威接口。
          if (typeof bridge.canAddAccount === 'function') {
            var canAdd = false;
            try { canAdd = normalizeCanAddResult(await bridge.canAddAccount()); } catch { canAdd = true; }
            backendCanAdd = canAdd;
            updateAddAvailability();
            if (!canAdd) {
              showAccountFailure('', false, '当前没有可用的账号位（可能已满或账号正在过渡），请稍后重试');
              return;
            }
          }
          var r = await bridge.addAccount();
          if (!r || !r.ok) {
            var reason = r && r.reason;
            if (window.qaToast && reason === 'limit') {
              window.qaToast('账号位已满（含主账号最多 10 个）', { tone: 'warn', timeout: 2800 });
            } else {
              showAccountFailure(reason, r && r.corrupt, '添加账号失败，请查看日志');
            }
            return;
          }
          if (typeof window.qaToast === 'function') {
            window.qaToast((r.reused ? '已启动 ' : '已添加 ') + (r.name || '新账号'),
              { tone: 'ok', timeout: 2000 });
          }
          await refresh(true);
        } catch (_) {
          showAccountFailure('', false, '添加账号失败，请查看日志');
        }
      });
      return;
    }

    if (!account) return;
    if (accountBusy(account) && act !== 'busy') {
      if (act === 'autostart' && btn && typeof btn.checked === 'boolean') btn.checked = !btn.checked;
      showAccountFailure('busy', false, '账号正在处理中，请稍后重试');
      return;
    }
    if (act === 'switch') {
      await withManageBusy(btn, async function () {
        var ok = await requestAccountSwitch(id);
        if (!ok) await refresh(true);
      });
      return;
    }
    if (act === 'connect') {
      await withManageBusy(btn, async function () {
        try {
          var r = await bridge.openAccountConnection(id);
          if (r && r.ok) return;
          showAccountFailure(r && r.reason, r && r.corrupt, '打开连接页失败');
        } catch (e) {
          if (typeof window.qaToast === 'function') {
            window.qaToast('打开连接页失败：' + ((e && e.message) || e), { tone: 'warn', timeout: 2600 });
          }
        }
      });
      return;
    }
    if (act === 'autostart') {
      var nextAuto = !!btn.checked;
      await withManageBusy(btn, async function () {
        var r = await bridge.setAccountAutoStart(id, nextAuto).catch(function () { return null; });
        if (!r || !r.ok) {
          btn.checked = !nextAuto;
          showAccountFailure(r && r.reason, r && r.corrupt, '自启设置失败，请重试');
          return;
        }
        await refresh(true);
      });
      return;
    }
    if (act === 'start') {
      await withManageBusy(btn, async function () {
        var r = await bridge.startAccount(id).catch(function () { return null; });
        if (r && r.ok) {
          if (typeof window.qaToast === 'function') {
            window.qaToast('已启动 ' + (account.name || id), { tone: 'ok', timeout: 2200 });
          }
        } else {
          showAccountFailure((r && r.reason) || (r && r.state === 'busy' ? 'busy' : ''),
            r && r.corrupt, '启动失败，请查看日志');
        }
        await refresh(true);
      });
      return;
    }
    if (act === 'stop') {
      var yes = typeof window.qaConfirm === 'function'
        ? await window.qaConfirm({
          title: '停止账号',
          message: '停止「' + (account.name || id) + '」后，它的 OneBot 连接会断开；数据不会删除，之后可以再启动。',
          confirmText: '停止',
          cancelText: '取消'
        })
        : true;
      if (!yes) return;
      await withManageBusy(btn, async function () {
        var r = await bridge.stopAccount(id).catch(function () { return null; });
        if (r && r.ok) {
          if (typeof window.qaToast === 'function') {
            window.qaToast('已停止 ' + (account.name || id), { tone: 'ok', timeout: 2200 });
          }
        } else {
          showAccountFailure(r && r.reason, r && r.corrupt, '停止失败，请查看日志');
        }
        await refresh(true);
      });
      return;
    }
    if (act === 'rename') {
      if (typeof window.qaPrompt !== 'function') return;
      var name = await window.qaPrompt({
        title: '重命名账号',
        message: '这个名字只用于本机识别，不会改 QQ 昵称。',
        placeholder: '例如：小号 / 客服号',
        defaultValue: account.name || ''
      });
      if (name == null) return;
      name = String(name).trim();
      if (!name) {
        if (typeof window.qaToast === 'function') {
          window.qaToast('名字不能为空（最多 24 个字）', { tone: 'warn', timeout: 2200 });
        }
        return;
      }
      if (name === account.name) return;
      await withManageBusy(btn, async function () {
        var r = await bridge.renameAccount(id, name).catch(function () { return null; });
        if (r && r.ok) {
          if (typeof window.qaToast === 'function') {
            window.qaToast('已改名为 ' + r.name, { tone: 'ok', timeout: 2200 });
          }
        } else {
          showAccountFailure(r && r.reason, r && r.corrupt, '改名失败，请重试');
        }
        await refresh(true);
      });
      return;
    }
    if (act === 'remove') {
      var sure = typeof window.qaConfirm === 'function'
        ? await window.qaConfirm({
          title: '移除账号',
          message: '确定从列表移除「' + (account.name || id) + '」？\n\n'
            + '它的 data-' + (account.profile || 'N') + ' 目录会被改名为 '
            + 'data-' + (account.profile || 'N') + '.removed-时间戳 保留，不会直接删除聊天记录和配置。\n'
            + '如果这个号正在使用，移除后会回到主账号。',
          confirmText: '移除',
          cancelText: '取消',
          danger: true
        })
        : true;
      if (!sure) return;
      await withManageBusy(btn, async function () {
        var r = await bridge.removeAccount(id).catch(function () { return null; });
        if (r && r.ok) {
          if (typeof window.qaToast === 'function') {
            window.qaToast('已移除 ' + (account.name || id), { tone: 'ok', timeout: 2800 });
          }
        } else if (r && r.rollbackFailed && r.quarantineTarget && typeof window.qaToast === 'function') {
          window.qaToast('移除失败，数据目录已隔离在：' + r.quarantineTarget + '（可手动改回 data 目录或重试移除）',
            { tone: 'warn', timeout: 6000 });
        } else {
          showAccountFailure(r && r.reason, r && r.corrupt, '移除失败，请查看日志');
        }
        await refresh(true);
      });
    }
  }

  function openAccountSection(payload) {
    var section = (payload && payload.section) || 'accounts';
    var focusId = (payload && payload.focus) || '';
    try {
      if (typeof state !== 'undefined' && state.tab !== 'settings') {
        state.settingsSection = section;
        if (typeof switchTab === 'function') switchTab('settings');
      } else if (typeof switchSettingsSection === 'function') {
        switchSettingsSection(section);
      } else if (typeof state !== 'undefined') {
        state.settingsSection = section;
        if (typeof renderSettings === 'function') renderSettings();
      }
    } catch (_) { /* 页面可能正在切换 */ }
    if (!focusId) return;
    // 设置页可能还在异步 loadSettings / 入场动画，滚两次兜底；
    // 分区切换还可能被在途自动保存推迟（最长 2.5s），再加一次晚兜底。
    // 第一次找到目标就停；后面的重试只负责“还没渲染出来”的情况。
    var landed = false;
    var scrollToTarget = function () {
      if (landed) return;
      var el = document.getElementById(focusId);
      if (el) {
        // 还在隐藏的旧设置页里找到同名锚点时，不能算落地；等 view 真正可见再聚焦。
        if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return;
        landed = true;
        try { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
        catch (_) { try { el.scrollIntoView(); } catch (__) { /* ignore */ } }
        // 标题本身不可聚焦：临时给 tabindex=-1，让键盘/读屏用户落到目标小节。
        // 主进程的 shown 事件会先把焦点放到头像上；open-section 是用户明确的
        // “接入 QQ”跳转，允许从头像/菜单/按钮接管焦点。只有用户已经进入输入框
        // 正在打字时才不抢。
        var active = document.activeElement;
        var typing = !!(active && active.matches
          && active.matches('input, textarea, select, [contenteditable="true"]') && active !== el);
        if (typing) return;
        try {
          if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
          el.focus({ preventScroll: true });
        } catch (_) { /* 非聚焦元素忽略 */ }
      }
    };
    setTimeout(scrollToTarget, 420);
    setTimeout(scrollToTarget, 1100);
    setTimeout(scrollToTarget, 2800);
  }

  window.qaRenderAccountsSection = renderAccountsSection;
  // 设置页页头用：当前窗口所属账号的本地显示名（未登录也能显示“账号 2”）。
  window.qaCurrentAccountLabel = function () {
    for (var i = 0; i < accounts.length; i += 1) {
      if (accounts[i].active) return accountDisplayName(accounts[i]);
    }
    return '';
  };

  function renderFan() {
    if (!fan) return;
    var sig = fanFingerprint();
    if (sig === fanSig && fan.childElementCount) return;
    var focusedId = null;
    if (fanOpen && fan.contains(document.activeElement)) {
      focusedId = document.activeElement.getAttribute('data-acc-id')
        || (document.activeElement.hasAttribute('data-acc-add') ? '__add__' : null);
    }
    fanSig = sig;
    var shown = visibleAccounts();
    var hasAdd = canAddMore();
    var count = shown.length + (hasAdd ? 1 : 0);
    function slot(i) {
      // --z 让左侧卡压住右侧卡：牌堆像手里摊开的牌，点哪张就命中哪张。
      // 否则重叠区（step 46 < 卡宽 64）会被右边那张盖住，点“小鲸鱼”反而
      // 选中了“账号 2”，蓝框跟着跑错。
      return '--tx:' + (i * 46) + 'px;--ty:' + Math.abs(i - (count - 1) / 2) * 3
        + 'px;--rot:' + ((i - (count - 1) / 2) * 3.2) + 'deg;--i:' + i
        + ';--z:' + (count - i);
    }
    var cards = shown.map(function (a, i) {
      var av = accountAvatar(a);
      var busy = accountBusy(a);
      var uncertain = accountUncertain(a);
      var sub = busy ? accountBusyText(a) : (uncertain ? '状态读取失败' : stateLabel(a.state));
      return '<button type="button" class="qa-acc-fan-card' + (a.active ? ' is-active' : '')
        + (busy ? ' is-busy-account' : '') + (uncertain ? ' is-uncertain' : '') + '"'
        + ' role="menuitem" data-acc-id="' + esc(a.id) + '"'
        + ' style="' + slot(i) + '"'
        + ' aria-current="' + (a.active ? 'true' : 'false') + '"'
        + (busy ? ' aria-disabled="true"' : '')
        + ' aria-label="' + esc(accountDisplayName(a) + ' · ' + sub) + '">'
        + '<span class="qa-acc-fan-ava' + (av.image ? '' : ' is-text') + '">' + av.html + '</span>'
        + '<span class="qa-acc-fan-name">' + esc(accountDisplayName(a)) + '</span>'
        + '<span class="qa-acc-fan-dot dot ' + (busy || uncertain ? 'dot-wait' : dotClass(a.state)) + '"></span>'
        + (a.active ? '<span class="qa-acc-fan-check"><svg viewBox="0 0 24 24" aria-hidden="true">'
          + '<path d="M5 12.5l4.5 4.5L19 7.5" stroke-linecap="round" stroke-linejoin="round"/></svg></span>' : '')
        + '</button>';
    }).join('');
    if (hasAdd) {
      var ai = shown.length;
      cards += '<button type="button" class="qa-acc-fan-card qa-acc-fan-add" role="menuitem"'
        + ' data-acc-add="1" aria-label="添加账号"'
        + ' style="' + slot(ai) + '">'
        + '<span class="qa-acc-fan-ava is-text qa-acc-fan-plus">+</span>'
        + '<span class="qa-acc-fan-name">添加</span></button>';
    }
    fan.innerHTML = cards;
    if (fanOpen) positionFan();
    if (focusedId) {
      var target = null;
      var all = fan.querySelectorAll('[data-acc-id],[data-acc-add]');
      for (var k = 0; k < all.length; k += 1) {
        var el = all[k];
        var key = el.hasAttribute('data-acc-add') ? '__add__' : el.getAttribute('data-acc-id');
        if (key === focusedId) { target = el; break; }
      }
      if (target) {
        try { target.focus({ preventScroll: true }); } catch (_) { target.focus(); }
      }
    }
  }

  // 以头像为圆心向两侧散开：牌堆“长”在头像这块，且整叠不会探出窗口右缘。
  //   旧实现把第一张卡钉在头像左上、其余一律向右排，头像又在侧栏中间，
  //   于是整排探到窗口右边被截断（末卡只剩半张）、名字也挤成一条。
  //   现在按整叠宽度居中到头像中心，并夹进窗口可视区。
  function positionFan() {
    if (!fan || !avwrap) return;
    var rect = avwrap.getBoundingClientRect();
    var cards = fan.querySelectorAll('.qa-acc-fan-card');
    var step = 46, cardW = 64;
    var n = cards.length || 1;
    // 整叠横向跨度：首卡到末卡（含卡宽 + 名字外扩）。
    var span = (n - 1) * step + cardW;
    var cx = rect.left + rect.width / 2;
    var left = cx - span / 2;
    var margin = 8;
    var minLeft = margin;
    var maxLeft = window.innerWidth - span - margin;
    if (maxLeft < minLeft) maxLeft = minLeft;
    left = Math.max(minLeft, Math.min(left, maxLeft));
    // 卡片高度 = 头像 64 + 名字行 + 状态点余量。窗口矮或头像偏下时整叠
    // 会探出底边，这里同样夹进可视区（top 仍以头像位置为基准）。
    var cardH = 118;
    var top = Math.min(Math.max(margin, rect.top), Math.max(margin, window.innerHeight - cardH - margin));
    fan.style.left = Math.round(left) + 'px';
    fan.style.top = Math.round(top) + 'px';
  }

  function openFan() {
    if (fanOpen || accounts.length < 1) return;
    fanOpen = true;
    lastFocus = document.activeElement;
    ensureFan();
    renderFan();
    positionFan();
    // 首次打开时卡片是刚插入的 DOM，同帧加 .open 会被浏览器合并成
    // “已摊开”首帧，过渡动画看不到。强制一次布局，让收拢态成为起点。
    void fan.offsetWidth;
    fan.classList.add('open');
    avatar.setAttribute('aria-expanded', 'true');
    document.body.classList.add('qa-acc-fan-open');
    document.addEventListener('pointerdown', onDocPointerDown, true);
    document.addEventListener('keydown', onFanKeyDown, true);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    setTimeout(function () {
      if (!fanOpen || !fan) return;
      // 用户在这 60ms 内已经点/聚焦了某张牌，就别再把焦点抢回 active 卡。
      var active = document.activeElement;
      if (active && fan.contains(active)) return;
      var first = fan.querySelector('.qa-acc-fan-card.is-active') || fan.querySelector('.qa-acc-fan-card');
      if (first) {
        try { first.focus({ preventScroll: true }); } catch (_) { first.focus(); }
      }
    }, 60);
  }

  function closeFan(restoreFocus) {
    if (!fanOpen || !fan) return;
    fanOpen = false;
    fan.classList.remove('open');
    avatar.setAttribute('aria-expanded', 'false');
    document.body.classList.remove('qa-acc-fan-open');
    document.removeEventListener('pointerdown', onDocPointerDown, true);
    document.removeEventListener('keydown', onFanKeyDown, true);
    window.removeEventListener('resize', onViewportChange);
    window.removeEventListener('scroll', onViewportChange, true);
    // 焦点必须有落点：牌堆卡片收起（visibility:hidden）后，焦点若还停在卡上，
    // 浏览器会把它甩到 body，键盘蓝框就此消失。切号路径（restoreFocus=false）
    // 也要把头焦点交给头像，而不是留空——否则切过去再切回来都是无焦点状态。
    // lastFocus 可能是 body（点收拢态的叠层卡时它不可聚焦，指针会把焦点甩到
    // body）或已被重建掉的节点；这两种都不能当落点。
    var target = (restoreFocus === false) ? avatar
      : ((lastFocus && lastFocus.isConnected !== false
        && lastFocus !== document.body && lastFocus !== document.documentElement
        && (typeof lastFocus.getClientRects !== 'function' || lastFocus.getClientRects().length > 0)
        && typeof lastFocus.focus === 'function') ? lastFocus : avatar);
    if (target && typeof target.focus === 'function') {
      try { target.focus({ preventScroll: true }); } catch (_) {
        try { target.focus(); } catch (__) { /* ignore */ }
      }
    }
  }

  function onViewportChange() { if (fanOpen) closeFan(false); }

  function onDocPointerDown(event) {
    if (!fanOpen || !fan) return;
    if (fan.contains(event.target) || avwrap.contains(event.target)) return;
    closeFan();
  }

  function onFanKeyDown(event) {
    if (!fanOpen || !fan) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeFan();
      return;
    }
    // 左右方向键在牌堆里移动焦点（蓝框跟着走），Enter/Space 由 button 默认触发点击。
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      // 焦点已经不在牌堆里时（例如用户 Tab 到别处）不能再把焦点拽回卡片。
      if (!fan.contains(document.activeElement)) return;
      var cards = fan.querySelectorAll('.qa-acc-fan-card');
      if (!cards.length) return;
      var cur = -1;
      for (var i = 0; i < cards.length; i += 1) {
        if (cards[i] === document.activeElement) { cur = i; break; }
      }
      var next = event.key === 'ArrowRight' ? (cur + 1) : (cur - 1);
      if (next < 0) next = 0;
      if (next >= cards.length) next = cards.length - 1;
      event.preventDefault();
      try { cards[next].focus({ preventScroll: true }); } catch (_) { cards[next].focus(); }
    }
  }

  async function onFanClick(event) {
    var card = event.target.closest('[data-acc-id],[data-acc-add]');
    if (!card) return;
    // 先把焦点落到被点的这张牌上：鼠标点击时蓝框要跟着走，否则它还停在
    // 打开时自动聚焦的那张卡上，看起来“点了左边却停在右边”。
    try { card.focus({ preventScroll: true }); } catch (_) { try { card.focus(); } catch (__) { /* ignore */ } }
    if (card.hasAttribute('data-acc-add')) { addNewAccount(); return; }
    var id = card.getAttribute('data-acc-id');
    var account = null;
    for (var i = 0; i < accounts.length; i += 1) {
      if (accounts[i].id === id) { account = accounts[i]; break; }
    }
    if (!account) return;
    if (account.active) { closeFan(); return; }
    if (accountBusy(account)) {
      showAccountFailure('busy', false, '账号正在处理中，请稍后重试');
      return; // 保持牌堆打开，用户能看到过渡态
    }
    var quick = account.state === 'running' || account.state === 'online';
    closeFan(false);
    if (!quick && typeof window.qaToast === 'function') {
      window.qaToast((account.probeError ? '状态读取失败，正在尝试切换 ' : '正在启动 ')
        + account.name + '…', { tone: 'info', timeout: 2200 });
    }
    var switched = await requestAccountSwitch(id);
    if (!switched) await refresh(true);
  }

  async function addNewAccount() {
    if (addBusy || typeof bridge.addAccount !== 'function') return;
    if (!canAddMore()) return;
    if (typeof bridge.canAddAccount === 'function') {
      var canAdd = false;
      try { canAdd = normalizeCanAddResult(await bridge.canAddAccount()); } catch { canAdd = true; }
      backendCanAdd = canAdd;
      updateAddAvailability();
      if (!canAdd) {
        showAccountFailure('', false, '当前没有可用的账号位（可能已满或账号正在过渡），请稍后重试');
        return;
      }
    }
    addBusy = true;
    var addCard = fan && fan.querySelector('[data-acc-add]');
    if (addCard) addCard.classList.add('is-busy');
    try {
      var result = await bridge.addAccount();
      if (!result || !result.ok) {
        if (window.qaToast && result && result.reason === 'limit') {
          window.qaToast('账号位已满（含主账号最多 10 个）', { tone: 'warn', timeout: 2800 });
        } else {
          showAccountFailure(result && result.reason, result && result.corrupt, '添加账号失败，请重试');
        }
        return;
      }
      closeFan(false);
      if (typeof window.qaToast === 'function') {
        window.qaToast((result.reused ? '已启动 ' : '已添加 ') + (result.name || '新账号'),
          { tone: 'info', timeout: 2000 });
      }
      await requestAccountSwitch(result.id);
      await refresh(true);
    } catch (_) {
      showAccountFailure('', false, '添加账号失败，请重试');
    } finally {
      addBusy = false;
      var cardAgain = fan && fan.querySelector('[data-acc-add]');
      if (cardAgain) cardAgain.classList.remove('is-busy');
    }
  }

  // 窗口重新显示后，若焦点悬空（activeElement 是 body / null），补回头像。
  // 切号是 show/hide 另一个窗口，目标窗口的焦点是独立的；切回来时主窗口
  // 往往还停在“无焦点”状态，键盘用户会看不见蓝框、Tab 也没起点。
  function ensureFocusLands() {
    var active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement) return;
    try { avatar.focus({ preventScroll: true }); } catch (_) {
      try { avatar.focus(); } catch (__) { /* ignore */ }
    }
  }

  // ── 窗口被切到前台时的落位动画 ───────────────────────────────────────
  function playArrivalAnimation() {
    ensureFocusLands();
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true) return;
    pendingArrive = true;
    arriveReplays = 0;   // 新一次落位：重置补播额度（P3-18）
    clearTimeout(arriveTimer);
    arriveTimer = setTimeout(function () {
      if (pendingArrive) fireArrive();
    }, 1200);
    refresh(true).then(function () {
      if (pendingArrive) fireArrive();
    });
    var animate = window.qaAnimateOnce;
    if (typeof animate === 'function') {
      animate(
        avatar,
        [{ opacity: .35, transform: 'translateY(-6px) scale(.92)' }, { opacity: 1, transform: 'none' }],
        { duration: 360, easing: 'cubic-bezier(.22, 1.16, .36, 1)' },
        '__qaAccArrive'
      );
      var name = document.getElementById('ident-name');
      var sub = document.getElementById('ident-sub');
      if (name) animate(name, [{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }],
        { duration: 240, delay: 50, easing: 'cubic-bezier(.33, 1, .68, 1)' }, '__qaAccName');
      if (sub) animate(sub, [{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }],
        { duration: 240, delay: 90, easing: 'cubic-bezier(.33, 1, .68, 1)' }, '__qaAccSub');
    }
  }

  function playArrival() {
    var params;
    try { params = new URLSearchParams(location.search); } catch (_) { return; }
    if (!params.has('qa-account-switch')) return;
    params.delete('qa-account-switch');
    var query = params.toString();
    try {
      history.replaceState(null, '', location.pathname + (query ? '?' + query : '') + location.hash);
    } catch (_) { /* ignore */ }
    playArrivalAnimation();
  }

  // ── 刷新 ─────────────────────────────────────────────────────────────
  function refresh(force) {
    if (inflight) {
      if (!force) return inflight;
      // 动作刚结束时的轮询可能是在动作之前发出的旧请求。force 必须先让它落地，
      // 再发一条新请求；否则列表会显示旧状态最长 5 秒。
      // 2026-12-11（切号卡顿）：切号瞬间 onAccountShown / visibilitychange /
      // accounts:changed 三处会连发 force。各自排一条链 = 3 次串行 listAccounts
      // （每次对所有子账号探活，最坏各 1.5s），切号后要卡好几秒才稳定。
      // 同一在途窗口内共享一条等待链即可：三者要的都是"最新状态"，合并无害。
      if (!forceWait) {
        // 用 IIFE 保留"等旧请求落地后再发新请求"的原表达式形态（既有测试契约）
        forceWait = (function () { return inflight.then(function () { return refresh(true); }); })();
        var waited = forceWait;
        var clearWait = function () { if (forceWait === waited) forceWait = null; };
        waited.then(clearWait, clearWait);
      }
      return forceWait;
    }
    inflight = (async function () {
      try {
        var list = await bridge.listAccounts();
        if (Array.isArray(list) && list.length) {
          accountsLoad = 'ok';
          accounts = list;
          renderStack();
          if (fanOpen) renderFan();
          updateAccountManageList();
        } else if (Array.isArray(list)) {
          // 正常应有主账号；空列表只可能是主进程还没就绪。已有旧列表时保留，
          // 避免一次空响应把整页账号清空。
          accountsLoad = accounts.length ? 'ok' : 'empty';
          updateAccountManageList();
        }
      } catch (_) {
        // 账号列表失败不挡主界面；保持上一次渲染，但空表要如实说明并继续重试。
        accountsLoad = 'error';
        updateAccountManageList();
      } finally {
        inflight = null;
      }
      // 上限判断以主进程为准；失败时保留本地兜底，不挡列表刷新。
      await refreshCanAdd();
      await refreshRegistryStatus();
    })();
    return inflight;
  }

  // ── 事件绑定 ─────────────────────────────────────────────────────────
  function toggleFan(event) {
    if (event) event.stopPropagation();
    if (fanOpen) closeFan();
    else openFan();
  }
  avatar.addEventListener('click', toggleFan);
  stack.addEventListener('click', toggleFan);
  avatar.addEventListener('keydown', function (event) {
    if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
      event.preventDefault();
      toggleFan();
    }
  });
  badge.addEventListener('click', toggleFan);
  document.getElementById('avatar-refresh')?.addEventListener('click', function (event) {
    event.stopPropagation();
  });
  // 设置页「账号管理」的按钮是动态 innerHTML，统一用 document 委托，重建不丢监听。
  document.addEventListener('click', function (event) {
    onManageClick(event).catch(function () { /* 单个操作失败不冒到全局 */ });
  });
  // 「自启」复选框不是设置表单字段：拦住 input/change 冒泡，别触发设置页的通用保存。
  function stopAccountFieldBubble(event) {
    if (event.target && event.target.matches && event.target.matches('[data-acc-act="autostart"]')) {
      event.stopPropagation();
    }
  }
  document.addEventListener('input', stopAccountFieldBubble, true);
  document.addEventListener('change', stopAccountFieldBubble, true);

  if (typeof bridge.onAccountsChanged === 'function') {
    bridge.onAccountsChanged(function () {
      // 隐藏窗口先不拉：切回来时 visibilitychange / onAccountShown 会刷新，
      // 避免 10 个预加载窗口同时探测 worker。可见时 force 一次：动作后的广播
      // 不能被之前轮询的旧响应挡住。
      if (document.visibilityState === 'visible') refresh(true);
    });
  }
  if (typeof bridge.onOpenAccountSection === 'function') {
    bridge.onOpenAccountSection(openAccountSection);
  }
  if (typeof bridge.onAccountShown === 'function') {
    bridge.onAccountShown(function () { playArrivalAnimation(); });
  }
  playArrival();
  refresh();
  pollTimer = setInterval(function () {
    if (document.visibilityState === 'visible') refresh();
  }, 5000);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible') return;
    refresh(true);
    // 从别的账号窗口切回来时，焦点常悬空；补回头像，键盘蓝框才有落点。
    ensureFocusLands();
  });
  // 窗口重新获得系统焦点时也兜一次（切回本窗口常见焦点空档）。
  // ensureFocusLands 只在 activeElement 是 body 时动手，不会抢输入框的焦点。
  window.addEventListener('focus', ensureFocusLands);
  // B-2（2026-12-11）：令牌轮换后旧的 ?token= 头像会 401，头像端点又有
  // max-age=604800 强缓存。00-core 的 setConsoleAuthToken() 会广播本事件；
  // 这里清掉三个渲染签名并强制重建，让 accountAvatar() 用新 token + _tv 重拼 URL。
  window.addEventListener('qa-console-token-changed', function () {
    stackSig = '';
    fanSig = '';
    manageSig = '';
    try { renderStack(); } catch (_) { /* DOM 未就绪时忽略 */ }
    if (fanOpen) { try { renderFan(); } catch (_) { /* 同上 */ } }
    // 设置页账号管理列表里的头像也是 accountAvatar() 一次性拼进 innerHTML 的。
    try { window.qaRenderAccountsSection?.(); } catch (_) { /* 同上 */ }
  });
  window.addEventListener('beforeunload', function () {
    if (pollTimer) clearInterval(pollTimer);
    if (arriveTimer) clearTimeout(arriveTimer);
    if (layerTimer) clearTimeout(layerTimer);
  });
})();
