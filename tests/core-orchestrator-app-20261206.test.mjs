// 2026-12-06 核心补读修复回归：
//   ① 暂停/中止发生在 drain 之后：触发批必须恢复未读，恢复后才会补处理；
//   ② 媒体回退链的“超时”不能在本次调用里继续发下一层，也不能让上层重试；
//   ③ 去重表清理必须按条目自己的窗口（提醒 120s 不能被普通 30s 清理提前删）；
//   ④ 索引缓存漂移（文件存在但内容已变）必须由后台对账修正；
//   ⑤ 会话级表/定时器句柄的 P3 清理。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-core-fixes-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

const { ChatStore } = await import('../src/store.js');
const { Orchestrator } = await import('../src/orchestrator.js');
const { SessionRegistry } = await import('../src/sessions.js');
const { SendQueue } = await import('../src/sender.js');
const { updateConfig } = await import('../src/config.js');

after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

const KEY = 'group:880001';

function baseCfg() {
  return {
    api: {
      model: 'test-model', baseUrl: 'http://127.0.0.1:9', apiKey: 'k',
      maxRounds: 2, sessionRetryAttempts: 0, thinkingRoute: false
    },
    allow: { groups: ['880001'], private: [] },
    allowAllWhenEmpty: true,
    store: {
      contextTier: 4, atCount: 20, keywordCount: 15, keywords: [],
      randomPercent: 100, randomCount: 8, allCount: 40, unifiedTier: true
    },
    send: {
      minGapMs: 1, maxGapMs: 2, byLengthMs: 0, maxPerMinute: 999,
      maxPerHour: 9999, hardSplitAt: 4000, dedupeWindowMs: 30000
    },
    skills: {},
    extensions: { hotReload: false }
  };
}

function makeOrch(components = {}) {
  const store = new ChatStore(0);
  const finished = [];
  const sessions = {
    current: new Map(),
    index: [],
    create({ chatKey, trigger, triggerSummary, status = 'running' }) {
      const s = {
        id: `sess_${this.current.size + 1}`,
        chatKey,
        status,
        trigger,
        triggerSummary: triggerSummary || '',
        startedAt: Date.now(),
        messages: [],
        sent: [],
        feedbacks: [],
        rounds: 0,
        usage: { promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, calls: 0 }
      };
      this.current.set(s.id, s);
      return s;
    },
    get(id) { return this.current.get(id) || null; },
    update() {},
    finish(id, status) {
      const s = this.current.get(id);
      if (s) { s.status = status; s.endedAt = Date.now(); finished.push({ id, status }); }
    },
    listSummaries() { return []; }
  };
  const sender = {
    async sendTextBatch() { return { sent: [], failed: [] }; },
    async sendImage() { return {}; },
    async sendSegments() { return {}; },
    async poke() { return {}; }
  };
  const onebot = {
    selfId: '10000',
    connected: true,
    async call() { return {}; }
  };
  const memory = {
    query() { return []; },
    append() { return null; },
    listChats() { return []; },
    formatForPrompt() { return ''; }
  };
  const orch = new Orchestrator({ store, memory, sender, sessions, onebot, emit: () => {}, reminders: null, videoReader: null, components });
  return { orch, store, finished, sessions };
}

test('P2：暂停发生在 drain 之后，触发批要恢复未读', async () => {
  updateConfig(baseCfg);
  let orch;
  let finished;
  ({ orch, finished } = makeOrch({
    // 这个钩子在 drainUnread 之后、第 0 轮 LLM 请求之前执行。这里暂停，模拟
    // 禁言查询/群名片/提示词钩子等异步窗口里的暂停。
    'core.prompt.system': () => { orch.setPaused(true, 'test'); return 'SYS'; },
    'core.prompt.user': () => 'USER'
  }));
  const store = orch.store;
  store.appendIncoming(KEY, {
    mid: 9001, ts: Date.now(), senderId: '42', senderName: '群友', text: '@机器人 在吗'
  });

  try {
    await orch.wake(KEY, { manual: true });
  } finally {
    orch.setPaused(false, 'test');
  }

  assert.ok(finished.some((f) => f.status === 'aborted'), `会话应 aborted 收尾，实际：${JSON.stringify(finished)}`);
  assert.equal(store.unreadCount(KEY), 1, '中止后触发消息必须恢复为未读，恢复后才会补处理');
});

test('P3：暂停时 retrySession 不改变 error 会话状态', () => {
  updateConfig(baseCfg);
  const { orch } = makeOrch();
  const s = {
    id: 'retry_paused', chatKey: KEY, status: 'error', sent: [],
    startedAt: Date.now(), endedAt: Date.now(), messages: [], usage: { totalTokens: 0 }
  };
  orch.sessions.current.set(s.id, s);
  orch.setPaused(true, 'test');
  const r = orch.retrySession(s.id);
  orch.setPaused(false, 'test');
  assert.equal(r.ok, false);
  assert.match(String(r.reason), /暂停/);
  assert.equal(s.status, 'error', '暂停时不能把可重试会话改成 running 后被定时器收成 aborted');
});

