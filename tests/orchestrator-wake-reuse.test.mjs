// 回归测试：会话状态机三连（2026-11-18 修）
//
// P1-11 暂停/全局中止必须按 aborted 收尾（否则会话被记成 error → 再点重试变 aborted
//       → retrySession 只认 error → 该会话永久不可重试）
// P1-12 控制台插话"没跑起来"时必须把刚插入的消息收回（否则 3 秒后的排队唤醒会用
//       真实发送器把它跑掉：回复不进窗口、还可能被发到 QQ）
// P1-13 pendingWake 覆盖定时器时必须继承 reuseSessionId（否则被复活的会话永久 running）
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-wake-reuse-'));
process.env.QQ_AGENT_DATA_DIR = tmpDir;

const { Orchestrator } = await import('../src/orchestrator.js');

after(() => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } });

function makeOrch(overrides = {}) {
  const appended = [];
  const removed = [];
  const store = {
    appendIncoming: (ck, msg) => { const e = { id: 41, ...msg }; appended.push({ ck, e }); return e; },
    removeByLocalIds: (ck, ids) => { removed.push({ ck, ids }); return ids.length; },
    peekUnread: () => [],
    markAllRead: () => 0,
    getChatMeta: () => ({ unread: 0, lastTs: 0 }),
    appendSelf: () => {},
    markRecalled: () => 0,
    listChats: () => []
  };
  const orch = new Orchestrator({
    store,
    memory: {},
    sender: { sendTextBatch: async () => ({ sent: [], failed: [] }) },
    sessions: { current: new Map(), get: () => null, update: () => {}, finish: () => {}, create: () => ({ id: 'stub' }) },
    onebot: { selfId: '100086', call: async () => ({}) },
    emit: () => {},
    reminders: null,
    videoReader: null,
    ...overrides
  });
  return { orch, appended, removed };
}

/** 清掉调度定时器，别让测试进程被挂住。 */
function clearSchedules(orch, chatKey) {
  const t = orch.wakeTimers.get(chatKey);
  if (t) clearTimeout(t);
  orch.wakeTimers.delete(chatKey);
  orch.pendingWake.delete(chatKey);
  orch.pendingReuse.delete(chatKey);
}

test('P1-13：新的 scheduleWake 覆盖定时器时必须继承 reuseSessionId', () => {
  const { orch } = makeOrch();
  const KEY = 'group:6001';
  orch.scheduleWake(KEY, 60_000, { reuseSessionId: 'sess_retry_1' });
  assert.equal(orch.pendingReuse.get(KEY), 'sess_retry_1', '首次登记应生效');

  // 同群来新消息：不带 reuse 的 scheduleWake 覆盖了定时器
  orch.scheduleWake(KEY, 60_000);
  assert.equal(orch.pendingReuse.get(KEY), 'sess_retry_1', '覆盖定时器后必须继承，否则会话永久 running');
  clearSchedules(orch, KEY);
});

test('P1-13：定时器到点后 pendingReuse 被消费（不残留到下一批）', async () => {
  const { orch } = makeOrch();
  const KEY = 'group:6002';
  let woken = null;
  orch.wake = async (ck, opts) => { woken = { ck, opts }; };

  orch.scheduleWake(KEY, 5, { reuseSessionId: 'sess_retry_2' });
  await new Promise((r) => setTimeout(r, 60));

  assert.ok(woken, '定时器应触发一次 wake');
  assert.equal(woken.opts.reuseSessionId, 'sess_retry_2');
  assert.equal(orch.pendingReuse.has(KEY), false, '消费后必须清掉');
  clearSchedules(orch, KEY);
});

test('P1-11：暂停时给在途会话打 aborted 标记（不是 error）', () => {
  const { orch } = makeOrch();
  const ctrl = new AbortController();
  orch.sessionAbortControllers.set('sess_live', ctrl);

  orch.setPaused(true, 'manual');

  assert.equal(orch.sessionAbortMarks.has('sess_live'), true, '必须打 sessionAbortMarks，否则收尾成 error');
  assert.equal(ctrl.signal.aborted, true, '在途请求必须真的被掐断');
});

test('P1-11：abortAll 同样给在途会话打 aborted 标记', async () => {
  const { orch } = makeOrch();
  const ctrl = new AbortController();
  orch.sessionAbortControllers.set('sess_all', ctrl);

  await orch.abortAll();

  assert.equal(orch.sessionAbortMarks.has('sess_all'), true);
  assert.equal(ctrl.signal.aborted, true);
});

test('P1-12：插话没跑起来时把消息收回（不留到真实发送器）', async () => {
  const { orch, appended, removed } = makeOrch();
  orch.wake = async () => { /* 没有跑：capture.ran 保持 false */ };

  const res = await orch.injectOwnerMessage('group:6003', { text: '这句不该留下' });

  assert.equal(res.ok, false);
  assert.equal(res.ran, false);
  assert.equal(appended.length, 1, '先入库（与真实入站同口径）');
  assert.deepEqual(removed, [{ ck: 'group:6003', ids: [41] }], '没跑起来就必须撤回');
  assert.match(res.error, /未保存/);
});

test('P1-12：真正跑起来时消息保留、返回收集到的回复', async () => {
  const { orch, removed } = makeOrch();
  orch.wake = async (ck) => {
    const cap = orch.captureRuns.get(ck);
    cap.ran = true;
    cap.items.push({ kind: 'text', text: 'ok' });
  };

  const res = await orch.injectOwnerMessage('group:6004', { text: '你好' });

  assert.equal(res.ok, true);
  assert.equal(res.ran, true);
  assert.deepEqual(removed, [], '跑起来了就不能撤回');
  assert.deepEqual(res.items, [{ kind: 'text', text: 'ok' }]);
});

test('P1-14：这一轮跑了但模型失败 → 必须返回 warning，不能报成功空回复', async () => {
  const { orch, removed } = makeOrch();
  orch.wake = async (ck) => {
    const cap = orch.captureRuns.get(ck);
    cap.ran = true;
    cap.sessionId = 'sess_err';
  };
  orch.sessions.get = () => ({ id: 'sess_err', status: 'error', error: 'upstream 500' });

  const res = await orch.injectOwnerMessage('group:6005', { text: '在吗' });

  assert.equal(res.ok, true, '消息已入库，不能当没发过');
  assert.match(res.warning, /upstream 500/, '必须把模型失败原因带回去给界面');
  assert.deepEqual(removed, [], '消息保留，避免重发产生重复');
});

