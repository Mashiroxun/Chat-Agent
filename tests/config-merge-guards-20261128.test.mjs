// 2026-11-28：配置深合并不能让数组/标量把整个对象段冲掉（UI 传错、插件写错、
// 手改配置都可能出现 {api: []} / {store: 0}），否则模型、保留策略等整段变 undefined。
import test from 'node:test';
import assert from 'node:assert/strict';

const { deepMerge } = await import('../src/config.js');

test('deepMerge：数组不能覆盖对象段', () => {
  const out = deepMerge({ api: { model: 'm1', baseUrl: 'u' } }, { api: [] });
  assert.equal(out.api.model, 'm1');
  assert.equal(out.api.baseUrl, 'u');
});

test('deepMerge：标量不能覆盖对象段', () => {
  const out = deepMerge({ store: { keepSessionFiles: 200 } }, { store: 0 });
  assert.deepEqual(out.store, { keepSessionFiles: 200 });
});

test('deepMerge：null 仍然被忽略，正常对象继续递归合并', () => {
  assert.deepEqual(deepMerge({ persona: { name: 'a' } }, { persona: null }).persona, { name: 'a' });
  const out = deepMerge({ api: { model: 'm1', vision: true } }, { api: { model: 'm2' } });
  assert.deepEqual(out.api, { model: 'm2', vision: true });
});

test('deepMerge：要整体替换必须显式 __replace__', () => {
  const out = deepMerge({ api: { model: 'm1' } }, { api: { __replace__: [] } });
  assert.deepEqual(out.api, []);
});
