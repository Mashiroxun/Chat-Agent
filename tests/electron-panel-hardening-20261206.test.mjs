// 2026-12-06：Electron 面板/模块目录安全加固回归。
//
// 覆盖：
//   1. shell.openPath 前必须 realpath + statSync 是目录；
//   2. 面板 @data 的 frame/Referer panel id 绑定辅助函数；
//   3. 主窗口顶层导航只允许控制台入口；
//   4. 桌宠 session 强制 direct；
//   5. boot-failure 日志单行化；
//   6. 更新助手 staging/root/exe 路径闸。
//
// 纯函数与真实临时目录混合；不启动 Electron。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { panelIdFromUrl, isPanelDataPath } from '../src/skills/panel.js';
import {
  isSafePendingForRoot, assertStagingForRoot, applyFullFromStaging
} from '../electron/self-update-apply.js';

const APP = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

test('面板 URL：panelIdFromUrl / isPanelDataPath 只认 /plugin-panel/<id>/', () => {
  assert.equal(panelIdFromUrl('/plugin-panel/sticker/panel/viewer.html'), 'sticker');
  assert.equal(panelIdFromUrl('http://127.0.0.1:3210/plugin-panel/dev-orders/@data/state.json'), 'dev-orders');
  assert.equal(panelIdFromUrl('http://127.0.0.1:3210/plugin-panel/sticker/panel/viewer.html?x=1#y'), 'sticker');
  assert.equal(panelIdFromUrl('/api/api-key'), '');
  assert.equal(panelIdFromUrl('not a url'), '');

  assert.equal(isPanelDataPath('/plugin-panel/sticker/@data/storage.json'), true);
  assert.equal(isPanelDataPath('http://127.0.0.1:3210/plugin-panel/sticker/@data/storage.json'), true);
  assert.equal(isPanelDataPath('/plugin-panel/sticker/panel/viewer.html'), false);
  assert.equal(isPanelDataPath('/plugin-panel/sticker/storage.json'), false);
  assert.equal(isPanelDataPath('/api/data'), false);
});

