// 「打开这个模块的文件夹」回归（2026-11-26）。
// 卡片上新增文件夹钮后，渲染进程第一次能把一个**相对路径**交给主进程
// 去 shell.openPath —— 校验必须挡死越界路径，且 UI/桥/主进程三处要接得上。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveModuleDir } from '../electron/module-dir.js';

const APP = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const base = path.resolve(APP, 'fake-app-root');

test('模块目录：不给 relDir 时保持旧行为（打开整个 skills/ 或 plugins/）', () => {
  assert.deepEqual(
    resolveModuleDir({ base, kind: 'skill' }),
    { ok: true, dir: path.join(base, 'skills'), root: path.join(base, 'skills') }
  );
  assert.deepEqual(
    resolveModuleDir({ base, kind: 'plugin', relDir: '' }),
    { ok: true, dir: path.join(base, 'plugins'), root: path.join(base, 'plugins') }
  );
});

test('模块目录：合法相对路径解析到对应模块文件夹', () => {
  const r = resolveModuleDir({ base, kind: 'skill', relDir: 'skills/sticker-master' });
  assert.equal(r.ok, true);
  assert.equal(r.dir, path.join(base, 'skills', 'sticker-master'));
  // Windows 反斜杠也接受（relDir 来自 dir 字段，历史上两种分隔符都出现过）
  const r2 = resolveModuleDir({ base, kind: 'plugin', relDir: 'plugins\\my-plugin' });
  assert.equal(r2.ok, true);
  assert.equal(r2.dir, path.join(base, 'plugins', 'my-plugin'));
});

test('模块目录：路径越界 / 盘符 / 绝对路径 / 根目录错配一律拒绝', () => {
  const bad = [
    'plugins/x',                    // kind=skill 时不能开 plugins/
    'skills',                       // 没有具体模块
    'skills/../../data/config.json',
    '..\\skills\\x',
    'C:/Windows/System32',
    'C:\\Windows',
    '/etc/passwd',
    '\\\\server\\share',
    `skills/${'a'.repeat(240)}`
  ];
  for (const relDir of bad) {
    const r = resolveModuleDir({ base, kind: 'skill', relDir });
    assert.equal(r.ok, false, `应当拒绝：${relDir}`);
    assert.ok(r.reason, `拒绝时必须带原因：${relDir}`);
  }
  // .. 出现在中间也算越界（不是只有开头）
  assert.equal(resolveModuleDir({ base, kind: 'skill', relDir: 'skills/a/../../plugins/b' }).ok, false);
});

test('文件夹钮：卡片渲染 / 事件绑定 / 预加载桥 / 主进程校验四处齐全', () => {
  const ui = read('ui/app/06-settings-render.js');
  assert.match(ui, /const FOLDER_SVG = '<svg[^']*'/, '缺少文件夹图标');
  assert.match(ui, /data-skill-dir="\$\{esc\(s\.dir \|\| ''\)\}"/, '文件夹钮应带上模块相对路径');
  assert.ok(ui.includes('class="mcard-folder"'), '卡片缺少 mcard-folder 钮');
  assert.ok(ui.includes("querySelectorAll('.mcard-folder')"), '文件夹钮没有绑定点击');
  // 只有桌面壳有桥时才渲染（浏览器版没有文件管理器）
  assert.ok(ui.includes("typeof window.qqaDesktop?.openModuleDir === 'function'"), '缺桌面桥判定');

  const preload = read('electron/preload.cjs');
  assert.match(preload, /'modules:open-dir', kind, relDir == null \? undefined : String\(relDir\)/,
    '预加载桥应把 relDir 传给主进程');

  const main = read('electron/main.js');
  assert.ok(main.includes('resolveModuleDir({ base, kind, relDir })'), '主进程必须走统一校验');
  assert.ok(main.includes("from './module-dir.js'"), '主进程缺少 module-dir 导入');

  const css = read('ui/04-usage.css');
  assert.match(css, /\.mcard-folder \{\s*flex-shrink: 0;/, '文件夹钮缺少与齿轮一致的外观');
  assert.match(css, /\.mcard-folder \{\s*position: absolute;\s*right: 46px; bottom: 8px;/,
    '文件夹钮应固定在删除钮左侧（放进动作区会挤描述/名称）');
  assert.match(css, /\.mcard-big \.mcard-dir \{ padding-right: 80px; \}/,
    '目录行要给右下角两颗钮留出空间，避免文字被压住');

  // 文件夹钮必须是卡片直接子元素，不能塞回动作区（用户反馈：会遮挡描述和名称）
  const actsStart = ui.indexOf('<div class="mcard-acts">');
  const actsEnd = ui.indexOf('</div>', actsStart);
  assert.ok(actsStart >= 0 && actsEnd > actsStart, '找不到卡片动作区模板');
  assert.ok(!ui.slice(actsStart, actsEnd).includes('${folderBtn}'), '文件夹钮不应再占动作区宽度');
});
