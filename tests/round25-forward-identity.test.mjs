// 2026-11-23 回归：合并转发不再覆盖外层正文；重连清掉旧账号身份。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-round25-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

const { mergeForwardText } = await import('../src/app.js');
const { buildPastState } = await import('../src/prompt.js');
const { OneBotClient } = await import('../src/onebot.js');

test('mergeForwardText：外层"看这个/@机器人"不会被转发内容覆盖', () => {
  const expanded = '[合并转发 共2条]\n张三：一\n李四：二';
  assert.equal(mergeForwardText('看这个 [合并转发聊天记录]', expanded), `看这个 ${expanded}`);
  assert.equal(mergeForwardText('@机器人 帮我总结', expanded), `@机器人 帮我总结\n${expanded}`);
  assert.equal(mergeForwardText('', expanded), expanded);
  assert.equal(mergeForwardText('[合并转发聊天记录]', expanded), expanded, '整条就是转发时直接替换');
});

test('2026-11-25：转发内容含 $ 特殊序列时按字面量插入（不被替换模式展开）', () => {
  for (const seq of ['$&', "$'", '$`', '$$']) {
    const expanded = `借款 ${seq} 已还`;
    assert.equal(mergeForwardText('看这个 [合并转发聊天记录]', expanded), `看这个 ${expanded}`,
      `转发内容含 ${seq} 时必须原样保留`);
  }
});

test('OneBotClient.reconnect：清掉 selfInfo，切号后不会继续用旧身份', async () => {
  const client = new OneBotClient({ wsUrl: 'ws://127.0.0.1:1', httpUrl: 'http://127.0.0.1:1' });
  client.selfInfo = { user_id: '111', nickname: '旧号' };
  await client.reconnect();
  assert.equal(client.selfInfo, null);
  client.close();
});

test('buildPastState：运行期间新到、尚未读的消息不算“过去”，避免下一轮重复回复', () => {
  const store = {
    recent: () => [
      { id: 1, mid: 1, ts: Date.now() - 3000, senderId: '1', senderName: 'A', text: '旧消息', read: true, self: false, media: [] },
      { id: 2, mid: 2, ts: Date.now() - 1000, senderId: '2', senderName: 'B', text: '运行中新到', read: false, self: false, media: [] },
      { id: 3, mid: 3, ts: Date.now(), senderId: 'self', senderName: '我', text: '我说过', read: true, self: true, media: [] }
    ]
  };
  const r = buildPastState(store, 'group:1', { excludeIds: [], limit: 10, anchorChunk: 4 });
  assert.match(r.text, /旧消息/);
  assert.match(r.text, /我说过/);
  assert.doesNotMatch(r.text, /运行中新到/);
});
