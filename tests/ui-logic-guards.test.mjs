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
  const redrawAt = fn.indexOf('renderMarketList(kind, { keepScrollTop: keepTop });', delAt);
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
  assert.ok(fn.includes('const fixId = fixActionId(f);'), '入口处要把工单 id 固定下来并校验详情归属');
  assert.ok(!fn.includes('fixId: f.selected'), 'approve/apply 不能再读可变的 f.selected');
  assert.ok(fn.includes('loadFixDetail(fixId)'), '回读详情也必须用同一个 id');
  const click = slice(src, "$$('[data-fix-open]', box).forEach", '#fix-discard-top-btn');
  assert.ok(click.includes('if (f.busy) return;'), '动作进行中不允许切换工单');
});

test('自检：丢弃/归档删除当前工单后，不用旧 id 覆盖自动选中的下一条详情', () => {
  const src = read('13-doctor.js');
  for (const [from, to] of [
    ['async function runFixDiscard() {', 'async function runFixArchive() {'],
    ['async function runFixArchive() {', 'async function runFixRework() {']
  ]) {
    const fn = slice(src, from, to);
    assert.ok(
      fn.includes("if (String(f.selected || '') === String(fixId)) await loadFixDetail(fixId);"),
      `${from}：列表刷新后若已自动选中下一条，不能再按已删除的 fixId 拉详情并把面板打成错误态`
    );
  }
  assert.match(src, /else if \(!f\.records\.length\) \{[\s\S]*?f\.detail = null;/,
    '最后一条工单被删除后右侧详情必须清空，不能继续显示已不存在的提案');
});

test('api：调用方 signal 与 timeoutMs 同时存在时仍会超时（安装按钮不会永久挂起）', () => {
  const core = read('00-core.js');
  assert.match(core, /const timeoutSignal = timeoutMs/, '要有独立的 timeout signal');
  assert.match(core, /AbortSignal\.any\(\[rest\.signal, timeoutSignal\]\)/,
    'caller signal 必须与 timeout 合并，而不是让 timeout 失效');
  assert.match(core, /\.\.\.\(reqSignal \? \{ signal: reqSignal \} : \{\}\)/, 'fetch 要用合并后的 signal');
  const c = read('09-community.js');
  assert.match(c, /timeoutMs: 120000,\s*\n\s*signal: installAc\.signal/, '口令安装仍保留 120s 超时与可中止');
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
  const fn = src;
  assert.ok(fn.includes('inFlight: false'), '轮询要有在途守卫');
  assert.ok(fn.includes('poll.inFlight = true'), '请求前要置在途');
  assert.ok(fn.includes('setTimeout(tickPoll, 1000)'), '必须递归 setTimeout，不能在 await 上叠 setInterval');
  assert.ok(fn.includes('const btnAlive = btn.isConnected;'), '只跳过对离线按钮的写入');
  assert.ok(fn.includes('restorePrevKind();'), '轮询失败/超时也要回滚 kind');
  assert.ok(fn.includes('setTimeout(() => loadWallpaperPage(), 600);'), '成功后要刷新列表自愈');
  const load = src.slice(src.indexOf('async function loadWallpaperPage() {'), src.indexOf('const seq = ++wpLoadSeq;'));
  assert.ok(load.length > 0 && !load.includes('wpStopImportPoll();'),
    '页面重建/刷新不能取消在途轮询（旧结果必须有人接）；只在离开壁纸库时清理');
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

test('自检修复：列表清空/不可用时作废在途详情请求', () => {
  const src = read('13-doctor.js');
  const fn = slice(src, 'async function loadFixList({ force = false } = {}) {', 'async function loadFixDetail(fixId) {');
  assert.match(fn, /f\.detailSeq = \(f\.detailSeq \|\| 0\) \+ 1;/,
    '清空 detail 前必须推进 detailSeq，否则晚到的旧详情会把已删除工单写回面板');
  const bumps = fn.match(/f\.detailSeq = \(f\.detailSeq \|\| 0\) \+ 1;/g) || [];
  assert.ok(bumps.length >= 2, '空列表和不可用两个分支都要作废在途详情');
});

test('自检修复：导出 Word 时内容类型不对不落盘', () => {
  const src = read('13-doctor.js');
  const fn = slice(src, 'async function runFixExport(format) {', 'async function runFixDelete() {');
  assert.match(fn, /application\\\/vnd\\\.openxmlformats-officedocument\\\.wordprocessingml\\\.document/,
    'docx 导出必须校验 Content-Type，不能只信 HTTP 200');
  assert.ok(fn.includes('请改用「导出 Markdown」'), '服务端只能导出 Markdown 时要给用户明确出路');
  assert.ok(fn.includes('const blob = await res.blob();'), '校验通过后才读取二进制');
});

test('主窗口防倒卖水印：低透明度、不拦截点击、只进 index.html', () => {
  const html = fs.readFileSync(path.join(APP, 'ui/index.html'), 'utf8');
  assert.match(html, /href="\/08-watermark\.css"/, 'index.html 必须加载水印样式');
  assert.match(html, /id="qa-watermark"/, '必须存在水印层');
  assert.match(html, /倒卖死妈，请支持原作者/, '水印文案必须存在');
  const css = fs.readFileSync(path.join(APP, 'ui/08-watermark.css'), 'utf8');
  assert.match(css, /\.qa-watermark\s*\{[^}]*pointer-events:\s*none/s, '水印不能拦截点击');
  assert.match(css, /\.qa-watermark\s*\{[^}]*position:\s*absolute/s, '水印必须留在 app-shell 内');
  assert.match(css, /\.qa-watermark\s*\{[^}]*z-index:\s*-1/s, '水印必须在所有按钮/卡片下面');
  assert.match(css, /\.qa-watermark\s*\{[^}]*opacity:\s*0?\.0[0-9]/s, '水印必须足够淡');
  const shellAt = html.indexOf('<div class="app-shell">');
  const wmAt = html.indexOf('id="qa-watermark"');
  const headerAt = html.indexOf('<header id="topbar">');
  assert.ok(shellAt >= 0 && wmAt > shellAt && headerAt > wmAt, '水印必须是 app-shell 的第一个子层，排在所有 UI 之前');
  assert.match(css, /html\[data-wp='on'\]\s+\.qa-watermark[\s\S]*?display:\s*none/, '动态壁纸时隐藏水印');
  assert.match(css, /html\[data-qa-bg\]\s+\.qa-watermark[\s\S]*?display:\s*none/, '本地背景图时隐藏水印');
  assert.match(read('00-core.js'), /setAttribute\('data-qa-bg', 'on'\)/, '设置本地背景图时写入隐藏标记');
  for (const other of ['ui/widget.html', 'ui/landing.html']) {
    const s = fs.readFileSync(path.join(APP, other), 'utf8');
    assert.ok(!s.includes('qa-watermark'), `${other} 不应加水印`);
  }
});

test('点击反馈补齐：常见自绘按钮都有 :active 按下动画', () => {
  const html = fs.readFileSync(path.join(APP, 'ui/index.html'), 'utf8');
  assert.match(html, /href="\/09-click-feedback\.css"/, 'index.html 必须加载点击反馈样式');
  const css = fs.readFileSync(path.join(APP, 'ui/09-click-feedback.css'), 'utf8');
  for (const sel of [
    '.filter-chip:active', '.rs-chip:active', '.idbar-refresh:active',
    '.bp-back:active', '.bp-min:active', '.bp-max:active', '.bp-x:active',
    '.mk-refresh:active', '.mk-btn:active', '.sel-head:active',
    '.h2-help:active', '.h3-help:active',
    '.uh-link:active', '.uic-drill:active', '.set-hint-x:active',
    '.sr-x:active', '.doctor-sub:active', '.sr-vh:active', '.mcard-big:active',
    '.sel-opt:active', '.session-item:active', '.bp-row:active', '.mm-model:active',
    '.pick-item:active', '.tool-category-toggle:active',
    '.uc-bar-row:not(.contrast):not(.uc-ph):active'
  ]) {
    assert.ok(css.includes(sel), `缺少按下反馈：${sel}`);
  }
  assert.match(html, /src="\/press-feedback\.js"/, 'index.html 必须加载全局按下反馈脚本');
  assert.match(css, /\.qa-pressed\s*\{[^}]*opacity:\s*\.9/s, '全局按下态必须有可见反馈');
  assert.doesNotMatch(css, /\.qa-pressed\s*\{[^}]*scale:/s, '全局兜底不要缩放，避免大卡片触发重光栅');
  const press = fs.readFileSync(path.join(APP, 'ui/press-feedback.js'), 'utf8');
  assert.match(press, /pointerdown/, '必须监听 pointerdown');
  assert.match(press, /cursor === 'pointer'/, '自绘点击目标要用 cursor:pointer 判定');
  assert.match(press, /classList\.add\('qa-pressed'\)/, '按下时要加 qa-pressed');
  assert.match(press, /classList\.remove\('qa-pressed'\)/, '松开后要移除 qa-pressed');
  assert.match(fs.readFileSync(path.join(APP, 'ui/error-boot.js'), 'utf8'), /#qa-error-boot-bar button:active/, '错误条按钮也要有按下反馈');
  assert.match(fs.readFileSync(path.join(APP, 'ui/widget.html'), 'utf8'), /\.wrow\[role='menuitem'\]:active/, '桌宠菜单项也要有按下反馈');
  assert.match(fs.readFileSync(path.join(APP, 'plugins/sticker/panel/viewer.css'), 'utf8'), /\.chip:active/, '表情面板筛选 chip 也要有按下反馈');
  const chrome = fs.readFileSync(path.join(APP, 'ui/app/14-chrome.js'), 'utf8');
  assert.match(chrome, /function openBigPageFromMini/, '会话选择/设置要先播按钮按下态');
  assert.match(chrome, /openBigPageFromMini\(this, 'chat'\)/, '会话选择按钮要走带按下态的入口');
  assert.match(chrome, /openBigPageFromMini\(this, 'setup'\)/, '会话设置按钮要走带按下态的入口');
  // 2026-12-09 晚：全屏页打开 / 返回、以及会话设置右栏切换，都不再做整页/整块
  // 6px 上浮。用户实测反馈「点会话设置就开始闪，还莫名其妙往上跳」——现在反向
  // 锁定旧动画不要回来（注释里提到 translateY(6px) 不算，必须匹配真正的调用）。
  assert.doesNotMatch(chrome, /qaAnimateOnce\(\s*bpBody,/, '全屏页进入不要再整页上浮');
  assert.doesNotMatch(chrome, /qaAnimateOnce\(\s*av,/, '返回主界面不要再整页上浮');
  // 右栏照抄左栏 qaSideCascade：25px/340ms 位移 + 0→1/130ms 淡入。
  assert.match(chrome, /function animateSetupPane/, '会话设置右栏切换要保留入场');
  assert.match(chrome, /\[\{ transform: 'translateX\(25px\)' \}/, '右栏卡片要从右侧 25px 划入');
  assert.match(chrome, /\[\{ opacity: 0 \}, \{ opacity: 1 \}\]/, '右栏卡片要和左栏一样做 130ms 淡入');
  assert.match(chrome, /el\.style\.opacity = '0'/, '动画前先写内联起始态，避免先亮一帧再闪');
  // 2026-12-12：animateSetupPane 改用 card 变量 + 透明残留自愈，"入场一次就跳过"语义不变。
  assert.match(chrome, /if \(card\.__qaEntered\) continue/, '同一节点只入场一次，异步补渲染不重播');
  assert.match(chrome, /card\.__qaEntered && card\.style\.opacity === '0'/, '老版本残留的永久透明卡要自愈');
  assert.match(chrome, /slide\.addEventListener\('cancel', hardDone/, '动画被掐断时也要清内联，避免卡片永久透明');
  assert.match(chrome, /setTimeout\(hardDone, delay \+ 650\)/, '入场动画要有超时兜底');
  assert.match(chrome, /box\.querySelectorAll\('\.su-card'\)/, '右栏按卡片入场，不动整块面板');
  assert.match(chrome, /Math\.min\(animated \* 20, 160\)/, '右栏卡片按 20ms 错峰');
  assert.match(chrome, /duration: 340/, '右栏位移 340ms');
  assert.match(chrome, /duration: 130/, '右栏淡入 130ms');
  assert.match(chrome, /animated >= 12/, '右栏最多只给视口内 12 张卡做动画');
  assert.match(chrome, /slide\.__qaKeep = true/, '右栏位移动画不能被 settle 提前结束');
  assert.match(chrome, /fade\.__qaKeep = true/, '右栏淡入动画不能被 settle 提前结束');
  assert.match(chrome, /renderSetupPane\(\);\s*animateSetupPane\(\)/, '左栏切换后要调用卡片入场');
  assert.doesNotMatch(chrome, /translateY\(8px\) scale\(\.995\)/, '全屏页入场不要用大面积 scale（软件渲染会卡）');
  // 2026-12-09 晚：点会话 / 切扩展入口只同步左栏选中态，不重建整条左栏；
  // 重建时必须保留 scrollTop，避免会话多时列表甩回顶部。
  assert.match(chrome, /function syncSetupNavSelection/, '点会话只同步选中态，不重建左栏');
  assert.match(chrome, /left\.scrollTop = prevLeftTop/, '重建左栏时保留滚动位置');
  assert.match(chrome, /box\.dataset\.setupKey === key/, '只有同一会话重画才保留右栏滚动');
  assert.match(chrome, /box\.dataset\.setupKey = key/, '切会话要记录新的会话 key');
  assert.match(fs.readFileSync(path.join(APP, 'ui/06-stage.css'), 'utf8'), /\.mini-btn\.is-nav-press/, '按下态必须有 CSS');
  assert.match(html, /href="\/10-motion-polish\.css"/, 'index.html 必须加载动效打磨样式');
  const motion = fs.readFileSync(path.join(APP, 'ui/10-motion-polish.css'), 'utf8');
  assert.match(motion, /--ease-back-soft/, '需要有轻微回弹的缓动');
  assert.match(motion, /pageInLively/, '页面入场要换成更利落的版本');
  assert.doesNotMatch(motion, /@keyframes pageInLively\s*\{[^}]*scale/, '页面入场不要用整页缩放（软件渲染会卡）');
  assert.doesNotMatch(motion, /@keyframes pageInLively\s*\{[^}]*opacity/, '页面入场不要用整页透明度（软件渲染会掉帧）');
  assert.match(motion, /\.btn:hover[^{]*\{[^}]*translateY\(-1px\)/s, '主按钮 hover 要有轻抬');
  // PCL CE 侧栏手感：进入设置页时菜单项逐项从左侧弹入；悬停底色 80% → 100% 弹出。
  assert.match(chrome, /beginSettingsSideEnter\(\)/, '切到设置页时要给左栏放入场动画欠条');
  assert.match(chrome, /animateSettingsSidebarIn\(panes\.settings/, '切回设置时已有菜单也要立即入场');
  const settingsRender = fs.readFileSync(path.join(APP, 'ui/app/06-settings-render.js'), 'utf8');
  assert.match(settingsRender, /function animateSettingsSidebarIn/, '设置左栏要有逐项入场动画');
  assert.match(settingsRender, /translateX\(-25px\)/, '左栏入场要从左侧 25px 处滑入');
  // 2026-12-09 晚：左栏保留原来的 0 → 1 逐项弹出。中途试过抬到 .62 消除空白帧，
  // 但用户反馈弹出感被削平；真正该修的是右栏整块淡入和整页 6px 位移（已删除）。
  assert.match(settingsRender, /\[\{ opacity: 0 \}, \{ opacity: 1 \}\]/, '左栏保留逐项弹出的淡入手感');
  assert.match(settingsRender, /duration: 130, delay: delay/, '左栏淡入仍按项错峰');
  assert.match(settingsRender, /settingsSideEnterAt/, '左栏入场只在进入设置页后的短窗口内播放');
  assert.match(settingsRender, /if \(!settingsSwitchBypass\) renderSettingsSidebar\(\);/, '切分区时不要重建侧栏，避免指示条滑动被重置');
  assert.match(settingsRender, /box\.dataset\.settingsSec = curSec/, '设置页要记录当前分区');
  assert.match(settingsRender, /if \(sectionChanged\) scroller\.scrollTop = 0/, '切分区要回到顶部，不沿用旧滚动位置');
  assert.match(settingsRender, /classList\.add\('qa-sec-card-in'\)/, '设置切分区只让卡片入场，不移动表单外框');
  assert.match(motion, /@keyframes qaSecCardIn/, '设置分区卡片要有入场动画');
  // 能力与工具：分类列表原地展开，右侧提示词预览吸顶。
  const wsCss = fs.readFileSync(path.join(APP, 'ui/03-workspace.css'), 'utf8');
  assert.match(settingsRender, /tool-category-body/, '工具分类要有可折叠的内容层');
  assert.match(settingsRender, /class="tool-category-expand"/, '分类名称 / 箭头要独立成展开按钮');
  assert.match(settingsRender, /aria-label="启用或停用 \$\{esc\(funcName\)\}"?/, '单个工具开关要有可读名称');
  assert.match(settingsRender, /tool-category-body"[^>]*\$\{isExpanded \? '' : ' inert'\}/, '折叠分类要从焦点/读屏树里移除');
  assert.match(wsCss, /grid-template-rows:\s*0fr/, '工具分类折叠要用 grid 行高过渡');
  assert.match(wsCss, /\.tools-preview-card[\s\S]{0,160}position:\s*sticky/, '右侧提示词预览要在桌面宽度吸顶');
  const settingsEvents = fs.readFileSync(path.join(APP, 'ui/app/07-settings-events.js'), 'utf8');
  assert.match(settingsEvents, /block\.classList\.toggle\('expanded', willExpand\)/, '展开分类只切类，不重建整块');
  assert.match(settingsEvents, /expandBtn\.setAttribute\('aria-expanded'/, '展开分类要同步 aria-expanded');
  assert.match(settingsEvents, /block\.__catRefreshTimer = setTimeout/, '分类总开关要先让自身滑完再同步子开关');
  const catHandler = settingsEvents.slice(
    settingsEvents.indexOf("catCb.addEventListener('change'"),
    settingsEvents.indexOf('const header =')
  );
  assert.doesNotMatch(catHandler, /expandedToolCategories\.add\(cat\)/, '分类总开关不要自动展开列表');
  // 连接 / 自检 / 桌宠三页统一：同宽同起点、页头对齐、桌宠页签改成自检同款。
  const connectCss = fs.readFileSync(path.join(APP, 'ui/07-connect.css'), 'utf8');
  const petCss = fs.readFileSync(path.join(APP, 'ui/desktop-pet-panel.css'), 'utf8');
  assert.match(connectCss, /#view-connection \.snowluma-pane \{ padding: 8px 6px 18px; scrollbar-gutter: stable both-edges; \}/, '连接页要和自检 / 桌宠同宽同起点');
  assert.match(petCss, /\.dp-wrap \{[\s\S]{0,120}padding: 0;[\s\S]{0,80}background: none;[\s\S]{0,80}border: 0;/, '桌宠去掉外层卡片，和另两页一样扁平');
  assert.match(petCss, /\.dp-wrap h2 \{ font-weight: 600; \}/, '三页标题字重一致');
  assert.match(petCss, /\.dp-nav button \{[\s\S]{0,240}border-radius: 10px 10px 0 0/, '桌宠页签改成自检同款');
  assert.match(petCss, /\.dp-nav button\.is-active \{[\s\S]{0,160}border-bottom-color: var\(--accent\)/, '桌宠选中页签用下划线');
  assert.match(petCss, /\.dp-wrap \.sl-head-sub \{ margin-top: 0; \}/, '桌宠副标题和连接页一样与标题同行');
  assert.match(settingsRender, /const toggleStartedAt = \(typeof performance !== 'undefined'/, '模块卡片开关要先播完滑动再重建');
  assert.match(settingsRender, /const remain = 200 - elapsed/, '模块卡片开关 200ms 内不要重建');
  const dialogsCss = fs.readFileSync(path.join(APP, 'ui/05-dialogs.css'), 'utf8');
  assert.match(dialogsCss, /input\.sw\[data-pending\] \{ cursor: progress; opacity: 1; \}/, '请求中的开关不能变暗，否则盖掉滑动');
  const personasJs = fs.readFileSync(path.join(APP, 'ui/app/19-personas.js'), 'utf8');
  assert.match(personasJs, /const remain = 200 - elapsed/, '人设开关也要先播完滑动再重建列表');
  assert.match(personasJs, /class="mod-flt-ind"/, '人设筛选也要滑动指示条');
  assert.match(personasJs, /syncModFilterIndicators\(box, from\)/, '人设筛选切换要滑动指示条');
  // 2026-12-08：整页重建后把键盘焦点还给新控件。
  assert.match(settingsRender, /next\?\.focus\(\{ preventScroll: true \}\)/, '筛选重建后要把焦点还给新按钮');
  assert.match(settingsRender, /const hadFocus = document\.activeElement === busyEl/, '模块开关要先记住焦点');
  assert.match(settingsRender, /if \(hadFocus &&[\s\S]{0,280}data-skill-toggle/, '模块开关重建后要把焦点还给新开关');
  assert.match(personasJs, /restoreSwitchFocus/, '人设开关重建后要把焦点还给新开关');
  assert.match(personasJs, /next\?\.focus\(\{ preventScroll: true \}\)/, '人设筛选重建后要把焦点还给新按钮');
  const doctorJs = fs.readFileSync(path.join(APP, 'ui/app/13-doctor.js'), 'utf8');
  assert.match(doctorJs, /const focusSub = /, '自检页签重绘后要保留焦点');
  assert.match(doctorJs, /chatFocus/, '自检对话输入框重绘后要保留焦点和光标');
  const usagePageJs = fs.readFileSync(path.join(APP, 'ui/app/04-archive-usage.js'), 'utf8');
  assert.match(usagePageJs, /usageFocusRange/, '用量范围切换要保留焦点');
  assert.match(usagePageJs, /next\?\.focus\(\{ preventScroll: true \}\)/, '用量控制条重建后要把焦点还给新按钮');
  const stageCss = fs.readFileSync(path.join(APP, 'ui/06-stage.css'), 'utf8');
  assert.match(stageCss, /\.bp-mode-chat \.detail-pane \.bp-sec\.chat-sec \{ margin-left: 0; margin-right: 0; \}/, '会话详情右栏分组标题要和卡片左边缘对齐');
  // 2026-12-09 晚：会话设置标题行高固定 + 单行省略 —— 群名带 kaomoji 时行盒会
  // 高 2px，切换左侧聊天会让下面整排卡片上下偏移。
  assert.match(stageCss, /\.su-name \{[^}]*line-height: 22px/s, '会话设置标题要固定行高，避免切换时右侧偏移');
  assert.match(stageCss, /\.su-name \{[^}]*text-overflow: ellipsis/s, '超长会话名要单行省略，避免把标题撑高');
  const core = fs.readFileSync(path.join(APP, 'ui/app/00-core.js'), 'utf8');
  assert.match(chrome, /state\.tab === g\.home\) return;/, '点当前一级页签不要重复加载');
  assert.match(chrome, /switchTab\(el\.dataset\.sub, \{ animate: false \}\)/, '左侧栏切子页不要播整页位移');
  assert.match(motion, /\.view\.no-page-anim\s*\{[^}]*animation:\s*none/s, '子页切换要有禁用整页动画的类');
  assert.match(core, /qa-sub-enter/, '左侧栏切子页要给右侧首屏卡片入场标记');
  // 连接折叠 / 自检子页签 / 桌宠状态值的补充动画。
  assert.match(motion, /\.cx-fold\[open\] > \.cx-fold-body/, '连接页折叠详情展开要有入场');
  assert.match(motion, /\.doctor-sub-body\.qa-doctor-switch/, '自检切子页签内容体要有入场');
  assert.match(motion, /\.dp-wrap > \.dp-status/, '桌宠页进入时状态条也要入场');
  assert.match(doctorJs, /subPulse = true/, '自检切页签要打一次入场标记');
  const petPageJs = fs.readFileSync(path.join(APP, 'ui/app/15-desktop-pet.js'), 'utf8');
  assert.match(petPageJs, /qa-val-fade/, '桌宠状态值变化要淡入');
  assert.match(petCss, /\.dp-seg-v\.qa-val-fade/, '桌宠状态淡入要有样式');
  assert.match(motion, /@keyframes qaSubCardIn/, '右侧首屏卡片要有错峰入场动画');
  // 2026-12-09 第二轮动画审查：重复点当前页签不再强制重启整页动画（旧分支每次都付
  // 一次同步 reflow，还把 pageInLively 从头重播，观感是反复跳 2px）。这里反向断言
  // 旧实现已彻底移除，避免以后又被“恢复”回来。
  assert.doesNotMatch(core, /v\.style\.animation = 'none'/, '重复点当前页签不应再强制重启动画');
  const workspace = fs.readFileSync(path.join(APP, 'ui/03-workspace.css'), 'utf8');
  assert.match(workspace, /\.settings-menu-item::before[^{]*\{[^}]*transform:\s*scale\(\.8\)/s, '菜单悬停底色要从 80% 弹出');
  assert.match(workspace, /\.settings-menu-item:hover::before[^{]*\{[^}]*scale\(1\)/s, '菜单悬停底色要放大到位');
  assert.match(workspace, /\.settings-menu-ind[^{]*\{[^}]*transition:[^;]*(?:\.18s|var\(--dur-base\))/s, '选中竖条要 180ms 滑到位');
  // 同一套手感推广到其他左栏：主舞台二级导航 / 会话设置左栏 / 会话选择左栏。
  assert.match(settingsRender, /function qaSideCascade/, '要有通用的左栏逐项入场函数');
  assert.match(chrome, /qaSideCascade\(sideNav, '\.sn-item'/, '主舞台二级导航要逐项入场');
  assert.match(chrome, /setupNavEnterAt/, '会话设置左栏要在打开全屏页时入场');
  const chatChrome = fs.readFileSync(path.join(APP, 'ui/app/15-chat-chrome.js'), 'utf8');
  assert.match(chatChrome, /qaSideCascade\(W_LIST/, '会话选择左栏要在打开全屏页时入场');
  assert.match(motion, /\.sn-item::after/, '主舞台导航要有悬停弹出底色');
  assert.match(motion, /\.bp-row::after/, '全屏页左栏行要有悬停弹出底色');
  assert.match(motion, /@keyframes qaBarPop/, '选中蓝条要有弹出动画');
  assert.match(chrome, /function moveSideNavInd/, '左栏选中条要能滑动');
  assert.match(motion, /\.sn-ind/, '左栏要有独立的滑动选中条');
  // 2026-12-09 晚：会话选择的聊天行蓝条改成和侧栏 / 设置同款滑动条。
  assert.match(chatChrome, /function syncCcInd/, '会话行蓝条要能滑动');
  assert.match(chatChrome, /className = 'cc-ind'/, '会话行要有独立指示器');
  assert.match(chatChrome, /W_CC_NAV_IND/, '顶部页导航也要有滑动条');
  assert.match(chrome, /function syncSetupInd/, '会话设置左栏也要有滑动条');
  const ccCss = fs.readFileSync(path.join(APP, 'ui/07-connect.css'), 'utf8');
  assert.match(ccCss, /#cc-left \.cc-ind[\s\S]{0,100}\{[^}]*transition:\s*transform[^;]*(?:\.18s|var\(--dur-base\))/s, '会话行蓝条要 180ms 滑动');
  assert.ok(ccCss.includes('#cc-left .bp-row.on::before'), '旧的逐行弹出蓝条要停用');
  assert.ok(ccCss.includes('#bp-setup-left .bp-act.on::before'), '会话设置旧的逐行蓝条也要停用');
  assert.match(ccCss, /animation:\s*none/, '旧蓝条动画要关闭');
  assert.match(ccCss, /#bp-setup-left \.setup-ind[\s\S]{0,100}\{[^}]*transition:\s*transform/s, '会话设置蓝条要滑动');
  assert.match(chatChrome, /function syncCcFilterInd/, '筛选 chip 也要滑动胶囊');
  assert.match(chatChrome, /className = 'cc-flt-ind'/, '筛选 chip 要有独立指示器');
  const shellCss = fs.readFileSync(path.join(APP, 'ui/02-shell.css'), 'utf8');
  assert.match(shellCss, /\.cc-flt-ind[\s\S]{0,400}transition:\s*transform[^;]*(?:\.18s|var\(--dur-base\))/s, '筛选胶囊要 180ms 滑动');
  assert.match(shellCss, /\.cc-filter \.filter-chip\.on\s*\{[^}]*background:\s*transparent/s, '选中 chip 不要自己换底');
  assert.match(motion, /@keyframes snIconPop/, '选中项图标要有轻弹动画');
  assert.match(motion, /\.mk-card:hover \.mk-tile/, '市场卡片图标要有悬停微动');
  assert.match(motion, /@keyframes qaSubBlockIn/, '其他左栏内容块要有入场动画');
  assert.doesNotMatch(motion, /qa-udim-enter/, '用量维度切换不要再给整块面板淡入（会看成闪烁）');
  // 用量页布局与动效：放宽画布、拔高折线、指标/范围滑动胶囊、右栏锁高。
  const usageCss = fs.readFileSync(path.join(APP, 'ui/04-usage.css'), 'utf8');
  const usageJs = fs.readFileSync(path.join(APP, 'ui/app/04-archive-usage.js'), 'utf8');
  assert.match(usageCss, /--usage-max-w:\s*1080px/, '用量页要比其他文字页更宽');
  assert.match(usageJs, /usageLineChart\(days, metric, width, 300\)/, '趋势图高度要跟卡片高度匹配');
  assert.match(usageJs, /const W = 1000, H = 44, padY = 6/, '迷你趋势线只保留上下安全边距');
  assert.match(usageJs, /const X = \(i\) => \(W \* i\) \/ \(n - 1\)/, '迷你趋势线要铺到最右边');
  assert.doesNotMatch(usageJs, /hs-last/, '末端不要再画会被卡片边缘裁掉的圆点');
  assert.doesNotMatch(usageCss, /\.hs-line\s*\{[^}]*animation:\s*hsDraw/s, 'Hero 迷你趋势线不要用会丢末端的描边动画');
  assert.doesNotMatch(usageCss, /\.uc-area\s*\{[^}]*animation:\s*hsFade/s, '折线面积不要在切范围时淡入');
  assert.match(usageCss, /\.uc-line \{ stroke-dasharray: none; stroke-dashoffset: 0; \}/, '折线不要在切范围时重描');
  assert.doesNotMatch(usageCss, /\.usage-line \.uc-dot\s*\{[^}]*animation:\s*ucFadeIn/s, '折线圆点不要在切范围时渐显');
  assert.match(usageCss, /\.uh-spark:empty\s*\{\s*display:\s*block/, '今日没有迷你曲线时也要保留高度');
  assert.match(usageJs, /function syncUsageSegInd/, '指标/范围要有滑动胶囊定位函数');
  assert.match(usageJs, /data-usage-seg="metric"/, '指标组要有独立胶囊轨道');
  assert.match(usageCss, /\.usage-seg-ind\s*\{[^}]*transition:[^}]*transform/s, '胶囊要滑动而不是瞬切');
  assert.match(usageJs, /const setRateValue\s*=/, '命中率中心数字要跟圆环一起滚');
  assert.match(usageJs, /const setSub = \(field, v\)/, '用量副标题变化要轻淡入');
  // 2026-12-12（P2-8 回归修复）：这条规则原来从没生效过（点击侧只换文案、没设过
  // disabled）。改走 qaBtnBusy 之后 disabled 真的被置上，整颗按钮会连 spinner 一起
  // 呼吸闪烁 —— 加 :not(.is-loading) 把加载态排除掉。断言跟着改，别再把旧写法钉死。
  assert.match(usageCss, /#usage-refresh-btn:disabled:not\(\.is-loading\) \{ animation: usageUpdatingPulse/, '重算中按钮要轻呼吸（但加载态已有 spinner，不能再叠呼吸）');
  assert.match(usageCss, /\.usage-table\.clickable tbody tr \{[^}]*transition:/, '可点击用量表格行悬停要平滑');
  assert.match(motion, /\.view\.qa-cards-enter \.mcard\s*\{\s*animation: qaModuleCardIn/, '模块卡片要错峰淡入');
  assert.match(motion, /\.view\.qa-sub-enter \.mk-card:nth-child\(-n\+8\) \{/, '市场前 8 张卡片淡入');
  // 2026-12-12：qoder 让第 9 张起也淡入，复核补 4 档错峰 delay 防止首屏 32 张同时亮。
  assert.match(motion, /\.view\.qa-sub-enter \.mk-card:nth-child\(n\+9\) \{/, '第 9 张起也要淡入');
  assert.match(motion, /nth-child\(n\+9\):nth-child\(-n\+16\)\s+\{ animation-delay: 140ms/, '第 9-16 张要有错峰 delay');
  assert.match(motion, /nth-child\(n\+33\)\s+\{ animation-delay: 180ms/, '第 33 张起错峰封顶');
  assert.match(motion, /@keyframes qaBtnStatePop/, '市场安装状态按钮要轻弹');
  assert.match(motion, /\.btn\.is-busy/, '连接 / 自检等忙碌按钮要轻呼吸');
  assert.match(motion, /\.bp-nav\.on \.bp-nav-ico/, '全屏页左栏选中图标要轻弹');
  // 2026-12-12（P2-8）：connRecheck 原来靠 `classList.add('is-busy')` + 把文案换成
  // 「检测中…」进忙碌态 —— 换字会让 .btn（nowrap 自适应宽）连同同行控件横跳。
  // 改走 01-base.css:759 的加载态契约：qaBtnBusy（原文案 + spinner + is-loading +
  // aria-busy + disabled）。断言跟着改成查 qaBtnBusy，语义不变（仍要求进忙碌态）。
  assert.match(
    fs.readFileSync(path.join(APP, 'ui/app/03-connection.js'), 'utf8'),
    /async function connRecheck[\s\S]{0,600}?qaBtnBusy\(btn, true\)[\s\S]{0,4000}?qaBtnBusy\(btn, false\)/,
    '连接重新检测要进入忙碌态（qaBtnBusy 契约：开/收成对）'
  );
  assert.match(fs.readFileSync(path.join(APP, 'ui/app/13-doctor.js'), 'utf8'), /doctorState\.running \? ' is-busy'/, '自检扫描按钮要进入忙碌态');
  assert.match(usageCss, /@keyframes usageUpdatingPulse/, '切换范围要有轻量更新状态');
  assert.doesNotMatch(usageCss, /usage-switching[\s\S]{0,120}opacity:\s*\.72/, '不要再用整块 72% 透明度');
  assert.match(usageCss, /#usage-page \.usage-wrap \.usage-side \{\s*height:\s*100%;\s*max-height:\s*100%/, '右栏读数不能撑出锁定高度的外框');
  assert.match(usageCss, /#usage-page\[data-udim="chats"\][\s\S]{0,220}margin-right:\s*-24px/, '归因视图右栏滚动条要贴到面板最右侧');
  assert.match(usageCss, /scrollbar-gutter:\s*stable/, '右栏滚动槽位要常驻，内容宽度不能随滚动条出现/消失跳 10px');
  assert.match(usageCss, /padding-right:\s*calc\(24px - var\(--scrollbar-w,\s*10px\)\)/, '右栏右侧内边距要扣掉滚动条，内容到面板边缘保持 24px');
  assert.match(usageCss, /grid-template-columns:\s*calc\(\(100% \+ 2px\) \* 1\.65 \/ 2\.65\)/, '按天栅格要按外框比例切，分栏线 / chip 不能比归因视图偏 1px');
  assert.match(usageCss, /round\(nearest,\s*calc\(\(100% - var\(--usage-max-w,\s*940px\)\) \/ 2\),\s*1px\)/, '居中列要吸到整像素，避免半像素偏移');
  // 全站居中列：存档 / 记忆 / 设置 / 壁纸 / 连接 / 桌宠 / 市场同样吸整像素。
  assert.match(motion, /\.detail-pane,\s*\.settings-pane\s*\{\s*--qa-center-w:\s*990px/, '存档 / 记忆 / 设置的 990 列要参与吸整像素');
  assert.match(motion, /\.bp-mode-chat \.detail-pane \{[\s\S]{0,140}margin-left: auto;[\s\S]{0,80}margin-right: auto;/, '会话选择右栏要在列表右侧剩余空间里 auto 居中');
  assert.match(motion, /\.auto-page\.cx-page,\s*\.dp-wrap,\s*\.market-page > \*\s*\{\s*--qa-center-w:\s*940px/, '940 宽居中列要参与吸整像素');
  assert.match(motion, /round\(nearest, calc\(\(100% - var\(--qa-center-w\)\) \/ 2\), 1px\)/, '居中列要用 round() 吸到整数');
  assert.match(motion, /#view-harness \.usage-wrap \{[\s\S]{0,160}round\(nearest/, '自检页的 usage-wrap 也要覆盖成吸整像素的外边距');
  assert.match(usageCss, /#usage-page\[data-fresh="1"\] \.usage-attrib\.usage-card-panel \{ animation: none; \}/, '归因面板首次显示不要再重播整块淡入');
  assert.match(usageCss, /\[data-block="days"\]\.usage-card-panel \{ animation: none; \}/, '按天块切回来时也不要重播整块淡入');
  assert.match(usageCss, /\.usage-strip-right/, '今日速览与搜索次数要左右分开');
  assert.match(usageCss, /\.usage-details\[open\] > :not\(summary\)/, '数值表展开要有淡入');
  assert.match(fs.readFileSync(path.join(APP, 'ui/app/01-boot.js'), 'utf8'), /function setUsageStripText/, '今日速览数字变化要轻淡入');
  // 顶栏一级页签：白色胶囊滑动，不再瞬间换背景；会话首页左栏也补入场。
  assert.match(chrome, /function syncTopIndicator/, '顶栏页签要有滑动胶囊定位函数');
  // 2026-12-12 卡顿修复：顶栏胶囊位置改成按按钮缓存，切换时不再每次读 4 个 offset*
  // （CPU profile 里这个函数曾独占 ~48% 样本），只在首次/resize 重测。
  assert.match(chrome, /function measureTopInd/, '顶栏胶囊坐标要批量测量');
  assert.match(chrome, /topIndCache\.rects\[key\]/, '切换时胶囊坐标走缓存，不重读布局');
  assert.match(chrome, /topIndCache\.sig = ''/, 'resize 时缓存要失效重测');
  assert.match(motion, /#tabs \.top-tab-ind/, '顶栏滑动胶囊要有样式');
  assert.match(motion, /#tabs\.has-top-ind \.nav-item\.active/, '胶囊存在时选中项不要同时保留白底');
  // 2026-12-12：切换页签文字短暂消失 —— 蓝字(50ms)先于白胶囊(200ms)到位，中途蓝底蓝字。
  assert.match(motion, /@keyframes topTabTextIn/, '顶栏选中文字要有与胶囊同步的过渡动画');
  assert.match(motion, /topTabTextIn[\s\S]{0,80}forwards/, '文字色动画要锁住终态');
  assert.match(motion, /0%,\s*55%\s*\{\s*color:\s*#fff/, '胶囊滑到位前文字保持白色（蓝底上可见）');
  assert.match(chrome, /qaSideCascade\(sideLaunch, '\.idwrap, \.side-actions'/, '会话首页左栏要逐项入场');
  assert.match(chrome, /ico\.animate\(/, '刷新头像按钮要有旋转反馈');
  // 2026-12-09 第二轮动画审查：头像淡入 / 在线圆点轻弹改走 qaAnimateOnce
  // （保存引用 + 重入 cancel），不再每次新建 Animation 叠着跑。
  assert.match(chrome, /qaAnimateOnce\(\s*img,/, '真实头像首次加载要淡入');

  assert.match(chrome, /out\.addEventListener\('finish'/, '首页提示条关闭要淡出');
  assert.match(motion, /@keyframes qaTinyFadeIn/, '搜索清空按钮出现要淡入');
  assert.match(motion, /\.view#view-sessions\.active \.bs-hint/, '会话首页提示条要有淡入');
  // 小浮层与 toast 补位：右键菜单 / 设置搜索下拉 / 旧版本报告各有入场，toast 消失时剩余项 FLIP 补位。
  assert.match(motion, /@keyframes qaMenuIn/, '右键菜单和下拉要有落位动画');
  assert.match(motion, /\.qa-msg-menu\s*\{[^}]*animation:\s*qaMenuIn/s, '消息右键菜单要播放入场');
  assert.match(motion, /\.set-search-panel:not\(\[hidden\]\)[^{]*\{[^}]*animation:\s*qaMenuIn/s, '设置搜索下拉要播放入场');
  assert.match(motion, /\.sr-ver--old \.sr-body:not\(\[hidden\]\)/, '旧版本报告展开要淡入');
  const dialogs = fs.readFileSync(path.join(APP, 'ui/app/09-dialogs.js'), 'utf8');
  assert.match(dialogs, /const dropToast = \(node\) =>/, 'toast 消失后剩余项要 FLIP 补位');
  // 2026-12-09 第二轮 N4：FLIP 改成「批量读 → 批量移除 → 批量读 → 批量播」，
  // 位移值从 moves[i].dy 取，不再在循环里边读边写。
  assert.match(dialogs, /translateY\(\$\{(?:moves\[i\]\.)?dy\}px\)/, 'FLIP 要按实际差值反向位移');
  assert.match(chrome, /qaAnimateOnce\(\s*dotEl,/, '在线状态变化时圆点要轻弹');
  assert.match(motion, /@keyframes qaLaunchRun/, '开始对话启动中要有高光扫过');
  assert.match(motion, /\.launch\.is-starting::after/, '启动中高光要挂在按钮底部');
  const marketSrc = fs.readFileSync(path.join(APP, 'ui/app/16-market.js'), 'utf8');
  const personaSrc = fs.readFileSync(path.join(APP, 'ui/app/17-persona-market.js'), 'utf8');
  // 2026-12-12：首进市场 402 条卡片分批渲染，缓存变量改名 fullHtml，并加 token 取消过期批次。
  assert.match(marketSrc, /box\.__mkHtml === fullHtml/, '市场列表相同内容不要重复铺 DOM');
  assert.match(marketSrc, /__mkBatchToken/, '分批渲染要有 token，筛选重画时取消旧批次');
  assert.match(marketSrc, /requestIdleCallback/, '剩余卡片要在空闲时补渲染，不阻塞切页');
  assert.match(marketSrc, /box\.__mkShellHtml === html/, '市场 shell 相同内容不要重复铺 DOM');
  assert.match(personaSrc, /box\.__pmHtml === html/, '人设列表相同内容不要重复铺 DOM');
  assert.match(personaSrc, /box\.__pmShellHtml === html/, '人设 shell 相同内容不要重复铺 DOM');
  const stage = fs.readFileSync(path.join(APP, 'ui/06-stage.css'), 'utf8');
  assert.doesNotMatch(stage, /\.sn-item:hover\s*\{[^}]*background:/s, '导航悬停底色不能再走瞬间背景');
  assert.doesNotMatch(stage, /\.bp-row:hover\s*\{[^}]*background:/s, '全屏页行悬停底色不能再走瞬间背景');
});

test('会话选择：默认展开的空卡体不再只剩 21px 空白，指纹去重也补渲', () => {
  const cc = read('15-chat-chrome.js');
  const ss = read('02-sse-sessions.js');
  const stage = fs.readFileSync(path.join(APP, 'ui/06-stage.css'), 'utf8');

  // 空卡体先挂「加载中…」，必须排在 5s 补拉节流之前：每轮重建都能补上占位，
  // 否则选中卡卡体只剩 21px padding（用户报「默认展开什么都没有、那一条变宽」）。
  const heal = slice(cc, 'function healEmptyBody(sel) {', 'function applyRightInner() {');
  const hintAt = heal.indexOf('body.appendChild(loadingHint())');
  const throttleAt = heal.indexOf("if (now - (lastBodyHeal[key] || 0) < 5000) return;");
  assert.ok(hintAt > 0, '空卡体要挂「加载中…」占位');
  assert.ok(throttleAt > hintAt, '占位不能放在 5s 节流之后，否则重建时又被挡掉');

  // 新建 / 只有加载占位的卡体：先清 02 的指纹，保证这次真的渲染出详情。
  assert.match(cc, /preRendered = !!\(preBody && preBody\.querySelector\('\.detail-header'\)\)/,
    '要先判断卡体里有没有真详情');
  assert.match(cc, /window\.__ccResetDetailFp\(\)/, '没有真详情时先清指纹再渲染');
  assert.match(ss, /window\.__ccResetDetailFp = function \(\) \{ lastDetailFp = null; \}/,
    '02 要暴露清指纹的钩子');

  // 兜底：万一卡体真空着，别让 21px padding 把这条卡撑得比别的高。
  assert.match(stage, /#cc-cards \.bs-cb:empty \{ display: none; \}/,
    '空卡体不能再留下 21px 空白');
});

test('技能 / 插件页卡片切回来有错峰淡入（不再是无感的 3px 轻托）', () => {
  const core = read('00-core.js');
  const motion = fs.readFileSync(path.join(APP, 'ui/10-motion-polish.css'), 'utf8');
  const usageCss = fs.readFileSync(path.join(APP, 'ui/04-usage.css'), 'utf8');

  assert.match(motion, /\.view\.qa-cards-enter \.mcard\s*\{\s*animation: qaModuleCardIn/,
    '模块卡片要用 35% 起始的柔和错峰淡入');
  assert.doesNotMatch(motion, /qaSubCardRise/, '原来的 qaSubCardRise 已删除');
  assert.match(core, /var hasModuleCards = !!v\.querySelector\('\.mcard'\)/,
    'switchTab 要识别模块页卡片');
  assert.match(core, /subCards\[sci\]\.style\.animationDelay = Math\.min\(sci \* 14, 126\)/,
    '按 DOM 顺序 14ms 错峰，封顶 126ms');
  assert.match(core, /v\.classList\.add\('qa-cards-enter'\)/,
    '技能 / 插件页用独立的卡片入场类');
  assert.match(core, /if \(hasModuleCards\) \{/,
    '顶部「扩展」页签和左侧子页切进来都要播');
  // 顶层页签只保留 2px 位移，不再给内容块加透明度入场（会看成闪一下）。
  assert.match(core, /if \(!animatePage\) \{\s*v\.classList\.add\('qa-sub-enter'\)/,
    'qa-sub-enter 只给左侧子页切换');
  assert.doesNotMatch(core, /animatePage && v\.id === 'view-usage'/,
    '用量页不再需要例外条件（顶层页签已不挂块淡入）');
  assert.match(usageCss, /@keyframes usageRiseFlat/, '用量大面板改用 4px 轻移');
  assert.match(usageCss, /#usage-page\[data-fresh="1"\] \.usage-main \{\s*animation: usageRiseFlat/,
    '用量主面板不再整块 opacity');
  assert.match(motion, /@keyframes qaSubBlockSoft/, '工具组要用 45% 起始的柔和淡入');
  assert.match(motion, /#view-harness\.qa-sub-enter \.doctor-sub-body/,
    '自检内容体不能从全透明淡入');
  assert.match(motion, /#view-connection\.qa-sub-enter \.auto-page > \.cx-card/,
    '连接页内容块要用柔和淡入');
  assert.match(motion, /#view-desktop-pet\.qa-sub-enter \.dp-wrap > \.dp-card/,
    '桌宠页内容块要用柔和淡入');
  const workspaceCss = fs.readFileSync(path.join(APP, 'ui/03-workspace.css'), 'utf8');
  assert.match(workspaceCss, /@keyframes qaStaggerSlide/, '设置页首渲保留 340ms 位移动画');
  assert.match(workspaceCss, /from \{ transform: translateX\(25px\); \}/, '设置页首渲滑动 25px');
  assert.match(workspaceCss, /@keyframes qaStaggerFade/, '设置页首渲保留 130ms 淡入');
  assert.match(workspaceCss, /\.settings-pane\.anim-stagger \{ --stagger: 20ms; \}/,
    '设置页首渲步进与左栏一致（20ms）');
  assert.match(workspaceCss, /qaStaggerSlide 340ms cubic-bezier\(\.22, 1\.16, \.36, 1\) both/,
    '设置页位移 340ms + 轻微过冲');
  assert.match(workspaceCss, /qaStaggerFade 130ms cubic-bezier\(\.33, 1, \.68, 1\) both/,
    '设置页淡入 130ms');
  assert.match(workspaceCss, /\.settings-pane\.anim-stagger > \* \{\s*animation:/,
    '设置页首渲 + 淡入');
  // 首次进入时卡片是异步渲染的：06 渲染完要补播一次。
  const settingsRender = read('06-settings-render.js');
  assert.match(core, /window\.__qaModuleCardsEnter = function \(root\)/,
    '要给首次异步渲染留补播入口');
  assert.match(settingsRender, /window\.__qaModuleCardsEnter\(box\)/,
    '模块页渲染完要通知补播');
  // 人设页卡片也是异步渲染的，同样要补播；切页窗口也要包含 view-personas。
  assert.match(read('19-personas.js'), /window\.__qaModuleCardsEnter\(box\)/,
    '人设页渲染完也要通知补播');
  assert.match(core, /v\.id === 'view-personas'/, '人设页也要进入补播窗口');
});

test('折叠面板展开 / 收起有 180ms 高度动画', () => {
  const core = read('00-core.js');
  const shell = fs.readFileSync(path.join(APP, 'ui/02-shell.css'), 'utf8');
  const workspace = fs.readFileSync(path.join(APP, 'ui/03-workspace.css'), 'utf8');

  assert.match(shell, /@keyframes qaCollOpen/, '折叠卡体要有 max-height 展开动画');
  assert.match(shell, /\.collapsible\.qa-coll-expanding > \.coll-body/,
    '展开动画要挂在 coll-body 上');
  assert.match(shell, /@keyframes qaCollClose/, '收起也要有 max-height 动画');
  assert.match(core, /function bindCollapseExpand\(\)/, '要有折叠展开驱动');
  assert.match(core, /qa-coll-expanding/, '展开时要加动画类');
  assert.match(core, /--qa-coll-h/, '展开高度要用 CSS 变量传给 keyframes');
  assert.match(core, /MAX_ANIM_HEIGHT = 900/, '超长 JSON 要跳过逐帧高度');
  assert.match(core, /d\.classList\.add\('qa-collapsing'\)/, '收起时要标记箭头状态');
  assert.match(workspace, /\.collapsible\.qa-collapsing > summary::before/,
    '收起时箭头要立即转回');
  // 会话卡（.bp-card）卡体展开 / 收起也要有高度动画。
  const ccCards = read('15-chat-chrome.js');
  const stageCss = fs.readFileSync(path.join(APP, 'ui/06-stage.css'), 'utf8');
  assert.match(stageCss, /@keyframes qaCardOpen/, '会话卡展开要有 max-height 动画');
  assert.match(stageCss, /\.bp-card\.qa-card-opening > \.bs-cb/, '会话卡卡体要加动画');
  assert.match(ccCards, /function qaCardAnimOpen/, '卡头点击要有展开驱动');
  assert.match(ccCards, /qaCardAnimClose/, '卡头点击要有收起驱动');
  assert.match(stageCss, /@keyframes qaCardClose/, '收起要有 height 动画');
  assert.match(stageCss, /@keyframes qaCardClose \{[\s\S]{0,200}padding-bottom: 0/,
    '收起要把 padding-bottom 一起收到 0，避免最后跳 21px');
  assert.match(stageCss, /contain: layout paint/, '卡体动画要隔离详情内部布局');
  assert.match(stageCss, /\.bp-card\.qa-card-closing \.bp-chev/,
    '会话卡收起时箭头要立即转');
});

test('会话选择返回时直接切换，顶层切页不误还原', () => {
  const chrome = read('14-chrome.js');
  const stage = fs.readFileSync(path.join(APP, 'ui/06-stage.css'), 'utf8');

  assert.match(chrome, /function closeBigPage\(cb\)/, '关闭要支持回调');
  // 2026-12-09 晚：打开 / 返回都不再给整页做 6px 上浮（用户反馈“莫名其妙上跳”）。
  assert.doesNotMatch(chrome, /qaAnimateOnce\(\s*av,/, '返回时不要再让主界面整页上浮');
  assert.doesNotMatch(chrome, /\.view\.active/, '返回时不要再对主界面做位移动画');
  assert.doesNotMatch(stage, /#bigpage\.qa-bp-closing/, '不再给全屏页加下滑类');
  assert.match(chrome, /__ccSuppressBpRestore = Date\.now\(\)/, '顶层切页要跳过 bpPrevSub 还原');
  // 会话选择里切左侧聊天对象 / 会话·存档·记忆：2026-12-09 晚改成横向动画，
  // 不再让整个右栏 / 卡片列表 6px 上浮。
  const ccJs = read('15-chat-chrome.js');
  assert.match(ccJs, /function animateCcCards/, '切聊天对象要逐卡横向入场');
  assert.match(ccJs, /translateX\(25px\)/, '右栏动画改横向，不再往上跳');
  assert.match(ccJs, /animated >= 12/, '只给视口内的卡片做动画，避免 50 张一起混合');
  assert.match(ccJs, /rect\.top > vh \+ 40/, '跳过视口外的卡片');
  assert.doesNotMatch(ccJs, /translateY\(6px\)/, '右栏不要再做 6px 上浮');
  assert.match(ccJs, /a\.__qaKeep = true/, '主动画不能被 settle 提前结束');
  assert.match(ccJs, /a\.__qaKeep\) continue/, 'settle 要跳过 __qaKeep 主动画');
});

test('多账号：首页头像原地摊成牌堆切换，不再用顶栏胶囊/弹出菜单', () => {
  const html = fs.readFileSync(path.join(APP, 'ui/index.html'), 'utf8');
  // 顶栏胶囊已撤：入口必须在左栏头像，而不是顶栏。
  assert.doesNotMatch(html, /qa-account-switch|qa-acc-pill/, '顶栏不再有账号胶囊');
  const js = read('21-account-switch.js');
  assert.match(js, /qa-acc-stack/, '头像后面要有叠层容器');
  assert.match(js, /qa-acc-fan/, '点头像要在原位摊开账号牌堆');
  assert.match(js, /fanTransform|fan card|错落摊开/, '牌堆要错落摊开');
  assert.match(js, /qa-acc-fan-add|data-acc-add/, '末尾要有 + 号新增牌');
  assert.match(js, /MAX_ACCOUNTS = 10/, '账号上限 10');
  assert.match(js, /bridge\.addAccount\(\)/, '点 + 要调主进程新增账号');
  assert.match(js, /qa-account-switch/, '旧 query 路径仍要兼容并清掉');
  assert.match(js, /onAccountShown/, '窗口 show 后要由主进程通知播落位动画');
  assert.match(js, /window\.qaAnimateOnce/, '新页面头像落位要复用统一动画入口');
  const stage = fs.readFileSync(path.join(APP, 'ui/06-stage.css'), 'utf8');
  assert.match(stage, /\.qa-acc-layer:nth-child\(1\)/, '叠层卡片的错位/缩放要写死在 CSS');
  assert.match(stage, /body\.qa-acc-fan-open \.qa-acc-stack/, '牌堆展开时叠层要收起');
  assert.match(stage, /\.qa-acc-fan-card\.is-active/, '当前账号牌要有选中态');
  assert.match(stage, /\.qa-acc-fan-add[\s\S]*?border:\s*2px dashed/, '+ 号牌是虚线框');
});
