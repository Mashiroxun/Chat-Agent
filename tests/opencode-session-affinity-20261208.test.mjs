// 2026-12-08：OpenCode Go 的 x-opencode-session 必须**按会话**稳定。
//
// 官方文档：Send a stable session ID in `x-opencode-session` **for each
// conversation** so we can optimize routing and prompt caching.
//
// 旧实现是进程级一个 ID，所有群 / 私聊共用；Go 网关按 session 粘缓存分片，
// 两个群各 15k 的前缀会在同一分片里互相驱逐 —— 日志实测「98% / 0% / 99% / 0%」
// 交替出现。现在按 chatKey 派生稳定 ID（sha256，重启后仍是同一个），并让
// cache-warm 的预热请求带上同一 chatKey，避免预热写进别的分片。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { authHeaders } from '../src/llm.js';

const APP = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const URL = 'https://opencode.ai/inference/go/openai/v1';
const MODEL = 'deepseek-v4.1-flash';
const sid = (chatKey) => authHeaders('sk-test', URL, MODEL, 'openai', chatKey)['x-opencode-session'];

test('同一聊天对象始终拿到同一个 x-opencode-session，不同聊天不共用', () => {
  const a1 = sid('group:1000000001');
  const a2 = sid('group:1000000001');
  const b = sid('group:1000000002');
  assert.match(a1, /^qqagent-/, '会话头要带 qqagent- 前缀');
  assert.equal(a1, a2, '同一个群重复取必须稳定，否则每次都是新分片');
  assert.notEqual(a1, b, '不同群不能共用一个会话分片');
  assert.equal(a1.length >= 20, true, '会话 ID 不能短到容易碰撞');
});

test('没有 chatKey 的辅助请求用进程级兜底 ID，不污染某个群的分片', () => {
  const f1 = sid('');
  const f2 = sid('');
  assert.match(f1, /^qqagent-/);
  assert.equal(f1, f2, '兜底 ID 在进程内要稳定');
  assert.notEqual(f1, sid('group:1000000001'), '兜底 ID 不能等于任何真实群 ID');
});

test('非 OpenCode 端点不发送 x-opencode-session', () => {
  const h = authHeaders('sk-test', 'https://api.deepseek.com/v1', 'deepseek-flash', 'openai', 'group:1');
  assert.equal(h['x-opencode-session'], undefined);
});

test('真实调用与 cache-warm 都把 chatKey 带给会话头', () => {
  const llm = read('src/llm.js');
  const warm = read('src/cache-warm.js');
  assert.match(llm, /authHeaders\(api\.apiKey, api\.baseUrl, api\.model, proto, skillContext\?\.chatKey \|\| ''\)/,
    '真实调用要用 skillContext.chatKey 生成会话头');
  assert.match(warm, /skillContext: \{ chatKey \}/, '调用前预热要带同一个 chatKey');
  assert.match(warm, /skillContext: \{ chatKey: lastRealChatKey \}/, '形状预热要带 lastRealBody 所属的 chatKey');
});
