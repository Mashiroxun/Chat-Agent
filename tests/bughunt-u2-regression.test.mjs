// 2026-11-27 BUGHUNT-U2（发布/更新管线）真实 bug 回归测试。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { isValidPending } from '../src/self-update.js';

// ── BUG-1：助手进程路径闸与主进程对齐 ──────────────────────────────────
test('U2-1：助手 safeRel 含 data/plugin-data/node_modules 顶层黑名单', () => {
  const helper = fs.readFileSync('electron/self-update-apply.js', 'utf8');
  const main = fs.readFileSync('src/self-update.js', 'utf8');
  for (const f of ['data', 'plugin-data', 'node_modules']) {
    assert.ok(helper.includes(`top === '${f}'`), `助手须拒绝 ${f}/`);
    assert.ok(main.includes(`top === '${f}'`), `主进程须拒绝 ${f}/`);
  }
  // 黑名单须在 path.resolve 之前（解析后就晚于逃逸检查，但仍应早于写入）
  const atBlacklist = helper.indexOf("top === 'data'");
  const atDest = helper.indexOf('const dest = path.resolve');
  assert.ok(atBlacklist >= 0 && atBlacklist < atDest, '黑名单须在 resolve 之前');
});

// ── BUG-2：预发布版本比较语义 ──────────────────────────────────────────
test('U2-2：compareSemver 正确处理预发布后缀（beta < stable）', () => {
  const src = fs.readFileSync('src/app.js', 'utf8');
  const start = src.indexOf('function compareSemver');
  const end = src.indexOf('\n}', start) + 2;
  const fn = eval(`(${src.slice(start, end).replace(/^function compareSemver/, 'function')})`);
  assert.equal(fn('0.4.9.10', '0.4.9.4'), 1, '数值段比较');
  assert.equal(fn('0.4.9.6', '0.4.9.6-beta.1'), 1, 'stable > beta');
  assert.equal(fn('0.4.9.6-beta.1', '0.4.9.6'), -1, 'beta < stable');
  assert.equal(fn('0.4.9.6-beta.1', '0.4.9.6-beta.2'), -1, 'beta.1 < beta.2');
  assert.equal(fn('0.4.9.6', '0.4.9.6'), 0, '相等');
  assert.equal(fn('0.4.9.6-rc.1', '0.4.9.6-beta.2'), 1, 'rc > beta');
  assert.equal(fn('0.4.9.6+build.5', '0.4.9.6'), 0, 'build 元信息忽略');
});

// ── BUG-3：pending 标记路径归属校验 ────────────────────────────────────
test('U2-3：isValidPending 拒绝系统目录与自相矛盾的标记', () => {
  assert.equal(isValidPending({ type: 'full', staging: 'x', rootDir: 'y', appDir: 'z' }), true, '正常标记');
  const win = 'C:' + '\\Windows\\System32';
  assert.equal(isValidPending({ type: 'full', staging: 'x', rootDir: 'y', appDir: win }), false, 'System32 须拒绝');
  assert.equal(isValidPending({ type: 'full', staging: 'x', rootDir: 'y', appDir: '/etc/passwd' }), false, '/etc 须拒绝');
  assert.equal(isValidPending({ type: 'full', staging: 'x', rootDir: 'y', appDir: 'x' }), false, 'staging=appDir 须拒绝');
  assert.equal(isValidPending({ type: 'full', staging: 1, rootDir: 'y', appDir: 'z' }), false, '非字符串须拒绝');
});
