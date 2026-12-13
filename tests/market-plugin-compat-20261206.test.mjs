// 2026-12-06 回归：市场 / forge 安装的插件保留完整宿主上下文，
// 普通第三方插件仍走当前会话门面；伪造 .forge-origin.json 不被信任。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-market-compat-'));
process.env.QQ_AGENT_DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(process.env.QQ_AGENT_DATA_DIR, { recursive: true });

const { pluginHostAccess, loadPlugins } = await import('../src/plugin-loader.js');
const { skillManager } = await import('../src/skills/manager.js');

after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

function makePlugin(name, { marker = null, permissions = [] } = {}) {
  const dir = path.join(TMP, name);
  const id = path.basename(name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({
    id,
    name: id,
    entry: 'index.js',
    permissions,
  }), 'utf8');
  fs.writeFileSync(path.join(dir, 'index.js'), 'export const hooks = { onMessage() {} };\n', 'utf8');
  if (marker) fs.writeFileSync(path.join(dir, '.forge-origin.json'), JSON.stringify(marker), 'utf8');
  return dir;
}

test('pluginHostAccess：forge 标记 / qq_raw / 普通第三方的分级', () => {
  const plain = makePlugin('plain-third');
  const market = makePlugin('market-plugin', {
    marker: { generatedBy: 'extension-forge', source: 'market', confirmedBy: 'human' },
  });
  const raw = makePlugin('raw-third', { permissions: ['qq_raw'] });
  const fake = makePlugin('fake-marker', { marker: { generatedBy: 'not-forge' } });
  // Windows 大小写不敏感：只写大写变体不能被当成 forge 标记
  const upper = makePlugin('upper-marker');
  fs.writeFileSync(path.join(upper, '.FORGE-ORIGIN.JSON'), JSON.stringify({ generatedBy: 'extension-forge' }), 'utf8');

  assert.equal(pluginHostAccess(plain, []).fullHostAccess, false);
  assert.equal(pluginHostAccess(market, []).fullHostAccess, true);
  assert.equal(pluginHostAccess(market, []).forgeTrusted, true);
  // 2026-12-06 终审（P1）：manifest 自报 qq_raw 不再直接放行 ——
  // 只有内置 / trustedPlugins / forge 安装（.forge-origin.json）才拿完整宿主对象。
  assert.equal(pluginHostAccess(raw, ['qq_raw']).fullHostAccess, false, '普通第三方自报 qq_raw 不能提权');
  assert.equal(pluginHostAccess(fake, []).fullHostAccess, false, '伪造标记不能放行');
  assert.equal(pluginHostAccess(upper, []).fullHostAccess, false, '大写变体不能冒充 forge 标记');
});

test('loadPlugins：市场安装（forge 标记）的 skill 得到 fullHostAccess，普通第三方没有', async () => {
  const pluginsRoot = path.join(TMP, 'plugins-root');
  const skillsRoot = path.join(TMP, 'skills-root');
  fs.mkdirSync(pluginsRoot, { recursive: true });
  fs.mkdirSync(skillsRoot, { recursive: true });
  makePlugin(path.join('plugins-root', 'market-live'), {
    marker: { generatedBy: 'extension-forge', source: 'market', confirmedBy: 'human' },
  });
  makePlugin(path.join('plugins-root', 'plain-live'));

  const r = await loadPlugins({ roots: { plugins: pluginsRoot, skills: skillsRoot }, log: () => {} });
  assert.ok(r.loaded.some((x) => x.id === 'market-live') || r.failed.some((x) => x.id === 'market-live'));
  assert.equal(skillManager.registry.get('market-live')?.fullHostAccess, true);
  assert.equal(skillManager.registry.get('plain-live')?.fullHostAccess, false);
});
