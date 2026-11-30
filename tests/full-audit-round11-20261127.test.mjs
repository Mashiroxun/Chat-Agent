// 第十一轮专项回归（2026-11-27）：7 条「时钟回拨 / 指纹遗漏」已修复缺陷。
//
// 统一口径来自 src/elapsed.js：时间戳落在"未来"（回拨导致）视为不可信 → 判为
// 过期 / 不在窗口内（fail-open 放行重试或恢复），不再用裸减法 `now - at < TTL`。
//
// 各测试的取样方式（注释写在各自 test 里，这里先总览）：
//   · 测试 1（store 恢复探测节流）：真实执行。config.js 在 import 时把 DATA_DIR
//     固化到 env，必须在 import 前设好 QQ_AGENT_DATA_DIR —— 用子进程隔离；同时
//     mock Date.now 为可变 clock，避免污染主测试进程。
//   · 测试 2/3（orchestrator nudge 熔断、预算闸）：源码契约断言。私有方法
//     #nudgeOpen / #judgeNudgeSend 与请求内局部变量 wakeReqBudget 无法从外部
//     直接驱动（真跑要拉起整条 SSE 唤醒链 + 模型 API），故定位到具体代码行断言。
//   · 测试 4（tool-guard 真实拦截）：真实执行。熔断状态是模块级 Map，且回拨需要
//     mock Date.now —— 子进程隔离，避免影响同进程其它模块。
//   · 测试 5/6（doctor / sessions 路由预算闸）：源码契约断言。真跑路由要把整个
//     Express 应用 + OneBot / 模型后端打包起来，单测不现实。
//   · 测试 7（会话详情指纹）：真实执行。从源码抽出 fp 模板字面量，用 new Function
//     构造 fpOf(s, state)，直接验证 SSE 空串与 HTTP 完整回包产生不同指纹。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

/** 子进程跑一段 ESM 脚本；脚本用 QA_JSON: 前缀把结果 JSON 打回父进程。 */
function runChild(script, extraEnv = {}) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: APP,
    env: { ...process.env, QA_APP: APP, ...extraEnv },
    encoding: 'utf8',
    timeout: 30000
  });
}

function parseChildOut(r) {
  const line = (r.stdout || '').split('\n').find((l) => l.startsWith('QA_JSON:'));
  assert.ok(line, `子进程须输出 QA_JSON 结果；stdout=${r.stdout || ''}\nstderr=${r.stderr || ''}`);
  return JSON.parse(line.slice('QA_JSON:'.length));
}

/**
 * 源码契约断言用：剔除块注释与整行 // 注释，避免"修复说明注释"里的旧写法
 * （如 `openUntil > now`）造成假阳性/假阴性。保留行内注释后的代码部分，
 * 因此正则都锚定在真实代码结构上。
 */
function codeOnly(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\*)/.test(line))
    .join('\n');
}

/** 截取两个标记之间的源码片段（用于把断言收敛到具体方法体）。 */
function sliceBetween(src, start, end) {
  const i = src.indexOf(start);
  assert.ok(i >= 0, `源码中找不到起始标记：${start}`);
  const j = src.indexOf(end, i + start.length);
  assert.ok(j >= 0, `源码中找不到结束标记：${end}`);
  return src.slice(i, j);
}

