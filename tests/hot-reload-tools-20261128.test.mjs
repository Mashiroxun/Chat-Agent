// 2026-11-28：热重载后插件工具不能消失。
//
// 真实事故：改了 plugins/mem-layered/lib/crossturn.js 触发重扫后，日志里
// tools 从 50 掉到 33（全部 17 个插件/技能工具“已注销”），直到重启才恢复。
// 根因：新 setup 成功注册工具后，loader 又调用旧实例的 dispose()，而 dispose
// 内部 unregisterToolsBySkill(同 id) 会把新工具一起删掉。tools 段在 messages
// 之前，工具集一变，整段前缀缓存全部失效。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-hot-reload-'));
process.env.QQ_AGENT_DATA_DIR = TMP;

const { loadPlugins } = await import('../src/plugin-loader.js');
const { listTools } = await import('../src/tool-registry.js');

const PLUGINS = path.join(TMP, 'plugins');
const SKILLS = path.join(TMP, 'skills');
const DEMO = path.join(PLUGINS, 'demo');
fs.mkdirSync(DEMO, { recursive: true });
fs.mkdirSync(SKILLS, { recursive: true });
fs.writeFileSync(path.join(DEMO, 'plugin.json'), JSON.stringify({
  id: 'demo', name: '演示', version: '1.0.0', apiVersion: 1, entry: 'index.js', permissions: []
}), 'utf8');
fs.writeFileSync(path.join(DEMO, 'index.js'), `
export function setup(api) {
  api.registerTool({
    id: 'ping', name: 'ping', description: '第一次', category: 'system',
    execute: async () => ({ content: 'pong' })
  });
}
`, 'utf8');

const log = () => {};

after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('热重载后插件工具仍然存在', async () => {
  await loadPlugins({ roots: { skills: SKILLS, plugins: PLUGINS }, log });
  assert.ok(listTools().some((t) => t.id === 'demo__ping'), '首次加载应有 demo__ping');

  // 模拟热重载：同一份代码再加载一次
  await loadPlugins({ roots: { skills: SKILLS, plugins: PLUGINS }, log });
  assert.ok(listTools().some((t) => t.id === 'demo__ping'), '热重载后不能丢工具');

  // 再改一次内容，确认新定义仍能挂上
  fs.writeFileSync(path.join(DEMO, 'index.js'), `
export function setup(api) {
  api.registerTool({
    id: 'ping', name: 'ping', description: '第二次', category: 'system',
    execute: async () => ({ content: 'pong2' })
  });
}
`, 'utf8');
  await loadPlugins({ roots: { skills: SKILLS, plugins: PLUGINS }, log });
  const tool = listTools().find((t) => t.id === 'demo__ping');
  assert.ok(tool, '改代码后工具仍应存在');
  assert.equal(tool.description, '第二次', '新定义应生效');
});
