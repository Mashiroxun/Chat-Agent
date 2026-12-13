// 2026-12-11：多账号切换（平铺卡片坞）回归网。
// 后端测试碰不到渲染进程，沿用源码契约断言钉住关键时序分支与产品规则：
//   · 动画只播一次：叠层卡双播修复
//   · 串号修复：头像只认 selfId
//   · 卡片坞状态机：打开清定时器 / rAF 守卫 / 焦点
//   · 产品规则：+ 号新增、上限 10、满 10 不显示 +
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const UI = read('ui/app/21-account-switch.js');
const CORE = read('ui/app/00-core.js');
const SETTINGS_EVENTS = read('ui/app/07-settings-events.js');
const DIALOGS = read('ui/app/09-dialogs.js');
const DIALOGS_CSS = read('ui/05-dialogs.css');
const MAIN = read('electron/main.js');
const PRELOAD = read('electron/preload.cjs');
const CSS = read('ui/06-stage.css');
const slice = (src, from, to) => {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `找不到起点：${from}`);
  const b = src.indexOf(to, a);
  assert.ok(b > a, `找不到终点：${to}`);
  return src.slice(a, b);
};

test('落位 class 只在 fireArrive 里挂，且带 600ms 清理', () => {
  const fire = slice(UI, 'function fireArrive()', '// ── 头像后面的叠层');
  assert.ok(fire.includes('pendingArrive = false'), '触发后必须清标志，防止重入');
  assert.ok(fire.includes('clearTimeout(arriveTimer)'), '要撤掉兜底定时器');
  assert.ok(fire.includes('clearTimeout(layerTimer)'), '要撤掉上一次的清理定时器');
  assert.ok(fire.includes('requestAnimationFrame'), '必须等下一帧再挂 class');
  assert.ok(fire.includes("classList.add('qa-acc-arrive')"), '挂 class 只在这里发生');
  assert.ok(/layerTimer = setTimeout\([\s\S]*?classList\.remove\('qa-acc-arrive'\)/.test(fire),
    '要有定时器摘掉 class，避免永久挂在元素上');
});

test('playArrivalAnimation 不直接挂 class，走 pending + refresh', () => {
  const arrive = slice(UI, 'function playArrivalAnimation()', 'function playArrival()');
  assert.ok(!arrive.includes("classList.add('qa-acc-arrive')"), '不能直接挂 class，否则 shown/visibility 双路径播两遍');
  assert.ok(arrive.includes('pendingArrive = true'), '必须置 pending 交给 renderStack 收口');
  assert.ok(arrive.includes('refresh(true).then'), '要等列表刷新完成后接住 pending（动作后 force 拉新，不复用旧响应）');
  assert.ok(/setTimeout\([\s\S]*?if \(pendingArrive\) fireArrive\(\)/.test(arrive), '列表失败要兜底补播');
});

test('renderStack 重建前后清场，杜绝旧层与新层各播一遍', () => {
  const render = slice(UI, 'function renderStack()', '// ── 牌堆（在头像原位摊开）');
  assert.ok(render.includes("classList.remove('qa-acc-arrive')"), '非补播分支重建前先摘 class');
  assert.ok(render.includes('clearTimeout(layerTimer)'), '重建前撤掉旧清理定时器');
  assert.ok(render.includes('stack.innerHTML ='), '仍用 innerHTML 整体重建');
  assert.ok((render.match(/if \(pendingArrive\) fireArrive\(\);/g) || []).length === 2,
    '重建与未重建两条分支都要接住 pending');
});

test('P3-18：落位动画播到一半遇重建，至多补播一次而非反复抖动', () => {
  const render = slice(UI, 'function renderStack()', '// ── 牌堆（在头像原位摊开）');
  assert.ok(render.includes("classList.contains('qa-acc-arrive')"), '要检测动画是否正在播');
  assert.ok(/arriveReplays < 1/.test(render), '窗口内只允许补播一次');
  assert.ok(/arriveReplays \+= 1/.test(render), '补播要计数，防止 SSE 高频推送反复重播抖动');
  // 补播分支要重给 600ms 清理，避免 class 永久挂住
  const grant = slice(render, 'if (arriving && arriveReplays < 1)', '} else {');
  assert.ok(/layerTimer = setTimeout/.test(grant) && /\}, 600\)/.test(grant),
    '补播后要重挂 600ms class 清理定时器');
  // 每次落位窗口重置额度
  const arrive = slice(UI, 'function playArrivalAnimation()', 'function playArrival()');
  assert.ok(/arriveReplays = 0/.test(arrive), '新一次落位要重置补播额度');
  // CSS 侧：动画挂在 avwrap 的子层，父级 class 保留时新层才会重播
  assert.ok(/\.avwrap\.qa-acc-arrive \.qa-acc-layer[\s\S]*?animation: qaAccLayerIn/.test(CSS),
    '动画必须挂在父级 class 上与子层，重建子层才会从 0 重播');
});