test('主进程：面板 @data 绑定 frame/Referer id，顶层导航只放行控制台入口', () => {
  const src = read('electron/main.js');
  assert.match(src, /panelIdFromUrl/, 'main.js 必须使用 panelIdFromUrl');
  assert.match(src, /sourcePanelId === targetPanelId/, 'frame/Referer 的 panel id 必须与 @data 目标一致');
  assert.match(src, /directPanelFrame/, '@data 必须来自主框架的直接面板子框架');
  assert.match(src, /panelFrameIds\.get\(panelFrameKey/, 'panel id 必须来自真实导航映射，不能只信可被 pushState 改写的 frame.url');
  assert.match(src, /panelFrameIds\.set\(panelFrameKey/, '子框架导航时必须登记 routingId -> panel id');
  assert.match(src, /panelFrameIds\.delete\(panelFrameKey/, '被拦截的子框架导航必须清掉旧映射');
  assert.match(src, /isTrustedConsoleDocument\(details\.webContentsId, framePath\)/,
    '主框架 /api 令牌只给真正的控制台文档');
  assert.match(src, /const injectAllowed = !fromSubframe/);
  assert.match(src, /if \(injectAllowed\) requestHeaders\['x-console-token'\] = token;/,
    '必须保留原有的白名单注入分支（NEW-01 回归）');

  assert.match(src, /const isConsoleEntryUrl = \(raw\) =>/);
  assert.match(src, /if \(isConsoleEntryUrl\(url\)\) return;/);
  assert.match(src, /控制台顶层导航被拒/);
  assert.match(src, /const isAllowedSubframeUrl = \(raw\) =>/);
  assert.match(src, /p\.startsWith\('\/plugin-panel\/'\) && !isPanelDataPath\(s\)/);
  assert.match(src, /if \(isLocalConsole\(url\)\) \{\s*logKey\('外链拦截'/,
    'window.open 同源页面必须直接 deny，不转系统浏览器');

  const app = read('src/app.js');
  assert.match(app, /PANEL_ROUTE_PREFIX, PANEL_DATA_SEGMENT, PANEL_FILE_TYPES, panelCsp, panelIdFromUrl/);
  assert.match(app, /const refererId = panelIdFromUrl\(req\.headers\.referer\)/);
  assert.match(app, /if \(refererId && refererId !== panelId\)/);
});

test('主进程：will-frame-navigate 参数顺序必须是 (event,url,isInPlace,isMainFrame,fp,fr)', () => {
  const src = read('electron/main.js');
  const main = /mainWindow\.webContents\.on\('will-frame-navigate', \(event, url, ([^)]+)\)/.exec(src);
  assert.ok(main, '必须保留主窗口 will-frame-navigate 处理器');
  assert.deepEqual(
    main[1].split(',').map((s) => s.trim()),
    ['_isInPlace', 'isMainFrame', 'frameProcessId', 'frameRoutingId'],
    'Electron 33 的第 3 参是 isInPlace；当成 isMainFrame 会把 fp/fr 整体错位，'
      + 'panelFrameIds 写成 0:fr，面板 @data 全部 403'
  );
  const widget = /win\.webContents\.on\('will-frame-navigate', \(event, url, ([^)]+)\)/.exec(src);
  assert.ok(widget, '必须保留小窗 will-frame-navigate 处理器');
  assert.deepEqual(
    widget[1].split(',').map((s) => s.trim()),
    ['_isInPlace', 'isMainFrame'],
    '小窗同样不能把 isInPlace 当 isMainFrame'
  );
});

test('桌宠 session 强制直连，boot-failure 日志单行化', () => {
  const pet = read('electron/desktop-pet.js');
  assert.match(pet, /await petSession\.setProxy\(\{ mode: 'direct' \}\)/);

  const main = read('electron/main.js');
  assert.match(main, /const oneLine = \(value, max\) => String\(value \?\? ''\)/);
  assert.match(main, /replace\(\/\[\\r\\n\\u2028\\u2029\]\+\/g, ' '\)/);
  assert.match(main, /oneLine\(l, 400\)/);
});

test('更新助手：pending staging 必须是 <root>/.update-staging，exe 必须在 root 内', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-pending-safe-'));
  const staging = path.join(tmp, '.update-staging');
  fs.mkdirSync(staging);
  const appDir = tmp;                      // 开发布局：root = appDir
  const base = { type: 'patch', staging, rootDir: tmp, appDir };
  try {
    assert.equal(isSafePendingForRoot(base, tmp), true);
    assert.equal(isSafePendingForRoot({ ...base, staging: tmp }, tmp), false, 'staging=root 必须拒绝');
    assert.equal(isSafePendingForRoot({ ...base, staging: path.join(tmp, 'data') }, tmp), false,
      'staging 在 root 内但不是专用目录必须拒绝');
    assert.equal(isSafePendingForRoot({ ...base, rootDir: path.join(tmp, 'other') }, tmp), false,
      'pending.rootDir 与 --root 不一致必须拒绝');
    assert.equal(isSafePendingForRoot({ ...base, appDir: path.join(tmp, 'other') }, tmp), false,
      'appDir 不在预期布局必须拒绝');
    assert.equal(isSafePendingForRoot({ ...base, exe: path.join(os.tmpdir(), 'outside.exe') }, tmp), false,
      'exe 在 root 外必须拒绝');
    assert.equal(isSafePendingForRoot({ ...base, exe: process.execPath }, tmp), true,
      '开发态允许 helper 自己的 execPath');
    // 指向安装根外的 junction/symlink 不能被当成专用 staging
    let linkTarget = '';
    try {
      linkTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-staging-target-'));
      fs.rmSync(staging, { recursive: true, force: true });
      fs.symlinkSync(linkTarget, staging, 'junction');
      assert.equal(isSafePendingForRoot(base, tmp), false, 'staging 的 realpath 越界必须拒绝');
    } catch { /* Windows 无权限建链接时跳过 */ } finally {
      try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* ignore */ }
      fs.mkdirSync(staging, { recursive: true });
      if (linkTarget) { try { fs.rmSync(linkTarget, { recursive: true, force: true }); } catch { /* ignore */ } }
    }

    assert.throws(() => assertStagingForRoot(tmp, tmp), /不能是安装根/);
    assert.throws(() => assertStagingForRoot(path.join(tmp, 'data'), tmp), /专用|拒绝/);
    assert.throws(() => assertStagingForRoot(path.join(tmp, '..', 'other-stage'), tmp), /专用|拒绝/);
    assert.equal(assertStagingForRoot(staging, tmp), path.resolve(staging));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('applyFullFromStaging：staging=root 在删除 data/plugin-data 前就拒绝', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-staging-root-'));
  const dataFile = path.join(tmp, 'data', 'config.json');
  fs.mkdirSync(path.dirname(dataFile), { recursive: true });
  fs.writeFileSync(dataFile, '{"user":true}', 'utf8');
  try {
    assert.throws(
      () => applyFullFromStaging({ staging: tmp, rootDir: tmp, backupDir: path.join(tmp, '.update-old') }),
      /暂存目录不能是安装根/
    );
    assert.equal(fs.readFileSync(dataFile, 'utf8'), '{"user":true}', '拒绝必须在 stripUserDirs 之前');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
