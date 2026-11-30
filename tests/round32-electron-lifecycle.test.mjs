// 2026-11-23 第五轮：Electron 生命周期最后 3 项回归。
//
// 覆盖：
//   1. 更新助手在旧 pid 退出后，发现已有新实例在运行就放弃替换；
//   2. 桌宠二次崩溃关闭后，本会话内可重新打开；
//   3. 重启交接标记由子进程持有，子进程夭折后不再把用户挡 15 秒。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { writeHandover, readHandover, RELAUNCH_HANDOVER_MS } from '../electron/boot-state.js';
import { __findOtherInstanceForTest } from '../electron/self-update-apply.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const NOW = 1_700_000_000_000;

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-lifecycle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ── 1. 更新助手：旧 pid 退出后不替换正在运行的新实例 ─────────────────────
test('findOtherInstance：实例锁里是另一个存活进程 → 返回该 pid', async (t) => {
  const dir = tmpDir(t);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });
  t.after(() => { try { child.kill(); } catch { /* ignore */ } });
  await new Promise((r) => setTimeout(r, 250));
  fs.writeFileSync(path.join(dir, 'qq-agent.lock'), JSON.stringify({ pid: child.pid }));
  const pid = await __findOtherInstanceForTest('/nonexistent-root', 12345, { dataDirs: [dir], graceMs: 400 });
  assert.equal(pid, child.pid);
});

test('findOtherInstance：锁里是旧 pid / 已退出进程 → 返回 0（可以安全替换）', async (t) => {
  const dir = tmpDir(t);
  fs.writeFileSync(path.join(dir, 'qq-agent.lock'), JSON.stringify({ pid: 999999 }));
  assert.equal(await __findOtherInstanceForTest('/x', 999999, { dataDirs: [dir], graceMs: 0 }), 0);
});

test('更新助手源码：检测到新实例时写失败结果并清 pending', () => {
  const src = read('electron/self-update-apply.js');
  assert.match(src, /findOtherInstance\(rootDir, pid\)/);
  assert.match(src, /检测到应用已有新实例在运行/);
  assert.match(src, /clearPending\(rootDir\)/);
});

// ── 2. 重启交接：子进程持有标记，夭折后立即失效 ─────────────────────────
test('readHandover：owner=child 且 pid 已退出 → 按残留处理', (t) => {
  const dir = tmpDir(t);
  writeHandover(dir, '重启接收方启动中', NOW, 4242, { owner: 'child' });
  assert.equal(readHandover(dir, {
    now: NOW, maxAgeMs: RELAUNCH_HANDOVER_MS, isPidAlive: () => false
  }), null);
});

test('readHandover：owner=child 且 pid 仍存活 → 继续让路', (t) => {
  const dir = tmpDir(t);
  writeHandover(dir, '重启接收方启动中', NOW, 4242, { owner: 'child' });
  const got = readHandover(dir, {
    now: NOW, maxAgeMs: RELAUNCH_HANDOVER_MS, isPidAlive: () => true
  });
  assert.ok(got);
  assert.equal(got.owner, 'child');
});

test('readHandover：父进程写的标记没有 owner，仍按 15 秒时间窗判定', (t) => {
  const dir = tmpDir(t);
  writeHandover(dir, 'GPU 崩溃自愈', NOW, 4242);
  const got = readHandover(dir, {
    now: NOW + 1000, maxAgeMs: RELAUNCH_HANDOVER_MS, isPidAlive: () => false
  });
  assert.ok(got, '旧 pid 本来就要退出，不能因为 pid 死了就提前放行');
});

test('main.js：重启子进程启动时把交接标记改为 child 持有', () => {
  assert.match(read('electron/main.js'), /owner: 'child'/);
});

// ── 3. 桌宠二次崩溃后的重开入口 ──────────────────────────────────────────
test('桌宠：host 暴露 reopen，API 与 UI 都有入口', () => {
  const host = read('electron/desktop-pet.js');
  assert.match(host, /async reopen\(\)/);
  assert.match(host, /lastStartOpts = \{ port, consoleToken \}/);
  const api = read('src/desktop-pet-api.js');
  assert.match(api, /\/api\/desktop-pet\/reopen/);
  assert.match(api, /desktopHost\.reopen\(\)/);
  const ui = read('ui/app/15-desktop-pet.js');
  assert.match(ui, /data-dp-action="reopen"/);
  assert.match(ui, /dpRequest\('reopen'/);
  assert.match(read('plugins/desktop-pet/lib/service.js'), /canReopen/);
});
