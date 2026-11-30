// 2026-11-20：UI 操作逻辑审查（第 19 轮）的回归网。
// 这轮修的都是渲染进程里的时序 / 状态问题，后端测试碰不到 —— 用"源码契约"钉住：
// 断言某段关键分支与保护性判断仍在，防止后续重构把它们悄悄删掉。
// 每个用例只校验**能证明该修复存在**的最小片段，不校验整段实现细节。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, 'ui/app', rel), 'utf8');
const slice = (src, from, to) => {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `找不到起点：${from}`);
  const b = src.indexOf(to, a);
  assert.ok(b > a, `找不到终点：${to}`);
  return src.slice(a, b);
};

test('设置：清除 API Key 跟随弹窗里当前选中的提供商（不用打开时的快照）', () => {
  const src = read('08-modals.js');
  const clearBlock = slice(src, "overlay.querySelector('#mc-apikey-clear')", '// 连通性测试');
  assert.ok(clearBlock.includes('const pid = mcKeyPid();'),
    '「清除」必须用 mcKeyPid()（与「显示」「保存」同源），否则会删掉旧提供商的 Key');
  assert.ok(!clearBlock.includes('const pid = c.api?.provider'),
    '「清除」不能回退到打开弹窗时的 c.api?.provider 快照');
  assert.ok(clearBlock.includes('delete input.dataset.revealedValue'),
    '清除后必须作废 revealedValue 缓存');
});

test('设置：Esc 收起下拉 = 消费该按键，不再连全屏页一起关', () => {
  const core = read('00-core.js');
  const esc = slice(core, "document.addEventListener('keydown', (e) => {\n      if (e.key !== 'Escape') return;", 'window.addEventListener(\'resize\'');
  assert.ok(esc.includes('if (!anySelOpen) return;'), '没有展开的下拉时不该干预 Esc');
  assert.ok(esc.includes('e.preventDefault();'), '收起下拉后必须标记 defaultPrevented');
});

test('白名单选择器：Esc 只在它是最上层遮罩时关闭', () => {
  const src = read('08-modals.js');
  const block = slice(src, 'const onPickerEsc = (e) => {', 'document.addEventListener(\'keydown\', onPickerEsc, true)');
  assert.ok(block.includes('__topModalOverlay() !== overlay'),
    '上面压着确认框时必须让路，否则 Esc 会把选择器一起关掉、勾选全丢');
});

test('设置：在途保存期间的 flush 记为补存，并推迟分区重建', () => {
  const ev = read('07-settings-events.js');
  const flush = slice(ev, 'function flushSave() {', '// 表单变动监听');
  assert.ok(flush.includes('const hadPending = !!saveTimer;'), 'flush 要先判断有没有挂起的防抖改动');
  assert.ok(flush.includes('if (hadPending) saveQueued = true;'), '在途保存期间必须记账补存');
  assert.ok(!flush.includes('if (saving) { scheduleSave(); return; }'), '不能再降级成 600ms 防抖');
  assert.ok(ev.includes('function settingsSavePending()'), '要能对外报告"有补存在排队"');
  assert.ok(ev.includes('runDeferredSettingsSwitch'), '保存结束后要兑现被推迟的分区切换');

  const rd = read('06-settings-render.js');
  assert.ok(rd.includes('function deferSettingsSwitch(id)'), '06 要能把分区切换推迟到补存之后');
  assert.ok(rd.includes('deferSettingsSwitch(el.dataset.section)'), '侧栏点击路径也要走推迟逻辑');
  assert.ok(rd.includes('deferSettingsSwitch(id)'), '程序化切换路径也要走推迟逻辑');
  assert.ok(rd.includes('deferredSwitchTimer'),
    '必须有 2.5s 兜底：配置 POST 没有超时，后端挂死时不能让切分区毫无反应');
});

