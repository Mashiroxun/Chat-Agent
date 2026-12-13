// 2026-12-11：设置 / 账号 UI 深审回归网（与「账号后端」子代理并行时的前端契约）。
// 覆盖：账号页连接表单自动保存、单账号牌堆、管理页焦点/错误反馈、就绪 chip 跳转、
// 壁纸页旧路径文案、设置卡片首卡。全部按源码契约断言，避免靠肉眼验收。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const UI = read('ui/app/21-account-switch.js');
const SETTINGS = read('ui/app/06-settings-render.js');
const EVENTS = read('ui/app/07-settings-events.js');
const CSS = read('ui/06-stage.css');
const WALLPAPER = read('ui/app/14-wallpaper.js');
const slice = (src, from, to) => {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `找不到起点：${from}`);
  const b = src.indexOf(to, a);
  assert.ok(b > a, `找不到终点：${to}`);
  return src.slice(a, b);
};

test('账号页连接表单有独立自动保存链，不再让通用空 patch 假报“已保存”', () => {
  const save = slice(EVENTS, 'async function accountsConnSave(', 'function accountsConnFlushNow(');
  assert.ok(save.includes("api('/api/config'"), '走 /api/config 落协议字段');
  assert.ok(save.includes('protocol: patch'), '只提交 protocol 片段');
  assert.ok(save.includes('keepalive: true'), '关窗前也能把最后的输入发出去');
  assert.ok(save.includes('连接设置保存失败'), '失败不能静默');
  assert.ok(save.includes("r.saved === false"), '磁盘没写成时不能闪“已保存”');
  assert.ok(slice(EVENTS, 'function accountsConnClearDirty(', 'async function accountsConnSave(')
    .includes("input.placeholder = '已保存，留空不修改'"), '令牌保存成功后回落成掩码占位');
  assert.ok(slice(EVENTS, 'function accountsConnRestoreDirty(', 'async function accountsConnSave(')
    .includes('settingsDirtyFields.set'), '保存失败要保留用户刚改的值');

  const bind = slice(EVENTS, "if (state.settingsSection === 'accounts' && $('#settings-accounts')) {",
    '// 输入框 id -> 搜索服务字段名');
  assert.ok(bind.includes("bindUrlField($('#cfg-wsurl'), 'wsUrl')"), '地址字段绑定账号页自动保存');
  assert.ok(bind.includes("bindUrlField($('#cfg-httpurl'), 'httpUrl')"), 'HTTP 地址同样处理');
  assert.ok(bind.includes("bindTokenField($('#cfg-obtoken'), 'accessToken')"), 'WS 令牌失焦保存');
  assert.ok(bind.includes("bindTokenField($('#cfg-obhttoken'), 'httpAccessToken')"), 'HTTP 令牌失焦保存');
  assert.ok(bind.includes('accountsConnValidUrl(key, v)'), '半截地址不能自动落盘');
  assert.ok(bind.includes('// 输入过程中不落盘'), '地址只在失焦/切换时提交，避免半截 ws://1 落盘');
  assert.match(EVENTS, /function accountsConnCaptureDom\(\)[\s\S]*?settings-accounts/, '切分区/关窗前读取仍聚焦的地址');
  assert.ok((bind.match(/e\.stopPropagation\(\)/g) || []).length >= 4,
    '必须拦掉 #settings-form 的通用保存，否则空 patch 会闪“已保存”');
  assert.ok(!bind.includes('saveConfig('), '不能再让通用 saveConfig 收集这组字段');

  const apply = slice(EVENTS, "const obApplyBtn = $('#settings-ob-apply')", '// 账号页的连接表单单独保存');
  const flushAt = apply.indexOf('await accountsConnFlushNow()');
  const applyAt = apply.indexOf("api('/api/protocol/apply'");
  assert.ok(flushAt >= 0, '显式重连前要先 flush 自动保存');
  assert.ok(applyAt > flushAt, 'flush 必须在 /api/protocol/apply 之前，避免旧地址在途中盖回');
  assert.ok(apply.includes('accountsConnClearDirty'), '显式 apply 成功要清掉对应脏字段');
  assert.ok(apply.includes('accountsConnMarkLocalConfigWrite'), 'apply 推进 configRev 后要记成本页写入');
  assert.ok(apply.includes('r.saved === false'), '显式 apply 也要如实提示“没写入磁盘”');

  const clear = slice(EVENTS, '// 2026-11-25 修（P2）：OneBot 令牌留空', "// 「保存并重连」");
  assert.ok(clear.includes('await accountsConnFlushNow()'), '清除令牌前也要先落地在途保存');
  assert.ok(clear.includes('accountsConnMarkLocalConfigWrite'), 'clear 后也不能被 doSave 误判成远端冲突');
});

