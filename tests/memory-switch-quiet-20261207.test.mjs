// 记忆页切页重建修复回归网（2026-12-07）。
// 问题：switchTab('memory') 每次进入都 loadMemoryView() → renderMemoryList() 整块重建，
//       与会话/存档/用量页的"数据没变不重建"口径不一致，切回时入场动画重播、hover/点击中的条目被换掉。
// 修复：loadMemoryView({quiet}) + memorySig 签名短路；switchTab 传 quiet:true；
//       数据变更路径（整理完成/删除）仍走全量调用。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

test('loadMemoryView 接受 quiet 参数', () => {
  const src = read('ui/app/05-memory-settings.js');
  assert.match(src, /async function loadMemoryView\(\{\s*quiet = false\s*\}\s*=\s*\{\}\)/,
    'loadMemoryView 必须支持 { quiet } 选项');
});

test('签名覆盖列表渲染的全部数据源（memoryFiles/chats/consolidating）', () => {
  const src = read('ui/app/05-memory-settings.js');
  assert.match(src, /const sig = JSON\.stringify\(\[state\.memoryFiles, state\.chats, state\.consolidating\]\)/,
    '签名必须覆盖 memoryFiles + chats + consolidating，缺一会导致数据变了却不重绘');
});

test('quiet 且签名未变时跳过 renderMemoryList，并记录新签名', () => {
  const src = read('ui/app/05-memory-settings.js');
  assert.match(src, /if \(!\(quiet && state\.memorySig === sig\)\) \{\s*state\.memorySig = sig;\s*renderMemoryList\(\);\s*\}/,
    '只有 quiet 且签名相同才跳过；短路时要写入 memorySig');
});

test('短路只跳列表重绘，不跳配置校正/状态校正/详情刷新', () => {
  const src = read('ui/app/05-memory-settings.js');
  const fnStart = src.indexOf('async function loadMemoryView');
  const fnEnd = src.indexOf('\n}', fnStart);
  const fn = src.slice(fnStart, fnEnd);
  // configRev 校正、consolidating 校正必须在短路之前
  assert.ok(fn.indexOf('state.config = cfg') < fn.indexOf('const sig = JSON.stringify'),
    'configRev 校正必须照常执行，不能被短路跳过');
  assert.ok(fn.indexOf('for (const f of state.memoryFiles)') < fn.indexOf('const sig = JSON.stringify'),
    'consolidating 状态校正必须照常执行');
  // 详情刷新必须在短路之后（不受影响）
  assert.ok(fn.indexOf('loadMemoryDetail(state.currentMemoryChatKey)') > fn.indexOf('const sig = JSON.stringify'),
    '详情刷新不能被短路跳过');
});

test('switchTab 切到记忆页传 quiet:true', () => {
  const src = read('ui/app/00-core.js');
  assert.match(src, /if \(name === 'memory'\) loadMemoryView\(\{ quiet: true \}\)/,
    '切页路径必须传 quiet:true，否则每次切回都整块重建');
});

test('数据变更路径仍走全量 loadMemoryView()（无 quiet）', () => {
  // SSE 整理完成/失败、删除会话、删除群友等数据变更必须全量重绘，不能被 quiet 短路误伤。
  const sse = read('ui/app/02-sse-sessions.js');
  const mem = read('ui/app/05-memory-settings.js');
  assert.equal((sse.match(/loadMemoryView\(\)/g) || []).length, 2,
    'SSE 的整理完成/失败两处应保留全量调用');
  assert.equal((mem.match(/await loadMemoryView\(\)/g) || []).length, 2,
    '删除会话/删除群友两处应保留全量 await 调用');
});