test('引导「去配置」走统一的分区切换入口（先 flush 再绕过保存守卫）', () => {
  const src = read('18-onboarding.js');
  const jump = slice(src, 'function onboardingJump(jump) {', ' * 打开引导');
  assert.ok(jump.includes('switchSettingsSection(jump.section'),
    '同页跳分区必须复用 switchSettingsSection，不能直接 renderSettings()');
});

test('密钥「显示」按钮：读取失败要提示，不留未处理 rejection', () => {
  const src = read('07-settings-events.js');
  const block = slice(src, 'for (const [btnId, inputId] of pwdToggles) {', '// 输入框 id -> 搜索服务字段名');
  assert.ok(block.includes('try {') && block.includes('await fetchRealKey(inputId)'),
    'fetchRealKey 必须包在 try 里');
  assert.ok(block.includes('读取密钥失败'),
    '失败时要给出可读提示，不能点了毫无反应');
});

test('健康卡「测试一下」带请求超时', () => {
  const src = read('07-settings-events.js');
  const block = slice(src, "const r = await api('/api/providers/test-chat'", 'const res = r.result');
  assert.ok(block.includes('timeoutMs: 20000'),
    '模型端点挂起时按钮不能永久 disabled');
});

test('市场安装失败：列表重建过也要把按钮恢复成可重试', () => {
  const src = read('16-market.js');
  const fn = slice(src, 'async function installFromMarket(', '/* 轻量提示');
  assert.ok(fn.includes('let failed = false;'), '失败分支要能被 finally 识别');
  assert.ok(fn.includes('if (btn.isConnected)'), '节点还在时才直接改它');
  assert.ok(fn.includes('if (failed && !btn.isConnected)'), '节点被列表重建换掉时必须补一次重画');
  const delAt = fn.indexOf('mkInstalling.delete(lockKey);');
  const redrawAt = fn.indexOf('renderMarketList(kind);', delAt);
  assert.ok(delAt > 0 && redrawAt > delAt,
    '重画必须发生在释放安装锁之后，否则仍会画出「安装中…」');
});

test('市场：进页强制对齐一次暂存区草稿（删除后不再显示「待确认」）', () => {
  assert.ok(read('16-market.js').includes('refreshForgeDrafts(true)'),
    'loadMarket 收尾必须 force 刷新草稿缓存');
});

test('人设：操作后重画到当前可见宿主（会话设置右栏不能被写回隐藏页）', () => {
  const src = read('19-personas.js');
  const fn = slice(src, 'async function loadPersonasPage(opts) {', '/* ══');
  assert.ok(fn.includes('|| personaHostEl();'), '默认宿主必须是"当前可见"的那个，不能写死 #personas-page');
  assert.ok(fn.includes("(box.id !== 'personas-page')"),
    '宿主在会话设置右栏时 compact 必须跟着推断出来，否则整页布局塞进窄栏');
});

test('人机验证：fail 分支先 teardown 再接力，否则 loading 永久为 true', () => {
  const src = read('10a-captcha.js');
  const fail = slice(src, 'fail: () => {', 'getInstance: (i) => {');
  const teardownAt = fail.indexOf('teardown();');
  const startAt = fail.indexOf('start();');
  assert.ok(teardownAt > 0, 'fail 必须销毁实例');
  assert.ok(startAt > teardownAt, '必须先 teardown 再 start');
});

test('人设预览：关闭时作废在途请求，防止晚到响应弹回浮层', () => {
  const src = read('17-persona-market.js');
  const close = slice(src, 'function closePersonaPreview() {', '/* Esc 关预览');
  assert.ok(close.includes('personaPreviewSeq++;'),
    '关闭后晚到的预览响应必须被代际号挡掉');
});

test('上传：弹窗在验证码等待期被关闭后不再静默发布', () => {
  const src = read('09-community.js');
  const block = slice(src, "overlay.querySelector('#mu-pub-go')", '// 入口分流');
  assert.ok(block.includes('overlay._closingDone || !overlay.isConnected'),
    'captcha 之后必须确认弹窗还开着，否则会静默上传');
});

