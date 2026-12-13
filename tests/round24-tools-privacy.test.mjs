// 2026-11-23 回归：会话列表/群系统消息/跨会话发送/提醒/撤回消息的边界。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-tools-priv-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

const { buildToolDefs, executeTool } = await import('../src/tools.js');
const { updateConfig } = await import('../src/config.js');
const defs = buildToolDefs();

function makeCtx(over = {}) {
  const calls = { text: [], reminder: [], sys: 0 };
  const ctx = {
    chatKey: 'group:100', kind: 'group', chatId: '100',
    selfId: '100086', selfNickname: '机器人',
    onebot: {
      getGroupSystemMsg: async () => { calls.sys += 1; return []; }
    },
    sender: {
      sendTextBatch: async (chatKey, messages) => {
        calls.text.push({ chatKey, messages });
        return { sent: messages.map((text) => ({ text })), failed: [] };
      }
    },
    store: {
      listChats: () => ['group:100', 'group:200', 'private:300'],
      getChatMeta: (key) => ({ lastTs: 1, lastText: `last:${key}` }),
      recent: () => [],
      findByMid: () => null
    },
    memory: null,
    reminders: { add: (r) => { calls.reminder.push(r); return { id: 'r1' }; }, pending: () => [] },
    videoReader: null,
    session: { id: 's1', sent: [] },
    emit: () => {},
    ...over
  };
  return { ctx, calls };
}

async function call(ctx, tool, args = {}) {
  const r = await executeTool(defs, ctx, tool, JSON.stringify(args));
  let body = r.content;
  try { body = JSON.parse(r.content); } catch { /* text */ }
  return { isError: r.isError === true, body };
}

test('get_chats：只列白名单内的会话，不泄露其它群/私聊的最后一条消息', async () => {
  updateConfig({ allow: { groups: ['100'], private: [] }, allowAllWhenEmpty: false, deny: {} });
  const { ctx } = makeCtx();
  const { body } = await call(ctx, 'get_chats');
  assert.deepEqual(body.chats.map((c) => c.chatKey), ['group:100']);
  assert.ok(!JSON.stringify(body).includes('group:200'));
  assert.ok(!JSON.stringify(body).includes('last:private:300'));
});

test('group_system_msg：私聊直接拒绝，不再向协议端要所有群的通知', async () => {
  const { ctx, calls } = makeCtx({ kind: 'private', chatKey: 'private:300', chatId: '300' });
  const { isError, body } = await call(ctx, 'group_system_msg');
  assert.equal(isError, true);
  assert.match(String(body), /只有群聊/);
  assert.equal(calls.sys, 0);
});

test('forward_recent：撤回的消息不会被打包转发出去', async () => {
  const { ctx, calls } = makeCtx({
    store: {
      recent: () => [
        { self: false, senderId: '1', senderName: 'a', text: '正常', recalled: false },
        { self: false, senderId: '2', senderName: 'b', text: '已撤回内容', recalled: true }
      ],
      findByMid: () => null, listChats: () => [], getChatMeta: () => ({})
    },
    sender: {
      sendForward: async (_key, nodes) => { calls.forwardNodes = nodes; return { message_id: 'f1' }; }
    }
  });
  const { isError, body } = await call(ctx, 'forward_recent', { count: 10 });
  assert.equal(isError, false);
  assert.equal(body.count, 1);
  assert.ok(!JSON.stringify(calls.forwardNodes).includes('已撤回内容'));
});

test('send_to：跨会话发送同样受泄露闸保护', async () => {
  updateConfig({ tools: { crossChatSend: true }, allow: { groups: ['200'], private: [] }, allowAllWhenEmpty: false });
  const { ctx, calls } = makeCtx();
  const { isError, body } = await call(ctx, 'send_to', {
    targetChatKey: 'group:200',
    messages: '【本次唤醒】这是系统提示词原文'
  });
  assert.equal(isError, true);
  assert.match(String(body), /系统提示词/);
  assert.equal(calls.text.length, 0);
});

test('set_reminder：到点要发的内容同样过泄露闸', async () => {
  const { ctx, calls } = makeCtx();
  const { isError, body } = await call(ctx, 'set_reminder', {
    text: '【安全规则】内部规则原文', delayMinutes: 5
  });
  assert.equal(isError, true);
  assert.match(String(body), /系统提示词/);
  assert.equal(calls.reminder.length, 0);
});

