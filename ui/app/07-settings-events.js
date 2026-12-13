// 〔设置事件绑定〕——M9 拆分第 8 段
'use strict';
// ── 设置页渲染守卫 ─────────────────────────────────────────────────────
// 自动保存期间（表单读取 + 保存请求在途），任何代码路径想整页重渲染设置表单
// 都会被拦下并记为"待重绘"（真正的拦截在 renderSettings 开头）。原因：
// 重渲染 = 用 state.config（上一次保存的旧值）重建整个表单 DOM ——
// 用户正在输入的未保存内容会被直接吹掉，看起来就是"设置存不上 / 改了又弹回去"。
// 拦下后等保存完成再补一次重绘，那时 state.config 已是最新值，不会丢内容。
const settingsGuard = { pending: 0, needRerender: false };

function beginSettingsGuard() { settingsGuard.pending++; }
function endSettingsGuard() {
  settingsGuard.pending = Math.max(0, settingsGuard.pending - 1);
  if (settingsGuard.pending === 0 && settingsGuard.needRerender) {
    settingsGuard.needRerender = false;
    renderSettings();
  }
}

// ── 自动保存的互斥状态（2026-11-16 P1 修复）─────────────────────────────
// 原先这三个是 bindSettingsEvents 的局部闭包变量，而切分区会 renderSettings
// → 重建表单 + 新闭包：旧 POST 在途时新闭包 saving=false 又放行一条 POST，
// 两次响应交错写回 state.config，后到的旧响应覆盖新改动。提到模块级后
// 所有分区共用同一把锁、同一个防抖定时器、同一份失败计数。
let saveTimer = null;
let saving = false;
// 在途保存期间又有改动要立刻落盘（flushSave）→ 记为"补存"，等当前 POST 结束
// 马上再存一次。⚠️ 不能降级成 600ms 防抖：切分区/重建 DOM 后旧值已无处可读。
let saveQueued = false;
// 2026-11-25 修（P1）：数据重置成功后，前端 state.config 还是重置前的旧对象；
//   若此时任何路径再触发保存，会把旧配置写回刚清空的 data 目录。重置成功即置位，
//   本进程内彻底停止自动保存，直到用户重启。
let resetInProgress = false;
/** 是否还有"必须等它落地才能重建表单"的补存在排队（06 的切分区判断用）。
 *  账号页的 accountsConn 链不经过 saveConfig/doSave，必须单独纳入：
 *  pending 定时器、已排队 patch、正在 POST 的链，任何一段都算“还在保存”。 */
function settingsSavePending() {
  if (saving && saveQueued) return true;
  return accountsConnBusyNow();
}
// 连续自动保存失败计数（2026-10-17 N4）：成功清零，失败递增。
// 用于"每连续失败 3 次弹一次提示"的节流，避免后端挂掉时弹窗轰炸。
let saveFailures = 0;
// 2026-12-06（同类无限弹窗）：仅靠"每 3 次"节流仍不够 —— 自动保存每 3 秒重试，
// 连续失败 9 秒就会再弹一个模态框，用户不点掉就会一层层叠起来。这里保证
// **一次连续失败只弹一次**；保存成功后复位，下次真出问题还能再提醒。
let saveFailureAlerted = false;
// 2026-12-06（重复触发专项）：自动保存失败后原来固定每 3 秒重试一次，后端长时间
// 不可用时会变成 20 次/分钟的请求风暴。改为指数退避（3s→6s→…→60s 封顶）；
// 用户再次改设置会走正常防抖（600ms），不必等退避。
let saveRetryDelay = 3000;
// 2026-12-06（P2）：设置页整页重绘时保留"用户真正改过但尚未落盘"的字段。
// 旧实现只恢复当前焦点字段；loadSettings 慢路径重绘时，其它防抖中的输入会被
// 用旧 state.config 清空，随后保存把旧值写回。键是 CSS 选择器（优先 id）。
const settingsDirtyFields = new Map();
try { window.__qaSettingsDirty = settingsDirtyFields; } catch { /* ignore */ }
function settingsFieldSelector(el) {
  if (!el || !el.id) return '';
  try { return `#${CSS.escape(el.id)}`; } catch { return `#${String(el.id).replace(/[^\w-]/g, '\\$&')}`; }
}
function rememberSettingsDirty(el) {
  if (!el || !el.id) return;
  if (typeof el.matches === 'function'
      && el.matches('input[type=search], input[type=file], [readonly], [disabled]')) return;
  const sel = settingsFieldSelector(el);
  if (!sel) return;
  const isCheck = el.type === 'checkbox' || el.type === 'radio';
  settingsDirtyFields.set(sel, isCheck
    ? { checked: el.checked === true }
    : { value: el.value });
}
// 409 / 其它窗口更新：设置页没有在保存时，直接重拉并重绘当前表单；
// 正在保存时交给 doSave 的 conflict 分支处理，避免两个 loadSettings 抢渲染。
try {
  window.addEventListener('qa-config-server-update', () => {
    if (state.tab !== 'settings' || saving || settingsGuard.pending > 0) return;
    settingsDirtyFields.clear();
    window.__qaSettingsFreshRender = true;
    try { loadSettings().catch(() => {}); } catch { /* 设置模块未就绪 */ }
  });
} catch { /* ignore */ }

// 一键更新轮询的可取消状态（2026-11-16 P2 修复；同样必须是模块级——
// 轮询进行中若发生 renderSettings，闭包会重建，取消标志必须跨闭包存活）。
let qaUpdateCancel = false;
let qaUpdateWake = null;

// ── 离开设置页前的"挂起保存"清单 ───────────────────────────────────────
// bindSettingsEvents 每次重渲染都重建闭包，外部（switchTab）拿不到最新的
// flushSave —— 用模块级数组中转：渲染时登记、切页时逐个调用、
// 重渲染前清掉同表单的旧登记（表单 DOM 已换，旧 flush 引用的闭包失效）。
let settingsFlushHandlers = [];

/** 切走设置页前调用：把防抖窗口内还没落盘的改动立即保存。
 *  ⚠️ 这里只负责"发起"：flushSave 是同步的、不返回 Promise，真正的异步失败处理
 *  在 doSave 里（页头红字「保存失败，正在重试…」+ 3 秒后自动重试 + 连续 3 次
 *  弹一次提示）。此前这里另算了一个 failed 计数并 qaAlert —— 但 flushSave 永远
 *  不会同步抛错，那个分支是死代码（2026-11-20 清理）。同步抛错（渲染层异常）
 *  仍然兜住，避免一个表单的 bug 让其它表单的 flush 被跳过。 */
function flushSettingsSaves() {
  // 账号页连接表单不在 saveConfig 的收集范围内（见 07 顶部 accountsConn*
  // 注释），切分区/切页签时也要把它挂起的防抖改动一起发出去。地址框可能
  // 还聚焦着（没有 change），先读一次 DOM 兜底。
  // ⚠️ 账号页不能继续跑通用 settingsFlushHandlers → doSave：saveConfig 在
  //    sec==='accounts' 返回空 patch 的 {ok:true}，doSave 会清 dirty、闪「已保存」、
  //    推进 formRev —— 这就是“flush 假保存”的来源。账号页只走独立链。
  const accountsSection = (() => {
    try { return state.settingsSection === 'accounts'; }
    catch { return false; }
  })();
  try { accountsConnCaptureDom(); } catch (e) { console.error('账号连接设置采集失败:', e); }
  try { accountsConnFlushNow(); } catch (e) { console.error('账号连接设置刷新失败:', e); }
  if (accountsSection) return;
  for (const fn of settingsFlushHandlers) {
    try { fn(); } catch (e) { console.error('离开设置页前保存失败:', e); }
  }
}

// ── 设置搜索面板「点外面收起」（2026-10-23 萌新化 P4）──────────────────
// 挂在**模块顶层**（脚本加载时执行一次）而不是 bindSettingsEvents 里 ——
// 后者每次重渲染都会跑，绑在 document 上会无限累积。每次点击时现找 DOM，
// 面板不存在（搜索框未渲染的分区/页面）时天然空转，无泄漏。
document.addEventListener('click', (e) => {
  const panel = document.getElementById('set-search-panel');
  if (!panel || panel.hidden) return;
  if (panel.contains(e.target) || (e.target && e.target.id === 'set-search-input')) return;
  panel.hidden = true;
});

/* ── 自动保存状态字（2026-10-20）──────────────────────────────────────────
   设置页是**静默自动保存**：改完没有任何反馈，用户只能靠"下次进来值还在"推断
   存没存上 —— 后端抖动时这正是"设置自己变回去了"的体感来源之一。
   这里在页头右侧（#set-save-state，见 06-settings-render.js）写一个极轻的状态字，
   不弹框，2.4s 后淡出。重渲染会把它清空 —— 可接受，状态本来就是瞬时的。 */
let saveStateTimer = null;
function flashSaveState(text, kind = 'ok') {
  const el = $('#set-save-state');
  if (!el) return;
  el.textContent = text;
  el.className = `set-save-state is-${kind}`;
  if (saveStateTimer) clearTimeout(saveStateTimer);
  saveStateTimer = setTimeout(() => {
    saveStateTimer = null;
    const cur = $('#set-save-state');
    if (cur) { cur.textContent = ''; cur.className = 'set-save-state'; }
  }, 2400);
}

/* ── 账号页「连接 QQ」自动保存（2026-12-11）─────────────────────────────
   账号分区是 settingsSection='accounts'；saveConfig() 的协议段只覆盖
   desktop / onebot / app（08-modals.js），账号页不在其中 —— 直接复用通用
   自动保存会读出一个空 patch、页头却闪「✓ 已保存」，配置根本没写盘。
   这里给账号页一条独立的串行保存链：地址失焦保存（切分区/关窗前再兜底读一次），
   令牌失焦才存；显式「保存并重连」/「清除令牌」先 flush 这条链，保证旧地址的
   在途保存不会在 apply 之后才写回、把刚重连的地址又盖回旧值。 */
let accountsConnTimer = null;
let accountsConnPending = null;
let accountsConnChain = Promise.resolve();
let accountsConnSeq = 0;
// 已排队/正在 POST 的 patch 数。settingsSavePending 必须把它算进去，否则
// 06 的切分区逻辑会在账号连接保存仍在外面的情况下重建表单。
let accountsConnBusy = 0;

function accountsConnClearTimer() {
  if (accountsConnTimer) {
    clearTimeout(accountsConnTimer);
    accountsConnTimer = null;
  }
}

/** 账号页还有没落地的连接改动（防抖定时器、排队 patch、正在 POST）。 */
function accountsConnBusyNow() {
  return accountsConnBusy > 0 || accountsConnPending != null || accountsConnTimer != null;
}

/**
 * 本页表单是否已落后于服务端：设置页渲染后另一个标签页写过配置。
 * 通用 doSave 用同一组 rev 判断（serverRev > formRev && serverRev > localRev）。
 * 账号自动保存不走 doSave，必须自己挡住旧 DOM，否则会把别的标签页刚写的
 * 协议地址静默盖回去，而且不会触发 409。
 */
function accountsConnFormStale() {
  try {
    const formRev = Number(window.__settingsFormRev) || 0;
    if (!formRev) return false;
    const serverRev = Number(state.configRev) || 0;
    const localRev = Number(state.configLocalRev) || 0;
    return serverRev > formRev && serverRev > localRev;
  } catch { return false; }
}

function accountsConnDropDirty() {
  for (const sel of ['#cfg-wsurl', '#cfg-httpurl', '#cfg-obtoken', '#cfg-obhttoken']) {
    try { settingsDirtyFields.delete(sel); } catch { /* ignore */ }
  }
}

/** 账号页保存/apply/clear 成功后，把这次写入记成本页写入：
 *  否则 /api/protocol/apply 推进的 configRev 会被下一次 doSave 误判成远端冲突。
 *  没有未保存字段时同时把表单基线推平，避免“切区回来就提示配置已更新”。 */
function accountsConnMarkLocalConfigWrite() {
  try {
    const rev = Number(state.configRev) || 0;
    if (!rev) return;
    state.configLocalRev = Math.max(Number(state.configLocalRev) || 0, rev);
    if (!settingsDirtyFields.size) window.__settingsFormRev = rev;
  } catch { /* ignore */ }
}

function accountsConnAfterSettle() {
  if (accountsConnBusyNow()) return;
  if (saving) return;
  if (typeof runDeferredSettingsSwitch === 'function') {
    try { runDeferredSettingsSwitch(); } catch (e) { console.error('账号连接保存后切分区失败:', e); }
  }
}

/** 地址自动保存只收完整可用的前缀；半截 "ws://" 不能落盘把下次启动搞坏。 */
function accountsConnValidUrl(key, value) {
  const v = String(value || '').trim();
  if (!v) return false;
  return key === 'wsUrl' ? /^wss?:\/\/\S+$/i.test(v) : /^https?:\/\/\S+$/i.test(v);
}

function accountsConnClearDirty(patch) {
  if (!patch) return;
  for (const [sel, saved] of [
    ['#cfg-wsurl', patch.wsUrl],
    ['#cfg-httpurl', patch.httpUrl],
    ['#cfg-obtoken', patch.accessToken],
    ['#cfg-obhttoken', patch.httpAccessToken]
  ]) {
    if (saved == null) continue;
    const meta = settingsDirtyFields.get(sel);
    if (meta && String(meta.value ?? '').trim() === String(saved).trim()) settingsDirtyFields.delete(sel);
  }
  // 令牌保存成功后回落成“已保存，留空不修改”：否则输入框仍留着明文/圆点，
  // 用户手动清空后 placeholder 还写着“没设令牌就留空”，会误以为令牌丢了。
  for (const [sel, saved] of [
    ['#cfg-obtoken', patch.accessToken],
    ['#cfg-obhttoken', patch.httpAccessToken]
  ]) {
    if (saved == null) continue;
    const input = document.querySelector(sel);
    if (!input || document.activeElement === input) continue;
    if (cleanSecretValue(input.value) !== String(saved)) continue;
    input.value = '';
    input.placeholder = '已保存，留空不修改';
    delete input.dataset.revealedValue;
    delete input.dataset.clearedByUser;
  }
}

/** 保存失败时把这次的值重新登记为脏字段：切分区时的通用空 patch 保存
 *  可能在失败响应之前清空 settingsDirtyFields，否则用户刚改的地址就悄悄回滚。
 *  令牌不在这里恢复 —— 失败后留在输入框里即可，不把明文写回脏字段表。 */
function accountsConnRestoreDirty(patch) {
  if (!patch) return;
  for (const [sel, saved] of [
    ['#cfg-wsurl', patch.wsUrl],
    ['#cfg-httpurl', patch.httpUrl]
  ]) {
    if (saved == null) continue;
    const el = document.getElementById(sel);
    const value = el && typeof el.value === 'string' ? el.value : saved;
    settingsDirtyFields.set(sel, { value });
  }
}

/** 只采集“本页确实编辑过”的连接字段。不再按 DOM≠state.config 判断：
 *  服务端 SSE 更新 state.config 后 DOM 仍是旧值，按差异采集会把旧 DOM 当成
 *  用户改动回写。令牌只有 dirty 且不在焦点里时才采集（半截输入不落盘）。 */
function accountsConnCollectDom({ allowTokens = false } = {}) {
  if (!document.getElementById('settings-accounts')) return null;
  if (accountsConnFormStale()) return null;
  const patch = {};
  let cur = {};
  try { cur = state.config?.protocol || {}; } catch { cur = {}; }
  const dirtyText = (sel) => {
    const meta = settingsDirtyFields.get(sel);
    return meta && typeof meta.value === 'string' ? meta.value : null;
  };
  const wsV = dirtyText('#cfg-wsurl');
  if (wsV != null && accountsConnValidUrl('wsUrl', wsV) && wsV.trim() !== String(cur.wsUrl || '').trim()) {
    patch.wsUrl = wsV.trim();
  }
  const httpV = dirtyText('#cfg-httpurl');
  if (httpV != null && accountsConnValidUrl('httpUrl', httpV) && httpV.trim() !== String(cur.httpUrl || '').trim()) {
    patch.httpUrl = httpV.trim();
  }
  if (allowTokens) {
    for (const [sel, key] of [['#cfg-obtoken', 'accessToken'], ['#cfg-obhttoken', 'httpAccessToken']]) {
      if (dirtyText(sel) == null) continue;
      const input = document.getElementById(sel);
      // 焦点还在令牌框里时不读：用户可能正输一半，明确策略是“失焦/非输入中才存”。
      if (!input || document.activeElement === input) continue;
      const v = cleanSecretValue(input.value);
      if (v && v !== '******') patch[key] = v;
    }
  }
  return Object.keys(patch).length ? patch : null;
}

async function accountsConnSave(patch) {
  if (accountsConnFormStale()) {
    // 另一标签页已经写过配置：本页 DOM 不可信，丢弃账号页脏值并重载最新配置。
    // 与通用 doSave 的冲突语义一致，不能拿旧 DOM 静默覆盖对方。
    accountsConnDropDirty();
    flashSaveState('账号连接设置已在其它窗口更新，已载入最新值，请重试', 'err');
    if (typeof loadSettings === 'function' && state.tab === 'settings') {
      try { loadSettings().catch(() => {}); } catch { /* ignore */ }
    }
    return;
  }
  try {
    const r = await api('/api/config', {
      method: 'POST',
      body: JSON.stringify({ protocol: patch }),
      timeoutMs: 15000,
      keepalive: true
    });
    // 只合并 protocol：整份 state.config 换成响应会把并发的其它设置改动冲掉。
    const savedProto = (r && r.config && r.config.protocol) || {};
    const nextProto = {
      ...(state.config?.protocol || {}),
      ...(patch.wsUrl ? { wsUrl: patch.wsUrl } : {}),
      ...(patch.httpUrl ? { httpUrl: patch.httpUrl } : {}),
      ...savedProto
    };
    if (patch.accessToken) nextProto.hasAccessToken = true;
    if (patch.httpAccessToken) nextProto.hasHttpAccessToken = true;
    state.config = state.config || {};
    state.config.protocol = nextProto;
    if (r && r.saved === false) {
      // 内存已生效、磁盘没写成（磁盘满/被占用）。api() 已弹过详细提示，
      // 这里不能再闪「✓ 已保存」，同时保留脏字段供用户重试。
      flashSaveState('连接设置已生效，但没写入磁盘，请重试', 'err');
      return;
    }
    accountsConnClearDirty(patch);
    accountsConnMarkLocalConfigWrite();
    flashSaveState('✓ 连接设置已保存', 'ok');
  } catch (e) {
    // 保存失败：把值重新登记为脏字段，避免切分区时的空 patch 保存清掉它。
    // 409 冲突例外：另一个标签页已经写了新值，保留本地旧输入会让用户反复覆盖，
    // 与通用 doSave 的冲突语义一致 —— 以服务端最新值为准。
    if (!(e && e.conflict)) accountsConnRestoreDirty(patch);
    // 409 已由 api() 统一提示；这里只把非冲突错误落到页头 + 轻提示。
    if (!(e && e.conflict)) {
      flashSaveState('连接设置保存失败，请点「保存并重连」重试', 'err');
      if (typeof window.qaToast === 'function') {
        window.qaToast(`连接设置保存失败：${e?.message || e}`, { tone: 'warn', timeout: 3200 });
      }
    }
  }
}

/** 立刻发出挂起的改动，并返回整条保存链（调用方 await 它即可保证顺序）。 */
function accountsConnFlushNow() {
  accountsConnClearTimer();
  const patch = accountsConnPending;
  accountsConnPending = null;
  if (patch && Object.keys(patch).length) {
    accountsConnBusy += 1;
    accountsConnChain = accountsConnChain.then(async () => {
      try { await accountsConnSave(patch); }
      finally {
        accountsConnBusy = Math.max(0, accountsConnBusy - 1);
        accountsConnAfterSettle();
      }
    }).catch(() => { /* 单次保存异常不能断掉后续队列 */ });
  }
  return accountsConnChain;
}

function accountsConnQueue(patch, delay = 600) {
  if (!patch || !Object.keys(patch).length) return;
  accountsConnPending = Object.assign({}, accountsConnPending || {}, patch);
  const seq = ++accountsConnSeq;
  accountsConnClearTimer();
  accountsConnTimer = setTimeout(() => {
    accountsConnTimer = null;
    if (seq !== accountsConnSeq) return;
    accountsConnFlushNow();
  }, Math.max(0, Number(delay) || 0));
}

/** 失焦保存之外的最后兜底：切分区时把仍聚焦在地址框里的值也带上。
 *  只采集 dirty 字段；令牌只在已离开焦点（collect 内检查）时采集。 */
function accountsConnCaptureDom() {
  const patch = accountsConnCollectDom({ allowTokens: true });
  if (patch) accountsConnQueue(patch, 0);
}

/** 关窗/刷新：不再把这次发送排进可能被卸载打断的链，而是合并当前 dirty 地址
 *  （以及已离开焦点的令牌）直接 keepalive 发一次。链里已有的请求本身也是
 *  keepalive，页面卸载后仍会尽量完成。 */
