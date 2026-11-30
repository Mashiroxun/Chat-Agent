// 回归测试：技能设置里的嵌套密钥脱敏（2026-11-18 修，P1-10）
//
// configSchema 的 secret:true 只覆盖顶层字段。account-pool 的 accounts[].key
// 不在顶层，于是 GET /api/skills 原来会把池里的真实 Key 原样返回。
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { redactNestedSecrets, preserveMaskedSecrets } = await import('../src/skills/manager.js');

test('读侧：嵌套 key / token 打码，普通字段不动', () => {
  const raw = {
    accounts: [
      { id: 'a1', key: 'sk-real-key', label: '主号' },
      { id: 'a2', key: 'sk-other', label: '备用' }
    ],
    endpoint: 'https://example.com',
    nested: { token: 'abc', note: 'ok' }
  };
  assert.deepEqual(redactNestedSecrets(raw), {
    accounts: [
      { id: 'a1', key: '******', label: '主号' },
      { id: 'a2', key: '******', label: '备用' }
    ],
    endpoint: 'https://example.com',
    nested: { token: '******', note: 'ok' }
  });
});

test('写侧：****** 按 id 还原成旧值，不会把 Key 覆盖成星号', () => {
  const prev = { accounts: [{ id: 'a1', key: 'sk-real-key', label: '主号' }] };
  const next = { accounts: [{ id: 'a1', key: '******', label: '改过的名字' }] };
  assert.deepEqual(preserveMaskedSecrets(next, prev), {
    accounts: [{ id: 'a1', key: 'sk-real-key', label: '改过的名字' }]
  });
});

test('写侧：用户填了新 Key 就正常覆盖', () => {
  const prev = { accounts: [{ id: 'a1', key: 'sk-old' }] };
  const next = { accounts: [{ id: 'a1', key: 'sk-new' }] };
  assert.deepEqual(preserveMaskedSecrets(next, prev), { accounts: [{ id: 'a1', key: 'sk-new' }] });
});

test('空值 / 空对象不炸', () => {
  assert.equal(preserveMaskedSecrets(undefined, undefined), undefined);
  assert.deepEqual(preserveMaskedSecrets({}, undefined), {});
  assert.deepEqual(preserveMaskedSecrets([], undefined), []);
});