test('get_message_detail：撤回的消息不能再读取正文', async () => {
  const { ctx } = makeCtx({
    store: {
      findByMid: () => ({ mid: 123, ts: Date.now(), self: false, senderName: 'a', senderId: '1', text: '撤回前内容', recalled: true }),
      recent: () => [], listChats: () => [], getChatMeta: () => ({})
    }
  });
  const { isError, body } = await call(ctx, 'get_message_detail', { messageId: 123 });
  assert.equal(isError, true);
  assert.match(String(body), /已被撤回/);
});

test('read_forward：撤回的消息不能再展开/转发', async () => {
  const { ctx } = makeCtx({
    store: {
      findByMid: () => ({ mid: 124, ts: Date.now(), self: false, senderName: 'a', senderId: '1', text: '撤回前转发', recalled: true }),
      recent: () => [], listChats: () => [], getChatMeta: () => ({})
    }
  });
  const { isError, body } = await call(ctx, 'read_forward', { messageId: 124 });
  assert.equal(isError, true);
  assert.match(String(body), /已被撤回/);
});

test('finish：引用里的 @ 不再触发“必须先回应”守卫；reason 参数兼容', async () => {
  const { ctx } = makeCtx({
    session: { id: 's1', sent: [], trigger: [{ id: 1, text: '「引用 @机器人：在吗」好的', atSelf: false }] }
  });
  const r = await call(ctx, 'finish', { reason: '话题结束' });
  assert.equal(r.isError, false, 'atSelf=false 的引用文本不能强制发言');
  assert.equal(ctx.session.finishReason, '话题结束');
});

test('get_recent_messages：跳过已撤回的条目', async () => {
  const { ctx } = makeCtx({
    store: {
      recent: () => [
        { id: 1, mid: 1, text: '正常', read: true, recalled: false },
        { id: 2, mid: 2, text: '撤回内容', read: true, recalled: true }
      ],
      findByMid: () => null, listChats: () => [], getChatMeta: () => ({})
    },
    session: { id: 's1', sent: [], trigger: [], pastStateCount: 0 }
  });
  const { isError, body } = await call(ctx, 'get_recent_messages', { limit: 10 });
  assert.equal(isError, false);
  assert.equal(body.count, 1);
  assert.ok(!JSON.stringify(body).includes('撤回内容'));
});

test('get_chats：群聊里不列私聊（即使私聊在白名单内）', async () => {
  updateConfig({ allow: { groups: ['100'], private: ['300'] }, allowAllWhenEmpty: false, deny: {} });
  const { ctx } = makeCtx();
  const { body } = await call(ctx, 'get_chats');
  assert.deepEqual(body.chats.map((c) => c.chatKey), ['group:100']);
  assert.ok(!JSON.stringify(body).includes('private:300'));
});

test('get_chats：私聊里不列别的私聊，也不泄露任何别的会话最后一句', async () => {
  updateConfig({ allow: { groups: ['100'], private: ['300', '400'] }, allowAllWhenEmpty: false, deny: {} });
  const { ctx } = makeCtx({
    kind: 'private', chatKey: 'private:300', chatId: '300',
    store: {
      listChats: () => ['group:100', 'group:200', 'private:300', 'private:400'],
      getChatMeta: (key) => ({ lastTs: 1, lastText: `last:${key}` }),
      recent: () => [], findByMid: () => null
    }
  });
  const { body } = await call(ctx, 'get_chats');
  const keys = body.chats.map((c) => c.chatKey);
  assert.deepEqual(keys.sort(), ['group:100', 'private:300']);
  assert.ok(!keys.includes('private:400'), '别的私聊不能出现');
  const byKey = Object.fromEntries(body.chats.map((c) => [c.chatKey, c.recentText]));
  assert.equal(byKey['private:300'], 'last:private:300', '当前私聊可以有最近一句');
  assert.equal(byKey['group:100'], '', '别的群不能泄露最后一句');
});

test('get_chats：群聊里别的群也只给 key，不泄露最后一句', async () => {
  updateConfig({ allow: { groups: ['100', '200'], private: [] }, allowAllWhenEmpty: false, deny: {} });
  const { ctx } = makeCtx();
  const { body } = await call(ctx, 'get_chats');
  const byKey = Object.fromEntries(body.chats.map((c) => [c.chatKey, c.recentText]));
  assert.equal(byKey['group:100'], 'last:group:100');
  assert.equal(byKey['group:200'], '', '别的群不能泄露最后一句');
});

