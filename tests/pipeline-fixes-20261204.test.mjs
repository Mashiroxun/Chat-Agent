// 2026-12-04 消息链路四处回归：
//   ① 撤回 / 屏蔽消息仍进【本次唤醒】与档位判定
//   ② HTTP 200 非 JSON 被当成发送成功
//   ③ 私聊引用机器人自己的消息被判成"别的会话"
//   ④ 图片/表情/拍一拍等失败仍消耗发送配额
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-pipeline-'));
process.env.QQ_AGENT_DATA_DIR = tmp;

const { buildTriggerBlock, filterVisibleTriggerEntries } = await import('../src/prompt.js');
const { OneBotClient } = await import('../src/onebot.js');
const { quoteOwnershipMismatch } = await import('../src/app.js');
const { SendQueue } = await import('../src/sender.js');
const { updateConfig } = await import('../src/config.js');

const CTX = { chatKey: 'group:100', atMe: true, selfNickname: '小鲸鱼', selfId: '999' };

test('撤回消息既不进【本次唤醒】正文，也不进宿主判定那行', () => {
  const entries = [
    { id: 1, senderId: '123', senderName: 'B', text: '刚撤回的秘密内容', recalled: true, atSelf: true }
  ];
  const out = buildTriggerBlock(entries, CTX);
  assert.equal(out.includes('刚撤回的秘密内容'), false, '撤回内容绝不能进提示词');
  assert.equal(filterVisibleTriggerEntries(entries, { chatKey: CTX.chatKey }).length, 0);
});

test('被本群屏蔽的用户：正文与 @ 判定都不能再触发', () => {
  updateConfig({ blocklist: { '100': ['999'] }, allowAllWhenEmpty: true });
  const entries = [
    { id: 2, senderId: '999', senderName: '被屏蔽的人', text: '被屏蔽的 @ 内容', atSelf: true }
  ];
  const visible = filterVisibleTriggerEntries(entries, { chatKey: 'group:100' });
  assert.equal(visible.length, 0);
  const out = buildTriggerBlock(entries, CTX);
  assert.equal(out.includes('被屏蔽的 @ 内容'), false);
});

test('HTTP 200 非 JSON / 无 OneBot 信封都不能当发送成功', async () => {
  const c = new OneBotClient({ wsUrl: 'ws://x', httpUrl: 'http://x' });
  const orig = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    await assert.rejects(() => c.call('send_group_msg', { group_id: 1 }), /不是合法 JSON/);

    globalThis.fetch = async () => new Response('{}', { status: 200 });
    await assert.rejects(() => c.call('send_group_msg', { group_id: 1 }), /缺少 status\/retcode/);

    globalThis.fetch = async () => new Response(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 7 } }), { status: 200 });
    assert.deepEqual(await c.call('send_group_msg', { group_id: 1 }), { message_id: 7 });
  } finally {
    globalThis.fetch = orig;
  }
});

test('私聊引用机器人自己的消息：属于本会话，不再被丢掉', () => {
  assert.equal(quoteOwnershipMismatch({ user_id: '999' }, 'private', '123', '999'), false);
  assert.equal(quoteOwnershipMismatch({ user_id: '123' }, 'private', '123', '999'), false);
  assert.equal(quoteOwnershipMismatch({ user_id: '456' }, 'private', '123', '999'), true);
  // 群消息的归属判据不受影响
  assert.equal(quoteOwnershipMismatch({ group_id: '1' }, 'group', '1'), false);
  assert.equal(quoteOwnershipMismatch({ group_id: '2' }, 'group', '1'), true);
});

test('失败的拍一拍要退回配额，后续文字仍能发出去', async () => {
  updateConfig(() => ({
    allowAllWhenEmpty: true,
    allow: { groups: ['100'], private: [] },
    send: { minGapMs: 0, maxGapMs: 0, byLengthMs: 0, maxPerMinute: 2, maxPerHour: 1000, hardSplitAt: 4000, dedupeWindowMs: 0 },
    skills: {},
    extensions: { hotReload: false }
  }));
  const sent = [];
  const q = new SendQueue({
    onebot: {
      async sendPoke() { throw new Error('poke rejected'); },
      async sendText(kind, id, text) { sent.push(text); return { message_id: sent.length }; }
    },
    store: { appendSelf() {} }
  });
  await assert.rejects(() => q.poke('group:100', '123'), /poke rejected/);
  await assert.rejects(() => q.poke('group:100', '123'), /poke rejected/);
  await q.sendTextBatch('group:100', ['正常文字']);
  assert.deepEqual(sent, ['正常文字'], '两次失败不能把分钟配额吃光');
});
