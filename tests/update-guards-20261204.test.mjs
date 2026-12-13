// 2026-12-04：更新链三处守卫回归。
//   ① 更新后必须核对实际版本（否则旧包/标错版本的包会被报成功，还会删掉回滚备份）
//   ② draft 窗口判断不能读 CDN 缓存里的旧 version.json
//   ③ waitForPidExit 遇到 EPERM 不能跳过 sleep 空转
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { withFreshParam } = await import('../src/self-update.js');
const { assertAppliedVersion, waitForPidExit, rollbackApplied, runJanitor } = await import('../electron/self-update-apply.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-upd-'));
after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } });

function appDirWithVersion(version) {
  const dir = fs.mkdtempSync(path.join(tmp, 'app-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version }), 'utf8');
  return dir;
}

test('更新后版本校验：目标版本一致才放行', () => {
  const dir = appDirWithVersion('0.4.9.7');
  assert.doesNotThrow(() => assertAppliedVersion({ appDir: dir, targetVersion: '0.4.9.7' }));
  assert.doesNotThrow(() => assertAppliedVersion({ appDir: dir, targetVersion: 'v0.4.9.7' }), 'v 前缀不影响');
});

test('更新后版本校验：装进去的是旧包必须抛错（触发回滚）', () => {
  const dir = appDirWithVersion('0.4.9.5');
  assert.throws(
    () => assertAppliedVersion({ appDir: dir, targetVersion: '0.4.9.7' }),
    /版本校验失败/
  );
});

test('更新后版本校验：仍停在原版本也算没生效', () => {
  const dir = appDirWithVersion('0.4.9.6');
  assert.throws(
    () => assertAppliedVersion({ appDir: dir, targetVersion: '0.4.9.6', baseVersion: '0.4.9.6' }),
    /没有生效/
  );
});

test('version.json 请求带缓存穿透参数，原有查询参数保留', () => {
  const out = withFreshParam('https://fastly.jsdelivr.net/gh/a/b@main/version.json?x=1', 123456);
  const u = new URL(out);
  assert.equal(u.searchParams.get('x'), '1');
  assert.equal(u.searchParams.get('t'), '123456');
  assert.equal(withFreshParam('not a url', 1), 'not a url');
});

test('waitForPidExit：EPERM 仍存活时必须按 interval 轮询，不能忙等', async () => {
  let calls = 0;
  const started = Date.now();
  const exited = await waitForPidExit(424242, 60, {
    intervalMs: 10,
    probe: () => { calls += 1; const e = new Error('EPERM'); e.code = 'EPERM'; throw e; }
  });
  const elapsed = Date.now() - started;
  assert.equal(exited, false, '超时仍存活要返回 false');
  assert.ok(calls <= 12, `60ms / 10ms 最多约 7 次，实际 ${calls}`);
  assert.ok(elapsed >= 50, `应真的等待，实际 ${elapsed}ms`);
});

test('补丁回滚失败要如实计数：不能吞掉后再说"已还原"', () => {
  const applied = [
    { dest: 'a.js', backedUpTo: 'bak/a.js' },
    { dest: 'b.js', backedUpTo: 'bak/b.js' },
    { dest: 'new.js', backedUpTo: null }
  ];
  const rb = rollbackApplied(applied, {
    rename: (from, to) => { if (to === 'b.js') { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; } },
    rm: () => {}
  });
  assert.equal(rb.restored, 1);
  assert.equal(rb.removed, 1);
  assert.equal(rb.failed, 1);
  assert.equal(rb.complete, false);
  assert.equal(rb.failures[0].dest, 'b.js');
});

test('补丁回滚全部成功时 complete=true', () => {
  const rb = rollbackApplied(
    [{ dest: 'a', backedUpTo: 'bak/a' }, { dest: 'n', backedUpTo: null }],
    { rename: () => {}, rm: () => {} }
  );
  assert.deepEqual({ restored: rb.restored, removed: rb.removed, failed: rb.failed, complete: rb.complete },
    { restored: 1, removed: 1, failed: 0, complete: true });
});

test('applyOnce 的 patch 失败分支必须写 rolledBackPartial', () => {
  const src = fs.readFileSync(new URL('../electron/self-update-apply.js', import.meta.url), 'utf8');
  const start = src.indexOf("if (pending.type === 'full')", src.indexOf('应用失败'));
  assert.ok(start > 0, '找不到失败分支');
  const seg = src.slice(start, start + 1200);
  assert.match(seg, /rolledBackPartial:\s*error\?\.rolledBackPartial === true/, 'patch 失败也要带部分回滚标记');
});

test('BUG-01：patch 版本校验失败时必须用账本回滚（源码结构守卫）', () => {
  const src = fs.readFileSync(new URL('../electron/self-update-apply.js', import.meta.url), 'utf8');
  // applyPatchFromStaging 必须接受外部传入的回滚账本
  assert.match(src, /applyPatchFromStaging\s*\(\s*\{\s*staging,\s*appDir,\s*backupDir,\s*applied:/,
    'applyPatchFromStaging 必须接受 applied 出参');
  // applyOnce 必须在 patch 分支创建账本并传入
  const patchMarker = src.indexOf("if (pending.type === 'patch')", src.indexOf('const patchEntries'));
  assert.ok(patchMarker > 0, '找不到 applyOnce 的 patch 分支');
  const seg = src.slice(patchMarker, patchMarker + 1400);
  assert.match(seg, /applied:\s*patchEntries/, 'patch 分支必须把账本传给 applyPatchFromStaging');
  assert.match(seg, /assertAppliedVersion\(pending\)/, 'patch 分支必须做版本校验');
  assert.match(seg, /rollbackApplied\(patchEntries/, '版本校验失败必须用账本回滚');
  // 错误文案不再谎称"已回滚"
  const av = src.slice(src.indexOf('export function assertAppliedVersion'), src.indexOf('async function applyOnce'));
  assert.ok(!/已回滚到原版本/.test(av), '断言文案不能再断言"已回滚"');
});

test('janitor：另一个实例刚下载/解压的 staging 不能删（多开共用安装目录）', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'jan-fresh-'));
  fs.mkdirSync(path.join(root, '.update-staging'), { recursive: true });
  fs.writeFileSync(path.join(root, '.update-staging', 'sentinel.txt'), 'x');
  fs.mkdirSync(path.join(root, '.update-download'), { recursive: true });
  fs.writeFileSync(path.join(root, '.update-download', 'pkg.zip'), 'x');
  runJanitor(root, () => {});
  assert.equal(fs.existsSync(path.join(root, '.update-staging', 'sentinel.txt')), true);
  assert.equal(fs.existsSync(path.join(root, '.update-download', 'pkg.zip')), true);
});

test('janitor：超过 24 小时的孤儿 staging/download 仍然清掉', () => {
  const root = fs.mkdtempSync(path.join(tmp, 'jan-old-'));
  const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  fs.mkdirSync(path.join(root, '.update-staging'), { recursive: true });
  const sentinel = path.join(root, '.update-staging', 'sentinel.txt');
  fs.writeFileSync(sentinel, 'x');
  fs.mkdirSync(path.join(root, '.update-download'), { recursive: true });
  const zip = path.join(root, '.update-download', 'pkg.zip');
  fs.writeFileSync(zip, 'x');
  fs.utimesSync(sentinel, old, old);
  fs.utimesSync(path.join(root, '.update-staging'), old, old);
  fs.utimesSync(zip, old, old);
  fs.utimesSync(path.join(root, '.update-download'), old, old);
  runJanitor(root, () => {});
  assert.equal(fs.existsSync(path.join(root, '.update-staging')), false);
  assert.equal(fs.existsSync(path.join(root, '.update-download')), false);
});
