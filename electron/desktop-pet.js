import { BrowserWindow, Menu, dialog, ipcMain, screen, desktopCapturer, powerMonitor, session } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as electronApi from 'electron';
// R41 的教训：webUtils 不能走具名导入（导出名不存在时 ESM 直接链接失败，
// 应用启动即崩，而 node --check 查不出来）。按 main.js 的口径从命名空间取。
const webUtils = electronApi.webUtils ?? electronApi.default?.webUtils ?? null;
import { petSize, restorePetBounds, dragPetBounds, layoutPetSpeechWindow, layoutDetachedPetSpeech } from './desktop-pet-geometry.js';
import { partitionPickedFiles } from './chat-attachments.js';

const directory = path.dirname(fileURLToPath(import.meta.url));

// 用量卡片（2026-10-24 起是一式两行的一行式用量串，窗口随之收窄）
const USAGE_CARD_SIZE = Object.freeze({ width: 380, height: 84 });
// 「直接对话」窗口：和开发工单窗同尺寸档（QQ 聊天窗的窄长比例），
// 但底部是单行输入 + 气泡列表，所以高度给到 540 才不至于一屏只放三句。
const CHAT_WINDOW_SIZE = Object.freeze({ width: 420, height: 540 });
// 卡片可见期间的数据刷新间隔：与 buildUsageStats 的 5 秒微缓存同一拍，
// 既能让「搜索：N 次」这类下面那串跟着动，又不会触发全量重算风暴。
const USAGE_REFRESH_MS = 5000;