test('refresh 复用在途 Promise，force 动作后不复用旧响应', () => {
  const refresh = slice(UI, 'function refresh(force)', '// ── 事件绑定');
  assert.ok(refresh.includes('if (!force) return inflight;'), '普通轮询/入场仍复用在途 Promise');
  assert.ok(refresh.includes('return inflight.then(function () { return refresh(true); });'),
    'force 要等旧请求落地后再发新请求');
  assert.ok(refresh.includes('inflight = null'), 'finally 里要清在途引用');
});

test('头像按 selfId 取，不复用本窗口 sidebar（防串号）', () => {
  const av = slice(UI, 'function accountAvatar(account)', '// 头像加载失败兜底');
  assert.ok(!av.includes('sidebar-avatar'), '不能复用本窗口 #sidebar-avatar：窗口身份不同必然串号');
  assert.ok(!av.includes('account.active'), '头像不能依赖 active 分支');
  assert.ok(av.includes('/api/avatar/') && av.includes('initialOf'), '按 selfId 走端点，无 QQ 退首字');
  assert.ok(av.includes('data-av-fb'), 'img 要带首字兜底属性');
  const fb = slice(UI, "document.addEventListener('error'", '// 落位动画只在叠层 DOM');
  assert.ok(fb.includes("img.tagName !== 'IMG'") && fb.includes('replaceChild'), '失败时替换成首字');
  assert.ok(fb.includes('}, true);'), '必须用捕获阶段覆盖 innerHTML 重建的 img');
});

test('beforeunload 清掉 arrive 与 layer 两个定时器', () => {
  const unload = slice(UI, "window.addEventListener('beforeunload'", '})();');
  assert.ok(unload.includes('clearTimeout(arriveTimer)') && unload.includes('clearTimeout(layerTimer)'));
});

test('牌堆：摊开/收拢状态机 + 收拢必给焦点落点（不认事件对象）', () => {
  const open = slice(UI, 'function openFan()', 'function closeFan(');
  assert.ok(open.includes("fan.classList.add('open')"), '打开靠 fan.open class 触发摊开动画');
  assert.ok(open.includes('aria-expanded'), '要同步无障碍展开状态');
  const close = slice(UI, 'function closeFan(', 'function onViewportChange(');
  assert.ok(!close.includes('restoreFocus !== false'), '旧宽松判断不能留（事件对象会被误判成要还原）');
  assert.ok(close.includes('restoreFocus === false'), '切号路径要能识别出来');
  assert.ok(/var target = \(restoreFocus === false\) \? avatar/.test(close),
    '切号时焦点也要落到头像，不能悬空到 body');
  assert.ok(close.includes('target.focus('), '必须有明确的 focus 落点');
});

