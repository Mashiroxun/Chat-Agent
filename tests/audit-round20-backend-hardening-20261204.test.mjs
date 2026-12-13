// 第二十轮：后端/Electron 深度排查修复回归网。2026-12-04 晚。
// 覆盖 NEW-01~08（安全/消息链路/持久化/契约）与 V-02/V-03/V-04（代码事实明确的待验证项）。
// 全部为静态契约断言，不依赖运行 DOM / 真实磁盘。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

// ── NEW-01 插件面板窃取控制台令牌（三层封堵）────────────────────────────────
test('NEW-01 主进程对子框架非白名单请求显式剥离 x-console-token', () => {
  const src = read('electron/main.js');
  const at = src.indexOf('const injectAllowed = !fromSubframe');
  assert.ok(at > 0, '须有子框架判定');
  const seg = src.slice(at, at + 900);
  // 剥离必须发生在 injectAllowed 判断**之外**（原来只在 allowed 分支里删）
  assert.match(seg, /if \(isCurrentConsole && token\) \{/, '剥离不得被 injectAllowed 限制');
  assert.match(seg, /if \(injectAllowed\) requestHeaders\['x-console-token'\] = token;/, '仅白名单路径才回填令牌');
});

test('NEW-01 前端 fetch 对非面板范围剥离自带令牌', () => {
  const src = read('ui/app/00-core.js');
  assert.match(src, /if \(h\.has\('x-console-token'\)\) \{/, '须检测面板自带的令牌头');
  assert.match(src, /h\.delete\('x-console-token'\)/, '须剥离后再发');
});

test('NEW-01 前端 XHR 丢弃非面板范围的 setRequestHeader', () => {
  const src = read('ui/app/00-core.js');
  assert.match(src, /XHR\.prototype\.setRequestHeader = function \(name, value\) \{/);
  assert.match(src, /this\.__qqaPanelScope !== true/, '非面板范围直接丢弃');
});

// ── NEW-02 主动话题期间到达的消息被吞 ──────────────────────────────────────
test('NEW-02 proactive 分支不再 drainUnread', () => {
  const src = read('src/orchestrator.js');
  // `if (proactive) {` 在文件里出现两处，取最后一处（#wakeInner 的主动机会分支）
  const at = src.lastIndexOf('if (proactive) {');
  const seg = src.slice(at, at + 2200);
  assert.ok(!/this\.store\.drainUnread\(chatKey\);\s*\/\/ 把可能的零星未读一并处理掉/.test(seg),
    '不得保留会把新到消息标已读的 drain');
  assert.match(seg, /留给末尾的 unreadCount 兜底重排一次唤醒/, '须说明改为交给末尾兜底');
});

// ── NEW-03 部分发送失败仍自动收尾 ──────────────────────────────────────────
test('NEW-03 send_message 非禁言部分失败标 isError', () => {
  const src = read('src/tools.js');
  assert.match(src, /const allMuted = result\.failed\.length > 0 && result\.failed\.every\(\(f\) => f\.muteRejection\)/);
  assert.match(src, /const hardFailed = result\.failed\.length > 0 && !allMuted/);
  assert.match(src, /return hardFailed \? \{ content: JSON\.stringify\(payload\), isError: true \} : ok\(payload\)/);
});

// ── NEW-04 /api/pause 布尔强转 ─────────────────────────────────────────────
test('NEW-04 pause 只接受真布尔，其余回 400', () => {
  const src = read('src/routes/sessions.js');
  const at = src.indexOf("pattern: '/api/pause'");
  const seg = src.slice(at, at + 900);
  assert.match(seg, /if \(pausedRaw !== true && pausedRaw !== false\)/, '须严格判定');
  assert.match(seg, /paused 必须是 true 或 false/, '非法值须明确报错');
  assert.ok(!/setPaused\(!!body\?\.paused\)/.test(seg), '不得保留 !! 强转');
});

// ── NEW-05 capture 轮自动回拍打到真实群 ────────────────────────────────────
test('NEW-05 自动回拍走 #senderFor 而非真实发送队列', () => {
  const src = read('src/orchestrator.js');
  assert.match(src, /await this\.#senderFor\(chatKey\)\.poke\(chatKey, pokeBackTo\)/);
  assert.ok(!/await this\.sender\.poke\(chatKey, pokeBackTo\)/.test(src), '不得残留真实 sender 直调');
});

// ── NEW-06 telemetry 读失败被当首次 ────────────────────────────────────────
test('NEW-06 telemetry-totals 读失败跳过写入而不是零骨架覆盖', () => {
  const src = read('src/sessions.js');
  assert.match(src, /if \(!totalsFirstWrite\) \{/, '须按"文件是否存在"区分首次');
  assert.match(src, /telemetry-totals 读取失败，本次跳过累计写入/);
  assert.match(src, /遥测累计账本结算失败（本次跳过，原文件保留）/);
});

// ── NEW-07 densify 同步 trigger 是死代码 ───────────────────────────────────
test('NEW-07 densify 改走 remapTriggerIds，能落盘已结束会话', () => {
  const store = read('src/sessions.js');
  assert.match(store, /remapTriggerIds\(id, idMap\) \{/, 'store 须提供可落盘的重写方法');
  const at = store.indexOf('remapTriggerIds(id, idMap) {');
  const seg = store.slice(at, at + 900);
  assert.match(seg, /const onDisk = this\.get\(id\)/, '已结束会话须从磁盘读');
  assert.match(seg, /return atomicWriteSessionFile\(id, onDisk\)/, '须写回磁盘');

  const route = read('src/routes/sessions.js');
  assert.match(route, /sessions\.remapTriggerIds\(item\.id, r\.idMap\)/);
  // 注释里保留了这个写法的说明是允许的，只禁止它作为**代码**出现
  assert.ok(!/^\s*if \(item\.chatKey !== chatKey \|\| !Array\.isArray\(item\.trigger\)\)/m.test(route),
    '不得再用恒假的数组判断');
});

// ── NEW-08 壁纸状态被非法请求清空 ──────────────────────────────────────────
test('NEW-08 壁纸非法配置回 400 且不触碰持久状态', () => {
  const core = read('src/wallpaper/core.js');
  const at = core.indexOf("'wallpaper.state.set'");
  const seg = core.slice(at, at + 700);
  assert.match(seg, /if \(cfg !== null && !canonicalize\(cfg\)\)/, '须区分显式关闭与非法输入');
  assert.match(seg, /return \{ ok: false, error: '壁纸配置无效/, '非法输入须返回 ok:false');

  const route = read('src/routes/wallpaper.js');
  assert.match(route, /if \(out && out\.ok === false\) return json\(res, 400, out\)/, '路由须回 400');
});

// ── V-02 记忆扫描吞读失败 ──────────────────────────────────────────────────
test('V-02 成员文件读失败不缓存缺人快照', () => {
  const src = read('src/memory.js');
  assert.match(src, /let scanFailed = false;/, '须记录扫描是否失败');
  // 2026-12-06：一个坏成员只跳过它自己，其它成员仍缓存；坏成员 5 秒后重扫，
  // 不再是"整个会话无缓存"，也不会把缺人快照长期留在内存里。
  assert.match(src, /if \(scanFailed\) this\.scanRetryAt\.set\(chatKey, Date\.now\(\)\)/, '坏成员要安排 5 秒重扫');
  assert.match(src, /expiredSince\(retryAt, 5000\)/, '重扫窗口到期前缓存可用，到期后必须重扫');
  assert.match(src, /一个坏成员只跳过自己/, '不得把整个会话打成无缓存');
});

// ── V-03 usage-daily 手写 tmp+rename ──────────────────────────────────────
test('V-03 usage-daily 改走 atomicWriteText', () => {
  const src = read('src/usage-stats.js');
  assert.match(src, /import \{ atomicWriteText \} from '\.\/atomic-write\.js';/);
  const at = src.indexOf('function saveUsageDaily');
  const seg = src.slice(at, at + 600);
  assert.match(seg, /atomicWriteText\(USAGE_DAILY_FILE/, '须走统一原子写入口');
  assert.ok(!/fs\.renameSync\(tmp, USAGE_DAILY_FILE\)/.test(seg), '不得保留手写 rename');
});

// ── V-04 提示词裸 slice 劈开代理对 ────────────────────────────────────────
test('V-04 @ 我的正文截断改用 safeSlice', () => {
  const src = read('src/prompt.js');
  assert.match(src, /const atText = atEntry \? safeSlice\(/);
  assert.ok(!/const atText = atEntry \? .*\.slice\(0, 200\)/.test(src), '不得残留裸 slice');
});
