// 2026-12-06 自激触发专项回归：
//   ① message 路径的身份过滤不能只认 event.user_id（user_id 为空串 / sender.user_id
//      才是发送者 / 私聊自己 都是协议端真实出现过的形态）；
//   ② message_sent 一律是自身回显，不再依赖 self_id 是否可用；
//   ③ 群临时会话的 chatKey 必须与 store/sender 一致（private:<user>）；
//   ④ 撤回/禁言/拍一拍通知重放要有带去重键的窗口；
//   ⑤ pokeWakeTimes 这类按群累积的表要有上限，不能随生命周期只增不减。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-self-trigger-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

const {
  normalizeSelfId,
  resolveSelfId,
  eventSenderId,
  isSelfInboundMessage,
  selfEchoDropReason,
  inboundChatKey,
  isSelfRecallEvent,
  recallNoticeKey,
  banNoticeKey,
  markNoticeSeen,
  pokeWakeDecision
} = await import('../src/app.js');
const { OneBotClient } = await import('../src/onebot.js');

after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

const SELF = '10000';

test('self_id 归一化：空/0 视为未知，避免用 0 去比 QQ 号', () => {
  assert.equal(normalizeSelfId(''), '');
  assert.equal(normalizeSelfId('0'), '');
  assert.equal(normalizeSelfId(0), '');
  assert.equal(normalizeSelfId(10000), '10000');
});

test('self_id 为 0/字符串 0 时必须回落 onebot.selfId，不能当成真身份', () => {
  assert.equal(resolveSelfId(0, SELF), SELF);
  assert.equal(resolveSelfId('0', SELF), SELF);
  assert.equal(resolveSelfId('', SELF), SELF);
  assert.equal(resolveSelfId(0, ''), '');
  // 回落成功后，message_sent 仍要走 fail-closed/自身过滤，而不是被 '0' 绕过
  assert.equal(selfEchoDropReason({
    event: { post_type: 'message_sent', message_type: 'group', group_id: 1, user_id: '', message_id: 1 },
    selfId: resolveSelfId(0, SELF)
  }), 'message_sent-self');
});

test('消息/拍一拍/禁言/入库都统一走 resolveSelfId（0 不再各写各的）', () => {
  const src = fs.readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /String\(event\.self_id/, '不能再把数字 0 转成 "0" 当身份');
  const hits = src.match(/resolveSelfId\(event\.self_id, onebot\.selfId\)/g) || [];
  assert.ok(hits.length >= 4, `message/poke/ban/ingest 都应统一，实际 ${hits.length} 处`);
});

test('message_sent 无条件丢弃（身份可用/缺失都是自身回显）', () => {
  const base = { post_type: 'message_sent', message_type: 'group', group_id: 1, user_id: SELF, message_id: 9 };
  assert.equal(selfEchoDropReason({ event: base, selfId: SELF }), 'message_sent-self');
  assert.equal(selfEchoDropReason({ event: { ...base, user_id: '' }, selfId: '' }), 'message_sent-without-self');
});

test('message 路径：user_id 为空串时 sender.user_id 仍能识别自己', () => {
  const event = {
    post_type: 'message', message_type: 'group', group_id: 1, user_id: '',
    sender: { user_id: SELF }, message_id: 10
  };
  assert.equal(selfEchoDropReason({ event, selfId: SELF }), 'sender-is-self');
});

test('ingest senderId：sender.user_id 为空串时必须回落到非空的 event.user_id', () => {
  const a = {
    post_type: 'message', message_type: 'group', group_id: 1,
    user_id: SELF, sender: { user_id: '' }, message_id: 2
  };
  assert.equal(eventSenderId(a), SELF, '空串不能把真发送者遮住');
  assert.equal(isSelfInboundMessage(a, SELF), true, 'self 消息必须被入库侧丢弃');
  const b = {
    post_type: 'message', message_type: 'group', group_id: 1,
    user_id: '', sender: { user_id: SELF }, message_id: 3
  };
  assert.equal(eventSenderId(b), SELF);
  assert.equal(isSelfInboundMessage(b, SELF), true);
  // 入库路径确实用了它（不是只加了个没人调用的纯函数）
  const src = fs.readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');
  assert.match(src, /const senderId = eventSenderId\(event\)/);
  assert.match(src, /const senderName = String\(event\.sender\?\.card \|\| event\.sender\?\.nickname \|\| senderId \|\| ''\)/);
});

test('message 路径：私聊自己（private:<selfId>）不唤醒', () => {
  const event = { post_type: 'message', message_type: 'private', user_id: SELF, message_id: 11 };
  assert.equal(inboundChatKey(event), `private:${SELF}`);
  assert.equal(selfEchoDropReason({ event, selfId: SELF }), 'self-private-chat');
});

test('message 路径：self_id 缺失时靠已留档 self 的 mid 兜底', () => {
  const event = {
    post_type: 'message', message_type: 'private', user_id: '20001',
    sender: { user_id: '20001' }, message_id: 12
  };
  assert.equal(selfEchoDropReason({ event, selfId: '', storedSelfMid: true }), 'stored-self-mid');
  // 普通群友消息（未留档、身份未知）不能误杀
  assert.equal(selfEchoDropReason({ event, selfId: '', storedSelfMid: false }), '');
});

