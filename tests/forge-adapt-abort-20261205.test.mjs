// 2026-12-05 回归：适配续段时"有 tool_calls 却缺 tool 结果"的对话历史（P3）。
//
// /api/forge/adapt 的工具循环里，段墙（240s）如果正好落在两条工具调用之间，
// `if (ac.signal.aborted) break` 会让这条及之后的调用没有结果。而"有进展就续段"
// 会把同一份 messages 再发给模型 —— 严格的上游对这种序列直接 400：
//   An assistant message with 'tool_calls' must be followed by tool messages
//   responding to each 'tool_call_id'.
// 于是本该"接着改"的一单变成整单失败（草稿其实已经改了一半）。
// 修复：中止前给没执行的调用各补一条说明性结果（padUnexecutedToolCalls）。
// 窗口只有几毫秒（工具是毫秒级的写盘），概率很低，但一旦发生必现。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assistantHistoryEntry, padUnexecutedToolCalls, TOOL_ABORT_NOTE } from '../src/reasoning-history.js';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 模拟严格上游的校验：每条带 tool_calls 的 assistant 消息，后面必须依次跟着逐 id 对应的 tool 消息。 */
function missingToolResults(messages) {
  const missing = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m?.role !== 'assistant' || !Array.isArray(m.tool_calls) || !m.tool_calls.length) continue;
    m.tool_calls.forEach((call, k) => {
      const reply = messages[i + 1 + k];
      if (reply?.role !== 'tool' || reply.tool_call_id !== call.id) missing.push(call.id);
    });
  }
  return missing;
}

const mkCalls = (...ids) => ids.map((id, n) => ({
  id, type: 'function', function: { name: `forge_write_file_${n}`, arguments: '{"path":"a.js"}' }
}));

test('未补位时：缺结果的序列会被严格上游拒掉（证明校验器认得出这个问题）', () => {
  const msg = { content: null, tool_calls: mkCalls('a', 'b', 'c') };
  const messages = [
    { role: 'system', content: 'sys' },
    assistantHistoryEntry(msg, { tool_calls: msg.tool_calls }),
    { role: 'tool', tool_call_id: 'a', name: 'forge_write_file_0', content: '已写入 a.js' }
  ];
  assert.deepEqual(missingToolResults(messages), ['b', 'c']);
});

test('段墙落在第 2 条调用之前：b / c 各补一条结果，序列完整', () => {
  const msg = { content: null, tool_calls: mkCalls('a', 'b', 'c') };
  const messages = [
    { role: 'system', content: 'sys' },
    assistantHistoryEntry(msg, { tool_calls: msg.tool_calls }),
    { role: 'tool', tool_call_id: 'a', name: 'forge_write_file_0', content: '已写入 a.js' }
  ];
  const padded = padUnexecutedToolCalls(messages, msg.tool_calls, 1);
  assert.equal(padded, 2);
  assert.deepEqual(missingToolResults(messages), []);
  assert.deepEqual(messages.slice(-2).map((m) => [m.role, m.tool_call_id, m.name, m.content]), [
    ['tool', 'b', 'forge_write_file_1', TOOL_ABORT_NOTE],
    ['tool', 'c', 'forge_write_file_2', TOOL_ABORT_NOTE]
  ]);
  // 已经执行过的 a 不受影响
  assert.equal(messages[2].content, '已写入 a.js');
  assert.equal(messages.length, 5);
});

test('续段时追加的用户消息跟在补位结果之后：整份历史仍然合法', () => {
  const msg = { content: null, tool_calls: mkCalls('a', 'b') };
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '请适配' },
    assistantHistoryEntry(msg, { tool_calls: msg.tool_calls })
  ];
  padUnexecutedToolCalls(messages, msg.tool_calls, 0);
  messages.push({ role: 'user', content: '（系统）上一段因时间用尽而中止。请基于当前草稿继续修改。' });
  assert.deepEqual(missingToolResults(messages), []);
  // 续段后模型再来一轮工具调用，同样接得上
  const msg2 = { content: null, tool_calls: mkCalls('d') };
  messages.push(assistantHistoryEntry(msg2, { tool_calls: msg2.tool_calls }));
  messages.push({ role: 'tool', tool_call_id: 'd', name: 'forge_write_file_0', content: '已写入 d.js' });
  assert.deepEqual(missingToolResults(messages), []);
});

test('一条都没执行（from = 0）：全部补位；已执行的不重复补', () => {
  const messages = [];
  assert.equal(padUnexecutedToolCalls(messages, mkCalls('a', 'b'), 0), 2);
  assert.deepEqual(messages.map((m) => m.tool_call_id), ['a', 'b']);
  const none = [];
  assert.equal(padUnexecutedToolCalls(none, mkCalls('a', 'b'), 2), 0, '全部执行过：不补');
  assert.deepEqual(none, []);
});

test('下标非法 / 调用列表不是数组：不补也不抛', () => {
  for (const from of [-1, NaN, 1.5, undefined]) {
    const messages = [];
    assert.equal(padUnexecutedToolCalls(messages, mkCalls('a'), from), 0, `from=${String(from)}`);
    assert.deepEqual(messages, []);
  }
  const messages = [];
  assert.equal(padUnexecutedToolCalls(messages, null, 0), 0);
  assert.equal(padUnexecutedToolCalls(messages, undefined, 0), 0);
});

test('占位正文可自定义；缺 id / 缺名字的调用也能补出一条结构完整的 tool 消息', () => {
  const messages = [];
  const n = padUnexecutedToolCalls(messages, [{ function: { name: 'forge_read_file' } }], 0, '（已跳过）');
  assert.equal(n, 1);
  assert.equal(messages[0].content, '（已跳过）');
  assert.equal(messages[0].name, 'forge_read_file');
  assert.equal(messages[0].role, 'tool');
  assert.equal(padUnexecutedToolCalls([], [{}], 0, ''), 1, '空正文也照补（保持序列完整优先）');
});

test('源码契约：适配循环的段墙中止分支先补位再 break；起草 / 升级不需要', () => {
  const src = fs.readFileSync(path.join(APP, 'src/routes/forge.js'), 'utf8');
  assert.ok(src.includes("import { assistantHistoryEntry, padUnexecutedToolCalls } from '../reasoning-history.js';"),
    '必须从 reasoning-history 引入补位函数');
  // 三处写循环：只有 adapt（ac.signal.aborted）在中止后还会把同一份 messages 再发出去
  const adaptAbort = 'if (ac.signal.aborted) {';
  const a = src.indexOf(adaptAbort);
  assert.ok(a > 0, 'adapt 循环的段墙分支必须在');
  const block = src.slice(a, src.indexOf('break;', a) + 'break;'.length);
  assert.ok(block.includes('padUnexecutedToolCalls(messages, calls, calls.indexOf(call))'),
    'adapt：break 之前必须给未执行的调用补结果');
  assert.equal(src.split('padUnexecutedToolCalls(').length - 1, 1,
    '全文件只有适配循环里的一次调用（import 那一处后面跟的是空格，不算）');
  // "同一份 messages 续段"这个前提仍在 —— 前提若变，这条修复才可以撤
  assert.ok(src.includes("content: '（系统）上一段因时间用尽而中止。请基于当前草稿继续修改：优先清除闸门阻断项，每轮尽量一次把要改的文件写全。'"),
    '续段仍复用同一份 messages');
});