test('会话删除：只清"确实是被删这条"的选中态', () => {
  const src = read('02-sse-sessions.js');
  const block = slice(src, 'const deletingId = s.id;', 'state.sessions = (state.sessions || [])');
  assert.ok(block.includes('if (state.currentSessionId === deletingId)'),
    '在途期间用户新选中的会话不能被删除响应覆盖');
  assert.ok(block.includes('lastDetailFp = null;'), '清当前会话时指纹缓存也要一起清');
});

test('会话自动展开：账本先于 selectSession 推进（防同步递归）', () => {
  const src = read('15-chat-chrome.js');
  const fn = slice(src, 'function autoFoldTick() {', '// ── 生效 / 复位');
  const ledger = fn.indexOf('runSeen[s.id] = act;');
  const call = fn.indexOf('selectSession(s.id);');
  assert.ok(ledger >= 0 && call > ledger,
    'selectSession 会同步触发 renderSessionList/autoFoldTick，账本必须先写');
  assert.ok(!fn.includes('delete runSeen[s.id]'),
    '被暂停窗口跳过时不能删账本，否则会每轮重试并造成递归');
});

test('会话全屏页：右栏白板在列表到达后自愈', () => {
  const src = read('15-chat-chrome.js');
  const block = slice(src, 'window.renderSessionList = function () {', 'var rd = window.renderSessionDetail');
  assert.ok(block.includes('if (!st.chat) applyRight(true);'),
    '列表晚到时必须主动建右栏，否则永远停在空态');
});

test('会话全屏页：关闭时清空搜索词，重开不残留过滤条件', () => {
  const src = read('15-chat-chrome.js');
  const fn = slice(src, 'function deactivate() {', '// 打开全屏页前的落点');
  assert.ok(fn.includes("st.q = '';"), 'deactivate 必须清 st.q（buildStatic 不会回填输入框）');
});

test('会话全屏页：Esc 在输入框里先清空搜索，不关整页', () => {
  const src = read('14-chrome.js');
  const block = slice(src, 'if (e.key === \'Escape\' && bigpage && !bigpage.hidden) {', 'bigpage && bigpage.addEventListener');
  assert.ok(block.includes("t.id === 'cc-q'"), '会话搜索框要就地清空');
  assert.ok(block.includes("t.id === 'bp-q'"), '会话设置搜索框要就地清空');
  assert.ok(block.includes('t.isContentEditable'), '其它可编辑控件里 Esc 要直接让路');
});

test('全屏页里跳去别的一级页：不被"返回原页"逻辑顶回来', () => {
  const src = read('14-chrome.js');
  assert.ok(src.includes('window.__ccSuppressBpRestore = Date.now();'),
    '14 关全屏页前要打短时标记');
  const cc = read('15-chat-chrome.js');
  assert.ok(cc.includes('__ccSuppressBpRestore'),
    '15 的 sync 要认这个标记，跳过 bpPrevSub 还原');
  assert.ok(cc.includes('Date.now() - supTs < 1500'),
    '标记必须带时限，避免误伤之后真正的"返回"');
});

test('工具卡「查看原文」：跨重渲染保持展开态', () => {
  const src = read('15-chat-chrome.js');
  assert.ok(src.includes("rawBox.setAttribute('data-ts-key', tkey);"),
    '原文盒子要带稳定 key');
  assert.ok(src.includes('if (tsOpenKeys[tkey])'), '重建时要按 key 回填展开态');
  assert.ok(src.includes('tsOpenKeys[tkey] = 1;'), '展开时要记账');
});

