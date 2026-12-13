// 2026-11-27：把“当前靠代码审查保证”的几条安全契约锁进测试。
//
// 这些不是纯函数，没法在 node 测试里真起 Electron / 真删数据，但可以把
// 关键判据和顺序钉死；以后谁改回裸路径/去掉上限，测试会先红。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('Electron IPC：不透明度夹取、启动失败上报限长、模块目录走校验器', () => {
  const m = read('electron/main.js');
  assert.match(m, /Math\.min\(1, Math\.max\(0\.3/, 'set-opacity 必须夹到 0.3~1');
  assert.match(m, /const oneLine = \(value, max\) =>/, 'boot-failure 必须先压成单行');
  assert.match(m, /\.replace\(\/\[\\r\\n\\u2028\\u2029\]\+\/g, ' '\)/, 'boot-failure 必须清理换行/行分隔符');
  assert.match(m, /oneLine\(l, 400\)/, 'boot-failure 单条最多 400 字符');
  assert.match(m, /\.slice\(0, 200\)/, 'boot-failure 日志最多 200 条');
  assert.match(m, /20 \* 1024/, 'boot-failure 总长最多 20KB');
  assert.match(m, /resolveExistingModuleDir\(\{ base, kind, relDir \}\)/, 'modules:open-dir 必须走 realpath/目录校验');
  assert.match(m, /if \(!r\.ok\) return \{ ok: false/, '校验失败必须直接拒绝');
});

test('Electron 小窗 IPC：只认小窗自己的 sender', () => {
  const m = read('electron/main.js');
  assert.match(m, /const fromWidget = \(event\) =>/, '必须有 sender 归属判断');
  assert.match(m, /if \(!fromWidget\(event\)\) return \{ ok: false/, 'widget:apply/command 必须先判 sender');
  assert.match(m, /sanitizeWidgetPatch\(raw\)/, 'widget:apply 必须过补丁清洗');
});

test('preload：只暴露白名单桥，不暴露 ipcRenderer 本体', () => {
  const p = read('electron/preload.cjs');
  assert.match(p, /contextBridge\.exposeInMainWorld\('qqaDesktop'/, '桥名固定');
  assert.equal(/exposeInMainWorld\('qqaDesktop',\s*\{[^}]*ipcRenderer\s*,/s.test(p), false, '不得把 ipcRenderer 直接挂到 window');
  assert.match(p, /ipcRenderer\.invoke\(\s*'modules:open-dir'/, '模块目录走固定通道');
});

test('skills DELETE：目录归属校验必须在 skills/ 或 plugins/ 内', () => {
  const s = read('src/routes/skills.js');
  assert.match(s, /const rel = path\.relative\(root, absDir\)/, '必须用 path.relative 判归属');
  assert.match(s, /rel !== '' && !rel\.startsWith\('\.\.'\) && !path\.isAbsolute\(rel\)/, '拒绝根目录/../绝对路径');
  assert.match(s, /\[SKILLS_DIR, PLUGINS_DIR\]\.some\(isInside\)/, '只允许两个模块根');
  assert.match(s, /不信任前端传来的任何路径/, '目录必须来自加载器记录，不能信前端路径');
});

test('bundle 重置：目录闸用强信号，不再 startsWith(data)', () => {
  const b = read('src/routes/bundle.js');
  assert.match(b, /looksLikeDataDir\(resolved\)/, '重置前必须调用强校验');
  assert.equal(b.includes("path.basename(resolved).toLowerCase().startsWith('data')"), false, '不得退回 basename 前缀判断');
  assert.match(b, /只允许重置“看起来确实是 QQ Agent 数据目录”/, '注释保留口径说明');
});

test('bundle reveal：等 spawn 事件再回 200，失败回 500，不谎报成功', () => {
  const b = read('src/routes/bundle.js');
  assert.match(b, /child\.once\('spawn'/, '必须监听 spawn 成功事件');
  assert.match(b, /child\.once\('error'/, '必须监听 error');
  assert.equal(b.includes('if (!failed'), false, '不能同步判断 failed（error 永远晚一个 tick）');
  assert.match(b, /setTimeout\(\(\) => finish\(200/, '必须有兜底超时，避免请求挂死');
});

test('模块导入：禁止可执行后缀 + 文件数/总大小上限 + 二次路径校验', () => {
  const s = read('src/module-import.js');
  assert.match(s, /const BANNED_EXT = \/\\\.\(exe\|dll\|bat\|cmd\|com\|msi\|scr\|ps1\|vbs\|sh\|lnk\)\$\/i/, '可执行后缀黑名单');
  assert.match(s, /const MAX_FILES = 300;/, '文件数上限');
  assert.match(s, /const MAX_TOTAL = 64 \* 1024 \* 1024;/, '总大小上限');
  // 2026-12-11（DB-5）：旧判据 startsWith('..') 会把 ..config.js 这类合法文件名误判为穿越；
  // 新判据只挡真正的 '..' 与 '../' / '..\' 前缀，更精确且同样挡住绝对路径。
  assert.match(s, /relCheck === '\.\.' \|\| relCheck\.startsWith\('\.\.\/'\) \|\| relCheck\.startsWith\('\.\.\\\\'\) \|\| path\.isAbsolute\(relCheck\)/, '落地前二次路径校验');
});

test('壁纸导入轮询：job 消失/超时也要 clearInterval，不能永久空转', () => {
  const s = read('src/wallpaper/core.js');
  assert.match(s, /if \(!job \|\| expired\) \{ clearInterval\(watch\); return; \}/, 'job 为空或超时必须清定时器');
  assert.match(s, /30 \* 60 \* 1000/, '必须有 30 分钟兜底');
});

test('壁纸预览复制：必须有体积上限，防止第三方 preview 写满磁盘', () => {
  const s = read('src/wallpaper/theme.js');
  assert.match(s, /MAX_BG_PREVIEW_BYTES = 32 \* 1024 \* 1024/);
  assert.match(s, /stat\.size > MAX_BG_PREVIEW_BYTES/, 'copyPreview 必须检查体积');
});
