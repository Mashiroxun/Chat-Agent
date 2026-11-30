// 第十四轮（TIME + MULTI 维度）修复的真实行为回归。
// 每项都用真实模块 + 可控时钟/真实子进程 + 临时目录，验证"修复生效"而非源码字符串。
// 2026-11-29。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mod = (rel) => import(pathToFileURL(path.join(APP, rel)).href);
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── TIME-1：表情补位冷却在时钟回拨后不再冻结 ────────────────────────────────
test('TIME-1 时钟回拨后 stickerGraceDecision 仍能宽限（冷却走 elapsed 口径）', async () => {
  const { stickerGraceDecision, STICKER_GRACE_COOLDOWN_MS } = await mod('src/sticker-grace.js');
  const base = {
    state: { enabled: true, count: 3, level: 3 },
    toolCalls: [{ function: { name: 'send_message', arguments: JSON.stringify({ messages: ['好'] }) } }],
    triggerEntries: [], round: 0, maxRounds: 5, used: false, proactive: false, enabled: true
  };
  const T0 = 1_800_000_000_000;
  // 刚宽限过 1 分钟：仍在冷却 → 不宽限
  assert.equal(stickerGraceDecision({ ...base, now: T0 + 60_000, lastGraceAt: T0 }), null);
  // 时钟回拨 1 小时：now 落在 lastGraceAt 之前 → 应判已过期，允许宽限
  assert.ok(stickerGraceDecision({ ...base, now: T0 - 3_600_000, lastGraceAt: T0 }));
  // 回拨 30 天同样允许
  assert.ok(stickerGraceDecision({ ...base, now: T0 - 30 * 24 * 3600_000, lastGraceAt: T0 }));
  // 正常过 5 分钟边界：允许
  assert.ok(stickerGraceDecision({ ...base, now: T0 + STICKER_GRACE_COOLDOWN_MS, lastGraceAt: T0 }));
});

// ── MULTI-1：实例锁 PID 复用不再被当成活锁 ──────────────────────────────────
test('MULTI-1 容差内 PID 复用（同镜像、5s）被判残留锁，新实例可启动', async () => {
  const dir = tmp('qa-m1-');
  process.env.QQ_AGENT_DATA_DIR = dir;
  try {
    const { acquireInstanceLock, __setIdentityProbeForTest } = await mod('src/instance-lock.js');
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    try {
      await sleep(300);
      const image = path.basename(process.execPath).toLowerCase();
      const lockFile = path.join(dir, 'qq-agent.lock');
      const boot = Date.now() - 120_000;
      fs.writeFileSync(lockFile, JSON.stringify({ pid: child.pid, bootTime: boot, image, hb: Date.now() }));
      const restore = __setIdentityProbeForTest(() => ({ name: image, creationMs: boot + 5_000 }));
      try {
        const a = acquireInstanceLock();
        assert.equal(a.ok, true, '5s 内 PID 复用应判残留锁并放行，实际被拒');
      } finally { restore(); }
    } finally { child.kill(); }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.QQ_AGENT_DATA_DIR;
  }
});