test('二级导航：重建后把焦点还给当前项', () => {
  const src = read('14-chrome.js');
  const fn = slice(src, 'function renderSideNav(name, group) {', 'function renderSideNavInner');
  assert.ok(fn.includes('sideNav.contains(document.activeElement)'), '重建前要判断焦点是否在导航里');
  assert.ok(fn.includes("querySelector('.sn-item.on')"), '重建后要把焦点还给当前项');
});

test('连接页：协议端接口失败显示"状态未知"，不误报"仅 Windows 支持"', () => {
  const src = read('03-connection.js');
  const fn = slice(src, 'function connProcView(proc) {', '/** 协议端日志');
  const unknownAt = fn.indexOf("text: '状态未知");
  const winAt = fn.indexOf('if (!st.supported)');
  assert.ok(unknownAt > 0, '拿不到 status 时要有明确的未知态');
  assert.ok(unknownAt < winAt, '未知态必须先于"仅 Windows"分支判断');
  const recheck = slice(src, 'async function connRecheck(btn) {', 'function connAutoAutofill');
  assert.ok(recheck.includes("api('/api/protocol/process?limit=300')"),
    '「重新检测」要顺带重拉协议端状态');
});

test('连接页：密码错误提示不再 4 秒后自动消失', () => {
  const src = read('03-connection.js');
  // 2026-11-29：失败判定改为严格的 `r.ok !== true`（非 JSON 响应不再被当成成功），
  // 本测试的切片起点随之更新，语义要求不变。
  const start = src.indexOf('if (!r || r.ok !== true) {');
  assert.ok(start > 0, '失败要单独成支');
  const block = src.slice(start, src.indexOf("if (stage === 'pick') {", start));
  assert.ok(block.includes('say(`密码没通过'), '失败原因要写在最终渲染出的节点上');
  const retAt = block.indexOf('return;');
  const autoAt = block.indexOf('await connAutopilotRun(pw)');
  assert.ok(retAt > 0 && (autoAt < 0 || retAt < autoAt),
    '失败分支要 return，不能进入会清 note 的 autopilot');
});

test('技能设置弹窗：改过字段再关，先确认放弃修改', () => {
  const src = read('06-settings-render.js');
  const fn = slice(src, 'function openSkillSettings(skillId) {', 'overlay.querySelector(\'#skset-save\')');
  assert.ok(fn.includes('const snapFields = () =>'), '关闭前要能取当前字段快照');
  assert.ok(fn.includes('if (!saved && snapFields() !== openedSnap)'), '只有脏了才确认');
  assert.ok(fn.includes('放弃未保存的修改'), '确认框文案要说明改动会丢失');
  assert.ok(fn.includes('__topModalOverlay() !== overlay'), 'Esc 在确认框上时要让路');
  assert.ok(src.includes('saved = true;   // 已落盘'), '保存成功后关窗不能再弹确认');
});

test('自检：修复动作全程锁定同一个工单，且允许切换目标只在空闲时', () => {
  const src = read('13-doctor.js');
  const fn = slice(src, 'async function runFixApply() {', 'async function runFixVerify()');
  assert.ok(fn.includes('const fixId = f.selected;'), '入口处要把工单 id 固定下来');
  assert.ok(!fn.includes('fixId: f.selected'), 'approve/apply 不能再读可变的 f.selected');
  assert.ok(fn.includes('loadFixDetail(fixId)'), '回读详情也必须用同一个 id');
  const click = slice(src, "$$('[data-fix-open]', box).forEach", '#fix-discard-top-btn');
  assert.ok(click.includes('if (f.busy) return;'), '动作进行中不允许切换工单');
});

test('自检：适配后必须重置上一轮的「我已知悉」勾选', () => {
  const src = read('13-doctor.js');
  const fn = slice(src, 'f.adapting = true; f.error = \'\'; f.diff = null;', 'f.prog = {');
  assert.ok(fn.includes('f.allowConfirm = false;'),
    '适配可能引入新的待确认项，旧勾选继续生效等于绕过人工确认');
});

