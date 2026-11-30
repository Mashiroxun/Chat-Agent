// 2026-11-28：会话页顶部筛选的语义修正。
// 旧版“运行中/等待/失败”筛选的是“聊天里曾经出现过该状态的会话”：
//   · 一条很久以前失败、后来一直正常的聊天会永远留在“失败”里；
//   · 标签是会话状态，计数单位却是“聊天”，看着像分类但互斥关系不对。
// 现在：运行中/等待中按“有该状态的会话”筛（活跃状态本来就该这样），
// 出错按“最新一次处理出错”筛；标签统一成会话状态名，并加 title 说明。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const js = fs.readFileSync('ui/app/15-chat-chrome.js', 'utf8');

test('出错筛选按最新一次会话状态，且互斥分类（运行中 > 等待中 > 出错）', () => {
  assert.match(js, /newestStatus: ''/);
  assert.match(js, /g\.newestStatus = String\(s\.status \|\| ''\)/);
  assert.match(js, /status === 'error' && \(g\.running > 0 \|\| g\.waiting > 0 \|\| g\.newestStatus !== 'error'\)/);
  assert.match(js, /status === 'waiting' && \(g\.running > 0 \|\| !\(g\.waiting > 0\)\)/);
  assert.doesNotMatch(js, /status === 'error' && !\(g\.error > 0\)/);
});

test('筛选标签使用会话状态名，并说明分类优先级', () => {
  assert.match(js, /data-cc-status="waiting"[^>]*>等待中</);
  assert.match(js, /data-cc-status="error"[^>]*>出错</);
  assert.doesNotMatch(js, /data-cc-status="error"[^>]*>失败</);
  assert.match(js, /显示有运行中会话的聊天/);
  assert.match(js, /当前没有运行中会话、有等待中会话的聊天/);
  assert.match(js, /最近一次处理出错，且当前没有运行\/等待会话的聊天/);
});

test('筛选项有 aria-pressed，读屏能知道当前选中', () => {
  assert.match(js, /setAttribute\('aria-pressed', on \? 'true' : 'false'\)/);
});