// ── 测试 1｜store.js:419 恢复探测节流，时钟回拨放行 ─────────────────────────
//
// 为什么用子进程：
//   src/config.js:26 `DATA_DIR = process.env.QQ_AGENT_DATA_DIR || ...` 在模块加载时
//   就把数据目录固化了，父进程一旦 import 过 store.js 就无法改指向；且这里要 mock
//   Date.now 为可变 clock。两者都必须在 import 之前/隔离环境里完成，故 spawnSync。
//
// 真实执行流程（与主理人探针一致）：
//   ① 写合法存档 → ② patch fs.readFileSync 让该文件抛 EBUSY → appendIncoming 一次
//   建立 __readFailed 锁定态 → ③ clock+20s 再 appendIncoming（探测时间戳 last=T+20s）
//   → ④ 恢复可读、clock-30s（last 变未来时间戳，正是回拨场景）→ ⑤ recent() 触发探测，
//   统计对该文件的 readFileSync 次数 loads 并断言锁定态解除。
test('① store 恢复探测节流：时钟回拨后放行探测并解除读失败锁定态', () => {
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-r11-store-clock-'));
  try {
    const script = [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      "const APP = process.env.QA_APP;",
      "const DATA = process.env.QQ_AGENT_DATA_DIR;",
      "const KEY = 'group:clock';",
      // clock 必须在 import store.js 之前 mock：config/logger 等在加载时也会读时间。
      "let clock = 1700000000000;",
      "Date.now = () => clock;",
      "const { ChatStore } = await import(pathToFileURL(path.join(APP, 'src/store.js')).href);",
      "const dir = path.join(DATA, 'messages');",
      "fs.mkdirSync(dir, { recursive: true });",
      "const file = path.join(dir, 'group_clock.json');",
      "fs.writeFileSync(file, JSON.stringify({ chatKey: KEY, nextLocalId: 1, messages: [] }), 'utf8');",
      // 只让目标存档读失败；其它文件（配置/日志）照常读。
      "let failRead = true;",
      "let loads = 0;",
      "const origRead = fs.readFileSync;",
      "fs.readFileSync = function (p, ...args) {",
      "  if (String(p) === file) {",
      "    loads += 1;",
      "    if (failRead) { const e = new Error('fake EBUSY'); e.code = 'EBUSY'; throw e; }",
      "  }",
      "  return origRead.call(this, p, ...args);",
      "};",
      "const store = new ChatStore(0);",
      // 第一次：loadChat 抛 EBUSY → 缓存进 __readFailed 锁定态（saveChat 拒绝落盘）。
      "store.appendIncoming(KEY, { mid: 1, ts: clock, senderId: 'u', senderName: 'u', text: 'm1' });",
      // 第二次：+20s 触发一次探测（last 被记为 T+20s），磁盘仍失败 → 保持锁定。
      "clock += 20000;",
      "store.appendIncoming(KEY, { mid: 2, ts: clock, senderId: 'u', senderName: 'u', text: 'm2' });",
      // 恢复磁盘；回拨 30s → now=T-10s < last=T+20s，last 成未来时间戳。
      "failRead = false;",
      "clock -= 30000;",
      "const before = loads;",
      "store.recent(KEY);",
      "const st = store.chats.get(KEY);",
      "console.log('QA_JSON:' + JSON.stringify({",
      "  loads: loads - before,",
      "  readFailed: !!(st && st.__readFailed),",
      "  hasMessages: !!(st && Array.isArray(st.messages))",
      "}));"
    ].join('\n');

    const r = runChild(script, { QQ_AGENT_DATA_DIR: DATA });
    const out = parseChildOut(r);

    // 回拨后必须放行探测：至少读一次存档。修复前 now-last=-30000 < 15000 恒真，
    // 直接 return cached → loads=0、锁定态永不解。
    assert.ok(out.loads >= 1, `回拨后应放行探测（loads=${out.loads}），实际未读取存档`);
    assert.equal(out.readFailed, false, '探测成功后 __readFailed 锁定态必须解除');
    assert.equal(out.hasMessages, true, '缓存应切回磁盘真相（合法存档）');
  } finally {
    fs.rmSync(DATA, { recursive: true, force: true });
  }
});

// ── 测试 2 / 3｜orchestrator nudge 熔断回拨解除 + 预算闸 ─────────────────────
//
// 为什么用源码契约断言：
//   #nudgeOpen 是类私有方法，#judgeNudgeSend 里的 budget 是请求内局部变量，
//   wakeReqBudget 也是 wake() 的局部对象。要真实驱动得拉起整条 SSE 唤醒链并接
//   真实模型 API，无法在单测里稳定复现"时钟回拨"这个时间点。故定位到具体代码行
//   （剔除注释行后）做正则/字符串断言，确保修复写法在真实代码里。
test('② orchestrator #nudgeOpen 用 expiredSince 判熔断，不再有 openUntil > now', () => {
  const src = read('src/orchestrator.js');
  const method = codeOnly(sliceBetween(src, '#nudgeOpen(chatKey', '#noteNudgeFired('));
  assert.match(
    method,
    /expiredSince\(st\.openUntil - BREAKER\.openMs,\s*BREAKER\.openMs,\s*now\)/,
    '#nudgeOpen 应按"开启时刻 = openUntil - openMs"用 expiredSince 判回拨'
  );
  assert.doesNotMatch(method, /st\.openUntil\s*>\s*now/, '不得残留裸比较（回拨会把熔断无限延长）');
});

