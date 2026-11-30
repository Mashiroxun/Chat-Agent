// 2026-11-25 Wave B 复审修复回归（UI 状态/上传/人设）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const APP = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

test('意见/金句上传：关窗可中止，关闭后不再删草稿/弹成功', () => {
  const src = read('ui/app/10-feedback.js');
  assert.match(src, /new AbortController\(\)/);
  assert.match(src, /signal: ac\.signal/);
  assert.match(src, /overlay\.__onClose = \(\) =>/);
  assert.match(src, /if \(ac\.signal\.aborted \|\| overlay\._closingDone \|\| !overlay\.isConnected\) return;/);
  // 取图后、弹验证码前也要判活
  assert.match(src, /取图后、弹人机验证前再判一次活/);
});

test('屏蔽名单：保存期间禁止关闭，避免本地已落盘却看不到云端失败', () => {
  const src = read('ui/app/10-feedback.js');
  assert.match(src, /overlay\.__blockClose = true/);
  assert.match(src, /overlay\.__blockClose = false/);
  assert.match(src, /timeoutMs: 15000/);
  const modal = read('ui/app/08-modals.js');
  assert.match(modal, /if \(overlay\.__blockClose === true\) return;/);
  assert.match(modal, /overlay\.__onClose\?\.\(\)/);
});

test('人设试用：A→B 后 appliedRoleText 必须刷新，否则还原被误判为“用户改过”', () => {
  const src = read('ui/app/17-persona-market.js');
  assert.match(src, /if \(applyNow && personaTryBackup\) \{/);
  assert.match(src, /personaTryBackup\.appliedRoleText = String\(state\.config\?\.persona\?\.roleText \|\| ''\)/);
  assert.match(src, /personaTryBackup\.appliedId = pid/);
});

test('人设还原：与在途试用互斥，且 finally 释放锁', () => {
  const src = read('ui/app/17-persona-market.js');
  assert.match(src, /let personaUndoInFlight = false/);
  assert.match(src, /if \(personaApplyInFlight \|\| personaUndoInFlight\)/);
  assert.match(src, /if \(personaApplyInFlight\) \{\s*\n\s*personaToast\('上一次试用\/应用还在进行中，稍候再还原'/);
  assert.match(src, /finally \{\s*\n\s*personaUndoInFlight = false;/);
});
