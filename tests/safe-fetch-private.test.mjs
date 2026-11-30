// 回归测试：私网地址判定（2026-11-18 修，P2）
//
// 原实现只要 IPv6 里带点分四段就提前 return isPrivateIp(embedded)，于是
// `fe80::8.8.8.8` / `ff02::1.1.1.1` 会跳过 IPv6 前缀规则，被当成公网放行。
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { isPrivateIp } = await import('../src/safe-fetch.js');

test('IPv4 常规网段', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.1.1', '100.64.0.1', '0.0.0.0']) {
    assert.equal(isPrivateIp(ip), true, `${ip} 应判私网`);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '223.5.5.5']) {
    assert.equal(isPrivateIp(ip), false, `${ip} 应判公网`);
  }
});

test('IPv6 内嵌 IPv4 的链路本地/组播不能再被当成公网', () => {
  assert.equal(isPrivateIp('fe80::8.8.8.8'), true, 'fe80::/10 是链路本地');
  assert.equal(isPrivateIp('ff02::1.1.1.1'), true, 'ff00::/8 是组播');
  assert.equal(isPrivateIp('fec0::8.8.8.8'), true, 'fec0::/10 是站点本地');
});

test('IPv4 映射地址按内嵌地址判定', () => {
  assert.equal(isPrivateIp('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateIp('::ffff:8.8.8.8'), false);
  assert.equal(isPrivateIp('::1'), true);
});

test('公网 IPv6 不受影响', () => {
  assert.equal(isPrivateIp('2606:4700:4700::1111'), false);
  assert.equal(isPrivateIp('2001:4860:4860::8888'), false);
  assert.equal(isPrivateIp('2001:db8::1'), true, '文档网段按私网处理');
});
