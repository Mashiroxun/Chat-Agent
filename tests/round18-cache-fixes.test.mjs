// 第十六轮（2026-11-19）：缓存命中修复的回归网。
//
// 三条不变量：
//   1. 【记忆】段对同一个群「只增不减」：窗口滑动/少人说话不再翻转，
//      只有新面孔或记忆内容变化才允许变（memory-prompt-cache.js）。
//   2. 记忆渲染在 ordered 模式下严格按调用方给的顺序，且仍受 15 人上限约束。
//   3. pre-call 预热桶必须带群标识，且档位按群记录 —— 否则两个群会互相
//      "蹭"预热（cache-warm.js）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { MemoryStore } from '../src/memory.js';
import { stickyMemoryText, resetStickyMemoryForTest } from '../src/memory-prompt-cache.js';
import { preCallBucketKey, noteContextTier, resetWarmState, captureRealBody, buildWarmPayload } from '../src/cache-warm.js';

const stripHead = (text) => text.split('\n').slice(1);

test('prompt 的记忆 sticky 上限固定为 15，不随当前批次缩小', () => {
  const src = fs.readFileSync(new URL('../src/prompt.js', import.meta.url), 'utf8');
  assert.match(src, /cap:\s*15\b/, 'sticky 上限必须是固定 15');
  assert.doesNotMatch(src, /relevantIds\.length\s*\+\s*3/, '不能再用动态上限（窗口缩小会踢掉老成员、制造翻转）');
});

test('记忆粘性：窗口滑走的人不会被立刻移除', () => {
  resetStickyMemoryForTest();
  const render = (ids) => ['【对群友的印象】', ...ids.map((id) => `- ${id}：印象`)].join('\n');
  const a = stickyMemoryText({ chatKey: 'group:1', userIds: ['1', '2'], render });
  assert.match(a, /1：/);
  assert.match(a, /2：/);
  const b = stickyMemoryText({ chatKey: 'group:1', userIds: ['2', '3'], render });
  assert.match(b, /1：/, '1 只是滑出窗口，不应立刻从记忆段消失');
  assert.match(b, /3：/);
  const c = stickyMemoryText({ chatKey: 'group:1', userIds: ['2'], render });
  assert.equal(c, b, '集合没有新面孔时，记忆段必须逐字节复用');
});

test('记忆粘性：记忆内容真的变了仍然刷新', () => {
  resetStickyMemoryForTest();
  let version = 'v1';
  const render = (ids) => ['【对群友的印象】', ...ids.map((id) => `- ${id}：${version}`)].join('\n');
  const a = stickyMemoryText({ chatKey: 'group:1', userIds: ['1'], render });
  version = 'v2';
  const b = stickyMemoryText({ chatKey: 'group:1', userIds: ['1'], render });
  assert.notEqual(a, b, '记忆巩固/改写后必须重新渲染');
  assert.match(b, /v2/);
});

test('记忆粘性：TTL 内冻结，到点再合并新面孔', () => {
  resetStickyMemoryForTest();
  const render = (ids) => ['【对群友的印象】', ...ids.map((id) => `- ${id}：印象`)].join('\n');
  const a = stickyMemoryText({ chatKey: 'group:ttl', userIds: ['1'], render, ttlMs: 60000, now: 1000 });
  const b = stickyMemoryText({ chatKey: 'group:ttl', userIds: ['2'], render, ttlMs: 60000, now: 30000 });
  assert.equal(b, a, 'TTL 内即使出现新面孔也不应翻转');
  const c = stickyMemoryText({ chatKey: 'group:ttl', userIds: ['2'], render, ttlMs: 60000, now: 62000 });
  assert.match(c, /1：/, 'TTL 到点后 sticky 集合里的旧成员仍在');
  assert.match(c, /2：/, 'TTL 到点后新成员才进入记忆段');
});

test('记忆粘性：按群隔离，互不影响', () => {
  resetStickyMemoryForTest();
  const render = (ids) => ['【对群友的印象】', ...ids.map((id) => `- ${id}：印象`)].join('\n');
  const a = stickyMemoryText({ chatKey: 'group:A', userIds: ['1'], render });
  const b = stickyMemoryText({ chatKey: 'group:B', userIds: ['9'], render });
  assert.match(a, /1：/);
  assert.doesNotMatch(a, /9：/);
  assert.match(b, /9：/);
});

