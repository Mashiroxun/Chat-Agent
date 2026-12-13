// 2026-12-05 UI 小交互回归：设置搜索无结果、搜索清空、数据目录复制、会话空态入口。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

test('UI 小交互：设置搜索无结果提示 / 搜索清空 / 复制路径 / 空态入口都在', () => {
  const html = read('ui/index.html');
  assert.match(html, /id="chat-q-clear"/, '消息存档搜索应有清空按钮');
  assert.match(html, /id="memory-q-clear"/, '记忆搜索应有清空按钮');

  const settingsEvents = read('ui/app/07-settings-events.js');
  assert.match(settingsEvents, /ssp-empty/, '设置搜索无结果应有提示');
  assert.match(settingsEvents, /copy-datadir-btn/, '数据目录应有复制按钮接线');
  assert.match(settingsEvents, /\/api\/image-cache\/stats/, '图片缓存应显示当前占用');

  const settingsRender = read('ui/app/06-settings-render.js');
  assert.match(settingsRender, /id="copy-datadir-btn"/, '数据管理应渲染复制路径按钮');

  const sessions = read('ui/app/02-sse-sessions.js');
  assert.match(sessions, /data-empty-nav="connection"/, '空态应有去连接入口');
  assert.match(sessions, /data-empty-nav="settings-allow"/, '空态应有配置白名单入口');
});