// ── MULTI-2：助手锁 PID 复用（同镜像+新鲜心跳+不同创建时刻）不再误判存活 ──────
test('MULTI-2 同镜像 PID 复用但创建时刻不同 → isHelperLive 判死、apply 可继续', async () => {
  const dir = tmp('qa-m2-');
  try {
    const su = await mod('src/self-update.js');
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    try {
      await sleep(300);
      const image = path.basename(process.execPath).toLowerCase();
      const originalCreation = Date.now() - 3_600_000;
      su.writeHelperLock(dir, child.pid, { image, at: Date.now(), creationMs: originalCreation });
      const restore = su.__setHelperCreationProbeForTest(() => Date.now()); // 当前进程创建时刻 ≠ 锁里记的
      try {
        assert.equal(su.isHelperLive(dir), false, 'PID 复用应判助手已死');
        assert.doesNotThrow(() => su.assertNoLiveHelper(dir));
      } finally { restore(); }
    } finally { child.kill(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── MULTI-3：助手锁原子抢占，两个并发 claim 只有一个成功 ─────────────────────
test('MULTI-3 claimHelperLock 原子独占：并发只有一个抢到，落锁内容完整', async () => {
  const dir = tmp('qa-m3-');
  try {
    const su = await mod('src/self-update.js');
    const url = pathToFileURL(path.join(APP, 'src/self-update.js')).href;
    const script = `
      (async()=>{
        const fs=await import('node:fs');
        const su=await import(${JSON.stringify(url)});
        const dir=process.argv[1];
        while(!fs.existsSync(dir+'/go')) await new Promise(r=>setTimeout(r,10));
        const r=su.claimHelperLock(dir, process.pid, {token:'t-'+process.pid});
        fs.writeFileSync(dir+'/r-'+process.pid+'.txt', r.ok?'OK':'BUSY');
      })().catch(e=>{console.error(e);process.exit(3)});
    `;
    const children = [1, 2].map(() => spawn(process.execPath, ['-e', script, dir], { stdio: 'ignore' }));
    await sleep(250);
    fs.writeFileSync(path.join(dir, 'go'), 'go');
    await Promise.all(children.map((c) => new Promise((r) => c.on('exit', r))));
    const results = fs.readdirSync(dir).filter((f) => /^r-\d+\.txt$/.test(f))
      .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
    assert.equal(results.length, 2);
    assert.equal(results.filter((x) => x === 'OK').length, 1, '只能有一个进程抢到助手锁');
    assert.equal(results.filter((x) => x === 'BUSY').length, 1);
    const lock = su.readHelperLock(dir);
    assert.ok(lock && lock.pid > 0 && lock.token, '锁文件必须是完整 JSON，不能是半截/tmp');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── MULTI-4：目标锁跨进程互斥（持锁期间并发，而非抢完即退）───────────────────
test('MULTI-4 目标锁跨进程互斥：A 持锁期间 B 抢同一 key 被拒', async () => {
  const lockDir = tmp('qa-m4-locks-');
  const url = pathToFileURL(path.join(APP, 'src/forge-draft-lock.js')).href;
  const script = `
    (async()=>{
      const fs=await import('node:fs');
      const m=await import(${JSON.stringify(url)});
      const role=process.argv[1];
      const key=m.forgeTargetLockKey('plugin','same-plugin');
      const lock=m.acquireForgeDraftLock(key, role);
      fs.writeFileSync(process.env.QAF_LOCKDIR+'/claim-'+role+'.txt', lock.busy?'BUSY':'ACQUIRED');
      if(!lock.busy) await new Promise(r=>setTimeout(r,1500)); // 持锁窗口内让 B 来抢
      lock.release?.();
    })().catch(e=>{console.error(e);process.exit(3)});
  `;
  let children = [];
  try {
    children = ['a', 'b'].map((role) => spawn(process.execPath, ['-e', script, role], {
      env: { ...process.env, QAF_LOCKDIR: lockDir }, stdio: 'ignore'
    }));
    await Promise.all(children.map((c) => new Promise((r) => c.on('exit', r))));
    const a = fs.readFileSync(path.join(lockDir, 'claim-a.txt'), 'utf8');
    const b = fs.readFileSync(path.join(lockDir, 'claim-b.txt'), 'utf8');
    const acquired = [a, b].filter((x) => x === 'ACQUIRED').length;
    assert.equal(acquired, 1, `持锁窗口内只能有一个进程拿到目标锁，实际 a=${a} b=${b}`);
  } finally {
    for (const c of children) { try { c.kill(); } catch { /* ignore */ } }
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
});

// ── MULTI-5：助手漏检 data-2 等 profile 数据目录 ─────────────────────────────
test('MULTI-5 findOtherInstance 默认扫描覆盖 data-2/qq-agent.lock', async () => {
  const dir = tmp('qa-m5-');
  const savedDataDir = process.env.QQ_AGENT_DATA_DIR;
  delete process.env.QQ_AGENT_DATA_DIR;
  let child = null;
  try {
    const apply = await mod('electron/self-update-apply.js');
    child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    await sleep(300);
    const profileData = path.join(dir, 'data-2');
    fs.mkdirSync(profileData, { recursive: true });
    fs.writeFileSync(path.join(profileData, 'qq-agent.lock'), JSON.stringify({
      pid: child.pid, bootTime: Date.now(), image: path.basename(process.execPath).toLowerCase(), hb: Date.now()
    }));
    // 不放宽 grace：默认扫描路径（不传 dataDirs）就应发现它
    const detected = await apply.__findOtherInstanceForTest(dir, 999999, { graceMs: 0 });
    assert.equal(detected, child.pid, '默认扫描应发现 data-2 下运行中的 profile 实例');
  } finally {
    try { child?.kill(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
    if (savedDataDir) process.env.QQ_AGENT_DATA_DIR = savedDataDir;
    else delete process.env.QQ_AGENT_DATA_DIR;
  }
});