function accountsConnSendUnloadBeacon() {
  if (accountsConnFormStale()) return;
  const patch = Object.assign({}, accountsConnPending || {}, accountsConnCollectDom({ allowTokens: true }) || {});
  if (!Object.keys(patch).length) return;
  try {
    const headers = {
      'content-type': 'application/json',
      'x-console-token': (typeof CONSOLE_AUTH_TOKEN !== 'undefined' && CONSOLE_AUTH_TOKEN)
        || (typeof CONSOLE_MARKER !== 'undefined' ? CONSOLE_MARKER : '')
    };
    const rev = Number(state.configRev);
    if (state.configRev != null && Number.isFinite(rev) && rev > 0) headers['x-config-rev'] = String(rev);
    fetch('/api/config', {
      method: 'POST',
      headers,
      body: JSON.stringify({ protocol: patch }),
      keepalive: true
    }).catch(() => {});
  } catch { /* 页面已在卸载：尽力而为 */ }
}

// 关窗/刷新前把挂起的账号连接改动发出去（keepalive 让请求活过卸载）。
try {
  window.addEventListener('beforeunload', () => {
    accountsConnSendUnloadBeacon();
  });
} catch { /* ignore */ }

/* ── 外观个性化（R40）────────────────────────────────────────────────────
   色板/取色器/滑块/背景图按钮的绑定与即时应用。
   ⚠️ 这些控件都在 #settings-form 里，改动会触发既有的一次防抖自动保存；
      这里只负责"立刻看到效果"和需要原生能力的两件事（选图、清图）。
      选图走 Electron 桥（原生对话框 + 复制到数据目录），浏览器里打开时按钮会提示不可用。 */
function bindUiCustomEvents() {
  const ui = () => (state.config?.ui || {});

  // 读取页面上当前所有个性化控件的值，合成一份 ui 片段（live 预览 + 保存共用口径）
  const readUi = () => ({
    accent: ($('#cfg-accent-hex')?.value || '').trim(),
    bgColor: ($('#cfg-bgcolor-hex')?.value || '').trim(),
    frameAlpha: Math.min(100, Math.max(0, Number($('#cfg-framealpha')?.value ?? 100))),
    bgImage: String(ui().bgImage || ''),
    bgFit: $('#cfg-bgfit')?.value || 'cover',
    bgDim: Number($('#cfg-bgdim')?.value ?? 0),
    winOpacity: Number($('#cfg-winopacity')?.value ?? 100)
  });

  // 让页面上的输入框与内存里的 ui 保持同一份真值（保存前先把 state.config.ui 同步，
  // saveConfig 的 app 分支就是这样读的，避免"预览变了但保存的还是旧值"）
  const syncToState = () => {
    if (!state.config) return;
    state.config.ui = { ...(state.config.ui || {}), ...readUi() };
  };

  const apply = (opts) => {
    const patch = readUi();
    // ⚠️（2026-10-10 r86 修 P1）拖动滑条的 `input` 阶段传 { live: true }：
    //    applyUiCustom 里的 setOpacity 是**跨进程 IPC**，挂在 input 上等于
    //    拖动时每帧打一次 IPC（60fps → 60 次/秒）。CSS 变量在 live 阶段照样
    //    即时更新（视觉反馈不丢），只把 IPC 推迟到 change（松手）那一次。
    applyUiCustom(patch, opts);
    syncToState();
  };

  // 色板（强调色 / 底色）
  const wireSwatches = (boxSel, attr, hexInputSel, colorInputSel, key) => {
    const box = $(boxSel);
    if (!box) return;
    const mark = (val) => {
      box.querySelectorAll('.swatch').forEach((el) => {
        const v = el.getAttribute(attr) ?? '';
        el.classList.toggle('on', String(v).toLowerCase() === String(val || '').toLowerCase());
      });
    };
    box.querySelectorAll('.swatch').forEach((el) => {
      const pick = () => {
        const v = el.getAttribute(attr) ?? '';
        const hexEl = $(hexInputSel);
        if (hexEl) {
          hexEl.value = v;
          /* ⚠️ 2026-10-20 修「换了主题色/底色，重启又变回去」：
             色板是 <div class="swatch">，点击不产生 input/change —— 而设置页的
             自动保存（#settings-form 上的 input/change 委托，07:398/405）只认这两个
             事件。旧代码只改了 hex 输入框的值和 CSS 变量，**保存从未发起**：
             要么用户之后又碰了别的控件（顺带被 saveConfig 读走），要么切页/关窗时
             被 flushSave 兜底 —— 所以表现为"有时候能存、有时候不能"。
             这里主动派发一次 input（bubbles 让它走到 #settings-form 的委托上），
             hex → 色板联动本身幂等，不会循环（赋 cEl.value 不派发事件）。 */
          hexEl.dispatchEvent(new Event('input', { bubbles: true }));
        }
        const cEl = $(colorInputSel);
        if (cEl && isHexColor(v)) cEl.value = v;
        mark(v);
        apply();
      };
      el.addEventListener('click', pick);
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); }
      });
    });
    return mark;
  };
  const markAccent = wireSwatches('#accent-swatches', 'data-accent', '#cfg-accent-hex', '#cfg-accent', 'accent');
  const markBg = wireSwatches('#bg-swatches', 'data-bg', '#cfg-bgcolor-hex', '#cfg-bgcolor', 'bgColor');

  // 取色器 / 手填 hex：两边互相同步
  const wireColorPair = (colorSel, hexSel, markFn) => {
    const cEl = $(colorSel);
    const hEl = $(hexSel);
    if (cEl) cEl.addEventListener('input', () => {
      if (hEl) hEl.value = cEl.value;
      if (markFn) markFn(cEl.value);
      apply();
    });
    if (hEl) hEl.addEventListener('input', () => {
      const v = hEl.value.trim();
      if (isHexColor(v) && cEl) cEl.value = v;
      if (markFn) markFn(v);
      apply();
    });
  };
  wireColorPair('#cfg-accent', '#cfg-accent-hex', markAccent);
  wireColorPair('#cfg-bgcolor', '#cfg-bgcolor-hex', markBg);

  // 滑块：拖动时同步显示数字 + 即时应用
  // ⚠️（2026-10-10 r86 修 P1）拖动中的 `input` 走 apply({ live: true }) ——
  //    只更新 CSS 变量做即时预览，跳过 setOpacity 这类**跨进程 IPC**；
  //    松手（change）时再落一次完整应用，把窗口透明度真正推给主进程。
  //    否则拖动 60fps = 每秒 60 次 IPC。
  const wireRange = (sel, labelSel) => {
    const el = $(sel);
    if (!el) return;
    el.addEventListener('input', () => {
      const lab = $(labelSel);
      if (lab) lab.textContent = el.value;
      apply({ live: true });
    });
    // 松手才把「重操作」落一次（change 在键盘操作时也会触发）
    el.addEventListener('change', () => {
      const lab = $(labelSel);
      if (lab) lab.textContent = el.value;
      apply();
    });
  };
  wireRange('#cfg-framealpha', '#framealpha-val');
  wireRange('#cfg-bgdim', '#bgdim-val');
  wireRange('#cfg-winopacity', '#winopacity-val');

  // ── 桌面悬浮小窗（2026-10-20）：勾上总开关才解灰下面的选项组 ──
  // 只切样式不动数据（保存仍走 #settings-form 的通用防抖自动保存，
  // 这条 change 照旧冒泡上去触发它）。
  $('#cfg-widget-enabled')?.addEventListener('change', () => {
    const opts = $('#cfg-widget-opts');
    if (!opts) return;
    const on = !!$('#cfg-widget-enabled')?.checked;
    opts.style.opacity = on ? '' : '.45';
    opts.style.pointerEvents = on ? '' : 'none';
  });

  // ── 控制台令牌（P1，2026-11-16）──────────────────────────────────────
  // 2026-11-18：默认打码，给一个「显示」开关（截图外发时不会把钥匙带出去）。
  $('#cfg-console-token-show')?.addEventListener('click', () => {
    const input = $('#cfg-console-token');
    const btn = $('#cfg-console-token-show');
    if (!input || !btn) return;
    const masked = input.type === 'password';
    input.type = masked ? 'text' : 'password';
    btn.textContent = masked ? '隐藏' : '显示';
  });

  $('#cfg-console-token-copy')?.addEventListener('click', async () => {
    const input = $('#cfg-console-token');
    // 输入框是 password 只是"看起来打码"，value 仍是真实令牌
    const value = input?.value || '';
    if (!value) return;
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(value);
      else {
        input.select();
        document.execCommand('copy');
      }
      qaAlert('已复制到剪贴板。注意别发到群里或截图外发 —— 拿到它就能操作你的控制台。');
    } catch (e) {
      qaAlert(`复制失败：${e?.message || e}\n可以点「显示」后手动选中复制。`);
    }
  });

  $('#cfg-console-token-rotate')?.addEventListener('click', async () => {
    const btn = $('#cfg-console-token-rotate');
    const ok = await qaConfirm({
      title: '换一把新的钥匙？',
      message: '换完之后旧令牌立刻失效。\n如果你有脚本 / 别的程序正在用旧令牌调接口，需要把它们改成新令牌。\n平时不需要点这个。',
      confirmText: '换一把',
      cancelText: '算了'
    });
    if (!ok) return;
    // 2026-12-12（P2-8）：原来换成「生成中…」→ 按钮从「换一把」3 字变 4 字，
    // 同一行的「显示 / 复制」被推着横跳。改走 01-base.css:759 的加载态契约：
    // 原文案 + spinner，宽度不变。
    qaBtnBusy(btn, true);
    try {
      const r = await api('/api/console-token/regenerate', { method: 'POST' });
      const token = String(r?.token || '');
      if (!token) throw new Error('后端没有返回新令牌');
      const input = $('#cfg-console-token');
      if (input) input.value = token;
      state.config = state.config || {};
      state.config.server = { ...(state.config.server || {}), token };
      // 轮换后本标签页后续 fetch / SSE 都必须带新令牌；只改输入框和 state 不够
      // （CONSOLE_AUTH_TOKEN 是 00-core 的模块级绑定，?token= 早已从地址栏抹掉）。
      setConsoleAuthToken(token);
      // A-6（2026-12-11）修：saved:false / warning 意味着"内存已生效、磁盘没写成"。
      // 旧实现无条件报"旧钥匙已作废、已写入文件"，重启后旧令牌复活就是安全语义错误。
      // 注意 api() 已先弹 8 秒红色 toast，这里再用模态框把后果讲清楚。
      const persistFailed = r?.saved === false || !!r?.warning;
      if (persistFailed) {
        const why = r?.warning ? `\n\n后端原文：${String(r.warning)}` : '';
        qaAlert('⚠️ 换钥匙只完成了一半：新令牌仅本进程生效，持久化失败。\n'
          + '重启后旧令牌可能复活，<数据目录>/console-token 文件可能没有写入。\n'
          + '请检查磁盘空间 / 文件占用后重试，并确认上方新令牌已写进配置。' + why);
      } else {
        // persisted.tokenFile 是后端可选字段：明确 false 时只报"配置已写入"，
        // 不夸口 token 文件；老后端没这个字段时沿用 saved:true 的既有口径。
        const fileWritten = r?.persisted && typeof r.persisted === 'object'
          ? r.persisted.tokenFile !== false
          : true;
        qaAlert(fileWritten
          ? '换好了，新令牌已写入配置与 <数据目录>/console-token，并显示在上方（点「显示」可查看）。'
          : '换好了，新令牌已写入配置、本进程已生效；但 console-token 文件未确认写入，重启后请复核。');
      }
    } catch (e) {
      qaAlert(`换钥匙失败：${e?.message || e}`);
    } finally {
      qaBtnBusy(btn, false);
    }
  });

  /* ── 背景不透明度滑条：拖动时即时落盘 + 即时同步小窗（R140）────────────────
     旧行为：input 只改旁边的数字，真正的保存走 #settings-form 的 600ms 防抖
     全量 POST → 主进程 1 秒轮询才发现 → 小窗再等 2.5 秒状态轮询（还带 3 秒
     去重）。最坏约 4.6 秒：用户拖一下松手，卡片要过好几秒才变色 ——
     这正是"滑条不丝滑"的体感来源（滑条本身跟不上卡片的变化）。

     新行为：input 直接发一份**只含 opacity 的局部 patch**。updateConfig 是
     deepMerge，不会动 config.widget 的其它字段；主进程 300ms 内通过 IPC 主动
     推给小窗，小窗收到就重拉配置改卡片 alpha。到松手时 #settings-form 的
     change 委托照旧 flushSave() 全量落盘（同一个值，不冲突）——
     所以"离开页签 / 关页面"的落盘口径完全没变。

     ⚠️ 节流而不是每个 input 都发：input 在拖动中每帧都触发，100ms 内的
        连续输入只保留最后一次位置。每次都是同步写盘（updateConfig 里
        writeFileSync + rename），不节流会把磁盘和配置写入打满。
     ⚠️ 失败只复位 lastSent 让下一轮重试，**不弹提示**：全量保存有自己的
        重试链路，这里打断拖动提示反而更吵。 */
  const opaRange = $('#cfg-widget-opacity');
  if (opaRange) {
    const opaLabel = $('#cfg-widget-opacity-val');
    let opaLastSent = -1;
    let opaTimer = null;
    const sendOpa = async () => {
      const v = Number(opaRange.value);
      if (!Number.isFinite(v) || v === opaLastSent) return;
      opaLastSent = v;
      if (opaLabel) opaLabel.textContent = `${v}%`;
      // 乐观更新内存：若在请求在途时发生重渲染，滑条不会被弹回旧值
      // （renderSettings 用 state.config.widget.opacity 重建控件）
      state.config = state.config || {};
      state.config.widget = { ...(state.config.widget || {}), opacity: v };
      try {
        await api('/api/config', { method: 'POST', body: JSON.stringify({ widget: { opacity: v } }) });
      } catch {
        opaLastSent = -1;   // 这一跳没成：让下一次输入/全量保存带上它重试
      }
    };
    opaRange.addEventListener('input', () => {
      if (opaLabel) opaLabel.textContent = `${opaRange.value}%`;   // 数字先动，不等网络
      if (opaTimer) clearTimeout(opaTimer);
      // 2026-10-20（审查 P3）：110ms → 250ms。每次发送都是一次整份 config 落盘
      // （updateConfig 内部 writeFileSync + rename），拖 10 秒约 90 次全量写太重，
      // 磁盘慢时还会和 #settings-form 的全量保存抢队列。250ms 仍在"拖一下就变色"
      // 的手感区间内（主进程 300ms 轮询 + 小窗推送是这条路的下限）。
      opaTimer = setTimeout(() => { opaTimer = null; sendOpa(); }, 250);
    });
    // 松手立即把最后位置发出去，不等节流尾巴（final change 之后没有后续输入了）
    opaRange.addEventListener('change', () => {
      if (opaTimer) { clearTimeout(opaTimer); opaTimer = null; }
      sendOpa();
    });
  }

  /* ── 界面背景：两层背景的互斥开关（2026-10-23 晚合入）────────────────────
     背景事实，改这里之前先读：
       · 本地图片  config.ui.bgImage → #app-bg 的 background-image
       · 小红车壁纸 localStorage['wp-console-bg'] → html[data-wp='on'] + #wp-bg-video/#wp-bg-img
     而 01-base.css 里有一条 `html[data-wp='on'] #app-bg { display: none }` ——
     **壁纸一启用，本地图就被整层隐藏**。两者不是叠加，是后者顶掉前者。

     这正是把壁纸页收回设置的直接原因：拆在两个入口时，用户在设置里选完图
     什么都看不到、也没有任何提示，只会以为按钮坏了。下面三段的目标统一为
     「让当前生效的是哪一层，用户看得见、也改得动」：
       ① refreshBgStatus   状态行 + 恢复按钮的显隐，任何切换后立刻重算
       ② 选本地图          自动撤壁纸（否则选完不可见），撤之前先备份原壁纸
       ③ 关壁纸 / 恢复壁纸  成对的后悔药，避免"壁纸没了还得在几百张里重找"
  */
  const BG_PREV_KEY = 'wp-console-bg-prev';
  // 三个函数都来自 14-wallpaper.js，它排在 07 之后 defer（全局 function 声明）。
  // 运行时（绑定事件、点按钮）一定已就位；加守卫只为兜"纯核心部署把壁纸模块摘掉"。
  const wpReady = () => typeof wpCfgLoad === 'function' && typeof wpCfgSave === 'function';

  // 撤掉壁纸：只清 localStorage 里的选择，不动 config。
  // 14 那边的 wpRenderBackground 看到"没有 id"就会摘掉 html[data-wp]，
  // #app-bg 随即从 display:none 里恢复 —— 本地图才可能被看见。
  const wpPause = () => {
    if (!wpReady()) return false;
    const cfg = wpCfgLoad();
    if (!cfg || !cfg.id) return false;
    try { localStorage.setItem(BG_PREV_KEY, JSON.stringify(cfg)); } catch { /* 存储满/被禁：放弃备份，功能照走 */ }
    wpCfgSave(null);                                    // 同时同步给后端（多窗口/机器人技能）
    if (typeof wpRenderBackground === 'function') wpRenderBackground();
    return true;
  };

  const refreshBgStatus = () => {
    // 壁纸模块不在就别碰这行 —— 06 渲染时用内联 IIFE 算好了一份，
    // 这里覆盖成"无"反而是错的（会把真实的本地图状态抹掉）。
    if (typeof wpCfgLoad !== 'function') return;
    const el = $('#cfg-bgstatus');
    const wp = wpCfgLoad();
    const wpOn = !!(wp && wp.id);
    const local = String(state.config?.ui?.bgImage || '').trim();
    // bg-we- 前缀是"旧版插件自动抓的小红车缩略图"，不是用户手选的图；
    // 口径与 00-core.js 的 applyUiCustom 保持一致（那里用 autoThumb 判定让它给壁纸让位）。
    const autoThumb = local.startsWith('bg-we-');
    if (el) {
      if (wpOn) el.innerHTML = `<b style="color:var(--accent)">当前生效：Wallpaper Engine 壁纸</b>（${esc(wp.title || wp.id)}）${local ? '　·　本地图片已被隐藏' : ''}`;
      else if (local && !autoThumb) el.innerHTML = `<b style="color:var(--accent)">当前生效：本地图片</b>（${esc(local)}）`;
      else if (local) el.innerHTML = `<b style="color:var(--accent)">当前生效：自动缩略图</b>（${esc(local)}，壁纸模块的降级兜底）`;
      else el.textContent = '当前生效：无 —— 只有界面底色。两层背景都没有启用。';
    }
    const cur = $('#cfg-wp-current');
    if (cur) cur.textContent = wpOn ? `当前壁纸：${wp.title || wp.id}` : '当前没有启用壁纸。';
    // 恢复按钮：只在"有备份 + 当前确实没壁纸"时露出来，否则是一枚点了没反应的按钮
    const restore = $('#cfg-wp-restore');
    if (restore) {
      let hasPrev = false;
      try { hasPrev = !!JSON.parse(localStorage.getItem(BG_PREV_KEY) || ''); } catch { hasPrev = false; }
      restore.hidden = !(hasPrev && !wpOn);
    }
  };
  refreshBgStatus();
  // 壁纸库是弹窗（14-wallpaper.js 的 wpOpenLibrary）：关掉时那边要把设置页这行
  // 状态同步一次，但它够不着这个局部函数 —— 挂到 window 上留一条明路。
  // 不挂的话，在弹窗里换了壁纸、关掉一看，状态行和「当前壁纸」还是进来之前那句。
  try { window.refreshBgStatus = refreshBgStatus; } catch { /* ignore */ }

  // 打开壁纸库：弹出壁纸库弹窗（浮在设置页之上），不再整页跳转。
  // 理由见 14-wallpaper.js 的 wpOpenLibrary 注释：这里的每一次点选都是即时生效的，
  // 选完就该回到原来的位置，而不是"切页 → 选 → 再切回设置"。
  // 弹窗壳（08-modals.js）万一没加载，wpOpenLibrary 内部会退回整页。
  $('#cfg-open-wallpaper')?.addEventListener('click', () => {
    if (typeof wpOpenLibrary === 'function') wpOpenLibrary();
    else if (typeof switchTab === 'function') switchTab('wallpaper');
    else location.hash = '#wallpaper';   // 极端兜底：至少把地址指过去
  });

  // 关闭壁纸：清选择 + 摘 data-wp，#app-bg 立刻回来
  $('#cfg-wp-off')?.addEventListener('click', () => {
    const hint = $('#cfg-bg-hint');
    if (!wpReady()) { if (hint) hint.textContent = '壁纸模块未加载，无法操作。'; return; }
    const cfg = wpCfgLoad();
    if (!cfg || !cfg.id) { refreshBgStatus(); return; }
    try { localStorage.setItem(BG_PREV_KEY, JSON.stringify(cfg)); } catch { /* 备份失败不影响关闭 */ }
    wpCfgSave(null);
    if (typeof wpRenderBackground === 'function') wpRenderBackground();
    refreshBgStatus();
    if (hint) hint.textContent = '已关闭壁纸。想反悔点「↩ 恢复上次的壁纸」。';
  });

  // 恢复上次的壁纸（上面两处自动/手动撤下时都会留备份）
  $('#cfg-wp-restore')?.addEventListener('click', () => {
    const hint = $('#cfg-bg-hint');
    if (!wpReady()) return;
    let cfg = null;
    try { cfg = JSON.parse(localStorage.getItem(BG_PREV_KEY) || ''); } catch { cfg = null; }
    if (!cfg || !cfg.id) { refreshBgStatus(); return; }
    wpCfgSave(cfg);
    if (typeof wpRenderBackground === 'function') wpRenderBackground();
    refreshBgStatus();
    if (hint) hint.textContent = `已恢复壁纸：${cfg.title || cfg.id}。本地图片又被隐藏了（两层互斥）。`;
  });

  // 背景图填充方式
  $('#cfg-bgfit')?.addEventListener('change', () => apply());

  // 选择背景图（走 Electron 原生对话框；没有桥时给出明确提示，不静默失败）
  $('#cfg-bg-pick')?.addEventListener('click', async () => {
    const hint = $('#cfg-bg-hint');
    if (!window.qqaDesktop || typeof window.qqaDesktop.pickBgImage !== 'function') {
      if (hint) hint.textContent = '当前不是桌面端（或外壳版本较旧），无法选择本地图片。';
      return;
    }
    try {
      const r = await window.qqaDesktop.pickBgImage();
      if (!r?.ok) return;                       // 用户取消了，什么都不做
      // 保存：背景图不进防抖队列（它是"选完就定"的一次性动作，即时落盘更可预期）
      state.config = state.config || {};
      state.config.ui = { ...(state.config.ui || {}), bgImage: r.name, bgFit: $('#cfg-bgfit')?.value || 'cover' };
      await api('/api/config', { method: 'POST', body: JSON.stringify({ ui: state.config.ui }) });
      // 2026-12-13（T1）：配置保存成功后才清理旧图；保存失败时旧图仍是当前配置。
      try { await window.qqaDesktop.pruneBgImages?.(r.name); } catch { /* 清理失败只留旧文件 */ }
      applyUiCustom(state.config.ui);
      const clearBtn = $('#cfg-bg-clear');
      if (clearBtn) clearBtn.disabled = false;   // 有图可清了（R50）
      // 壁纸开着时本地图会被整层隐藏（style.css: html[data-wp='on'] #app-bg{display:none}），
      // 所以选完图顺手把壁纸撤下来 —— 否则"选了图却什么都没变"，用户只会以为按钮坏了。
      // 原选择已备份到 wp-console-bg-prev，页面会露出「↩ 恢复上次的壁纸」。
      const paused = wpPause();
      refreshBgStatus();
      if (hint) hint.textContent = `已设置：${r.name}（图片已复制到数据目录）。想看到它，把「底色不透明度」调低一点。`
        + (paused ? ' 已同时撤下 Wallpaper Engine 壁纸（点「↩ 恢复上次的壁纸」可撤回）。' : '');
    } catch (e) {
      if (hint) hint.textContent = `选择背景图失败：${e.message || e}`;
    }
  });

  // 清除背景图
  $('#cfg-bg-clear')?.addEventListener('click', async () => {
    const hint = $('#cfg-bg-hint');
    try {
      state.config = state.config || {};
      state.config.ui = { ...(state.config.ui || {}), bgImage: '' };
      // 2026-12-13（T1）：先保存配置，成功后再删文件；保存失败时旧图仍可用。
      await api('/api/config', { method: 'POST', body: JSON.stringify({ ui: state.config.ui }) });
      if (window.qqaDesktop && typeof window.qqaDesktop.clearBgImage === 'function') {
        try { await window.qqaDesktop.clearBgImage(); } catch { /* 文件残留不影响配置 */ }
      }
      applyUiCustom(state.config.ui);
      const clearBtn = $('#cfg-bg-clear');
      if (clearBtn) { clearBtn.disabled = true; clearBtn.title = '还没有设置背景图'; }   // 没图可清了（R50）
      if (hint) hint.textContent = '已清除背景图。';
      refreshBgStatus();   // 状态行要跟着变：清图后可能退化成"只有界面底色"
    } catch (e) {
      if (hint) hint.textContent = `清除失败：${e.message || e}`;
    }
  });

  // 外观恢复默认：清掉所有个性化字段并立即落盘 + 重渲染（让控件回到默认位）
  $('#cfg-uicustom-reset')?.addEventListener('click', async () => {
    const hint = $('#cfg-uicustom-hint');
    // P2：恢复默认外观会清空全部个性化（含背景图）且不可撤销 → danger 确认
    if (!await qaConfirm({
      danger: true,
      confirmText: '恢复默认',
      message: '确定恢复默认外观？\n将清空你设置的所有个性化内容，包括强调色、界面底色、背景图、边框透明度等，且无法用「撤销」找回。'
    })) return;
    try {
      state.config = state.config || {};
      state.config.ui = {
        ...(state.config.ui || {}),
        accent: '', bgColor: '', frameAlpha: 100, bgImage: '', bgFit: 'cover', bgDim: 0, winOpacity: 100
      };
      // 2026-12-13（T1）：先落配置，成功后再删背景图文件；保存失败时旧图仍可用。
      await api('/api/config', { method: 'POST', body: JSON.stringify({ ui: state.config.ui }) });
      if (window.qqaDesktop && typeof window.qqaDesktop.clearBgImage === 'function') {
        try { await window.qqaDesktop.clearBgImage(); } catch { /* 文件残留不影响配置 */ }
      }
      applyUiCustom(state.config.ui);
      renderSettings();
      if (hint) hint.textContent = '已恢复默认外观。';
    } catch (e) {
      if (hint) hint.textContent = `恢复失败：${e.message || e}`;
    }
  });
}

