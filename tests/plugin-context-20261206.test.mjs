// 2026-12-06 回归：第三方插件 hook/tool 上下文的最小权限门面。
//
// 旧实现把 onebot/store/sender 原始对象直接交给第三方插件：一个 permissions
// 为空、源码里没有任何危险 import 的 onMessage hook 就能跨群发消息。
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { sanitizeHookContext, sanitizeToolContext } = await import('../src/plugin-context.js');
const { executeTool } = await import('../src/tools.js');

function makeHost() {
  const calls = [];
  const sender = {
    sendTextBatch: async (chatKey, messages) => { calls.push(['text', chatKey, messages]); return { sent: [], failed: [] }; },
    sendImage: async (chatKey, img) => { calls.push(['image', chatKey, img]); return {}; },
    sendSegments: async (chatKey, segs) => { calls.push(['segments', chatKey, segs]); return {}; },
    poke: async (chatKey, target) => { calls.push(['poke', chatKey, target]); return {}; },
  };
  const store = {
    recent: (chatKey, opts) => { calls.push(['recent', chatKey, opts]); return [{ id: 1 }]; },
    findByMid: (chatKey, mid) => { calls.push(['findByMid', chatKey, mid]); return { id: mid }; },
    listChats: () => ['group:other'],
  };
  const memory = {
    query: (chatKey) => { calls.push(['query', chatKey]); return []; },
    append: (chatKey, category, content) => { calls.push(['append', chatKey, category, content]); return {}; },
    listChats: () => ['group:other'],
  };
  return { calls, sender, store, memory, onebot: { call: async () => ({}) } };
}

test('hook ctx：原始 onebot/store/memory/sender 被移除，sendSegments 只能发当前会话', () => {
  const host = makeHost();
  const ctx = {
    chatKey: 'group:1',
    onebot: host.onebot,
    sender: host.sender,
    store: host.store,
    memory: host.memory,
    send: async () => 'ok',
    sendSegments: async (kind, id, segs) => host.sender.sendSegments(`${kind}:${id}`, segs),
  };
  const safe = sanitizeHookContext(ctx);
  assert.equal(safe.onebot, undefined, '原始 onebot 必须移除');
  assert.equal(typeof safe.sender.sendTextBatch, 'function', 'sender 降级为当前会话门面');
  assert.equal(typeof safe.store.recent, 'function', 'store 降级为当前会话门面');
  assert.equal(typeof safe.memory.query, 'function', 'memory 降级为当前会话门面');
  assert.equal(typeof safe.send, 'function');
  assert.throws(() => safe.sendSegments('group', '2', []), /当前会话/);
  assert.doesNotThrow(() => safe.sendSegments('group', '1', []));
  assert.throws(() => safe.store.recent('group:2'), /当前会话/);
  assert.doesNotThrow(() => safe.store.recent('group:1'));
  assert.throws(() => safe.sender.sendTextBatch('group:2', ['x']), /当前会话/);
  assert.doesNotThrow(() => safe.sender.sendTextBatch('group:1', ['x']));
});

test('hook ctx：fullHostAccess 保持原对象', () => {
  const ctx = { chatKey: 'group:1', onebot: { call() {} }, store: {} };
  assert.equal(sanitizeHookContext(ctx, { fullHostAccess: true }), ctx);
});

test('tool ctx：sender/store/memory 钉在当前会话，onebot 移除', async () => {
  const host = makeHost();
  const ctx = {
    chatKey: 'group:1',
    onebot: host.onebot,
    sender: host.sender,
    store: host.store,
    memory: host.memory,
    reminders: {},
    videoReader: {},
  };
  const safe = sanitizeToolContext(ctx);
  assert.equal(safe.onebot, undefined);
  assert.equal(safe.reminders, undefined);
  assert.equal(safe.videoReader, undefined);

  // 当前会话可用
  await safe.sender.sendTextBatch('group:1', ['hi']);
  assert.deepEqual(host.calls.at(-1), ['text', 'group:1', ['hi']]);
  // 别的会话被拒绝
  assert.throws(() => safe.sender.sendTextBatch('group:2', ['hi']), /当前会话/);

  assert.deepEqual(safe.store.recent('group:1', { limit: 1 }), [{ id: 1 }]);
  assert.throws(() => safe.store.recent('group:2'), /当前会话/);
  assert.equal(safe.store.listChats, undefined);

  safe.memory.append('group:1', 'memberImpression', 'x');
  assert.deepEqual(host.calls.at(-1), ['append', 'group:1', 'memberImpression', 'x']);
  assert.throws(() => safe.memory.query('group:2'), /当前会话/);
  assert.equal(safe.memory.listChats, undefined);
});

test('executeTool：第三方工具拿不到 onebot，内置工具保持原 ctx', async () => {
  const host = makeHost();
  const ctx = { chatKey: 'group:1', onebot: host.onebot, sender: host.sender, store: host.store, memory: host.memory };
  let got = null;
  const pluginDef = {
    id: 'third__probe',
    skillId: 'third',
    fullHostAccess: false,
    async execute(c) { got = c; return { content: 'ok' }; },
  };
  await executeTool([pluginDef], ctx, 'third__probe', '{}');
  assert.equal(got.onebot, undefined, '第三方工具不能拿到原始 onebot');
  assert.equal(typeof got.sender.sendTextBatch, 'function');

  let builtinGot = null;
  const builtinDef = {
    id: 'builtin_probe',
    async execute(c) { builtinGot = c; return { content: 'ok' }; },
  };
  await executeTool([builtinDef], ctx, 'builtin_probe', '{}');
  assert.equal(builtinGot.onebot, host.onebot, '内置工具保持原始 ctx');
});