test('自检：对话审查的按钮与草稿在重绘后不丢', () => {
  const src = read('13-doctor.js');
  const chat = slice(src, 'function renderChatModule() {', 'function bindCheckupEvents');
  assert.ok(chat.includes('${esc(doctorState.chatDraft)}'), '输入框要回填草稿');
  assert.ok(src.includes("doctorState.chatDraft = ta.value;"), '输入要实时写进 state');
  const ask = slice(src, '} finally {\n    doctorState.asking = false;', 'function fmtShortTs');
  assert.ok(ask.includes("const b2 = $('#doctor-send-btn');"),
    'finally 必须重新取按钮节点（重绘后旧句柄已离线）');
});

test('自检：开启自动修复后要拉一次工单列表', () => {
  const src = read('13-doctor.js');
  const fn = slice(src, "$('#fix-switch-btn')?.addEventListener", "$('#fix-refresh-btn')");
  assert.ok(fn.includes('await loadFixList({ force: true });'),
    '只拉 status 会让左侧停在「还没有修复工单」');
});

test('自检：已装列表读取失败时不把升级包当成新扩展', () => {
  const src = read('13-doctor.js');
  const fn = slice(src, 'async function runUpgradeZip(file) {', 'async function runUpgradeInstall()');
  assert.ok(fn.includes('if (u.listError || !u.list.length) await loadUpgradeList();'),
    '匹配前要补拉一次列表');
  assert.ok(fn.includes('if (u.listError) {'), '仍失败要明确报"列表没读到"，不能建议去新装');
});

test('自检：拉取模型返回时宿主弹窗已关，不再弹选择器', () => {
  const src = read('13-doctor.js');
  const block = slice(src, "$f('#dc-fetch').addEventListener", "$f('#dc-test').addEventListener");
  assert.ok(block.includes('if (!overlay.isConnected) return;'),
    '20 秒等待期间弹窗可能已被关闭');
});

test('记忆：拉取群成员要校验"仍是这个群、仍在记忆页"', () => {
  const src = read('05-memory-settings.js');
  const fn = slice(src, 'async function loadGroupMembers(', 'async function openMemberNoteModal');
  assert.ok(fn.includes('state.currentMemoryChatKey === chatKey'), '只比代际号会串群');
  assert.ok(fn.includes("state.tab === 'memory'"), '切走页签后也不许写 DOM');
  assert.ok(src.includes('memMembersSeq++;'), '切会话/重建详情要作废在途成员请求');
});

test('记忆：编辑印象的保存只读自己那份弹窗', () => {
  const src = read('05-memory-settings.js');
  const fn = slice(src, "overlay.querySelector('#mi-save')", 'const delBtn = overlay.querySelector');
  assert.ok(fn.includes("overlay.querySelector('#mi-imps')"),
    'document 级选择器会在双弹窗时读到下层');
  assert.ok(!fn.includes("$('#mi-imps')"), '不能再用全局 $ 读弹窗字段');
  assert.ok(src.includes('overlay._editScheduled'), '连点「编辑印象」只排一次打开');
});

test('用量：插件统计的失败分支也要有令牌/页签/范围守卫', () => {
  const src = read('04-archive-usage.js');
  const fn = slice(src, 'async function loadPluginUsage(', '/** 插件排行条');
  const catchBlock = fn.slice(fn.indexOf('} catch (e) {'));
  assert.ok(catchBlock.includes('if (token !== pluginUsageToken) return;'),
    '旧范围的失败不能改写新范围的插件表');
  assert.ok(catchBlock.includes("state.tab !== 'usage' || usageRange !== range"),
    '切页/切范围后失败提示也不该落盘');
});

test('用量：百分比补间有代次号，二次渲染不会把数字打回中间值', () => {
  const src = read('04-archive-usage.js');
  const fn = slice(src, 'const tweenPct = (el, ringValue) => {', 'const existing = new Map();');
  assert.ok(fn.includes('el.dataset.run === run') || fn.includes('el.dataset.run !== run'),
    '必须用 dataset.run 作代次号');
});