function bindSettingsEvents(c) {
  // 设置页顶部全局提示：知道了 ↔ 展开（选择记在 localStorage，见 06 的 setPageHeadHtml）
  const hintClose = $('#set-hint-close');
  if (hintClose) hintClose.addEventListener('click', () => {
    try { localStorage.setItem('qa.settingsHintClosed', '1'); } catch { /* 隐私模式忽略 */ }
    renderSettings();
  });
  const hintOpen = $('#set-hint-open');
  if (hintOpen) hintOpen.addEventListener('click', () => {
    try { localStorage.removeItem('qa.settingsHintClosed'); } catch { /* 忽略 */ }
    renderSettings();
  });
  /* ── 即时保存：任何设置项变动 → 防抖 600ms 自动保存 ──
     变动反馈由「↩ 撤销本次设置」按钮承担（见 showUndoBtn）。
     原先还有一条"流动的浅黄色渐变带"（.dirty-glow）作为变动提示，已废弃：
     它是 rgba(255,213,79,.10~.22) 的半透明渐变 + background-position 无限动画，
     在透明分层窗口上会被逐帧 alpha 混合成一条黄色残影（用户反馈的"黄色的一坨"）。
     style.css 里 .dirty-glow 样式已置空，这里也不再收集 dirtyEls。
     ⚠️ 保存互斥状态（saveTimer / saving / saveFailures）在文件顶部模块作用域，
        不要在这里重建 —— 切分区时旧 POST 还在途，新闭包必须是同一把锁。 */
  // 撤销快照：进入本设置区块时拍一份配置；有改动后显示「撤销」按钮，
  // 点击 = 整份配置回滚到快照（设置是即时生效的，回滚与改动之间发生的一切不负责）。
  const sectionSnapshot = structuredClone(state.config || {});
  // 2026-11-25 修（P1）：撤销快照里的 server.token 是"进入设置页时"的旧令牌。
  //   用户在本页轮换令牌后再点撤销，整份 POST 会把旧令牌写回 —— 已作废的旧令牌
  //   重新有效、新令牌失效（浏览器模式还会自锁 401）。凭据类字段一律不参与撤销。
  try {
    if (sectionSnapshot.server && typeof sectionSnapshot.server === 'object') {
      delete sectionSnapshot.server.token;
      delete sectionSnapshot.server.accessToken;
      delete sectionSnapshot.server.httpAccessToken;
    }
  } catch { /* ignore */ }
  let undoBtn = null;

  function markDirty(el) {
    rememberSettingsDirty(el);
    showUndoBtn();
    // 密码/密钥框不参与 input 防抖：输入过程中可能是半截 Key/令牌，等
    // blur 的 change 事件再整值保存（见 06 的 data-secret）。
    if (el?.dataset?.secret === '1') return;
    scheduleSave();
  }

  function showUndoBtn() {
    if (undoBtn || !$('#settings-form')) return;
    undoBtn = document.createElement('button');
    undoBtn.className = 'btn btn-small settings-undo-btn';
    undoBtn.textContent = '↩ 撤销本次设置';
    undoBtn.title = '把本区块的设置整体还原到你进入时的状态。\n注意：设置是即时生效的，改动到撤销之间机器人可能已按新设置运行过，这部分不回滚。';
    undoBtn.addEventListener('click', async () => {
      // 2026-11-25 修（P1）：撤销走的是直接 POST，不经过 doSave/flushSave；
      //   必须同样受 resetInProgress 限制，否则重置成功后点撤销会把旧快照写回。
      if (resetInProgress) { qaAlert('数据已重置，请重启应用后再修改设置'); return; }
      // ⚠️（2026-10-10 r86 修 P2）撤销会丢弃本区块改动 → danger:true
      if (!await qaConfirm({
        danger: true,
        confirmText: '撤销',
        message: '确定撤销本次设置？\n将把整个配置还原到你进入本设置区块之前的状态。\n（改动期间的运行行为不会被追回）'
      })) return;
      try {
        // 整份快照写回（后端 updateConfig 深合并；快照含全部字段，等价整体覆盖）。
        // ⚠️ 不带 keepalive：fetch keepalive 有 64KB body 上限，整份配置快照
        // （含 providers/价格表/技能设置）很容易超 —— 超限时 fetch 直接以
        // "Failed to fetch" 拒绝，这就是"撤销设置偶发报错"的根源（2026-09-19 修）。
        // keepalive 只该用于页面卸载兜底（小 patch），撤销是普通点击场景。
        const r = await api('/api/config', { method: 'POST', body: JSON.stringify(sectionSnapshot) });
        if (r && r.config) state.config = r.config;
        renderSettings();
      } catch (e) {
        qaAlert(`撤销失败：${e.message}`);
      }
    });
    const form = $('#settings-form');
    // 放在整页表单**最底下**（prepend 会顶在标题上方，把第一行设置项挤下去；
    // 有改动时视线应该在内容末尾收尾，而不是被顶上的按钮打断阅读）
    if (form) form.appendChild(undoBtn);
  }

  function scheduleSave(delay = 600) {
    if (resetInProgress) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { saveTimer = null; doSave(); }, delay);
  }

  async function doSave() {
    if (resetInProgress) return;
    if (saving) { scheduleSave(); return; }
    saving = true;
    // 2026-12-06（P1）：另一个标签页/远端事件先改了配置时，本页 DOM 已过期。
    // 先重拉并清空脏字段，丢弃本次旧 DOM 的保存，避免把别人的改动覆盖回去。
    const formRev = Number(window.__settingsFormRev) || 0;
    const serverRev = Number(state.configRev) || 0;
    // 本页其它入口（侧栏快捷开关 / 清除密钥 / 人设等）也会推进 configRev。
    // 那些不是“别的标签页改的”，不能因此把当前表单判成过期并清空脏字段。
    const localRev = Number(state.configLocalRev) || 0;
    const bypass = typeof settingsSwitchBypass !== 'undefined' && settingsSwitchBypass;
    if (!bypass && formRev && serverRev > formRev && serverRev > localRev) {
      saving = false;
      saveQueued = false;
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
      settingsDirtyFields.clear();
      window.__qaSettingsFreshRender = true;
      try { await loadSettings(); } catch { /* 拉不到就保留当前视图 */ }
      try { flashSaveState('配置已在其他窗口更新，已载入最新值，请重试', 'err'); } catch { /* ignore */ }
      return;
    }
    let failed = false;
    // 渲染守卫：从"开始收集表单"到"state.config 更新完成"期间不允许整页重渲染。
    // saveConfig 会先逐字段读 DOM、再 POST 并用响应覆盖 state.config ——
    // 中途任何重渲染（SSE 事件 / 轮询回调）都会吹掉用户正在输入的值。
    beginSettingsGuard();
    try {
      const data = await saveConfig({ quiet: true });
      // ⚠️ 2026-11-22 修（P2）：saved:false = 后端只改内存、没写进磁盘
      //   （磁盘满/被占用，或启动时读不到原配置）。旧代码照样闪「✓ 已保存」，
      //   重启后设置全丢 —— 必须按失败处理并重试。
      if (data && data.saved === false) {
        failed = true;
        saveFailures++;
        console.warn('[settings] 配置未写入磁盘：', data.warning);
        try { flashSaveState('改动未写入磁盘，正在重试…', 'err'); } catch { /* 反馈失败不影响重试 */ }
        if (saveFailures % 3 === 0 && !saveFailureAlerted) {
          saveFailureAlerted = true;
          qaAlert(`设置已生效但连续 ${saveFailures} 次没能写入磁盘。\n${data.warning || ''}\n重启应用后这些改动会丢失，请检查磁盘空间/权限或杀毒软件占用。`);
        }
        scheduleSave(saveRetryDelay);
        saveRetryDelay = Math.min(60000, saveRetryDelay * 2);
        return;
      }
      saveFailures = 0;
      saveFailureAlerted = false;
      saveRetryDelay = 3000;
      // 本次表单值已经完整落盘：脏字段快照可以清掉，DOM 与新 rev 对齐。
      settingsDirtyFields.clear();
      window.__settingsFormRev = Number(state.configRev) || 0;
      // 静默保存的唯一反馈：页头右侧一个会自己淡出的「已保存」。
      try {
        const t = new Date();
        flashSaveState(`✓ 已保存 ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`, 'ok');
      } catch { /* 反馈失败不影响保存本身 */ }
      refreshStatus();
      startListPoller();
      // 刷新间隔可能刚被改过：重建状态轮询，让新间隔立刻生效
      startStatusPoller();
    } catch (e) {
      failed = true;
      console.error('自动保存失败:', e);
      // 2026-12-04（多标签页 P1）：409 不是"后端抖动"，自动重试会拿本标签页的
      // 旧表单覆盖另一个标签页刚保存的值。api() 已把最新配置灌回 state.config，
      // 这里只提示并停手，等用户确认后手动再改。
      if (e?.conflict) {
        saveQueued = false;
        if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
        settingsDirtyFields.clear();
        window.__qaSettingsFreshRender = true;
        try { await loadSettings(); } catch { /* 用 api() 灌回的最新配置兜底 */ }
        try { flashSaveState('配置已在另一个标签页被修改，已载入最新值，请确认后重试', 'err'); } catch { /* 反馈失败不影响停手 */ }
        return;
      }
      if (e?.code === 'CONFIG_WRITE_FROZEN') {
        saveQueued = false;
        if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
        try { flashSaveState('数据已重置，本窗口设置已冻结；请重启应用', 'err'); } catch { /* ignore */ }
        return;
      }
      // ⚠️（2026-10-17 N4）自动保存失败**不能只写 console**。这正是
      //    "关掉的功能重启后又自己打开"的根源之一：UI 显示的是内存态，
      //    落盘失败时磁盘还是旧值，重启后从磁盘重读 —— 看起来就是
      //    "设置自己变回去了"，而用户全程毫无感知。
      //    策略：3 秒后自动重试（后端抖动自愈）；每连续失败 3 次
      //    弹一次窗（节流，避免后端宕机时弹窗轰炸）。后端恢复后
      //    重试成功即清零，永不到达弹窗分支。
      saveFailures++;
      try { flashSaveState('保存失败，正在重试…', 'err'); } catch { /* 反馈失败不影响重试 */ }
      if (saveFailures % 3 === 0 && !saveFailureAlerted) {
        saveFailureAlerted = true;
        qaAlert(`设置自动保存已连续失败 ${saveFailures} 次（后端可能未响应）。\n界面显示的改动可能并未生效 —— 请检查程序状态，稍后在设置页重新确认。`);
      }
      scheduleSave(saveRetryDelay);
      saveRetryDelay = Math.min(60000, saveRetryDelay * 2);
    } finally {
      saving = false;
      // ⚠️ 顺序（2026-11-20 修 P0）：先把排队的补存发出去 —— saveConfig 在第一个
      //    await 之前就同步读完了表单；随后 endSettingsGuard() 或切分区都可能
      //    重建 DOM，必须在它们之前把旧分区的值抓走。
      // 2026-11-25 修（P1）：本次 finally 是否发出了补存。发出后必须由补存自己的
      // 结果决定是否兑现分区切换 —— 外层 Save A 的 failed=false 不代表补存成功。
      let issuedFollowup = false;
      if (saveQueued) {
        saveQueued = false;
        // 补存在同步阶段已经把最新值读走了；600ms 的防抖定时器是同一份改动，
        // 不清掉就会再 POST 一次（两次落盘、两次「已保存」）。
        if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
        issuedFollowup = true;
        doSave();   // 补存自己的 finally 会按它的 failed 兑现/取消切换
      }
      endSettingsGuard();
      // ⚠️ 2026-11-20 复审（P1）：保存失败时不能兑现被推迟的分区切换 ——
      //    否则 3 秒后的重试会按新分区读 DOM，旧分区的最后一下输入永久丢失，
      //    重试成功还会把「保存失败」翻成「✓ 已保存」。等下一次保存成功再切。
      // 2026-11-25 补：发了补存时这里也不能切（切了补存失败重试就读不到旧 DOM），
      //    交给补存的 finally 按它自己的结果处理。
      if (!failed && !issuedFollowup && typeof runDeferredSettingsSwitch === 'function') {
        try { runDeferredSettingsSwitch(); } catch (e) { console.error('切分区失败:', e); }
      } else if (failed && typeof cancelDeferredSwitchTimer === 'function') {
        // 失败期间别让 2.5s 兜底强行切走（重试还在排队，切了就读不到旧 DOM）
        // 同时丢弃“用户想切到哪个分区”的意图：重试成功后不能自己跳到那个早已
        // 忘记的分区（用户会在几秒后看到设置页自己乱跳）。
        try { cancelDeferredSwitchTimer(); } catch { /* 忽略 */ }
        try { deferredSettingsSection = null; } catch { /* 忽略 */ }
        // 2026-11-23 修（P2）：点击时已把侧栏高亮/指示条移到目标分区，但真正
        //   的切换被取消了。不重绘侧栏的话高亮会停在“从未切过去”的分区，右栏
        //   却仍是原分区 —— 用户以为已经切过去了。
        try { if (typeof renderSettingsSidebar === 'function') renderSettingsSidebar(); } catch { /* 忽略 */ }
      }
    }
  }

  // 立即保存（清掉防抖定时器，当场发起）。
  // 两个触发点：
  //   1. change 事件（复选框勾选/下拉框切换/日期时间选择）——这类操作语义上
  //      已经"完成"，没有继续输入的后续，等 600ms 毫无意义，还留出
  //      "改完立刻切页签 → 定时器随 DOM 一起销毁 → 改动丢失"的窗口。
  //   2. 切走设置页前（switchTab flush）—— 同上，是离开前的最后一刻。
  // 定时器回调里先清引用：doSave 里若正在保存会再次 scheduleSave()，
  // 旧引用不清掉会让"已取消的定时器"看起来还活着。
  function flushSave() {
    if (resetInProgress) return;
    const force = arguments[0] === true;
    // 有没有"还没发出去"的防抖改动 —— 只有它才需要在途保存结束后补存一次。
    // 纯 change（勾选/下拉）会先 markDirty→scheduleSave 再 flush，所以也算。
    const hadPending = !!saveTimer;
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (saving) {
      // ⚠️ 2026-11-20 修（P0）：在途保存期间不允许把"立即落盘"降级成 600ms 防抖。
      //    旧实现 scheduleSave() 之后调用方可能马上重建表单（切分区），等定时器
      //    到点时读到的已经是新分区的 DOM —— 旧分区最后几下输入静默丢失。
      //    现在记为补存：当前 POST 一结束就立刻再存一次（读的还是旧 DOM）。
      if (hadPending) saveQueued = true;
      else if (force) saveQueued = true;   // 密钥 change 不经过 input 防抖
      return;
    }
    doSave();
  }

  // 表单变动监听（设置页所有输入都会经过这里）。
  // input（打字/拖滑条）保持 600ms 防抖聚批；change（勾选/选择完成）立即保存 ——
  // change 之后再没有"同一字段的后续输入"，防抖只会增加丢失窗口。
  //
  // ⚠️ 防重复绑定：#settings-form 是静态元素（只换 innerHTML），renderSettings
  //    每次都会调 bindSettingsEvents。曾经每次都在 form 上 addEventListener +
  //    向 window 挂 beforeunload —— N 次重渲染后每敲一个字触发 N 次保存
  //    （N 个并发 POST），关页时 N 次 keepalive 请求可能撞配额。
  //    这里仿照 attachScrollLoader 的做法：监听器只挂一次，闭包引用存在
  //    元素属性上，重渲染时只更新引用。
  // 2026-10-23：数字输入框「聚焦时滚轮改值」的经典误触 —— 鼠标停在 number 框上
  // 滚页面，值被悄悄 ±1 并随后自动保存，用户完全无感知。只在**聚焦**时拦截，
  // 未聚焦的滚动照常滚页面。全局只装一次。
  if (!window.__numWheelGuard) {
    window.__numWheelGuard = true;
    document.addEventListener('wheel', (e) => {
      const t = e.target;
      if (t && t.matches && t.matches('input[type=number]') && document.activeElement === t) {
        e.preventDefault();
      }
    }, { passive: false });
  }
  // 2026-10-23：全局防连点。同一按钮 400ms 内的第二次点击直接吞掉。
  // 背景：多个弹窗的保存/添加按钮没有 disabled 防护，连点会并发两次请求 ——
  // 配置类补丁幂等无妨，但「添加提供商 / 添加搜索服务」这类创建型端点可能落两条重复记录。
  // 用捕获阶段统一拦截，比逐处改 6 个弹窗可靠；项目里没有依赖双击的交互。
  // ⚠️ 2026-11-16 审查修复（问题7）：**这段实现已搬到 11-init.js 的启动期常驻安装** ——
  //    它原先只在这里装，而 bindSettingsEvents() 只有 renderSettings() 才调，
  //    用户从自检 / 连接页直接开「添加提供商」弹窗时守卫根本不存在。
  //    此处不再重复安装（那里的 window.__clickGuard 标记已经置真）。
  //    创建型按钮本身也补了 disabled + aria-busy（见 08-modals.js 的 #pa-confirm），
  //    不依赖时间窗。
  const form = $('#settings-form');
  if (form && !form.__settingsBound) {
    form.__settingsBound = {
      markDirty: (el) => markDirty(el),
      flushSave: (force = false) => flushSave(force)
    };
    form.addEventListener('input', (e) => form.__settingsBound.markDirty(e.target), { passive: true });
    // ⚠️（2026-10-17 N5）change（勾选/下拉切换）**立即落盘**，不走 600ms 防抖。
    //    flushSave 的注释（触发点 1）一直声称 change 会立即保存，实现却只调了
    //    markDirty —— 实际仍是 600ms 防抖。这个窗口正是"关完开关马上退出 /
    //    强制退出 → 改动没落盘 → 重启后开关'自己变回去'"的成因（工具开关
    //    的勾选全走这里）。input（打字/拖滑条）保持防抖聚批不变。
    //    markDirty 里的 scheduleSave 会先被 flushSave 清掉，不会重复保存。
    form.addEventListener('change', (e) => {
      const isSecret = e.target?.dataset?.secret === '1';
      form.__settingsBound.markDirty(e.target);
      // 密钥框没有 input 防抖，change 必须显式排队；否则在途保存会吞掉新 Key。
      form.__settingsBound.flushSave(isSecret);
    }, { passive: true });
    // 页面关闭/刷新兜底：防抖窗口内直接关页面前，先把挂起的保存发出去。
    // fetch keepalive 让请求在页面卸载后仍能完成（sendBeacon 带不了
    // 自定义头，这里用同款 api() 的 POST + keepalive 更简单可靠）。
    // 只挂一次：N 个闭包各带一个定时器，关页时并发 POST 反而丢数据。
    window.addEventListener('beforeunload', () => {
      // 账号页有自己的 accountsConn keepalive 兜底；不能再让通用 flush 在
      // sec==='accounts' 时跑空 patch doSave（会清 dirty / 假报已保存）。
      try {
        if (state.settingsSection === 'accounts') return;
      } catch { /* ignore */ }
      if (form.__settingsBound) form.__settingsBound.flushSave();
    });
  } else if (form) {
    // 已绑定过：只刷新引用，指向本次渲染的新闭包
    form.__settingsBound.markDirty = (el) => markDirty(el);
    form.__settingsBound.flushSave = (force = false) => flushSave(force);
  }

  // 暴露给页签切换等外部路径：离开设置页前把挂起的改动落盘。
  // ⚠️ 必须挂在模块级状态上（bindSettingsEvents 每次重渲染都重建闭包），
  //    switchTab 永远能找到"当前这一份"的 flush。
  //    #settings-form 是静态元素（从不被替换），旧登记的去重条件曾用
  //    attachedForm 比较 —— 永远不相等，每次重渲染 push 一个新闭包，
  //    数组无限增长。改成"清空只留当前一份"：重渲染后旧闭包的
  //    saveTimer 引用已失效，留着只会有害。
  settingsFlushHandlers = [];
  const flush = () => flushSave();
  settingsFlushHandlers.push(flush);

  // ── Skill 开关 ──
  // 与工具开关的关键区别：Skill 开关**立即生效并落盘**，不走"未保存更改"流程。
  // 原因：Skill 的启停要跑生命周期回调（activate/deactivate），
  // 如果只是改本地 state 等用户点保存，就会出现"界面显示已开、后端还没开"的中间态；
  // 而且用户随手关掉一个 Skill 后忘了保存，会以为已经生效 —— 正是要消灭的割裂。
  // 2026-11-28 删（审查 P3）：整段死代码已移除 —— 选择器 `.skill-toggle` 与真实
  // 类名（`.skill-toggle-row` / `[data-skill-toggle]`）不符，从未命中过（2026-10-23
  // 停用、仅作历史参考）。真实绑定在 06-settings-render.js。

  // ── 工具分类块：按块绑定 + 局部刷新 ──────────────────────────────────
  // 分类总开关 / 折叠展开**只重建自己这一个 .tool-category 块**
  // （refreshToolCategory），不再整页 renderSettings() —— 整页 innerHTML
  // 重建在这里的表现就是肉眼可见的整页闪烁（2026-09-20 用户反馈），还会
  // 白白重绑全页事件。块内渲染与整页渲染同源（buildToolCategoryHTML，
  // 见 06-settings-render.js）。
  function refreshToolCategory(cat) {
    // 分类名由 third-party registerTool 提供，直接拼属性选择器会在含引号 /
    // 反斜杠时抛 SyntaxError，让「工具开关」点下去毫无反应（R13 二刷 P2）。
    const escCat = (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
      ? CSS.escape(cat) : String(cat).replace(/["\\]/g, '\\$&');
    const el = document.querySelector(`.tool-category[data-category="${escCat}"]`);
    // 找不到块（已切走设置页等）→ 兜底走整页渲染
    if (!el) { renderSettings(); return; }
    const tpl = document.createElement('template');
    tpl.innerHTML = buildToolCategoryHTML(cat).trim();
    const fresh = tpl.content.firstElementChild;
    if (!fresh) { el.remove(); return; }
    el.replaceWith(fresh);
    bindToolCategoryEvents(fresh);
  }

  function bindToolCategoryEvents(block) {
    const cat = block.dataset.category;

    // 单个工具开关
    block.querySelectorAll('.tool-checkbox').forEach((cb) => {
      cb.addEventListener('change', () => {
        const toolId = cb.dataset.toolId;
        state.config.tools = state.config.tools || {};
        // send_to 的勾选 = 「跨会话发送」开关本身（收编进消息发送分类）
        if (cb.dataset.crossChat) {
          state.config.tools.crossChatSend = cb.checked;
        } else {
          state.config.tools.overrides = state.config.tools.overrides || {};
          state.config.tools.overrides[toolId] = cb.checked;
        }
        const card = cb.closest('.tool-card');
        if (card) {
          card.classList.toggle('enabled', cb.checked);
          card.classList.toggle('disabled', !cb.checked);
          const box = card.querySelector('.tool-checkbox-box');
          if (box) box.textContent = cb.checked ? '✓' : '✗';
        }
        // 实时更新提示词预览
        updatePromptPreview();
        // 标脏走表单链（自动保存 'tools' 分支读 state.config.tools 整体提交）
        const form = $('#settings-form');
        if (form && form.__settingsBound) form.__settingsBound.markDirty(card || cb);
      });
    });

    // 分类开关 = 一键总闸（2026-09-20 改版）：
    //   关 → 整类停用，子开关视觉跟着全关且不可拨（渲染层按 categories[cat] 汇合）；
    //   开 → 自动展开该分类并**把子工具全部打开**（一键全开），子开关各自仍可单独关。
    // 单个开/关只写自己的 override，**不回写**分类开关 —— 两个层级互不干扰。
    const catCb = block.querySelector('.category-checkbox');
    if (catCb) catCb.addEventListener('change', () => {
      state.config.tools = state.config.tools || {};
      state.config.tools.categories = state.config.tools.categories || {};
      state.config.tools.categories[cat] = catCb.checked;
      if (catCb.checked) {
        // 一键全开：子工具 override 全部置真（send_to 特殊：它对应 crossChatSend）
        // 2026-12-07：不再顺带把分类展开 —— 展开只由分类名 / 箭头控制，
        // 点总开关只改整类启停，不改变当前折叠状态。
        state.config.tools.overrides = state.config.tools.overrides || {};
        (state.toolRegistry || []).filter((t) => t.category === cat).forEach((t) => {
          if (t.id === 'send_to') state.config.tools.crossChatSend = true;
          else state.config.tools.overrides[t.id] = true;
        });
      }
      // 先让分类开关自己的 180ms 滑动跑完，再重建这个分类块同步子开关 / 依赖态。
      // 旧实现点击瞬间就 refreshToolCategory，开关节点被替换成终态，看起来没有动画。
      const willExpand = !!(state.expandedToolCategories && state.expandedToolCategories.has(cat));
      block.classList.toggle('expanded', willExpand);
      block.classList.toggle('collapsed', !willExpand);
      const expandBtn0 = block.querySelector('.tool-category-expand');
      if (expandBtn0) expandBtn0.setAttribute('aria-expanded', String(willExpand));
      const tbody0 = block.querySelector('.tool-category-body');
      if (tbody0) tbody0.inert = !willExpand;
      clearTimeout(block.__catRefreshTimer);
      block.__catRefreshTimer = setTimeout(() => {
        if (block.isConnected) refreshToolCategory(cat);
      }, 220);
      updatePromptPreview();
    });

    // 头部点击 = 展开/折叠（点在开关上不触发，也不闪整页）
    // 2026-12-07：不再 refreshToolCategory（会把整块 DOM 重建、没有高度过渡）。
    // tool-list 一直在 DOM 里，这里只切 .expanded / .collapsed，CSS 负责 0fr↔1fr
    // 的高度过渡和箭头旋转；不重建节点，焦点 / 滚动位置都保持。
    const header = block.querySelector('.tool-category-header');
    const expandBtn = block.querySelector('.tool-category-expand');
    if (header) header.addEventListener('click', (e) => {
      if (e.target.closest('.tool-category-toggle')) return;
      state.expandedToolCategories = state.expandedToolCategories || new Set(['messaging']);
      const willExpand = !state.expandedToolCategories.has(cat);
      if (willExpand) state.expandedToolCategories.add(cat);
      else state.expandedToolCategories.delete(cat);
      block.classList.toggle('expanded', willExpand);
      block.classList.toggle('collapsed', !willExpand);
      if (expandBtn) expandBtn.setAttribute('aria-expanded', String(willExpand));
      const tbody = block.querySelector('.tool-category-body');
      if (tbody) tbody.inert = !willExpand;
    });
  }

  $$('.tool-category').forEach(bindToolCategoryEvents);

  // 全局开关
  const toolsEnabledCb = $('#cfg-tools-enabled');
  if (toolsEnabledCb) toolsEnabledCb.addEventListener('change', () => {
    state.config.tools = state.config.tools || {};
    state.config.tools.enabled = toolsEnabledCb.checked;
    updatePromptPreview();
  });

  // 全部启用/禁用/恢复默认
  // ⚠️ 2026-10-20：这三个是 <button>，click 不产生 input/change —— 设置页的自动保存
  //    （#settings-form 上的事件委托）根本收不到，旧代码只改了内存 + 重渲染。
  //    也就是说"点完立刻关程序/被强杀"这一路改动会整个丢掉（点完不碰别的、也不切页
  //    的话，flushSave 的兜底也轮不到）。批量开关影响面最大，必须当场落盘。
  //    saveConfig 的 tools 分支本来就是从 state.config.tools 读（08:2422 附近），
  //    所以这里只需要把 flush 补上，渲染顺序不用动。
  // P2：批量操作影响面最大，做完在按钮下方写一行可见结果（renderSettings 会重建
  // DOM，所以 hint 必须在 renderSettings 之后写，否则被模板覆盖）。
  const setToolsHint = (text) => { const el = $('#tools-action-hint'); if (el) el.textContent = text; };
  $('#tools-enable-all')?.addEventListener('click', () => {
    if (saving) { setToolsHint('保存进行中，等这次写完再操作'); return; }
    state.config.tools = state.config.tools || {};
    state.config.tools.enabled = true;
    state.config.tools.overrides = {};
    state.config.tools.categories = {};
    renderSettings();
    setToolsHint('已启用全部工具，机器人可以使用所有能力');
    try { flushSave(); } catch { /* 保存失败由 doSave 内部的重试与提示接管 */ }
  });
  $('#tools-disable-all')?.addEventListener('click', async () => {
    if (saving) { setToolsHint('保存进行中，等这次写完再操作'); return; }
    // P2：一键禁用全部工具影响面最大 → danger 确认
    if (!await qaConfirm({
      danger: true,
      confirmText: '全部禁用',
      message: '确定禁用全部工具？\n机器人将停止使用全部能力（只看得到消息，不能执行任何操作），随时可以在这里重新启用。'
    })) return;
    state.config.tools = state.config.tools || {};
    state.config.tools.enabled = false;
    renderSettings();
    setToolsHint('已禁用全部工具，机器人当前不会使用任何能力');
    try { flushSave(); } catch { /* 同上 */ }
  });
  $('#tools-security')?.addEventListener('click', () => {
    // 浏览锁定 / 内网图片 / 外部链接白名单：独立模态框，自己 POST patch
    // （见 09-community.js 的 openSecurityModal）。
    if (typeof openSecurityModal === 'function') openSecurityModal();
  });
  $('#tools-reset')?.addEventListener('click', async () => {
    if (saving) { setToolsHint('保存进行中，等这次写完再操作'); return; }
    // P2：恢复默认会覆盖用户自定义的开关 → danger 确认
    if (!await qaConfirm({
      danger: true,
      confirmText: '恢复默认',
      message: '确定恢复默认工具配置？\n所有工具与分类开关会回到默认状态，你自定义的开关设置将被覆盖。'
    })) return;
    // 恢复默认：分类开关回到完整默认集（核心 6 类 + media/knowledge/utility 全开），
    // 而不是写空对象 {} —— 旧写法会清掉用户显式关闭过的分类、且漏掉 utility 键。
    state.config.tools = {
      enabled: true,
      overrides: {},
      categories: { messaging: true, sticker: true, query: true, memory: true, web: true, system: true, media: true, knowledge: true, utility: true }
    };
    renderSettings();
    setToolsHint('已恢复默认工具配置（全部能力开启）');
    try { flushSave(); } catch { /* 同上 */ }
  });

  /** 实时更新提示词预览（旧版在前端拼静态模板，已改为后端同源组装） */
  function updatePromptPreview() {
    // 立即刷：后端按当前内存态组装（工具开关已同步写进 state.config.tools，
    // 但自动保存有 600ms 防抖、还没落盘）——所以先把当前工具态随请求发过去，
    // 后端合并补丁组装但不落盘，预览即刻反映刚点的开关。
    const overrides = { tools: state.config?.tools || {} };
    refreshPromptPreview(overrides);
  }

  // 分类展开/折叠已并入上方 bindToolCategoryEvents（局部刷新，不再整页重绘）

  // 搜索提供方切换
  const searchProviderSel = $('#cfg-searchprovider');
  if (searchProviderSel) searchProviderSel.addEventListener('change', () => {
    const v = searchProviderSel.value;
    const fields = {
      bing: '#bing-search-fields',
      deepseek: '#deepseek-search-fields',
      zhipu: '#zhipu-search-fields',
      bocha: '#bocha-search-fields',
      baidu: '#baidu-search-fields',
      metaso: '#metaso-search-fields'
    };
    for (const [provider, sel] of Object.entries(fields)) {
      const el = $(sel);
      // 自定义项形如 'custom:<id>'，统一按 custom 前缀匹配
      if (el) el.style.display = provider === v ? '' : 'none';
    }
    const manage = $('#custom-provider-manage');
    if (manage) manage.style.display = v.startsWith('custom:') ? '' : 'none';
    // 自定义服务 Key 框随选中项重置：不同服务各自的掩码/空状态在渲染时生成，
    // 但切换提供方是原地改 display 不重渲染 —— 这里手动对齐，避免上一家的
    // Key 残留显示给下一家（看起来像"共享 Key"，实际两家的 Key 互不相干）。
    const cpKey = $('#cfg-custom-sp-key');
    const cpToggle = $('#cfg-custom-sp-key-toggle');
    if (cpKey) {
      const cp = (state.config?.webSearch?.providers || []).find((p) => `custom:${p.id}` === v);
      cpKey.type = 'password';
      // 与渲染时同口径：已保存的 Key 只用 placeholder 表示，绝不把 '******'
      // 写回可编辑 value（否则下一次输入/保存又会把掩码当值处理）。
      cpKey.value = '';
      cpKey.placeholder = cp?.hasApiKey
        ? '已保存，留空不修改；输入新 Key 可替换'
        : '输入 API Key（多数自建服务可留空）';
      delete cpKey.dataset.revealedValue;
      delete cpKey.dataset.clearedByUser;
      // 输入框已切换到另一家服务：之前记录的“脏值”属于上一家，必须一并丢掉，
      // 否则下一次整页重绘的 dirtyRestore 会把上一家的半截 Key 填回来，
      // 保存时就会写进新选中的服务（跨服务串 Key）。
      try { window.__qaSettingsDirty?.delete('#cfg-custom-sp-key'); } catch { /* ignore */ }
      if (cpToggle) cpToggle.textContent = '显示';
    }
  });

  // ── 自定义搜索服务：测试 / 删除 ──
  // （"添加"已整体搬进 openAddSearchProviderModal 弹窗，08-modals.js 自带绑定；
  //   页面上的 <details> 表单 2026-09-21 改成了「⚙ 添加自定义搜索服务」入口按钮。）
  $('#open-add-search-provider-btn')?.addEventListener('click', () => openAddSearchProviderModal());

  $('#test-search-provider-btn')?.addEventListener('click', async () => {
    const btn = $('#test-search-provider-btn');
    const hint = $('#search-provider-action-hint');
    const sel = $('#cfg-searchprovider');
    const v = sel?.value || '';
    if (!v.startsWith('custom:')) { if (hint) hint.textContent = '请先选择一个自定义搜索服务'; return; }
    qaBtnBusy(btn, true);   // P2：立即给「测试中」视觉反馈，hint 只承载结果文本
    if (hint) hint.textContent = '测试中…';
    try {
      const r = await api('/api/search-providers/test', {
        method: 'POST',
        body: JSON.stringify({ providerId: v })
      });
      const res = r.result || {};
      if (hint) {
        hint.textContent = res.ok
          ? `✓ 可用（${res.count} 条结果，${res.latencyMs}ms）${res.sample ? `：${res.sample.slice(0, 30)}` : ''}`
          : `✗ ${res.note || '不可用'}`;
      }
    } catch (e) {
      if (hint) hint.textContent = `测试失败：${e.message}`;
    } finally {
      qaBtnBusy(btn, false);
    }
  });

  $('#del-search-provider-btn')?.addEventListener('click', async () => {
    const sel = $('#cfg-searchprovider');
    const v = sel?.value || '';
    if (!v.startsWith('custom:')) return;
    const id = v.slice('custom:'.length);
    const opt = sel.querySelector(`option[value="${v}"]`);
    const name = opt ? opt.textContent : id;
    // ⚠️（2026-10-10 r86 修 P2）删除服务 → danger:true
    if (!await qaConfirm({
      danger: true,
      confirmText: '删除服务',
      message: `确定删除搜索服务「${name}」？`
    })) return;
    try {
      await api('/api/search-providers', { method: 'DELETE', body: JSON.stringify({ id }) });
      await loadSettings();
    } catch (e) {
      qaAlert(`删除失败：${e.message}`);
    }
  });

  // ── 聊天设置两个收纳模态框的入口（2026-09-18 改版）──
  $('#open-send-config-btn')?.addEventListener('click', () => openSendConfigModal());
  $('#open-active-config-btn')?.addEventListener('click', () => openActiveConfigModal());

  // ── 屏蔽名单 ──
  $('#blocklist-btn')?.addEventListener('click', () => openBlocklistModal());

  // ── 主题选择器（设置页「界面」区）──
  const themePicker = $('#theme-picker');
  if (themePicker) {
    themePicker.querySelectorAll('[data-theme-opt]').forEach((el) => {
      const pick = () => {
        applyTheme(el.dataset.themeOpt);
        themePicker.querySelectorAll('[data-theme-opt]').forEach((x) => x.classList.toggle('on', x === el));
      };
      el.addEventListener('click', pick);
      // 键盘可达：Enter / Space 等价点击
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); }
      });
    });
  }

  // ── 外观个性化（R40）──
  // 全部"改了立刻看得到"，落盘交给设置页统一的防抖自动保存（saveConfig）。
  bindUiCustomEvents();

  // ── 成本核算：价格卡片随模型/开关变化 ──
  const useOfficialBox = $('#cfg-useofficialprice');
  if (useOfficialBox) useOfficialBox.addEventListener('change', () => {
    // 开关一变，当前模型的可用单价来源就变了，重刷卡片
    refreshModelPriceCard();
  });
  // 直接在模型输入框里改模型时也要刷新 —— 只有从目录里选才会走另一条路径。
  // 用 input 而非 change：边打字边更新，避免"点了别处才变"的迟滞感。
  // 2026-10-23：删掉这段无效监听 —— #cfg-model 是 type="hidden"（06:521），
  // 永远收不到用户输入，挂在上面的 input 监听只可能被程序派发触发。
  // 价格卡的刷新由 refreshModelPriceCard() 自己的调用点负责。
  refreshModelPriceCard();

  // 批量自定义价格编辑
  $('#batch-price-btn')?.addEventListener('click', () => openBatchPriceModal());

  // ── 前缀缓存保活 ──
  // 2026-12-06（P2）：不再单独 POST。开关/间隔都在 #settings-form 内，统一由
  // 表单 change → flushSave → saveConfig 走同一条保存链，避免同 rev 并发请求
  // 触发假 409。这里只做本地 state/双胞胎开关的即时同步。
  $('#cfg-cachewarm')?.addEventListener('change', (e) => {
    const enabled = !!e.target.checked;
    state.config = state.config || {};
    state.config.cacheWarm = { ...(state.config.cacheWarm || {}), enabled };
    const twin = document.querySelector('input[data-quick="cacheWarm"]');
    if (twin && twin !== document.activeElement) twin.checked = enabled;
  });
  $('#cfg-cachewarm-interval')?.addEventListener('change', (e) => {
    const n = Math.min(1440, Math.max(1, Number(e.target.value) || 10));
    e.target.value = n;
  });

  // ── 远程价格表：状态展示 + 立即拉取 ──
  renderPriceFeedStatus();
  $('#price-feed-refresh-btn')?.addEventListener('click', async () => {
    const btn = $('#price-feed-refresh-btn');
    const statusEl = $('#price-feed-status');
    qaBtnBusy(btn, true);   // P2：立即反馈「拉取中」，状态行仍只承载结果文本
    if (statusEl) statusEl.textContent = '正在拉取官网价格表…';
    try {
      const r = await api('/api/model-prices/refresh', { method: 'POST', body: '{}' });
      state.modelPrices = { prices: r.prices, current: r.current, remote: r.remote };
      renderPriceFeedStatus();
      refreshModelPriceCard();   // 价格可能变了，当前模型卡片跟着刷
    } catch (e) {
      if (statusEl) statusEl.textContent = `拉取失败：${e.message}`;
    } finally {
      qaBtnBusy(btn, false);
    }
  });

  // ── 通用折叠：总开关关闭 → 对应子设置块平滑收起（CSS grid 1fr↔0fr 动画）──
  // 保存不用这里管：上面的表单级 input/change 监听已统一走防抖自动保存，
  // 折叠只是视觉收起，控件仍在 DOM 里，val()/chk() 照常读到值。
  // 表里的顺序 = 模板里出现的顺序，新增折叠块时两边一起加。
  for (const [swSel, subId] of [
    ['#cfg-useofficialprice', 'price-sub'],
    ['#cfg-cachewarm', 'cachewarm-sub'],
    ['#cfg-websearch', 'websearch-sub'],
    ['#cfg-mem-consolidate', 'mem-sub'],
    ['#cfg-proactive', 'proactive-sub'],
  ]) {
    const box = $(swSel);
    const sub = document.getElementById(subId);
    if (box && sub) box.addEventListener('change', () => sub.classList.toggle('folded', !box.checked));
  }

  // ── 记忆整理区块事件 ──
  const memUseChat = $('#cfg-mem-usechat');
  if (memUseChat) memUseChat.addEventListener('change', () => {
    // 反向：勾上「用主模型」→ 不需要选专用模型 → 折叠（CSS grid 动画，不再是瞬隐）
    const box = $('#mem-model-box');
    if (box) box.classList.toggle('folded', memUseChat.checked);
  });
  const memModelPick = $('#cfg-mem-model-pick');
  if (memModelPick) memModelPick.addEventListener('click', () => openMemoryModelPicker());

  // ── 模型 API 区块事件 ──
  // 2026-12-06（P1）：已保存 Key 的输入框 value 为空，只用 placeholder 表示
  // “已保存，留空不修改”。点「显示」→ 替换成真实 Key 明文；点「隐藏」→ 清空
  // 回 placeholder（不再把 "******" 当值，避免用户输入时把掩码前缀一起保存）。
  const pwdToggles = [
    ['cfg-apikey-toggle', 'cfg-apikey'],
    ['cfg-ds-searchkey-toggle', 'cfg-ds-searchkey'],
    ['cfg-zhipu-key-toggle', 'cfg-zhipu-key'],
    ['cfg-bocha-key-toggle', 'cfg-bocha-key'],
    ['cfg-baidu-key-toggle', 'cfg-baidu-key'],
    ['cfg-metaso-key-toggle', 'cfg-metaso-key'],
    ['cfg-custom-sp-key-toggle', 'cfg-custom-sp-key'],
    ['cfg-obtoken-toggle', 'cfg-obtoken'],
    ['cfg-obhttptoken-toggle', 'cfg-obhttptoken']
  ];
  for (const [btnId, inputId] of pwdToggles) {
    const btn = $(`#${btnId}`);
    const input = $(`#${inputId}`);
    if (btn && input) {
      // 2026-11-25 审修：记录"用户主动清空密钥"（空串=删除意图）。原实现只在
      // 「隐藏」分支保护空串，「显示」分支却无条件回填服务端旧 Key，删除意图被吞、
      // 保存时旧 Key 又被写回。这里用 marker 标记清空，供「显示」分支判断。
      // 2026-12-06（P1）：输入/粘贴时剥掉旧的 ****** 前缀，防止半截掩码入库。
      input.addEventListener('input', () => {
        const before = String(input.value || '');
        const cleaned = cleanSecretValue(before);
        if (cleaned !== before) {
          const pos = input.selectionStart ?? cleaned.length;
          input.value = cleaned;
          try { input.setSelectionRange(Math.max(0, pos - 6), Math.max(0, pos - 6)); } catch { /* ignore */ }
        }
        if (!input.value) input.dataset.clearedByUser = '1';
        else delete input.dataset.clearedByUser;
      });
      btn.addEventListener('click', async () => {
        const show = input.type === 'password';
        // ⚠️ 2026-11-20 复审（P1）：「隐藏」是纯本地操作（切 type + 盖掩码），
        //    不该依赖后端。旧实现把它和「显示」一起包进 fetchRealKey，后端一挂
        //    就直接 return —— 明文密钥留在屏幕上，点「隐藏」反而什么都没发生。
        if (!show) {
          // 用「显示」时缓存的明文判断"用户有没有改过"；空输入保持空（清空意图）。
          // 隐藏后清空回 placeholder，避免下一次输入把掩码当前缀。
          const current = input.value || '';
          const real = input.dataset.revealedValue || '';
          input.type = 'password';
          if (real && current === real) {
            input.value = '';
            input.placeholder = '已保存，留空不修改';
            delete input.dataset.revealedValue;
          } else if (current === '******') {
            input.value = '';
          }
          btn.textContent = '显示';
          return;
        }
        // 用户已经输入了新 Key：只切明文，不要拿服务端旧值覆盖。
        // 旧实现无条件 input.value = real，新 Key 会被静默吞掉。
        const typed = cleanSecretValue(input.value);
        if (typed) {
          input.value = typed;
          input.type = 'text';
          btn.textContent = '隐藏';
          return;
        }
        // 2026-11-25 审修：用户主动清空过（空串=删除意图）——与「隐藏」分支保护
        // 对齐，「显示」也不回填服务端旧 Key，否则保存会把旧 Key 写回、删除被吞。
        if (input.dataset.clearedByUser === '1') {
          input.type = 'text';
          btn.textContent = '隐藏';
          return;
        }
        // 所有 Key 统一走 fetchRealKey：/api/config 里的密钥都是脱敏的，
        // 明文只能向后端专用端点取（服务端会校验请求来源）。
        // ⚠️ 2026-11-20 修（P1）：这一整段原先没有 try/catch —— 后端 401/500
        //    或掉线时 await 直接抛，按钮毫无反应、控制台还留一条 Unhandled rejection，
        //    用户只会觉得"点了没反应"。同款按钮在模型配置弹窗里有兜底，这里补齐。
        let real = '';
        try {
          real = await fetchRealKey(inputId);
        } catch (e) {
          qaAlert(`读取密钥失败：${e?.message || e}`);
          return;
        }
        // 切到明文：显示真实 Key（若之前是掩码/空占位），并缓存明文供「隐藏」比较
        input.type = 'text';
        input.value = real;
        input.placeholder = real ? '已保存，留空不修改' : '（无）';
        if (real) input.dataset.revealedValue = String(real);
        else delete input.dataset.revealedValue;
        btn.textContent = '隐藏';
      });
    }
  }

  // 2026-11-25 修（P2）：OneBot 令牌留空 = 保持原值，界面却没有"真清除"入口，
  //   已保存的令牌永远清不掉。这里加显式清除按钮，走后端已有的 clear* 标志。
  for (const [btnId, flag, label] of [
    ['cfg-obtoken-clear', 'clearAccessToken', 'WebSocket 令牌'],
    ['cfg-obhttptoken-clear', 'clearHttpAccessToken', 'HTTP 令牌']
  ]) {
    const btn = $(`#${btnId}`);
    if (!btn) continue;
    btn.addEventListener('click', async () => {
      if (!await qaConfirm({
        danger: true,
        confirmText: '清除令牌',
        message: `确定清除已保存的${label}？\n\n清除后会立即按"无令牌"重新连接协议端。`
      })) return;
      btn.disabled = true;
      try {
        // 先把账号页挂起的地址/令牌自动保存落地，避免清除后在途旧值又写回。
        try { await accountsConnFlushNow(); } catch { /* 自动保存失败也要继续清除 */ }
        if (accountsConnFormStale()) {
          qaAlert('账号连接设置已在其它窗口更新，本次清除未执行。请等页面刷新最新值后重试。');
          return;
        }
        const r = await api('/api/protocol/apply', { method: 'POST', body: JSON.stringify({ [flag]: true }) });
        if (r?.ok === false) throw new Error(r.error || '后端拒绝清除');
        // /api/protocol/apply 也会推进 configRev；api() 只对 /api/config 记本页写入。
        // 不补这一笔，下一次切区/改设置会被 doSave 当成“另一个标签页改过”并清空字段。
        accountsConnMarkLocalConfigWrite();
        const input = $(`#${btnId.replace('-clear', '')}`);
        if (input) { input.value = ''; input.dataset.clearedByUser = '1'; }
        // 同时丢掉该字段的待保存脏值（用户可能先输入了新令牌再点清除）。
        try { window.__qaSettingsDirty?.delete(`#${btnId.replace('-clear', '')}`); } catch { /* ignore */ }
        // 2026-11-25 修（P2）：同步 state.config，否则切分区重渲染时按旧的
        //   hasAccessToken 又画回 ******，用户会误以为没清掉。
        try {
          if (state.config && state.config.protocol) {
            if (flag === 'clearAccessToken') {
              delete state.config.protocol.accessToken;
              state.config.protocol.hasAccessToken = false;
            } else {
              delete state.config.protocol.httpAccessToken;
              state.config.protocol.hasHttpAccessToken = false;
            }
          }
        } catch { /* ignore */ }
        if (r?.error) qaAlert(`${label}已清除，但重连失败：${r.error}\n请点下方「保存并重连」重试。`);
        else if (r?.saved === false) qaAlert(`${label}已清除，但配置没写入磁盘（重启后会恢复旧令牌）。请检查磁盘空间/权限后重试。`);
        else qaAlert(`${label}已清除。`);
        accountsConnMarkLocalConfigWrite();
      } catch (e) {
        qaAlert(`清除令牌失败：${e?.message || e}`);
      } finally {
        btn.disabled = false;
      }
    });
  }

  // 「保存并重连」：设置页此前只能保存地址/令牌，真正重连要去「工具 → 连接」，
  // 用户改完令牌发现没生效，会以为设置坏了。直接复用连接页同一条
  // /api/protocol/apply，保存 + setEndpoint 重连一步完成。
  const obApplyBtn = $('#settings-ob-apply');
  if (obApplyBtn) {
    obApplyBtn.addEventListener('click', async () => {
      const hint = $('#settings-ob-apply-hint');
      const readFields = () => ({
        wsUrl: String($('#cfg-wsurl')?.value || '').trim(),
        httpUrl: String($('#cfg-httpurl')?.value || '').trim(),
        wsToken: cleanSecretValue($('#cfg-obtoken')?.value),
        httpToken: cleanSecretValue($('#cfg-obhttptoken')?.value)
      });
      let values = readFields();
      if (!values.wsUrl || !values.httpUrl) {
        if (hint) hint.textContent = '两个地址都要填（默认 ws://127.0.0.1:3001 与 http://127.0.0.1:3000）';
        return;
      }
      qaBtnBusy(obApplyBtn, true);
      if (hint) hint.textContent = '正在保存并重连…';
      try {
        // 账号页的地址/令牌走独立的自动保存链（见文件顶部 comments）。先让它落地，
        // 否则旧地址的 in-flight 保存可能在 apply 之后才写回，把新地址又盖回去。
        try { await accountsConnFlushNow(); } catch { /* 自动保存失败仍允许显式重连 */ }
        // flush 期间用户仍可改字段：重读一次，避免拿等待前的旧值重连。
        values = readFields();
        if (!values.wsUrl || !values.httpUrl) {
          if (hint) hint.textContent = '两个地址都要填（默认 ws://127.0.0.1:3001 与 http://127.0.0.1:3000）';
          return;
        }
        if (accountsConnFormStale()) {
          if (hint) hint.textContent = '账号连接设置已在其它窗口更新，本次保存未执行；请等页面载入最新值后重试';
          return;
        }
        const { wsUrl, httpUrl, wsToken, httpToken } = values;
        const r = await api('/api/protocol/apply', {
          method: 'POST',
          body: JSON.stringify({ wsUrl, httpUrl, accessToken: wsToken, httpAccessToken: httpToken })
        });
        // 显式 apply 同样推进 configRev（api() 不会为它更新 configLocalRev）。
        if (r && r.ok !== false) accountsConnMarkLocalConfigWrite();
        if (r && r.ok !== false && r.applied !== false) {
          try {
            if (state.config?.protocol) {
              state.config.protocol.wsUrl = (r.protocol && r.protocol.wsUrl) || wsUrl;
              state.config.protocol.httpUrl = (r.protocol && r.protocol.httpUrl) || httpUrl;
              if (wsToken) state.config.protocol.hasAccessToken = true;
              if (httpToken) state.config.protocol.hasHttpAccessToken = true;
            }
          } catch { /* ignore */ }
          if (r.saved === false) {
            // 内存里已生效，但没写盘：保留输入/脏字段，别把令牌框清空后用户以为存好了。
            if (hint) hint.textContent = '已生效并重连，但配置没写入磁盘（重启后会丢），请检查磁盘空间/权限';
          } else {
            accountsConnClearDirty({
              wsUrl, httpUrl,
              ...(wsToken ? { accessToken: wsToken } : {}),
              ...(httpToken ? { httpAccessToken: httpToken } : {})
            });
            accountsConnMarkLocalConfigWrite();
            if (hint) hint.textContent = '✓ 已保存，正在用新地址/令牌重连';
          }
          try { refreshStatus(); } catch { /* ignore */ }
        } else if (hint) {
          hint.textContent = `已保存，但重连没跑起来：${(r && (r.error || r.reason)) || '未知原因'} —— 重启应用后一定生效`;
        }
      } catch (e) {
        if (hint) hint.textContent = `保存失败：${e?.message || e}`;
      } finally {
        qaBtnBusy(obApplyBtn, false);
      }
    });
  }

  // 账号页的连接表单单独保存：saveConfig() 的协议段不认 sec==='accounts'，
  // 通用自动保存会空 patch 成功、页头假报「已保存」。这里在字段级拦掉通用保存，
  // 走上面的串行链；onebot / desktop 旧分区仍由 saveConfig 统一处理，不重复绑。
  if (state.settingsSection === 'accounts' && $('#settings-accounts')) {
    const bindUrlField = (input, key) => {
      if (!input) return;
      input.addEventListener('input', (e) => {
        e.stopPropagation();
        // 输入过程中不落盘：`ws://1` 这种半截地址也符合“前缀+非空”，
        // 600ms 防抖会把中间态写进配置。地址的自动保存统一等 change（失焦）。
        rememberSettingsDirty(input);
        showUndoBtn();
      });
      input.addEventListener('change', (e) => {
        e.stopPropagation();
        rememberSettingsDirty(input);
        showUndoBtn();
        const v = String(input.value || '').trim();
        if (accountsConnValidUrl(key, v)) accountsConnQueue({ [key]: v }, 0);
        else if (v) flashSaveState('地址格式不对：WS 要以 ws:// 开头，HTTP 要以 http:// 开头', 'err');
        else accountsConnFlushNow();
      });
    };
    // 令牌输入框：输入过程中不保存（半截令牌会被写盘），失焦的 change 才提交。
    const bindTokenField = (input, key) => {
      if (!input) return;
      input.addEventListener('input', (e) => {
        e.stopPropagation();
        rememberSettingsDirty(input);
        showUndoBtn();
      });
      input.addEventListener('change', (e) => {
        e.stopPropagation();
        rememberSettingsDirty(input);
        showUndoBtn();
        const v = cleanSecretValue(input.value);
        if (v && v !== '******') accountsConnQueue({ [key]: v }, 0);
      });
    };
    bindUrlField($('#cfg-wsurl'), 'wsUrl');
    bindUrlField($('#cfg-httpurl'), 'httpUrl');
    bindTokenField($('#cfg-obtoken'), 'accessToken');
    bindTokenField($('#cfg-obhttoken'), 'httpAccessToken');
  }

  // 输入框 id -> 搜索服务字段名（/api/config 里的搜索 Key 是脱敏的，
  // 所以“显示”必须向后端专用端点要明文，不能直接读 state.config）
  // 自定义服务是动态的：field 值在切换提供方时才定（custom:<id>），
  // 所以这里是个函数而不是常量表。
  const SEARCH_KEY_FIELDS = {
    'cfg-ds-searchkey': () => 'deepseek',
    'cfg-zhipu-key': () => 'zhipu',
    'cfg-bocha-key': () => 'bocha',
    'cfg-baidu-key': () => 'baidu',
    'cfg-metaso-key': () => 'metaso',
    'cfg-custom-sp-key': () => ($('#cfg-searchprovider')?.value || '').startsWith('custom:')
      ? $('#cfg-searchprovider').value
      : null
  };

  // 搜索服务 Key 的「清除密钥」按钮（与模型 API 页同款语义：
  // 留空保存 = 保持不变，真清除必须点按钮）
  const SEARCH_KEY_CLEAR_BTN = {
    'cfg-ds-searchkey-clear': 'cfg-ds-searchkey',
    'cfg-zhipu-key-clear': 'cfg-zhipu-key',
    'cfg-bocha-key-clear': 'cfg-bocha-key',
    'cfg-baidu-key-clear': 'cfg-baidu-key',
    'cfg-metaso-key-clear': 'cfg-metaso-key',
    'cfg-custom-sp-key-clear': 'cfg-custom-sp-key'
  };
  for (const [btnId, inputId] of Object.entries(SEARCH_KEY_CLEAR_BTN)) {
    const btn = $(`#${btnId}`);
    if (!btn) continue;
    btn.addEventListener('click', async () => {
      const isCustom = inputId === 'cfg-custom-sp-key';
      const field = SEARCH_KEY_FIELDS[inputId]?.();
      if (!field) return;
      const input = $(`#${inputId}`);
      // ⚠️（2026-10-10 r86 修 P2）清除凭据不可逆 → danger:true
      if (!await qaConfirm({
        danger: true,
        confirmText: '清除 Key',
        message: '确定清除该搜索服务已保存的 API Key？'
      })) return;
      try {
        if (isCustom) {
          // 自定义服务的 Key 存在 providers 数组条目里，不能走 webSearch.<field> 路径；
          // 重用 POST /api/search-providers 的"已存在则更新"分支：同一 baseUrl+type
          // 命中 existing，传空 apiKey 清除（后端只在 submitted 非空时覆盖 —— 空 = 清除
          // 需要 existing.apiKey = ''，见下方显式置空）
          const cp = (state.config?.webSearch?.providers || []).find((p) => `custom:${p.id}` === field);
          if (!cp) throw new Error('找不到这个自定义搜索服务');
          await api('/api/search-providers', {
            method: 'POST',
            body: JSON.stringify({
              name: cp.name, type: cp.type, baseUrl: cp.baseUrl,
              model: cp.model, apiKey: '', count: cp.count, timeoutMs: cp.timeoutMs
            })
          });
        } else {
          // 内置五家：空串走正常保存链就能清除（sanitize 删掉了掩码、空串覆盖旧值）
          await api('/api/config', { method: 'POST', body: JSON.stringify({ webSearch: { [field]: { apiKey: '' } } }) });
        }
        if (input) { input.value = ''; input.placeholder = '输入新 Key 可替换'; }
        // 清掉这个字段的“待保存脏值”：否则紧随其后的 loadSettings 重绘会
        // 把用户刚才输入、尚未保存的 Key 从 dirtyRestore 填回来（看起来没清掉）。
        try { window.__qaSettingsDirty?.delete(`#${inputId}`); } catch { /* ignore */ }
        const hint = $('#search-provider-action-hint');
        if (hint) hint.textContent = 'API Key 已清除';
        await loadSettings();
      } catch (e) {
        qaAlert(`清除失败：${e.message}`);
      }
    });
  }

  // 前端点“显示”时向后端要真实 Key。
  // 说明：三个端点都只放行本机控制台请求（服务端校验来源），本地单机使用不受影响。
  async function fetchRealKey(inputId) {
    if (inputId === 'cfg-apikey') {
      const pid = state.config?.api?.provider;
      if (pid) {
        const r = await api(`/api/providers/key?providerId=${encodeURIComponent(pid)}`);
        return String(r.apiKey || '');
      }
      const r = await api('/api/api-key');
      return String(r.apiKey || '');
    }
    const field = SEARCH_KEY_FIELDS[inputId]?.();
    if (field) {
      const r = await api(`/api/search-key?field=${encodeURIComponent(field)}`);
      // 环境变量提供的 Key：配置里没存（apiKey 空）但 env 有 —— 显示时
      // 直接把 env 值亮出来（web-search.js 的运行时优先级就是 cfg > env，
      // 用户"看一眼"的语义应该覆盖两种来源）。
      return String(r.apiKey || '');
    }
    // OneBot 令牌：与搜索 Key 同样的"显示明文"专用端点
    if (inputId === 'cfg-obtoken' || inputId === 'cfg-obhttptoken') {
      const which = inputId === 'cfg-obtoken' ? 'ws' : 'http';
      const r = await api(`/api/onebot-token?which=${encodeURIComponent(which)}`);
      return String(r.token || '');
    }
    return '';
  }
  // 备选模型行：模型 ID + 可选提供商（留空 = 沿用主模型的提供商）
  let fallbackRows = (Array.isArray(c.api?.fallbackModels) ? c.api.fallbackModels : []).map((f) => ({ model: f.model || '', provider: f.provider || '' }));
  if (fallbackRows.length === 0) fallbackRows = [{ model: '', provider: '' }];
  // 备选模型点选：readonly 输入框 → 弹模型目录选择器，选完写回行数据并触发表单保存。
  // 与手输并行不存在了（readonly），杜绝"打错模型 id 等运行时才报错"。
  function openFallbackModelPicker(rowIdx) {
    const providers = state.providers || [];
    if (!providers.length) { qaAlert('模型目录为空：请先在本页上方添加提供商。'); return; }
    const currentModel = fallbackRows[rowIdx]?.model || '';
    const overlay = modelModalShell({
      head: `选择备选模型（第 ${rowIdx + 1} 行）`,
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
    function renderRight() {
      const p = providers.find((x) => x.id === activePid);
      if (!p) { right.innerHTML = ''; return; }
      const names = p.modelNames || {};
      right.innerHTML = p.models.map((m) => `
        <div class="mm-model" data-model="${esc(m)}">
          <span class="mm-check">${m === currentModel ? '✓' : ''}</span>
          <span>${esc(names[m] || m)}</span>
          ${(names[m] || m) !== m ? `<span class="muted" style="font-size:11px">${esc(m)}</span>` : ''}
        </div>`).join('') || '<div class="muted" style="padding:10px">该提供商下没有模型</div>';
      right.querySelectorAll('.mm-model').forEach((el) => {
        el.addEventListener('click', () => {
          fallbackRows[rowIdx].model = el.dataset.model;
          // 提供商下拉同步指向所选提供商（备选可跨提供商，这里帮用户带上）
          fallbackRows[rowIdx].provider = activePid;
          closeModelModal(overlay);
          renderFallbackRows();
          // renderFallbackRows 整表重建 DOM，焦点会掉回 body（之后 Ctrl+V 全废），
          // 且 closeModelModal 归还的旧行元素已被移除 —— 重建后显式还给该行
          // 选择框之后第一个可编辑控件（2026-10-18）。
          focusFirstEditableAfter($(`.fb-model-pick[data-i="${rowIdx}"]`));
          // 通知自动保存：fallbackModels 从 DOM 实时读，触发表单监听即可
          $('#fallback-model-rows')?.dispatchEvent(new Event('input', { bubbles: true }));
        });
      });
    }
    renderLeft();
    renderRight();
    overlay.querySelector('#mm-cancel').addEventListener('click', () => closeModelModal(overlay));
  }
  function renderFallbackRows() {
    const box = $('#fallback-model-rows');
    if (!box) return;
    // 提供商列已删（2026-09-18 用户需求）：选模型时自动带上所属提供商（跨渠道
    // 备选仍有效），手动再选一遍纯属多余。行内只留 模型点选 + 删除。
    const provNameOf = (pid) => {
      const p = (state.providers || []).find((x) => x.id === pid);
      return p ? (p.displayName || p.id) : '';
    };
    box.innerHTML = `
      <table class="model-rows-table">
        <tr><th style="width:88%">备选模型（点击选择；提供商随模型自动确定）</th><th></th></tr>
        ${fallbackRows.map((row, i) => `
          <tr>
            <td><input type="text" class="fb-model-pick" data-i="${i}" readonly placeholder="点击选择模型" data-model="${esc(row.model || '')}" data-provider="${esc(row.provider || '')}" value="${esc(row.model ? (provNameOf(row.provider) ? `${provNameOf(row.provider)} · ${row.model}` : row.model) : '')}" style="cursor:pointer" /></td>
            <td style="width:56px;text-align:right"><button class="btn btn-small btn-danger fb-del" data-i="${i}" ${fallbackRows.length <= 1 ? 'disabled' : ''}>删除</button></td>
          </tr>`).join('')}
      </table>`;
    box.querySelectorAll('.fb-model-pick').forEach((el) => {
      el.addEventListener('click', () => { openFallbackModelPicker(Number(el.dataset.i)); });
    });
    box.querySelectorAll('.fb-del').forEach((el) => {
      el.addEventListener('click', () => {
        if (fallbackRows.length <= 1) return;
        fallbackRows.splice(Number(el.dataset.i), 1);
        renderFallbackRows();
      });
    });
  }
  renderFallbackRows();
  const addFallbackRowBtn = $('#add-fallback-row-btn');
  if (addFallbackRowBtn) addFallbackRowBtn.addEventListener('click', () => {
    fallbackRows.push({ model: '', provider: '' });
    renderFallbackRows();
  });

  // ── 「模型配置」「模型管理」两个入口模态框（2026-09-18 改版）──
  // 原页面上的 模型目录/baseURL/Key/专用模型/图片视频开关/视频理解方式
  // 全部收进「模型配置」（mc-* 字段，弹窗内部自带绑定）；删除模型/手动添加
  // 提供商收进「模型管理」。Key 的显示/清除都已搬进「模型配置」弹窗
  // （mc-apikey-toggle / mc-apikey-clear，弹窗内自带绑定），旧绑定全部删除。
  $('#open-model-config-btn')?.addEventListener('click', () => openModelConfigModal());
  $('#open-model-manage-btn')?.addEventListener('click', () => openModelManageModal());
  // ── 新手引导卡（2026-10-23 萌新化 P1）：未配置模型时 api 分区只渲染
  //    「接口地址 + 密钥 + 测试并保存」，一键完成 拉模型 → 建服务商 → 选模型 → 测连通。
  //    已配置后该卡不渲染，这两个绑定自然失效（?. 守卫）。
  $('#fg-start')?.addEventListener('click', () => runFirstTimeGuide());
  $('#fg-key-toggle')?.addEventListener('click', () => {
    const input = $('#fg-apikey');
    const btn = $('#fg-key-toggle');
    if (!input || !btn) return;
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    btn.textContent = show ? '隐藏' : '显示';
  });

  // ── 设置搜索（2026-10-23 萌新化 P4）────────────────────────────────
  // 索引表 SETTINGS_SEARCH_INDEX 在 06-settings-render.js。交互：
  //   输入 → 面板列出命中项（权重排序）→ ↑↓ 选择 / Enter 或点击直达。
  // 直达路径与健康卡 hc-fix-btn 完全同型：先 flush 防抖窗口内的挂起改动
  //   （否则切分区后旧分区的输入不会被保存），再切分区 + 高亮目标元素。
  const ssInput = $('#set-search-input');
  const ssPanel = $('#set-search-panel');
  if (ssInput && ssPanel) {
    let ssResults = [];
    let ssActive = 0;
    const ssRenderPanel = () => {
      if (!ssInput.value.trim()) { ssPanel.hidden = true; ssPanel.innerHTML = ''; return; }
      if (!ssResults.length) {
        ssPanel.innerHTML = '<div class="ssp-empty">没有找到相关设置。<br>试试：密钥 / 群 / 令牌 / 模型 / 缓存</div>';
        ssPanel.hidden = false;
        return;
      }
      ssActive = Math.max(0, Math.min(ssActive, ssResults.length - 1));
      ssPanel.innerHTML = ssResults.map((r, i) => `
        <button type="button" class="ssp-item ${i === ssActive ? 'active' : ''}" data-i="${i}">
          <span class="ssp-label">${esc(r.label)}</span><span class="ssp-desc">${esc(r.desc)}</span>
        </button>`).join('');
      ssPanel.hidden = false;
      ssPanel.querySelectorAll('.ssp-item').forEach((el) => el.addEventListener('click', () => ssGoto(Number(el.dataset.i))));
    };
    const ssSearch = () => {
      const q = ssInput.value.trim().toLowerCase();
      if (!q) { ssResults = []; ssRenderPanel(); return; }
      const exact = (it) => it.keys.some((k) => k === q);
      ssResults = SETTINGS_SEARCH_INDEX
        .filter((it) => it.keys.some((k) => k.includes(q) || q.includes(k)))
        .sort((a, b) => (exact(b) ? 1 : 0) - (exact(a) ? 1 : 0) || b.w - a.w)
        .slice(0, 8);
      ssActive = 0;
      ssRenderPanel();
    };
    /** 高亮目标元素（同页切分区 / 跨页跳转共用）。
        带重试：跨页时目标页是异步渲染的（loadConnectionPage 要先 await 三个接口），
        固定延迟撞不上渲染完成，元素还不存在 —— 不重试就只是"跳过去了但没高亮"。 */
    const SS_TARGET_FALLBACKS = {
      // 首次配置时 API 分区不渲染 #open-model-config-btn（只有模型管理 / 引导按钮），
      // 备用模型行也不存在 —— 落到总能找到的 h3，至少用户到达正确卡片。
      'open-model-config-btn': ['open-model-manage-btn', 'fg-start', 'settings-api'],
      'add-fallback-row-btn': ['settings-api']
    };
    const ssHighlight = (id, delay, tries = 4) => {
      if (!id) return;
      const attempt = (left) => {
        setTimeout(() => {
          let el = document.getElementById(id);
          if (!el) {
            for (const alt of (SS_TARGET_FALLBACKS[id] || [])) {
              el = document.getElementById(alt);
              if (el) break;
            }
          }
          if (!el) {
            if (left > 1) attempt(left - 1);
            return;
          }
          // 目标是折叠块（<details>）就先展开 —— 否则用户跳过去只看到一行标题。
          // 用 DOM 的 open 而不是改 03-connection 里的私有状态：那边的 toggle
          // 监听器会把 open 写回它自己的变量，两边天然同步，也不跨文件动别人的内部状态。
          if (el.tagName === 'DETAILS' && !el.open) el.open = true;
          el.style.boxShadow = '0 0 0 3px var(--accent)';
          try {
            if (!el.matches('input, select, textarea, button, a[href], [tabindex]')) {
              el.setAttribute('tabindex', '-1');
            }
            el.focus({ preventScroll: true });
          } catch { /* 非聚焦元素忽略 */ }
          el.scrollIntoView({ block: 'nearest' });
          setTimeout(() => { el.style.boxShadow = ''; }, 2000);
        }, delay);
      };
      attempt(tries);
    };
    const ssWaitSectionApplied = (section, target) => {
      if (!target) return;
      let timer = null;
      const done = () => {
        try { window.removeEventListener('qa-settings-section-applied', handler); } catch { /* ignore */ }
        if (timer) { clearTimeout(timer); timer = null; }
      };
      const handler = (ev) => {
        if (!ev || !ev.detail || ev.detail.section !== section) return;
        done();
        // 分区重建完成，目标元素这时才存在；再走一遍高亮（不是固定 480ms 就放弃）。
        ssHighlight(target, 40, 4);
      };
      try { window.addEventListener('qa-settings-section-applied', handler); } catch { /* ignore */ }
      timer = setTimeout(done, 6000);
    };
    const ssGoto = (i) => {
      const it = ssResults[i];
      if (!it) return;
      ssPanel.hidden = true;
      ssInput.value = '';
      ssInput.blur();
      flushSettingsSaves();

      // 跨页条目（2026-11-04，R178）：目标不在设置页 —— 先切到那一页再高亮。
      // 典型是「运行日志」（工具 → 连接）和「自检」（工具）。这类功能以前在设置
      // 里搜不到，必须事先知道"它在顶部导航的某个页面里"，属于最典型的
      // "知道在哪才找得到"。索引表里带 goTab 的条目走这条分支。
      if (it.goTab) {
        switchTab(it.goTab);
        // 目标页是异步渲染的（loadConnectionPage 要先 await 三个接口），
        // 所以 ssHighlight 带重试；它是折叠块时会自动展开（见该函数）。
        ssHighlight(it.target, 320);
        return;
      }

      // 2026-11-18 修（P2）：走统一的切换函数，否则会被"自动保存在途"守卫挡下
      // （左栏已高亮、右栏还是旧的，高亮重试预算用完就"搜了没反应"）。
      const targetSection = it.section === 'onebot' ? 'accounts' : it.section;
      switchSettingsSection(targetSection);
      if (it.target) {
        ssHighlight(it.target, 120);
        // 分区切换可能因为账号连接保存/通用自动保存被推迟到 2.5s 后；
        // 之前的 4×120ms 预算会在目标还没渲染时就用完。等 apply 完成事件。
        ssWaitSectionApplied(targetSection, it.target);
      } else {
        // 没有具体控件的入口（账号管理 / 性格与记忆 / 能力与工具…）：至少要回到
        // 分区顶部。否则用户已经在同一分区往下滚了很远时，点搜索结果毫无反应。
        setTimeout(() => {
          const form = document.getElementById('settings-form');
          if (!form) return;
          try { form.scrollTo({ top: 0, behavior: 'smooth' }); }
          catch { form.scrollTop = 0; }
        }, 120);
      }
    };
    ssInput.addEventListener('input', ssSearch);
    ssInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        ssPanel.hidden = true;
        ssInput.value = '';
        ssResults = [];
        return;
      }
      if (ssPanel.hidden || !ssResults.length) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); ssActive = (ssActive + 1) % ssResults.length; ssRenderPanel(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); ssActive = (ssActive - 1 + ssResults.length) % ssResults.length; ssRenderPanel(); }
      else if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); ssGoto(ssActive); }
    });
  }
  // 拿当前 API Key 的真实值：如果输入框里是用户刚输入的新 Key（非掩码非空），优先用；否则向后端取
  // 2026-09-19（M9 清理）：唯一调用点已随「模型配置」弹窗改版删除（弹窗内自带取 Key
  // 逻辑），此函数成为死代码且引用不存在的 #cfg-apikey —— 一并删除。

  // 连通性测试：抽成公共逻辑，两个入口共用
  // （健康卡片的 test-api-btn 与「模型配置」弹窗里的测试按钮做的是同一件事）
  async function runConnectivityTest(btn, out, idleLabel) {
    if (!btn) return;
    // 加载态走统一 helper（00-core.js 的 qaBtnBusy）：只加 spinner + .is-loading，
    // **不改文案** —— 旧写法把文字换成「测试中…」再换回来，`.btn` 是 nowrap 自适应宽，
    // 换字瞬间按钮与同行控件会横向跳一下。idleLabel 现在用不到了，但保留在签名里：
    // 两个调用点仍在传它，删参数会连带改调用方。
    qaBtnBusy(btn, true);
    if (out) out.textContent = '';
    // 结果行着色 + 失败给出口（2026-11-16 审查修复，问题8）：
    // 此前成功 / 失败都只是往 .muted 灰字里拼文案，扫一眼分不出性质，
    // 失败也没有下一步。成功走 --green、失败走 --red，失败时把
    // 「去配置模型」入口显出来（见 05-memory-settings.js 的 #test-api-fix）。
    // ⚠️ 只设内联 color + 已有语义类，不新增任何 CSS 规则。
    const setOut = (text, tone) => {
      if (!out) return;
      out.textContent = text;
      out.classList.remove('muted');
      out.classList.toggle('ok', tone === 'ok');
      out.classList.toggle('err', tone === 'err');
      out.style.color = tone === 'ok' ? 'var(--green)' : (tone === 'err' ? 'var(--red)' : '');
    };
    const showFix = (on) => {
      // 入口按钮在「健康卡片」那一条里；其它入口（模型配置弹窗）没有它，静默跳过
      const fix = out && out.parentElement ? out.parentElement.querySelector('#test-api-fix') : null;
      if (fix) fix.classList.toggle('hidden', !on);
    };
    let tone = 'err';
    try {
      // 2026-09-18 模型配置改版后，设置页上只剩隐藏字段（cfg-baseurl-value），
      // 旧的 #cfg-baseurl / #cfg-apikey 输入框已搬进弹窗（mc-*）。这里按
      // 「界面实时值优先、隐藏字段兜底、最后用已保存配置」的顺序取值 ——
      // 否则健康卡片上的「测试一下」永远拿空 baseUrl，必报"请先填写 Base URL"。
      const baseUrl = ($('#mc-baseurl')?.value || $('#cfg-baseurl-value')?.value || state.config?.api?.baseUrl || '').trim();
      const model = ($('#mc-model-pick')?.dataset?.model || $('#cfg-model')?.value || state.config?.api?.model || '').trim();
      // 只把"用户新输入的明文 Key"传给服务端；若是掩码/空则不传，
      // 让服务端用自己保存的 Key —— 不依赖明文读取端点，未设 token 时也能测试。
      const raw = ($('#mc-apikey')?.value || '').trim();
      const apiKey = (raw && raw !== '******') ? raw : '';
      const r = await api('/api/providers/test-chat', {
        // 2026-11-20 修（P2）：模型端点挂起（中转站不通 / 代理写错）时，
        // 不传 timeoutMs 的 fetch 永不 settle —— 按钮一直转圈且 disabled。
        // 同端点另外两个入口（模型配置弹窗 / 首次连接向导）都带了 20 秒超时。
        timeoutMs: 20000,
        method: 'POST',
        body: JSON.stringify({ baseUrl, apiKey, model })
      });
      const res = r.result || {};
      // 思考方言由服务端 model.thinking-detect 能力给出，让用户提前知道这个模型
      // 会走哪套思考参数（避免"开了思考但实际没生效"的黑箱感）。
      const dialect = res.thinking?.label ? ` · 思考参数：${res.thinking.label}` : '';
      tone = res.ok ? 'ok' : 'err';
      setOut(res.ok
        ? `✓ 测试通过（${res.latencyMs}ms）：${res.note || '请求成功'}${dialect}`
        : `✗ 测试失败：${res.note || '未知错误'}`, tone);
    } catch (e) {
      tone = 'err';
      setOut(`✗ 测试失败：${e.message}`, tone);
    }
    showFix(tone !== 'ok');
    qaBtnBusy(btn, false);
  }

  // 健康卡片上的「测试一下」：此前 renderHealthCard 渲染后从未绑定事件
  // （旧代码绑的是不存在的 test-provider-btn），按钮点了完全没反应。
  const testApiBtn = $('#test-api-btn');
  if (testApiBtn) testApiBtn.addEventListener('click', () => runConnectivityTest(testApiBtn, $('#test-api-result'), '测试一下'));

  // 健康卡片上的「去设置」按钮：点击跳转到对应设置区块并高亮
  $$('.hc-fix-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.target;
      const focusHighlight = (el) => {
        if (!el) return;
        try {
          if (!el.matches('input, select, textarea, button, a[href], [tabindex]')) {
            el.setAttribute('tabindex', '-1');
          }
          el.focus({ preventScroll: true });
        } catch { /* 非聚焦元素忽略 */ }
        el.style.boxShadow = '0 0 0 3px var(--accent)';
        try { el.scrollIntoView({ block: 'nearest' }); } catch { /* ignore */ }
        setTimeout(() => { el.style.boxShadow = ''; }, 2000);
      };
      if (target === 'connection') {
        // 2026-10-23：原「去启动 SnowLuma」→ 现在跳「工具 → 连接」页。
        // 协议端由用户自装，这一页给的是状态 + 装什么 / 怎么配的指引，
        // 比把用户丢进设置分区里找按钮更有用。
        flushSettingsSaves();   // 换页前先把 600ms 防抖窗口内的改动落盘
        switchTab('connection');
      } else if (target === 'settings-api') {
        // 切换到 API 设置区块（走统一切换函数，避开"保存在途"守卫）
        switchSettingsSection('api');
        // 高亮模型配置入口按钮（2026-09-18 改版后 Base URL 不再是页面输入框，
        // 引导用户进「模型配置」弹窗；旧 #cfg-baseurl 已不存在）
        // 2026-11-19 修（第二轮 P3）：目标 id 兼容两种渲染形态 —— API 分区
        // 在「模型未配置」时渲染的是 #open-model-manage-btn / #fg-start，
        // 没有 #open-model-config-btn → 高亮静默跳过，表现为"点了没反应"。
        // 都找不到时退回高亮分区标题，保证用户总有一条可见引导。
        setTimeout(() => {
          focusHighlight($('#open-model-config-btn') || $('#open-model-manage-btn')
            || $('#fg-start') || $('#settings-api'));
        }, 100);
      } else if (target === 'settings-allow') {
        // 切换到白名单设置区块（走统一切换函数）
        switchSettingsSection('allow');
        // 高亮白名单标题（整页表单没有焦点落点，键盘用户会停在 body）。
        setTimeout(() => {
          focusHighlight($('#settings-allow') || $('#settings-form'));
        }, 100);
      }
    });
  });




  // 图片输入能力提示（视觉扫描结果）：图片输入开关本体已移入「模型配置」模态框，
  // 这里只更新区块头部的 #model-vision-hint。
  // R135：与后端 effectiveVisionEnabled 同口径 —— 主模型不支持但识图模型支持时，
  // 图片请求会自动路由到识图模型，不能再笼统报"当前模型不支持图片输入"误导用户。
  function syncVisionSwitch(pid, model) {
    const vhint = $('#model-vision-hint');
    if (!vhint) return;
    const results = state.visionResults || {};
    const r = results[`${pid || ''}|||${model || ''}`];
    const vm = String(c?.api?.visionModel ?? '').trim();
    // 识图模型可能被用户特意挑在**另一个**提供商下；判定要按它自己的
    // provider 查探测结果，不能永远拿主模型的 provider 套。
    const vmProvider = (state.providers || []).find((p) =>
      Array.isArray(p?.models) && p.models.includes(vm)
    )?.id || pid;
    const rv = vm ? results[`${vmProvider || ''}|||${vm}`] : null;
    if (r?.verdict === 'vision') {
      vhint.textContent = '✅ 当前模型支持图片输入';
    } else if (r?.verdict === 'no-vision' && vm && rv?.verdict === 'vision') {
      vhint.textContent = `⚠️ 主模型不支持图片输入，识图模型「${vm}」可处理图片`;
    } else if (r?.verdict === 'no-vision') {
      vhint.textContent = '🚫 当前模型不支持图片输入';
    } else {
      vhint.textContent = '';
    }
  }
  syncVisionSwitch(c.api.provider, c.api.model);

  // 「扫描视觉能力」按钮已按需求删除（2026-09-17）。
  // 视觉能力数据仍由内置视觉表 + 模型目录徽标提供；后端 /api/vision/scan
  // 端点保留（无 UI 入口），SSE vision-scan 事件监听保留兜底。

  // 模型目录“支持图片输入/不支持图片输入”徽标开关
  function applyShowVision() {
    const show = state.config?.ui?.showVision !== false;
    $$('.vbadge').forEach((el) => { el.style.display = show ? '' : 'none'; });
  }
  applyShowVision();

  // ── 人设区块事件 ──
  const personaPick = $('#cfg-persona-pick');
  function currentPersonaId() {
    // ⚠️（2026-10-16 外部审查 #10）原实现读 `$('#cfg-roletext')?.value` —— 那个输入框
    //    早已随人设编辑器搬进弹窗、不在 DOM 里，于是**恒返回空串**：删除按钮永远不显示、
    //    "当前人设"提示永远为空，人设相关的状态判定全部静默失真。
    //    改为按**已保存配置**的 roleText 比对 —— 与 06-settings-render.js 渲染
    //    "当前人设名"用的是同一个口径（`c.persona?.roleText`），两处不会再分叉。
    const roleText = String(state.config?.persona?.roleText ?? '');
    const found = Object.entries(state.personaTemplates || {})
      .find(([, p]) => String(p.text ?? '') === roleText);
    return found ? found[0] : '';
  }
  function syncPersonaButtons() {
    const id = currentPersonaId();
    const tpl = state.personaTemplates[id];
    const isCustom = id.startsWith('custom_');
    const delBtn = $('#del-persona-btn');
    if (delBtn) delBtn.classList.toggle('hidden', !isCustom);
    const hint = $('#persona-pick-hint');
    if (hint) hint.textContent = tpl ? (tpl.builtin ? '内置人设' : '自定义人设') : '';
  }
  if (personaPick) {
    personaPick.addEventListener('click', () => openPersonaPicker());
  }
  const newPersonaBtn = $('#new-persona-btn');
  if (newPersonaBtn) newPersonaBtn.addEventListener('click', () => openPersonaCreateModal());
  const delPersonaBtn = $('#del-persona-btn');
  if (delPersonaBtn) delPersonaBtn.addEventListener('click', async () => {
    const id = currentPersonaId();
    if (!id.startsWith('custom_')) return;
    const tpl = state.personaTemplates[id];
    if (!tpl) return;
    // ⚠️（2026-10-10 r86 修 P2）删除人设 → danger:true
    if (!await qaConfirm({
      danger: true,
      confirmText: '删除人设',
      message: `确定删除自定义人设「${tpl.name}」？`
    })) return;
    try {
      await api(`/api/persona-templates/${id}`, { method: 'DELETE', body: '{}' });
      // UI-19：这三处原本是裸赋值 —— 元素不在 DOM（视图未渲染/结构变化）时直接抛
      // TypeError，把已经成功的 DELETE 当成失败处理。全部补上存在性守卫。
      const roleEl = $('#cfg-roletext');
      const rulesEl = $('#cfg-customrules');
      if (roleEl) roleEl.value = state.personaTemplates.xiaojingyu?.text || '';
      if (rulesEl) rulesEl.value = '';
      // 删除 = 表单值被程序化改回默认人设：同样派发 input 触发自动保存，
      // 否则"删完切走"后配置里还是被删掉的那套角色设定（保存从未发起）。
      $('#cfg-roletext')?.dispatchEvent(new Event('input', { bubbles: true }));
      await loadSettings();
    } catch (e) {
      // UI-19：同上，提示条元素缺席时不能让异常吞掉真实错误
      const hintEl = $('#persona-pick-hint');
      if (hintEl) hintEl.textContent = `删除失败：${e.message}`;
      else console.error('[persona] 删除失败：', e);
    }
  });
  
  syncPersonaButtons();

  // ── 白名单区块事件 ──
  const pickGroupsBtn = $('#pick-groups-btn');
  if (pickGroupsBtn) pickGroupsBtn.addEventListener('click', () => openWhitelistPicker('groups'));
  const pickFriendsBtn = $('#pick-friends-btn');
  if (pickFriendsBtn) pickFriendsBtn.addEventListener('click', () => openWhitelistPicker('friends'));

  // ── 按会话独立人设 ──
  // 唯一真相是隐藏 input 里的 JSON（与分群档位滑条同一套做法）：
  // ── 人设页：统一/分会话切换 + 分会话按钮网格 ──
  // 统一开关：切显隐（不触发保存——display 切换不是配置变化，真正的值在 checkbox 上）。
  const personaUnifiedChk = $('#cfg-persona-unified');
  if (personaUnifiedChk) personaUnifiedChk.addEventListener('change', () => {
    const ub = $('#persona-unified-box');
    const pb = $('#persona-perchat-box');
    if (ub) ub.style.display = personaUnifiedChk.checked ? '' : 'none';
    if (pb) pb.style.display = personaUnifiedChk.checked ? 'none' : '';
  });
  // 分会话按钮：点开独立人设模态框（写回隐藏 JSON → 自动保存）
  // root 判空：DOM 测试环境里 #persona-perchat-box 可能不在场（统一模式渲染时它存在，
  // 但旧测试快照可能没这个节点——$$ 对 null root 直接抛错）
  const perChatBox = $('#persona-perchat-box');
  if (perChatBox) $$('.persona-chat-btn', perChatBox).forEach((btn) => {
    btn.addEventListener('click', () => openPerChatPersonaModal(btn.dataset.chat));
  });
  // 人设编辑入口：两个模式各一个按钮（统一模式=「编辑人设」，分群模式=「全局人设设置」），
  // 打开的是同一个弹窗 —— 所以用一个函数绑两次，别让哪个模式漏掉入口。
  $('#open-global-persona-btn')?.addEventListener('click', () => openGlobalPersonaModal());
  $('#open-persona-editor-btn')?.addEventListener('click', () => openGlobalPersonaModal());
  // 群名异步补显：按钮文字先显示"群 号"，拉到群名后替换
  api('/api/onebot/groups').then((d) => {
    const names = new Map((d.groups || []).map((g) => [String(g.id), g.name]));
    if (perChatBox) $$('.persona-chat-btn', perChatBox).forEach((btn) => {
      const m = /^group:(\d+)$/.exec(String(btn.dataset.chat || ''));
      if (!m) return;
      const n = names.get(m[1]);
      if (!n) return;
      const hasDot = btn.textContent.includes('●');
      btn.textContent = hasDot ? `${n} ●` : n;
    });
  }).catch(() => {});

  // ── 检查更新（桌面端区块） ──
  const curVerEl = $('#update-current');
  if (curVerEl) {
    api('/api/version').then((d) => { curVerEl.textContent = `v${d.version || '?'}`; })
      .catch(() => { curVerEl.textContent = ''; });
  }
  const checkUpdateBtn = $('#check-update-btn');
  // ⚠️ 结构必须**稳定**（C1，2026-11-12 审查）：以前「一键更新」按钮与「去下载」
  // 链接是写进 #update-hint 的 innerHTML 里的，而进度轮询每 1 秒用 setHint()
  // 覆盖一次 innerHTML —— 第一次轮询（1 秒内）就把这两个节点从 DOM 上抹掉了：
  // 更新失败后既不能重试也不能去下载，applyBtn.disabled = false 作用在一个
  // 已经游离的节点上（用户看到按钮一直是灰的）。
  // 现在 #update-hint 里常驻「文字 span + 按钮 + 链接」：
  //   · setHint() 只改 #update-hint-text 的文字；
  //   · 按钮/链接只改 disabled 与显隐，永不参与覆盖。
  // ⚠️ 而且**每次都按 id 重新查**（P3-5，2026-11-12 QA 回归）：renderSettings()
  // 会整段重建 DOM，缓存下来的节点在重渲染后就游离了 —— 后面所有 setHint /
  // disabled 都写进了不显示的旧节点，界面看起来"卡在 8%"再也不动。
  const hintTextEl = () => document.getElementById('update-hint-text');
  const applyBtnEl = () => document.getElementById('apply-update-btn');
  const dlLinkEl = () => document.getElementById('update-download-link');
  const setHint = (text) => { const el = hintTextEl(); if (el) el.textContent = String(text ?? ''); };
  const setHintHtml = (html) => { const el = hintTextEl(); if (el) el.innerHTML = String(html ?? ''); };
  const setApplyDisabled = (disabled) => { const btn = applyBtnEl(); if (btn) btn.disabled = !!disabled; };
  const showUpdateActions = (on) => {
    const btn = applyBtnEl();
    if (btn) btn.style.display = on ? '' : 'none';
    const link = dlLinkEl();
    if (link) link.style.display = on ? '' : 'none';
  };
  // 事件委托到 #update-hint 容器上：容器本身不参与覆盖（只改它内部的文字 span），
  // 重渲染后重新绑定也只挂一次，不需要在每轮渲染里重新给按钮挂监听。
  const cancelBtnEl = () => document.getElementById('cancel-update-btn');
  const setCancelVisible = (on) => { const b = cancelBtnEl(); if (b) b.style.display = on ? '' : 'none'; };
  const updateHintBox = document.getElementById('update-hint');
  if (updateHintBox) {
    updateHintBox.addEventListener('click', async (event) => {
      const target = event.target;
      if (!target) return;
      // 轮询期间的「取消更新」入口。必须真的调后端 cancel：
      // 旧实现只置本地标志，流水线继续下载/写 pending/拉助手，用户以为取消，
      // 之后正常退出应用时更新仍会执行。
      if (target.id === 'cancel-update-btn') {
        if (target.disabled) return;
        // 2026-12-12（P2-8）：原来换成「取消中…」→ 按钮从「取消更新」4 字变 4 字但
        // 字形不同、宽度不等，「一键更新 / 去下载」被推着横跳。改走加载态契约。
        qaBtnBusy(target, true);
        let r = null;
        try {
          r = await api('/api/update-apply/cancel', { method: 'POST', timeoutMs: 8000 });
        } catch (e) {
          r = { ok: false, error: String(e?.message || e) };
        }
        // 无论后端是否成功，都停止本轮自动退出/轮询：取消失败时更不能让
        // ready 分支的 3 秒倒计时把应用退掉 —— 用户已经明确表达“不要现在更新”。
        // 复位放在 setCancelVisible(false) 之前：按钮只是被隐藏、节点还在，
        // 不复位的话下一轮更新重新显示它时仍停在 spinner + disabled。
        qaBtnBusy(target, false);
        qaUpdateCancel = true;
        if (qaUpdateWake) qaUpdateWake();
        setCancelVisible(false);
        showUpdateActions(true);
        setApplyDisabled(false);
        if (r && r.ok === false) {
          setHint(`取消失败：${r.error || '更新助手已在等待退出'}。已停止本次自动退出；`
            + '请不要退出应用（退出后助手仍可能继续更新），保持运行等助手超时或联系维护者。');
        } else {
          setHint('更新已取消，应用未关闭。可重试或改用「去下载」手动安装。');
        }
        return;
      }
      if (target.id !== 'apply-update-btn') return;
      runApplyUpdate({ applyBtn: target });
    });
  }

  if (checkUpdateBtn) checkUpdateBtn.addEventListener('click', async () => {
    checkUpdateBtn.disabled = true;
    setHint('检查中…');
    const data = await runUpdateCheck({ manual: true });   // 手动：即使关过浮窗也再弹一次
    if (!data) {
      setHint('检查失败：网络不可达');
    } else if (!data.ok) {
      setHint(`检查失败：${data.error || '未知错误'}`);
    } else if (data.hasUpdate) {
      // 有新版：优先「一键更新」（应用内下载→校验→重启后自动替换，2026-11-12 方案 A+B）。
      // 「去下载」链接保留兜底：自更新服务不可用 / 用户想手动来。
      const link = dlLinkEl();
      if (link && data.url) link.href = data.url;
      showUpdateActions(true);
      setApplyDisabled(false);
      setHintHtml(`发现新版本 <b>v${esc(data.latest)}</b>（当前 v${esc(data.current)}）`);
    } else if (data.stale) {
      // 更新源落后于当前安装：这不是"已是最新"，而是"服务器上的 version.json 没推进，
      // 所以新版本永远提示不出来"。服务端 2026-10-23 就算出了 stale / staleHint 并在
      // 日志里告警过，但这一直没接到界面上 —— 维护者发完版回来点「检查更新」，看到
      // 「已是最新」只会怀疑流水线坏了，却看不出真正原因（2026-11-15 补）。
      showUpdateActions(false);
      setHint(data.staleHint
        || `更新源版本（v${data.latest}）低于当前安装（v${data.current}）：服务器上的 version.json 尚未推进，因此不会提示更新`);
    } else {
      showUpdateActions(false);
      setHint(`已是最新（v${data.current}）`);
    }
    checkUpdateBtn.disabled = false;
  });

  // ── 一键更新：调 /api/update-apply → 轮询 status → 就绪后请求退出（助手进程完成替换并重启）──
  // 进度只在设置页提示行上就地展示，不弹窗：更新是用户主动触发的一次性动作，
  // 离开页面也不影响后端继续跑（job 状态在服务闭包里，回来还能看到结果）。
  // ⚠️ setHint 是 textContent 写入（见上方的稳定结构说明），所以这里**不要**再套
  //    esc()：那会把引号之类转成实体、以字面量显示出来。
  async function runApplyUpdate({ applyBtn = null } = {}) {
    // P2：一键更新会下载并在就绪后自动关闭应用重启，属不可逆操作 → 先 danger 确认。
    // 取消走下面的「取消更新」按钮（轮询期间可见），确认框本身也提供反悔机会。
    if (!await qaConfirm({
      danger: true,
      confirmText: '开始更新',
      message: '确定现在更新？\n将下载最新版本、校验完成后自动关闭应用并重启以完成安装。\n过程中请勿强制关机，聊天数据不会丢失。'
    })) return;
    qaUpdateCancel = false;
    // 可被取消的 sleep：取消时立即唤醒，不必干等满 1 秒才响应
    const qaUpdateSleep = (ms) => new Promise((resolve) => {
      const timer = setTimeout(() => { qaUpdateWake = null; resolve(); }, ms);
      qaUpdateWake = () => { clearTimeout(timer); qaUpdateWake = null; resolve(); };
    });
    // ⚠️ 按钮状态每次重新查节点（P3-5）：applyBtn 可能是重渲染前抓到的游离节点，
    //    写它的 disabled 用户看不见。轮询里也每轮压一次 —— 中途重渲染后按钮会变回可点。
    if (applyBtn) applyBtn.disabled = true;
    setApplyDisabled(true);
    try {
      const start = await api('/api/update-apply', { method: 'POST', timeoutMs: 15000 });
      if (!start.ok) {
        setHint(`更新失败：${start.error || '未知错误'}`);
        setApplyDisabled(false);
        return;
      }
    } catch (e) {
      setHint(`更新失败：${e?.message || '网络错误'}`);
      setApplyDisabled(false);
      return;
    }
    // 轮询上限 40 分钟（全量包 147MB 慢网也要兜得住），到点放弃并把按钮还回来。
    const deadline = Date.now() + 40 * 60 * 1000;
    while (Date.now() < deadline) {
      if (qaUpdateCancel) return;   // P2：用户点了「取消更新」
      await qaUpdateSleep(1000);
      if (qaUpdateCancel) return;
      let st = null;
      try { st = await api('/api/update-apply/status', { timeoutMs: 8000 }); } catch { continue; }
      if (!st || !st.ok) continue;
      setApplyDisabled(true);   // 重渲染可能把按钮变回可点，每轮压一次
      setCancelVisible(true);   // P2：重渲染可能重建取消按钮，每轮补一次显隐
      if (st.state === 'downloading') {
        const pct = st.total ? Math.round((st.received / st.total) * 100) : 0;
        const sizeTxt = st.total
          ? `${(st.received / 1048576).toFixed(1)} / ${(st.total / 1048576).toFixed(1)}MB`
          : `${(st.received / 1048576).toFixed(1)}MB`;
        setHint(`正在下载${st.mode === 'patch' ? '补丁' : '更新包'}… ${pct}%（${sizeTxt}）`);
      } else if (st.state === 'extracting' || st.state === 'validating' || st.state === 'preparing') {
        setHint(st.message || '正在准备更新…');
      } else if (st.state === 'idle') {
        // 服务端判定"已是最新"（常见于：检查更新走 version.json 缓存、apply 走
        // release API，两边版本短暂不同步）。没有这个分支 UI 会干等 40 分钟超时。
        setHint(st.message || '已是最新版本，无需更新');
        setCancelVisible(false);
        setApplyDisabled(false);
        return;
      } else if (st.state === 'error') {
        setHint(`更新失败：${st.error || '未知错误'}`);
        // 重渲染会把按钮/链接重置成隐藏，这里补一次"重新显示"——否则用户中途
        // 重渲染后既看不到重试按钮、也看不到「去下载」，只剩一行错误文字。
        showUpdateActions(true);
        setCancelVisible(false);
        setApplyDisabled(false);
        return;
      } else if (st.state === 'ready') {
        // P2：就绪后先给 3 秒倒计时，期间「取消更新」仍可点，点则中止退出
        setHint('更新已就绪，3 秒后自动关闭应用并重启（点「取消更新」可中止）…');
        await qaUpdateSleep(3000);
        if (qaUpdateCancel) {
          setCancelVisible(false);
          setApplyDisabled(false);
          setHint('更新已取消，应用未关闭。可重试或改用「去下载」手动安装。');
          return;
        }
        setHint(`更新已就绪（v${st.latest}），正在退出应用 —— 助手进程稍后会自动重启新版…`);
        try {
          const q = await api('/api/app/quit', { method: 'POST', timeoutMs: 8000, keepalive: true });
          if (q && q.ok === false && q.hint) setHint(q.hint);
        } catch { /* 进程退出导致请求失败是预期 */ }
        return;
      }
    }
    setHint('更新超时（40 分钟未完成），请重试或改用「去下载」手动安装');
    showUpdateActions(true);
    setCancelVisible(false);
    setApplyDisabled(false);
  }

  // ── OneBot 区块事件 ──
  /* ── r100：一键启动 + 便携版管理（从旧 SnowLuma 页整体迁入）──
     2026-10-23：协议端解耦后，「一键启动」只剩**启动 QQ** 这一步 ——
     SnowLuma / NapCat 由用户自己装、自己启动，本软件不碰。
     状态模型：renderSettings 同步渲染、运行态是异步接口 → 下面 qbRefresh() 先拉
     /api/status + /api/qq-portable/status 存进 qb，再 qbPaint() 只改 quickbar 与
     「QQ 来源」块的文字/按钮态 —— **不重建表单**，这里的绑定不会因重渲染丢失
     （重渲染后 bindSettingsEvents 重跑，闭包和监听都是新的，也无叠加风险）。 */
  if ($('#quick-start-btn')) {
    const qb = { qqReady: false, qqRunning: false, protoUp: false, source: 'none', portableInstalled: false, connected: false };

    const qbPaint = () => {
      const text = $('#quick-start-text');
      const btn = $('#quick-start-btn');
      if (!btn) return;
      // 2026-12-12（P2-8）：一键启动链整段走 qaBtnBusy（原文案 + spinner）。
      // qbPaint 是这条链唯一的终态写手（它每次都重写 textContent / disabled），
      // 所以复位放这里：先撤掉 spinner 与 is-loading，再写终态文案 ——
      // 否则 textContent 会把注入的 .btn-spin / .btn-label 两个子节点一起抹掉，
      // 留下一个只有 is-loading 却没有 spinner 的半吊子状态。
      // qbPaint 只由这几条点击链调用（没有定时器），不会在链中途抢跑。
      qaBtnBusy(btn, false);
      btn.disabled = !!qb.connected;
      // 已连接是终态：老版里一键启动条连接后直接消失（只在未连接时渲染），
      // 设置页保留一个可见的锚点更稳 —— 但必须禁用，别让人以为还要再点什么。
      // ⚠️ 这一位由 qbRefresh 从 /api/status 读回来，三步链成功时也置位 ——
      //    否则成功后的 qbRefresh 会立刻把「已连接 ✓」覆盖回启动态文案（r100 探针 D4 抓到的）。
      if (qb.connected) {
        if (text) text.textContent = '机器人已连接，正常工作中 —— 状态与日志见「工具 → 连接」页';
        btn.textContent = '已连接 ✓';
        btn.disabled = true;
      } else if (!qb.qqReady) {
        if (text) text.textContent = '没找到可用的 QQ —— 装好新版 QQ（QQNT，官网下载即可）后点右边重新检测';
        btn.textContent = '重新检测 QQ';
      } else if (!qb.qqRunning) {
        if (text) text.textContent = qb.source === 'local'
          ? '已用上你电脑里的 QQ —— 点一下直接启动，机器人会另开一个窗口登录'
          : '点一下启动机器人用的 QQ（更推荐用你电脑里已装的 QQ）';
        btn.textContent = '启动机器人的 QQ';
      } else if (!qb.protoUp) {
        if (text) text.textContent = 'QQ 已启动，但协议端没在运行 —— SnowLuma / NapCat 需要你自己启动';
        btn.textContent = '重新检查';
      } else {
        if (text) text.textContent = '协议端在运行 —— 正在等机器人上线…';
        btn.textContent = '等待连接…';
      }
      // 「QQ 来源」块：按状态显隐按钮 + 一句话现状
      const stateEl = $('#qq-portable-state');
      if (stateEl) stateEl.textContent = !qb.portableInstalled
        ? (qb.source === 'none' ? '未检测到 QQ，也没装独立副本 —— 先装一个新版 QQ（QQNT）'
          : '未装独立副本 —— 当前直接用你电脑里已装的 QQ ✓')
        : (qb.qqRunning ? `独立副本 QQ 运行中（pid ${qb.pid ?? '—'}）` : '已装独立副本，未运行');
      const pStart = $('#qq-portable-start-btn');
      if (pStart) pStart.style.display = qb.portableInstalled ? '' : 'none';
      const pInstall = $('#qq-install-btn');
      if (pInstall) pInstall.style.display = qb.portableInstalled ? 'none' : '';
    };

    const qbRefresh = async () => {
      try {
        const [st, q] = await Promise.all([
          api('/api/status').catch(() => null),
          api('/api/qq-portable/status').catch(() => null)
        ]);
        if (!st) {
          const stateEl = $('#qq-portable-state');
          if (stateEl) stateEl.textContent = '状态读取失败（后端没有应答）';
          // 别把 quickbar 永远停在“正在读取…”+ disabled：给用户一个能点的重试。
          const text = $('#quick-start-text');
          if (text) text.textContent = 'QQ 状态读取失败 —— 点右边重新检测（仍失败就去看「工具 → 连接」）';
          const btn = $('#quick-start-btn');
          if (btn) { btn.disabled = false; btn.textContent = '重新检测'; }
          return;
        }
        const qq = q || st.qqPortable || {};
        qb.qqReady = !!qq.ready;
        qb.qqRunning = !!qq.running;
        qb.pid = qq.pid ?? null;
        qb.source = qq.source || (qb.qqReady ? 'portable' : 'none');
        qb.portableInstalled = qq.portableInstalled !== undefined ? !!qq.portableInstalled : (qb.source === 'portable');
        qb.protoUp = !!st.protocol?.portOpen;
        qb.connected = !!st.onebot?.connected;
        qbPaint();
      } catch { /* 拉不到就保持占位文案，不打断设置页 */ }
    };

    // 「一键启动」：三步链与原 SnowLuma 页版逐行同源（启动链参数别改，14-chrome.js
    //   的「开始对话」按钮按同一套节奏走）。
    const quickStartBtn = $('#quick-start-btn');
    quickStartBtn.addEventListener('click', async () => {
      const btn = quickStartBtn;
      const hint = $('#quick-start-hint');
      // 2026-12-12（P2-8）：整条链统一走 01-base.css:759 的加载态契约 —— 原文案 +
      // spinner，宽度不变。链中途原来还会把文案换成「启动 QQ 中…」/「等待机器人上线…」
      // （分别比「启动机器人的 QQ」窄 / 宽），一换就把左侧那行说明文字拽着横跳；
      // 这两句信息本来就写在下面那行 hint 里，撤掉不丢信息。
      // 终态由 qbPaint() 统一收尾（它开头会先 qaBtnBusy(btn, false)）。
      qaBtnBusy(btn, true);
      if (hint) hint.textContent = '';
      try {
        // 步骤 0：没检测到 QQ → 重新检测（force=1 跳过 30s 探测缓存）
        if (!qb.qqReady) {
          if (hint) hint.textContent = '正在重新检测…';
          const r = await api('/api/qq-portable/status?force=1');
          if (r?.ready) {
            if (hint) hint.textContent = '✓ 检测到 QQ，可以启动了';
            qb.qqReady = true;
            qb.source = r.source || (qb.source === 'none' ? 'local' : qb.source);
            qbPaint();
            // 这是链**中途**的一次重画（刷新「QQ 来源」块与 quickbar 文案），后面
            // 还要接着启动 QQ —— qbPaint 开头会撤掉加载态，这里必须重新挂上。
            qaBtnBusy(btn, true);
          } else {
            if (hint) hint.textContent = '还是没检测到 —— 确认装的是新版 QQ（QQNT），装完再点一次';
            qaBtnBusy(btn, false);
          }
          return;
        }
        // 步骤 1：启动 QQ（local / portable 都走同一接口，后端按 source 分流）
        if (!qb.qqRunning) {
          if (hint) hint.textContent = 'QQ 启动中 —— 它不会自动弹窗，稍候到任务栏/托盘把窗口调出来登录/扫码';
          const r = await api('/api/qq-portable/launch', { method: 'POST', body: '{}' });
          if (!r.ok && !r.alreadyRunning) {
            if (hint) hint.textContent = `QQ 启动失败：${r.error}`;
            qbPaint();
            return;
          }
          qb.qqRunning = true;
          // 等 3 秒让 QQ 完全启动
          await new Promise((r2) => setTimeout(r2, 3000));
        }
        // 步骤 2（2026-10-23）：协议端不再由本软件启动。没在跑就明确告诉用户
        // 去哪儿装 / 怎么启动 —— 在这里干等 5 分钟只会让人以为程序坏了。
        const st2 = await api('/api/status').catch(() => null);
        if (!st2?.protocol?.portOpen) {
          qb.protoUp = false;
          if (hint) hint.textContent = 'QQ 已启动，但协议端没在运行 —— 到「工具 → 连接」页按指引启动 SnowLuma 或 NapCat（本软件不再自带协议端）';
          qbPaint();
          return;
        }
        qb.protoUp = true;
        // 步骤 3：等待 OneBot 连接
        // ⚠️（2026-10-17）旧实现只等 **30 秒** 就报「连接超时」—— 而这 30 秒里
        //   用户很可能**还没扫码登录**（首次登录本来就要一两分钟），后台的注入循环
        //   其实还在跑整整 6 分钟。小白看到"超时"就以为失败，回去再点一次，
        //   于是又来一轮启动链，越点越乱。现在：最多等 5 分钟，并且每隔十几秒
        //   把"正在等什么、你现在该做什么"写清楚 —— 等待期间不需要任何操作。
        // 2026-12-12（P2-8）：原来这里会把文案换成「等待机器人上线…」（比
        // 「启动机器人的 QQ」宽两个字），整行横跳。加载态已由链开头的 qaBtnBusy
        // 挂着（spinner + 原文案），"在等机器人上线"由下面每 16 秒刷新的 hint 讲。
        const WAIT_STEP_MS = 2000;
        const WAIT_MAX_MS = 5 * 60 * 1000;
        for (let waited = 0; waited < WAIT_MAX_MS; waited += WAIT_STEP_MS) {
          // 2026-10-23：用户切走页签/分区后按钮已不在 DOM，循环仍在每 2 秒打一次
          // /api/status（最多 5 分钟）。这里直接收尾，不再空转。
          if (!btn.isConnected) return;
          await new Promise((r2) => setTimeout(r2, WAIT_STEP_MS));
          const s = await api('/api/status').catch(() => null);
          if (s?.onebot?.connected) {
            if (hint) hint.textContent = '✅ 已连接！机器人开始工作';
            // ⚠️ 走 qbPaint() 落终态，别手写 btn.textContent —— 紧随其后的
            //    qbRefresh() 会重画一次，手写的字样会被覆盖（探针 D4 抓过这个）。
            qb.connected = true;
            qbPaint();
            qbRefresh();
            return;
          }
          // 每 ~16 秒刷新一次提示（别每秒改字，看着像在闪）
          if (hint && waited % 16000 < WAIT_STEP_MS) {
            const secs = Math.round(waited / 1000);
            hint.textContent = secs < 20
              ? '正在等机器人上线 —— 如果 QQ 还没登录，到 QQ 窗口里扫码登录'
              : `还在等（已 ${secs} 秒）—— 登录完 QQ 后会自动连上，不用再点这个按钮；状态见「工具 → 连接」页`;
          }
        }
        if (hint) {
          hint.textContent = '等了 5 分钟还没连上 —— 到「工具 → 连接」页看状态：'
            + '最常见是机器人 QQ 还没登录，或协议端的端口/令牌与这里不一致。';
        }
        qbPaint();
      } catch (e) {
        if (hint) hint.textContent = `启动失败：${e.message}`;
        qbPaint();
      }
    });

    // 「单独启动便携 QQ」（仅装了独立副本时显示）
    const pStartBtn = $('#qq-portable-start-btn');
    if (pStartBtn) pStartBtn.addEventListener('click', async () => {
      const btn = pStartBtn;
      const hint = $('#qq-portable-hint');
      btn.disabled = true;
      if (hint) hint.textContent = '';
      try {
        const r = await api('/api/qq-portable/launch', { method: 'POST', body: '{}' });
        if (hint) hint.textContent = r.alreadyRunning
          ? '便携 QQ 已在运行 ✓'
          : (r.ok ? '已启动 —— QQ 不会自动弹窗，到任务栏/托盘把窗口调出来登录' : `启动失败：${r.error}`);
      } catch (e) {
        if (hint) hint.textContent = `启动失败：${e.message}`;
      } finally {
        // P2：qbPaint 只改 display 不碰 disabled，这里不复位按钮会永久灰掉
        btn.disabled = false;
      }
      qbRefresh();
    });

    // 「装独立副本（可选）」：从本机 QQ 复制一份（1~2GB，分钟级），带进度轮询。
    // ⚠️ 判断"装没装完"要看 portableInstalled / setup.ok，**不能看 ready** ——
    //    本机有 QQ 时 ready 本来就是 true（r90 语义），用它会一进来就误判"装好了"。
    const pInstallBtn = $('#qq-install-btn');
    if (pInstallBtn) pInstallBtn.addEventListener('click', async () => {
      const btn = pInstallBtn;
      const hint = $('#qq-portable-hint');
      // 2026-12-12（P2-8）：原来换成「安装中…」→ 按钮从「装独立副本（可选）」9 字
      // 缩成 4 字，同一行的「单独启动便携 QQ」被拽着横跳。改走 01-base.css:759 的
      // 加载态契约：原文案 + spinner；复制进度本来就写在下面那行 hint 里。
      qaBtnBusy(btn, true);
      if (hint) hint.textContent = '正在从你电脑里的 QQ 复制一份 —— 请先完全退出 QQ（包括托盘图标）';
      try {
        const r0 = await api('/api/qq-portable/setup', { method: 'POST', body: '{}' });
        if (!r0.ok && !r0.alreadyInstalled) {
          if (hint) hint.textContent = r0.error || '安装失败';
        } else if (r0.alreadyInstalled) {
          if (hint) hint.textContent = '独立副本已装好 ✓';
        } else {
          // 后端已开始复制 → 每秒看一眼进度（上限 30 分钟）
          for (let i = 0; i < 1800; i++) {
            // 2026-10-23：同启动链 —— 切走后按钮脱离 DOM，别让这个每秒一次的
            // 进度轮询继续空转（上限 30 分钟）。
            if (!btn.isConnected) break;
            await new Promise((r) => setTimeout(r, 1000));
            const s = await api('/api/status');
            const setup = s.qqPortable?.setup;
            if (setup?.running) {
              if (hint) hint.textContent = `复制中 ${setup.done}/${setup.total}（${setup.step}）…预计几分钟`;
              continue;
            }
            if (setup?.error) { if (hint) hint.textContent = setup.error; break; }
            if (setup?.ok || s.qqPortable?.portableInstalled) { if (hint) hint.textContent = '✓ 独立副本装好了'; break; }
          }
        }
      } catch (e) {
        if (hint) hint.textContent = `安装失败：${e.message}`;
      }
      qaBtnBusy(btn, false);
      qbRefresh();
    });

    qbRefresh();
  }

  // ── 预览演示模式开关（「界面与应用」页 · 界面区块）──
  // 它不是配置项（不写进 config）：只切换 URL 的 #preview 哈希然后重载整个界面，
  // 00-preview.js 在启动时读这个哈希决定是否拦截 fetch 提供模拟数据。
  // stopPropagation：别让这次 change 冒泡到 #settings-form 触发与它无关的自动保存。
  const previewSw = $('#cfg-previewmode');
  if (previewSw) previewSw.addEventListener('change', (e) => {
    e.stopPropagation();
    if (previewSw.checked) location.hash = 'preview';
    else history.replaceState(null, '', location.pathname + location.search);
    location.reload();
  });

  // ── 数据管理区块事件 ──
  const openDataDirBtn = $('#open-datadir-btn');
  if (openDataDirBtn) openDataDirBtn.addEventListener('click', async () => {
    try {
      await api('/api/open-data-dir', { method: 'POST', body: '{}' });
    } catch (e) {
      // ⚠️（2026-10-17 N3）用户点一下按钮**什么都没发生**时，必须给出原因，
      //    否则会反复点击并以为功能坏了（数据目录打不开通常是后端未响应或
      //    系统没有文件管理器关联，两者用户都能自己处理）。
      console.error('打开数据目录失败:', e);
      qaAlert(`打开数据目录失败：${e?.message || e}`);
    }
  });

  const copyDataDirBtn = $('#copy-datadir-btn');
  if (copyDataDirBtn) copyDataDirBtn.addEventListener('click', async () => {
    const dir = String(state.dataDir || $('#cfg-datadir')?.value || '').trim();
    if (!dir || dir === '（加载中…）') { qaAlert('数据目录还没加载出来，请稍后再试'); return; }
    try {
      await navigator.clipboard.writeText(dir);
      const old = copyDataDirBtn.textContent;
      copyDataDirBtn.textContent = '已复制';
      setTimeout(() => { if (copyDataDirBtn.isConnected) copyDataDirBtn.textContent = old; }, 1500);
    } catch {
      qaAlert('复制失败：剪贴板不可用，请手动选中路径复制。');
    }
  });

  const imageCacheBtn = $('#clear-image-cache-btn');
  const imageCacheHint = $('#clear-image-cache-hint');
  if (imageCacheHint) {
    api('/api/image-cache/stats').then((s) => {
      if (!imageCacheHint.isConnected) return;
      const n = Number(s?.count) || 0;
      const mb = ((Number(s?.bytes) || 0) / 1048576).toFixed(1);
      imageCacheHint.textContent = n
        ? `当前 ${n} 张 / ${mb} MB。只删缓存图片，不影响聊天记录、记忆和表情库。`
        : '当前没有图片缓存。';
      if (imageCacheBtn) imageCacheBtn.disabled = n === 0;
    }).catch(() => { /* 统计失败不影响清理按钮本身 */ });
  }

  if (imageCacheBtn) imageCacheBtn.addEventListener('click', async () => {
    if (!await qaConfirm({
      title: '清理图片缓存',
      confirmText: '清理缓存',
      message: '只会删除 data/image-cache 下的缓存图片，不会删除聊天记录、长期记忆或表情库。\n\n下次看图时如果本地没有缓存，会重新从原地址下载。'
    })) return;
    const hint = $('#clear-image-cache-hint');
    imageCacheBtn.disabled = true;
    if (hint) hint.textContent = '清理中…';
    try {
      const r = await api('/api/image-cache/clear', { method: 'POST', body: '{}' });
      if (hint) hint.textContent = `✅ 已清理 ${Number(r.removed) || 0} 张，释放 ${((Number(r.bytes) || 0) / 1048576).toFixed(1)}MB`;
    } catch (e) {
      if (hint) hint.textContent = `清理失败：${e?.message || e}`;
    } finally {
      // 清理成功后缓存应为 0；若还有残留（个别文件被占用），保持按钮可用。
      const s = await api('/api/image-cache/stats').catch(() => null);
      const left = s ? Number(s.count) || 0 : 1;
      imageCacheBtn.disabled = left === 0;
    }
  });

  const resetDataBtn = $('#reset-data-btn');
  if (resetDataBtn) resetDataBtn.addEventListener('click', async () => {
    const hint = $('#reset-data-hint');
    if (resetInProgress) { qaAlert('数据已重置，本进程设置已冻结，请先重启应用'); return; }
    // 2026-11-25 修（P1）：在途保存可能在重置清盘之后才落盘，把旧配置写回去；
    //   先确保没有正在写的设置，再进入不可逆流程。
    if (saving) { qaAlert('设置正在保存，等这次写完再重置'); return; }
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    // ⚠️（2026-10-10 r86 修 P2）重置=删除全部用户数据 → danger:true + 危险色按钮文案
    if (!await qaConfirm({
      danger: true,
      title: '重置为初始形态',
      confirmText: '重置（删除全部数据）',
      message: '⚠️ 确定要重置为初始形态吗？\n\n此操作会删除所有用户数据：\n- 配置（API Key、模型、白名单）\n- 聊天记录\n- 长期记忆\n- 表情包库\n\n不可恢复！建议先备份 data/ 目录。'
    })) return;
    if (!await qaConfirm({
      danger: true,
      title: '再次确认',
      confirmText: '确认删除全部数据',
      message: '再次确认：真的要删除所有用户数据吗？'
    })) return;
    // 2026-12-06（P1）：从请求发出前就冻结，而不是等重置成功才冻结。
    // 否则重置删除数据期间，本页/其它标签页的保存仍可能把旧配置写回。
    resetInProgress = true;
    saveQueued = false;
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    try { if (typeof setConfigWriteFrozen === 'function') setConfigWriteFrozen(true); } catch { /* ignore */ }
    resetDataBtn.disabled = true;
    if (hint) hint.textContent = '重置中…';
    // 表单立即 inert + 持久横幅（重渲染也冲不掉）
    try {
      const form = document.querySelector('#settings-form');
      if (form) {
        form.setAttribute('inert', '');
        form.setAttribute('aria-disabled', 'true');
      }
      let banner = document.getElementById('qa-reset-frozen-banner');
      if (!banner) {
        banner = document.createElement('div');
        banner.id = 'qa-reset-frozen-banner';
        banner.setAttribute('role', 'alert');
        banner.style.cssText = 'position:sticky;top:0;z-index:50;margin:0 0 10px;padding:10px 14px;border-radius:8px;background:var(--warn-bg,#3a2f17);border:1px solid var(--warn-line,#6b561f);color:var(--fg,#e9eaec);font-weight:600';
        const host = form?.parentElement || document.querySelector('#view-settings');
        if (host) host.insertBefore(banner, form || host.firstChild);
      }
      banner.textContent = '⚠️ 正在重置数据：本进程设置已冻结，请等待完成。';
    } catch { /* 横幅失败不影响重置本身 */ }
    const unfreezeResetUi = () => {
      resetInProgress = false;
      try { if (typeof setConfigWriteFrozen === 'function') setConfigWriteFrozen(false); } catch { /* ignore */ }
      try {
        const form = document.querySelector('#settings-form');
        if (form) { form.removeAttribute('inert'); form.removeAttribute('aria-disabled'); }
        document.getElementById('qa-reset-frozen-banner')?.remove();
        settingsDirtyFields.clear();
        loadSettings().catch(() => {});
      } catch { /* ignore */ }
    };
    try {
      const r = await api('/api/reset-data', { method: 'POST', body: '{}' });
      if (r.ok) {
        // 冻结与表单 inert 已在请求前完成；这里只更新提示并清掉旧配置快照。
        if (hint) hint.textContent = '✅ 已重置，请重启应用（重置后不会再写回旧配置）';
        try {
          const banner = document.getElementById('qa-reset-frozen-banner');
          if (banner) banner.textContent = '⚠️ 数据已重置：本进程设置已冻结，现在修改任何选项都不会保存。请关闭应用并重新启动。';
        } catch { /* 横幅失败不影响重置本身 */ }
        settingsDirtyFields.clear();
        try {
          state.config = await api('/api/config');
          window.__settingsFormRev = Number(state.configRev) || 0;
        } catch { /* 重置已成功，拉不到新配置也不回写旧值 */ }
        setTimeout(() => {
          qaAlert('已重置为初始形态！\n\n请关闭应用并重新启动。');
        }, 500);
      } else {
        if (hint) hint.textContent = `重置失败：${r.error}`;
        unfreezeResetUi();
      }
    } catch (e) {
      if (hint) hint.textContent = `重置失败：${e.message}`;
      unfreezeResetUi();
    }
    resetDataBtn.disabled = false;
  });
}
