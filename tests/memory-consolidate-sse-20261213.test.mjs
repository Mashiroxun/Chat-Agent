// 2026-12-13：记忆整理 SSE 事件只操作「当前正在看的会话」的详情控件。
// 旧实现无条件拿 #mem-consolidate-btn / #mem-consolidate-status：
// A 群开始整理会把 B 群的按钮锁死并挂 spinner；A 群结束又会把 B 群仍在整理中的
// 按钮解锁，用户能再点一次（后端 409）。列表徽标仍按事件 chatKey 更新。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../ui/app/02-sse-sessions.js', import.meta.url), 'utf8');
const start = src.indexOf("es.addEventListener('memory-update'");
const end = src.indexOf("es.addEventListener('onebot-status'");
assert.ok(start >= 0 && end > start, '找不到 memory-update 事件块');
const block = src.slice(start, end);

test('memory-update 先解析事件 chatKey，再与当前会话比较', () => {
  assert.match(block, /const currentMemKey = String\(state\.currentMemoryChatKey \|\| ''\)/,
    '要取当前记忆会话 key');
  assert.match(block, /const forCurrentMem = !chatKey \|\| String\(chatKey\) === currentMemKey/,
    '事件没有 chatKey 时按当前会话处理，有则必须相等');
});

test('三个整理阶段都只操作当前会话的详情按钮 / 状态行', () => {
  const btnGuards = block.match(/const btn = forCurrentMem \? \$\('#mem-consolidate-btn'\) : null;/g) || [];
  const statusGuards = block.match(/const status = forCurrentMem \? \$\('#mem-consolidate-status'\) : null;/g) || [];
  assert.equal(btnGuards.length, 3, 'start / done / error 三处都要守卫按钮');
  assert.equal(statusGuards.length, 3, 'start / done / error 三处都要守卫状态行');
  assert.doesNotMatch(block, /const (?:btn|status) = \$\('#mem-consolidate-(?:btn|status)'\);/,
    '不能再有无条件的详情控件查询');
});

test('列表 / 详情刷新仍按事件执行，不受当前会话守卫影响', () => {
  assert.match(block, /renderMemoryList\(\)/, '列表徽标仍要刷新');
  assert.match(block, /loadMemoryView\(\)/, '列表与详情仍要按事件刷新');
  // state 记录发生在 tab 判断之前：切走页签再回来也能恢复。
  const stateAt = block.indexOf('state.consolidating[chatKey]');
  const tabAt = block.indexOf("if (state.tab !== 'memory') return;");
  assert.ok(stateAt >= 0 && tabAt > stateAt, 'state 记录必须先于 tab 早退');
});
