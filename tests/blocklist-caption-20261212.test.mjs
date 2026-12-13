// 2026-12-12：D4B-1 —— 屏蔽名单弹窗文案不得承诺不存在的右键功能。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../ui/app/10-feedback.js', import.meta.url), 'utf8');

test('屏蔽名单文案只提 ⊘ 按钮，不再说"右键单击成员"', () => {
  assert.match(src, /全局屏蔽<\/b>（点名字旁的 ⊘）/, '文案要与实际操作一致');
  assert.doesNotMatch(src, /右键单击成员/, '不得承诺不存在的右键功能');
});

test('文件里确实没有 contextmenu 处理（证明文案必须改而非补实现）', () => {
  assert.doesNotMatch(src, /addEventListener\('contextmenu'/, '当前无右键菜单实现');
});
