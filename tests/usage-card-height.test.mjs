// 用量页底部大卡统一高度 —— 2026-11-20 修（用户反馈「很多界面底下大卡大小不一致」）。
//
// 只把 --usage-panel-h 从 400 提到 460 只能抬高下限；按插件/按模型的列表
// 内容一多，外框仍会被撑到 600+。这里锁三件事：
//   1. 桌面宽度下按天/按会话/按模型/按插件四种视图都把外框锁到同一高度；
//   2. 列表超出时在卡片内部滚动，不撑高外框；
//   3. 展开「数值表」限制在卡片内滚动，不把卡片撑破。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CSS = fs.readFileSync(path.join(APP, 'ui/04-usage.css'), 'utf8');

test('底部大卡基准高度已覆盖四视图 / 四范围', () => {
  assert.match(CSS, /--usage-panel-h:\s*460px/);
});

test('桌面宽度下四个视图的外框锁定同一高度，列表内部滚动', () => {
  const media = /@media \(min-width: 1001px\) \{([\s\S]*?)\n\}/.exec(CSS);
  assert.ok(media, '应存在桌面宽度的固定高度规则');
  const block = media[1];
  assert.match(block, /height: var\(--usage-panel-h\)/);
  assert.match(block, /#usage-page\[data-udim="chats"\][\s\S]*?\.usage-attrib/);
  assert.match(block, /#usage-page\[data-udim="plugins"\][\s\S]*?\.usage-attrib/);
  assert.match(block, /\.usage-chart[\s\S]*?overflow-y: auto/);
  assert.match(block, /\.usage-details\[open\][\s\S]*?max-height/);
});