test('P2：已执行拍一拍/提醒等对外动作的失败会话不允许手动重试', () => {
  updateConfig(baseCfg);
  const { orch } = makeOrch();
  const s = {
    id: 'retry_side_effect', chatKey: KEY, status: 'error', sent: [], sideEffects: 1,
    startedAt: Date.now(), endedAt: Date.now(), messages: [], usage: { totalTokens: 0 }
  };
  orch.sessions.current.set(s.id, s);
  const r = orch.retrySession(s.id);
  assert.equal(r.ok, false);
  assert.match(String(r.reason), /重复操作/);
  assert.equal(s.status, 'error', '被拒绝后不能把会话改成 running');
});

test('P3：abortSession 能兜底 current 中尚未 activeRuns 的 running 重试会话', () => {
  updateConfig(baseCfg);
  const { orch } = makeOrch();
  const s = { id: 'retry_starting', chatKey: KEY, status: 'running', sent: [] };
  orch.sessions.current.set(s.id, s);
  const r = orch.abortSession(s.id);
  assert.equal(r.ok, true);
  assert.equal(orch.sessionAbortMarks.has(s.id), true);
});

test('P3：wakeTimers 自然触发后不再保留已触发的 Timeout', async () => {
  updateConfig(baseCfg);
  const { orch } = makeOrch();
  orch.wake = async () => {};
  orch.scheduleWake(KEY, 5);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(orch.wakeTimers.has(KEY), false, '自然触发后应删除句柄');
});

test('P2：图片 base64 回退超时后不再走 dataUrl，且占住去重窗口', async () => {
  updateConfig(baseCfg);
  const file = path.join(TMP, 'fallback.png');
  fs.writeFileSync(file, Buffer.from('fake-image'));
  const calls = [];
  const q = new SendQueue({
    onebot: {
      async sendImage(_kind, _id, ref) {
        calls.push(String(ref));
        if (calls.length === 1) throw new Error('local path read failed');
        if (calls.length === 2) throw new Error('send timeout');
        throw new Error('unexpected dataUrl fallback');
      }
    },
    store: { appendSelf() {} }
  });
  await assert.rejects(
    q.sendImage(KEY, { file, dataUrl: 'data:image/png;base64,AAAA' }),
    /timeout/
  );
  assert.equal(calls.length, 2, `只允许原始 + base64 两次尝试，实际：${JSON.stringify(calls)}`);
  assert.ok(calls[0].startsWith('file://'));
  assert.ok(calls[1].startsWith('base64://'));
  // 结果不确定已记入去重窗口：调用方重试同一张图应在发送前被挡住。
  await assert.rejects(q.sendImage(KEY, { file, dataUrl: 'data:image/png;base64,AAAA' }), /刚刚发过/);
  assert.equal(calls.length, 2, '被去重挡住时不能再打协议端');
});

test('P2：图片发送遇到 HTTP 200 非 JSON（动作可能已生效）不再回退重发', async () => {
  updateConfig(baseCfg);
  let calls = 0;
  const q = new SendQueue({
    onebot: {
      async sendImage() {
        calls += 1;
        throw new Error('OneBot send_group_msg 响应不是合法 JSON（HTTP 200）');
      }
    },
    store: { appendSelf() {} }
  });
  await assert.rejects(
    q.sendImage(KEY, { url: 'http://127.0.0.1:9/a.png', dataUrl: 'data:image/png;base64,AAAA' }),
    /合法 JSON/
  );
  assert.equal(calls, 1, '响应坏掉不能再走 base64 回退发第二张');
});

test('P2：表情 get_image 回退发送超时后不再下载直链重发', async () => {
  updateConfig(baseCfg);
  const calls = [];
  const q = new SendQueue({
    onebot: {
      async call() { return { file: 'cached.png' }; },
      async sendSticker(_kind, _id, ref) {
        calls.push(String(ref));
        if (calls.length === 1) throw new Error('http 404');
        if (calls.length === 2) throw new Error('send timeout');
        throw new Error('unexpected download fallback');
      }
    },
    store: { appendSelf() {} }
  });
  await assert.rejects(
    q.sendSticker(KEY, { id: 'sticker-1', url: 'http://127.0.0.1:9/expired.png' }),
    /timeout/
  );
  assert.equal(calls.length, 2, `只允许原始 + get_image 两次尝试，实际：${JSON.stringify(calls)}`);
});

test('P2：表情本地 base64 回退超时后不再抛原始错误让上层重试', async () => {
  updateConfig(baseCfg);
  const file = path.join(TMP, 'sticker.png');
  fs.writeFileSync(file, Buffer.from('fake-sticker'));
  const calls = [];
  const q = new SendQueue({
    onebot: {
      async sendSticker(_kind, _id, ref) {
        calls.push(String(ref));
        if (calls.length === 1) throw new Error('local path read failed');
        if (calls.length === 2) throw new Error('send timeout');
        throw new Error('unexpected third attempt');
      }
    },
    store: { appendSelf() {} }
  });
  const uri = `file:///${file.replace(/\\/g, '/')}`;
  await assert.rejects(q.sendSticker(KEY, { id: 'sticker-local', url: uri }), /timeout/);
  assert.equal(calls.length, 2, `只允许原始 + base64 两次尝试，实际：${JSON.stringify(calls)}`);
  assert.ok(calls[1].startsWith('base64://'));
});