test('切号后焦点兜底：窗口显示/可见/获得焦点时若悬空则补回头像', () => {
  const ensure = slice(UI, 'function ensureFocusLands()', '// ── 窗口被切到前台时的落位动画');
  assert.ok(ensure.includes('document.activeElement'), '判断当前焦点');
  assert.ok(/active !== document\.body/.test(ensure), '只在焦点悬空（body）时才补');
  assert.ok(ensure.includes('avatar.focus('), '补到头像上');
  const arrive = slice(UI, 'function playArrivalAnimation()', 'function playArrival()');
  assert.ok(arrive.includes('ensureFocusLands()'), '窗口被 show 时补焦点');
  assert.ok(/visibilitychange[\s\S]*?ensureFocusLands\(\)/.test(UI), '切回窗口可见时补焦点');
  assert.ok(/window\.addEventListener\('focus', ensureFocusLands\)/.test(UI), '窗口重获焦点时补');
});

test('牌堆锚定在头像原位、错落摊开、无遮罩压暗', () => {
  const pos = slice(UI, 'function positionFan()', 'function openFan(');
  assert.ok(pos.includes('avwrap.getBoundingClientRect()'), '按头像实际位置定位');
  assert.ok(pos.includes('rect.left') && pos.includes('rect.top'), '锚定头像位置，非屏幕居中');
  // 以头像中心散开 + 夹进窗口，避免整叠探出右缘被截断
  assert.ok(pos.includes('rect.width / 2'), '以头像水平中心为基准散开');
  assert.ok(pos.includes('window.innerWidth - span'), '整叠要夹进窗口可视区，不能探出被截断');
  // B-3：断言真实渲染函数 renderFan() 里 slot() 写的 CSS 变量，而不是死函数。
  assert.ok(!UI.includes('function fanTransform('), '死函数 fanTransform 必须删除，避免测试假绿');
  const render = slice(UI, 'function renderFan()', 'function positionFan(');
  const slot = slice(render, 'function slot(i) {', 'var cards = shown.map(');
  assert.ok(/--tx:' \+ \(i \* 46\)/.test(slot), '每张卡按 46px 步长右移');
  assert.ok(/--ty:' \+ Math\.abs\(i - \(count - 1\) \/ 2\)/.test(slot), '中间高两边低的错落位移');
  assert.ok(/--rot:' \+ \(\(i - \(count - 1\) \/ 2\) \* 3\.2\)/.test(slot), '按到中点的距离旋转');
  assert.ok(/--i:' \+ i/.test(slot), '写入序号变量 --i');
  assert.ok(/--z:' \+ \(count - i\)/.test(slot), '左侧卡 z 更高，覆盖重叠区（层叠顺序）');
  assert.ok((render.match(/style="' \+ slot\(/g) || []).length === 2,
    '账号卡与 + 号卡都要用 slot() 写入同一套几何变量');
  assert.ok(/\.qa-acc-fan\s*\{[^}]*left:\s*0/.test(CSS), '容器锚定原点');
  assert.ok(!/\.qa-acc-fan\s*\{[^}]*left:\s*50%/.test(CSS), 'CSS 不能写死居中');
  assert.ok(!CSS.includes('qa-acc-backdrop'), '不再有遮罩层压暗整窗');
  // 名字默认不显示，避免重叠卡片各挂一条名字排成一串
  assert.ok(/\.qa-acc-fan-name\s*\{[^}]*opacity:\s*0/.test(CSS), '名字默认隐藏');
  assert.ok(/\.qa-acc-fan-card\.is-active \.qa-acc-fan-name[\s\S]*?opacity:\s*1/.test(CSS),
    '当前/悬停/聚焦的牌才显示名字');
  assert.ok(/\.qa-acc-fan\.open \.qa-acc-fan-card[\s\S]*?--tx/.test(CSS), '摊开态按 --tx 位移');
});

test('产品规则：头像牌堆 + 虚线 + 号 + 上限 10 时不渲染 + 卡', () => {
  assert.ok(UI.includes('var MAX_ACCOUNTS = 10;'), '账号上限 10');
  const render = slice(UI, 'function renderFan()', 'function positionFan(');
  assert.ok(render.includes('qa-acc-fan-card'), '牌堆卡片渲染');
  assert.ok(render.includes('data-acc-add="1"'), '+ 号卡带 data-acc-add 标记');
  assert.ok(/var hasAdd = canAddMore\(\)/.test(render), '上限判定走 canAddMore（空壳不能把 + 卡死）');
  assert.ok(/function canAddMore\(\)/.test(UI), '空壳复用/上限判断收在一个函数里');
  assert.ok(/if \(hasAdd\) \{[\s\S]*?data-acc-add/.test(render), '只有未达上限才渲染 + 号卡');
  const click = slice(UI, 'function onFanClick(', 'async function addNewAccount(');
  assert.ok(click.includes("hasAttribute('data-acc-add')"), '点 + 卡走新增流程');
  assert.ok(click.includes('requestAccountSwitch(id)'), '点账号卡走可返回结果的切换入口（兼容旧 send）');
  assert.ok(UI.includes('bridge.switchAccount(id)'), '切换入口仍调用 preload');
  const add = slice(UI, 'async function addNewAccount()', '// ── 窗口被切到前台时的落位动画');
  assert.ok(add.includes('bridge.addAccount()'), '点 + 调主进程新增账号');
  assert.ok(add.includes('requestAccountSwitch(result.id)'), '新增后立刻切过去');
  assert.ok(add.includes('if (!canAddMore()) return;'), '前端也拦上限（空壳可复用时不拦）');
  assert.ok(CSS.includes('.qa-acc-fan-add') && CSS.includes('border: 2px dashed'), '+ 号是虚线框');
  assert.ok(/\.qa-acc-badge\[hidden\]\s*\{\s*display:\s*none/.test(CSS),
    '单账号时 badge.hidden 必须真正隐藏（display:grid 会盖过浏览器默认 [hidden]）');
});

test('展开牌堆时原侧栏头像淡出，避免旋转卡边露出白底', () => {
  assert.ok(/body\.qa-acc-fan-open \.avwrap \.avatar\s*\{[^}]*opacity:\s*0/.test(CSS),
    '原 .avatar 硬编码 #fff 底会从旋转卡边露出，必须淡出');
  assert.ok(/body\.qa-acc-fan-open \.idbar-name[\s\S]*?opacity:\s*0/.test(CSS), '原名字也要让位');
  // 不能连带把 badge 也隐藏（原设计展开时仍显示徽章）
  assert.ok(!/body\.qa-acc-fan-open \.avwrap \.qa-acc-badge[^}]*opacity:\s*0/.test(CSS),
    '徽章不应被一并隐藏');
});

test('空壳账号：停着的隐藏，用户刚 + 拉起的 running/error 要留在牌堆里', () => {
  const vis = slice(UI, 'function visibleAccounts()', 'function canAddMore()');
  assert.ok(vis.includes("a.id === 'main'"), '主账号永远显示');
  assert.ok(vis.includes('a.selfId'), '接过 QQ 的才显示');
  assert.ok(vis.includes('a.everOnline'), 'everOnline 也算已配置');
  // 关键：+ 拉起、还没登录的账号也必须可见，否则切回主号后就再也点不回去
  // 配置 QQ（旧实现只认 selfId/everOnline，用户被锁死在主号）。
  assert.ok(/a\.state === 'running'/.test(vis), '运行中的待登录账号要占牌位');
  assert.ok(/a\.state === 'starting'/.test(vis), '启动中的待登录账号要占牌位');
  assert.ok(/a\.state === 'error'/.test(vis), '启动失败的账号要能看到并重试');
  assert.ok(!/return a\.state !== 'stopped'/.test(vis),
    '不能把所有非 stopped 都当可见：stopped 空壳才该隐藏');
  // 后端：注册表记录 everOnline，boot 只拉起已启用账号
  assert.ok(MAIN.includes('everOnline'), '注册表记录 everOnline');
  assert.ok(MAIN.includes('function markAccountOnline('), '连上 OneBot 后落盘标记');
  assert.ok(/if \(!entry\.everOnline\) continue;/.test(MAIN), 'boot 只自动拉起已启用账号');
  // 迁移的 data-2：不能凭 config 里有 wsUrl 就当成已登录；只认 .ever-online 标记
  assert.ok(/everOnline: accountEverOnline\(2\) \}, \.\.\.rows/.test(MAIN), '迁移只认标记文件');
  // 点 + 只复用“停着/上次失败”的空壳，不能复用正在跑的（否则 + 永远添加自己）
  const add = slice(MAIN, 'async function addAccount()', 'function isMainFrameIpc(');
  assert.ok(/entry\.workerState === 'stopped' \|\| entry\.workerState === 'error'/.test(add),
    '只复用停止/失败的空壳账号');
  assert.ok(!/if \(entry\.profile !== 0 && !entry\.everOnline\)/.test(add),
    '不能只看 everOnline：正在跑的空壳会让 + 重复返回同一个账号');
  assert.ok(MAIN.includes('function canAddAccount()'), '上限/空壳复用判断收在主进程');
  assert.ok(/return canAddAccount\(\);/.test(MAIN), 'accounts:can-add 与新增口径一致');
});

test('收拢态叠层与牌堆共用可见性过滤，单账号不露空卡角标', () => {
  const stack = slice(UI, 'function renderStack()', '// ── 牌堆');
  assert.ok(stack.includes('var shown = visibleAccounts()'), '叠层必须走同一套可见性过滤');
  assert.ok(/shown\.filter\(function \(a\) \{ return !a\.active; \}\)/.test(stack), '只渲染可见的其他账号');
  assert.ok(stack.includes('var many = shown.length > 1'), '单账号不显示角标');
  assert.ok(stack.includes('badge.hidden = !many'), '单账号隐藏徽章');
});

test('牌堆重叠区点哪张命中哪张：左压右 + 点击先聚焦 + 方向键导航', () => {
  const render = slice(UI, 'function renderFan()', 'function positionFan(');
  assert.ok(render.includes("';--z:'"), '卡片要带 --z 层叠序号');
  assert.ok(/--z:' \+ \(count - i\)/.test(render), '左侧卡层叠更高（count-i）');
  assert.ok(/z-index:\s*var\(--z/.test(CSS), 'CSS 用 --z 控制层级');
  assert.ok(!/\.qa-acc-fan-card:hover\s*\{[^}]*z-index/.test(CSS), 'hover 不能抬高 z-index，否则抢点击归属');
  const click = slice(UI, 'function onFanClick(', 'async function addNewAccount(');
  assert.ok(/card\.focus\(\{ preventScroll: true \}\)/.test(click), '点击先把焦点落到被点的牌');
  const key = slice(UI, 'function onFanKeyDown(', 'function onFanClick(');
  assert.ok(key.includes("event.key === 'ArrowRight'"), '方向键导航存在');
  assert.ok(/cards\[next\]\.focus/.test(key), '方向键移动焦点（蓝框跟随）');
  const open = slice(UI, 'function openFan()', 'function closeFan(');
  assert.ok(/if \(active && fan\.contains\(active\)\) return;/.test(open),
    '打开时的自动聚焦不能抢用户已点的焦点');
});

test('主进程账号池：注册表 / profile 分配 / 上限 / 独立 worker 与窗口', () => {
  assert.ok(MAIN.includes('const MAX_ACCOUNTS = 10;'), '主进程上限 10');
  assert.ok(MAIN.includes("ACCOUNTS_FILE = 'accounts.json'"), '注册表落盘文件');
  assert.ok(MAIN.includes('function readAccountRegistry()') && MAIN.includes('function writeAccountRegistry('),
    '注册表读写');
  assert.ok(MAIN.includes('function migrateLegacyAccounts('), '旧 data-2 迁移为账号 2');
  assert.ok(MAIN.includes('const accountRuntime = new Map()'), '运行期账号池');
  assert.ok(MAIN.includes('function accountDataDir(profile)') && MAIN.includes('function accountPort(profile)'),
    '数据目录 / 端口按 profile 映射');
  assert.ok(MAIN.includes('3210 + Number(profile) * 100'), '端口分配与 profile.js 口径一致');
  const add = slice(MAIN, 'async function addAccount()', 'function isMainFrameIpc(');
  assert.ok(/for \(let p = 2; p <= MAX_ACCOUNTS; p \+= 1\)/.test(add), '从 profile 2 找到 MAX_ACCOUNTS（主账号外的 MAX-1 个）');
  assert.ok(add.includes("reason: 'limit'") && add.includes("reason: 'persist'"), '上限与持久化失败都要返因');
  assert.ok(add.includes('startAccount(id)') && add.includes('ensureAccountWindow(entry)'), '新增要起 worker 并开窗');
  assert.ok(MAIN.includes('initAccountRuntime()'), '启动时恢复账号池');
});

test('主进程 IPC：add / can-add + 新增后切号', () => {
  assert.ok(MAIN.includes("ipcMain.handle('accounts:add'"), '新增账号 IPC');
  assert.ok(MAIN.includes("ipcMain.handle('accounts:can-add'"), '可否新增 IPC');
  assert.ok(MAIN.includes("ipcMain.handle('accounts:list'") && MAIN.includes('return listAccounts()'),
    '列表返回动态账号池');
  assert.ok(PRELOAD.includes('addAccount: () => ipcRenderer.invoke(\'accounts:add\')'), 'preload 暴露新增桥接');
  assert.ok(PRELOAD.includes('canAddAccount:'), 'preload 暴露上限查询');
});

test('账号窗口的桌面 IPC 按发起窗口取账号：控制台 / 日志 / 背景图不串号', () => {
  assert.ok(MAIN.includes('function accountProfileForWindow(win)'), '窗口 → profile 反查');
  assert.ok(!MAIN.includes('PROTOCOL_CONSOLE_URLS'),
    '不能在模块加载时冻结协议端地址：主进程 portOffset() 恒 0，账号 2 会打开主账号的控制台');
  const consoleHandler = slice(MAIN, "ipcMain.handle('app:open-protocol-console'", '// ── 让用户挑一个文件夹');
  assert.ok(consoleHandler.includes('BrowserWindow.fromWebContents(event.sender)'), '按 event.sender 找窗口');
  assert.ok(consoleHandler.includes('protocolConsoleUrl(which, profile)'), '地址按账号 profile 现拼');
  const logHandler = slice(MAIN, "ipcMain.handle('boot:open-log-dir'", '// 「打开技能/插件目录」');
  assert.ok(logHandler.includes('accountProfileForWindow(win)'), '日志目录按发起窗口');
  assert.ok(logHandler.includes('accountDataDir(profile)'), '账号 2 打开 data-2/logs');
  assert.ok(MAIN.includes('const UI_BG_DIR = (event) =>'), '背景图按发起窗口写入账号自己的 data/ui');
});

test('账号窗口最大化状态走 preload 订阅的 win:maximized-changed', () => {
  assert.ok(MAIN.includes("accWin.webContents.send('win:maximized-changed', true)"),
    '账号窗口最大化要更新标题栏');
  assert.ok(!/\.send\('accWin:maximized-changed'/.test(MAIN), '不能发一个没人订阅的通道');
});

test('账号窗口顶层导航与 30x 重定向只允许自己的控制台入口', () => {
  const guard = slice(MAIN, '// 账号窗口的顶层只允许', '// 插件面板 iframe 也要登记');
  assert.ok(guard.includes("accWin.webContents.on('will-redirect'"), '30x 不经过 will-navigate，必须单独拦');
  assert.ok(guard.includes('isOwnConsoleEntry(url)'), '顶层只允许 / 与 /index.html');
  assert.ok(guard.includes("u.pathname === '/' || u.pathname === '/index.html'"),
    '同源插件面板不能把自己变成顶层页面');
});

test('A-6：令牌轮换落盘失败时不报"旧钥匙已作废/已写入"', () => {
  const rotate = slice(SETTINGS_EVENTS, "$('#cfg-console-token-rotate')?.addEventListener",
    '/* ── 背景不透明度滑条');
  assert.ok(/r\?\.saved === false \|\| !!r\?\.warning/.test(rotate),
    '必须同时防 saved:false 与 warning 两种失败');
  const warnBranch = slice(rotate, 'if (persistFailed) {', '} else {');
  assert.ok(!warnBranch.includes('已作废'), '持久化失败分支不能声称旧令牌已作废');
  assert.ok(!warnBranch.includes('已写入'), '持久化失败分支不能声称已写入文件');
  assert.ok(warnBranch.includes('仅本进程生效'), '要如实说仅本进程生效');
  assert.ok(warnBranch.includes('可能复活'), '要警告重启后旧令牌可能复活');
  assert.ok(warnBranch.includes('String(r.warning)'), '要把后端 warning 原文展示给用户');
  const okBranch = rotate.slice(rotate.indexOf('} else {') + '} else {'.length);
  assert.ok(okBranch.includes('已写入配置'), '成功分支才说已写入');
  assert.ok(/persisted\.tokenFile !== false/.test(okBranch),
    '后端明确 tokenFile:false 时不能夸口文件已写入');
});

test('B-1：qaToast 接受 warn，CSS 有暖橙警示类', () => {
  const toast = slice(DIALOGS, 'function qaToast(', '// 一条 toast 消失后');
  assert.ok(/\['ok', 'err', 'warn', 'info'\]/.test(toast), 'warn 要进白名单，否则静默降级成 info');
  assert.ok(/qa-toast--\$\{tone\}/.test(toast), 'class 按 tone 生成');
  assert.ok(/\.qa-toast--warn\s*\{[^}]*var\(--orange\)/.test(DIALOGS_CSS),
    '要有 qa-toast--warn 且用暖橙色，与 err 红 / info 默认描边区分');
  assert.ok(/\.qa-toast--err\s*\{[^}]*var\(--red\)/.test(DIALOGS_CSS), 'err 仍是红色');
});

test('B-2：令牌轮换广播事件并清头像签名缓存', () => {
  const setToken = slice(CORE, 'function setConsoleAuthToken(', 'consoleTokenChannel?.addEventListener');
  assert.ok(setToken.includes("new CustomEvent('qa-console-token-changed'"), '轮换时广播事件');
  assert.ok(setToken.includes('window.dispatchEvent('), '事件挂在 window 上，跨模块可监听');
  assert.ok(setToken.includes('consoleTokenEpoch += 1'), '递增 epoch 破头像 7 天缓存');
  assert.ok(setToken.includes('img[src*="/api/avatar/"]'), '扫描已渲染头像并换新 src');
  const withToken = slice(CORE, 'function withConsoleToken(', 'function patchConsoleIframe(');
  assert.ok(withToken.includes("_tv'"), '头像 URL 带破缓存参数');
  const listener = slice(UI, "window.addEventListener('qa-console-token-changed'",
    "window.addEventListener('beforeunload'");
  assert.ok(listener.includes('stackSig =') && listener.includes('fanSig =')
    && listener.includes('manageSig ='), '要清掉所有渲染签名缓存');
  assert.ok(listener.includes('renderStack()') && listener.includes('renderFan()'), '强制重渲染头像/牌堆');
  assert.ok(listener.includes('window.qaRenderAccountsSection?.()'), '设置页账号管理头像也要重渲染');
});

test('Y-1：WebUI 端口不回退 5099，失败响应带 webuiPort 时仍可用', () => {
  const CONN = read('ui/app/03-connection.js');
  assert.ok(!/localhost:\$\{Number\(connOnboardCache\?\.webuiPort\) \|\| 5099\}/.test(CONN),
    '不能再用 || 5099 兜底');
  const load = slice(CONN, 'async function connLoadOnboard(', '/** 打开连接组件的控制台');
  assert.ok(load.includes('connWebuiPortCache = p'), '失败响应里的 webuiPort 也要缓存');
  const portFn = slice(CONN, 'function connWebuiPort()', 'async function connLoadOnboard(');
  assert.ok(!portFn.includes('5099'), '取端口函数里绝不写死 5099');
  assert.ok(portFn.includes('return null'), '拿不到端口返回 null 让调用方提示正在获取');
  const open = slice(CONN, 'async function connOpenConsole()', '/* ── 自动推进的互斥锁');
  assert.ok(open.includes('正在获取控制台端口'), '无端口时提示正在获取');
});
