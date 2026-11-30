// 2026-11-27：安全原语的行为测试。原来安全审查靠源码文本断言
// （"必须挡 .."/"必须含 64:ff9b"），字符串在不代表判定对。这里直接调用。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { isPrivateIp, isLoopbackIp } from '../src/safe-fetch.js';
import { safeJoinInside } from '../src/wallpaper/lib/paths.js';

// ── isPrivateIp：SSRF 防线（IPv4）──────────────────────────────────────
test('isPrivateIp：IPv4 私网段全部拦截', () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '192.168.1.1', '172.16.0.1', '172.31.255.255',
    '100.64.0.1', '169.254.169.254', '192.0.0.1', '224.0.0.1', '0.0.0.0']) {
    assert.equal(isPrivateIp(ip), true, `应判私网：${ip}`);
  }
});

test('isPrivateIp：公网 IPv4 放行', () => {
  for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.32.0.1']) {
    assert.equal(isPrivateIp(ip), false, `应判公网：${ip}`);
  }
});

// ── isPrivateIp：IPv6 各种绕过写法 ─────────────────────────────────────
test('isPrivateIp：IPv6 私网/环回/链路本地/文档段拦截', () => {
  for (const ip of ['::', '::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'feb0::1',
    '2001:db8::1', 'ff02::1']) {
    assert.equal(isPrivateIp(ip), true, `应判私网：${ip}`);
  }
});

test('isPrivateIp：IPv4-mapped / 6to4 / NAT64 内嵌私网地址拦截', () => {
  for (const ip of ['::ffff:127.0.0.1', '::ffff:10.0.0.1', '2002:7f00:1::',
    '64:ff9b::7f00:1', '64:ff9b::a00:1']) {
    assert.equal(isPrivateIp(ip), true, `内嵌私网应拦截：${ip}`);
  }
});

test('isPrivateIp：NAT64 本地用途前缀 64:ff9b:1::/48 拦截（2026-11-27 补）', () => {
  // parseEmbeddedIpv4 对 64:ff9b:1::x 取不到内嵌 IPv4，原先漏判为公网，
  // 在 DNS64 网络下可绕过 SSRF 防线。
  assert.equal(isPrivateIp('64:ff9b:1::1'), true);
  assert.equal(isPrivateIp('64:ff9b:1::'), true);
  assert.equal(isPrivateIp('64:ff9b:1:abcd::1'), true);
});

test('isPrivateIp：公网 IPv6 与 NAT64 内嵌公网地址放行（不过度拦截）', () => {
  for (const ip of ['2001:4860:4860::8888', '2606:4700:4700::1111', '64:ff9b::0808:0808']) {
    assert.equal(isPrivateIp(ip), false, `应判公网：${ip}`);
  }
});

test('isPrivateIp：空/缺值保守判私网；非 IP 字符串视为域名（交给 DNS 阶段）', () => {
  for (const ip of ['', undefined, null, 0]) {
    assert.equal(isPrivateIp(ip), true, `空值应保守拦截：${String(ip)}`);
  }
  // canonicalizeIp 对非 IP 形态返回 null 之外的域名串，这里返回 false 是
  // 刻意的：域名要过后面的 DNS 解析 + isPrivateIp(解析结果) 那一关。
  assert.equal(isPrivateIp('not-an-ip'), false, '域名形态不在本函数拦截范围');
});

// ── isLoopbackIp：环回窄例外 ───────────────────────────────────────────
test('isLoopbackIp：只认 127.x / ::1 及其映射形态，不把私网等同环回', () => {
  assert.equal(isLoopbackIp('127.0.0.1'), true);
  assert.equal(isLoopbackIp('::1'), true);
  assert.equal(isLoopbackIp('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackIp('10.0.0.1'), false, '私网不是环回');
  assert.equal(isLoopbackIp('192.168.1.1'), false);
  assert.equal(isLoopbackIp('fc00::1'), false);
});

// ── safeJoinInside：路径归属 ───────────────────────────────────────────
test('safeJoinInside：合法相对路径返回基目录内的绝对路径', () => {
  // 2026-11-27 变异实证：只断言含 'sub' 时，把返回改成 /TOTALLY/WRONG/ROOT/sub/file.txt
  // 测试仍全绿。必须用 path.relative 严格校验结果真的落在基目录内。
  const base = path.resolve('/base/dir');
  const r = safeJoinInside(base, 'sub/file.txt');
  assert.ok(r, '合法路径应返回结果');
  assert.equal(path.isAbsolute(r), true, '结果应为绝对路径');
  const rel = path.relative(base, path.resolve(r));
  assert.ok(rel && !rel.startsWith('..') && !path.isAbsolute(rel),
    `结果必须落在基目录内，实际 ${r} 相对基目录为 ${rel}`);
  assert.equal(path.basename(r), 'file.txt', '结果应指向目标文件');
});

test('safeJoinInside：穿越 / 绝对路径 / 盘符一律拒绝（返回空串）', () => {
  for (const rel of ['../etc/passwd', '/etc/passwd', 'C:/Windows/win.ini', '..', 'a/../../b']) {
    assert.equal(safeJoinInside('/base/dir', rel), '', `应拒绝：${rel}`);
  }
});

test('safeJoinInside：空值拒绝', () => {
  assert.equal(safeJoinInside('/base', ''), '');
  assert.equal(safeJoinInside('/base', null), '');
  assert.equal(safeJoinInside('/base', '   '), '');
});
