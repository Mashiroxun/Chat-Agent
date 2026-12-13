// 2026-12-11：账号管理（设置页 CRUD / 自启 / 暂停 / 优雅退出 / 接入 QQ）回归网。
// 这些功能横跨主进程、preload、设置页与 worker 入口，用源码契约钉住关键路径。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const MAIN = read('electron/main.js');
const PRELOAD = read('electron/preload.cjs');
const UI = read('ui/app/21-account-switch.js');
const SETTINGS = read('ui/app/06-settings-render.js');
const EVENTS = read('ui/app/07-settings-events.js');
const CSS = read('ui/06-stage.css');
const SERVER = read('src/server.js');
const slice = (src, from, to) => {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `找不到起点：${from}`);
  const b = src.indexOf(to, a);
  assert.ok(b > a, `找不到终点：${to}`);
  return src.slice(a, b);
};

test('主进程：账号管理的增删改停 / 自启 / 暂停 / 接入 IPC 齐全', () => {
  for (const ch of ['stop', 'rename', 'remove', 'open-connection', 'set-auto-start', 'set-paused']) {
    assert.ok(MAIN.includes(`ipcMain.handle('accounts:${ch}'`), `缺少 accounts:${ch}`);
  }
  assert.ok(MAIN.includes('async function stopAccountById('), '停止账号');
  assert.ok(MAIN.includes('function renameAccount('), '重命名账号');
  assert.ok(MAIN.includes('async function removeAccount('), '移除账号');
  assert.ok(MAIN.includes('async function openAccountConnection('), '接入 QQ');
  assert.ok(MAIN.includes('function setAccountAutoStart('), '单账号自启');
  assert.ok(MAIN.includes('async function setAccountPaused('), '单账号暂停');
  assert.ok(PRELOAD.includes('stopAccount: (id) => ipcRenderer.invoke(\'accounts:stop\''), 'preload 停号');
  assert.ok(PRELOAD.includes('renameAccount: (id, name)'), 'preload 改名');
  assert.ok(PRELOAD.includes('removeAccount: (id)'), 'preload 移除');
  assert.ok(PRELOAD.includes('openAccountConnection: (id)'), 'preload 接入');
  assert.ok(PRELOAD.includes('setAccountAutoStart: (id, on)'), 'preload 自启');
  assert.ok(PRELOAD.includes('setAccountPaused: (id, paused)'), 'preload 暂停');
});

test('注册表：autoStart 默认 true，只有显式 false 才落盘', () => {
  const reg = slice(MAIN, 'function readAccountRegistryDetailed()', 'function writeAccountRegistry(');
  assert.ok(reg.includes('autoStart: row.autoStart !== false'), '读取默认 true');
  const write = slice(MAIN, 'function writeAccountRegistry(', '// 主程序实例的 data-2');
  assert.ok(write.includes('if (autoStart === false) row.autoStart = false;'), '只写 false');
  assert.ok(MENU_HAS_BOOT_CHECK(MAIN), 'boot 只拉起 autoStart !== false 的账号');
  assert.ok(MAIN.includes('function setAccountAutoStart(id, on)'), '单账号开关');
  assert.ok(MAIN.includes('row.autoStart = next;'), '写运行时与注册表');
  const add = slice(MAIN, 'async function addAccount()', 'function isMainFrameIpc(');
  assert.ok(add.includes('oldRow.autoStart === false') && add.includes('nextRow.autoStart = false'),
    '复用空壳不能把用户关掉的自启重置');
});

function MENU_HAS_BOOT_CHECK(src) {
  return /if \(entry\.autoStart === false\) continue;/.test(src);
}

test('停止账号：必须销毁窗口，不能 close() 后把引用置空留下幽灵窗口', () => {
  const stop = slice(MAIN, 'async function stopAccount(entry)', 'async function listAccounts()');
  assert.ok(stop.includes('entry.window.destroy()'), '停止走 destroy');
  assert.ok(!/entry\.window\?\.close\(\)/.test(stop), '不能再用 close()（会被缩托盘守卫拦下）');
  assert.ok(stop.includes('entry.windowPort = 0'), '清掉端口，避免复用旧窗口判断');
  assert.ok(stop.includes("workerFetch(entry, '/api/app/quit'"), '停止前先优雅落盘');
  assert.ok(stop.includes('entry.paused = false'), '停止后清暂停态');
});

test('移除账号：data-N 改名隔离，注册表失败会回滚', () => {
  assert.ok(MAIN.includes('async function quarantineAccountData(profile)'), '隔离函数');
  assert.ok(/\.removed-\$\{stamp\}/.test(MAIN), 'data-N.removed-时间戳');
  assert.ok(/fs\.renameSync\(dir, target\)/.test(MAIN), '改名而非删除');
  const remove = slice(MAIN, 'async function removeAccount(', '/** 一键接入');
  assert.ok(remove.includes('writeAccountRegistry(rows)'), '移除后写注册表');
  assert.ok(remove.includes('rollbackQuarantine(q, entry.profile)'), '写失败/读失败回滚数据目录');
  assert.ok(/fs\.renameSync\(q\.target, target\)/.test(remove), '回滚是改名回 data-N');
  assert.ok(remove.includes('const target = accountDataDir(profile)'), '回滚目标仍是 data-N');
  assert.ok(remove.includes('accountRuntime.delete(entry.id)'), '移除运行期条目');
  assert.ok(remove.includes('showConsoleWindow(MAIN_ACCOUNT_ID'), '移除当前账号回主账号');
});