test('单账号：badge 初始隐藏；收拢/展开时不可见卡不抢点击', () => {
  const badge = slice(UI, "var badge = document.createElement('button')", "avatar.setAttribute('role'");
  assert.ok(badge.includes('badge.hidden = true'), '首次 refresh 前按单账号处理，不闪徽章');
  assert.match(CSS, /\.qa-acc-fan:not\(\.open\) \.qa-acc-fan-card\s*\{\s*pointer-events:\s*none/,
    '收起过渡期间卡片不能继续接点击');
  assert.match(CSS, /body\.qa-acc-fan-open \.qa-acc-layer\s*\{\s*pointer-events:\s*none/,
    '展开后已淡出的叠层不能挡住点击');
  const stack = slice(UI, 'function renderStack()', '// ── 牌堆');
  assert.ok(stack.includes('var many = shown.length > 1'), '单账号不显示角标');
  assert.ok(stack.includes('badge.hidden = !many'), 'badge 显隐仍由可见账号数决定');
});

test('账号管理：空/失败列表有反馈；动作后焦点回到同一按钮，按钮有 busy 态', () => {
  assert.match(UI, /accountsLoad === 'error' \? '账号列表读取失败/);
  assert.match(UI, /accountsLoad === 'empty'/);
  const sig = slice(UI, 'function accountManageSig()', 'function updateSettingsScope()');
  assert.ok(sig.includes('accounts.length ? \'ok\' : accountsLoad'), '加载态变化也要触发列表重建，否则空表文案不更新');
  const busy = slice(UI, 'function restoreManageFocus()', 'async function onManageClick(');
  assert.ok(busy.includes('managePendingFocus'), '记住刚操作的行');
  assert.ok(busy.includes('window.qaBtnBusy(btn, true)'), '普通按钮要有 loading 态');
  assert.ok(busy.includes('restoreManageFocus()'), '动作结束要还焦点');
  assert.ok(busy.includes('data-acc-act="add"'), '行被移除时焦点落到“+ 添加账号”');
  const addFail = slice(UI, "if (act === 'add') {", 'if (!account) return;');
  const reasons = slice(UI, 'function accountReasonText(', 'function showAccountFailure(');
  assert.ok(reasons.includes("start: '账号启动失败，请查看日志'")
    && reasons.includes("window: '账号窗口打开失败，请重试'"),
    '管理页“+ 添加账号”失败原因要和牌堆 + 一样说清楚');
  assert.ok(addFail.includes('showAccountFailure'), '管理页 add 走统一 reason 文案');
  const rename = slice(UI, "if (act === 'rename') {", "if (act === 'remove') {");
  assert.ok(rename.includes('名字不能为空'), '清空名字确认后要有反馈，不能静默什么都不做');
  const connect = slice(UI, "if (act === 'connect') {", "if (act === 'autostart') {");
  assert.ok(connect.includes('showAccountFailure'), '接入 QQ 失败要提示');
  assert.ok(UI.includes('class="acc-manage-empty" role="status"'), '空/失败状态要让读屏能播报');
});

test('牌堆关闭焦点不落 body；卡 aria-label 用账号显示名', () => {
  const close = slice(UI, 'function closeFan(', 'function onViewportChange(');
  assert.ok(close.includes('lastFocus !== document.body'), 'body 不能作为焦点落点');
  assert.ok(close.includes('lastFocus.isConnected !== false'), '已重建的旧节点不能作为落点');
  assert.ok(close.includes(': avatar'), '兜底到头像');
  const render = slice(UI, 'function renderFan()', 'function positionFan(');
  assert.ok(render.includes("esc(accountDisplayName(a) + ' · ' + sub)"), '主账号读屏名要和视觉名一致');
  assert.ok(!render.includes("esc(a.name + ' · ' + sub)"), '不能再用本地 name 覆盖主账号昵称');
  const key = slice(UI, 'function onFanKeyDown(', 'function onFanClick(');
  assert.ok(key.includes('fan.contains(document.activeElement)'), '焦点离开牌堆后方向键不能把焦点拽回');
});

test('账号页定位：滚到连接小节后把焦点落到标题，不悬空', () => {
  const open = slice(UI, 'function openAccountSection(', 'window.qaRenderAccountsSection');
  assert.ok(open.includes("el.setAttribute('tabindex', '-1')"), '标题临时可聚焦');
  assert.ok(open.includes('el.focus({ preventScroll: true })'), '滚动后焦点落在小节标题');
});

test('单账号 banner 只提示“只有主账号”；多账号才提示“配置其它账号”', () => {
  const render = slice(UI, 'function renderAccountsSection()', 'function findManagedAccount(');
  assert.ok(render.includes('accountsBannerHint()'), '首帧/刷新都走同一份提示逻辑');
  const hint = slice(UI, 'function accountsBannerHint()', '// 动作按钮在等待期间');
  assert.match(hint, /accountsHasOther\(\)/, '只有真实子账号才把 hasOther 置真');
  assert.ok(hint.includes('现在只有主账号'), '单账号文案');
  assert.ok(hint.includes('正在读取账号列表'), '列表未回来时不能先误报“只有主账号”');
  assert.ok(hint.includes('点上方「+ 添加账号」'), '添加按钮在 banner 上方，方向词不能写反');
  assert.ok(!hint.includes('点下方「+ 添加账号」'), '旧方向词已清除');
  assert.ok(hint.includes('要配置其它账号'), '多账号文案');
  assert.ok(render.includes('回到本页的连接区'), '接入 QQ 的落点是本页连接区，不是工具页');
});

test('账号管理列表：长名字省略，不把「当前 / 不自启」标签顶出可视区', () => {
  assert.ok(UI.includes('class="acc-manage-name-t"'), '名字单独包一层可收缩的 span');
  assert.match(CSS, /\.acc-manage-name-t\s*\{[^}]*min-width:\s*0/);
  assert.match(CSS, /\.acc-manage-name-t\s*\{[^}]*text-overflow:\s*ellipsis/);
});

test('牌堆定位同时夹水平与垂直窗口边缘', () => {
  const pos = slice(UI, 'function positionFan()', 'function openFan(');
  assert.ok(pos.includes('window.innerWidth - span'), '水平夹取');
  assert.ok(pos.includes('window.innerHeight - cardH'), '垂直夹取，矮窗口不探出底边');
});

test('就绪 chip：已经在账号分区时也滚到当前账号的连接小节', () => {
  assert.match(SETTINGS, /rsScrollTargets = \{ accounts: 'settings-onebot'/);
  assert.match(SETTINGS, /rsScrollTo\(rsScrollTargets\[sec\]\)/);
  assert.match(SETTINGS, /scrollIntoView\(\{ behavior: 'smooth', block: 'start' \}\)/);
  assert.match(SETTINGS, /const focusTarget = \(el\) =>/, '切换后侧栏重建，焦点要有落点');
  // 搜索直达的目标可能是 h3 / 容器；不补 tabindex 时 focus() 是空操作，
  // 键盘用户跳过去仍然没有落点。
  assert.match(EVENTS, /el\.setAttribute\('tabindex', '-1'\)/, '搜索高亮要能把焦点落到标题/容器');
  assert.match(EVENTS, /input, select, textarea, button, a\[href\], \[tabindex\]/, '原生可聚焦控件不加 tabindex');
  assert.match(EVENTS, /SS_TARGET_FALLBACKS/, '首次配置时目标按钮不存在要有兜底');
  assert.match(EVENTS, /'open-model-config-btn': \['open-model-manage-btn', 'fg-start', 'settings-api'\]/,
    '模型入口的搜索目标要兼容未配置形态');
  assert.match(EVENTS, /form\.scrollTo\(\{ top: 0, behavior: 'smooth' \}\)/,
    '无具体 target 的搜索结果也要回到分区顶部');
  assert.match(EVENTS, /const focusHighlight = \(el\) =>/, '健康卡跳转也要给焦点落点');
  assert.match(EVENTS, /focusHighlight\(\$\('#settings-allow'\) \|\| \$\('#settings-form'\)\)/,
    '白名单跳转落到标题而不是整页容器');
});

test('账号页地址自动保存只收完整 URL，半截地址不落盘', () => {
  const src = slice(EVENTS, 'function accountsConnValidUrl(', 'function accountsConnClearDirty(');
  const valid = new Function(`${src}\nreturn accountsConnValidUrl;`)();
  assert.equal(valid('wsUrl', 'ws://127.0.0.1:3001'), true);
  assert.equal(valid('wsUrl', 'wss://example.com/onebot'), true);
  assert.equal(valid('wsUrl', 'ws://'), false, '半截 ws:// 不能保存');
  assert.equal(valid('wsUrl', 'http://127.0.0.1:3001'), false, 'WS 字段不接受 http');
  assert.equal(valid('httpUrl', 'http://127.0.0.1:3000'), true);
  assert.equal(valid('httpUrl', 'ws://127.0.0.1:3000'), false);
});

test('设置卡片切分函数：账号页首卡不会丢外壳，列表 + 连接 = 两张卡', () => {
  const src = slice(SETTINGS, 'function settingsCards(html) {', 'function renderApiSection(');
  const escStub = (v) => String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const settingsCards = new Function('SETTINGS_CARD_HELP', 'SETTINGS_HELP_LIVE', 'esc',
    `${src}\nreturn settingsCards;`)({}, new Map(), escStub);
  const html = settingsCards('<h3 id="settings-accounts">账号管理</h3><p>列表</p>'
    + '<h3 id="settings-onebot">连接 QQ（启动与登录）</h3><p>表单</p>');
  assert.ok(html.trimStart().startsWith('<section class="set-card"><h3 id="settings-accounts">'),
    '第一张卡从 h3 外壳开始，不能被 lead 吞掉');
  assert.equal((html.match(/class="set-card"/g) || []).length, 2, '账号页正好两张卡');
  assert.ok(html.includes('<h3 id="settings-onebot">'), '连接卡独立保留');
});

test('可见文案里的旧菜单名已跟上当前 IA（聊天与权限 / 能力与工具）', () => {
  const CHROME = read('ui/app/14-chrome.js');
  assert.ok(!CHROME.includes('先去「设置 → 聊天」'), '白名单空态指向“聊天与权限”');
  assert.ok(!CHROME.includes('总开关在「设置 → 聊天」'), '会话列表提示指向“聊天与权限”');
  assert.ok(CHROME.includes('先去「设置 → 聊天与权限」'));
  assert.ok(!SETTINGS.includes('（去 设置 → 工具与技能 开启）'), '技能卡提示指向“能力与工具”');
  assert.ok(SETTINGS.includes('（去 设置 → 能力与工具 开启）'));
});

test('连接区状态读取失败时可重试，不卡死在“正在读取…”', () => {
  const qb = slice(EVENTS, 'const qbRefresh = async () => {', '// 「一键启动」：三步链');
  assert.ok(qb.includes('QQ 状态读取失败'), '状态失败要明确告知');
  assert.ok(qb.includes("btn.textContent = '重新检测'"), '给一个可点的重试按钮');
  assert.ok(qb.includes('btn.disabled = false'), '不能一直 disabled');
});

test('账号页 flush 只走独立链，不再触发通用 doSave 的假保存', () => {
  const src = slice(EVENTS, 'function flushSettingsSaves()', '// ── 设置搜索面板');
  const calls = { generic: 0, capture: 0, flush: 0 };
  const make = (section) => new Function(
    'state', 'document', 'accountsConnCaptureDom', 'accountsConnFlushNow', 'settingsFlushHandlers', 'console',
    `${src}\nreturn flushSettingsSaves;`
  )(
    { settingsSection: section },
    { getElementById: () => null },
    () => { calls.capture += 1; },
    () => { calls.flush += 1; },
    [() => { calls.generic += 1; }],
    console
  );
  make('accounts')();
  assert.equal(calls.capture, 1, '账号页仍要采集连接字段');
  assert.equal(calls.flush, 1, '账号页仍要 flush 独立链');
  assert.equal(calls.generic, 0, '账号页不能再调用通用 settingsFlushHandlers（空 patch doSave）');
  make('api')();
  assert.equal(calls.generic, 1, '其它分区仍走通用 flush');
});

test('settingsSavePending 纳入账号连接 pending/链，apply/clear 写入会同步 configLocalRev', () => {
  const pendingSrc = slice(EVENTS, 'function accountsConnBusyNow()', 'function accountsConnFormStale(')
    + slice(EVENTS, 'function settingsSavePending()', '// 连续自动保存失败计数');
  const pending = new Function('saving', 'saveQueued', 'accountsConnBusy', 'accountsConnPending', 'accountsConnTimer',
    `${pendingSrc}\nreturn settingsSavePending;`)(
    false, false, 0, null, null);
  assert.equal(pending(), false, '空闲时不算保存中');
  assert.equal((() => {
    const fn = new Function('saving', 'saveQueued', 'accountsConnBusy', 'accountsConnPending', 'accountsConnTimer',
      `${pendingSrc}\nreturn settingsSavePending;`)(false, false, 1, null, null);
    return fn();
  })(), true, '在途链算保存中');
  assert.equal((() => {
    const fn = new Function('saving', 'saveQueued', 'accountsConnBusy', 'accountsConnPending', 'accountsConnTimer',
      `${pendingSrc}\nreturn settingsSavePending;`)(false, false, 0, { wsUrl: 'x' }, null);
    return fn();
  })(), true, '排队 patch 算保存中');
  assert.equal((() => {
    const fn = new Function('saving', 'saveQueued', 'accountsConnBusy', 'accountsConnPending', 'accountsConnTimer',
      `${pendingSrc}\nreturn settingsSavePending;`)(false, false, 0, null, 123);
    return fn();
  })(), true, '防抖定时器算保存中');

  const markSrc = slice(EVENTS, 'function accountsConnMarkLocalConfigWrite()', 'function accountsConnAfterSettle(');
  const win = { __settingsFormRev: 1 };
  const state = { configRev: 9, configLocalRev: 3 };
  const dirty = new Map();
  const mark = new Function('state', 'window', 'settingsDirtyFields',
    `${markSrc}\nreturn accountsConnMarkLocalConfigWrite;`)(state, win, dirty);
  mark();
  assert.equal(state.configLocalRev, 9, 'apply/clear 后本页写入要更新 configLocalRev');
  assert.equal(win.__settingsFormRev, 9, '无 dirty 时表单基线跟到最新 rev');
  win.__settingsFormRev = 1;
  dirty.set('#cfg-wsurl', { value: 'ws://127.0.0.1:3001' });
  mark();
  assert.equal(win.__settingsFormRev, 1, '有未保存输入时不能把基线推平');
});

test('CaptureDom 只采集 dirty 字段，远端更新后不拿旧 DOM 回写', () => {
  const src = slice(EVENTS, 'function accountsConnCollectDom(', 'async function accountsConnSave(');
  const fields = {
    'settings-accounts': {},
    '#cfg-wsurl': { value: 'ws://127.0.0.1:3001' },
    '#cfg-httpurl': { value: 'http://127.0.0.1:3000' },
    '#cfg-obtoken': { value: 'tok' },
    '#cfg-obhttoken': { value: '' }
  };
  const documentStub = { getElementById: (id) => fields[id] || null };
  const newCollect = (dirty, stale) => new Function(
    'document', 'state', 'settingsDirtyFields', 'accountsConnFormStale', 'accountsConnValidUrl', 'cleanSecretValue',
    `${src}\nreturn accountsConnCollectDom;`
  )(
    documentStub,
    { config: { protocol: { wsUrl: 'ws://old', httpUrl: 'http://old' } } },
    dirty,
    () => stale,
    (key, value) => /^(wss?|https?):\/\/\S+$/i.test(String(value || '')),
    (value) => String(value || '').trim()
  );
  const dirty = new Map();
  assert.equal(newCollect(dirty, false)({}), null, '本页没编辑时不能把 DOM 旧值当改动');
  dirty.set('#cfg-wsurl', { value: 'ws://127.0.0.1:3001' });
  dirty.set('#cfg-httpurl', { value: 'http://127.0.0.1:3000' });
  const patch = newCollect(dirty, false)({});
  assert.deepEqual(patch, { wsUrl: 'ws://127.0.0.1:3001', httpUrl: 'http://127.0.0.1:3000' });
  assert.equal(newCollect(dirty, true)({}), null, '服务端 rev 更新后旧 DOM 不得回写');
  assert.ok(fields['#cfg-obtoken'].value, '令牌默认不被 CaptureDom 读取');
});

test('接入 QQ 的 open-section 允许从头像接管焦点，搜索等待 deferred apply 完成', () => {
  const open = slice(UI, 'function openAccountSection(', 'window.qaRenderAccountsSection');
  assert.ok(open.includes("active.matches('input, textarea, select, [contenteditable=\"true\"]')"),
    '只避让正在输入的控件，头像/按钮可被 open-section 接管');
  assert.ok(open.includes('setTimeout(scrollToTarget, 2800)'), 'deferred 切区仍有一次晚兜底');
  assert.ok(SETTINGS.includes("dispatchEvent(new CustomEvent('qa-settings-section-applied'"),
    'applySettingsSection 要广播完成事件');
  assert.ok(EVENTS.includes('ssWaitSectionApplied'), '搜索直达要等 deferred apply 完成');
  assert.ok(EVENTS.includes("window.addEventListener('qa-settings-section-applied'"), '监听分区完成事件');
});

test('beforeunload 独立 keepalive 合并 dirty 地址，令牌只在非焦点时读取', () => {
  const collect = slice(EVENTS, 'function accountsConnCollectDom(', 'async function accountsConnSave(');
  assert.ok(collect.includes('allowTokens'), '关窗路径可带的令牌开关');
  assert.ok(collect.includes("document.activeElement === input"), '焦点在令牌框时绝不读半截输入');
  const beacon = slice(EVENTS, 'function accountsConnSendUnloadBeacon()', '// 关窗/刷新前把挂起的账号连接改动发出去');
  assert.ok(beacon.includes("fetch('/api/config'"), '独立发一次，不排到可能被卸载打断的链');
  assert.ok(beacon.includes('keepalive: true'), 'keepalive 才能活过卸载');
  assert.ok(beacon.includes('accountsConnCollectDom({ allowTokens: true })'), '合并当前 dirty 地址/已失焦令牌');
  assert.ok(beacon.includes('accountsConnPending'), '在途链的后续 patch 也要合并');
  const unload = slice(EVENTS, 'function accountsConnSendUnloadBeacon()', '/* ── 外观个性化');
  assert.ok(unload.includes('accountsConnSendUnloadBeacon()'), 'beforeunload 走独立 beacon');
});

test('switch 结果/busy 过渡态与后端 canAdd 权威接口', () => {
  const reason = slice(UI, 'function accountReasonText(', 'function showAccountFailure(');
  for (const key of ['busy', 'persist', 'not-found', 'stale', 'start', 'window']) {
    assert.ok(reason.includes(key + ':') || reason.includes("'" + key + "'"), '缺少 reason 文案：' + key);
  }
  const sw = slice(UI, 'async function requestAccountSwitch(', '// 动作按钮在等待期间');
  assert.ok(sw.includes('bridge.switchAccount(id)') && sw.includes('await'), '兼容 invoke 并等待结果');
  assert.ok(sw.includes('r.ok === false'), '失败 reason 不能静默');
  const row = slice(UI, 'function accountManageRow(', 'function accountManageRowsHtml(');
  assert.ok(row.includes('accountBusy(a)') && row.includes('accountBusyText(a)'), 'busy 行显示过渡态');
  assert.ok(row.includes("manageBtn('busy'"), 'busy 时动作按钮禁用');
  assert.ok(UI.includes('bridge.canAddAccount'), '上限点击前/刷新后用后端权威接口');
  assert.ok(UI.includes('backendCanAdd'), '后端 canAdd 结果参与渲染');
  assert.ok(UI.includes('registryStatus'), '注册表损坏/读失败有 UI 提示');
  assert.ok(/await refresh\(true\)/.test(UI), '动作结束后强制拉新列表，不复用旧轮询');
  assert.ok(/onAccountsChanged[\s\S]*?refresh\(true\)/.test(UI), '账号变更广播也强制刷新');
});

test('壁纸页不再指向不存在的「设置 → 界面 → 面板透明度」', () => {
  assert.ok(!WALLPAPER.includes('设置 → 界面 → 面板透明度'), '旧路径已不存在于设置菜单');
  assert.ok(WALLPAPER.includes('只影响观感，不改机器人行为'), '改成不指向具体菜单的准确说明');
});

test('设置卡片：账号页首卡 h3 不被 lead 吞掉，连接卡也带独立 help 键', () => {
  assert.ok(SETTINGS.includes('(`\\n${html}`).split'), '首卡保护仍在');
  assert.ok(SETTINGS.includes("'settings-accounts':"), '账号管理卡说明');
  assert.ok(SETTINGS.includes("'settings-onebot':"), '连接 QQ 卡说明');
  const sec = slice(SETTINGS, 'accounts: () => {', 'app: () =>');
  assert.ok(sec.includes('return list + renderOnebotSection(c)'), '列表 + 连接表单只拼一次');
  assert.ok(!sec.includes('renderOnebotSection(c) + renderOnebotSection(c)'), '不能重复连接卡');
});
