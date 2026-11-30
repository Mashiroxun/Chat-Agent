// 回归测试：单实例锁（2026-11-18 修，P1-4 / P1-5）
//   · 另一个**活着的** node 进程持锁时，本进程必须拒绝
//   · 那个进程死掉后，残留锁可以被接管
//   · 锁文件始终是完整 JSON（心跳原子写，不会读到空文件）
//   · 同一 pid 视为"自己重新获取"（restart/重新 init 的语义，不是双开）
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-agent-lock-'));
process.env.QQ_AGENT_DATA_DIR = tmp;

const { acquireInstanceLock, releaseInstanceLock } = await import('../src/instance-lock.js');
const LOCK = path.join(tmp, 'qq-agent.lock');

let child = null;

after(() => {
  try { releaseInstanceLock(); } catch { /* ignore */ }
  try { if (child) child.kill(); } catch { /* ignore */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
});

function writeLockFor(pid) {
  fs.writeFileSync(LOCK, JSON.stringify({
    pid,
    bootTime: Date.now(),
    image: process.platform === 'win32' ? 'node.exe' : 'node',
    hb: Date.now()
  }), 'utf8');
}

test('另一个活着的 node 进程持锁：拒绝', async () => {
  child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 600));
  writeLockFor(child.pid);
  const r = acquireInstanceLock();
  assert.equal(r.ok, false, `应拒绝，实际：${JSON.stringify(r)}`);
  assert.match(String(r.reason || ''), /已有|运行/, '原因应说明已有实例在运行');
});

test('持锁进程结束后：残留锁可被接管', async () => {
  const pid = child?.pid;
  // 等子进程真正 exit，而不是赌 800ms —— Windows 上 TerminateProcess 之后
  // process.kill(pid,0) 可能还会成功一小段时间（并行测试下更容易撞上）。
  const exited = child && child.exitCode === null
    ? new Promise((resolve) => child.once('exit', resolve))
    : Promise.resolve();
  try { child.kill(); } catch { /* ignore */ }
  await exited;
  // 即使 pid 恰好被系统复用给另一个 node 进程，也应该按残留锁接管：
  // 把 bootTime 写成明显早于任何新进程，避免 ±30s 身份窗口误判（与 BUG-09 同思路）。
  fs.writeFileSync(LOCK, JSON.stringify({
    pid,
    bootTime: Date.now() - 10 * 60_000,
    image: process.platform === 'win32' ? 'node.exe' : 'node',
    hb: Date.now()
  }), 'utf8');
  const r = acquireInstanceLock();
  assert.equal(r.ok, true, `残留锁应被接管，实际：${JSON.stringify(r)}`);
  const raw = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
  assert.equal(Number(raw.pid), process.pid);
});

test('同一 pid 视为自己重新获取（不是双开）', () => {
  // 这条锁住现有语义：lockIsLive 对 lock.pid === process.pid 返回 false，
  // 允许同一进程重新初始化（崩溃自愈 / 模块重载），真实双开由"不同 pid 且存活"拦住。
  const r = acquireInstanceLock();
  assert.equal(r.ok, true);
});

test('锁文件始终是完整 JSON', () => {
  const raw = fs.readFileSync(LOCK, 'utf8');
  assert.ok(raw.trim().length > 0);
  const parsed = JSON.parse(raw);
  assert.equal(Number(parsed.pid), process.pid);
  assert.ok(Number(parsed.hb) > 0, '心跳时间戳应存在');
});