test('托盘暂停 / 开机自启按当前账号走', () => {
  const tray = slice(MAIN, 'function buildTrayMenu()', 'function createTray()');
  assert.ok(tray.includes('const isSub = Boolean(activeEntry && activeEntry.profile !== 0)'), '识别子账号');
  assert.ok(tray.includes('setAccountPaused(activeEntry.id'), '暂停当前子账号');
  assert.ok(tray.includes('setAccountAutoStart(activeEntry.id'), '自启当前子账号');
  assert.ok(tray.includes("activeEntry.paused === true"), '勾选暂停态');
  assert.ok(tray.includes('activeEntry.autoStart !== false'), '勾选自启态');
  assert.ok(tray.includes('subLive'), '未运行子账号禁用暂停项');
  assert.ok(tray.includes('随程序启动'), '子账号自启是随程序启动，不是系统开机自启');
  assert.ok(tray.includes('activeEntry.everOnline === true'), '未登录空壳不允许设置随启动');
});

test('退出：先请求 worker /api/app/quit 优雅落盘，再强杀兜底', () => {
  assert.ok(MAIN.includes('function stopWorkersGracefully('), '主进程优雅停 worker');
  assert.ok(MAIN.includes("workerFetch(entry, '/api/app/quit'"), '请求 worker 自己退出');
  assert.ok(MAIN.includes('stopWorkersGracefully(8000)'), 'before-quit 接入');
  assert.ok(MAIN.includes('try { killPocOnQuit(); } catch'), '强杀兜底保留');
  assert.ok(SERVER.includes("'app.quit': () =>"), 'headless worker 注入 app.quit');
  assert.ok(SERVER.includes('appRef?.stop?.()'), 'worker 走 app.stop()');
  assert.ok(SERVER.includes('process.exit(0)'), '清理完退出进程');
});

test('设置页：账号管理分区、渲染入口、添加/改名/移除/接入按钮', () => {
  assert.ok(SETTINGS.includes("['accounts', '账号'"), '设置菜单项（连接 QQ 已并入账号）');
  assert.ok(SETTINGS.includes("['api', '模型与搜索'"), '模型页标签覆盖搜索/成本');
  assert.ok(SETTINGS.includes("['app', '界面与应用'"), '应用页标签覆盖桌面/数据/更新');
  assert.ok(SETTINGS.includes('window.qaRenderAccountsSection'), '分区渲染入口');
  assert.ok(!SETTINGS.includes("['onebot', '连接 QQ'"), '连接 QQ 不再单独占菜单项');
  assert.ok(/accounts: \(\) => \{[\s\S]*?renderOnebotSection\(c\)/.test(SETTINGS), '账号页合并连接表单');
  assert.ok(!SETTINGS.includes('全局设置</b>'), '多账号下不能再说全局设置');
  assert.ok(SETTINGS.includes('当前账号'), '页头标明当前账号作用域');
  assert.ok(SETTINGS.includes('(`\\n${html}`).split'), '首张 h3 卡不能被 lead 吞掉外壳');
  assert.ok(SETTINGS.includes("section: 'accounts'"), '设置搜索可直达');
  assert.ok(UI.includes('window.qaRenderAccountsSection = renderAccountsSection'), '21 暴露渲染函数');
  assert.ok(UI.includes("data-acc-act=\"' + act + '\""), '按钮统一 data-acc-act');
  for (const act of ['switch', 'start', 'stop', 'connect', 'rename', 'remove', 'add', 'autostart']) {
    assert.ok(UI.includes(`manageBtn('${act}'`) || UI.includes(`data-acc-act="${act}"`), `缺少 ${act} 操作`);
  }
  assert.ok(UI.includes('function accountDisplayName(a)'), '子账号显示本地名，重命名可见');
  assert.ok(UI.includes('关闭账号窗口（回到主账号）'), '账号窗口关闭文案不能写缩到托盘');
  assert.ok(UI.includes('acc-connect-banner-hint'), '账号页连接区提示随账号数更新');
  assert.ok(UI.includes('function accountManageSig()'), '账号列表指纹');
  assert.ok(UI.includes('sig !== manageSig'), '轮询没变化不重建列表，避免每 5 秒抢焦点');
  assert.ok(UI.includes('function updateAccountManageList()'), '定向刷新列表');
  assert.ok(UI.includes('onAccountsChanged'), '账号变更广播后刷新');
  assert.ok(PRELOAD.includes('onAccountsChanged:'), 'preload 广播订阅');
  assert.ok(MAIN.includes('function notifyAccountsChanged()'), '主进程广播');
  assert.ok(CSS.includes('.acc-manage-row'), '管理列表样式');
  assert.ok(CSS.includes('.acc-manage-actions'), '操作按钮布局');
});

test('连接表单自带「保存并重连」，不再要求去工具页', () => {
  assert.ok(SETTINGS.includes('id="settings-ob-apply"'), '设置页保存并重连按钮');
  assert.ok(!SETTINGS.includes('需到「工具 → 连接」页点「保存并重连」'), '旧提示已移除');
  assert.ok(EVENTS.includes("api('/api/protocol/apply'"), '复用连接页同一条接口');
  assert.ok(EVENTS.includes('正在用新地址/令牌重连'), '成功反馈');
});

test('接入 QQ：切到目标账号并让页面落到连接分区', () => {
  const open = slice(MAIN, 'async function openAccountConnection(', 'function isMainFrameIpc(');
  assert.ok(open.includes("section: 'accounts', focus: 'settings-onebot'"), '打开账号页并聚焦连接区');
  assert.ok(UI.includes('function openAccountSection(payload)'), '页面接住分区跳转');
  assert.ok(UI.includes("switchSettingsSection(section)"), '复用设置分区切换');
  assert.ok(PRELOAD.includes('onOpenAccountSection:'), 'preload 订阅');
  assert.ok(UI.includes("bridge.onOpenAccountSection(openAccountSection)"), '绑定');
});
