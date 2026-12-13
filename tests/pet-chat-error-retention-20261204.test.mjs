// 2026-12-04：桌宠对话窗口的失败提示不能被 8 秒快照轮询立刻擦掉。
// 主进程快照读取成功只说"会话可读"，不代表上一次发送成功；旧实现每次 refresh
// 都 state.error = ''，错误提示还没看清就消失，只剩输入框里的草稿。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../ui/desktop-pet/pet-chat.js', import.meta.url), 'utf8');

test('失败提示带时间戳，快照成功时保留 8 秒', () => {
  assert.match(src, /errorAt:\s*0/, 'state 里要有 errorAt');
  assert.match(src, /Date\.now\(\) - state\.errorAt > 8000/, '超过 8 秒才允许清掉');
});

test('模型失败但消息已入库：显示 warning，同时清空输入避免重复发送', () => {
  assert.match(src, /result\.warning/, '必须消费后端返回的 warning');
  const seg = src.slice(src.indexOf('result.warning'), src.indexOf('result.warning') + 300);
  assert.match(seg, /state\.error\s*=/, 'warning 要显示成错误条');
});
