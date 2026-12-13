// 2026-11-23 回归：UI 状态竞态与多开隔离（源码契约，删守卫会失败）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

test('记忆编辑 420ms 后回到旧页/旧会话时不再弹框', () => {
  const s = read('ui/app/05-memory-settings.js');
  assert.match(s, /state\.tab !== 'memory' \|\| state\.currentMemoryChatKey !== targetChat/);
});

test('提示词预览：旧请求回来不能覆盖新开关组合', () => {
  const s = read('ui/app/06-settings-render.js');
  assert.match(s, /let promptPreviewSeq = 0/);
  assert.match(s, /if \(seq !== promptPreviewSeq\) return;/);
});

test('令牌轮换：通过 BroadcastChannel 同步其它标签页，且不二次广播', () => {
  const s = read('ui/app/00-core.js');
  assert.match(s, /new BroadcastChannel\('qqa-console-token'\)/);
  assert.match(s, /setConsoleAuthToken\(token, \{ broadcast: false \}\)/);
});

test('连接页刷新日志不整页重建（保住未保存输入）', () => {
  const s = read('ui/app/03-connection.js');
  assert.match(s, /app-logs-refresh-btn'\)\?\.addEventListener\('click', \(\) => loadConnectionPage\(\{ quiet: true \}\)\)/);
});

test('多开 profile：单实例锁前切换到独立 userData', () => {
  const s = read('electron/main.js');
  const lockAt = s.indexOf('app.requestSingleInstanceLock()');
  const setAt = s.indexOf("app.setPath('userData', dir)");
  assert.ok(lockAt > 0 && setAt > 0, '缺少 userData 或单实例锁');
  assert.ok(setAt < lockAt, '必须先切 userData 再抢锁，否则第二实例仍被主实例锁挡住');
  assert.match(s, /dataDirName\(\) !== 'data'/);
});

test('浏览器模式资源：img/iframe 自动带 ?token=', () => {
  const core = read('ui/app/00-core.js');
  assert.match(core, /function withConsoleToken\(/);
  assert.match(core, /withConsoleToken\(`\/api\/ui-bg/);
  assert.match(core, /function patchConsoleIframe\(/);
  assert.match(core, /origin === w\.location\.origin/, 'iframe 令牌只能发给同源请求');
  assert.match(read('ui/app/03-connection.js'), /withConsoleToken\(`\/api\/avatar/);
  assert.match(read('ui/app/14-wallpaper.js'), /withConsoleToken\(`\/api\/wallpaper\/file/);
  assert.match(read('ui/app/06-settings-render.js'), /withConsoleToken\(src\)/);
});

test('随机图大图走 file://，不再一律 base64', () => {
  const s = read('skills/random-image/index.js');
  assert.match(s, /st\.size > 2 \* 1024 \* 1024/);
  // 2026-11-24 修（P3）更新断言：原先 return toFileUrl(src) 把 file:// 塞进 dataUrl，
  //   sender 的分级兑底（路径被拒 → 读回转 base64）只在 img.file 存在时启用，跨机部署
  //   下协议端拒绝 file:// 引用时 >2MB 图必败。现在改传 { file: src }，由 sender 兑底链接管。
  assert.match(s, /return \{ file: src \};/);
});

test('搜索端点先过 SSRF 校验，POST 不走重定向', () => {
  const s = read('src/web-search.js');
  assert.match(s, /async function safeSearchEndpoint/);
  assert.match(s, /allowPrivateEndpoints/);
  const posts = s.match(/method: 'POST',\s*\n\s*redirect: 'error'/g) || [];
  assert.ok(posts.length >= 6, `所有 POST 搜索请求都要 redirect:error，实际 ${posts.length}`);
});

test('桌宠渲染进程崩溃：自动重载一次，再崩关闭', () => {
  const s = read('electron/desktop-pet.js');
  assert.match(s, /rendererReloads < 1/);
  // 2026-12-06：重载定时器必须捕获崩溃时的窗口（crashedWindow），不能在 800ms
  // 后读模块级 petWindow —— 期间用户点了「重新打开桌宠」会 reload 到新窗口。
  assert.match(s, /const crashedWindow = petWindow/);
  assert.match(s, /crashedWindow\.webContents\.reload\(\)/);
  assert.match(s, /host\.close\(\)/);
});

test('Ghost window 不再用 3210 猜端口；/api/chats 分批让出事件循环', () => {
  const main = read('electron/main.js');
  assert.match(main, /function createWindowWhenCoreReady/);
  assert.doesNotMatch(main, /createWindow\(core\?\.lastPort \?\? 3210\)/);
  const sessions = read('src/routes/sessions.js');
  assert.match(sessions, /setImmediate\(r\)/);
});

test('SSE 非 200 后必须能重建，不能永久静默失效', () => {
  const s = read('ui/app/02-sse-sessions.js');
  assert.match(s, /es\.readyState !== EventSource\.CLOSED/);
  assert.match(s, /sseRetryTimer = setTimeout/);
});

test('记忆页/人设/设置分区/防连点的状态清理', () => {
  const mem = read('ui/app/05-memory-settings.js');
  assert.match(mem, /memListViewSeq/);
  assert.match(mem, /timeoutMs: 300000/);
  assert.match(mem, /> 300000/);
  const persona = read('ui/app/19-personas.js');
  assert.match(persona, /function rerenderPersonasAfterChange/);
  const settings = read('ui/app/07-settings-events.js');
  assert.match(settings, /deferredSettingsSection = null/);
  const init = read('ui/app/11-init.js');
  assert.match(init, /data-allow-repeat|aria-pressed/);
});

test('消息链路：未读取最新、finish 用 atSelf、主动话题走 isChatAllowed、翻页按原始条数补偿', () => {
  assert.match(read('src/store.js'), /unread\.slice\(-Math\.max/);
  const tools = read('src/tools.js');
  assert.match(tools, /e\?\.atSelf === true/);
  assert.match(tools, /args\.summary \|\| args\.reason/);
  assert.match(read('src/orchestrator.js'), /if \(!isChatAllowed\(kind, id, cfg\)\) continue;/);
  assert.match(read('src/prompt.js'), /rawCount/);
});

test('Electron：建窗幂等、app.exit 前收协议端、桌宠用 renderer 令牌、GPU killed 不计崩溃', () => {
  const main = read('electron/main.js');
  assert.match(main, /if \(mainWindow && !mainWindow\.isDestroyed\(\)\)/);
  assert.match(main, /core\?\.protocolLauncher\?\.dispose\?\.\(\)/);
  assert.match(main, /core\.getRendererAuthToken\?\.\(\)/);
  assert.match(main, /details\.reason !== 'killed'/);
});
