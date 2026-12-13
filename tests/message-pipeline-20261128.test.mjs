// 2026-11-28：消息链路深审发现的回归。
//   · 入站 mid 去重必须带会话（跨群撞号会吞消息）
//   · 入库失败要撤销“已见过”标记
//   · 引用消息要校验归属当前会话
//   · CQ 字符串事件要解析成段（否则图片丢失）
//   · sendPoke 超时不能换 action 重拍
//   · call 的成功判据不能 status/retcode 二选一
//   · 提醒重试要放大去重窗口，避免重复发已成功分片
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const app = fs.readFileSync('src/app.js', 'utf8');
const orchestrator = fs.readFileSync('src/orchestrator.js', 'utf8');

const { OneBotClient, cqStringToSegments } = await import('../src/onebot.js');

test('入站去重键带 chatKey，不再只用 message_id', () => {
  // 2026-12-06：chatKey 统一由 inboundChatKey 计算（群临时会话按 private:<user>，
  // 不能因为带 group_id 就与同群普通消息混用命名空间）。
  assert.match(app, /export function inboundChatKey\(event\)/);
  assert.match(app, /const chat = inboundChatKey\(event\)/);
  assert.match(app, /\$\{chat\}:\$\{event\.message_id\}/);
});

test('入库抛错时撤销“已见过”标记，允许协议端重发', () => {
  assert.match(app, /function forgetInbound\(event\)/);
  assert.match(app, /forgetInbound\(event\);\s*throw error;/);
});

test('引用消息校验归属当前会话', () => {
  assert.match(app, /export function quoteOwnershipMismatch\(msg, kind, id, selfId = ''\)/);
  assert.match(app, /resolveReply: \(mid\) => resolveReply\(mid, kind, id\)/);
});

test('CQ 字符串事件解析成段，图片不再丢', () => {
  const segs = cqStringToSegments('你好[CQ:image,file=a.jpg][CQ:at,qq=10001]');
  assert.deepEqual(segs.map((s) => s.type), ['text', 'image', 'at']);
  assert.equal(segs[1].data.file, 'a.jpg');
  assert.equal(segs[2].data.qq, '10001');
  assert.match(app, /cqStringToSegments\(event\.message\)/);
});

test('sendPoke：超时（可能已送达）不再换 action 补拍', async () => {
  let calls = 0;
  const c = new OneBotClient({ wsUrl: 'ws://x', httpUrl: 'http://x' });
  c.call = async (action) => {
    calls += 1;
    if (calls === 1) throw new Error('OneBot group_poke 超时（15 秒未完成）：timeout');
    return { ok: true };
  };
  await assert.rejects(() => c.sendPoke('group', '1', '2'), /超时/);
  assert.equal(calls, 1, '超时后不能再调 send_poke');
});

test('sendPoke：HTTP 200 非 JSON（动作可能已生效）也不换 action 补拍', async () => {
  let calls = 0;
  const c = new OneBotClient({ wsUrl: 'ws://x', httpUrl: 'http://x' });
  c.call = async () => {
    calls += 1;
    throw new Error('OneBot group_poke 响应不是合法 JSON（HTTP 200）');
  };
  await assert.rejects(() => c.sendPoke('group', '1', '2'), /合法 JSON/);
  assert.equal(calls, 1, '响应坏了也不能再发一次拍一拍');
});

test('sendPoke：确定性拒绝时仍回退 send_poke', async () => {
  const seen = [];
  const c = new OneBotClient({ wsUrl: 'ws://x', httpUrl: 'http://x' });
  c.call = async (action) => {
    seen.push(action);
    if (action === 'group_poke') throw new Error('OneBot group_poke 失败: retcode=1404 unknown action');
    return { ok: true };
  };
  await c.sendPoke('group', '1', '2');
  assert.deepEqual(seen, ['group_poke', 'send_poke']);
});

test('call：status 与 retcode 矛盾时不能当成功', async () => {
  const orig = globalThis.fetch;
  try {
    const c = new OneBotClient({ wsUrl: 'ws://x', httpUrl: 'http://x' });
    globalThis.fetch = async () => new Response(JSON.stringify({ status: 'ok', retcode: 120 }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
    await assert.rejects(() => c.call('send_msg', {}), /retcode=120/);

    globalThis.fetch = async () => new Response(JSON.stringify({ status: 'failed', retcode: 0 }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
    await assert.rejects(() => c.call('send_msg', {}), /失败/);

    globalThis.fetch = async () => new Response(JSON.stringify({ status: 'ok', retcode: 0, data: { id: 1 } }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
    assert.deepEqual(await c.call('send_msg', {}), { id: 1 });
  } finally {
    globalThis.fetch = orig;
  }
});

test('提醒重试用更大的去重窗口，避免重发已成功分片', () => {
  assert.match(orchestrator, /dedupeWindowMs: 120000/);
});
