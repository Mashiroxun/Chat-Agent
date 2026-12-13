// 端到端：让编排器真的跑完一轮（2026-11-18）
//
// 做法：真 ChatStore + 真 Orchestrator + 假 sender / onebot / memory，
// 把 globalThis.fetch 换成返回固定 OpenAI 响应的桩 —— 这样 #runAgent 的
// 提示词组装、模型调用、发送、会话收尾整条链路都会被真实执行。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-agent-e2e-'));
process.env.QQ_AGENT_DATA_DIR = tmp;

const { ChatStore } = await import('../src/store.js');
const { Orchestrator } = await import('../src/orchestrator.js');
const { updateConfig } = await import('../src/config.js');

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
});

const KEY = 'group:700001';

function resp(message, finish = 'stop', usage = { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 }) {
  const body = { id: 'chatcmpl-test', model: 'test-model', choices: [{ message, finish_reason: finish }], usage };
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(body),
    json: async () => body
  };
}

/** 按脚本依次返回：第一轮要求发消息（工具调用），第二轮给个收尾正文。 */
function stubModel(script) {
  let i = 0;
  globalThis.fetch = async () => {
    const step = script[Math.min(i, script.length - 1)];
    i += 1;
    return step();
  };
}

function makeOrch(components = {}) {
  const store = new ChatStore(0);
  const sent = [];
  const poked = [];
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
    async sendTextBatch(ck, texts) { sent.push({ ck, texts }); return { sent: texts, failed: [] }; },
    async sendImage() { return {}; },
    async sendSegments() { return {}; },
    async poke(ck, target) { poked.push(`${ck}:${target}`); return {}; }
  };
  const onebot = {
    selfId: '10000',
    connected: true,
    async call() { return {}; },
    wsUrl: 'ws://127.0.0.1:3001'
  };
  const memory = {
    query() { return []; },
    append() { return null; },
    listChats() { return []; },
    formatForPrompt() { return ''; }
  };
  const orch = new Orchestrator({ store, memory, sender, sessions, onebot, emit: () => {}, reminders: null, videoReader: null, components });
  return { orch, store, sent, poked, finished, sessions };
}

test('一轮完整唤醒：模型回复被发送、会话正常收尾', async () => {
  updateConfig(() => ({
    api: { model: 'test-model', baseUrl: 'http://127.0.0.1:9', apiKey: 'k', timeoutMs: 15000, maxRounds: 3 },
    allow: { groups: ['700001'], private: [] },
    allowAllWhenEmpty: true,
    store: { contextTier: 4, atCount: 20, keywordCount: 15, keywords: [], randomPercent: 100, randomCount: 8, allCount: 40, unifiedTier: true },
    send: { minGapMs: 1, maxGapMs: 2, byLengthMs: 0, maxPerMinute: 999, maxPerHour: 9999, hardSplitAt: 4000, dedupeWindowMs: 0 },
    skills: {},
    extensions: { hotReload: false }
  }));

  const { orch, store, sent, finished } = makeOrch();
  stubModel([
    () => resp({
      role: 'assistant',
      content: null,
      tool_calls: [{
        id: 'call_1',
        type: 'function',
        function: { name: 'send_message', arguments: JSON.stringify({ messages: ['收到，我在。'] }) }
      }]
    }, 'tool_calls'),
    () => resp({ role: 'assistant', content: '（已回复）' })
  ]);
  store.appendIncoming(KEY, { mid: 1, ts: Date.now(), senderId: '42', senderName: '群友', text: '@机器人 在吗' });

  await orch.wake(KEY, { manual: true });

  const flat = sent.flatMap((x) => x.texts).join('');
  assert.match(flat, /收到/, `应把模型回复发出去，实际发出：${JSON.stringify(sent)}`);
  assert.ok(finished.some((f) => f.status === 'done'), `会话应收尾成 done，实际：${JSON.stringify(finished)}`);
});