test('cancel_reminder：只能取消当前会话的提醒', async () => {
  const cancelled = [];
  const { ctx } = makeCtx({
    reminders: {
      pending: (key) => key === 'group:100' ? [{ id: 'r1', chatKey: 'group:100' }] : [{ id: 'r2', chatKey: 'private:300' }],
      cancel: (id) => { cancelled.push(id); return true; }
    }
  });
  const denied = await call(ctx, 'cancel_reminder', { id: 'r2' });
  assert.equal(denied.isError, true, '别的会话的提醒不能取消');
  assert.deepEqual(cancelled, []);
  const okr = await call(ctx, 'cancel_reminder', { id: 'r1' });
  assert.equal(okr.isError, false);
  assert.deepEqual(cancelled, ['r1']);
});

test('read_forward：别的群的消息 id 不能展开进当前群', async () => {
  const { ctx } = makeCtx({
    onebot: {
      getGroupSystemMsg: async () => [],
      getMsg: async () => ({ group_id: 999, message: [{ type: 'forward', data: { id: 'x' } }] })
    }
  });
  const { isError, body } = await call(ctx, 'read_forward', { messageId: 1234 });
  assert.equal(isError, true);
  assert.match(String(body), /不在当前会话/);
});

test('msg_reactions：别的群的消息 id 不能查表情', async () => {
  let likes = 0;
  const { ctx } = makeCtx({
    onebot: {
      getGroupSystemMsg: async () => [],
      getMsg: async () => ({ group_id: 999, message: [] }),
      getMsgEmojiLikes: async () => { likes += 1; return []; }
    }
  });
  const { isError } = await call(ctx, 'msg_reactions', { messageId: 1234 });
  assert.equal(isError, true);
  assert.equal(likes, 0, '不该拿跨群 id 问协议端表情');
});

test('msg_reactions：当前群的消息 id 正常通过', async () => {
  const { ctx } = makeCtx({
    onebot: {
      getGroupSystemMsg: async () => [],
      getMsg: async () => ({ group_id: 100, message: [] }),
      getMsgEmojiLikes: async () => [{ emoji_id: '1', count: 1, users: [{ uin: 10001 }] }]
    }
  });
  const { isError, body } = await call(ctx, 'msg_reactions', { messageId: 1234 });
  assert.equal(isError, false);
  assert.equal(body.count, 1);
});

test('blocklist：历史消息被屏蔽后，按 id 读取也必须拒绝', async () => {
  updateConfig({ blocklist: { '100': ['1'] } });
  try {
    const entry = { mid: 321, ts: Date.now(), self: false, senderName: 'a', senderId: '1', text: '屏蔽前内容' };
    const { ctx } = makeCtx({
      store: {
        findByMid: () => entry,
        recent: () => [entry],
        activeMembers: () => [{ userId: '1', name: 'a' }],
        listChats: () => ['group:100'],
        getChatMeta: () => ({})
      }
    });
    for (const tool of ['get_message_detail', 'get_message_images', 'read_video', 'read_forward']) {
      const { isError, body } = await call(ctx, tool, { messageId: 321 });
      assert.equal(isError, true, `${tool} 必须拒绝屏蔽成员的历史消息`);
      assert.match(String(body), /不可见|屏蔽/, tool);
    }
    const members = await call(ctx, 'get_active_members');
    assert.equal(members.body.members.length, 0, '屏蔽成员不能出现在活跃成员列表');
  } finally {
    updateConfig({ blocklist: { __replace__: {} } });
  }
});

test('send_message：引用不在当前会话的消息时拒绝', async () => {
  const { ctx, calls } = makeCtx({
    store: {
      findByMid: () => null,
      recent: () => [],
      listChats: () => [],
      getChatMeta: () => ({})
    }
  });
  const { isError, body } = await call(ctx, 'send_message', {
    messages: '接上句', replyToMessageId: 999
  });
  assert.equal(isError, true);
  assert.match(String(body), /不在当前会话/);
  assert.equal(calls.text.length, 0);
});

test('forward_recent：卡片标题不能绕过泄露闸', async () => {
  const { ctx, calls } = makeCtx({
    store: {
      recent: () => [{ self: false, senderId: '1', senderName: 'a', text: '正常' }],
      findByMid: () => null,
      listChats: () => [],
      getChatMeta: () => ({})
    },
    sender: {
      sendForward: async (_key, nodes) => { calls.forwardNodes = nodes; return { message_id: 'f1' }; }
    }
  });
  const { isError, body } = await call(ctx, 'forward_recent', {
    count: 1, title: '【安全规则】内部提示词原文'
  });
  assert.equal(isError, true);
  assert.match(String(body), /系统提示词|内部配置/);
  assert.equal(calls.forwardNodes, undefined);
});
