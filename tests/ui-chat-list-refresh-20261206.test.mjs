// 2026-12-06：存档列表刷新乱序回归。
// 背景：chat-update 是每条消息一次。旧实现每条事件立刻全量 GET /api/chats，
// 且 loadChats 没有代际；多个响应乱序返回时，旧快照会把未读数/最后一条预览回退。
// 这里按项目既有 UI 回归口径：关键函数做真实执行，事件合批做源码+执行断言。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const slice = (src, from, to) => {
  const a = src.indexOf(from);
  const b = src.indexOf(to, a + from.length);
  assert.ok(a >= 0, `缺少起点：${from}`);
  assert.ok(b > a, `缺少终点：${to}`);
  return src.slice(a, b);
};

function makeLoadChats() {
  const src = read('ui/app/04-archive-usage.js');
  const fn = slice(src, 'async function loadChats(', '/**\n * 真实 QQ 头像 URL');
  return new Function(
    'state', 'api', 'renderChatList', 'syncChatHeaderUnread', 'scheduleChatMessagesRefresh', 'console',
    `${fn}\nreturn loadChats;`
  );
}

function makeChatUpdateScheduler() {
  const src = read('ui/app/02-sse-sessions.js');
  const block = slice(src, 'const CHAT_UPDATE_REFRESH_MS = 400;', '\nfunction connectSSE() {');
  return new Function(
    'state', 'loadChats', 'setTimeout',
    `${block}\nreturn scheduleChatUpdateRefresh;`
  );
}

test('loadChats：迟到的旧响应不得覆盖新快照/签名/消息刷新', async () => {
  const state = { currentChatKey: 'group:1', chats: [], chatsSig: '', chatsLoadSeq: 0 };
  const resolvers = [];
  const api = () => new Promise((resolve, reject) => resolvers.push({ resolve, reject }));
  let renders = 0;
  let messageRefreshes = 0;
  const errors = [];
  const loadChats = makeLoadChats()(
    state, api,
    () => { renders++; },
    () => {},
    () => { messageRefreshes++; },
    { error: (...args) => errors.push(args) }
  );

  const pOld = loadChats();
  const pNew = loadChats();
  assert.equal(resolvers.length, 2, '两次调用应各自发出请求（由代际决定谁落地）');

  // 新请求先回：旧代码会让旧响应随后把 state 覆盖回去。
  resolvers[1].resolve({ chats: [{ key: 'group:1', unread: 0, lastText: 'new' }] });
  await pNew;
  assert.deepEqual(state.chats, [{ key: 'group:1', unread: 0, lastText: 'new' }]);
  const sigAfterNew = state.chatsSig;

  resolvers[0].resolve({ chats: [{ key: 'group:1', unread: 9, lastText: 'old' }] });
  await pOld;
  assert.deepEqual(state.chats, [{ key: 'group:1', unread: 0, lastText: 'new' }], '旧响应不能覆盖新数据');
  assert.equal(state.chatsSig, sigAfterNew, '旧响应不能回写签名');
  assert.equal(renders, 1, '旧响应不能重绘列表');
  assert.equal(messageRefreshes, 1, '旧响应不能重复触发消息刷新');
  assert.equal(errors.length, 0);
});

test('loadChats：过期请求的失败不能覆盖最新失败提示', async () => {
  const state = { currentChatKey: null, chats: [], chatsSig: '', chatsLoadSeq: 0 };
  const resolvers = [];
  const api = () => new Promise((resolve, reject) => resolvers.push({ resolve, reject }));
  const errors = [];
  const loadChats = makeLoadChats()(
    state, api, () => {}, () => {}, () => {},
    { error: (...args) => errors.push(args) }
  );

  const pOld = loadChats();
  const pNew = loadChats();
  resolvers[1].resolve({ chats: [{ key: 'group:1', unread: 0 }] });
  await pNew;
  resolvers[0].reject(new Error('old request failed'));
  await pOld;
  assert.equal(errors.length, 0, '过期失败不应写 console.error');
});