test('test-send 这类直连 OneBot 的发送：无 mid 也能按文本指纹识别回显', async () => {
  const ok = new OneBotClient({});
  ok.sendSegments = async () => ({ message_id: 123 });
  await ok.sendText('group', '1', '测试发送');
  assert.equal(ok.recentOutboundMatch('group', '1', { text: '测试发送' }), true);
  assert.equal(ok.recentOutboundMatch('group', '1', { mid: 123 }), true);
  assert.equal(ok.recentOutboundMatch('group', '2', { text: '测试发送' }), false, '不同会话不能串用指纹');
  // 回显兜底接入丢弃判定
  assert.equal(selfEchoDropReason({
    event: { post_type: 'message', message_type: 'group', group_id: 1, user_id: '20001', sender: { user_id: '20001' }, message_id: 77, message: [{ type: 'text', data: { text: '测试发送' } }] },
    selfId: '',
    recentOutbound: true
  }), 'recent-outbound');

  const deterministic = new OneBotClient({});
  deterministic.sendSegments = async () => { throw new Error('OneBot send_group_msg 失败: retcode=100'); };
  await assert.rejects(deterministic.sendText('group', '1', '没发出去'));
  assert.equal(deterministic.recentOutboundMatch('group', '1', { text: '没发出去' }), false, '确定性失败必须撤销登记');

  const uncertain = new OneBotClient({});
  uncertain.sendSegments = async () => { throw new Error('OneBot send_group_msg 超时（90 秒未完成）：timeout'); };
  await assert.rejects(uncertain.sendText('group', '1', '可能已发出'));
  assert.equal(uncertain.recentOutboundMatch('group', '1', { text: '可能已发出' }), true, '结果不确定时保留指纹，避免重试重复发送');
});

test('群临时会话 key 是 private:<user>，不因带 group_id 变成 group', () => {
  const temp = {
    post_type: 'message', message_type: 'private', sub_type: 'group',
    group_id: 456, user_id: '20002', sender: { user_id: '20002' }, message_id: 13
  };
  assert.equal(inboundChatKey(temp), 'private:20002');
  // user_id 为空串时不能生成非法 key private:（要回落到 sender.user_id）
  assert.equal(inboundChatKey({ ...temp, user_id: '' }), 'private:20002');
  const group = { ...temp, message_type: 'group', sender: { user_id: '20002' } };
  assert.equal(inboundChatKey(group), 'group:456');
});

test('message_sent 私聊用 target_id 对齐 sender 的留档会话', () => {
  const ev = { post_type: 'message_sent', message_type: 'private', user_id: SELF, target_id: '20003', message_id: 14 };
  assert.equal(inboundChatKey(ev), 'private:20003');
});

test('自己撤回自己的消息不触发 onRecall（反撤回插件不能贴回原文）', () => {
  assert.equal(isSelfRecallEvent({ user_id: SELF, message_id: 1 }, SELF), true);
  assert.equal(isSelfRecallEvent({ operator_id: SELF, user_id: '20001', message_id: 1 }, SELF), true);
  // 管理员撤回 bot 的消息：user_id/operator_id 是管理员，不能当成自身撤回
  assert.equal(isSelfRecallEvent({ user_id: '20001', message_id: 1 }, SELF), false);
  assert.equal(isSelfRecallEvent({ user_id: SELF, message_id: 1 }, ''), false, '身份未知时不能用 0/空误判');
});

test('撤回/禁言去重键包含会话、消息/动作与时间', () => {
  const recall = { notice_type: 'group_recall', group_id: 1, message_id: 88 };
  assert.equal(recallNoticeKey(recall), 'group:1|88');
  assert.equal(recallNoticeKey({ ...recall, message_id: 89 }), 'group:1|89');
  const ban = { group_id: 1, user_id: SELF, sub_type: 'ban', time: 100 };
  assert.equal(banNoticeKey(ban), `group:1|${SELF}|ban|100`);
  assert.notEqual(banNoticeKey(ban), banNoticeKey({ ...ban, sub_type: 'lift_ban' }));
});

test('markNoticeSeen：窗口内重放判重、过期可重入，清理尊重每个条目自己的窗口', () => {
  const m = new Map();
  const t0 = 1_800_000_000_000;
  assert.equal(markNoticeSeen(m, 'a', 1000, 3, t0), false);
  assert.equal(markNoticeSeen(m, 'a', 1000, 3, t0 + 500), true);
  assert.equal(markNoticeSeen(m, 'a', 1000, 3, t0 + 1001), false);
  // a 的窗口是 120s；b 用 10s 窗口触发清理时不能把 a 提前删掉
  assert.equal(markNoticeSeen(m, 'long', 120000, 3, t0), false);
  assert.equal(markNoticeSeen(m, 'b', 10000, 3, t0 + 30000), false);
  assert.equal(markNoticeSeen(m, 'long', 120000, 3, t0 + 30001), true);
});

test('pokeWakeTimes 超过上限会清掉空闲群，不再永久只增', () => {
  const times = new Map();
  const t0 = 1_800_000_000_000;
  for (let i = 0; i < 2001; i += 1) {
    pokeWakeDecision({ pokeSelf: true, evSelfId: SELF, operatorId: '20001', chatKey: `group:${i}`, now: t0, wakeTimes: times });
  }
  assert.ok(times.size <= 2001, `Map 不应超过上限，实际 ${times.size}`);
  pokeWakeDecision({ pokeSelf: true, evSelfId: SELF, operatorId: '20001', chatKey: 'group:new', now: t0 + 61000, wakeTimes: times });
  assert.ok(times.size <= 2000, `空闲群应被清理，实际 ${times.size}`);
  assert.equal(times.has('group:new'), true);
});
