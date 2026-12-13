// 2026-12-06：一键连接 / 网络自愈里的“同类重复触发”回归。
// 这里不碰协议端启动语义，只钉住 UI 自动推进对副作用动作的封顶：
//   · stopped 每 1.6s 重拉一次进程（30 轮 ≈ 48s）；单飞后仍要给慢启动留宽限
//   · can-inject / wrong-target 短时间内重复登录 / 注入（最多 30 次）
//   · 网络看门狗每 5 分钟失败都重新弹一个「需要刷新界面」确认框
//   · 每小时更新检查把还开着的同版本 toast 销毁重建
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const slice = (src, from, to) => {
  const a = src.indexOf(from);
  const b = src.indexOf(to, a + from.length);
  assert.ok(a >= 0, `缺少起点：${from}`);
  assert.ok(b > a, `缺少终点：${to}`);
  return src.slice(a, b);
};

function makeAutopilot(stages, launchOk = true) {
  const calls = [];
  const note = { innerHTML: '', textContent: '' };
  const $ = (id) => (id === '#conn-check-note' ? note : null);
  const api = async (url) => {
    calls.push(url);
    if (url === '/api/protocol/onboard') {
      const stage = stages.length > 1 ? stages.shift() : stages[0];
      return { ok: true, available: true, stage };
    }
    if (url === '/api/protocol/process/launch') return { ok: launchOk };
    if (url === '/api/protocol/onboard/connect') return { ok: true };
    return {};
  };
  const source = read('ui/app/03-connection.js');
  const fn = slice(source, 'async function connAutopilotRun(pw = \'\') {', '/** 对外入口：独立调用 autopilot');
  const run = new Function(
    '$', 'esc', 'api', 'connAutoApply', 'connLastV', 'connLastProcData', 'connOnboardCache',
    'connLoadOnboard', 'refreshStatus', 'connSleep', 'setTimeout', 'connAutoCancel',
    `${fn}\nreturn connAutopilotRun;`
  )(
    $, (s) => String(s ?? ''), api, () => {}, null, null, null,
    async () => {}, () => {}, async () => {}, () => {}, false
  );
  return { run, calls, note };
}

test('一键连接：stopped 连续不前进时只 launch 一次，宽限用尽后明确停止', async () => {
  const { run, calls, note } = makeAutopilot(['stopped']);
  await run();
  assert.equal(calls.filter((u) => u === '/api/protocol/process/launch').length, 1,
    '一次 autopilot 只允许拉起一次协议端，不能 30 轮连拉');
  assert.equal(calls.filter((u) => u === '/api/protocol/onboard').length, 9,
    'launch 后应只查状态等宽限（1 次初始 + 8 次宽限），不能继续轮询到 30 次');
  assert.match(note.innerHTML, /一直没就绪|已停止自动重试/, '必须把“启动后一直没就绪”的原因留在卡面');
});

test('一键连接：慢启动 stopped × 6 → booting → ready 仍能走通（宽限不误伤）', async () => {
  const { run, calls, note } = makeAutopilot([
    'stopped', 'stopped', 'stopped', 'stopped', 'stopped', 'stopped', 'booting', 'ready'
  ]);
  await run();
  assert.equal(calls.filter((u) => u === '/api/protocol/process/launch').length, 1,
    '慢启动也只能 launch 一次');
  assert.equal(calls.filter((u) => u === '/api/protocol/onboard/connect').length, 0);
  assert.doesNotMatch(note.innerHTML, /已停止自动重试/, '慢启动不应被判成启动后退出');
});

test('一键连接：can-inject / wrong-target 最多三次 connect，不能短间隔重复登录', async () => {
  const { run, calls, note } = makeAutopilot(['can-inject']);
  await run();
  assert.equal(calls.filter((u) => u === '/api/protocol/onboard/connect').length, 3,
    '同一接入阶段最多 3 次（给慢注入留时间），超过必须 break');
  assert.match(note.innerHTML, /已停止自动重试/, '停止时要给出可读原因');
});

test('一键连接：慢注入前三次 can-inject 仍允许，之后 ready 不误判', async () => {
  const { run, calls, note } = makeAutopilot(['can-inject', 'can-inject', 'can-inject', 'ready']);
  await run();
  assert.equal(calls.filter((u) => u === '/api/protocol/onboard/connect').length, 3,
    '第三次仍应发出，不能在第 3 次之前就停');
  assert.doesNotMatch(note.innerHTML, /已停止自动重试/);
});

test('一键连接：正常的 launch → booting → ready 仍能走通', async () => {
  const { run, calls, note } = makeAutopilot(['stopped', 'booting', 'ready']);
  await run();
  assert.equal(calls.filter((u) => u === '/api/protocol/process/launch').length, 1);
  assert.equal(calls.filter((u) => u === '/api/protocol/onboard/connect').length, 0);
  assert.doesNotMatch(note.innerHTML, /已停止自动重试/);
});

test('一键连接：正常的 can-inject → ready 只 connect 一次', async () => {
  const { run, calls } = makeAutopilot(['can-inject', 'ready']);
  await run();
  assert.equal(calls.filter((u) => u === '/api/protocol/onboard/connect').length, 1);
});

function makeNetworkReloadGuard() {
  const source = read('ui/app/00-core.js');
  const block = slice(source, 'let __pendingNetReload = false;', 'function noteNetworkFailure() {');
  let confirmCalls = 0;
  let resolveConfirm = null;
  let reloads = 0;
  const doc = {
    hidden: false,
    querySelector: () => ({}),       // 让 hasUnsavedUiState() 恒为真
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  const qaConfirm = () => {
    confirmCalls += 1;
    return new Promise((resolve) => { resolveConfirm = resolve; });
  };
  const location = { reload: () => { reloads += 1; } };
  const api = new Function(
    'document', 'qaConfirm', 'qaAlert', 'location',
    `${block}\nreturn { trySafeNetworkReload, state: () => ({ open: __netReloadPromptOpen, dismissed: __netReloadPromptDismissed, pending: __pendingNetReload }) };`
  )(doc, qaConfirm, () => {}, location);
  return {
    run: api.trySafeNetworkReload,
    state: api.state,
    get confirmCalls() { return confirmCalls; },
    get reloads() { return reloads; },
    resolveConfirm: (v) => resolveConfirm(v),
  };
}

test('网络自愈：确认框未处理时重复失败不再叠第二个', async () => {
  const g = makeNetworkReloadGuard();
  g.run();
  g.run();
  g.run();
  assert.equal(g.confirmCalls, 1, '同一轮待刷新只能有一个 qaConfirm');
  assert.equal(g.state().open, true);
});

test('网络自愈：用户点「稍后」后不再每 5 分钟重复弹，待刷新标志仍保留', async () => {
  const g = makeNetworkReloadGuard();
  g.run();
  g.resolveConfirm(false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(g.state().open, false);
  assert.equal(g.state().dismissed, true);
  assert.equal(g.state().pending, true);

  g.run();
  assert.equal(g.confirmCalls, 1, '用户已选择稍后，后续自动探测不能再弹');
  assert.equal(g.reloads, 0);
});

test('更新检查：同版本 toast 还开着时跳过销毁重建', () => {
  const src = read('ui/app/10-feedback.js');
  assert.match(src, /dataset\.updateVersion === latest/, '必须先按版本号检查现有 toast');
  assert.match(src, /toast\.dataset\.updateVersion = latest/, '新 toast 要打上版本标记');
  const community = read('ui/app/09-community.js');
  assert.match(community, /function showUploadToast[\s\S]*?return el;/, 'showUploadToast 必须返回 toast 节点，否则版本标记打不上去');
});
