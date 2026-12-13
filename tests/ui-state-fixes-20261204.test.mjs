// 2026-12-04 控制台状态修复回归（源码契约 + 关键顺序）。
// 这些是 DOM 事件链，纯 node 跑不起整页；按项目既有 UI 回归口径做源码级断言，
// 同时把"先做什么、再做什么"的顺序钉住，避免以后又把自动重试/旧闭包加回来。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('409 配置冲突必须停手，不能 3 秒后自动重试覆盖另一个标签页', () => {
  const src = read('ui/app/07-settings-events.js');
  const start = src.indexOf('async function doSave()');
  assert.ok(start >= 0);
  const seg = src.slice(start, start + 5000);
  const conflictAt = seg.indexOf('e?.conflict');
  assert.ok(conflictAt > 0, 'catch 里必须识别 conflict');
  const branch = seg.slice(conflictAt, conflictAt + 500);
  assert.match(branch, /saveQueued = false/, '必须丢掉排队补存');
  assert.match(branch, /clearTimeout\(saveTimer\)/, '必须清掉待触发的防抖定时器');
  assert.match(branch, /return;/, '冲突分支必须直接返回');
});

test('状态读取失败不能再报「没找到可用的 QQ」', () => {
  const src = read('ui/app/14-chrome.js');
  const start = src.indexOf("$('#launch-btn')");
  const seg = src.slice(start, start + 1800);
  const guardAt = seg.indexOf('if (!st)');
  assert.ok(guardAt > 0, '必须有状态读取失败分支');
  assert.ok(seg.indexOf('读取状态失败') > guardAt, '必须提示读取失败');
  assert.ok(seg.indexOf('var qqReady') > guardAt, '失败分支必须在判断 QQ 是否安装之前');
});

test('配置世代号：所有响应都刷新，且只增不减', () => {
  const core = read('ui/app/00-core.js');
  assert.match(core, /x-config-rev/, '前端要读响应头');
  assert.match(core, /Math\.max\(Number\(state\.configRev\) \|\| 0, rev\)/, 'rev 不能被乱序响应改小');
  const back = read('src/app.js');
  assert.match(back, /res\.setHeader\('X-Config-Rev'/, '所有 API 响应统一带世代号');
  assert.match(back, /getConfigVersion\(\)/, '世代号来自真实 configVersion');
});

test('左栏分隔条：保存偏好宽度、隐藏时不改偏好、关闭时连同监听一起收掉', () => {
  const src = read('ui/app/15-chat-chrome.js');
  assert.match(src, /var preferredW = DEFAULT/, '要有独立的偏好宽度');
  assert.match(src, /apply\(preferredW\)/, 'resize 应按偏好宽度重新 clamp');
  assert.match(src, /getClientRects\(\)\.length/, '隐藏/未布局时不能拿 0 宽当新偏好');
  assert.match(src, /function disposeSplitter\(\)/, '要有分隔条清理函数');
  const deact = src.slice(src.indexOf('function deactivate()'), src.indexOf('function deactivate()') + 1200);
  assert.match(deact, /disposeSplitter\(\)/, 'deactivate 必须收掉分隔条和 resize 监听');
});