test('壁纸：重新录制失败要还原成动态，不能永久降级', () => {
  const src = read('14-wallpaper.js');
  const fn = slice(src, 'const runImport = async (btn, id, redo) => {', 'const wireImportBtn');
  assert.ok(fn.includes('const restorePrevKind = () =>'), '失败分支要有回滚函数');
  assert.ok(fn.includes("c.kind = 'video';"), '回滚要写回 video 并重铺背景');
  const calls = (fn.match(/restorePrevKind\(\);/g) || []).length;
  assert.ok(calls >= 3, '提交失败 / 启动失败 / 导入失败等分支都要回滚');
});

test('壁纸：页面重建保留未保存的目录/白名单输入', () => {
  const src = read('14-wallpaper.js');
  assert.ok(src.includes('let wpLastSettings = null;'), '要记住上次渲染时的服务端值');
  assert.ok(src.includes('const dirtyDir ='), '只有真的改过才回填');
  assert.ok(src.includes('if (dirtyWh) {'), '白名单同样回填');
  assert.ok(src.includes('wpLastSettings = wpSettings;'), '渲染后更新基线');
});

test('壁纸：勾选"聊天里可控制壁纸"即时解锁白名单输入框', () => {
  const src = read('14-wallpaper.js');
  const block = slice(src, "$('#wp-llm-c')?.addEventListener('change'", "// 模块设置保存");
  assert.ok(block.includes("w.disabled = !e.target.checked"), '不联动的话保存后输入框仍是灰的');
  assert.ok(src.includes('const wasLlm = wpSettings?.llmControl === true;'),
    '保存提示要和"上次保存的值"比，不能和进入页面的快照比');
});

test('壁纸：两条滑条不拿响应回写 state（乱序响应会把旧值写回）', () => {
  const src = read('14-wallpaper.js');
  const fa = slice(src, "api('/api/config', { method: 'POST', body: JSON.stringify({ ui: { frameAlpha: next } }) })", ".catch(() => { /* 存不下就只本次生效 */ });");
  assert.ok(!fa.includes('state.config.ui ='), 'frameAlpha 的响应不能回写 state');
  const pa = slice(src, "api('/api/config', { method: 'POST', body: JSON.stringify({ ui: { panelAlpha: pct } }) })", ".catch(() => { /* 存不下就只本次生效 */ });");
  assert.ok(!pa.includes('state.config.ui ='), 'panelAlpha 的响应不能回写 state');
});

test('桌宠：开发窗失败提示不被 2 秒轮询抹掉', () => {
  const src = fs.readFileSync(path.join(APP, 'ui/desktop-pet/dev-chat.js'), 'utf8');
  assert.ok(src.includes('function errorStatus('), '失败提示要写进 state 并保留');
  assert.ok(src.includes('Date.now() - state.errorAt < 8000'), '保留窗口 8 秒');
  assert.ok(src.includes('errorStatus(`发送失败'), '发送失败要走 errorStatus');
});

test('桌宠：对话窗快照带代次号，旧响应不覆盖新消息', () => {
  const src = fs.readFileSync(path.join(APP, 'ui/desktop-pet/pet-chat.js'), 'utf8');
  assert.ok(src.includes('refreshSeq: 0'), 'state 要有代次号');
  assert.ok(src.includes('const seq = ++state.refreshSeq;'), '每次刷新推进代次');
  assert.ok(src.includes('if (seq !== state.refreshSeq) return;'), '迟到快照直接丢弃');
});