test('记忆粘性：上限仍生效，当前批次优先', () => {
  resetStickyMemoryForTest();
  const seen = [];
  const render = (ids) => {
    seen.push(ids.slice());
    return ids.join(',');
  };
  const ids = Array.from({ length: 20 }, (_, i) => String(i + 1));
  stickyMemoryText({ chatKey: 'group:cap', userIds: ids, render, cap: 5 });
  assert.equal(seen.at(-1).length, 5);
  assert.deepEqual(seen.at(-1), ['1', '2', '3', '4', '5']);
  const next = stickyMemoryText({ chatKey: 'group:cap', userIds: ['99'], render, cap: 5 });
  assert.ok(next.includes('99'), '当前批次的新面孔必须优先保留');
  assert.equal(next.split(',').length, 5);
});

test('formatForPrompt：ordered 模式按给定顺序渲染并尊重 limit', () => {
  const fake = {
    members: () => [
      { userId: '2', name: 'B', impressions: [{ content: 'b' }] },
      { userId: '1', name: 'A', impressions: [{ content: 'a' }] },
      { userId: '3', name: 'C', impressions: [{ content: 'c' }] }
    ]
  };
  const text = MemoryStore.prototype.formatForPrompt.call(fake, 'group:1', {
    userIds: ['3', '1'], ordered: true
  });
  assert.deepEqual(stripHead(text).map((l) => l.match(/^- (.)/)?.[1]), ['C', 'A']);

  const limited = MemoryStore.prototype.formatForPrompt.call(fake, 'group:1', {
    userIds: ['3', '1', '2'], ordered: true, limit: 2
  });
  assert.deepEqual(stripHead(limited).map((l) => l.match(/^- (.)/)?.[1]), ['C', 'A']);
});

test('captureRealBody：system / tools 与 body 同源更新', () => {
  resetWarmState();
  const body = {
    messages: [{ role: 'system', content: 'S-new' }, { role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 't' } }]
  };
  captureRealBody({ body, api: { baseUrl: 'https://api.example.com/v1', model: 'm' }, chatKey: 'group:1' });
  const payload = buildWarmPayload();
  assert.equal(payload.system, 'S-new', 'system 必须取自同一份 body，不能停留在上一次运行');
  assert.equal(payload.tools.length, 1);
  assert.equal(payload.source, 'real');
});

test('pre-call 桶键：同形状/同端点/同档位的两个群必须分开', () => {
  resetWarmState();
  const body = { messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'hi' }] };
  const api = { baseUrl: 'https://api.example.com/v1', model: 'm' };
  const k1 = preCallBucketKey(body, api, 'group:1');
  const k2 = preCallBucketKey(body, api, 'group:2');
  const k0 = preCallBucketKey(body, api);
  assert.ok(k1 && k2 && k0);
  assert.notEqual(k1, k2, '不同群不能落进同一个预热桶');
  assert.notEqual(k1, k0, '带群标识与不带群标识也不能混用');
});

test('pre-call 桶键：档位按群记录，A 群不覆盖 B 群', () => {
  resetWarmState();
  const body = { messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'hi' }] };
  const api = { baseUrl: 'https://api.example.com/v1', model: 'm' };
  noteContextTier(4, { chatKey: 'group:1', systemPrompt: 'S' });
  noteContextTier(1, { chatKey: 'group:2', systemPrompt: 'S' });
  const k1 = preCallBucketKey(body, api, 'group:1');
  const k2 = preCallBucketKey(body, api, 'group:2');
  assert.notEqual(k1, k2);
  // A 群改档位后，B 群的键不应跟着变。
  const before = preCallBucketKey(body, api, 'group:2');
  noteContextTier(2, { chatKey: 'group:1', systemPrompt: 'S' });
  assert.equal(preCallBucketKey(body, api, 'group:2'), before);
  resetWarmState();
});