test('模型返回空正文时不会把空消息发进群', async () => {
  updateConfig(() => ({
    api: { model: 'test-model', baseUrl: 'http://127.0.0.1:9', apiKey: 'k', timeoutMs: 15000, maxRounds: 2 },
    allow: { groups: ['700001'], private: [] },
    allowAllWhenEmpty: true,
    store: { contextTier: 4, atCount: 20, keywordCount: 15, keywords: [], randomPercent: 100, randomCount: 8, allCount: 40, unifiedTier: true },
    send: { minGapMs: 1, maxGapMs: 2, byLengthMs: 0, maxPerMinute: 999, maxPerHour: 9999, hardSplitAt: 4000, dedupeWindowMs: 0 },
    skills: {},
    extensions: { hotReload: false }
  }));
  const { orch, store, sent } = makeOrch();
  stubModel([() => resp({ role: 'assistant', content: '' })]);
  store.appendIncoming(KEY, { mid: 2, ts: Date.now(), senderId: '43', senderName: '群友', text: '随便说点' });
  await orch.wake(KEY, { manual: true });
  const flat = sent.flatMap((x) => x.texts).join('');
  assert.equal(flat.trim(), '', '空正文不应产生任何发送');
});

// ── 失败与中止分支 ────────────────────────────────────────────────────────

const baseCfg = () => ({
  api: { model: 'test-model', baseUrl: 'http://127.0.0.1:9', apiKey: 'k', timeoutMs: 15000, maxRounds: 3 },
  allow: { groups: ['700001'], private: [] },
  allowAllWhenEmpty: true,
  sessionRetryAttempts: 0,
  store: { contextTier: 4, atCount: 20, keywordCount: 15, keywords: [], randomPercent: 100, randomCount: 8, allCount: 40, unifiedTier: true },
  send: { minGapMs: 1, maxGapMs: 2, byLengthMs: 0, maxPerMinute: 999, maxPerHour: 9999, hardSplitAt: 4000, dedupeWindowMs: 0 },
  skills: {},
  extensions: { hotReload: false }
});

test('模型持续失败：会话记 error，一个字都不发', async () => {
  updateConfig(baseCfg);
  const { orch, store, sent, finished } = makeOrch({
    'llm.complete': async () => { const e = new Error('上游 500'); e.status = 500; throw e; }
  });
  store.appendIncoming(KEY, { mid: 9, ts: Date.now(), senderId: '50', senderName: '群友', text: '来一句' });
  await orch.wake(KEY, { manual: true });
  assert.equal(sent.length, 0, '失败时不能发出任何消息');
  assert.ok(finished.some((f) => f.status === 'error'), `应收尾成 error，实际 ${JSON.stringify(finished)}`);
});

