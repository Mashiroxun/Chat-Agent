// 2026-12-06 自激触发过滤的性能回归：
//   handleOneBotEvent 里的 storedSelfMid 兜底会对每条 message 做 store.findByMid，
//   而 findByMid 是 O(n) 线性扫描（2 万条消息的群每条消息都扫一遍）。身份可用时
//   eventSenderId 已能直接判定 self，这趟查询必须跳过；身份不可用时仍要保留
//   「同会话同 mid 已作为 self 留档」的兜底。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-self-mid-'));
process.env.QQ_AGENT_DATA_DIR = TMP;
fs.writeFileSync(path.join(TMP, 'config.json'), JSON.stringify({
  allowAllWhenEmpty: false,
  allow: { groups: ['880001'], private: [] },
  telemetry: { enabled: false },
  proactive: { enabled: false },
  extensions: { hotReload: false },
  server: { port: 0 },
  protocol: { wsUrl: 'ws://127.0.0.1:1', httpUrl: 'http://127.0.0.1:1' }
}, null, 2));

const { createApp } = await import('../src/app.js');

after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

function makeApp(selfId = '') {
  let onEvent = null;
  const transport = {
    connected: true,
    selfId,
    selfNickname: 'bot',
    lastPort: null,
    socket: null,
    onStatus() { return () => {}; },
    onAuthError() { return () => {}; },
    async connect() {},
    async close() {},
    async call() { return {}; }
  };
  const app = createApp({
    log: () => {},
    components: {
      transport: (opts) => { onEvent = opts.onEvent; return transport; }
    }
  });
  return { app, onEvent };
}

const KEY = 'group:880001';

test('正常 self_id 可用时，消息路径不再执行 O(n) 的 store.findByMid', async () => {
  const { app, onEvent } = makeApp('10000');
  const originalFind = app.store.findByMid.bind(app.store);
  let findCalls = 0;
  app.store.findByMid = (chatKey, mid) => { findCalls += 1; return originalFind(chatKey, mid); };

  const originalAppend = app.store.appendIncoming.bind(app.store);
  let appended = 0;
  app.store.appendIncoming = (...args) => { appended += 1; return originalAppend(...args); };
  let incoming = 0;
  app.orchestrator.onIncoming = () => { incoming += 1; };

  await onEvent({
    post_type: 'message', message_type: 'group', group_id: 880001,
    user_id: '20001', sender: { user_id: '20001', nickname: '群友' },
    self_id: '10000', message_id: 101, time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text: '普通群友消息' } }]
  });

  assert.equal(findCalls, 0, '身份可用时不能再用 mid 反查存档');
  assert.equal(appended, 1, '普通群友消息必须正常入库');
  assert.equal(incoming, 1, '普通群友消息必须正常触发会话');
});

test('self_id 缺失时仍用同 mid 的 self 留档丢弃自己的回显', async () => {
  const { app, onEvent } = makeApp('');
  // 真实存档里有一条机器人自己发出的消息（发送成功时 appendSelf 留下 mid）。
  app.store.appendSelf(KEY, { text: '机器人自己发的', mid: 4321 });

  const originalFind = app.store.findByMid.bind(app.store);
  let findCalls = 0;
  app.store.findByMid = (chatKey, mid) => { findCalls += 1; return originalFind(chatKey, mid); };

  let appended = 0;
  app.store.appendIncoming = () => { appended += 1; return { id: 1 }; };
  let incoming = 0;
  app.orchestrator.onIncoming = () => { incoming += 1; };

  await onEvent({
    post_type: 'message', message_type: 'group', group_id: 880001,
    user_id: '10000', sender: { user_id: '10000', nickname: '机器人' },
    self_id: 0, message_id: 4321, time: Math.floor(Date.now() / 1000),
    message: [{ type: 'text', data: { text: '机器人自己发的' } }]
  });

  assert.equal(findCalls, 1, '身份不可用时必须查一次 self 留档');
  assert.equal(appended, 0, '自己的回显不能入库');
  assert.equal(incoming, 0, '自己的回显不能触发会话');
});