test('自检：生成提案也进互斥，避免回包后把选中改到另一条工单', () => {
  const src = read('13-doctor.js');
  const fn = slice(src, 'async function runFixPropose() {', 'async function runFixApply()');
  assert.ok(fn.includes("f.busy = 'propose';"), 'propose 必须占住 f.busy');
  assert.ok(fn.includes("f.busy = '';"), 'finally 必须释放');
  const click = slice(src, "$$('[data-fix-open]', box).forEach", '#fix-discard-top-btn');
  assert.ok(click.includes('if (f.busy) return;'), '提案期间不允许切换工单');
});

test('自检：升级包读不出 id、或列表过期时不下"新扩展"结论', () => {
  const src = read('13-doctor.js');
  const fn = slice(src, 'async function runUpgradeZip(file) {', 'async function runUpgradeInstall()');
  assert.ok(fn.includes('if (!pkgId) {'), '空 id 要单独报错');
  assert.ok(fn.includes('let target = u.list.find'), 'target 要允许补拉后重算');
  assert.ok(fn.includes('target = u.list.find((it) => it.id === pkgId);'),
    '第一次没匹配到要补拉列表再试');
});

test('壁纸：页面刷新不再终止转码轮询，失败要回滚', () => {
  const src = read('14-wallpaper.js');
  const fn = slice(src, 'const timer = setInterval(async () => {', '}, 1000);');
  assert.ok(!fn.includes('seq !== wpLoadSeq'), '页面代次不能用来终止任务轮询');
  assert.ok(fn.includes('const btnAlive = btn.isConnected;'), '只跳过对离线按钮的写入');
  assert.ok(fn.includes('restorePrevKind();'), '轮询失败/超时也要回滚 kind');
  assert.ok(fn.includes('setTimeout(() => loadWallpaperPage(), 600);'), '成功后要刷新列表自愈');
});

test('壁纸：列表加载失败时暂存未保存输入', () => {
  const src = read('14-wallpaper.js');
  assert.ok(src.includes('let wpPendingDraft = null;'), '要有跨失败的草稿暂存');
  assert.ok(src.includes('keepDraftOnFail();'), '两个失败分支都要暂存');
  assert.ok(src.includes("$('#wp-dir-input')"), '错误页的目录框要回填');
  assert.ok(src.includes('wpPendingDraft = null;'), '成功渲染后清空暂存');
});

test('桌宠：草稿态发送失败也要显示错误', () => {
  const src = fs.readFileSync(path.join(APP, 'ui/desktop-pet/dev-chat.js'), 'utf8');
  const fn = slice(src, 'function updateStatus() {', 'function renderEmpty');
  const noSession = fn.indexOf('if (!session) {');
  const errInNoSession = fn.indexOf('state.error && Date.now()', noSession);
  assert.ok(noSession >= 0 && errInNoSession > noSession,
    '没有选中工单时也要先显示 8 秒内的失败原因');
});

test('桌宠：发送结果落地时作废在途快照', () => {
  const src = fs.readFileSync(path.join(APP, 'ui/desktop-pet/pet-chat.js'), 'utf8');
  const fn = slice(src, 'const result = await api.send(text, files);', 'if (result && result.ok === false)');
  assert.ok(fn.includes('state.refreshSeq += 1;'), '发送成功前要推进代次，否掉早发出的快照');
});

test('Esc：自绘下拉先于弹窗/全屏页被处理', () => {
  const core = read('00-core.js');
  const esc = slice(core, "document.addEventListener('keydown', (e) => {", 'window.addEventListener(\'resize\'');
  assert.ok(esc.includes('}, true);'), '下拉的 Esc 必须挂在捕获阶段，否则弹窗先关');
  const modal = read('08-modals.js');
  const onKey = slice(modal, 'const onKey = (e) => {', 'overlay._onKey = onKey;');
  assert.ok(onKey.includes('if (e.defaultPrevented) return;'), '弹窗要让路给已消费的 Esc');
  const skills = read('06-settings-render.js');
  assert.ok(skills.includes('if (e.defaultPrevented) return;   // 弹窗里的自绘下拉已经消费了这次 Esc'),
    '技能弹窗同理');
});