test('③ orchestrator 预算闸：budget 带 startedAt，两处用 expiredSince 判墙钟预算', () => {
  const src = codeOnly(read('src/orchestrator.js'));
  // (b) wake 生命周期内复用的预算对象必须带 startedAt，作为 elapsed 口径的统一基准。
  assert.match(
    src,
    /wakeReqBudget\s*=\s*\{[^}]*\bstartedAt:\s*wakeStartedAt/,
    'budget 对象必须含 startedAt: wakeStartedAt'
  );
  // (c) 1714 与 2314 两处墙钟闸。
  const hits = [...src.matchAll(/expiredSince\(budget\.startedAt,\s*budget\.deadline - budget\.startedAt\)/g)];
  assert.ok(hits.length >= 2, `应有 ≥2 处 expiredSince(budget.startedAt, ...) 墙钟闸，实际 ${hits.length} 处`);
  assert.doesNotMatch(src, /Date\.now\(\)\s*>\s*budget\.deadline/, '不得残留裸 deadline 比较');
});

// ── 测试 4｜tool-guard 熔断拦截回拨放行 ───────────────────────────────────────
//
// 为什么用子进程：
//   熔断状态是模块级 Map（breakers），且这里要 mock Date.now 为可变 clock 才能
//   制造"回拨 1 小时"。在主测试进程里改 Date.now 会影响 node:test 计时与各测试
//   共用模块，故用子进程隔离；import 前先设好 mock 更稳。
test('④ tool-guard 熔断：回拨 1 小时后不再拦截，真正执行 execute', () => {
  const script = [
    "import { pathToFileURL } from 'node:url';",
    "const APP = process.env.QA_APP;",
    "let clock = 1700000000000;",
    "Date.now = () => clock;",
    "const { guardToolExecute, resetBreakers } = await import(pathToFileURL(path.join(APP, 'src/tool-guard.js')).href);",
    "resetBreakers();",
    "const SKILL = 'skill-clock-rollback';",
    "let executed = 0;",
    "const failExec = async () => { executed += 1; throw new Error('boom'); };",
    "const okExec = async () => { executed += 1; return 'OK-EXECUTED'; };",
    "const guardedFail = guardToolExecute(failExec, SKILL, 'tool-fail');",
    "const guardedOk = guardToolExecute(okExec, SKILL, 'tool-ok');",
    // 连续 5 次失败 → 触发熔断（openUntil = now + cooldownMs）。
    "for (let i = 0; i < 5; i += 1) await guardedFail({}, {});",
    // 未回拨时：正常执行路径应被熔断拦截，execute 不被调用。
    "const blocked = await guardedOk({}, {});",
    "const executedDuringBreaker = executed;",
    // 回拨 1 小时：openUntil 变成"开启时刻 + cooldown"这个过去基准的未来时间戳。
    "clock -= 60 * 60 * 1000;",
    "const afterRollback = await guardedOk({}, {});",
    "console.log('QA_JSON:' + JSON.stringify({",
    "  executedDuringBreaker: executedDuringBreaker,",
    "  blockedIsError: blocked.isError === true,",
    "  blockedContent: String(blocked.content || ''),",
    "  afterRollbackIsError: afterRollback.isError === true,",
    "  afterRollbackContent: String(afterRollback.content || ''),",
    "  executedAfterRollback: executed",
    "}));"
  ].join('\n');

  const out = parseChildOut(runChild(script));

  assert.equal(out.executedDuringBreaker, 5, '熔断期间不得真正调用 execute（必须是 5 次失败计数）');
  assert.equal(out.blockedIsError, true, '熔断期间应返回 isError 拒绝消息');
  assert.match(out.blockedContent, /熔断/, '熔断期间返回内容应是系统护栏的熔断提示');

  // 修复前 `st.openUntil > now` 在回拨后恒真 → 仍返回熔断提示、execute 不执行。
  assert.equal(out.executedAfterRollback, 6, '回拨后应放行并真正执行 execute');
  assert.equal(out.afterRollbackContent, 'OK-EXECUTED', '回拨后应拿到真实工具结果');
  assert.equal(out.afterRollbackIsError, false, '回拨后不应是 isError 的熔断拒绝');
  assert.doesNotMatch(out.afterRollbackContent, /系统护栏|熔断/, '回拨后返回内容不得是熔断提示');
});