test('P3：recentSent 在全部条目都未过期时仍有硬上限', async () => {
  updateConfig(baseCfg);
  let sent = 0;
  const q = new SendQueue({
    onebot: { async sendText() { sent += 1; return { message_id: sent }; } },
    store: { appendSelf() {} }
  });
  const now = Date.now();
  for (let i = 0; i < 501; i += 1) {
    q.recentSent.set(`${KEY}::live-${i}`, { at: now, until: now + 60000 });
  }
  await q.sendTextBatch(KEY, ['新消息'], { dedupeWindowMs: 60000 });
  assert.ok(q.recentSent.size <= 500, `去重表必须有界，实际 ${q.recentSent.size}`);
});

test('P3：去重清理不能拿 30 秒窗口删掉提醒的 120 秒键', async () => {
  updateConfig(baseCfg);
  let sent = 0;
  const q = new SendQueue({
    onebot: { async sendText() { sent += 1; return { message_id: sent }; } },
    store: { appendSelf() {} }
  });
  const now = Date.now();
  const keepKey = `${KEY}::提醒正文`;
  q.recentSent.set(keepKey, { at: now - 40000, until: now + 80000 }); // 自己的窗口还有 80 秒
  for (let i = 0; i < 500; i += 1) {
    q.recentSent.set(`${KEY}::old-${i}`, { at: now - 60000, until: now - 30000 });
  }
  await q.sendTextBatch(KEY, ['普通消息'], { dedupeWindowMs: 30000 });
  assert.equal(q.recentSent.has(keepKey), true, '长窗口条目不能被本次短窗口清理误删');
});

test('P2：重启后索引摘要里的 sideEffects 仍能拦住 retrySession', () => {
  updateConfig(baseCfg);
  const sessionsDir = path.join(TMP, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const id = 'legacy-side-effect';
  // 模拟：工具成功后 sideEffects 只在内存/摘要里 +1，随后进程崩溃；会话文件
  // 还是工具调用前的节流快照（没有 sideEffects 字段）。
  fs.writeFileSync(path.join(sessionsDir, `${id}.json`), JSON.stringify({
    id,
    chatKey: KEY,
    startedAt: 1000,
    endedAt: 2000,
    status: 'error',
    messages: [],
    sent: [],
    trigger: [],
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedTokens: 0, calls: 1 }
  }));
  fs.writeFileSync(path.join(TMP, 'session-index-cache.json'), JSON.stringify({
    version: 3,
    entries: [{
      id,
      chatKey: KEY,
      startedAt: 1000,
      endedAt: 2000,
      status: 'error',
      sideEffects: 1,
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cachedTokens: 0, calls: 1 },
      sentCount: 0
    }]
  }));

  const reg = new SessionRegistry(0);
  assert.equal(reg.get(id)?.sideEffects, 1, '索引摘要里的对外动作数必须能补回会话对象');
  const orch = new Orchestrator({
    store: { listChats() { return []; }, unreadCount() { return 0; } },
    memory: {},
    sender: {},
    sessions: reg,
    onebot: { selfId: '10000', call: async () => ({}) },
    emit: () => {},
    reminders: null,
    videoReader: null
  });
  const r = orch.retrySession(id);
  assert.equal(r.ok, false, '重启后也必须拒绝重试已产生对外动作的失败会话');
  assert.match(String(r.reason), /重复操作/);
});

test('P3：索引缓存漂移（文件还在但内容变了）由后台对账重读', async () => {
  const sessionsDir = path.join(TMP, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const id = 'stale-session';
  const file = path.join(sessionsDir, `${id}.json`);
  fs.writeFileSync(file, JSON.stringify({
    id,
    chatKey: 'group:880001',
    startedAt: 1000,
    endedAt: 2000,
    status: 'done',
    messages: [],
    sent: [{ text: '已经发过' }],
    usage: { promptTokens: 11, completionTokens: 2, totalTokens: 13, cachedTokens: 0, calls: 1 }
  }));
  fs.writeFileSync(path.join(TMP, 'session-index-cache.json'), JSON.stringify({
    version: 3,
    entries: [{
      id,
      chatKey: 'group:880001',
      startedAt: 1000,
      endedAt: null,
      status: 'error',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 0 },
      sentCount: 0,
      fileStamp: '0:0'
    }]
  }));

  const reg = new SessionRegistry(0);
  await reg.reconcileInBackground();
  const item = reg.listSummaries(10).find((x) => x.id === id);
  assert.ok(item, '会话索引项应仍存在');
  assert.equal(item.status, 'done', '后台对账必须按文件内容修正旧状态');
  assert.equal(item.sentCount, 1, '已发送计数也要按文件重读');
  assert.equal(Number(item.usage?.totalTokens), 13, '用量摘要也要更新');
});
