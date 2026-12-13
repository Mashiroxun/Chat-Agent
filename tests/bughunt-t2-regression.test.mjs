// 2026-11-27 BUGHUNT-T2（连接层）真实 bug 回归测试。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('T2-1：入站事件按“会话 + message_id”去重，且有容量上限防无界增长', () => {
  const app = fs.readFileSync('src/app.js', 'utf8');
  const from = app.indexOf('function inboundKeyOf');
  const seg = app.slice(from, app.indexOf('function ingestQueueKey', from));
  assert.match(seg, /event\.message_id == null/, '缺 mid 不去重');
  // 2026-12-06：chatKey 统一走 inboundChatKey（群临时会话按 private:<user>，
  // 避免与同群普通消息撞命名空间），不再在去重函数里直接拼 group:。
  assert.match(seg, /const chat = inboundChatKey\(event\)/, '键必须与入库用同一个 chatKey');
  assert.match(app, /export function inboundChatKey\(event\)/, 'chatKey 计算须有唯一实现');
  assert.match(seg, /return true/, '重复 mid 须返回 true');
  assert.match(seg, /SEEN_MID_MAX/, '须有容量上限');
  assert.match(seg, /SEEN_MID_WINDOW_MS/, '须有时间窗');
  // 调用点：在 ingestMessage 之前
  assert.ok(app.includes('if (isDuplicateInbound(event)) return;'), 'handleOneBotEvent 须调用去重');
});

test('T2-2：发送限流判定在去重之后（被跳过的重复消息不消耗配额）', () => {
  const s = fs.readFileSync('src/sender.js', 'utf8');
  const from = s.indexOf('const dedupeOn = options.dedupe !== false');
  const seg = s.slice(from, from + 700);
  const dedupIdx = seg.indexOf('#isDuplicate');
  const rateIdx = seg.indexOf('#checkRate');
  assert.ok(dedupIdx >= 0 && rateIdx >= 0, '两处判定都须存在');
  assert.ok(dedupIdx < rateIdx, '去重须在限流之前（否则重复消息白耗配额）');
});

test('T2-3：@/引用挂到第一片真正发出的消息，而非固定 i===0', () => {
  const s = fs.readFileSync('src/sender.js', 'utf8');
  assert.ok(s.includes('atReplyPending'), '须有 pending 标志');
  const seg = s.slice(s.indexOf('const attachAtReply'), s.indexOf('const attachAtReply') + 400);
  assert.match(seg, /attachAtReply \? options\.replyToMessageId/, '引用按 pending 挂');
  assert.match(seg, /attachAtReply \? options\.atUserId/, '@ 按 pending 挂');
  assert.ok(s.includes('if (attachAtReply) atReplyPending = false;'), '成功后才消费标记');
  assert.equal(s.includes('i === 0 ? options.atUserId'), false, '不应再固定挂第 0 片');
});