test('运行中点暂停：会话按 aborted 收尾（不是 error，之后还能重试）', async () => {
  updateConfig(baseCfg);
  let started;
  const startedP = new Promise((r) => { started = r; });
  const { orch, store, sent, finished } = makeOrch({
    'llm.complete': ({ signal }) => new Promise((_resolve, reject) => {
      started();
      if (signal?.aborted) return reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      signal?.addEventListener?.('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    })
  });
  store.appendIncoming(KEY, { mid: 10, ts: Date.now(), senderId: '51', senderName: '群友', text: '长任务' });

  const p = orch.wake(KEY, { manual: true });
  await startedP;
  orch.setPaused(true, 'manual');
  await p;
  orch.setPaused(false, 'manual');

  assert.equal(sent.length, 0, '中止后不应发出消息');
  assert.ok(finished.some((f) => f.status === 'aborted'), `应收尾成 aborted，实际 ${JSON.stringify(finished)}`);
  assert.ok(!finished.some((f) => f.status === 'error'), '暂停不能被记成 error');
});

// ── 工具循环分支（多轮 tool_calls / 报错纠正 / 轮次耗尽 / 批次收尾）────────

function toolCfg(over = {}) {
  return () => ({
    api: {
      model: 'test-model', baseUrl: 'http://127.0.0.1:9', apiKey: 'k', timeoutMs: 15000,
      maxRounds: over.maxRounds ?? 5, nudgeMode: 'off', sessionRetryAttempts: 0,
      ...(over.api || {})
    },
    allow: { groups: ['700001'], private: [] },
    allowAllWhenEmpty: true,
    store: { contextTier: 4, atCount: 20, keywordCount: 15, keywords: [], randomPercent: 100, randomCount: 8, allCount: 40, unifiedTier: true },
    send: { minGapMs: 1, maxGapMs: 2, byLengthMs: 0, maxPerMinute: 999, maxPerHour: 9999, hardSplitAt: 4000, dedupeWindowMs: 0 },
    skills: {},
    extensions: { hotReload: false }
  });
}

function toolCall(name, args = {}) {
  return {
    id: `call_${name}_${Math.random().toString(36).slice(2, 8)}`,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) }
  };
}

/** 按脚本依次返回的 llm.complete 桩；记录每次入参（messages 等）供断言。 */
function llmScript(steps) {
  let i = 0;
  const calls = [];
  return {
    calls,
    fn: async (args) => {
      calls.push(args);
      const step = steps[Math.min(i, steps.length - 1)];
      i += 1;
      return step;
    }
  };
}

function llmStep(toolCalls, content = null) {
  const has = Array.isArray(toolCalls) && toolCalls.length > 0;
  return {
    message: { role: 'assistant', content, ...(has ? { tool_calls: toolCalls } : {}) },
    finishReason: has ? 'tool_calls' : 'stop',
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    model: 'test-model',
    raw: { id: 'chatcmpl-t', model: 'test-model', usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }
  };
}

test('工具循环：未知工具报错回喂，模型纠正发言后纯发送批自动收尾', async () => {
  updateConfig(toolCfg());
  const { fn, calls } = llmScript([
    llmStep([toolCall('totally_unknown_tool')]),
    llmStep([toolCall('send_message', { messages: '查到了，这就答复。' })])
  ]);
  const { orch, store, sent, finished, sessions } = makeOrch({ 'llm.complete': fn });
  store.appendIncoming(KEY, { mid: 21, ts: Date.now(), senderId: '61', senderName: '群友', text: '帮我查个事' });
  await orch.wake(KEY, { manual: true });

  const flat = sent.flatMap((x) => x.texts).join('');
  assert.match(flat, /查到了/);
  assert.ok(finished.some((f) => f.status === 'done'), `应收尾 done，实际 ${JSON.stringify(finished)}`);
  assert.equal(calls.length, 2, `纯发送批应自动收尾、只调 2 次模型，实际 ${calls.length}`);
  const sess = [...sessions.current.values()].find((s) => s.chatKey === KEY);
  assert.ok(sess.messages.some((m) => m.toolCall?.name === 'totally_unknown_tool' && m.toolCall.isError), '未知工具的错误结果应进会话存档喂给下一轮');
});

test('工具循环：轮次耗尽安静收尾（noreply），且临近耗尽注入轮次提醒', async () => {
  updateConfig(toolCfg({ maxRounds: 2 }));
  const { fn, calls } = llmScript([
    llmStep([toolCall('totally_unknown_tool')]),
    llmStep([toolCall('another_unknown_tool')])
  ]);
  const { orch, store, sent, finished } = makeOrch({ 'llm.complete': fn });
  store.appendIncoming(KEY, { mid: 22, ts: Date.now(), senderId: '62', senderName: '群友', text: '说点什么' });
  await orch.wake(KEY, { manual: true });

  assert.equal(sent.length, 0, '没发出去任何东西');
  assert.ok(finished.some((f) => f.status === 'noreply'), `应收尾 noreply，实际 ${JSON.stringify(finished)}`);
  assert.equal(calls.length, 2, `maxRounds=2 应恰好 2 次模型调用，实际 ${calls.length}`);
  const lastMsgs = calls[calls.length - 1]?.messages || [];
  assert.ok(lastMsgs.some((m) => String(m?.content || '').includes('系统提醒')), '临近耗尽应注入「轮次只剩 N 轮」提醒');
});

test('工具循环：同批发送+其它工具不自动收尾；finish 正常结束', async () => {
  updateConfig(toolCfg({ maxRounds: 5 }));
  const { fn, calls } = llmScript([
    llmStep([toolCall('send_message', { messages: '先说结论。' }), toolCall('totally_unknown_tool')]),
    llmStep([toolCall('finish', { summary: '说完了' })])
  ]);
  const { orch, store, sent, finished } = makeOrch({ 'llm.complete': fn });
  store.appendIncoming(KEY, { mid: 23, ts: Date.now(), senderId: '63', senderName: '群友', text: '聊聊' });
  await orch.wake(KEY, { manual: true });

  assert.deepEqual(sent.flatMap((x) => x.texts), ['先说结论。']);
  assert.ok(finished.some((f) => f.status === 'done'), `应收尾 done，实际 ${JSON.stringify(finished)}`);
  assert.equal(calls.length, 2, '混合批不应自动收尾，需要第二轮 finish');
});

test('工具循环：同批 [拍回去 + 发言] 直接自动收尾，不再多跑一轮 finish', async () => {
  updateConfig(toolCfg({ maxRounds: 5 }));
  const { fn, calls } = llmScript([
    llmStep([
      toolCall('send_poke', { targetUserId: 63 }),
      toolCall('send_message', { messages: '干嘛' })
    ]),
    llmStep([toolCall('finish', { summary: '不该跑到这里' })])
  ]);
  const { orch, store, sent, poked, finished } = makeOrch({ 'llm.complete': fn });
  store.appendIncoming(KEY, {
    mid: 24, ts: Date.now(), senderId: '63', senderName: '群友',
    text: '[拍一拍] 群友(QQ:63) 拍了拍 我', isPoke: true, pokeSelf: true
  });
  await orch.wake(KEY, { manual: true });

  assert.deepEqual(poked, [`${KEY}:63`], '拍回去必须真的执行');
  assert.deepEqual(sent.flatMap((x) => x.texts), ['干嘛']);
  assert.ok(finished.some((f) => f.status === 'done'), `应收尾 done，实际 ${JSON.stringify(finished)}`);
  assert.equal(calls.length, 1, `拍+说同批应直接收尾、只调 1 次模型，实际 ${calls.length}`);
});

test('工具循环：只有拍一拍、没有说话时仍不自动收尾（保留补话机会）', async () => {
  updateConfig(toolCfg({ maxRounds: 5 }));
  const { fn, calls } = llmScript([
    llmStep([toolCall('send_poke', { targetUserId: 63 })]),
    llmStep([toolCall('send_message', { messages: '？' })])
  ]);
  const { orch, store, sent, finished } = makeOrch({ 'llm.complete': fn });
  store.appendIncoming(KEY, {
    mid: 25, ts: Date.now(), senderId: '63', senderName: '群友',
    text: '[拍一拍] 群友(QQ:63) 拍了拍 我', isPoke: true, pokeSelf: true
  });
  await orch.wake(KEY, { manual: true });

  assert.equal(calls.length, 2, '只拍不说的批次必须保留下一轮');
  assert.deepEqual(sent.flatMap((x) => x.texts), ['？']);
  assert.ok(finished.some((f) => f.status === 'done'));
});

test('被拍后只回了话：编排器在同一唤醒里自动补一次拍回去（零额外 LLM 轮）', async () => {
  updateConfig(toolCfg({ maxRounds: 5 }));
  const { fn, calls } = llmScript([
    llmStep([toolCall('send_message', { messages: '干嘛' })])
  ]);
  const { orch, store, sent, poked, finished } = makeOrch({ 'llm.complete': fn });
  store.appendIncoming(KEY, {
    mid: 26, ts: Date.now(), senderId: '63', senderName: '群友',
    text: '[拍一拍] 群友(QQ:63) 拍了拍 我', isPoke: true, pokeSelf: true
  });
  await orch.wake(KEY, { manual: true });

  assert.deepEqual(sent.flatMap((x) => x.texts), ['干嘛']);
  assert.deepEqual(poked, [`${KEY}:63`], '回了话但没拍时，应在同一唤醒里补拍回去');
  assert.equal(calls.length, 1, '自动拍回去不能额外调用模型');
  assert.ok(finished.some((f) => f.status === 'done'));
});

test('被拍后模型自己拍过：不再重复自动拍（不连拍两下）', async () => {
  updateConfig(toolCfg({ maxRounds: 5 }));
  const { fn, calls } = llmScript([
    llmStep([
      toolCall('send_poke', { targetUserId: 99 }),
      toolCall('send_message', { messages: '干嘛' })
    ])
  ]);
  const { orch, store, poked, finished } = makeOrch({ 'llm.complete': fn });
  store.appendIncoming(KEY, {
    mid: 27, ts: Date.now(), senderId: '63', senderName: '群友',
    text: '[拍一拍] 群友(QQ:63) 拍了拍 我', isPoke: true, pokeSelf: true
  });
  await orch.wake(KEY, { manual: true });

  // 模型拍的是别人（99）：说明它自己掌控了拍一拍，兜底不能再补拍 63。
  assert.deepEqual(poked, [`${KEY}:99`], '模型已经拍过就不再自动补，也不能补拍另一个人');
  assert.equal(calls.length, 1);
  assert.ok(finished.some((f) => f.status === 'done'));
});

test('被拍后回复发生在后续轮次：兜底仍在本唤醒收尾时补拍，不额外跑模型', async () => {
  updateConfig(toolCfg({ maxRounds: 5 }));
  const { fn, calls } = llmScript([
    llmStep([toolCall('get_recent_messages', {})]),
    llmStep([toolCall('send_message', { messages: '在' })])
  ]);
  const { orch, store, poked } = makeOrch({ 'llm.complete': fn });
  store.appendIncoming(KEY, {
    mid: 30, ts: Date.now(), senderId: '63', senderName: '群友',
    text: '[拍一拍] 群友(QQ:63) 拍了拍 我', isPoke: true, pokeSelf: true
  });
  await orch.wake(KEY, { manual: true });

  assert.equal(calls.length, 2, '查询轮 + 回复轮，模型调用数不变');
  assert.deepEqual(poked, [`${KEY}:63`], '回复落地后仍要补拍回去');
});

test('没有被拍：回复后不会自动拍人', async () => {
  updateConfig(toolCfg({ maxRounds: 5 }));
  const { fn } = llmScript([
    llmStep([toolCall('send_message', { messages: '收到' })])
  ]);
  const { orch, store, poked } = makeOrch({ 'llm.complete': fn });
  store.appendIncoming(KEY, { mid: 28, ts: Date.now(), senderId: '64', senderName: '群友', text: '在吗' });
  await orch.wake(KEY, { manual: true });

  assert.deepEqual(poked, [], '普通消息触发时不能乱拍人');
});

test('关闭 autoPokeBack：被拍后只回话，不自动拍', async () => {
  updateConfig(toolCfg({ maxRounds: 5, api: { autoPokeBack: false } }));
  const { fn } = llmScript([
    llmStep([toolCall('send_message', { messages: '干嘛' })])
  ]);
  const { orch, store, poked } = makeOrch({ 'llm.complete': fn });
  store.appendIncoming(KEY, {
    mid: 29, ts: Date.now(), senderId: '63', senderName: '群友',
    text: '[拍一拍] 群友(QQ:63) 拍了拍 我', isPoke: true, pokeSelf: true
  });
  await orch.wake(KEY, { manual: true });

  assert.deepEqual(poked, [], '配置关掉后不应自动拍');
});

test('会话级重试：本轮已拍过（不写 session.sent）时不再从头重放，避免重复拍', async () => {
  const cfg = toolCfg({ maxRounds: 5 })();
  cfg.sessionRetryAttempts = 1;   // 最多 2 次尝试
  updateConfig(cfg);
  let n = 0;
  const fn = async () => {
    n += 1;
    if (n === 2) throw Object.assign(new Error('上游 500'), { status: 500 });
    // 第 1 轮拍一次；若被错误地允许整轮重试，第 3 轮会再拍一次。
    if (n === 1 || n === 3) return llmStep([toolCall('send_poke', { targetUserId: 63 })]);
    return llmStep([toolCall('finish', { summary: '结束' })]);
  };
  const { orch, store, poked, finished } = makeOrch({ 'llm.complete': fn });
  store.appendIncoming(KEY, { mid: 31, ts: Date.now(), senderId: '63', senderName: '群友', text: '在吗' });
  await orch.wake(KEY, { manual: true });

  assert.deepEqual(poked, [`${KEY}:63`], '拍一拍是对外动作，失败重试不能重复执行');
  assert.equal(n, 2, '已产生对外动作后不应再发起完整重试');
  assert.ok(finished.some((f) => f.status === 'error'), '本轮失败应如实收尾为 error');
});