export function createDesktopPetHost({ getMainWindow, showMainWindow, getService, getUsageToday = null, devApi = null, chatApi = null, log = console.log }) {
  let petWindow = null;
  let state = null;
  let started = false;
let startInFlight = null;   // start() 的共享 Promise 守卫（2026-11-29 加，见 start() 头部注释）
  let closed = false;
  let rendererReady = false;
  let origin = '';
  let petSession = null;
  let cursorTimer = null;
  let serviceTimer = null;
  let boundService = null;
  let dragTimer = null;

// ── 透明窗口的 setOpacity 守卫（2026-11-18 修，P2）─────────────────────────
// Windows 上 SetOpacity 会无条件给窗口挂 WS_EX_LAYERED + LWA_ALPHA，与逐像素 alpha
// 互斥 —— 透明窗口之后只画第一帧（R46 查清的"只显示第一帧就冻结"）。主窗口那条已经
// 用两道守卫挡掉（渲染侧"值不变不发"、主进程"100% 且从没调低过直接 return"），
// 桌宠是唯一没设防的透明窗口：applyState() 每次都会在默认 opacity=1 时打一次。
const opacityGuard = new WeakMap();
function applyPetOpacity(win, value) {
  if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return;
  const v = Math.min(1, Math.max(0.2, Number(value) || 1));
  const s = opacityGuard.get(win) || { layered: false, last: null };
  if (v >= 1 && !s.layered) return;   // 100% 且从未调低过 → 一次都不要打
  if (s.last === v) return;           // 值没变 → 不重复打
  if (v < 1) s.layered = true;
  s.last = v;
  opacityGuard.set(win, s);
  try { win.setOpacity(v); } catch { /* 窗口已销毁 / 平台不支持 */ }
}
  let drag = null;
  let saveTimer = null;
  let applyingBounds = false;
  let baseBounds = null;
  let speechWindow = null;
  let speechReady = false;
  let speechText = '';
  let speechRevision = 0;
  let speechSize = { width: 0, height: 0 };
  let speechAnchor = null;
  let speechLayout = null;
  let usageWindow = null;
  let usageReady = false;
  let usageData = null;
  let usageRevision = 0;
  let usageTimer = null;
  let usageRefreshTimer = null;
  let devWindow = null;
  let devReady = false;
  let chatWindow = null;
  let chatReady = false;
  let chatBusy = false;
  // 2026-11-26 终审（P3）：对话窗能发的文件必须**是用户亲自选过的**。
  //   原来 qqa-chat:send 直接信任渲染进程传来的 files[].path，主进程一层校验都没有 ——
  //   一旦对话窗出现任意脚本执行（当前 CSP 严格、渲染全用 textContent，暂未找到注入点，
  //   但这属于"只靠上游不出错"的假设），就能传 data/config.json 之类路径，由核心读出来
  //   当附件发进主人私聊。这里改成登记制：只有 pick-files（原生对话框）与
  //   register-dropped-file（preload 用 webUtils 解析真实拖放 File 后登记）返回过的
  //   路径才允许发送，且 30 分钟内有效。
  const pickedChatFiles = new Map();   // 绝对路径 → 登记时刻
  const PICKED_FILE_TTL_MS = 30 * 60 * 1000;
  const rememberPickedFile = (p) => {
    const abs = String(p || '');
    if (!abs) return;
    const now = Date.now();
    // 顺手清理过期项，避免长期运行后 Map 无界增长
    for (const [k, t] of pickedChatFiles) if (!(now >= t && now - t <= PICKED_FILE_TTL_MS)) pickedChatFiles.delete(k);   // 2026-11-27：未来时间戳视为过期
    pickedChatFiles.set(abs, now);
  };
  const isPickedFile = (p) => {
    const t = pickedChatFiles.get(String(p || ''));
    return Number.isFinite(t) && Date.now() >= t && Date.now() - t <= PICKED_FILE_TTL_MS;   // 2026-11-27：未来时间戳视为过期
  };
  let windowLayout = null;
  let captureInProgress = false;
  const ipcListeners = [];
  const ipcHandlers = [];
  const pendingCommands = [];
  const previews = new Map();
  let previewSerial = 0;

  function cancelPreviews(reason) {
    for (const pending of previews.values()) { clearTimeout(pending.timer); pending.resolve({ ok: false, error: reason }); }
    previews.clear();
  }

  const service = () => getService?.();
  const settings = () => state?.settings || {};
  const alive = () => petWindow && !petWindow.isDestroyed();
  const send = (channel, value) => { if (alive() && rendererReady) petWindow.webContents.send(channel, value); };
  const report = (error) => log(`[desktop-pet] ${error?.message || error}`);
  function validPet(event) {
    if (!alive() || event.sender !== petWindow.webContents || event.senderFrame !== petWindow.webContents.mainFrame) return false;
    try { return new URL(event.senderFrame.url).origin === origin && new URL(event.senderFrame.url).pathname === '/desktop-pet/pet.html'; } catch { return false; }
  }
  function validSpeech(event) {
    if (!speechWindow || speechWindow.isDestroyed() || event.sender !== speechWindow.webContents || event.senderFrame !== speechWindow.webContents.mainFrame) return false;
    try { const url = new URL(event.senderFrame.url); return url.origin === origin && url.pathname === '/desktop-pet/speech.html'; } catch { return false; }
  }
  const speechAlive = () => speechWindow && !speechWindow.isDestroyed();
  const sendSpeech = (channel, value) => { if (speechAlive() && speechReady) speechWindow.webContents.send(channel, value); };
  // ── 单击用量卡片 / 双击开发工单对话框 ────────────────────────────────
  // 两个窗口都是 petWindow 的子窗：随桌宠显示/隐藏、随宿主关闭一起销毁。
  // 页面同样走同源 HTTP（受统一 CSP 管），preload 只给固定几个方法。
  const usageAlive = () => usageWindow && !usageWindow.isDestroyed();
  const devAlive = () => devWindow && !devWindow.isDestroyed();
  const sendUsage = (channel, value) => { if (usageAlive() && usageReady) usageWindow.webContents.send(channel, value); };
  const sendDev = (channel, value = {}) => { if (devAlive() && devReady) devWindow.webContents.send(channel, value); };
  function validUsage(event) {
    if (!usageAlive() || event.sender !== usageWindow.webContents || event.senderFrame !== usageWindow.webContents.mainFrame) return false;
    try { const url = new URL(event.senderFrame.url); return url.origin === origin && url.pathname === '/desktop-pet/usage-card.html'; } catch { return false; }
  }
  function validDev(event) {
    if (!devAlive() || event.sender !== devWindow.webContents || event.senderFrame !== devWindow.webContents.mainFrame) return false;
    try { const url = new URL(event.senderFrame.url); return url.origin === origin && url.pathname === '/desktop-pet/dev-chat.html'; } catch { return false; }
  }
  // ── 直接对话（2026-10-24）────────────────────────────────────────────────
  // 双击桌宠的另一个落点：一对一闲聊，能收文字与表情包。
  // 与开发工单窗同构：同源页面 + 受限 preload + 三道来源校验，
  // 真正的模型调用在主进程背后的 core 里（渲染进程摸不到 key，也不直连 HTTP）。
  const chatAlive = () => chatWindow && !chatWindow.isDestroyed();
  const sendChat = (channel, value = {}) => { if (chatAlive() && chatReady) chatWindow.webContents.send(channel, value); };
  function validChat(event) {
    if (!chatAlive() || event.sender !== chatWindow.webContents || event.senderFrame !== chatWindow.webContents.mainFrame) return false;
    try { const url = new URL(event.senderFrame.url); return url.origin === origin && url.pathname === '/desktop-pet/pet-chat.html'; } catch { return false; }
  }
  // 2026-11-24 修（工作流第 1 轮 P3）：用量卡/工单/对话/气泡四个子窗的渲染进程崩溃
  // 原来只置 ready 标志并写日志，窗口既不复载也不重建（ensureXxxWindow 首行
  // `if (xAlive()) return …` 还会复用已崩窗口），气泡永久静默、子窗空白无响应，
  // 只能重启应用。对齐 petWindow 的恢复策略（2026-11-23 P2）：首次崩溃延迟 800ms
  // 重载一次（页面重新握手后 ready 标志自然恢复），稳定 60 秒后重置预算；同一窗口
  // 再崩则销毁窗口（closed 监听置空引用并复位 ready），用量/工单/对话下次打开时
  // 由各自的 ensureXxxWindow 重建。
  function attachChildRecovery(win, { label, setReady, onGiveUp = null }) {
    let reloads = 0;
    let healthyTimer = null;
    let reloadTimer = null;
    const clearTimers = () => {
      if (healthyTimer) { clearTimeout(healthyTimer); healthyTimer = null; }
      if (reloadTimer) { clearTimeout(reloadTimer); reloadTimer = null; }
    };
    win.webContents.on('did-finish-load', () => {
      if (healthyTimer) clearTimeout(healthyTimer);
      healthyTimer = setTimeout(() => { healthyTimer = null; reloads = 0; }, 60_000);
      healthyTimer.unref?.();
    });
    win.on('closed', clearTimers);
    win.webContents.on('render-process-gone', (_event, details) => {
      clearTimers();
      setReady(false);
      if (!closed && !win.isDestroyed() && reloads < 1) {
        reloads += 1;
        report(`${label}渲染进程停止（${details.reason}），800ms 后自动重载一次…`);
        reloadTimer = setTimeout(() => {
          reloadTimer = null;
          try { if (!win.isDestroyed()) win.webContents.reload(); } catch { /* 窗口可能已关 */ }
        }, 800);
        reloadTimer.unref?.();
        return;
      }
      report(`${label}渲染进程反复停止（${details.reason}），已销毁该窗口`);
      try { onGiveUp?.(); } catch { /* ignore */ }
      try { win.destroy(); } catch { /* 已销毁 */ }
    });
  }
  /** 把浮窗贴到桌宠旁边（上方优先，放不下就夹进工作区）。 */
  function anchorNearPet(win, size, place = 'above') {
    const display = baseBounds ? screen.getDisplayMatching(baseBounds) : screen.getPrimaryDisplay();
    const area = display.workArea;
    const pet = baseBounds || { x: area.x + Math.round(area.width / 2), y: area.y + Math.round(area.height / 2), width: 0, height: 0 };
    let x = Math.round(pet.x + pet.width / 2 - size.width / 2);
    let y = Math.round(pet.y - size.height - 10);
    if (place === 'right') {
      x = Math.round(pet.x + pet.width + 12);
      y = Math.round(pet.y + pet.height - size.height);
    }
    x = Math.min(Math.max(x, area.x + 8), area.x + area.width - size.width - 8);
    y = Math.min(Math.max(y, area.y + 8), area.y + area.height - size.height - 8);
    win.setBounds({ x, y, width: size.width, height: size.height });
  }
  function ensureUsageWindow() {
    if (usageAlive()) return usageWindow;
    usageWindow = new BrowserWindow({
      width: USAGE_CARD_SIZE.width, height: USAGE_CARD_SIZE.height, parent: petWindow || null, transparent: true, backgroundColor: '#00000000', frame: false,
      show: false, resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
      skipTaskbar: true, hasShadow: false, title: 'QQ Agent 今日用量', alwaysOnTop: true,
      webPreferences: { preload: path.join(directory, 'pet-usage-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, session: petSession, backgroundThrottling: false },
    });
    usageWindow.setContentProtection(true);
    usageWindow.setMenuBarVisibility(false);
    usageWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    usageWindow.webContents.on('will-navigate', (event, url) => { if (url !== `${origin}/desktop-pet/usage-card.html`) event.preventDefault(); });
    usageWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());
    usageWindow.webContents.on('did-start-loading', () => { usageReady = false; });
    attachChildRecovery(usageWindow, { label: '用量卡片', setReady: (v) => { usageReady = v; } });
    usageWindow.webContents.on('preload-error', (_event, _preloadPath, error) => report(`用量卡片 preload 加载失败：${error?.message || error}`));
    usageWindow.on('closed', () => { usageWindow = null; usageReady = false; });
    usageWindow.loadURL(`${origin}/desktop-pet/usage-card.html`).catch((error) => report(`用量卡片加载失败：${error?.message || error}`));
    return usageWindow;
  }
  function ensureDevWindow() {
    if (devAlive()) return devWindow;
    devWindow = new BrowserWindow({
      width: 452, height: 568, parent: petWindow || null, transparent: true, backgroundColor: '#00000000', frame: false,
      show: false, resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
      skipTaskbar: true, hasShadow: false, title: 'QQ Agent 开发工单', alwaysOnTop: true,
      webPreferences: { preload: path.join(directory, 'pet-devchat-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, session: petSession, backgroundThrottling: false },
    });
    devWindow.setContentProtection(true);
    devWindow.setMenuBarVisibility(false);
    devWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    devWindow.webContents.on('will-navigate', (event, url) => { if (url !== `${origin}/desktop-pet/dev-chat.html`) event.preventDefault(); });
    devWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());
    devWindow.webContents.on('did-start-loading', () => { devReady = false; });
    attachChildRecovery(devWindow, { label: '开发工单窗', setReady: (v) => { devReady = v; } });
    devWindow.webContents.on('preload-error', (_event, _preloadPath, error) => report(`开发工单窗 preload 加载失败：${error?.message || error}`));
    devWindow.on('close', (event) => { if (!closed) { event.preventDefault(); devWindow.hide(); } });
    devWindow.on('closed', () => { devWindow = null; devReady = false; });
    devWindow.loadURL(`${origin}/desktop-pet/dev-chat.html`).catch((error) => report(`开发工单窗加载失败：${error?.message || error}`));
    return devWindow;
  }
  function ensureChatWindow() {
    if (chatAlive()) return chatWindow;
    chatWindow = new BrowserWindow({
      width: CHAT_WINDOW_SIZE.width, height: CHAT_WINDOW_SIZE.height, parent: petWindow || null, transparent: true, backgroundColor: '#00000000', frame: false,
      show: false, resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
      skipTaskbar: true, hasShadow: false, title: 'QQ Agent 对话', alwaysOnTop: true,
      webPreferences: { preload: path.join(directory, 'pet-chat-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, session: petSession, backgroundThrottling: false },
    });
    chatWindow.setContentProtection(true);
    chatWindow.setMenuBarVisibility(false);
    chatWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    chatWindow.webContents.on('will-navigate', (event, url) => { if (url !== `${origin}/desktop-pet/pet-chat.html`) event.preventDefault(); });
    chatWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());
    chatWindow.webContents.on('did-start-loading', () => { chatReady = false; });
    attachChildRecovery(chatWindow, { label: '对话窗', setReady: (v) => { chatReady = v; } });
    chatWindow.webContents.on('preload-error', (_event, _preloadPath, error) => report(`对话窗 preload 加载失败：${error?.message || error}`));
    chatWindow.on('close', (event) => { if (!closed) { event.preventDefault(); chatWindow.hide(); } });
    chatWindow.on('closed', () => { chatWindow = null; chatReady = false; chatBusy = false; });
    chatWindow.loadURL(`${origin}/desktop-pet/pet-chat.html`).catch((error) => report(`对话窗加载失败：${error?.message || error}`));
    return chatWindow;
  }
  function clearUsageTimers() {
    if (usageTimer) clearTimeout(usageTimer);
    usageTimer = null;
    if (usageRefreshTimer) clearInterval(usageRefreshTimer);
    usageRefreshTimer = null;
  }
  function hideUsageWindow() {
    clearUsageTimers();
    if (usageAlive()) usageWindow.hide();
  }
  function pushUsage(data) {
    usageData = {
      totals: data.totals || {},
      range: data.range || 'today',
      // 卡片第二行「搜索：N 次」的数据口（2026-10-24 一行式用量串）
      searchCount: Number(data.searchCount) || 0,
    };
    usageRevision++;
    // 页面可能还没加载完：ready 时会主动来取一次（qqa-pet-usage:ready）。
    if (usageAlive() && !usageWindow.webContents.isLoading()) sendUsage('qqa-pet-usage:data', { data: usageData, revision: usageRevision });
  }
  async function refreshUsageData() {
    if (!usageAlive() || typeof getUsageToday !== 'function') return;
    let data;
    try { data = await getUsageToday(); }
    catch { return; }
    // 窗口可能在等待期间被收掉：晚到的数据不再推送
    if (!usageAlive() || !data || data.ok === false) return;
    pushUsage(data);
  }
  async function presentUsage() {
    if (!alive() || !baseBounds) return { ok: false, error: '桌宠窗口未就绪' };
    if (typeof getUsageToday !== 'function') return { ok: false, error: '用量统计暂不可用' };
    const data = await getUsageToday();
    if (!data || data.ok === false) return { ok: false, error: data?.error || '用量统计暂不可用' };
    const win = ensureUsageWindow();
    pushUsage(data);
    anchorNearPet(win, USAGE_CARD_SIZE, 'above');
    win.showInactive();
    clearUsageTimers();
    usageTimer = setTimeout(() => { if (usageAlive()) hideUsageWindow(); }, 16000);
    // 常驻期间定时重取统计：下面那串（搜索次数）和主串一起刷新，
    // 不停在单击那一刻的旧数字上。数据口是与顶栏同源的实时 todayUsage
    // （O(1)：读 usage-today.json + 运行中会话），5 秒一次毫无负担 ——
    // ⚠️ 不能走 buildUsageStats：它的结果缓存 3 小时，“刷新”会一直读到同
    // 一份旧快照（2026-10-24 实测：顶栏 375 次时卡片停在 350）。
    usageRefreshTimer = setInterval(() => { void refreshUsageData(); }, USAGE_REFRESH_MS);
    return { ok: true };
  }
  function openDevChat() {
    if (!alive() || !baseBounds) return false;
    if (chatAlive()) chatWindow.hide();
    const win = ensureDevWindow();
    anchorNearPet(win, { width: 452, height: 568 }, 'right');
    win.show();
    win.focus();
    sendDev('qqa-dev:refresh');
    return true;
  }
  /**
   * 双击桌宠：按设置打开「直接对话」或「开发工单」。
   * 两个窗口互斥（两张几乎叠在一起的卡片，用户分不清哪个是哪个），
   * 各自打开时会把另一张收起来 —— 见 openChat / openDevChat 的首行。
   */
  function openDoubleClickTarget() {
    if (!alive() || !baseBounds) return false;
    return settings().doubleClick === 'dev' ? openDevChat() : openChat();
  }
  function openChat() {
    if (!alive() || !baseBounds) return false;
    if (devAlive()) devWindow.hide();
    const win = ensureChatWindow();
    anchorNearPet(win, CHAT_WINDOW_SIZE, 'right');
    win.show();
    win.focus();
    // 落一条日志：这条窗口连的是哪个会话。用户分不清"我到底在新版还是旧版"时，
    // 日志里这一行比界面更可信（旧版这里会带上群名，新版只有 private:<机器人自己的号>）。
    try {
      const api = chatApi?.();
      const key = api?.chatKey || '(未就绪：协议端未连接)';
      log(`打开对话窗：专属会话 ${key}`);
    } catch { /* 只是日志，拿不到就算了 */ }
    sendChat('qqa-chat:refresh');
    return true;
  }
  function layoutSpeech() {
    if (!speechAlive() || !baseBounds || !speechText || !speechSize.width) return null;
    const next = layoutDetachedPetSpeech(baseBounds, speechAnchor, speechSize, screen.getAllDisplays(), screen.getPrimaryDisplay().id);
    const old = speechWindow.getBounds();
    if (old.width !== next.bounds.width || old.height !== next.bounds.height) speechWindow.hide();
    if (Object.keys(next.bounds).some((key) => old[key] !== next.bounds[key])) speechWindow.setBounds(next.bounds);
    speechLayout = next;
    sendSpeech('qqa-pet-speech:layout', { revision: speechRevision, tail: next.tail });
    return { revision: speechRevision, tail: next.tail };
  }
  function presentSpeech(text) {
    if (!alive() || state?.enabled === false || settings().visible === false) return;
    const content = Array.from(String(text || '').trim()).slice(0, 1500).join('');
    if (!content) return;
    speechWindow?.hide();
    speechText = content;
    speechSize = { width: 0, height: 0 };
    speechLayout = null;
    speechRevision++;
    sendSpeech('qqa-pet-speech:update', { text: content, revision: speechRevision, speechLimit: publicLayout().speechLimit });
  }
  function handleSpeech(channel, callback) {
    ipcMain.handle(channel, async (event, value) => { if (!validSpeech(event)) throw new Error('桌宠气泡 IPC 来源无效'); return callback(value); });
    ipcHandlers.push(channel);
  }
  function handleUsage(channel, callback) {
    ipcMain.handle(channel, async (event, value) => { if (!validUsage(event)) throw new Error('用量卡片 IPC 来源无效'); return callback(value); });
    ipcHandlers.push(channel);
  }
  function listenUsage(channel, callback) {
    const wrapped = (event, value) => { if (validUsage(event)) { try { callback(value); } catch (error) { report(error); } } };
    ipcMain.on(channel, wrapped);
    ipcListeners.push([channel, wrapped]);
  }
  function handleDev(channel, callback) {
    ipcMain.handle(channel, async (event, value) => { if (!validDev(event)) throw new Error('开发工单窗 IPC 来源无效'); return callback(value); });
    ipcHandlers.push(channel);
  }
  function listenDev(channel, callback) {
    const wrapped = (event, value) => { if (validDev(event)) { try { callback(value); } catch (error) { report(error); } } };
    ipcMain.on(channel, wrapped);
    ipcListeners.push([channel, wrapped]);
  }
  function handleChat(channel, callback) {
    ipcMain.handle(channel, async (event, value) => { if (!validChat(event)) throw new Error('对话窗 IPC 来源无效'); return callback(value); });
    ipcHandlers.push(channel);
  }
  function listenChat(channel, callback) {
    const wrapped = (event, value) => { if (validChat(event)) { try { callback(value); } catch (error) { report(error); } } };
    ipcMain.on(channel, wrapped);
    ipcListeners.push([channel, wrapped]);
  }
  function listen(channel, callback) {
    const wrapped = (event, value) => { if (validPet(event)) { try { callback(value); } catch (error) { report(error); } } };
    ipcMain.on(channel, wrapped);
    ipcListeners.push([channel, wrapped]);
  }
  function handle(channel, callback) {
    ipcMain.handle(channel, async (event, value) => { if (!validPet(event)) throw new Error('桌宠 IPC 来源无效'); return callback(value); });
    ipcHandlers.push(channel);
  }
  async function update(patch) {
    try { return await service()?.updateSettings?.(patch); } catch (error) { report(error); return null; }
  }
  function openConsole() {
    showMainWindow?.();
    const main = getMainWindow?.();
    if (main && !main.isDestroyed()) {
      const open = () => { if (!main.isDestroyed()) main.webContents.send('qqa-pet:open-console'); };
      if (main.webContents.isLoading()) main.webContents.once('did-finish-load', open);
      else open();
    }
  }
  function persistPosition() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (alive() && baseBounds) {
      const { x, y } = baseBounds;
      void update({ position: { x, y } });
    }
  }
  function publicLayout() {
    return windowLayout ? { scene: { ...windowLayout.scene }, speechLimit: { ...windowLayout.speechLimit } } : { scene: { left: 0, top: 0, ...petSize(settings().scale) }, speechLimit: { width: 1, height: 1 } };
  }
  function applyWindowGeometry(force = false) {
    if (!alive() || !baseBounds || drag) return publicLayout();
    const next = layoutPetSpeechWindow(baseBounds, {}, screen.getAllDisplays(), screen.getPrimaryDisplay().id);
    const changed = JSON.stringify(next) !== JSON.stringify(windowLayout);
    windowLayout = next;
    const old = petWindow.getBounds();
    if (Object.keys(next.bounds).some((key) => old[key] !== next.bounds[key])) {
      applyingBounds = true;
      try { petWindow.setBounds(next.bounds); } finally { applyingBounds = false; }
    }
    if (changed || force) {
      send('qqa-pet:layout', publicLayout());
      sendSpeech('qqa-pet-speech:limits', publicLayout().speechLimit);
    }
    layoutSpeech();
    return publicLayout();
  }
  function clearSpeechSize() {
    speechSize = { width: 0, height: 0 };
    speechText = '';
    speechLayout = null;
    speechRevision++;
    if (speechAlive()) speechWindow.hide();
    sendSpeech('qqa-pet-speech:reset', { revision: speechRevision });
    return publicLayout();
  }
  function endDrag() {
    if (!drag) return;
    drag = null;
    clearInterval(dragTimer);
    dragTimer = null;
    if (alive()) {
      baseBounds = restorePetBounds(baseBounds, petSize(settings().scale), screen.getAllDisplays(), screen.getPrimaryDisplay().id);
      applyWindowGeometry();
      persistPosition();
    }
  }
  function tickDrag() {
    if (!drag || !alive()) return;
    drag.lastTick = Date.now();
    const next = dragPetBounds(screen.getCursorScreenPoint(), drag.offset, drag.size);
    // Always write width and height with position: fractional DPI must not grow it.
    baseBounds = { x: next.x + drag.scene.left, y: next.y + drag.scene.top, width: drag.scene.width, height: drag.scene.height };
    windowLayout = { ...windowLayout, bounds: next };
    petWindow.setBounds(next);
    layoutSpeech();
  }
  function beginDrag() {
    if (drag || !alive() || settings().positionLocked || settings().mouseThrough) return;
    const cursor = screen.getCursorScreenPoint();
    const bounds = petWindow.getBounds();
    drag = { offset: { x: cursor.x - bounds.x, y: cursor.y - bounds.y }, size: { width: bounds.width, height: bounds.height }, scene: { ...publicLayout().scene }, lastTick: Date.now() };
    dragTimer = setInterval(() => {
      // 32ms 的拖动轮询与窗口销毁/显示器拔插存在竞态：回调里 getBounds/setBounds
      // 抛错会冒到 uncaughtException。拖动是高频路径，必须自己收住。
      try { if (drag && Date.now() - drag.lastTick > 80) tickDrag(); } catch { /* 窗口已销毁 */ }
    }, 32);
  }
  async function importModel() {
    // 2026-11-24 修（工作流第 1 轮 P3）：pickModel 对非 .model3.json 后缀会 throw，
    // 原来这个 await 在 try 之外，菜单 click（void importModel）又丢弃 rejection，
    // 用户选错文件后界面零反馈（错误只落到 fatal 日志）。把选文件一并纳入
    // try/catch，沿用下方 catch 的 speech 气泡出口提示用户。
    try {
      const filename = await host.pickModel();
      if (filename) await service()?.importModel?.(filename);
    } catch (error) {
      report(error);
      host.command({ type: 'speech', text: `导入失败：${error.message}` });
    }
  }
  function contextMenu() {
    if (!alive()) return;
    const cfg = settings();
    Menu.buildFromTemplate([
      { label: '打开桌宠控制台', click: openConsole },
      {
        label: '双击桌宠',
        submenu: [
          { label: '直接对话', type: 'radio', checked: cfg.doubleClick !== 'dev', click: () => void update({ doubleClick: 'chat' }) },
          { label: '开发工单', type: 'radio', checked: cfg.doubleClick === 'dev', click: () => void update({ doubleClick: 'dev' }) }
        ]
      },
      { label: '导入 Live2D 角色模型…', click: () => void importModel() },
      { type: 'separator' },
      { label: '看看当前屏幕', enabled: state?.enabled !== false, click: () => void service()?.observeNow?.({ manual: true }).catch(report) },
      { label: '视线跟随鼠标', type: 'checkbox', checked: cfg.gazeTracking !== false, click: (item) => void update({ gazeTracking: item.checked }) },
      { label: '固定位置', type: 'checkbox', checked: !!cfg.positionLocked, click: (item) => void update({ positionLocked: item.checked }) },
      { label: '始终置顶', type: 'checkbox', checked: cfg.alwaysOnTop !== false, click: (item) => void update({ alwaysOnTop: item.checked }) },
      { label: '鼠标穿透（从控制台关闭）', type: 'checkbox', checked: !!cfg.mouseThrough, click: (item) => void update({ mouseThrough: item.checked }) },
      { type: 'separator' },
      { label: '隐藏桌宠', click: () => void update({ visible: false }) },
    ]).popup({ window: petWindow });
  }
  function applyState() {
    if (!alive() || !state) return;
    const cfg = settings();
    if (cfg.positionLocked || cfg.mouseThrough) endDrag();
    petWindow.setAlwaysOnTop(cfg.alwaysOnTop !== false, 'floating');
    applyPetOpacity(petWindow, cfg.opacity);
    petWindow.setIgnoreMouseEvents(!!cfg.mouseThrough, { forward: true });
    const visible = state.enabled !== false && cfg.visible !== false;
    if (!visible) clearSpeechSize();
    if (speechAlive()) {
      speechWindow.setAlwaysOnTop(cfg.alwaysOnTop !== false, 'floating');
      applyPetOpacity(speechWindow, cfg.opacity);
      speechWindow.setIgnoreMouseEvents(!!cfg.mouseThrough, { forward: true });
    }
    if (!drag) {
      baseBounds = restorePetBounds(cfg.position, petSize(cfg.scale), screen.getAllDisplays(), screen.getPrimaryDisplay().id);
      applyWindowGeometry();
    }
    if (visible && rendererReady) petWindow.showInactive();
    else petWindow.hide();
    // 桌宠隐藏 = 它的子窗也一起收起（用量卡片 / 开发工单 / 直接对话）
    if (!visible) {
      hideUsageWindow();
      if (devAlive()) devWindow.hide();
      if (chatAlive()) chatWindow.hide();
    }
    send('qqa-pet:state-update', state);
    send('qqa-pet:visibility', visible);
  }
  function displaysChanged() {
    try {
      if (!alive() || drag) return;
      baseBounds = restorePetBounds(baseBounds, petSize(settings().scale), screen.getAllDisplays(), screen.getPrimaryDisplay().id);
      applyWindowGeometry(true);
      persistPosition();
    } catch { /* display 事件与窗口销毁/热插拔竞态 */ }
  }
  function reconcileService() {
    if (closed) return;
    try {
      const next = service();
      if (!next) {
        if (boundService) {
          boundService = null;
          state = { ...state, enabled: false };
          applyState();
        }
        return;
      }
      const changed = next !== boundService;
      if (changed) cancelPreviews('桌宠插件已重新加载，请重新预览动作');
      boundService = next;
      // bindHost is idempotent. Also call it for the same instance: disabling a
      // plugin detaches its host, and re-enabling need not recreate the service.
      next.bindHost?.(host);
      if (changed) {
        state = next.getState?.() || state;
        applyState();
      }
    } catch (error) { report(error); }
  }

  // 2026-10-28：宿主"没起来"的原因。硬闸（软件渲染 + 沙箱，拿不到 WebGL）会
  // 主动跳过建窗，此时 available 为 false —— 但界面原来只会说"请通过桌面程序
  // 打开桌宠"，是错的，用户会以为软件坏了。把真实原因带出去给界面显示。
  let hostUnavailableReason = '';
  // 最近一次 start 的参数：崩溃/手动关闭后，界面上的「重新打开桌宠」用它重建窗口。
  let lastStartOpts = null;
  const host = {
    // ⚠️ 必须是**严格布尔**。原来写的是 `started && !closed && Boolean(alive())`，
    //    未启动时整个表达式是 undefined；而 service 侧判的是
    //    `Boolean(host && host.available !== false)` —— `undefined !== false` 为真，
    //    于是「桌宠窗口根本没建起来」会被当成「可用」。后果有两层：
    //    界面上一直显示「正在加载」而不是本该显示的「请通过 QQ Agent 桌面程序
    //    打开桌宠」，排障时方向直接跑偏；send() 也会往一个不存在的窗口发命令。
    get available() { return Boolean(started && !closed && alive()); },
    get unavailableReason() { return hostUnavailableReason; },
    markUnavailable(reason) { hostUnavailableReason = String(reason || ''); return host; },
    async start({ port, consoleToken = '' }) {
      // 2026-11-29 修（回归复查 P2）：11-28 把 started 提交挪到链路就绪后，顺带
      // 失去了原来"开头置位"充当的重入闸 —— 从进入 start() 到 loadURL 完成
      // 约 1 秒+的窗口内，第二个 start()（两个控制台页同时点"重新打开"、或启动
      // 链在途时收到 reopen）会双重进入：ipcMain.handle 重复注册抛错、先建的
      // 窗口被模块级变量覆盖成隐藏僵尸窗。加共享 Promise 守卫：在途的 start()
      // 直接复用同一个 Promise，不开第二次。
      if (startInFlight) return startInFlight;
      if (started && !closed) return Promise.resolve(host);
      if (!Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535) throw new Error('桌宠服务端口无效');
      const run = (async () => {
      try {
      lastStartOpts = { port, consoleToken };
      // 2026-11-28 修（审查 P2）：started/closed 原来在窗口创建**之前**提交 ——
      // session.fromPartition / new BrowserWindow 阶段抛错时 started=true 残留：
      // 后续所有 start() 被首行 `started && !closed` 短路成 no-op，reopen() 还会
      // 假报成功（{ok:true} 但什么都没发生、hostUnavailableReason 还被清空）。
      // 状态提交挪到窗口链路全部就绪之后（见函数尾）—— 中段失败时 started 保持
      // false，允许重试；loadURL 失败路径本就有 host.close() 收尾 + 重抛。
      closed = false;
      // 上一次 start 若在中段失败（见下方整体 try/catch），可能留下定时器。
      // 重试前先清掉，避免同一个 host 里叠出两套 cursor/service 轮询。
      if (cursorTimer) { clearInterval(cursorTimer); cursorTimer = null; }
      if (serviceTimer) { clearInterval(serviceTimer); serviceTimer = null; }
      origin = `http://127.0.0.1:${Number(port)}`;
      petSession = session.fromPartition('qqa-desktop-pet');
      petSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
      petSession.setPermissionCheckHandler(() => false);
      // 2026-12-06（P3）：主窗口的 defaultSession 已强制 direct，桌宠用的是独立
      // partition；这里同样必须直连，否则某些系统代理/PAC 会把 127.0.0.1 的
      // /api/desktop-pet/model/* 请求转走，而该请求带着进程私有的 x-console-token。
      try {
        await petSession.setProxy({ mode: 'direct' });
      } catch (error) {
        report(`桌宠网络直连设置失败（继续以系统代理运行）：${error?.message || error}`);
      }
      petSession.webRequest.onBeforeSendHeaders({ urls: [`${origin}/api/desktop-pet/model/*`] }, (details, callback) => {
        let permitted = false;
        try { const url = new URL(details.url); permitted = url.origin === origin && url.pathname.startsWith('/api/desktop-pet/model/'); } catch { /* reject token injection */ }
        const requestHeaders = { ...details.requestHeaders };
        if (permitted && consoleToken) requestHeaders['x-console-token'] = String(consoleToken);
        callback({ requestHeaders });
      });
      petWindow = new BrowserWindow({
        ...petSize(1), transparent: true, backgroundColor: '#00000000', frame: false,
        show: false, resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
        skipTaskbar: true, hasShadow: false, title: 'QQ Agent 桌宠', alwaysOnTop: true,
        webPreferences: { preload: path.join(directory, 'pet-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, session: petSession, backgroundThrottling: true },
      });
      // Windows excludes our overlay from the image observed by the companion.
      petWindow.setContentProtection(true);
      petWindow.setMenuBarVisibility(false);
      petWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      petWindow.webContents.on('will-navigate', (event, url) => { if (url !== `${origin}/desktop-pet/pet.html`) event.preventDefault(); });
      petWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());
      petWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
        const details = typeof level === 'object' && level ? level : { level, message, lineNumber: line, sourceId };
        const source = String(details.sourceId || '').split(/[?#]/)[0].slice(-160);
        log(`[desktop-pet renderer:${details.level ?? 'log'}] ${String(details.message || '').slice(0, 1800)}${source ? ` (${source}:${details.lineNumber || 0})` : ''}`);
      });
      petWindow.webContents.on('preload-error', (_event, _preloadPath, error) => {
        report(`桌宠 preload 加载失败：${error?.message || error}`);
        // preload 挂了 → 页面永远不会发 qqa-pet:ready → rendererReady 恒 false →
        // 窗口永远不显示，但 available 仍为 true（控制台显示"已就绪"）。整组收掉。
        try { host.close(); } catch { /* ignore */ }
      });
      petWindow.webContents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => report(`桌宠${isMainFrame ? '页面' : '资源'}加载失败（${code}）：${description}`));
      petWindow.webContents.on('did-start-loading', () => { rendererReady = false; endDrag(); clearSpeechSize(); cancelPreviews('桌宠页面已重新加载，请稍后重试'); });
      // 2026-11-23 修（P2）：渲染进程崩了不能只把 rendererReady 置 false ——
      // available 仍是 true，控制台显示“可用”，send() 却一直往 pendingCommands 里堆。
      // 稳定加载 60 秒后才恢复重载预算；第一次崩自动重载一次，再崩就整组收掉。
      let rendererReloads = 0;
      let rendererHealthyTimer = null;
      let rendererReloadTimer = null;
      petWindow.webContents.on('did-finish-load', () => {
        if (rendererHealthyTimer) clearTimeout(rendererHealthyTimer);
        rendererHealthyTimer = setTimeout(() => { rendererHealthyTimer = null; rendererReloads = 0; }, 60_000);
        rendererHealthyTimer.unref?.();
      });
      petWindow.webContents.on('render-process-gone', (_event, details) => {
        if (rendererHealthyTimer) { clearTimeout(rendererHealthyTimer); rendererHealthyTimer = null; }
        if (rendererReloadTimer) { clearTimeout(rendererReloadTimer); rendererReloadTimer = null; }
        rendererReady = false; endDrag(); clearSpeechSize(); cancelPreviews('桌宠渲染进程已停止');
        if (!closed && alive() && rendererReloads < 1) {
          rendererReloads += 1;
          report(`桌宠渲染进程停止（${details.reason}），正在自动重载一次…`);
          // 捕获崩溃窗口：800ms 内用户点了「重新打开桌宠」时，模块级 petWindow
          // 已指向新窗口；旧定时器绝不能 reload 新窗口（会打断正在加载的页面）。
          const crashedWindow = petWindow;
          rendererReloadTimer = setTimeout(() => {
            rendererReloadTimer = null;
            if (closed || petWindow !== crashedWindow || crashedWindow.isDestroyed()) return;
            try { crashedWindow.webContents.reload(); } catch { /* 窗口可能已关 */ }
          }, 800);
          rendererReloadTimer.unref?.();
        } else {
          report(`桌宠渲染进程反复停止（${details.reason}），已关闭桌宠窗口，请从设置里重新打开`);
          try { host.close(); } catch { /* ignore */ }
        }
      });
      petWindow.on('show', () => send('qqa-pet:visibility', true));
      petWindow.on('hide', () => { endDrag(); clearSpeechSize(); cancelPreviews('桌宠已隐藏，预览已停止'); send('qqa-pet:visibility', false); });
      petWindow.on('move', () => {
        if (applyingBounds || drag || !baseBounds || !windowLayout) return;
        const actual = petWindow.getBounds(), expected = windowLayout.bounds;
        if (actual.x === expected.x && actual.y === expected.y) return;
        baseBounds = { ...baseBounds, x: baseBounds.x + actual.x - expected.x, y: baseBounds.y + actual.y - expected.y };
        windowLayout = { ...windowLayout, bounds: actual };
        layoutSpeech();
        clearTimeout(saveTimer); saveTimer = setTimeout(persistPosition, 500);
      });
      petWindow.on('close', (event) => {
        if (closed) return;
        event.preventDefault();
        void update({ visible: false });
      });
      petWindow.on('closed', () => {
        if (rendererHealthyTimer) { clearTimeout(rendererHealthyTimer); rendererHealthyTimer = null; }
        if (rendererReloadTimer) { clearTimeout(rendererReloadTimer); rendererReloadTimer = null; }
        if (!closed) host.close();
        petWindow = null;
        rendererReady = false;
        speechSize = { width: 0, height: 0 };
        baseBounds = null;
        windowLayout = null;
      });
      handle('qqa-pet:state', () => state || service()?.getState?.() || {});
      handle('qqa-pet:observe', () => service()?.observeNow?.({ manual: true }));
      handle('qqa-pet:speech', (value) => { presentSpeech(value?.text); return { ok: true }; });
      listen('qqa-pet:speech-close', clearSpeechSize);
      listen('qqa-pet:speech-anchor', (value) => {
        if (!value || !['left', 'top', 'width', 'height'].every((key) => Number.isFinite(value[key]) && Math.abs(value[key]) <= 32768) || value.width < 0 || value.height < 0) return;
        speechAnchor = { left: value.left, top: value.top, width: value.width, height: value.height };
        layoutSpeech();
      });
      handleSpeech('qqa-pet-speech:ready', () => {
        speechReady = true;
        return { text: speechText, revision: speechRevision, speechLimit: publicLayout().speechLimit };
      });
      handleSpeech('qqa-pet-speech:measure', (value) => {
        if (!value || !Number.isFinite(value.width) || !Number.isFinite(value.height) || value.width < 0 || value.height < 0 || value.width > 32768 || value.height > 32768 || ((value.width === 0) !== (value.height === 0))) throw new Error('桌宠气泡尺寸无效');
        if (value.revision !== speechRevision || !speechText) return null;
        if (!value.width) { clearSpeechSize(); return null; }
        speechSize = { width: Math.ceil(value.width), height: Math.ceil(value.height) };
        return layoutSpeech();
      });
      handleSpeech('qqa-pet-speech:present', (revision) => {
        if (revision !== speechRevision || !speechText || !speechLayout || !speechReady || !alive() || !petWindow.isVisible() || state?.enabled === false || settings().visible === false) return false;
        speechWindow.showInactive();
        return true;
      });
      handle('qqa-pet:preview', (value) => {
        if (!value || typeof value.modelId !== 'string' || !/^pet-[a-f0-9-]{36}$/.test(value.modelId)) throw new Error('角色预览标识无效');
        if (typeof value.dataUrl !== 'string' || !value.dataUrl.startsWith('data:image/png;base64,') || value.dataUrl.length > Math.ceil(512 * 1024 / 3) * 4 + 22) throw new Error('角色预览必须是512KB以内的PNG图片');
        return service()?.cacheModelPreview?.(value.modelId, value.dataUrl) || { ok: false, skipped: true };
      });
      listen('qqa-pet:ready', () => {
        rendererReady = true;
        applyState();
        applyWindowGeometry(true);
        for (const command of pendingCommands.splice(0)) send('qqa-pet:command', command);
      });
      listen('qqa-pet:open-console', openConsole);
      listen('qqa-pet:menu', contextMenu);
      listen('qqa-pet:drag-start', beginDrag);
      listen('qqa-pet:drag-tick', tickDrag);
      listen('qqa-pet:drag-end', endDrag);
      listen('qqa-pet:interact', () => { if (Date.now() - (host.lastInteraction || 0) >= 500) { host.lastInteraction = Date.now(); service()?.recordInteraction?.('click'); } });
      // 单击：今日用量卡片（数据由主进程现算，渲染进程拿不到任何密钥/文件能力）
      handle('qqa-pet:usage-today', () => presentUsage());
      listen('qqa-pet:usage-close', () => hideUsageWindow());
      handleUsage('qqa-pet-usage:ready', () => { usageReady = true; return { data: usageData, revision: usageRevision }; });
      listenUsage('qqa-pet-usage:close', () => hideUsageWindow());
      // 双击：按设置打开「直接对话」或「开发工单」（默认对话）
      listen('qqa-pet:dev-open', () => { openDoubleClickTarget(); });
      listen('qqa-pet:tap-double', () => { openDoubleClickTarget(); });
      handleDev('qqa-dev:snapshot', (selected) => devApi?.()?.snapshot?.(String(selected || '').slice(0, 120)) || { ok: false, available: false, error: '开发工单不可用' });
      handleDev('qqa-dev:detail', (value) => {
        const id = String(value?.id || '').slice(0, 120);
        if (!id) throw new Error('会话标识无效');
        const from = Number(value?.from);
        return devApi?.()?.detail?.(id, Number.isFinite(from) && from > 0 ? from : 0) || { ok: false, error: '开发工单不可用' };
      });
      handleDev('qqa-dev:send', (value) => {
        const id = String(value?.id || '').slice(0, 120);
        const text = String(value?.text || '').slice(0, 8000);
        if (!id || !text.trim()) throw new Error('会话或消息为空');
        return devApi?.()?.send?.(id, text) || { ok: false, error: '开发工单不可用' };
      });
      handleDev('qqa-dev:new', (text) => devApi?.()?.newSession?.(String(text || '').slice(0, 8000)) || { ok: false, error: '开发工单不可用' });
      handleDev('qqa-dev:close-session', (id) => devApi?.()?.closeSession?.(String(id || '').slice(0, 120)) || { ok: false, error: '开发工单不可用' });
      listenDev('qqa-dev:ready', () => { devReady = true; });
      listenDev('qqa-dev:hide', () => { if (devAlive()) devWindow.hide(); });
      // 回程（与下面 qqa-chat:open-dev 对称）：工单窗里点「返回聊天」，
      // 藏掉自己再叫起对话窗。缺这一条时，从对话窗点进工单就再没有回头的入口 ——
      // 两张窗互相 hide，用户只能关掉重开桌宠。
      listenDev('qqa-dev:open-chat', () => { if (devAlive()) devWindow.hide(); openChat(); });
      // 双击模式的第二个落点：直接对话（文字 + 表情包），模型调用在 core 里
      listenChat('qqa-chat:ready', () => { chatReady = true; });
      listenChat('qqa-chat:hide', () => { if (chatAlive()) chatWindow.hide(); });
      listenChat('qqa-chat:open-dev', () => { if (chatAlive()) chatWindow.hide(); openDevChat(); });
      handleChat('qqa-chat:snapshot', async () => {
        const api = chatApi?.();
        if (!api) return { ok: false, available: false, error: '对话不可用（核心尚未就绪）' };
        try { return await api.snapshot(); }
        catch (error) { return { ok: false, error: String(error?.message || error) }; }
      });
      handleChat('qqa-chat:send', async (value) => {
        const api = chatApi?.();
        if (!api) return { ok: false, available: false, error: '对话不可用（核心尚未就绪）' };
        if (chatBusy) return { ok: false, error: '上一条还在回复中' };
        const text = String(value?.text || '').slice(0, 2000);
        const incoming = (Array.isArray(value?.files) ? value.files : [])
          .map((f) => ({
            path: String(f?.path || ''),
            name: String(f?.name || ''),
            size: Number(f?.size) || 0
          }))
          .filter((f) => f.path)
          .slice(0, 8);
        // 只放行用户亲自选过的文件（见 pickedChatFiles 的注释）。
        // 混有 1 个过期文件时不能把过期那个静默丢掉 —— 渲染层会清空全部附件，
        // 用户以为都发出去了。任何被拒项都整批退回，让他重新选。
        const { files, rejected } = partitionPickedFiles(incoming, isPickedFile);
        if (rejected.length) {
          const names = rejected.map((f) => f.name || path.basename(f.path)).join('、');
          return { ok: false, error: `这些文件的选择已过期，请重新用「+」选一次：${names}` };
        }
        if (!text.trim() && !files.length) return { ok: false, error: '说点什么吧，或者带个文件' };
        chatBusy = true;
        // 让窗口立刻进"正在输入"，而不是等模型回完才有反应
        sendChat('qqa-chat:typing', { typing: true });
        try { return await api.send({ text, files }); }
        catch (error) { return { ok: false, error: String(error?.message || error) }; }
        finally {
          chatBusy = false;
          sendChat('qqa-chat:typing', { typing: false });
        }
      });
      // 加号：让用户选文件（可多选）。主进程弹原生对话框，只回路径与体积 ——
      // 文件内容由后端按需读，不在渲染进程里过手字节。
      handleChat('qqa-chat:pick-files', async () => {
        const options = {
          title: '选要发给它的文件（图片或文本）',
          buttonLabel: '发这个',
          properties: ['openFile', 'multiSelections'],
          filters: [
            { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'] },
            { name: '文本 / 代码', extensions: ['txt', 'md', 'json', 'jsonl', 'log', 'csv', 'tsv', 'yaml', 'yml', 'toml', 'ini', 'xml', 'html', 'css', 'js', 'mjs', 'cjs', 'ts', 'py', 'java', 'c', 'cpp', 'go', 'rs', 'rb', 'php', 'sh', 'bat', 'ps1', 'sql'] },
            { name: '所有文件', extensions: ['*'] }
          ]
        };
        const result = chatAlive()
          ? await dialog.showOpenDialog(chatWindow, options)
          : await dialog.showOpenDialog(options);
        if (result.canceled || !result.filePaths?.length) return { ok: false, canceled: true, files: [] };
        const files = result.filePaths.slice(0, 8).map((p) => {
          let size = 0;
          try { size = fs.statSync(p).size; } catch { /* 读不到体积就当 0，后端还会再校验 */ }
          rememberPickedFile(p);
          return { path: p, name: path.basename(p), size };
        });
        return { ok: true, files };
      });
      // 拖放：渲染进程只有 File 对象，拿不到磁盘路径（File.path 自 Electron 32 起废弃）。
      // webUtils.getPathForFile 是官方替代，只返回路径、不给任何读写能力。
      handleChat('qqa-chat:path-for', (file) => {
        if (!webUtils?.getPathForFile) return { ok: false, error: '当前 Electron 版本不支持拖放取路径' };
        try {
          const p = webUtils.getPathForFile(file);
          if (!p) return { ok: false, error: '取不到这个文件的路径' };
          let size = 0;
          try { size = fs.statSync(p).size; } catch { /* 同上 */ }
          rememberPickedFile(p);   // 拖放进来的文件同样登记，send 才放行
          return { ok: true, path: p, name: path.basename(p), size };
        } catch (error) {
          return { ok: false, error: String(error?.message || error) };
        }
      });
      // 2026-11-26 补漏：preload 用 webUtils 解析拖放 File 后走这条专用通道登记。
      // 渲染进程没有 ipcRenderer，不能自己调用它；webUtils 不认构造器伪造的 File，
      // 所以这条通道只接受"真实拖放 + preload 解析"出来的绝对路径。
      handleChat('qqa-chat:register-dropped-file', (p) => {
        const abs = typeof p === 'string' ? p : '';
        if (!abs || !path.isAbsolute(abs)) return { ok: false, error: '文件路径无效' };
        try {
          const st = fs.statSync(abs);
          if (!st.isFile()) return { ok: false, error: '只能发送文件' };
          rememberPickedFile(abs);
          return { ok: true, path: abs, name: path.basename(abs), size: st.size };
        } catch (error) {
          return { ok: false, error: String(error?.message || error) };
        }
      });
      listen('qqa-pet:model-loaded', (value) => {
        if (!value || !value.id) return;
        const svc = service();
        // ⚠️ 2026-10-24：这里原来只拿本模块的 `state` 缓存比对，缓存是 null 或旧值时
        //    上报会被**静默丢掉** —— 表现就是"桌面上已经有角色，控制台一直显示正在加载"，
        //    而且失败路径同样被吞，连 modelError 都没有。现在以服务端实时状态为准，
        //    并且不一致时写日志，别再让它无声消失。
        const activeId = svc?.getState?.()?.activeModel?.id || state?.activeModel?.id || '';
        if (!activeId) {
          report(`桌宠上报模型已加载（${value.id}），但主进程拿不到当前角色（service=${Boolean(svc)}）`);
          return;
        }
        if (value.id !== activeId) {
          report(`桌宠上报的模型（${value.id}）与当前角色（${activeId}）不一致，已忽略`);
          return;
        }
        svc?.onModelLoaded?.({ id: value.id, error: String(value.error || '').slice(0, 700) });
      });
      listen('qqa-pet:error', (value) => report(String(value).slice(0, 700)));
      listen('qqa-pet:command-result', (value) => {
        if (!value || typeof value.requestId !== 'string') return;
        const pending = previews.get(value.requestId);
        if (!pending) return;
        previews.delete(value.requestId);
        clearTimeout(pending.timer);
        if (pending.modelId !== state?.activeModel?.id) { pending.resolve({ ok: false, error: '角色已切换，请重新选择动作' }); return; }
        pending.resolve(value.ok === true ? { ok: true } : { ok: false, error: String(value.error || '动作未开始，请检查模型与动作文件').slice(0, 500) });
      });
      listen('qqa-pet:activity', (value) => {
        if (!value || value.modelId !== state?.activeModel?.id) return;
        service()?.onAnimationState?.(value);
      });
      // 视线跟随：把光标相对桌宠的位置推给渲染进程。
      //
      // 2026-11-04（R171，用户反馈"CPU 占用有点高"）：
      //   原来是 50ms（20Hz）无条件推送 —— 每秒 20 次跨进程调用
      //   （screen.getCursorScreenPoint 是同步跨进程查询 + getBounds + IPC）。
      //   而绝大多数字数时间里光标是**静止**的，这 20 次里 20 次都是重复内容。
      //   两处收紧：
      //     ① 50ms → 100ms（10Hz）：视线跟随是"感觉"层面的东西，10Hz 与 20Hz
      //        人眼分不出差别（拖动时另有 32ms 的 dragTimer 单独负责）；
      //     ② 位置没变就不发：静止时零 IPC、零渲染，CPU 占用接近 0。
      //   合并后：静止时开销 ≈ 0，移动时 10Hz，峰值减半。
      let lastGaze = { x: Number.NaN, y: Number.NaN };
      cursorTimer = setInterval(() => {
        // 100ms 轮询同样有"alive 检查后窗口刚好销毁"的竞态：getBounds 会抛
        // Object has been destroyed。收住它，否则一次关闭就弹致命框。
        try {
          if (!alive() || !petWindow.isVisible() || settings().gazeTracking === false) return;
          const position = screen.getCursorScreenPoint();
          const bounds = petWindow.getBounds();
          const x = position.x - bounds.x;
          const y = position.y - bounds.y;
          // 相对坐标同时覆盖两种情况：光标没动、以及窗口没动 → 不需要重发。
          // 拖窗口时 bounds 变化会让相对坐标变，那时照常发送（不会漏）。
          if (x === lastGaze.x && y === lastGaze.y) return;
          lastGaze = { x, y };
          send('qqa-pet:cursor', { x, y });
        } catch { /* 窗口/显示器销毁竞态 */ }
      }, 100);
      screen.on('display-removed', displaysChanged);
      screen.on('display-metrics-changed', displaysChanged);
      reconcileService();
      // Plugin hot reload is independent of whether its management page is open.
      serviceTimer = setInterval(reconcileService, 1000);
      serviceTimer.unref?.();
      state = service()?.getState?.() || state || { enabled: false, settings: {} };
      speechWindow = new BrowserWindow({
        width: 160, height: 64, parent: petWindow, transparent: true, backgroundColor: '#00000000', frame: false,
        show: false, resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
        skipTaskbar: true, hasShadow: false, title: 'QQ Agent 桌宠回复', alwaysOnTop: true,
        webPreferences: { preload: path.join(directory, 'pet-speech-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, session: petSession, backgroundThrottling: false },
      });
      speechWindow.setContentProtection(true);
      speechWindow.setMenuBarVisibility(false);
      speechWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      speechWindow.webContents.on('will-navigate', (event, url) => { if (url !== `${origin}/desktop-pet/speech.html`) event.preventDefault(); });
      speechWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());
      speechWindow.webContents.on('did-start-loading', () => { speechReady = false; if (speechAlive()) speechWindow.hide(); });
      // 气泡窗只在 start() 创建一次、没有 ensure 重建路径：再崩销毁后要重启应用才能恢复，
      // 至少清掉残留气泡状态并弹窗告知用户，而不是继续静默吞掉所有回复（2026-11-24 修）。
      attachChildRecovery(speechWindow, {
        label: '桌宠气泡',
        setReady: (v) => { speechReady = v; },
        onGiveUp: () => {
          clearSpeechSize();
          if (!closed && alive()) {
            // 同步 throw（父窗口刚好销毁）也必须收住：这条回调在 render-process-gone
            // 事件里，异常会直接冒到 uncaughtException 弹致命框。
            try {
              void dialog.showMessageBox(petWindow, { type: 'warning', title: 'QQ Agent 桌宠', message: '桌宠回复气泡反复崩溃，已停止显示回复气泡，重启应用后可恢复。', buttons: ['好'] }).catch(() => {});
            } catch { /* 父窗口销毁竞态 */ }
          }
        },
      });
      speechWindow.webContents.on('preload-error', (_event, _preloadPath, error) => report(`桌宠气泡 preload 加载失败：${error?.message || error}`));
      speechWindow.on('close', (event) => { if (!closed) { event.preventDefault(); clearSpeechSize(); } });
      speechWindow.on('closed', () => { speechWindow = null; speechReady = false; });
      applyState();
      try {
        await Promise.all([petWindow.loadURL(`${origin}/desktop-pet/pet.html`), speechWindow.loadURL(`${origin}/desktop-pet/speech.html`)]);
      } catch (error) {
        // ⚠️ 2026-11-18 修（P2）：原来 loadURL 失败会直接抛出去，而此前已经建好了
        //   petWindow / speechWindow / cursorTimer / serviceTimer / screen 监听 /
        //   ipcMain.handle —— 一组隐藏窗口 + 常驻定时器留在进程里，且 start() 下次会被
        //   `started && !closed` 挡回，桌宠再也起不来。这里整体收掉，允许重试。
        report(`桌宠页面加载失败：${error?.message || error}`);
        try { host.close(); } catch { /* 关闭失败也只能这样 */ }
        throw error;
      }
      // 2026-11-28 修（审查 P2）：窗口/IPC/定时器全部就绪且页面加载成功后才提交
      // "已启动"状态（见上方 start() 头部的注释）。
      started = true;
      closed = false;
      return host;
      } catch (error) {
        // 2026-12-06（P2）：旧实现只给 loadURL 包了 try/catch。中段失败
        // （new BrowserWindow / speechWindow / applyState）时 cursorTimer、
        // serviceTimer、screen 监听和 ipcMain.handle 已经注册，却没有统一回收：
        // 下一次 start()/reopen() 会因重复 handle 抛错，桌宠本会话再也起不来。
        // 任何失败都走 host.close() 清干净，让"重新打开桌宠"可以真正重试。
        try { host.close(); } catch { /* 清理失败不覆盖原始错误 */ }
        throw error;
      }
      })();
      // 守卫收尾：无论成败都清掉在途标记（失败要允许重试；成功时 started 已置位，
      // 首行 `started && !closed` 守卫接管）。
      startInFlight = run;
      return run.finally(() => { if (startInFlight === run) startInFlight = null; });
    },
    sync(nextState) {
      if (nextState?.enabled === false) cancelPreviews('桌宠插件已停用');
      if (state?.activeModel?.id !== nextState?.activeModel?.id) cancelPreviews('角色已切换，请重新选择动作');
      state = nextState;
      applyState();
    },
    previewCommand(value = {}) {
      if (!['motion', 'expression', 'reset-expression'].includes(value.type)) return Promise.resolve({ ok: false, error: '预览类型无效' });
      if (!alive() || !rendererReady || !state?.runtime?.modelLoaded) return Promise.resolve({ ok: false, error: '角色尚未加载完成，请稍后重试' });
      if (!petWindow.isVisible()) return Promise.resolve({ ok: false, error: '桌宠当前已隐藏，请先显示桌宠再预览' });
      if (previews.size >= 8) return Promise.resolve({ ok: false, error: '正在加载其他动作，请稍后重试' });
      const requestId = `pet-${Date.now().toString(36)}-${++previewSerial}`;
      return new Promise((resolve) => {
        const timer = setTimeout(() => { previews.delete(requestId); resolve({ ok: false, error: '动作加载超过15秒，请检查模型资源或重试' }); }, 15000);
        timer.unref?.();
        previews.set(requestId, { resolve, timer, modelId: state.activeModel?.id });
        send('qqa-pet:command', { type: value.type, id: String(value.id || '').slice(0, 220), requestId });
      });
    },
    async capturePetPreview() {
      if (!alive() || !rendererReady || !petWindow.isVisible()) throw new Error('请先显示桌宠再取得桌宠快照');
      let frame = await petWindow.webContents.capturePage();
      if (frame.isEmpty()) throw new Error('桌宠画面尚未绘制');
      const size = frame.getSize();
      if (size.width > 720 || size.height > 960) frame = frame.resize({ height: Math.round(size.height * Math.min(720 / size.width, 960 / size.height)) });
      return { ok: true, dataUrl: frame.toDataURL() };
    },
    command(value = {}) {
      if (!['motion', 'expression', 'speech', 'status'].includes(value.type)) return false;
      const command = { type: value.type, id: String(value.id || '').slice(0, 220), text: String(value.text || '').slice(0, 1500), state: String(value.state || '').slice(0, 40) };
      if (rendererReady) send('qqa-pet:command', command);
      else { pendingCommands.push(command); if (pendingCommands.length > 8) pendingCommands.shift(); }
      return true;
    },
    async pickModel() {
      const owner = getMainWindow?.();
      const options = { title: '选择 Live2D 模型入口（.model3.json）', properties: ['openFile'], filters: [{ name: 'Live2D 模型入口', extensions: ['json'] }] };
      const result = owner && !owner.isDestroyed() ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
      if (result.canceled || !result.filePaths[0]) return null;
      const filename = path.resolve(result.filePaths[0]);
      if (!filename.toLowerCase().endsWith('.model3.json')) throw new Error('请选择完整模型文件夹中的 .model3.json 文件');
      return filename;
    },
    async captureScreen({ displayId = '', signal } = {}) {
      if (signal?.aborted) throw new Error('屏幕观察已取消');
      if (captureInProgress) throw new Error('已有屏幕截图进行中');
      captureInProgress = true;
      try {
        let display;
        if (displayId) display = screen.getAllDisplays().find((d) => String(d.id) === String(displayId));
        if (displayId && !display) throw new Error('所选屏幕已断开，请重新选择屏幕');
        display ||= alive() ? screen.getDisplayMatching(baseBounds || petWindow.getBounds()) : screen.getPrimaryDisplay();
        const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1280, height: 720 }, fetchWindowIcons: false });
        if (signal?.aborted) throw new Error('屏幕观察已取消');
        // 2026-11-18 修（P2）：部分显卡/会话下 desktopCapturer 返回的 display_id 是空的，
        // 多屏时按 display_id 匹配必然失败 → 用户看到的是"请检查屏幕录制权限"（误导）。
        // 2026-11-27 复核 BUG-4：此前 display_id 匹配失败就直接按索引取 sources[idx]，
        // 但 Electron 不保证 getSources 与 getAllDisplays 顺序一致（官方 issue
        // #12312/#42031）—— 多屏热插拔后可能把另一块屏的缩略图交给模型。
        // 改成先用多种 display_id 形态匹配，索引只作最后兜底且必须是单屏。
        const normId = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
        // 2026-12-11 修（D3A-1）：原第三级对 normId 结果做 endsWith('display'+num) 是死分支 ——
        // normId 把冒号擦掉了，"display1:1" → "display11"，endsWith('display1') 恒 false。
        // 改为从**原始** display_id 里提取冒号前的 display(\d+) 段再与 num 比较。
        const displayNumOf = (v) => {
          const m = /(?:^|[^a-z0-9])display(\d+)/i.exec(String(v ?? ''));
          return m ? m[1] : '';
        };
        let source = sources.find((item) => String(item.display_id) === String(display.id)
          || normId(item.display_id) === normId(display.id));
        if (!source) {
          // display_id 常见形态 "display1:1"，display.id 是 "\\.\DISPLAY1" —— 取冒号前的
          // display(\d+) 段（不是擦掉冒号后的 normId）与 display.id 末尾序号比较。
          const num = String(display.id).match(/(\d+)\s*$/)?.[1];
          if (num) source = sources.find((item) => displayNumOf(item.display_id) === num
            || String(item.display_id).includes(`:${num}`));
        }
        if (!source && sources.length === 1) source = sources[0];   // 单 source 无歧义，安全兜底
        // 2026-12-11（D3A-1）：即使 sources.length === screen.getAllDisplays().length 也**不按
        // 索引 / bounds 猜** —— Electron 不保证 getSources 与 getAllDisplays 顺序一致（issue
        // #12312/#42031/#41755），source 缩略图也无法与 display.bounds 可靠对应，猜错会把
        // 另一块屏交给模型。匹配不到就明确报"编号对应失败"，不再误导用户去查录制权限。
        if (!source) throw new Error('显示器编号对应失败，请重新选择屏幕（若使用多显示器，请确认屏幕未断开）');
        if (source.thumbnail.isEmpty()) throw new Error('无法读取所选屏幕，请检查系统屏幕录制权限');
        const image = source.thumbnail;
        const bitmap = image.resize({ width: 16, height: 9, quality: 'good' }).toBitmap({ scaleFactor: 1 });
        const fingerprint = [];
        for (let i = 0; i + 3 < bitmap.length; i += 4) fingerprint.push(Math.round(bitmap[i] * 0.114 + bitmap[i + 1] * 0.587 + bitmap[i + 2] * 0.299));
        return { dataUrl: `data:image/jpeg;base64,${image.toJPEG(70).toString('base64')}`, fingerprint, idleSeconds: powerMonitor.getSystemIdleTime() };
      } finally { captureInProgress = false; }
    },
    getDisplays() { return screen.getAllDisplays().map((d) => ({ id: String(d.id), name: d.label || `屏幕 ${d.id}`, width: d.size.width, height: d.size.height, primary: d.id === screen.getPrimaryDisplay().id })); },
    getIdleSeconds() { return powerMonitor.getSystemIdleTime(); },
    /**
     * 重新打开被崩溃关闭的桌宠窗口（2026-11-23 修 P2）。
     *
     * 第二次渲染崩溃后 host.close() 会置 closed=true，available 恒 false；
     * 原来本会话内没有任何重开入口，只能重启应用。这里用最近一次 start 参数
     * 重建整套窗口/IPC/定时器（start 自己会重置 closed 并重新注册）。
     */
    async reopen() {
      if (started && !closed && alive()) return { ok: true, alreadyOpen: true };
      if (!lastStartOpts) throw new Error('桌宠尚未启动过，请重启 QQ Agent 后再试');
      await host.start(lastStartOpts);
      hostUnavailableReason = '';
      return { ok: true };
    },
    close() {
      if (closed) return;
      closed = true;
      cancelPreviews('桌宠窗口已关闭');
      const previousService = boundService;
      // 插件/屏幕 API 在退出竞态里可能抛；close 是最后一道清理，任何一步失败
      // 都不能阻断后面的定时器/IPC/窗口回收。
      try { if (previousService) previousService.bindHost?.(null); } catch { /* ignore */ }
      try { endDrag(); } catch { /* ignore */ }
      speechSize = { width: 0, height: 0 };
      clearInterval(cursorTimer);
      clearInterval(serviceTimer);
      clearTimeout(saveTimer);
      cursorTimer = null;
      serviceTimer = null;
      boundService = null;
      saveTimer = null;
      for (const [channel, listener] of ipcListeners.splice(0)) ipcMain.removeListener(channel, listener);
      for (const channel of ipcHandlers.splice(0)) ipcMain.removeHandler(channel);
      screen.removeListener('display-removed', displaysChanged);
      screen.removeListener('display-metrics-changed', displaysChanged);
      try { if (petSession) petSession.webRequest.onBeforeSendHeaders(null); } catch { /* session 已销毁 */ }
      clearUsageTimers();
      try { if (devAlive()) devWindow.destroy(); } catch { /* 已销毁 */ }
      devWindow = null;
      devReady = false;
      try { if (chatAlive()) chatWindow.destroy(); } catch { /* 已销毁 */ }
      chatWindow = null;
      chatReady = false;
      chatBusy = false;
      try { if (usageAlive()) usageWindow.destroy(); } catch { /* 已销毁 */ }
      usageWindow = null;
      usageReady = false;
      usageData = null;
      try { if (speechAlive()) speechWindow.destroy(); } catch { /* 已销毁 */ }
      speechWindow = null;
      speechReady = false;
      try { if (alive()) petWindow.destroy(); } catch { /* 已销毁 */ }
      petWindow = null;
      rendererReady = false;
      pendingCommands.length = 0;
    },
    shutdown() { host.close(); },
  };
  return host;
}