// ── 测试 5 / 6｜doctor / sessions 路由预算闸 ──────────────────────────────────
//
// 为什么用源码契约断言：
//   真跑这两个路由要启动整个 Express 应用、接 OneBot 协议端与模型后端，还要
//   构造几十次串行请求让 10 分钟 / 30 秒预算耗尽 —— 单进程里不可行。这里断言
//   "起点 + expiredSince"的写法与 import 来源，确认回拨时不会把预算判成未超时。
test('⑤ doctor 路由：budgetStart + expiredSince 判 10 分钟总预算', () => {
  const src = codeOnly(read('src/routes/doctor.js'));
  assert.match(src, /import\s*\{[^}]*\bexpiredSince\b[^}]*\}\s*from\s*['"]\.\.\/elapsed\.js['"]/);
  assert.match(src, /const budgetStart\s*=\s*Date\.now\(\)/, '必须有统一的预算起点');
  assert.match(src, /expiredSince\(budgetStart,\s*10\s*\*\s*60\s*\*\s*1000\)/, '总预算须用 expiredSince 判，回拨即超时');
});

test('⑥ sessions 路由：budgetStart + expiredSince 判 30 秒总预算', () => {
  const src = codeOnly(read('src/routes/sessions.js'));
  assert.match(src, /import\s*\{[^}]*\bexpiredSince\b[^}]*\}\s*from\s*['"]\.\.\/elapsed\.js['"]/);
  assert.match(src, /const budgetStart\s*=\s*Date\.now\(\)/, '必须有统一的预算起点');
  assert.match(src, /expiredSince\(budgetStart,\s*30_000\)/, '总预算须用 expiredSince 判，回拨即超时');
});

// ── 测试 7｜会话详情指纹含 prompt 长度 ────────────────────────────────────────
//
// 为什么用"抽源码 + new Function"的真实执行：
//   fp 是浏览器渲染函数里的局部 const，整个 UI 脚本依赖 DOM。但它是一条纯字符串
//   表达式，可从源码正则抽出后用 new Function 还原成 fpOf(s, state)，在 Node 里
//   直接执行比较 —— 比契约断言更强：真正验证 SSE 空串回包与 HTTP 完整回包指纹不同。
test('⑦ 会话详情指纹：prompt 长度参与，SSE 空串与 HTTP 完整回包指纹不同', () => {
  const src = read('ui/app/02-sse-sessions.js');
  const m = src.match(/const fp = (`[^`]*`);/);
  assert.ok(m, '应能从源码抽出会话详情的 fp 模板字面量');
  const fpExpr = m[1];
  // 修复点：三个长度分量必须进指纹。
  assert.match(fpExpr, /systemPrompt\.length/);
  assert.match(fpExpr, /userPrompt\.length/);
  assert.match(fpExpr, /triggerSummary\.length/);

  // 还原为可调用函数：模板字面量里的 ${...} 直接在函数体内对 s/state 求值。
  const fpOf = new Function('s', 'state', `return ${fpExpr};`);

  const base = {
    id: 's1',
    status: 'done',
    rounds: 2,
    messages: [{}, {}],
    sent: [{}],
    error: null,
    activity: 'active',
    usage: { totalTokens: 100 },
    webSearchCount: 0,
    systemPrompt: '',
    userPrompt: '',
    triggerSummary: ''
  };
  const state = { sessionJsonMode: null };

  // SSE 先用空串渲染并锁死 fp；HTTP 完整详情回来时其它字段一致，仅 prompt 长度不同。
  // 修复前两者指纹相等 → 提前 return → 两栏永久消失。
  const sseShape = { ...base };
  const httpShape = { ...base, systemPrompt: '长文本'.repeat(20), userPrompt: '问题' };
  assert.notEqual(
    fpOf(sseShape, state),
    fpOf(httpShape, state),
    'SSE 空串与 HTTP 完整回包必须产生不同指纹'
  );

  // 正常重复推送（同长度同字段）指纹必须相等，否则破坏滚动位置/展开状态保持。
  const httpShapeRepeat = { ...base, systemPrompt: '长文本'.repeat(20), userPrompt: '问题' };
  assert.equal(
    fpOf(httpShape, state),
    fpOf(httpShapeRepeat, state),
    '相同内容的重复推送指纹必须相等'
  );
});