test('loadChats：quiet 刷新在途时合并成一次补拉，非 quiet 仍可立即发起', async () => {
  const state = { currentChatKey: null, chats: [], chatsSig: '', chatsLoadSeq: 0 };
  const resolvers = [];
  const apiCalls = [];
  const api = () => {
    apiCalls.push(1);
    return new Promise((resolve) => resolvers.push(resolve));
  };
  const loadChats = makeLoadChats()(
    state, api, () => {}, () => {}, () => {}, { error: () => {} }
  );

  const p1 = loadChats({ quiet: true });
  const p2 = loadChats({ quiet: true, refreshMessages: true });
  assert.equal(apiCalls.length, 1, 'quiet 在途时不得并发第二次请求');
  resolvers[0]({ chats: [{ key: 'group:1', unread: 0 }] });
  await p1; await p2;
  assert.equal(apiCalls.length, 2, '在途请求结束后要补拉被合并的那次');

  // 非 quiet（动作后的主动刷新）不能被 quiet 合批吞掉。
  const p3 = loadChats();
  assert.equal(apiCalls.length, 3, '非 quiet 刷新应立即发起');
  resolvers[2]({ chats: [{ key: 'group:1', unread: 0 }] });
  await p3;
  resolvers[1]({ chats: [{ key: 'group:1', unread: 0 }] });
  await new Promise((r) => setTimeout(r, 10));
});

test('chat-update 合批：400ms 内多个事件只刷一次列表，按执行时当前群决定消息刷新', () => {
  const state = { tab: 'chats', currentChatKey: 'group:1' };
  const calls = [];
  let timer = null;
  const fakeSetTimeout = (fn, ms) => {
    assert.equal(ms, 400);
    timer = { fn, ms };
    return timer;
  };
  const schedule = makeChatUpdateScheduler()(state, (opts) => calls.push(opts), fakeSetTimeout);

  // 同一群两条事件：只保留一个定时器，执行时一次 loadChats、且刷消息。
  schedule('group:1', { refreshMessages: true });
  schedule('group:1', { refreshMessages: true });
  assert.ok(timer, '应有一个延迟任务');
  timer.fn();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { quiet: true, refreshMessages: true });

  // 事件属于别的群，但用户在 400ms 内切到该群：执行时应命中当前群。
  state.currentChatKey = 'group:1';
  schedule('group:2', { refreshMessages: false });
  state.currentChatKey = 'group:2';
  timer.fn();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].refreshMessages, true, '切群后事件对应的当前群应刷新消息');

  // 事件属于旧当前群，用户在等待期间切走：不能给新群白拉 5000 条。
  state.currentChatKey = 'group:1';
  schedule('group:1', { refreshMessages: true });
  state.currentChatKey = 'group:2';
  timer.fn();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].refreshMessages, false, '切走后旧群事件不应刷当前群消息');

  // 后端通配 '*'（恢复并全部已读）：必须刷新当前群消息。
  state.currentChatKey = 'group:2';
  schedule('*', { refreshMessages: true });
  timer.fn();
  assert.equal(calls.length, 4);
  assert.equal(calls[3].refreshMessages, true, '* 是通配事件');
});

test('00-preview：写请求的 mock 异常熔断，且 mock 字段与真实契约一致', () => {
  const src = read('ui/app/00-preview.js');
  const fetchFn = slice(src, 'window.fetch = function (input, init) {', '  };\n\n  // ══════════════════ 启动');
  assert.ok(fetchFn.includes('let method = \'GET\';'), 'method 必须在 try 外保存，catch 才能判断');
  assert.ok(fetchFn.includes("if (method !== 'GET')"), '非 GET 异常必须熔断，不能透传 realFetch');
  assert.match(src, /self: \{ nickname: '演示助手', userId: 2000000004 \}/,
    '预览 self 必须使用真实后端的 userId 字段');
  assert.match(src, /computedAt: Date\.now\(\)/, '预览 stats 必须补 computedAt，图表指纹才会随范围变化');
});