test('设置：保存失败时不兑现被推迟的分区切换', () => {
  const src = read('07-settings-events.js');
  const fn = slice(src, 'async function doSave() {', '// 立即保存');
  assert.ok(fn.includes('let failed = false;'), '要记录本次保存是否失败');
  // 2026-11-25：加了 issuedFollowup 守卫——补存已发出时也不能切（补存失败重试
  // 会读不到旧 DOM），交给补存自己的 finally 按它的结果兑现。
  assert.ok(fn.includes('if (!failed && !issuedFollowup && typeof runDeferredSettingsSwitch'),
    '失败时或补存已发出时不能切分区，否则重试会按新分区读 DOM');
  assert.ok(fn.includes('cancelDeferredSwitchTimer'),
    '失败期间要取消 2.5s 兜底，避免强行切走');
  assert.ok(fn.includes('if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }'),
    '补存前要清掉防抖定时器，避免同一份改动 POST 两次');
});

test('设置：「隐藏密钥」不依赖后端', () => {
  const src = read('07-settings-events.js');
  const fn = slice(src, 'const pwdToggles = [', '// 输入框 id -> 搜索服务字段名');
  const hideAt = fn.indexOf('if (!show) {');
  const fetchAt = fn.indexOf('await fetchRealKey(inputId)');
  assert.ok(hideAt > 0 && hideAt < fetchAt, '隐藏分支必须在请求之前直接返回');
  assert.ok(fn.includes("input.dataset.revealedValue = String(real);"), '显示时缓存明文供隐藏比较');
});

test('市场：已加载时再进页也要刷新草稿', () => {
  const src = read('16-market.js');
  const early = slice(src, 'if (st.loaded && !force) {', 'st.loading = true;');
  assert.ok(early.includes('syncMarketDrafts(kind);'),
    '早返回分支不刷新的话，锻造台删了草稿回来仍显示「待确认」');
});

test('记忆：同群重画不作废正在拉取的成员表；备注弹窗按自身作用域读', () => {
  const src = read('05-memory-settings.js');
  assert.ok(src.includes("if (memMembersChatKey && memMembersChatKey !== chatKey) memMembersSeq++;"),
    '只有切到别的群才作废');
  assert.ok(src.includes('let mnOpening = false;'), '备注弹窗要防双击叠层');
  assert.ok(src.includes("overlay.querySelector('#mn-note')"), '保存只读本弹窗字段');
});

test('会话工具原文：key 用会话 id + 序号，不用结果全文', () => {
  const src = read('15-chat-chrome.js');
  const fn = slice(src, 'function skinTool(tool) {', 'function skinTools(root)');
  assert.ok(fn.includes("var tkey = tsSid + '#' + tsIdx;"), 'key 要由会话 id 与序号组成');
  assert.ok(!fn.includes("tsText(resEl) : '')"), '不能把结果全文拼进 key');
});

test('输入框里的 Enter 提交：中文输入法组字时不触发', () => {
  const cases = [
    ['09-dialogs.js', "overlay.querySelector('.qa-ok').click()"],
    ['13-doctor.js', 'devOrderSend()'],
    ['13-doctor.js', "$f('#devwl-input').addEventListener"],
    ['07-settings-events.js', 'ssGoto(ssActive)'],
    ['09-community.js', 'doLogin()'],
    ['09-community.js', 'inp.blur();'],
    ['14-chrome.js', 'okBtn.click()']
  ];
  for (const [file, needle] of cases) {
    const src = read(file);
    const at = src.indexOf(needle);
    assert.ok(at >= 0, `${file} 找不到 ${needle}`);
    // 取调用点前后一小段：handlers 有的是"先判断后动作"，有的把判断写在同一行
    const near = src.slice(Math.max(0, at - 400), at + 160);
    assert.ok(near.includes('isComposing'), `${file} 的 ${needle} 缺少拼音组字保护`);
  }
});
